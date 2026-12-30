import { randomBytes } from "node:crypto";
import { formatFinding, validateFinding, validateFindings, type Finding, type ReviewFinding } from "./findings";
import { BaseSnapshotSensitiveError, isValidBranchName, type GitPort } from "./git";
import { basename } from "node:path";
import { classifyWakeFailure, parseRetryAfterMs, wakeBackoffDelayMs } from "./backoff";
import { TOWER_TOOLS } from "./roles";
import {
  MISSION_ID_PATTERN,
  SAFE_ID_PATTERN,
  type FinalReviewRecord,
  type InboxMessage,
  type MissionFile,
  type RosterEntry,
  type ReviewBinding,
  type ReviewFile,
  type StoredFinding,
  type TowerAutoWakeState,
  type TowerState,
  type TowerTransaction,
  sameReviewBinding,
} from "./store";
import { TowerStore } from "./store";
import { isForeignTowerStateError } from "./foreign-state";
import { slugify, TicketGraphPlanner, type MissionKind, type WorkItem, type WorkItemMissionPlan } from "./work-item";

export type { MissionKind } from "./work-item";
export { MAX_FINDING_TEXT_LENGTH } from "./findings";
import {
  missionGraphState,
  missionFrontier,
  nextFrontierWave,
  scopesOverlap,
  unmergedDependencies,
} from "./graph";
import { isInScope, normalizeRepoPath, normalizeScope, validateScope } from "./scope";
import type { WorkItemFormat, WorkItemImporter, WorkItemScopeMap } from "./importer";
import { createCloseout } from "./closeout";
import { createLocalTicketCloseAdapter } from "./ticket-close";

export type MissionStatus =
  | "planned"
  | "active"
  | "completed"
  | "merged"
  | "blocked"
  | "paused"
  | "abandoned";

export interface MissionTask {
  id: string;
  text: string;
  done: boolean;
}

export interface RebaseWaiver {
  fromCommit: string;
  toCommit: string;
}

export interface ArtifactAcceptance {
  acceptanceTip: string;
  acceptedAt: string;
  summary?: string;
}

export interface Mission extends MissionFile {
  id: string;
  title: string;
  slug: string;
  kind: MissionKind;
  base: string;
  scope: string[];
  deps: string[];
  tasks: MissionTask[];
  status: MissionStatus;
  branch: string;
  worktree: string | null;
  owner: string | null;
  context: string;
  notes: string[];
  blockers: string[];
  completionTip: string | null;
  completionReport?: string;
  keyArtifacts?: string[];
  model?: SessionModel;
  spawnBase?: string;
  reviewRound: number;
  createdAt: string;
  updatedAt: string;
  mergedAt?: string;
  mergedTip?: string;
  lastRebaseAt?: string;
  rebaseWaivers?: RebaseWaiver[];
  teardownAt?: string;
  ticketID?: string;
  ticketStatus?: "open" | "closed";
  ticketClosedAt?: string;
  ticketCloseIdempotencyKey?: string;
  /** Local ticket file, when the item came from the optional importer. */
  ticketSource?: string;
  /** Producer kind, for example "work-item"; not a file path. */
  source?: string;
  /** Work-item acceptance criteria (string[]) or an artifact acceptance record. */
  acceptance?: string[] | ArtifactAcceptance;
}

export interface TicketCloseInput {
  ticketID: string;
  missionID: string;
  target: string;
  integrationTip: string;
  idempotencyKey: string;
  source?: string;
}

export interface TicketCloseAdapter {
  close(input: TicketCloseInput): Promise<void>;
}

export interface FinalReport extends ReviewBinding {
  status: FinalReviewRecord["status"];
  summary?: string;
  findings: ReviewFinding[];
  merged: string[];
  abandoned: string[];
  tickets: Array<{ missionID: string; ticketID?: string; status: "closed" | "retained" }>;
}

export interface FinalizeResult {
  finalReview: FinalReviewRecord;
  report: FinalReport;
}

export interface MissionPlanInput {
  id: string;
  title: string;
  kind?: MissionKind;
  scope: string[];
  deps?: string[];
  tasks?: Array<string | { id: string; text: string }>;
  context?: string;
}

export interface SessionModel {
  providerID: string;
  id: string;
  variant?: string;
}

export function normalizeSessionModel(value: unknown): SessionModel | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.providerID !== "string" ||
    record.providerID.trim() === "" ||
    typeof record.id !== "string" ||
    record.id.trim() === "" ||
    (record.variant !== undefined && typeof record.variant !== "string")
  ) {
    return undefined;
  }
  const providerID = record.providerID.trim();
  const id = record.id.trim();
  const variant = typeof record.variant === "string" ? record.variant.trim() : "";
  return variant !== "" ? { providerID, id, variant } : { providerID, id };
}

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export interface WorktreePort {
  create(input: { name: string; ref: string }): Promise<{ directory: string }>;
  list(): Promise<Array<{ directory: string }>>;
  refresh(): Promise<void>;
  remove(input: { directory: string; force: boolean }): Promise<void>;
}

export interface SessionInspection {
  running: boolean;
}

export interface SessionPort {
  create(input: {
    agent: string;
    model?: SessionModel;
    directory: string;
    title: string;
    permissions: PermissionRule[];
  }): Promise<string>;
  prompt(input: { sessionID: string; text: string; delivery?: "steer" | "queue" }): Promise<void>;
  interrupt?(sessionID: string): Promise<void>;
  inspect?(sessionID: string): Promise<SessionInspection>;
  transcript?(sessionID: string): Promise<string[]>;
}

export interface MissionServiceOptions {
  store: TowerStore;
  git: GitPort;
  worktree: WorktreePort;
  sessions: SessionPort;
  notifyTower(text: string): Promise<void>;
  now?: () => Date;
  agent?: string;
  model?: SessionModel;
  workerModel?: SessionModel;
  reviewerModel?: SessionModel;
  reviewLimit?: number;
  ticketGraph?: boolean;
  autoSpawn?: boolean;
  spawnRequiresDeps?: boolean;
  reviewerTimeoutMs?: number;
  maxRunning?: number;
  importWorkItems?: WorkItemImporter;
  workItemSource?: string;
  workItemPattern?: string;
  closeTicket?: TicketCloseAdapter;
}

export type ServiceResult<T = unknown> =
  | { ok: true; message: string; data?: T }
  | { ok: false; reason: string; message: string };

const workerDeny = [...TOWER_TOOLS, "TowerReview", "TowerFinalReview", "subagent", "question"];
const reviewerDeny = [...TOWER_TOOLS, "TowerComplete", "TowerFinalReview", "subagent", "edit", "question"];
const finalReviewerDeny = [...TOWER_TOOLS, "TowerComplete", "TowerReview", "subagent", "edit", "question"];

export const WORKER_PERMISSIONS: PermissionRule[] = workerDeny.map((action) => ({
  action,
  resource: "*",
  effect: "deny",
}));

export const REVIEWER_PERMISSIONS: PermissionRule[] = reviewerDeny.map((action) => ({
  action,
  resource: "*",
  effect: "deny",
}));

export const FINAL_REVIEWER_PERMISSIONS: PermissionRule[] = finalReviewerDeny.map((action) => ({
  action,
  resource: "*",
  effect: "deny",
}));

function fail(reason: string, message: string): { ok: false; reason: string; message: string } {
  return { ok: false, reason, message };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function snapshotSensitiveFailure(paths: string[], base: string) {
  return fail(
    "base-snapshot-sensitive",
    `The main checkout has uncommitted files that Tower refuses to snapshot into branch history (sensitive name or larger than 10 MiB): ${paths.join(", ")}. Commit or stash them on ${base}, or add untracked files to .gitignore, then spawn again; Tower never silently omits files from a snapshot.`,
  );
}

function clearRosterLifecycle(entry: RosterEntry): void {
  delete entry.lifecycle;
  delete entry.lifecycleAt;
  delete entry.lifecycleDetail;
  delete entry.diedAt;
  delete entry.deathStatus;
  delete entry.deathReason;
  delete entry.expectedInterrupt;
}

function clearRosterLifecycleKeepingInterrupt(entry: RosterEntry): void {
  const expectedInterrupt = entry.expectedInterrupt;
  clearRosterLifecycle(entry);
  if (expectedInterrupt !== undefined) entry.expectedInterrupt = expectedInterrupt;
}

function normalizeArtifactPaths(paths: string[]): { ok: true; paths: string[] } | { ok: false; message: string } {
  const normalized: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== "string") {
      return {
        ok: false,
        message: `keyArtifacts entries must be non-empty relative file paths inside the repository; received ${String(raw)}.`,
      };
    }
    const trimmed = raw.trim();
    if (trimmed === "" || /[\0\r\n]/.test(trimmed)) {
      return {
        ok: false,
        message: `keyArtifacts entries must be non-empty relative file paths inside the repository; received "${raw}".`,
      };
    }
    const candidate = normalizeRepoPath(trimmed);
    if (
      candidate === "" ||
      candidate === "." ||
      candidate.startsWith("/") ||
      /^[A-Za-z]:/.test(candidate) ||
      candidate.split("/").some((segment) => segment === ".." || segment === "")
    ) {
      return {
        ok: false,
        message: `keyArtifacts entries must be non-empty relative file paths inside the repository; received "${raw}".`,
      };
    }
    if (!normalized.includes(candidate)) normalized.push(candidate);
  }
  return { ok: true, paths: normalized };
}

function artifactCompletionReport(
  report: string,
  keyArtifacts: string[],
  changed: string[],
  completionTip: string,
): string {
  const key = new Set(keyArtifacts);
  const additional = changed.filter((path) => !key.has(path));
  return [
    "Key artifacts for acceptance:",
    ...keyArtifacts.map((path) => `- ${path}`),
    "",
    `Completion tip: ${completionTip}`,
    "Acceptance covers the entire current mission tip presented here, not only these key artifacts.",
    `Additional committed files included in this tip: ${additional.length}.`,
    "",
    report,
  ].join("\n");
}

export function isConflictBlocker(blocker: string): boolean {
  return blocker.startsWith("merge-conflict:") || blocker.startsWith("rebase-conflict:");
}

export type ReviewBindingKind = "exact-tip" | "clean-rebase-waived" | "stale-tip";

export function reviewBindingFor(
  mission: Pick<Mission, "rebaseWaivers">,
  reviewTip: string,
  missionTip: string,
): ReviewBindingKind {
  if (reviewTip === missionTip) return "exact-tip";
  const waivers = mission.rebaseWaivers ?? [];
  let cursor = reviewTip;
  const visited = new Set([cursor]);
  for (;;) {
    const hop = waivers.find((waiver) => waiver.fromCommit === cursor);
    if (!hop) return "stale-tip";
    if (hop.toCommit === missionTip) return "clean-rebase-waived";
    if (visited.has(hop.toCommit)) return "stale-tip";
    visited.add(hop.toCommit);
    cursor = hop.toCommit;
  }
}

export function needsWorkerConflictResolution(mission: Mission): boolean {
  return mission.status === "blocked" && mission.blockers.some(isConflictBlocker);
}

export function isRosterDeathWarning(
  entry: Pick<RosterEntry, "role" | "mission" | "diedAt">,
  missionStatusOf: (missionID: string) => string | undefined,
  isTerminal: (status: string) => boolean,
): boolean {
  if (entry.role !== "worker" && entry.role !== "reviewer") return false;
  if (typeof entry.diedAt !== "string" || entry.diedAt.length === 0) return false;
  if (typeof entry.mission === "string" && entry.mission.length > 0) {
    const status = missionStatusOf(entry.mission);
    if (status !== undefined && isTerminal(status)) return false;
  }
  return true;
}

async function removeOrMissing(
  port: WorktreePort,
  git: Pick<GitPort, "isRegisteredWorktree">,
  directory: string,
  force: boolean,
): Promise<void> {
  try {
    await port.remove({ directory, force });
  } catch (error) {
    if (!(await git.isRegisteredWorktree(directory))) {
      // The strategy may delete the directory and then fail its bookkeeping on Windows.
      return;
    }
    throw error;
  }
}

function taskList(tasks: MissionPlanInput["tasks"]): MissionTask[] {
  return (tasks ?? []).map((task, index) =>
    typeof task === "string"
      ? { id: `t${index + 1}`, text: task, done: false }
      : { id: task.id, text: task.text, done: false },
  );
}

function taskLines(mission: Mission): string {
  return mission.tasks.map((task) => `- ${task.id}: ${task.text}`).join("\n");
}

function workItemMission(plan: WorkItemMissionPlan, timestamp: string): Mission {
  return {
    ...plan,
    ticketStatus: "open",
    worktree: null,
    owner: null,
    notes: [],
    blockers: [],
    completionTip: null,
    reviewRound: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function briefHeader(mission: Mission): string {
  const scopeLabel =
    mission.kind === "survey" ? "Scope (read-only; inspect only)" : "Scope (edit only these paths)";
  return [
    `Mission ${mission.id}: ${mission.title}`,
    `Branch: ${mission.branch}`,
    `Base: ${mission.base}`,
    `${scopeLabel}: ${mission.scope.join(", ")}`,
    `Context: ${mission.context || "(none)"}`,
    `Tasks:\n${taskLines(mission) || "- (none)"}`,
  ].join("\n");
}

export function workerBrief(mission: Mission): string {
  const buildOnSnapshot = mission.spawnBase
    ? [
        `- Your branch starts from snapshot commit ${mission.spawnBase.slice(0, 7)}: the base checkout's uncommitted changes (WIP), captured at spawn so you can build on them. That commit is your foundation — never revert, amend, or claim it as your own work; your own commits go on top of it.`,
      ]
    : [];
  if (mission.kind === "survey") {
    return [
      "You are the Tower worker for this read-only survey mission.",
      briefHeader(mission),
      "",
      "Rules:",
      ...(mission.spawnBase
        ? [
            `- Your branch starts from snapshot commit ${mission.spawnBase.slice(0, 7)}: the base checkout's uncommitted changes (WIP), captured at spawn. That commit is your foundation — never revert, amend, or claim it as your own work; leave it untouched and create no commits.`,
          ]
        : []),
      "- This is a read-only survey: investigate and report only.",
      "- Do not modify, create, or delete any files, and do not create commits; the mission branch must stay identical to its starting point.",
      "- Work inside the mission worktree and stay inside the listed scope.",
      "- Do not spawn subagents and do not ask the user questions.",
      "- Do not merge or rebase; only Tower does that.",
      "- Use the project's existing read-only toolchain; do not install dependencies.",
      `- When finished, call TowerComplete with missionID="${mission.id}", a summary of your findings, and tasksDone listing every task id.`,
    ].join("\n");
  }
  if (mission.kind === "artifact") {
    return [
      "You are the Tower worker for this artifact mission.",
      briefHeader(mission),
      "",
      "Rules:",
      ...buildOnSnapshot,
      "- Work only inside the mission worktree and the listed scope.",
      "- Do not spawn subagents and do not ask the user questions.",
      "- Do not merge or rebase; only Tower does that.",
      "- Use the project's existing toolchain; do not install dependencies unless the mission requires it.",
      "- Produce and commit the deliverables on your mission branch; the worktree must be clean when you complete.",
      `- When finished, call TowerComplete with missionID="${mission.id}", a summary, tasksDone listing every task id, and keyArtifacts: an array of repository-relative paths of the key deliverables. Each path must be inside the mission scope, appear in this branch's committed diff, and exist as a file (blob) at the branch tip.`,
      "- Acceptance covers the entire mission tip (all commits on the branch), not only the listed keyArtifacts; keep every change inside the scope.",
    ].join("\n");
  }
  return [
    "You are the Tower worker for this mission.",
    briefHeader(mission),
    "",
    "Rules:",
    ...buildOnSnapshot,
    "- Work only inside the mission worktree and the listed scope.",
    "- Do not spawn subagents and do not ask the user questions.",
    "- Do not merge or rebase; only Tower does that.",
    "- Use the project's existing toolchain; do not install dependencies unless the mission requires it.",
    "- Implement every task, run the relevant tests, and commit your work.",
    `- When the worktree is clean and committed, call TowerComplete with missionID="${mission.id}", a summary, and tasksDone listing every task id.`,
  ].join("\n");
}

function resumeBrief(mission: Mission): string {
  const tasks = mission.tasks.map((task) => task.id);
  return [
    `Resume mission ${mission.id}.`,
    `Work in ${mission.worktree} and stay inside scope ${mission.scope.join(", ")}.`,
    mission.kind === "artifact"
      ? `When finished, call TowerComplete with missionID="${mission.id}", a summary, tasksDone=${JSON.stringify(tasks)}, and keyArtifacts (repository-relative paths inside scope, present in the branch diff and as blobs at the tip).`
      : `When finished, call TowerComplete with missionID="${mission.id}", a summary, and tasksDone=${JSON.stringify(tasks)}.`,
    "If the previous shell tool was interrupted, continue from the current worktree state.",
  ].join("\n");
}

export function reviewerBrief(
  mission: Mission,
  review: ReviewFile,
  base: string,
  history: ReviewFile[] = [],
): string {
  const previous = history.slice(-5);
  const historyLines =
    previous.length === 0
      ? []
      : [
          "",
          "Previous review rounds:",
          ...previous.flatMap((round) => {
            const header = `- Round ${round.round}: ${round.status}${round.summary ? ` — ${round.summary}` : ""}`;
            const findings = (round.findings ?? []).map(formatFinding);
            return findings.length === 0
              ? [header, "  Findings: (none)"]
              : [header, "  Findings:", ...findings.map((finding) => `  - ${finding}`)];
          }),
        ];
  return [
    "You are the independent Tower reviewer for this mission.",
    briefHeader(mission),
    `Review worktree: ${review.worktree}`,
    `Exact tip under review: ${review.tip}`,
    `Round: ${review.round}`,
    `Author report: ${mission.completionReport ?? "(none)"}`,
    ...historyLines,
    "",
    "Rules:",
    `- Inspect the committed diff with: git diff ${base}..${review.tip}`,
    "- Run the relevant tests in the review worktree.",
    "- Do not edit files, spawn subagents, or ask the user questions.",
    "- Do not merge or rebase; only Tower does that.",
    `- Call TowerReview with missionID="${mission.id}", status "clean" only when the tip is mergeable, otherwise "hold" or "fix-then-merge", plus findings.`,
  ].join("\n");
}

export function finalAcceptance(missions: Mission[]): string[] {
  return missions.flatMap((mission) => {
    const acceptance = Array.isArray(mission.acceptance)
      ? mission.acceptance.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
      : [];
    if (acceptance.length > 0) return acceptance;
    const tasks = Array.isArray(mission.tasks)
      ? mission.tasks
          .map((task) => (typeof task?.text === "string" ? task.text.trim() : ""))
          .filter((text) => text !== "")
      : [];
    return [mission.title, ...tasks].filter(
      (entry): entry is string => typeof entry === "string" && entry.trim() !== "",
    );
  });
}

export function finalReviewerBrief(review: FinalReviewRecord, base: string, acceptance: string[]): string {
  const findings = (review.findings ?? []).map((finding) => `- ${formatFinding(finding)}`);
  return [
    "You are the independent Tower final reviewer for the integrated result.",
    `Integration base: ${base} at ${review.integrationTip}`,
    `Target branch: ${review.target} at ${review.targetTip}`,
    `Integration diff: git diff ${review.target}..${review.integrationTip}`,
    `Acceptance criteria:\n${acceptance.map((entry) => `- ${entry}`).join("\n") || "- (none)"}`,
    ...(findings.length > 0 ? [`Findings so far:\n${findings.join("\n")}`] : []),
    "",
    "Rules:",
    "- Review the integrated result, not only the individual mission diffs.",
    "- Run the relevant read-only checks; do not edit files, spawn subagents, or ask the user questions.",
    "- Do not merge or rebase; only Tower does that.",
    "- Call TowerFinalReview with status clean only when the integrated target is ready, otherwise hold, and include findings.",
  ].join("\n");
}

export interface WorkItemPlanData {
  missions: WorkItemMissionPlan[];
  warnings: string[];
  applied?: Mission[];
}

export interface FrontierSpawnData {
  ready: string[];
  spawned: Array<{ missionID: string; sessionID: string; worktree: string }>;
  skipped: Array<{ missionID: string; reason: string }>;
  blocked: Array<{ missionID: string; reason: string; deps: string[] }>;
}

export interface MergeAdvanceData {
  newlyReady: Array<{ id: string; title: string; wave: number }>;
  spawned: Array<{ missionID: string; sessionID: string; worktree: string }>;
  skipped: Array<{ missionID: string; reason: string }>;
}

export interface MergeResult {
  mission: Mission;
  mergedTip: string;
  newlyReady: MergeAdvanceData["newlyReady"];
  spawned: MergeAdvanceData["spawned"];
  skipped: MergeAdvanceData["skipped"];
}

export interface MergePrecheckResult {
  ready: boolean;
  blocks: Array<{ reason: string; message: string }>;
}

const MISSION_ACTIONS = [
  "status",
  "review",
  "steer",
  "resume",
  "abandon",
  "pause",
  "retry-review",
  "transcript",
  "inbox",
  "inbox-ack",
  "accept",
] as const;

export type MissionAction = (typeof MISSION_ACTIONS)[number];

export const MAX_AUTO_WAKES = 8;
export const AUTO_WAKE_COOLDOWN_MS = 300_000;
export const RECONCILE_ALERT_CAP = 200;
export const MAX_SUBJECT_LENGTH = 200;
export const MAX_BODY_LENGTH = 4000;
export const MAX_NOTIFY_BODY_LENGTH = 500;
export const MAX_INBOX_MESSAGES = 50;

export interface ReconcileGap {
  key: string;
  reason: string;
  missionID?: string;
  sessionID?: string;
}

export interface ReconcileData {
  gaps: ReconcileGap[];
  woke: boolean;
  skipped?: string;
}

export interface MissionService {
  plan(input: { missions: MissionPlanInput[] }): Promise<ServiceResult<{ missions: Mission[] }>>;
  planItems(input: {
    items: WorkItem[];
    apply?: boolean;
    source?: string;
    itemSources?: Record<string, string>;
  }): Promise<ServiceResult<WorkItemPlanData>>;
  importItems(input: {
    source?: string;
    format?: WorkItemFormat;
    pattern?: string;
    scopeMap?: WorkItemScopeMap;
    apply?: boolean;
  }): Promise<ServiceResult<WorkItemPlanData>>;
  lifecycle(input: {
    sessionID: string;
    state: "idle" | "failed" | "interrupted";
    detail?: string;
  }): Promise<ServiceResult>;
  spawn(input: {
    missionID: string;
    model?: SessionModel;
    overrideModel?: SessionModel;
  }): Promise<ServiceResult<{ mission: Mission; sessionID: string; worktree: string }>>;
  spawnFrontier(input: { model?: SessionModel }): Promise<ServiceResult<FrontierSpawnData>>;
  complete(input: {
    sessionID: string;
    missionID: string;
    summary: string;
    tasksDone?: string[];
    keyArtifacts?: string[];
  }): Promise<ServiceResult<{ mission: Mission; tip: string }>>;
  requestReview(input: { missionID: string; model?: SessionModel }): Promise<ServiceResult<{ mission: Mission; review: ReviewFile; sessionID: string }>>;
  review(input: {
    sessionID: string;
    missionID: string;
    status: "clean" | "hold" | "fix-then-merge";
    summary?: string;
    findings?: ReviewFinding[];
  }): Promise<ServiceResult<{ mission: Mission; review: ReviewFile }>>;
  merge(input: {
    missionID: string;
    model?: SessionModel;
    dryRun?: boolean;
  }): Promise<ServiceResult<MergeResult | MergePrecheckResult>>;
  rebase(input: { missionID: string }): Promise<ServiceResult<{ mission: Mission; tip: string }>>;
  teardown(input: {
    missionID?: string;
    force?: boolean;
    dryRun?: boolean;
  }): Promise<ServiceResult<{ removed: string[]; skipped: string[] }>>;
  mission(input: {
    missionID?: string;
    action?: MissionAction;
    text?: string;
    messageID?: string;
    acceptanceTip?: string;
    summary?: string;
    model?: SessionModel;
  }): Promise<ServiceResult>;
  sendMessage(input: { sessionID: string; subject: string; body: string }): Promise<ServiceResult<{ id: string }>>;
  recordFinding(input: { sessionID: string; finding: Finding }): Promise<ServiceResult<{ id: string }>>;
  resume(input: { missionID: string }): Promise<ServiceResult>;
  abandon(input: { missionID: string }): Promise<ServiceResult<{ mission: Mission }>>;
  pause(input: { missionID: string }): Promise<ServiceResult<{ mission: Mission }>>;
  retryReview(input: { missionID: string }): Promise<ServiceResult<{ mission: Mission; review: ReviewFile; sessionID: string }>>;
  finalize(input: { target: string; model?: SessionModel }): Promise<ServiceResult<FinalizeResult>>;
  submitFinalReview(input: {
    sessionID: string;
    status: "clean" | "hold";
    summary?: string;
    findings?: ReviewFinding[];
  }): Promise<ServiceResult<FinalizeResult>>;
  reconcile(): Promise<ServiceResult<ReconcileData>>;
  noteWakeFailure(message: string, retryAfterMs?: number): Promise<void>;
  ownerSucceeded(sessionID: string): Promise<boolean>;
  status(): Promise<ServiceResult>;
}

export function createMissionService(options: MissionServiceOptions): MissionService {
  const { store, git, worktree, sessions, notifyTower } = options;
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const agent = options.agent ?? "general";
  const reviewLimit = options.reviewLimit ?? 5;
  const ticketGraph = options.ticketGraph ?? false;
  const autoSpawn = options.autoSpawn ?? false;
  const spawnRequiresDeps = options.spawnRequiresDeps ?? ticketGraph;
  const reviewerTimeoutMs = options.reviewerTimeoutMs ?? 300_000;
  const maxRunning =
    typeof options.maxRunning === "number" && Number.isInteger(options.maxRunning) && options.maxRunning > 0
      ? options.maxRunning
      : 4;
  const closeTicket = options.closeTicket ?? createLocalTicketCloseAdapter(store.canonical);
  const { closeFinalTickets, closedTicketPaths, finalizeData } = createCloseout({ store, closeTicket, now });

  async function readMission(id: string): Promise<Mission | undefined> {
    const raw = await store.readMission(id);
    if (!raw) return undefined;
    return {
      ...raw,
      kind: raw.kind === "survey" ? "survey" : raw.kind === "artifact" ? "artifact" : "build",
    } as Mission;
  }

  async function readState(): Promise<TowerState | undefined> {
    return store.readState();
  }

  function newRecordID(): string {
    return `${Date.now()}-${randomBytes(4).toString("hex")}`;
  }

  async function inspectSession(sessionID: string): Promise<SessionInspection | undefined> {
    return sessions.inspect ? sessions.inspect(sessionID) : undefined;
  }

  async function isWorkerRunning(mission: Mission): Promise<boolean> {
    if (!mission.owner) return false;
    const state = await readState();
    const roster = state?.roster[mission.owner];
    if (!roster || roster.role !== "worker" || roster.status !== "active") return false;
    const inspection = await inspectSession(mission.owner).catch(() => undefined);
    return inspection?.running ?? true;
  }

  async function missionDiffBase(mission: Mission, baseTip: string, tip: string): Promise<string> {
    if (mission.spawnBase && (await git.isAncestor(mission.spawnBase, tip))) {
      return mission.spawnBase;
    }
    return baseTip;
  }

  async function surveyDiff(mission: Mission): Promise<{
    exists: boolean;
    baseTip: string;
    tip?: string;
    changed: string[];
  }> {
    const baseTip = await git.branchTip(mission.base);
    if (!(await git.branchExists(mission.branch))) {
      return { exists: false, baseTip, changed: [] };
    }
    const tip = await git.branchTip(mission.branch);
    const diffBase = await missionDiffBase(mission, baseTip, tip);
    if (tip === diffBase) {
      return { exists: true, baseTip, tip, changed: [] };
    }
    const changed = (await git.changedFiles(diffBase, tip)).map(normalizeRepoPath);
    return { exists: true, baseTip, tip, changed };
  }

  function surveyChangeFailure(mission: Mission, changed: string[]): { ok: false; reason: string; message: string } {
    return fail(
      "read-only-survey",
      `Mission ${mission.id} is a read-only survey but branch ${mission.branch} has ${changed.length} changed file(s) vs its diff base (base or spawnBase snapshot): ${changed.slice(0, 5).join(", ")}.`,
    );
  }

  async function handOffToWorker(mission: Mission, text: string): Promise<void> {
    if (mission.owner) {
      await sessions.prompt({ sessionID: mission.owner, text, delivery: "steer" }).catch(() => undefined);
    }
    await notifyTower(text).catch(() => undefined);
  }

  function reactivateWorker(tx: TowerTransaction, mission: Mission): void {
    if (mission.owner) {
      tx.state.roster[mission.owner] = { role: "worker", mission: mission.id, status: "active" };
    }
  }

  const pendingGaps = new Map<string, string>();
  const alertedGaps = new Set<string>();

  async function inspectRunningSafely(sessionID: string): Promise<boolean> {
    if (!sessions.inspect) return true;
    try {
      return (await sessions.inspect(sessionID)).running;
    } catch {
      // Unknown liveness must never be treated as a gap.
      return true;
    }
  }

  async function noteProgress(): Promise<void> {
    pendingGaps.clear();
    alertedGaps.clear();
    try {
      const state = await readState();
      const autoWake = state?.autoWake;
      if (!autoWake) return;
      if (
        autoWake.consecutive === undefined &&
        autoWake.pausedAt === undefined &&
        autoWake.backoffUntil === undefined &&
        autoWake.backoffKind === undefined &&
        autoWake.backoffFailures === undefined
      ) {
        return;
      }
      await store.updateState((current) => {
        const wake = current.autoWake;
        if (!wake) return;
        delete wake.consecutive;
        delete wake.pausedAt;
        delete wake.backoffUntil;
        delete wake.backoffKind;
        delete wake.backoffFailures;
      });
    } catch {
      // Progress bookkeeping must never fail the operation itself.
    }
  }

  function gapFingerprint(gap: ReconcileGap): string {
    return `${gap.reason}:${gap.missionID ?? ""}:${gap.sessionID ?? ""}`;
  }

  function autoWakeDigest(gaps: ReconcileGap[]): string {
    const shown = gaps.slice(0, 4);
    const more = gaps.length - shown.length;
    return [
      `Tower auto-wake: ${gaps.length} gap(s) detected while the owner was idle.`,
      ...shown.map(
        (gap) =>
          `- ${gap.key} (${gap.reason}${gap.missionID ? `, mission ${gap.missionID}` : ""}${gap.sessionID ? `, session ${gap.sessionID}` : ""})`,
      ),
      ...(more > 0 ? [`- ... and ${more} more gap(s)`] : []),
      'Inspect with TowerStatus; recover with TowerMission action "resume", "retry-review", or "steer". This wake does not acknowledge or clear these gaps.',
    ].join("\n");
  }

  async function inspectFinalizeCheckout(
    target: string,
    expected?: ReviewBinding,
    allowedDirty: ReadonlySet<string> = new Set(),
  ): Promise<
    | { ok: true; message: string; data: { targetTip: string; integrationTip: string } }
    | { ok: false; reason: string; message: string }
  > {
    const state = await readState();
    if (!state || state.mode !== "on" || !state.base) return fail("mode-off", "Tower is off or has no base.");
    if (!isValidBranchName(target)) return fail("invalid-target", `Invalid target branch: ${target}`);
    if (!(await git.branchExists(target))) return fail("target-missing", `Target branch does not exist: ${target}`);
    const currentBranch = await git.currentBranch(store.canonical);
    if (currentBranch !== state.base) {
      return fail("base-mismatch", `Integration checkout is on ${currentBranch ?? "detached"}, expected ${state.base}.`);
    }
    const dirty = (await git.dirtyFiles(store.canonical)).map(normalizeRepoPath);
    const unexpected = dirty.filter((path) => !allowedDirty.has(path));
    if (unexpected.length > 0) {
      return fail("base-dirty", `Integration checkout has uncommitted changes: ${unexpected.join(", ")}.`);
    }
    const integrationTip = await git.branchTip(state.base);
    if ((await git.head(store.canonical)) !== integrationTip) {
      return fail("tip-moved", `Integration checkout does not match ${state.base} at ${integrationTip}.`);
    }
    const targetTip = await git.branchTip(target);
    if (expected && !sameReviewBinding(expected, { target, targetTip, integrationTip })) {
      return fail("tip-moved", "The integration base or target branch moved after the final review started.");
    }
    if (!(await git.isAncestor(targetTip, integrationTip))) {
      return fail("target-not-ancestor", `Target ${target} at ${targetTip} is not an ancestor of ${state.base} at ${integrationTip}.`);
    }
    return { ok: true, message: "Integration checkout is safe to finalize.", data: { targetTip, integrationTip } };
  }

  async function openMissions(): Promise<Mission[]> {
    return ((await store.listMissions()) as Mission[]).filter((mission) => !store.isTerminalMission(mission.status));
  }

  function activeScopeConflict(mission: Mission, active: Mission[]): boolean {
    return active.some((entry) => scopesOverlap(mission.scope, entry.scope));
  }

  async function launchMission(
    mission: Mission,
    active: Mission[],
    model?: SessionModel,
  ): Promise<
    | { spawned: { missionID: string; sessionID: string; worktree: string } }
    | { skipped: { missionID: string; reason: string } }
  > {
    const spawned = await service.spawn({ missionID: mission.id, ...(model ? { model } : {}) });
    if (!spawned.ok || !spawned.data) {
      return { skipped: { missionID: mission.id, reason: spawned.ok ? "spawn-no-data" : spawned.reason } };
    }
    active.push(spawned.data.mission);
    return {
      spawned: { missionID: mission.id, sessionID: spawned.data.sessionID, worktree: spawned.data.worktree },
    };
  }

  async function advanceAfterMerge(mergedID: string, model?: SessionModel): Promise<MergeAdvanceData> {
    const advance: MergeAdvanceData = { newlyReady: [], spawned: [], skipped: [] };
    const canAutoSpawn = ticketGraph && autoSpawn;
    const missions = (await store.listMissions()) as Mission[];
    const active = missions.filter((mission) => mission.status === "active");
    const candidates = missions
      .filter(
        (mission) =>
          mission.status === "planned" &&
          mission.deps.includes(mergedID) &&
          unmergedDependencies(mission, missions).length === 0,
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    for (const mission of candidates) {
      const graph = missionGraphState(mission, missions);
      advance.newlyReady.push({ id: mission.id, title: mission.title, wave: graph.wave });
      if (activeScopeConflict(mission, active)) {
        advance.skipped.push({ missionID: mission.id, reason: "scope-busy" });
        continue;
      }
      if (!canAutoSpawn) continue;
      if (active.length >= maxRunning) {
        advance.skipped.push({ missionID: mission.id, reason: "max-running" });
        continue;
      }
      const outcome = await launchMission(mission, active, model);
      if ("spawned" in outcome) advance.spawned.push(outcome.spawned);
      else advance.skipped.push(outcome.skipped);
    }
    if (advance.newlyReady.length > 0) {
      const ready = advance.newlyReady.map((mission) => `${mission.id} (${mission.title}, wave ${mission.wave})`).join(", ");
      let action: string;
      if (canAutoSpawn) {
        action = `autoSpawn spawned=${advance.spawned.length}, skipped=${advance.skipped.length}.`;
      } else if (ticketGraph) {
        action = "autoSpawn is off; start these missions explicitly when ready.";
      } else {
        action = "autoSpawn only applies in ticket-graph mode; start these missions explicitly when ready.";
      }
      await notifyTower(`Merge ${mergedID} unlocked frontier: ${ready}. ${action}`).catch(() => undefined);
    }
    return advance;
  }

  let spawnQueue: Promise<void> = Promise.resolve();
  async function withSpawnLock<T>(run: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = spawnQueue;
    spawnQueue = new Promise<void>((resolveQueue) => {
      release = resolveQueue;
    });
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  }

  async function cleanupSpawnArtifacts(directory: string, sessionID?: string): Promise<void> {
    if (sessionID && sessions.interrupt) {
      await sessions.interrupt(sessionID).catch(() => undefined);
    }
    if (directory) {
      await worktree.remove({ directory, force: true }).catch(() => undefined);
    }
  }

  async function removeCreatedBranch(branch: string): Promise<void> {
    if (!git.deleteBranch) return;
    if (!(await git.branchExists(branch).catch(() => false))) return;
    await git.deleteBranch(branch).catch(() => undefined);
  }

  async function spawnMission(input: {
    missionID: string;
    model?: SessionModel;
    overrideModel?: SessionModel;
  }): Promise<ServiceResult<{ mission: Mission; sessionID: string; worktree: string }>> {
    let overrideModel: SessionModel | undefined;
    if (input.overrideModel !== undefined) {
      overrideModel = normalizeSessionModel(input.overrideModel);
      if (!overrideModel) {
        return fail("invalid-input", "overrideModel must be an object with non-empty providerID and id strings and optional string variant.");
      }
    }
    const state = await readState();
    if (!state || state.mode !== "on" || !state.base) return fail("mode-off", "Tower is off or has no base.");
    const mission = await readMission(input.missionID);
    if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
    if (store.isTerminalMission(mission.status)) return fail("terminal-mission", `Mission ${mission.id} is ${mission.status}.`);
    if (mission.status === "active") return fail("already-active", `Mission ${mission.id} is already active.`);
    if (mission.status === "completed") return fail("already-completed", `Mission ${mission.id} is already completed.`);
    if (mission.status !== "planned" && mission.status !== "blocked" && mission.status !== "paused") {
      return fail("not-planned", `Mission ${mission.id} is ${mission.status}.`);
    }
    const missions = (await store.listMissions()) as Mission[];
    if (spawnRequiresDeps) {
      const unmerged = unmergedDependencies(mission, missions);
      if (unmerged.length > 0) {
        return fail("deps-unmerged", `Mission ${mission.id} has unmerged dependencies: ${unmerged.join(", ")}.`);
      }
    }
    if (ticketGraph) {
      const active = missions.filter((entry) => entry.id !== mission.id && entry.status === "active");
      if (activeScopeConflict(mission, active)) {
        return fail(
          "scope-busy",
          `Mission ${mission.id} overlaps active mission(s): ${active.map((entry) => entry.id).join(", ")}.`,
        );
      }
    }
    const activeCount = missions.filter((entry) => entry.id !== mission.id && entry.status === "active").length;
    if (activeCount >= maxRunning) {
      return fail(
        "max-running",
        `Concurrency limit reached: ${activeCount} active mission(s), maxRunning=${maxRunning}.`,
      );
    }
    const dirtyEntries = git.baseDirtyEntries
      ? await git.baseDirtyEntries(store.canonical)
      : { paths: [], unmerged: [] };
    if (dirtyEntries.unmerged.length > 0) {
      return fail(
        "base-unmerged",
        `The main checkout has unmerged paths (${dirtyEntries.unmerged.join(", ")}); finish or abort the in-progress merge/rebase before spawning.`,
      );
    }
    const baseDirty = dirtyEntries.paths.length > 0;
    const mainBranch = await git.currentBranch();
    if (baseDirty && mainBranch !== mission.base) {
      return fail(
        "base-mismatch",
        `The main checkout is dirty and on ${mainBranch ?? "detached"}; switch to ${mission.base} before spawning.`,
      );
    }
    if (mainBranch !== state.base && (baseDirty || (await git.dirtyFiles(store.canonical)).length > 0)) {
      return fail(
        "base-mismatch",
        `The main checkout is dirty and on ${mainBranch ?? "detached"}; switch to ${state.base} before spawning.`,
      );
    }
    if (baseDirty && git.snapshotBaseWip && git.snapshotUnsafePaths) {
      const unsafe = await git.snapshotUnsafePaths(store.canonical, dirtyEntries.paths);
      if (unsafe.length > 0) return snapshotSensitiveFailure(unsafe, mission.base);
    }
    if (await git.branchExists(mission.branch)) return fail("branch-exists", `Branch already exists: ${mission.branch}`);

    let spawnBase: string | undefined;
    if (baseDirty && git.snapshotBaseWip) {
      try {
        spawnBase =
          (await git.snapshotBaseWip(
            store.canonical,
            mission.base,
            `tower: snapshot of uncommitted base checkout changes (${mission.id})`,
          )) ?? undefined;
      } catch (error) {
        if (error instanceof BaseSnapshotSensitiveError) {
          return snapshotSensitiveFailure(error.paths, mission.base);
        }
        return fail(
          "base-snapshot-failed",
          `Failed to snapshot uncommitted base changes: ${errorMessage(error)}`,
        );
      }
    }

    let directory = "";
    let branchCreated = false;
    try {
      const created = await worktree.create({ name: mission.slug, ref: mission.base });
      directory = created.directory;
      if (!(await git.isRegisteredWorktree(directory))) {
        await cleanupSpawnArtifacts(directory);
        return fail("worktree-unregistered", `Created directory is not a registered git worktree: ${directory}`);
      }
      branchCreated = true;
      if (spawnBase) {
        await git.switchNewBranch(directory, mission.branch, spawnBase);
      } else {
        await git.switchNewBranch(directory, mission.branch);
      }
      await worktree.refresh();
      if ((await git.currentBranch(directory)) !== mission.branch) {
        await cleanupSpawnArtifacts(directory);
        await removeCreatedBranch(mission.branch);
        return fail("branch-missing", `Worktree is not on ${mission.branch}.`);
      }
    } catch (error) {
      await cleanupSpawnArtifacts(directory);
      if (branchCreated) await removeCreatedBranch(mission.branch);
      return fail("worktree-failed", errorMessage(error));
    }

    let sessionID: string;
    try {
      sessionID = await sessions.create({
        agent,
        model: overrideModel ?? normalizeSessionModel(mission.model) ?? options.workerModel ?? input.model ?? options.model,
        directory,
        title: `Tower ${mission.id}: ${mission.title}`,
        permissions: WORKER_PERMISSIONS,
      });
    } catch (error) {
      await cleanupSpawnArtifacts(directory);
      if (branchCreated) await removeCreatedBranch(mission.branch);
      return fail("session-failed", errorMessage(error));
    }

    const timestamp = now();
    const { spawnBase: _previousSpawnBase, ...missionWithoutSpawnBase } = mission;
    const updated: Mission = {
      ...missionWithoutSpawnBase,
      status: "active",
      worktree: directory,
      owner: sessionID,
      ...(overrideModel ? { model: overrideModel } : {}),
      ...(spawnBase ? { spawnBase } : {}),
      updatedAt: timestamp,
    };
    try {
      await store.transaction(
        async (tx) => {
          let activeNow = 0;
          for (const missionID of tx.state.missions) {
            if (missionID === mission.id) continue;
            const current = (await tx.readMission(missionID)) as Mission | undefined;
            if (current?.status === "active") activeNow += 1;
          }
          if (activeNow >= maxRunning) {
            throw new Error(
              `max-running: Concurrency limit reached: ${activeNow} active mission(s), maxRunning=${maxRunning}.`,
            );
          }
          await tx.writeMission(updated);
          if (mission.owner && mission.owner !== sessionID) {
            const previous = tx.state.roster[mission.owner];
            if (previous) clearRosterLifecycle(previous);
          }
          tx.state.roster[sessionID] = { role: "worker", mission: mission.id, status: "active" };
        },
        { type: "mission-spawned", missionID: mission.id, sessionID, worktree: directory, branch: mission.branch, ...(spawnBase ? { spawnBase } : {}) },
      );
    } catch (error) {
      await cleanupSpawnArtifacts(directory, sessionID);
      if (branchCreated) await removeCreatedBranch(mission.branch);
      const message = errorMessage(error);
      if (message.startsWith("max-running:")) {
        return fail("max-running", message.slice("max-running:".length).trim());
      }
      if (isForeignTowerStateError(error)) return fail("foreign-state", error.message);
      return fail("store-error", message);
    }

    try {
      await sessions.prompt({ sessionID, text: workerBrief(updated) });
    } catch (error) {
      return fail(
        "prompt-failed",
        `Worker session ${sessionID} was created but the briefing failed: ${errorMessage(error)}`,
      );
    }

    await noteProgress();
    return {
      ok: true,
      message: `Spawned ${mission.id} on ${mission.branch} in ${directory}.`,
      data: { mission: updated, sessionID, worktree: directory },
    };
  }

  const service: MissionService = {
    async importItems(input) {
      if (!options.importWorkItems) return fail("importer-disabled", "The optional work item importer is disabled.");
      const source = input.source ?? options.workItemSource;
      if (!source) return fail("source-required", "Provide a local source or configure workItemSource.");
      const imported = await options.importWorkItems.read({
        source,
        ...(input.format ? { format: input.format } : {}),
        ...(input.pattern ?? options.workItemPattern ? { pattern: input.pattern ?? options.workItemPattern } : {}),
        ...(input.scopeMap ? { scopeMap: input.scopeMap } : {}),
      });
      if (!imported.ok) return fail(imported.reason, imported.message);
      return service.planItems({
        items: imported.data.items,
        source: imported.data.source,
        itemSources: imported.data.sources,
        ...(input.apply ? { apply: true } : {}),
      });
    },

    async planItems(input) {
      const state = await readState();
      if (!state || state.mode !== "on" || !state.base) return fail("mode-off", "Tower is off or has no base.");
      if (input.apply && !ticketGraph) {
        return fail("ticket-graph-off", "Enable the ticketGraph plugin option before applying work items.");
      }
      const planned = new TicketGraphPlanner().preview(input.items, { base: state.base });
      if (!planned.ok) return fail(planned.reason, planned.message);
      if (!input.apply) {
        return {
          ok: true,
          message: `Validated ${planned.data.missions.length} work item(s); no state was written.`,
          data: planned.data,
        };
      }

      const existing = (await store.listMissions()) as Mission[];
      for (const mission of planned.data.missions) {
        const owner = existing.find((candidate) => candidate.id === mission.id);
        if (owner) return fail("mission-exists", `Mission id already exists: ${mission.id}`);
        const branchOwner = existing.find((candidate) => candidate.branch === mission.branch);
        if (branchOwner) return fail("branch-exists", `Branch ${mission.branch} is already used by mission ${branchOwner.id}.`);
        if (await git.branchExists(mission.branch)) {
          return fail("branch-exists", `Branch already exists: ${mission.branch}`);
        }
      }
      const timestamp = now();
      const missions = planned.data.missions.map((mission) => ({
        ...workItemMission(mission, timestamp),
        ...(input.itemSources?.[mission.id] ? { ticketSource: input.itemSources[mission.id] } : {}),
      }));
      try {
        await store.transaction(
          async (tx) => {
            for (const mission of missions) {
              if (tx.state.missions.includes(mission.id) || (await tx.readMission(mission.id))) {
                throw new Error(`mission-exists: Mission id already exists: ${mission.id}`);
              }
            }
            for (const mission of missions) await tx.writeMission(mission);
          },
          { type: "work-items-applied", ids: missions.map((mission) => mission.id) },
        );
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("mission-exists:")) {
          return fail("mission-exists", error.message.slice("mission-exists:".length).trim());
        }
        if (isForeignTowerStateError(error)) return fail("foreign-state", error.message);
        return fail("store-error", errorMessage(error));
      }
      await noteProgress();
      return {
        ok: true,
        message: `Applied ${missions.length} work item(s) as missions.`,
        data: { ...planned.data, applied: missions },
      };
    },

    async lifecycle(input) {
      const state = await readState();
      if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
      const entry = state.roster[input.sessionID];
      const isFinalReviewer =
        entry?.role === "reviewer" &&
        !entry.mission &&
        state.finalReview?.status === "pending" &&
        state.finalReview.reviewerSessionID === input.sessionID;
      if (!entry || (entry.role !== "worker" && entry.role !== "reviewer") || (!entry.mission && !isFinalReviewer)) {
        return fail("not-roster", `Session ${input.sessionID} is not a Tower worker or reviewer.`);
      }
      const rosterMissionID = entry.mission ?? "final-review";
      if (
        input.state === "interrupted" &&
        typeof entry.expectedInterrupt === "string" &&
        entry.expectedInterrupt.length > 0
      ) {
        await store.updateState(
          (current) => {
            const roster = current.roster[input.sessionID];
            if (roster) delete roster.expectedInterrupt;
          },
          {
            type: "session-lifecycle-expected-interrupt",
            sessionID: input.sessionID,
            missionID: rosterMissionID,
            expected: entry.expectedInterrupt,
          },
        );
        return { ok: true, message: `Ignored expected interrupt for ${rosterMissionID}.` };
      }
      const mission = entry.mission ? await readMission(entry.mission) : undefined;
      const isDeath = input.state === "failed" || input.state === "interrupted";
      if (!isDeath) {
        if (isFinalReviewer) {
          return { ok: true, message: "No lifecycle update is needed for the final reviewer." };
        }
        if (!mission) return fail("not-found", `Mission not found: ${entry.mission}`);
        const review = entry.role === "reviewer" ? await store.readReview(mission.id) : undefined;
        const expectsCompletion = entry.role === "worker"
          ? mission.status === "active"
          : mission.status === "completed" && review?.status === "pending" && review.reviewerSessionID === input.sessionID;
        if (!expectsCompletion) return { ok: true, message: "No lifecycle update is needed." };
      }
      const missionID = mission?.id ?? rosterMissionID;
      let lifecycle: NonNullable<RosterEntry["lifecycle"]>;
      if (input.state === "idle") {
        lifecycle = entry.role === "worker" ? "idle-without-complete" : "idle-without-review";
      } else if (input.state === "failed") {
        lifecycle = "execution-failed";
      } else {
        lifecycle = "execution-interrupted";
      }
      if (entry.status === "released" && entry.lifecycle === lifecycle && (!isDeath || entry.diedAt)) {
        return { ok: true, message: `Lifecycle state ${lifecycle} was already recorded.` };
      }
      await store.updateState(
        (current) => {
          const roster = current.roster[input.sessionID];
          if (!roster) return;
          roster.status = "released";
          roster.lifecycle = lifecycle;
          if (input.detail) roster.lifecycleDetail = input.detail;
          roster.lifecycleAt = now();
          if (isDeath) {
            roster.diedAt = now();
            roster.deathStatus = input.state;
            if (input.detail !== undefined) roster.deathReason = input.detail.slice(0, 500);
            delete roster.expectedInterrupt;
          }
        },
        { type: "session-lifecycle", sessionID: input.sessionID, missionID, lifecycle, detail: input.detail },
      );
      await notifyTower(`Session ${input.sessionID} for ${missionID}: ${lifecycle}.`);
      return { ok: true, message: `Recorded ${lifecycle} for ${missionID}.` };
    },

    async plan(input) {
      const state = await readState();
      if (!state || state.mode !== "on" || !state.base) return fail("mode-off", "Tower is off or has no base.");
      if (!(await git.branchExists(state.base))) return fail("base-not-local", `Base "${state.base}" is not a local branch.`);
      if (input.missions.length === 0) return fail("no-missions", "No missions were provided.");

      const existing = (await store.listMissions()) as Mission[];
      const existingById = new Map(existing.map((mission) => [mission.id, mission]));
      const planned: Mission[] = [];
      const seen = new Set<string>();

      for (const entry of input.missions) {
        if (!MISSION_ID_PATTERN.test(entry.id)) return fail("invalid-id", `Invalid mission id: ${entry.id}`);
        if (seen.has(entry.id) || existingById.has(entry.id)) return fail("duplicate-id", `Mission id already exists: ${entry.id}`);
        if (!/^[\x20-\x7E]+$/.test(entry.title)) return fail("title-not-ascii", `Mission title must be ASCII: ${entry.title}`);
        if (
          entry.kind !== undefined &&
          entry.kind !== "build" &&
          entry.kind !== "survey" &&
          entry.kind !== "artifact"
        ) {
          return fail("invalid-kind", `Mission ${entry.id} kind must be "build", "survey", or "artifact".`);
        }

        const scope = normalizeScope(entry.scope);
        const scopeError = validateScope(scope);
        if (scopeError) return fail("invalid-scope", scopeError);

        const slug = slugify(entry.title);
        const branch = `feat/${slug}`;
        if (await git.branchExists(branch)) return fail("branch-exists", `Branch already exists: ${branch}`);
        const branchOwner = existing.find((mission) => mission.branch === branch);
        if (branchOwner) {
          return fail("branch-exists", `Branch ${branch} is already used by mission ${branchOwner.id} (${branchOwner.status}).`);
        }
        if (planned.some((mission) => mission.branch === branch)) {
          return fail("duplicate-branch", `Two planned missions would use ${branch}.`);
        }

        const tasks = taskList(entry.tasks);
        if (new Set(tasks.map((task) => task.id)).size !== tasks.length) {
          return fail("duplicate-task", `Duplicate task id in mission ${entry.id}.`);
        }

        const overlaps = [...existing, ...planned].filter(
          (other) => !store.isTerminalMission(other.status) && scopesOverlap(scope, other.scope),
        );
        const deps = [...new Set(entry.deps ?? [])];
        const notes: string[] = [];
        for (const overlap of overlaps) {
          if (!deps.includes(overlap.id)) {
            deps.push(overlap.id);
            notes.push(`auto-merge-dep:${overlap.id}`);
          }
        }

        const timestamp = now();
        planned.push({
          id: entry.id,
          title: entry.title,
          slug,
          kind: entry.kind ?? "build",
          base: state.base,
          scope,
          deps,
          tasks,
          status: "planned",
          branch,
          worktree: null,
          owner: null,
          context: entry.context ?? "",
          notes,
          blockers: [],
          completionTip: null,
          reviewRound: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
        seen.add(entry.id);
      }

      const known = new Set([...existingById.keys(), ...seen]);
      for (const mission of planned) {
        for (const dep of mission.deps) {
          if (!known.has(dep)) return fail("unknown-dep", `Mission ${mission.id} depends on unknown mission ${dep}.`);
        }
      }

      await store.transaction(
        async (tx) => {
          for (const mission of planned) await tx.writeMission(mission);
        },
        { type: "missions-planned", ids: planned.map((mission) => mission.id) },
      );

      await noteProgress();
      return { ok: true, message: `Planned ${planned.length} mission(s).`, data: { missions: planned } };
    },

    async spawn(input) {
      return withSpawnLock(() => spawnMission(input));
    },

    async spawnFrontier(input) {
      const state = await readState();
      if (!state || state.mode !== "on" || !state.base) return fail("mode-off", "Tower is off or has no base.");
      const missions = ((await store.listMissions()) as Mission[]).sort((a, b) => a.id.localeCompare(b.id));
      const active = missions.filter((mission) => mission.status === "active");
      const data: FrontierSpawnData = { ready: [], spawned: [], skipped: [], blocked: [] };
      for (const mission of missions) {
        if (mission.status !== "planned") {
          data.skipped.push({ missionID: mission.id, reason: mission.status === "active" ? "already-active" : "not-planned" });
          continue;
        }
        const unmerged = unmergedDependencies(mission, missions);
        if (unmerged.length > 0) {
          data.blocked.push({ missionID: mission.id, reason: "deps-unmerged", deps: unmerged });
          continue;
        }
        if (activeScopeConflict(mission, active)) {
          data.skipped.push({ missionID: mission.id, reason: "scope-busy" });
          continue;
        }
        data.ready.push(mission.id);
        if (active.length >= maxRunning) {
          data.skipped.push({ missionID: mission.id, reason: "max-running" });
          continue;
        }
        const outcome = await launchMission(mission, active, input.model);
        if ("spawned" in outcome) data.spawned.push(outcome.spawned);
        else data.skipped.push(outcome.skipped);
      }
      return {
        ok: true,
        message: `Frontier ready=${data.ready.length}, spawned=${data.spawned.length}, skipped=${data.skipped.length}, blocked=${data.blocked.length}.`,
        data,
      };
    },

    async complete(input) {
      const state = await readState();
      if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
      const mission = await readMission(input.missionID);
      if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
      if (mission.status !== "active" && !needsWorkerConflictResolution(mission)) {
        return fail("not-active", `Mission ${mission.id} is ${mission.status}.`);
      }
      const roster = state.roster[input.sessionID];
      if (!roster || roster.role !== "worker" || roster.mission !== mission.id) {
        return fail("not-worker", `Session ${input.sessionID} is not the worker for ${mission.id}.`);
      }
      if (input.keyArtifacts !== undefined && !Array.isArray(input.keyArtifacts)) {
        return fail("invalid-artifacts", "keyArtifacts must be an array of repository-relative paths.");
      }
      const rawKeyArtifacts = input.keyArtifacts ?? [];
      if (mission.kind !== "artifact" && rawKeyArtifacts.length > 0) {
        return fail("invalid-artifacts", `Mission ${mission.id} is a ${mission.kind} mission and does not accept keyArtifacts.`);
      }
      if (mission.kind === "artifact" && rawKeyArtifacts.length === 0) {
        return fail("missing-artifacts", `Artifact mission ${mission.id} requires at least one keyArtifacts path.`);
      }
      if (!mission.worktree) return fail("no-worktree", `Mission ${mission.id} has no worktree.`);
      if (!(await git.isClean(mission.worktree))) return fail("worktree-dirty", "The mission worktree has uncommitted changes.");
      const done = new Set(input.tasksDone ?? []);
      const open = mission.tasks.filter((task) => !task.done && !done.has(task.id));
      if (open.length > 0) return fail("open-tasks", `Incomplete tasks: ${open.map((task) => task.id).join(", ")}.`);
      const worktreeTip = await git.head(mission.worktree);
      let completionTip = worktreeTip;
      let keyArtifacts: string[] | undefined;
      let artifactChanged: string[] = [];
      if (mission.kind === "survey") {
        const diff = await surveyDiff(mission);
        if (!diff.exists) {
          return fail("branch-missing", `Mission ${mission.id} branch ${mission.branch} does not exist.`);
        }
        if (diff.changed.length > 0) return surveyChangeFailure(mission, diff.changed);
        if (diff.tip && worktreeTip !== diff.tip) {
          return fail(
            "tip-moved",
            `Mission ${mission.id} worktree HEAD ${worktreeTip} does not match branch ${mission.branch} at ${diff.tip}.`,
          );
        }
      } else if (mission.kind === "artifact") {
        const parsed = normalizeArtifactPaths(rawKeyArtifacts);
        if (!parsed.ok) return fail("invalid-artifacts", parsed.message);
        keyArtifacts = parsed.paths;
        if (!(await git.branchExists(mission.branch))) {
          return fail("branch-missing", `Mission ${mission.id} branch ${mission.branch} does not exist.`);
        }
        completionTip = await git.branchTip(mission.branch);
        if (worktreeTip !== completionTip) {
          return fail(
            "tip-moved",
            `Mission ${mission.id} worktree HEAD ${worktreeTip} does not match branch ${mission.branch} at ${completionTip}.`,
          );
        }
        const baseTip = await git.branchTip(mission.base);
        const diffBase = await missionDiffBase(mission, baseTip, completionTip);
        artifactChanged = (await git.changedFiles(diffBase, completionTip)).map(normalizeRepoPath);
        const changedSet = new Set(artifactChanged);
        const outsideScope = keyArtifacts.filter((path) => !isInScope(path, mission.scope));
        if (outsideScope.length > 0) {
          return fail(
            "invalid-artifacts",
            `keyArtifacts for mission ${mission.id} must stay inside scope (${mission.scope.join(", ")}): ${outsideScope.join(", ")}.`,
          );
        }
        const notInDiff = keyArtifacts.filter((path) => !changedSet.has(path));
        if (notInDiff.length > 0) {
          return fail(
            "invalid-artifacts",
            `keyArtifacts for mission ${mission.id} must appear in the committed branch diff ${diffBase}..${completionTip}: ${notInDiff.join(", ")}.`,
          );
        }
        if (git.isBlob) {
          const notBlobs: string[] = [];
          for (const path of keyArtifacts) {
            if (!(await git.isBlob(completionTip, path))) notBlobs.push(path);
          }
          if (notBlobs.length > 0) {
            return fail(
              "invalid-artifacts",
              `keyArtifacts for mission ${mission.id} must name files present as blobs at tip ${completionTip}: ${notBlobs.join(", ")}.`,
            );
          }
        }
      } else {
        const commitBase = await missionDiffBase(mission, mission.base, worktreeTip);
        if (!(await git.hasCommitsSince(commitBase, mission.worktree))) {
          return fail("no-commits", `No commits since ${commitBase}.`);
        }
      }
      if (!input.summary.trim()) return fail("no-report", "A completion summary is required.");
      const completionReport =
        mission.kind === "artifact" && keyArtifacts
          ? artifactCompletionReport(input.summary.trim(), keyArtifacts, artifactChanged, completionTip)
          : input.summary.trim();
      const updated: Mission = {
        ...mission,
        status: "completed",
        completionTip,
        completionReport,
        ...(mission.kind === "artifact" && keyArtifacts ? { keyArtifacts } : {}),
        blockers: mission.blockers.filter((blocker) => !isConflictBlocker(blocker)),
        tasks: mission.tasks.map((task) => ({ ...task, done: true })),
        updatedAt: now(),
      };
      await store.transaction(
        async (tx) => {
          await tx.writeMission(updated);
          tx.state.roster[input.sessionID] = { ...roster, status: "released" };
        },
        {
          type: "mission-completed",
          missionID: mission.id,
          sessionID: input.sessionID,
          tip: completionTip,
          kind: mission.kind,
          ...(mission.kind === "artifact" && keyArtifacts ? { keyArtifacts } : {}),
        },
      );

      await notifyTower(`Mission ${mission.id} completed at ${completionTip}: ${updated.completionReport}`);
      await noteProgress();
      return { ok: true, message: `Mission ${mission.id} completed at ${completionTip}.`, data: { mission: updated, tip: completionTip } };
    },

    async sendMessage(input) {
      if (typeof input.subject !== "string" || input.subject.trim() === "") {
        return fail("invalid-input", "A non-empty subject is required.");
      }
      if (input.subject.trim().length > MAX_SUBJECT_LENGTH) {
        return fail("invalid-input", `Subject exceeds ${MAX_SUBJECT_LENGTH} characters.`);
      }
      if (typeof input.body !== "string" || input.body.trim() === "") {
        return fail("invalid-input", "A non-empty body is required.");
      }
      if (input.body.trim().length > MAX_BODY_LENGTH) {
        return fail("invalid-input", `Body exceeds ${MAX_BODY_LENGTH} characters.`);
      }
      const state = await readState();
      if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
      const entry = state.roster[input.sessionID];
      if (!entry || entry.status !== "active") {
        return fail("not-roster", `Session ${input.sessionID} is not an active Tower roster member.`);
      }
      const id = newRecordID();
      const message: InboxMessage = {
        id,
        from: input.sessionID,
        fromRole: entry.role,
        ...(entry.mission ? { missionID: entry.mission } : {}),
        subject: input.subject.trim(),
        body: input.body.trim(),
        sentAt: now(),
        read: false,
      };
      await store.writeInbox(message);
      await store.appendLog({
        type: "inbox-sent",
        id,
        from: input.sessionID,
        fromRole: entry.role,
        ...(message.missionID ? { missionID: message.missionID } : {}),
        subject: message.subject,
      });
      const previewBody =
        message.body.length > MAX_NOTIFY_BODY_LENGTH
          ? `${message.body.slice(0, MAX_NOTIFY_BODY_LENGTH)}…`
          : message.body;
      await notifyTower(
        `Inbox message from ${entry.role} ${input.sessionID}: ${message.subject}\n${previewBody}`,
      ).catch(() => undefined);
      return {
        ok: true,
        message: `Sent inbox message ${id} from ${entry.role} ${input.sessionID}.`,
        data: { id },
      };
    },

    async recordFinding(input) {
      const validated = validateFinding(input.finding);
      if (typeof validated === "string") return fail("invalid-findings", validated);
      if (typeof validated.details !== "string" || validated.details.trim() === "") {
        return fail("invalid-input", "details is required and must be a non-empty string.");
      }
      const state = await readState();
      if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
      const entry = state.roster[input.sessionID];
      if (!entry || entry.status !== "active") {
        return fail("not-roster", `Session ${input.sessionID} is not an active Tower roster member.`);
      }
      const id = newRecordID();
      const record: StoredFinding = {
        id,
        from: input.sessionID,
        fromRole: entry.role,
        ...(entry.mission ? { missionID: entry.mission } : {}),
        createdAt: now(),
        ...validated,
      };
      await store.writeFinding(record);
      await store.appendLog({
        type: "finding-recorded",
        id,
        from: input.sessionID,
        fromRole: entry.role,
        ...(record.missionID ? { missionID: record.missionID } : {}),
        findingType: validated.type,
        title: validated.title,
      });
      return {
        ok: true,
        message: `Recorded ${validated.type} finding ${id} from ${entry.role} ${input.sessionID}: ${validated.title}`,
        data: { id },
      };
    },

    async requestReview(input) {
      const state = await readState();
      if (!state || state.mode !== "on" || !state.base) return fail("mode-off", "Tower is off or has no base.");
      const mission = await readMission(input.missionID);
      if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
      if (mission.kind === "survey") {
        return fail("not-reviewable", `Mission ${mission.id} is a read-only survey and does not need a review.`);
      }
      if (mission.status !== "completed") return fail("not-completed", `Mission ${mission.id} is ${mission.status}.`);
      if (!mission.completionTip) return fail("no-tip", `Mission ${mission.id} has no completion tip.`);
      const existingReview = await store.readReview(mission.id);
      if (existingReview?.status === "pending") {
        return fail("review-pending", `Review round ${existingReview.round} is still pending for ${mission.id}.`);
      }
      if (mission.reviewRound >= reviewLimit) return fail("rework-limit", `Mission ${mission.id} reached the ${reviewLimit}-round review limit.`);

      const round = mission.reviewRound + 1;
      let reviewDirectory: string;
      try {
        const created = await worktree.create({
          name: `review-${mission.slug}-r${round}`,
          ref: mission.completionTip,
        });
        reviewDirectory = created.directory;
        if ((await git.head(reviewDirectory)) !== mission.completionTip) {
          await worktree.remove({ directory: reviewDirectory, force: true }).catch(() => undefined);
          return fail("tip-moved", `Review worktree is not at ${mission.completionTip}.`);
        }
      } catch (error) {
        return fail("review-worktree-failed", errorMessage(error));
      }

      let reviewerSessionID: string;
      try {
        reviewerSessionID = await sessions.create({
          agent,
          model: options.reviewerModel ?? input.model ?? options.model,
          directory: reviewDirectory,
          title: `Tower review ${mission.id} r${round}`,
          permissions: REVIEWER_PERMISSIONS,
        });
      } catch (error) {
        await worktree.remove({ directory: reviewDirectory, force: true }).catch(() => undefined);
        return fail("reviewer-session-failed", errorMessage(error));
      }

      const review: ReviewFile = {
        missionID: mission.id,
        tip: mission.completionTip,
        status: "pending",
        merge: null,
        reviewerSessionID,
        round,
        findings: [],
        worktree: reviewDirectory,
        requestedAt: now(),
      };
      const updated: Mission = { ...mission, reviewRound: round, updatedAt: now() };
      await store.transaction(
        async (tx) => {
          await tx.writeMission(updated);
          await tx.writeReview(review);
          tx.state.roster[reviewerSessionID] = { role: "reviewer", mission: mission.id, status: "active" };
        },
        { type: "review-requested", missionID: mission.id, round, reviewerSessionID, tip: review.tip },
      );

      try {
        const history = await store.listReviewHistory(mission.id);
        await sessions.prompt({
          sessionID: reviewerSessionID,
          text: reviewerBrief(updated, review, mission.base, history),
        });
      } catch (error) {
        return fail(
          "reviewer-prompt-failed",
          `Reviewer session ${reviewerSessionID} was created but the briefing failed: ${errorMessage(error)}`,
        );
      }

      await noteProgress();
      return {
        ok: true,
        message: `Review round ${round} requested for ${mission.id} at ${review.tip}.`,
        data: { mission: updated, review, sessionID: reviewerSessionID },
      };
    },

    async review(input) {
      if (input.status !== "clean" && input.status !== "hold" && input.status !== "fix-then-merge") {
        return fail("invalid-verdict", `Review status must be clean, hold, or fix-then-merge: ${String(input.status)}.`);
      }
      const validated = validateFindings(input.findings ?? []);
      if (!validated.ok) return fail("invalid-findings", validated.message);
      const findings = validated.findings;
      const state = await readState();
      if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
      const mission = await readMission(input.missionID);
      if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
      if (mission.status !== "completed") return fail("not-completed", `Mission ${mission.id} is ${mission.status}.`);
      const review = await store.readReview(input.missionID);
      if (!review || review.status !== "pending") return fail("no-pending-review", `No pending review for ${mission.id}.`);
      if (mission.reviewRound !== review.round) {
        return fail("review-round-mismatch", `Mission round ${mission.reviewRound} does not match review round ${review.round}.`);
      }
      const roster = state.roster[input.sessionID];
      if (
        !roster ||
        roster.role !== "reviewer" ||
        roster.mission !== mission.id ||
        review.reviewerSessionID !== input.sessionID
      ) {
        return fail("not-reviewer", `Session ${input.sessionID} is not the reviewer for ${mission.id}.`);
      }
      if (review.worktree && (await git.head(review.worktree)) !== review.tip) {
        return fail("tip-moved", `Review worktree moved from ${review.tip}.`);
      }

      const completedReview: ReviewFile = {
        ...review,
        status: input.status,
        merge: input.status === "clean" ? "merge" : input.status,
        findings,
        summary: input.summary,
        completedAt: now(),
      };
      const updated: Mission = {
        ...mission,
        status: input.status === "clean" ? "completed" : "active",
        blockers: mission.blockers,
        updatedAt: now(),
      };

      await store.transaction(
        async (tx) => {
          await tx.writeReview(completedReview);
          await tx.writeMission(updated);
          const current = tx.state.roster[input.sessionID];
          if (current) {
            current.status = "released";
            clearRosterLifecycleKeepingInterrupt(current);
          }
          if (input.status !== "clean") {
            reactivateWorker(tx, mission);
          }
        },
        { type: "review-completed", missionID: mission.id, status: input.status, round: review.round, tip: review.tip },
      );
      // State is committed first; archiving is idempotent per round and only
      // adds reviewer context for the next round, so archive failure is logged
      // and must not fail the review.
      try {
        await store.archiveReview(completedReview);
      } catch (error) {
        await store
          .appendLog({
            type: "review-archive-failed",
            missionID: mission.id,
            round: review.round,
            error: errorMessage(error),
          })
          .catch(() => undefined);
      }

      await notifyTower(
        `Review ${input.status} for ${mission.id} at ${review.tip}. ${input.summary ?? ""}`.trim(),
      ).catch(() => undefined);
      if (input.status !== "clean" && mission.owner) {
        try {
          await sessions.prompt({
            sessionID: mission.owner,
            text: `Reviewer returned ${input.status} for ${mission.id}. Fix the findings, commit, and call TowerComplete again.\nFindings:\n${findings.map(formatFinding).join("\n") || "(none)"}`,
            delivery: "steer",
          });
        } catch (error) {
          return fail(
            "worker-prompt-failed",
            `Review ${input.status} was recorded for ${mission.id}, but the worker could not be prompted: ${errorMessage(error)}`,
          );
        }
      }

      await noteProgress();
      return { ok: true, message: `Review ${input.status} recorded for ${mission.id}.`, data: { mission: updated, review: completedReview } };
    },

    async merge(input: {
      missionID: string;
      model?: SessionModel;
      dryRun?: boolean;
    }): Promise<ServiceResult<MergeResult | MergePrecheckResult>> {
      type GateOutcome =
        | {
            ok: true;
            state: TowerState;
            mission: Mission;
            worker: RosterEntry;
            baseTip: string;
            missionTip: string | null;
            reviewBinding?: ReviewBindingKind;
            mergeTouched: string[];
          }
        | { ok: false; reason: string; message: string };

      const evaluateGates = async (): Promise<GateOutcome> => {
        const state = await readState();
        if (!state || state.mode !== "on" || !state.base) return fail("mode-off", "Tower is off or has no base.");
        const mission = await readMission(input.missionID);
        if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
        if (mission.base !== state.base) {
          return fail("base-mismatch", `Mission base ${mission.base} does not match Tower base ${state.base}.`);
        }

        if (mission.status !== "completed") return fail("not-completed", `Mission ${mission.id} is ${mission.status}.`);
        if (mission.tasks.some((task) => !task.done)) return fail("open-tasks", `Mission ${mission.id} still has open tasks.`);
        if (mission.blockers.length > 0) return fail("blockers", `Mission ${mission.id} has blockers: ${mission.blockers.join("; ")}`);

        const worker = mission.owner ? state.roster[mission.owner] : undefined;
        if (worker?.status === "active" && (await isWorkerRunning(mission))) {
          return fail("worker-busy", `Worker ${mission.owner} is still active.`);
        }
        if (!mission.owner || !worker || worker.role !== "worker") {
          return fail("worker-unknown", `No roster worker found for ${mission.id}.`);
        }

        for (const depID of mission.deps) {
          const dep = await readMission(depID);
          if (!dep || (dep.status !== "merged" && dep.status !== "abandoned")) {
            return fail("deps-unmerged", `Dependency ${depID} is ${dep?.status ?? "missing"}.`);
          }
        }

        if (mission.kind === "survey") {
          const branchExists = await git.branchExists(mission.branch);
          const mergedTip = await git.branchTip(state.base);
          if (branchExists) {
            const branchOwners = ((await store.listMissions()) as Mission[]).filter(
              (candidate) => candidate.id !== mission.id && candidate.branch === mission.branch,
            );
            if (branchOwners.length > 0) {
              return fail(
                "branch-owned",
                `Branch ${mission.branch} is also owned by ${branchOwners.map((owner) => `${owner.id}(${owner.status})`).join(", ")}.`,
              );
            }
            const diff = await surveyDiff(mission);
            if (diff.changed.length > 0) return surveyChangeFailure(mission, diff.changed);
          }
          return { ok: true, state, mission, worker, baseTip: mergedTip, missionTip: null, mergeTouched: [] };
        }

        if (!(await git.branchExists(mission.branch))) return fail("branch-missing", `Branch ${mission.branch} does not exist.`);
        const branchOwners = ((await store.listMissions()) as Mission[]).filter(
          (candidate) => candidate.id !== mission.id && candidate.branch === mission.branch,
        );
        if (branchOwners.length > 0) {
          return fail(
            "branch-owned",
            `Branch ${mission.branch} is also owned by ${branchOwners.map((owner) => `${owner.id}(${owner.status})`).join(", ")}.`,
          );
        }

        const baseTip = await git.branchTip(state.base);
        const missionTip = await git.branchTip(mission.branch);
        if (!(await git.isAncestor(baseTip, missionTip))) {
          return fail("stale-base", `${state.base} has commits that ${mission.branch} does not contain.`);
        }

        let reviewBinding: ReviewBindingKind | undefined;
        if (mission.kind === "artifact") {
          const acceptance = mission.acceptance;
          if (!acceptance || Array.isArray(acceptance)) {
            return fail(
              "no-acceptance",
              `Artifact mission ${mission.id} has no acceptance; record one with TowerMission action "accept" before merging.`,
            );
          }
          if (!mission.completionTip || missionTip !== mission.completionTip) {
            return fail(
              "tip-moved",
              `Branch tip ${missionTip} moved after completion ${mission.completionTip ?? "(none)"} for artifact mission ${mission.id}.`,
            );
          }
          if (acceptance.acceptanceTip !== mission.completionTip) {
            return fail(
              "completion-tip-mismatch",
              `Acceptance tip ${acceptance.acceptanceTip} does not match completion tip ${mission.completionTip} for mission ${mission.id}.`,
            );
          }
        } else {
          const review = await store.readReview(mission.id);
          if (!review) return fail("no-review", `Mission ${mission.id} has no review.`);
          if (review.status === "hold" || review.status === "fix-then-merge") {
            return fail("review-hold", `Review is ${review.status}.`);
          }
          if (review.status !== "clean") return fail("not-clean", `Review is ${review.status}.`);
          if (review.merge !== "merge") return fail("review-not-approved", "Review did not approve a merge.");
          if (missionTip !== mission.completionTip) return fail("tip-moved", `Branch tip ${missionTip} moved after completion.`);
          reviewBinding = reviewBindingFor(mission, review.tip, missionTip);
          if (reviewBinding === "stale-tip") {
            return fail("tip-moved", `Review tip ${review.tip} does not match ${missionTip}.`);
          }
        }

        const diffBase = await missionDiffBase(mission, baseTip, missionTip);
        const scopeChanged = (await git.changedFiles(diffBase, missionTip)).map(normalizeRepoPath);
        const outside = scopeChanged.filter((path) => !isInScope(path, mission.scope));
        if (outside.length > 0) {
          return fail("out-of-scope", `Out-of-scope files: ${outside.join(", ")}.`);
        }

        const currentBranch = await git.currentBranch();
        if (currentBranch !== state.base) {
          return fail("base-mismatch", `Main checkout is on ${currentBranch ?? "detached"}, expected ${state.base}.`);
        }

        if (git.mergeInProgress && (await git.mergeInProgress(store.canonical))) {
          return fail("repo-busy", `Main checkout ${store.canonical} already has a merge in progress.`);
        }

        const mergeTouched =
          diffBase === baseTip
            ? scopeChanged
            : (await git.changedFiles(baseTip, missionTip)).map(normalizeRepoPath);
        const dirty = (await git.dirtyFiles(store.canonical)).map(normalizeRepoPath);
        const collisions = dirty.filter((path) => mergeTouched.includes(path));
        if (collisions.length > 0) {
          return fail("base-dirty", `Uncommitted base changes would be overwritten: ${collisions.join(", ")}.`);
        }

        return {
          ok: true,
          state,
          mission,
          worker,
          baseTip,
          missionTip,
          ...(reviewBinding ? { reviewBinding } : {}),
          mergeTouched,
        };
      };

      const gate = await evaluateGates();
      if (input.dryRun) {
        if (!gate.ok) {
          return {
            ok: true,
            message: `Merge precheck for ${input.missionID}: not ready (${gate.reason}); pre-merge gates only, merge conflicts not predicted.`,
            data: { ready: false, blocks: [{ reason: gate.reason, message: gate.message }] },
          };
        }
        return {
          ok: true,
          message: `Merge precheck for ${input.missionID}: ready (pre-merge gates passed; merge conflicts not predicted).`,
          data: { ready: true, blocks: [] },
        };
      }
      if (!gate.ok) return fail(gate.reason, gate.message);

      const { state, mission, worker, mergeTouched } = gate;
      if (mission.kind === "survey") {
        const mergedTip = gate.baseTip;
        const updated: Mission = {
          ...mission,
          status: "merged",
          mergedAt: now(),
          mergedTip,
          updatedAt: now(),
        };
        await store.transaction(
          async (tx) => {
            await tx.writeMission(updated);
            tx.state.roster[mission.owner!] = { ...worker, status: "released" };
          },
          { type: "mission-merged", missionID: mission.id, branch: mission.branch, mergedTip, noop: true },
        );
        const advance = await advanceAfterMerge(mission.id, input.model);
        await noteProgress();
        return {
          ok: true,
          message: `Survey ${mission.id} merged as noop without touching ${state.base}; newly ready=${advance.newlyReady.length}, spawned=${advance.spawned.length}.`,
          data: { mission: updated, mergedTip, ...advance },
        };
      }

      const missionTip = gate.missionTip!;
      const reviewBinding = gate.reviewBinding;
      const headBefore = await git.head(store.canonical);
      const statusBefore = (await git.dirtyFiles(store.canonical)).map(normalizeRepoPath).sort();

      try {
        await git.mergeNoFf(store.canonical, missionTip, `merge: ${mission.id} ${mission.title}`);
      } catch (error) {
        const message = errorMessage(error);
        const inProgress = git.mergeInProgress ? await git.mergeInProgress(store.canonical) : true;
        if (!inProgress) {
          return fail("merge-failed", `Merge failed before a merge state was created: ${message}`);
        }
        let abortError: string | undefined;
        try {
          await git.abortMerge(store.canonical);
        } catch (abortFailure) {
          abortError = errorMessage(abortFailure);
        }
        let recovery: {
          ok: boolean;
          mergeInProgress?: boolean;
          headAfter?: string;
          statusAfter?: string[];
          detail?: string;
        };
        try {
          const stillInProgress = git.mergeInProgress ? await git.mergeInProgress(store.canonical) : false;
          const headAfter = await git.head(store.canonical);
          const statusAfter = (await git.dirtyFiles(store.canonical)).map(normalizeRepoPath).sort();
          const statusSame =
            statusAfter.length === statusBefore.length &&
            statusAfter.every((path, index) => path === statusBefore[index]);
          recovery = {
            ok: !stillInProgress && headAfter === headBefore && statusSame,
            mergeInProgress: stillInProgress,
            headAfter,
            statusAfter,
          };
        } catch (validationError) {
          recovery = {
            ok: false,
            detail: errorMessage(validationError),
          };
        }
        if (!recovery.ok) {
          await store
            .appendLog({
              type: "merge-recovery-required",
              missionID: mission.id,
              abortError,
              mergeInProgress: recovery.mergeInProgress,
              headBefore,
              headAfter: recovery.headAfter,
              statusBefore,
              statusAfter: recovery.statusAfter,
              detail: recovery.detail,
            })
            .catch(() => undefined);
          return fail(
            "recovery-required",
            `Merge failed and abort recovery could not be verified for ${mission.id}; inspect ${store.canonical} before retrying: ${message}`,
          );
        }
        const stillDirty = (await git.dirtyFiles(store.canonical)).map(normalizeRepoPath);
        const stillColliding = stillDirty.filter((path) => mergeTouched.includes(path));
        if (stillColliding.length > 0) {
          return fail("base-dirty", `Uncommitted base changes would be overwritten: ${stillColliding.join(", ")}.`);
        }
        await store.transaction(
          async (tx) => {
            const current = (await tx.readMission(mission.id)) as Mission;
            current.status = "blocked";
            current.blockers = Array.from(new Set([...current.blockers, `merge-conflict: ${message}`]));
            current.updatedAt = now();
            await tx.writeMission(current);
            reactivateWorker(tx, mission);
          },
          { type: "merge-conflict", missionID: mission.id },
        );
        await handOffToWorker(
          mission,
          mission.kind === "artifact"
            ? `Merge conflict for ${mission.id} on ${state.base}. TowerMerge aborted the merge. Rebase your branch on ${state.base} in your worktree, resolve the conflict, commit, then call TowerComplete again with keyArtifacts.`
            : `Merge conflict for ${mission.id} on ${state.base}. TowerMerge aborted the merge. Rebase your branch on ${state.base} in your worktree, resolve the conflict, commit, then call TowerComplete again.`,
        );
        return fail("merge-conflict", `Merge conflict; merge was aborted: ${message}`);
      }

      const mergedTip = await git.head(store.canonical);
      if (!(await git.isAncestor(missionTip, mergedTip))) {
        await store
          .appendLog({
            type: "merge-postcondition",
            missionID: mission.id,
            missionTip,
            mergedTip,
          })
          .catch(() => undefined);
        try {
          await notifyTower(
            `Merge for ${mission.id} finished but ${missionTip} is not in ${mergedTip}; inspect ${store.canonical} before continuing.`,
          );
        } catch {
          // Best-effort notification; the caller still receives recovery-required.
        }
        return fail(
          "recovery-required",
          `Merge finished but ${missionTip} is not in ${mergedTip}; mission ${mission.id} was not marked merged. Inspect ${store.canonical}.`,
        );
      }

      const branchNow = await git.branchTip(mission.branch);
      if (branchNow !== missionTip) {
        await store
          .appendLog({
            type: "merge-advanced",
            missionID: mission.id,
            branch: mission.branch,
            missionTip,
            branchTip: branchNow,
            mergedTip,
          })
          .catch(() => undefined);
        return fail(
          "tip-moved",
          mission.kind === "artifact"
            ? `Merged evaluated tip ${missionTip} for ${mission.id}, but branch ${mission.branch} advanced to ${branchNow}; run TowerRebase, then accept the new tip before merging.`
            : `Merged evaluated tip ${missionTip} for ${mission.id}, but branch ${mission.branch} advanced to ${branchNow}; run TowerRebase, then review again before merging.`,
        );
      }

      const updated: Mission = {
        ...mission,
        status: "merged",
        mergedAt: now(),
        mergedTip,
        updatedAt: now(),
      };
      await store.transaction(
        async (tx) => {
          await tx.writeMission(updated);
          tx.state.roster[mission.owner!] = { ...worker, status: "released" };
        },
        {
          type: "mission-merged",
          missionID: mission.id,
          branch: mission.branch,
          mergedTip,
          kind: mission.kind,
          ...(reviewBinding === "clean-rebase-waived" ? { review_waived: "yes" } : {}),
        },
      );
      const advance = await advanceAfterMerge(mission.id, input.model);
      await noteProgress();
      return {
        ok: true,
        message: `Merged ${mission.branch} into ${state.base} with --no-ff (${mergedTip}); newly ready=${advance.newlyReady.length}, spawned=${advance.spawned.length}.`,
        data: { mission: updated, mergedTip, ...advance },
      };
    },

    async rebase(input) {
      const state = await readState();
      if (!state || state.mode !== "on" || !state.base) return fail("mode-off", "Tower is off or has no base.");
      const mission = await readMission(input.missionID);
      if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
      if (mission.kind === "survey") {
        return fail("not-rebasable", `Mission ${mission.id} is a read-only survey and cannot be rebased.`);
      }
      if (mission.base !== state.base) {
        return fail("base-mismatch", `Mission base ${mission.base} does not match Tower base ${state.base}.`);
      }
      if (mission.status !== "completed") return fail("not-completed", `Mission ${mission.id} is ${mission.status}.`);
      if (!mission.worktree) return fail("no-worktree", `Mission ${mission.id} has no worktree.`);

      const worker = mission.owner ? state.roster[mission.owner] : undefined;
      if (worker?.status === "active" && (await isWorkerRunning(mission))) {
        return fail("worker-busy", `Worker ${mission.owner} is still active.`);
      }
      if (!(await git.isClean(mission.worktree))) return fail("worktree-dirty", "The mission worktree has uncommitted changes.");
      if ((await git.currentBranch()) !== state.base) {
        return fail("base-mismatch", `Main checkout is not on ${state.base}.`);
      }

      const baseTip = await git.branchTip(state.base);
      const missionTip = await git.head(mission.worktree);
      if (await git.isAncestor(baseTip, missionTip)) {
        await noteProgress();
        return { ok: true, message: `Mission ${mission.id} already contains ${state.base}.`, data: { mission, tip: missionTip } };
      }
      const fromCommit = (await git.branchExists(mission.branch)) ? await git.branchTip(mission.branch) : missionTip;
      const worktree = mission.worktree;
      const headBefore = await git.head(worktree);
      const branchBefore = await git.currentBranch(worktree);
      const statusBefore = (await git.dirtyFiles(worktree)).map(normalizeRepoPath).sort();

      try {
        await git.rebase(worktree, state.base);
      } catch (error) {
        const message = errorMessage(error);
        let abortError: string | undefined;
        try {
          await git.abortRebase(worktree);
        } catch (abortFailure) {
          abortError = errorMessage(abortFailure);
        }
        let recovery: {
          ok: boolean;
          rebaseInProgress?: boolean;
          headAfter?: string;
          branchAfter?: string | null;
          statusAfter?: string[];
          detail?: string;
        };
        try {
          const stillInProgress = git.rebaseInProgress ? await git.rebaseInProgress(worktree) : false;
          const headAfter = await git.head(worktree);
          const branchAfter = await git.currentBranch(worktree);
          const statusAfter = (await git.dirtyFiles(worktree)).map(normalizeRepoPath).sort();
          const statusSame =
            statusAfter.length === statusBefore.length &&
            statusAfter.every((path, index) => path === statusBefore[index]);
          recovery = {
            ok:
              !stillInProgress &&
              headAfter === headBefore &&
              branchAfter === branchBefore &&
              statusSame,
            rebaseInProgress: stillInProgress,
            headAfter,
            branchAfter,
            statusAfter,
          };
        } catch (validationError) {
          recovery = {
            ok: false,
            detail: errorMessage(validationError),
          };
        }
        if (!recovery.ok) {
          await store
            .appendLog({
              type: "rebase-recovery-required",
              missionID: mission.id,
              abortError,
              rebaseInProgress: recovery.rebaseInProgress,
              headBefore,
              headAfter: recovery.headAfter,
              branchBefore,
              branchAfter: recovery.branchAfter,
              statusBefore,
              statusAfter: recovery.statusAfter,
              detail: recovery.detail,
            })
            .catch(() => undefined);
          return fail(
            "recovery-required",
            `Rebase failed and abort recovery could not be verified for ${mission.id}; inspect ${worktree} before retrying: ${message}`,
          );
        }
        await store.transaction(
          async (tx) => {
            const current = (await tx.readMission(mission.id)) as Mission;
            current.status = "blocked";
            current.blockers = Array.from(new Set([...current.blockers, `rebase-conflict: ${message}`]));
            current.updatedAt = now();
            await tx.writeMission(current);
            reactivateWorker(tx, mission);
          },
          { type: "rebase-conflict", missionID: mission.id },
        );
        await handOffToWorker(
          mission,
          mission.kind === "artifact"
            ? `Rebase conflict for ${mission.id} onto ${state.base}. TowerRebase aborted the rebase. Rebase your branch on ${state.base} in your worktree, resolve the conflict, commit, then call TowerComplete again with keyArtifacts.`
            : `Rebase conflict for ${mission.id} onto ${state.base}. TowerRebase aborted the rebase. Rebase your branch on ${state.base} in your worktree, resolve the conflict, commit, then call TowerComplete again.`,
        );
        return fail("rebase-conflict", `Rebase conflict; rebase was aborted: ${message}`);
      }

      const newTip = await git.head(mission.worktree);
      const problems: string[] = [];
      if (!(await git.isClean(mission.worktree))) problems.push("the worktree is dirty");
      if ((await git.currentBranch(mission.worktree)) !== mission.branch) {
        problems.push("the mission branch is not checked out");
      }
      if ((await git.branchTip(mission.branch)) !== newTip) {
        problems.push("the worktree HEAD and mission branch tip differ");
      }
      if (problems.length > 0) {
        return fail(
          "recovery-required",
          `Rebase of ${mission.id} finished but postconditions failed (${problems.join("; ")}); no review waiver was recorded.`,
        );
      }
      const isArtifact = mission.kind === "artifact";
      const hadAcceptanceRecord = mission.acceptance !== undefined && !Array.isArray(mission.acceptance);
      const rebaseWaivers: RebaseWaiver[] = [...(mission.rebaseWaivers ?? []), { fromCommit, toCommit: newTip }];
      const updated: Mission = {
        ...mission,
        completionTip: newTip,
        lastRebaseAt: now(),
        ...(isArtifact ? {} : { rebaseWaivers }),
        updatedAt: now(),
      };
      if (isArtifact && hadAcceptanceRecord) delete updated.acceptance;
      await store.transaction(
        async (tx) => {
          await tx.writeMission(updated);
        },
        {
          type: "mission-rebased",
          missionID: mission.id,
          fromCommit,
          toCommit: newTip,
          tip: newTip,
          kind: mission.kind,
          ...(isArtifact ? { acceptanceCleared: hadAcceptanceRecord } : {}),
        },
      );
      await noteProgress();
      return {
        ok: true,
        message: isArtifact
          ? hadAcceptanceRecord
            ? `Rebased ${mission.branch} onto ${state.base} at ${newTip}; artifact acceptance was cleared and must be recorded again for the new tip.`
            : `Rebased ${mission.branch} onto ${state.base} at ${newTip}; no artifact acceptance was recorded for the old tip, so accept the new tip before merging.`
          : `Rebased ${mission.branch} onto ${state.base} at ${newTip}; conflict-free rebase waives the previous clean review.`,
        data: { mission: updated, tip: newTip },
      };
    },

    async teardown(input) {
      const state = await readState();
      const missions = input.missionID
        ? [await readMission(input.missionID)]
        : ((await store.listMissions()) as Mission[]);
      const selected = missions.filter((mission): mission is Mission => Boolean(mission));
      if (input.missionID && selected.length === 0) return fail("not-found", `Mission not found: ${input.missionID}`);

      const dirty: string[] = [];
      const removable: Array<{ mission: Mission; review: ReviewFile | undefined }> = [];
      for (const mission of selected) {
        const review = await store.readReview(mission.id);
        if (!mission.worktree && !review?.worktree) continue;

        const activeEntries = Object.entries(state?.roster ?? {}).filter(
          ([, entry]) =>
            entry.mission === mission.id &&
            entry.status === "active" &&
            (entry.role === "worker" || entry.role === "reviewer"),
        );
        for (const [sessionID] of activeEntries) {
          const inspection = await inspectSession(sessionID).catch(() => undefined);
          const live = inspection ? inspection.running : true;
          if (live) return fail("live-agent", `Mission ${mission.id} still has an active worker or reviewer.`);
        }

        const missionExists = mission.worktree ? await git.isRegisteredWorktree(mission.worktree) : false;
        const reviewWorktree = review?.worktree ?? null;
        const reviewExists = reviewWorktree ? await git.isRegisteredWorktree(reviewWorktree) : false;
        if (missionExists && !(await git.isClean(mission.worktree!))) dirty.push(mission.worktree!);
        if (reviewExists && reviewWorktree && !(await git.isClean(reviewWorktree))) dirty.push(reviewWorktree);
        removable.push({ mission, review });
      }

      if (dirty.length > 0 && !input.force && !input.dryRun) {
        return fail("worktree-dirty", `Dirty worktrees require force: ${dirty.join(", ")}.`);
      }

      const prefixes = selected.map((mission) => `review-${mission.slug}-`);
      const known = new Set(
        removable.flatMap(({ mission, review }) =>
          [mission.worktree, review?.worktree].filter((value): value is string => Boolean(value)),
        ),
      );
      await worktree.refresh();
      const orphans = (await worktree.list())
        .map((entry) => entry.directory)
        .filter((directory) => prefixes.some((prefix) => basename(directory).startsWith(prefix)) && !known.has(directory));

      const dirtyOrphans: string[] = [];
      for (const directory of orphans) {
        if (!(await git.isRegisteredWorktree(directory))) continue;
        if (await git.isClean(directory)) continue;
        if (input.force) continue;
        if (input.dryRun) {
          dirtyOrphans.push(directory);
          continue;
        }
        return fail("worktree-dirty", `Dirty orphan review worktree requires force: ${directory}.`);
      }

      if (input.dryRun) {
        const planned = [
          ...removable.flatMap(({ mission, review }) => [
            ...(mission.worktree ? [mission.worktree] : []),
            ...(review?.worktree ? [review.worktree] : []),
          ]),
          ...orphans,
        ];
        const skipped = Array.from(new Set(planned));
        const removableCount = planned.length - dirtyOrphans.length;
        return {
          ok: true,
          message: `Dry run: ${removableCount} worktree(s) would be removed; ${dirtyOrphans.length} dirty worktree(s) require force.`,
          data: { removed: [], skipped },
        };
      }

      const force = input.force ?? false;
      const removed: string[] = [];
      for (const { mission, review } of removable) {
        try {
          if (mission.worktree) {
            if (await git.isRegisteredWorktree(mission.worktree)) {
              await removeOrMissing(worktree, git, mission.worktree, force);
            }
            removed.push(mission.worktree);
          }
          if (review?.worktree) {
            if (await git.isRegisteredWorktree(review.worktree)) {
              await removeOrMissing(worktree, git, review.worktree, force);
            }
            removed.push(review.worktree);
          }
        } catch (error) {
          return fail(
            "worktree-remove-failed",
            `Could not remove a worktree: ${errorMessage(error)}`,
          );
        }

        await store.transaction(
          async (tx) => {
            const current = (await tx.readMission(mission.id)) as Mission;
            current.worktree = null;
            current.teardownAt = now();
            current.updatedAt = now();
            await tx.writeMission(current);
            const currentReview = await tx.readReview(mission.id);
            if (currentReview?.worktree) {
              await tx.writeReview({ ...currentReview, worktree: null });
            }
          },
          { type: "mission-teardown", missionID: mission.id },
        );
      }

      for (const directory of orphans) {
        try {
          if (await git.isRegisteredWorktree(directory)) {
            await removeOrMissing(worktree, git, directory, force);
          }
          removed.push(directory);
        } catch (error) {
          return fail(
            "worktree-remove-failed",
            `Could not remove an orphan review worktree: ${errorMessage(error)}`,
          );
        }
      }

      await noteProgress();
      return {
        ok: true,
        message: `Removed ${removed.length} worktree(s); branches and .tower/comms were retained. Tower stays on.`,
        data: { removed, skipped: [] },
      };
    },

    async retryReview(input) {
      const state = await readState();
      if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
      const mission = await readMission(input.missionID);
      if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
      if (mission.status !== "completed") return fail("not-completed", `Mission ${mission.id} is ${mission.status}.`);
      const review = await store.readReview(mission.id);
      if (!review || review.status !== "pending") return fail("no-pending-review", `No pending review for ${mission.id}.`);
      if (mission.reviewRound !== review.round) {
        return fail("review-round-mismatch", `Mission round ${mission.reviewRound} does not match review round ${review.round}.`);
      }
      const requestedAt = Date.parse(review.requestedAt ?? "");
      const currentTime = (options.now?.() ?? new Date()).getTime();
      if (!Number.isFinite(requestedAt) || currentTime - requestedAt < reviewerTimeoutMs) {
        return fail("review-not-timed-out", `Review round ${review.round} has not reached the ${reviewerTimeoutMs}ms timeout.`);
      }
      if (!review.reviewerSessionID) return fail("reviewer-missing", `Review round ${review.round} has no reviewer session.`);
      const roster = state.roster[review.reviewerSessionID];
      if (!roster || roster.role !== "reviewer" || roster.mission !== mission.id) {
        return fail("reviewer-missing", `Reviewer ${review.reviewerSessionID} is not in the mission roster.`);
      }

      if (sessions.interrupt) {
        await store.updateState((current) => {
          const entry = current.roster[review.reviewerSessionID!];
          if (entry) entry.expectedInterrupt = "retry-review";
        });
        await sessions.interrupt(review.reviewerSessionID).catch(() => undefined);
      }
      const timestamp = now();
      const retriedReview: ReviewFile = {
        ...review,
        requestedAt: timestamp,
        retryCount: (review.retryCount ?? 0) + 1,
      };
      const updated: Mission = { ...mission, updatedAt: timestamp };
      await store.transaction(
        async (tx) => {
          await tx.writeReview(retriedReview);
          await tx.writeMission(updated);
          const current = tx.state.roster[review.reviewerSessionID!];
          tx.state.roster[review.reviewerSessionID!] = {
            role: "reviewer",
            mission: mission.id,
            status: "active",
            ...(current?.expectedInterrupt !== undefined
              ? { expectedInterrupt: current.expectedInterrupt }
              : {}),
          };
        },
        { type: "review-retried", missionID: mission.id, round: review.round, reviewerSessionID: review.reviewerSessionID, retryCount: retriedReview.retryCount },
      );
      try {
        await sessions.prompt({
          sessionID: review.reviewerSessionID,
          text: reviewerBrief(updated, retriedReview, mission.base),
          delivery: "steer",
        });
      } catch (error) {
        return fail("reviewer-prompt-failed", errorMessage(error));
      }
      await noteProgress();
      return {
        ok: true,
        message: `Retried review round ${review.round} for ${mission.id} with the existing reviewer session.`,
        data: { mission: updated, review: retriedReview, sessionID: review.reviewerSessionID },
      };
    },

    async pause(input) {
      const state = await readState();
      if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
      const mission = await readMission(input.missionID);
      if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
      if (mission.status !== "active") {
        return fail("invalid-transition", `Only an active mission can be paused; ${mission.id} is ${mission.status}.`);
      }
      if (!mission.owner) return fail("no-worker", `Mission ${mission.id} has no worker session.`);
      const timestamp = now();
      const updated: Mission = { ...mission, status: "paused", updatedAt: timestamp };
      await store.transaction(
        async (tx) => {
          await tx.writeMission(updated);
          const roster = tx.state.roster[mission.owner!];
          if (roster) {
            roster.status = "released";
            roster.lifecycle = "paused";
            roster.lifecycleAt = timestamp;
            if (sessions.interrupt) roster.expectedInterrupt = "pause";
          }
        },
        { type: "mission-paused", missionID: mission.id, sessionID: mission.owner },
      );
      if (sessions.interrupt) await sessions.interrupt(mission.owner).catch(() => undefined);
      await notifyTower(`Mission ${mission.id} paused; worker ${mission.owner} was interrupted.`);
      await noteProgress();
      return { ok: true, message: `Paused ${mission.id}; its worker, branch, and worktree were retained.`, data: { mission: updated } };
    },

    async abandon(input) {
      const state = await readState();
      if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
      const mission = await readMission(input.missionID);
      if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
      if (store.isTerminalMission(mission.status)) {
        return fail("terminal-mission", `Mission ${mission.id} is already ${mission.status}.`);
      }
      const review = await store.readReview(mission.id);
      const sessionsToStop = new Set<string>();
      if (mission.owner) sessionsToStop.add(mission.owner);
      if (review?.status === "pending" && review.reviewerSessionID) sessionsToStop.add(review.reviewerSessionID);
      const timestamp = now();
      const updated: Mission = { ...mission, status: "abandoned", updatedAt: timestamp };
      try {
        await store.transaction(
          async (tx) => {
            const current = (await tx.readMission(mission.id)) as Mission | undefined;
            if (!current || store.isTerminalMission(current.status)) {
              throw new Error(`terminal-mission: Mission ${mission.id} is already terminal.`);
            }
            await tx.writeMission({ ...current, status: "abandoned", updatedAt: timestamp });
            if (review?.status === "pending") {
              await tx.writeReview({
                ...review,
                status: "hold",
                merge: "hold",
                summary: "Mission abandoned by the Tower controller.",
                completedAt: timestamp,
              });
            }
            for (const [sessionID, entry] of Object.entries(tx.state.roster)) {
              if (entry.mission !== mission.id || (entry.role !== "worker" && entry.role !== "reviewer")) continue;
              tx.state.roster[sessionID] = {
                ...entry,
                status: "released",
                lifecycle: "mission-abandoned",
                lifecycleAt: timestamp,
                ...(sessions.interrupt && sessionsToStop.has(sessionID)
                  ? { expectedInterrupt: "abandon" as const }
                  : {}),
              };
            }
          },
          { type: "mission-abandoned", missionID: mission.id, branch: mission.branch, worktree: mission.worktree },
        );
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("terminal-mission:")) {
          return fail("terminal-mission", error.message.slice("terminal-mission:".length).trim());
        }
        if (isForeignTowerStateError(error)) return fail("foreign-state", error.message);
        return fail("store-error", errorMessage(error));
      }

      for (const sessionID of sessionsToStop) {
        if (sessions.interrupt) await sessions.interrupt(sessionID).catch(() => undefined);
      }
      await notifyTower(`Mission ${mission.id} abandoned; branch ${mission.branch} and worktrees were retained.`);
      await noteProgress();
      return { ok: true, message: `Abandoned ${mission.id}; branch and worktrees were retained.`, data: { mission: updated } };
    },

    async resume(input) {
      const state = await readState();
      if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
      const mission = await readMission(input.missionID);
      if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
      if (store.isTerminalMission(mission.status)) {
        return fail("terminal-mission", `Mission ${mission.id} is ${mission.status}.`);
      }
      if (mission.status !== "active" && mission.status !== "blocked" && mission.status !== "paused") {
        return fail("not-resumable", `Mission ${mission.id} is ${mission.status}.`);
      }
      if (!mission.owner) return fail("no-worker", `Mission ${mission.id} has no worker session.`);
      if (!mission.worktree || !(await git.isRegisteredWorktree(mission.worktree))) {
        return fail("worktree-missing", `Mission ${mission.id} has no registered worktree.`);
      }
      const inspection = sessions.inspect
        ? await sessions.inspect(mission.owner).catch(() => ({ running: true }))
        : undefined;
      if (inspection?.running) {
        return fail("worker-running", `Worker ${mission.owner} is still running.`);
      }
      if (sessions.interrupt) {
        await store.updateState((current) => {
          const roster = current.roster[mission.owner!];
          if (roster) roster.expectedInterrupt = "resume";
        });
        await sessions.interrupt(mission.owner).catch(() => undefined);
      }
      const timestamp = now();
      const updated: Mission = { ...mission, status: "active", updatedAt: timestamp };
      await store.transaction(
        async (tx) => {
          await tx.writeMission(updated);
          const roster = tx.state.roster[mission.owner!];
          if (roster) {
            roster.status = "active";
            clearRosterLifecycleKeepingInterrupt(roster);
          }
        },
        { type: "mission-resumed", missionID: mission.id, sessionID: mission.owner, previousStatus: mission.status },
      );
      try {
        await sessions.prompt({ sessionID: mission.owner, text: resumeBrief(updated), delivery: "steer" });
      } catch (error) {
        return fail("resume-failed", errorMessage(error));
      }
      await noteProgress();
      return { ok: true, message: `Resumed worker ${mission.owner} for ${mission.id}.`, data: { mission: updated } };
    },

    async mission(input) {
      const action = input.action;
      if (action !== undefined && !MISSION_ACTIONS.includes(action)) {
        return fail("invalid-action", `Unknown mission action: ${String(action)}.`);
      }
      if (action !== "steer" && typeof input.text === "string" && input.text.trim() !== "") {
        return fail("invalid-input", 'text is only supported with action "steer".');
      }
      if (action === "transcript") {
        if (!input.missionID) return fail("missing-mission", "Mission id is required for action transcript.");
        const mission = await readMission(input.missionID);
        if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
        if (!mission.owner) return fail("no-worker", `Mission ${mission.id} has no worker session.`);
        if (!sessions.transcript) {
          return fail("transcript-unavailable", "Session transcript inspection is not available.");
        }
        let lines: string[];
        try {
          lines = await sessions.transcript(mission.owner);
        } catch (error) {
          return fail(
            "transcript-failed",
            `Could not read transcript for ${mission.owner}: ${errorMessage(error)}`,
          );
        }
        return {
          ok: true,
          message: `Transcript for ${mission.id} (${mission.owner}): ${lines.length} line(s).`,
          data: { missionID: mission.id, sessionID: mission.owner, lines },
        };
      }
      if (action === "inbox") {
        const allMessages = await store.listInbox();
        const unread = allMessages.filter((message) => !message.read).length;
        const messages = allMessages.slice(-MAX_INBOX_MESSAGES);
        return {
          ok: true,
          message: `${allMessages.length} inbox message(s), ${unread} unread.`,
          data: { unread, total: allMessages.length, messages },
        };
      }
      if (action === "inbox-ack") {
        const messageID = input.messageID?.trim() ?? "";
        if (messageID === "") return fail("missing-message", "messageID is required for action inbox-ack.");
        if (!SAFE_ID_PATTERN.test(messageID)) {
          return fail("invalid-input", `Invalid messageID: ${messageID}`);
        }
        const found = await store.markInboxRead(messageID);
        if (!found) return fail("not-found", `Inbox message not found: ${messageID}`);
        const unread = (await store.listInbox()).filter((message) => !message.read).length;
        return {
          ok: true,
          message: `Acknowledged inbox message ${messageID}; ${unread} unread remain.`,
          data: { id: messageID, unread },
        };
      }
      if (action === "accept") {
        const state = await readState();
        if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
        if (!input.missionID) return fail("missing-mission", "Mission id is required for action accept.");
        const mission = await readMission(input.missionID);
        if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
        if (mission.kind !== "artifact") {
          return fail("not-artifact", `Mission ${mission.id} is ${mission.kind}, not an artifact mission.`);
        }
        if (mission.status !== "completed") return fail("not-completed", `Mission ${mission.id} is ${mission.status}.`);
        const acceptanceTip = typeof input.acceptanceTip === "string" ? input.acceptanceTip.trim() : "";
        if (acceptanceTip === "") return fail("missing-acceptance-tip", "acceptanceTip is required for action accept.");
        if (!(await git.branchExists(mission.branch))) {
          return fail("tip-moved", `Mission ${mission.id} branch ${mission.branch} does not exist.`);
        }
        const branchTip = await git.branchTip(mission.branch);
        if (branchTip !== mission.completionTip) {
          return fail(
            "tip-moved",
            `Branch ${mission.branch} is at ${branchTip}, but mission ${mission.id} completed at ${mission.completionTip ?? "(none)"}.`,
          );
        }
        if (acceptanceTip !== mission.completionTip) {
          return fail(
            "completion-tip-mismatch",
            `acceptanceTip ${acceptanceTip} does not match completion tip ${mission.completionTip} for mission ${mission.id}.`,
          );
        }
        const summary = typeof input.summary === "string" ? input.summary.trim() : "";
        const acceptance: ArtifactAcceptance = {
          acceptanceTip,
          acceptedAt: now(),
          ...(summary ? { summary } : {}),
        };
        const updated: Mission = { ...mission, acceptance, updatedAt: now() };
        await store.transaction(
          async (tx) => {
            await tx.writeMission(updated);
          },
          {
            type: "artifact-accepted",
            missionID: mission.id,
            acceptanceTip,
            ...(summary ? { summary } : {}),
          },
        );
        await noteProgress();
        return {
          ok: true,
          message: `Accepted artifact mission ${mission.id} at tip ${acceptanceTip}.`,
          data: { mission: updated, acceptance },
        };
      }
      if (action === "review" || action === "resume" || action === "pause" || action === "abandon" || action === "retry-review") {
        if (!input.missionID) return fail("missing-mission", `Mission id is required for action ${action}.`);
        if (action === "review") return this.requestReview({ missionID: input.missionID, model: input.model });
        if (action === "resume") return this.resume({ missionID: input.missionID });
        if (action === "pause") return this.pause({ missionID: input.missionID });
        if (action === "abandon") return this.abandon({ missionID: input.missionID });
        return this.retryReview({ missionID: input.missionID });
      }
      if (action === "steer") {
        if (!input.missionID) return fail("missing-mission", "Mission id is required for action steer.");
        if (typeof input.text !== "string" || input.text.trim() === "") {
          return fail("missing-text", "A non-empty steering text is required.");
        }
        const mission = await readMission(input.missionID);
        if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
        if (mission.status !== "active" && mission.status !== "blocked") {
          return fail(
            "not-steerable",
            `Mission ${mission.id} is ${mission.status}; only active or blocked missions can be steered.`,
          );
        }
        if (!mission.owner) return fail("no-worker", `Mission ${mission.id} has no worker session.`);
        const state = await readState();
        const roster = state?.roster[mission.owner];
        if (!roster || roster.role !== "worker") {
          return fail("no-worker", `Mission ${mission.id} has no worker roster entry.`);
        }
        try {
          await sessions.prompt({ sessionID: mission.owner, text: input.text, delivery: "steer" });
        } catch (error) {
          return fail(
            "worker-prompt-failed",
            `Worker session ${mission.owner} for ${mission.id} could not be prompted: ${errorMessage(error)}`,
          );
        }
        await store.updateState((state) => {
          const entry = state.roster[mission.owner!];
          if (entry) {
            entry.status = "active";
            clearRosterLifecycle(entry);
          }
        });
        await noteProgress();
        return { ok: true, message: `Sent steering message to the worker for ${mission.id}.` };
      }
      if (input.missionID) {
        const mission = await readMission(input.missionID);
        if (!mission) return fail("not-found", `Mission not found: ${input.missionID}`);
        const review = await store.readReview(input.missionID);
        return { ok: true, message: `Mission ${mission.id} is ${mission.status}.`, data: { mission, review } };
      }
      const missions = (await store.listMissions()) as Mission[];
      return {
        ok: true,
        message: `${missions.length} mission(s).`,
        data: missions.map((mission) => ({
          id: mission.id,
          status: mission.status,
          branch: mission.branch,
          deps: mission.deps,
        })),
      };
    },

    async finalize(input) {
      const state = await readState();
      if (!state || state.mode !== "on" || !state.base) return fail("mode-off", "Tower is off or has no base.");
      const open = await openMissions();
      if (open.length > 0) {
        return fail("open-missions", `Cannot finalize with open missions: ${open.map((mission) => `${mission.id} (${mission.status})`).join(", ")}.`);
      }
      const existing = state.finalReview;
      if (existing && existing.target === input.target && existing.status === "clean") {
        const missions = (await store.listMissions()) as Mission[];
        const inspected = await inspectFinalizeCheckout(
          input.target,
          existing,
          closedTicketPaths(missions, existing.closedTickets),
        );
        if (!inspected.ok) {
          if (inspected.reason !== "tip-moved") return inspected;
          // The recorded tips moved; start a fresh review below.
        } else {
          const closed = await closeFinalTickets(existing);
          if (!closed.ok) return closed;
          await noteProgress();
          return {
            ok: true,
            message: `Final review ${closed.data.status}; tickets closed=${closed.data.ticketsClosed}.`,
            data: await finalizeData(closed.data),
          };
        }
      }
      const inspected = await inspectFinalizeCheckout(input.target);
      if (!inspected.ok) return inspected;
      const { targetTip, integrationTip } = inspected.data;
      if (existing && sameReviewBinding(existing, { target: input.target, targetTip, integrationTip })) {
        await noteProgress();
        return {
          ok: true,
          message: `Final review is already ${existing.status} for ${input.target} at ${integrationTip}.`,
          data: await finalizeData(existing),
        };
      }

      const missions = (await store.listMissions()) as Mission[];
      let reviewerSessionID: string;
      try {
        reviewerSessionID = await sessions.create({
          agent,
          model: options.reviewerModel ?? input.model ?? options.model,
          directory: store.canonical,
          title: `Tower final review ${input.target}`,
          permissions: FINAL_REVIEWER_PERMISSIONS,
        });
      } catch (error) {
        return fail("final-reviewer-session-failed", errorMessage(error));
      }
      const pending: FinalReviewRecord = {
        target: input.target,
        targetTip,
        integrationTip,
        status: "pending",
        findings: [],
        reviewerSessionID,
        requestedAt: now(),
        closedTickets: existing?.closedTickets ?? [],
        ticketsClosed: false,
      };
      try {
        await store.transaction(
          async (tx) => {
            tx.state.finalReview = pending;
            tx.state.roster[reviewerSessionID] = { role: "reviewer", mission: null, status: "active" };
          },
          { type: "final-review-requested", target: input.target, targetTip, integrationTip, reviewerSessionID },
        );
      } catch (error) {
        if (isForeignTowerStateError(error)) return fail("foreign-state", error.message);
        return fail("store-error", errorMessage(error));
      }
      try {
        await sessions.prompt({
          sessionID: reviewerSessionID,
          text: finalReviewerBrief(pending, state.base, finalAcceptance(missions)),
        });
      } catch (error) {
        return fail("final-reviewer-prompt-failed", errorMessage(error));
      }
      await noteProgress();
      return {
        ok: true,
        message: `Started final review of ${input.target}..${integrationTip} in read-only session ${reviewerSessionID}.`,
        data: await finalizeData(pending),
      };
    },

    async submitFinalReview(input) {
      if (input.status !== "clean" && input.status !== "hold") return fail("invalid-verdict", "Final review status must be clean or hold.");
      const validated = validateFindings(input.findings ?? []);
      if (!validated.ok) return fail("invalid-findings", validated.message);
      const findings = validated.findings;
      const state = await readState();
      if (!state || state.mode !== "on" || !state.base) return fail("mode-off", "Tower is off or has no base.");
      const review = state.finalReview;
      if (!review || review.status !== "pending") return fail("no-pending-final-review", "No final review is pending.");
      const roster = state.roster[input.sessionID];
      if (!roster || roster.role !== "reviewer" || roster.mission !== null || roster.status !== "active" || review.reviewerSessionID !== input.sessionID) {
        return fail("not-final-reviewer", `Session ${input.sessionID} is not the pending final reviewer.`);
      }
      const open = await openMissions();
      if (open.length > 0) {
        return fail("open-missions", `Cannot finalize with open missions: ${open.map((mission) => `${mission.id} (${mission.status})`).join(", ")}.`);
      }
      const inspected = await inspectFinalizeCheckout(review.target, review);
      if (!inspected.ok) return inspected;
      const completed: FinalReviewRecord = {
        ...review,
        status: input.status,
        summary: input.summary,
        findings,
        reviewedAt: now(),
      };
      try {
        await store.transaction(
          async (tx) => {
            const latest = tx.state.finalReview;
            if (!latest || latest.status !== "pending" || latest.reviewerSessionID !== input.sessionID) {
              throw new Error("no-pending-final-review: No matching final review is pending.");
            }
            tx.state.finalReview = completed;
            tx.state.roster[input.sessionID] = { ...roster, status: "released" };
          },
          { type: "final-review-completed", target: review.target, targetTip: review.targetTip, integrationTip: review.integrationTip, status: input.status, reviewerSessionID: input.sessionID },
        );
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("no-pending-final-review:")) {
          return fail("no-pending-final-review", error.message.slice("no-pending-final-review:".length).trim());
        }
        if (isForeignTowerStateError(error)) return fail("foreign-state", error.message);
        return fail("store-error", errorMessage(error));
      }
      if (completed.status === "clean") {
        const closed = await closeFinalTickets(completed);
        if (!closed.ok) return closed;
        await notifyTower(`Final review clean for ${completed.target} at ${completed.integrationTip}; closed ${closed.data.closedTickets.length} ticket(s).`);
        await noteProgress();
        return {
          ok: true,
          message: `Final review clean; closed ${closed.data.closedTickets.length} local ticket(s).`,
          data: await finalizeData(closed.data),
        };
      }
      await notifyTower(`Final review hold for ${completed.target} at ${completed.integrationTip}: ${completed.summary ?? ""}`.trim());
      await noteProgress();
      return {
        ok: true,
        message: `Final review hold; local tickets were retained.`,
        data: await finalizeData(completed),
      };
    },

    async reconcile() {
      let state: TowerState | undefined;
      try {
        state = await readState();
      } catch (error) {
        if (!isForeignTowerStateError(error)) throw error;
        pendingGaps.clear();
        alertedGaps.clear();
        return {
          ok: true,
          message: "Foreign Tower state; reconcile skipped.",
          data: { gaps: [], woke: false, skipped: "foreign-state" },
        };
      }
      if (!state || state.mode !== "on") {
        pendingGaps.clear();
        alertedGaps.clear();
        return {
          ok: true,
          message: "Tower is off; reconcile skipped.",
          data: { gaps: [], woke: false, skipped: "mode-off" },
        };
      }
      const owner = state.ownerSessionID;
      if (!owner) {
        pendingGaps.clear();
        alertedGaps.clear();
        return {
          ok: true,
          message: "Tower has no owner session; reconcile skipped.",
          data: { gaps: [], woke: false, skipped: "no-owner" },
        };
      }
      if (await inspectRunningSafely(owner)) {
        pendingGaps.clear();
        return {
          ok: true,
          message: `Owner session ${owner} is running; reconcile skipped.`,
          data: { gaps: [], woke: false, skipped: "owner-running" },
        };
      }

      const current = options.now?.() ?? new Date();
      const nowMs = current.getTime();
      const timestamp = current.toISOString();
      const missions = (await store.listMissions()) as Mission[];
      const missionByID = new Map(missions.map((mission) => [mission.id, mission]));
      const running = new Map<string, boolean>();
      const runningOf = async (sessionID: string): Promise<boolean> => {
        if (!running.has(sessionID)) running.set(sessionID, await inspectRunningSafely(sessionID));
        return running.get(sessionID)!;
      };

      const gaps: ReconcileGap[] = [];
      for (const mission of missions) {
        if (mission.status === "active" && mission.owner && state.roster[mission.owner]) {
          if (!(await runningOf(mission.owner))) {
            gaps.push({
              key: `worker-ended:${mission.id}`,
              reason: "ended-without-complete",
              missionID: mission.id,
              sessionID: mission.owner,
            });
          }
        }
        if (mission.status === "completed") {
          const review = await store.readReview(mission.id);
          if (review?.status === "pending" && review.reviewerSessionID && state.roster[review.reviewerSessionID]) {
            if (!(await runningOf(review.reviewerSessionID))) {
              gaps.push({
                key: `reviewer-ended:${mission.id}`,
                reason: "ended-without-review",
                missionID: mission.id,
                sessionID: review.reviewerSessionID,
              });
            }
          }
        }
      }
      for (const [sessionID, entry] of Object.entries(state.roster)) {
        if (
          !isRosterDeathWarning(
            entry,
            (missionID) => missionByID.get(missionID)?.status,
            (status) => store.isTerminalMission(status),
          )
        ) {
          continue;
        }
        gaps.push({
          key: `died:${sessionID}`,
          reason: "died",
          ...(entry.mission ? { missionID: entry.mission } : {}),
          sessionID,
        });
      }

      const currentKeys = new Set(gaps.map((gap) => gap.key));
      for (const key of Array.from(pendingGaps.keys())) {
        if (!currentKeys.has(key)) pendingGaps.delete(key);
      }
      for (const key of Array.from(alertedGaps)) {
        if (!currentKeys.has(key)) alertedGaps.delete(key);
      }

      // Two-tick confirmation: keep the pending entry until a wake is actually
      // delivered. Skips (backoff/paused) and notify failures must not promote
      // the gap to alerted, otherwise a persistent gap could never wake again.
      const confirmed: ReconcileGap[] = [];
      for (const gap of gaps) {
        if (alertedGaps.has(gap.key)) continue;
        const fingerprint = gapFingerprint(gap);
        if (pendingGaps.get(gap.key) === fingerprint) {
          confirmed.push(gap);
        } else {
          pendingGaps.set(gap.key, fingerprint);
        }
      }

      if (confirmed.length === 0) {
        return {
          ok: true,
          message: gaps.length > 0 ? `${gaps.length} gap(s) pending confirmation.` : "No reconcile gaps.",
          data: { gaps: [], woke: false },
        };
      }

      const backoffUntil = state.autoWake?.backoffUntil;
      const backoffUntilMs = typeof backoffUntil === "string" ? Date.parse(backoffUntil) : NaN;
      if (Number.isFinite(backoffUntilMs) && nowMs < backoffUntilMs) {
        return {
          ok: true,
          message: `Auto-wake is in backoff until ${backoffUntil}.`,
          data: { gaps: confirmed, woke: false, skipped: "backoff" },
        };
      }

      const consecutive = state.autoWake?.consecutive ?? 0;
      let retryAfterCooldown = false;
      if (consecutive >= MAX_AUTO_WAKES) {
        const pausedAtMs =
          typeof state.autoWake?.pausedAt === "string" ? Date.parse(state.autoWake.pausedAt) : NaN;
        if (!Number.isFinite(pausedAtMs)) {
          const pausedEvent: Record<string, unknown> = { type: "auto-wake-paused", gaps: confirmed };
          await store.updateState(
            (currentState) => {
              const prev = currentState.autoWake ?? {};
              const latestConsecutive = prev.consecutive ?? consecutive;
              currentState.autoWake = {
                ...prev,
                consecutive: latestConsecutive,
                pausedAt: prev.pausedAt ?? timestamp,
              };
              pausedEvent.consecutive = latestConsecutive;
            },
            pausedEvent,
          );
          return {
            ok: true,
            message: `Auto-wake paused after ${consecutive} wake(s) without progress.`,
            data: { gaps: confirmed, woke: false, skipped: "paused" },
          };
        }
        if (nowMs - pausedAtMs < AUTO_WAKE_COOLDOWN_MS) {
          return {
            ok: true,
            message: `Auto-wake paused until ${new Date(pausedAtMs + AUTO_WAKE_COOLDOWN_MS).toISOString()}.`,
            data: { gaps: confirmed, woke: false, skipped: "paused" },
          };
        }
        retryAfterCooldown = true;
      }

      try {
        await notifyTower(autoWakeDigest(confirmed));
      } catch (error) {
        for (const gap of confirmed) pendingGaps.delete(gap.key);
        return fail(
          "notify-failed",
          `Auto-wake notification failed: ${errorMessage(error)}`,
        );
      }

      for (const gap of confirmed) {
        pendingGaps.delete(gap.key);
        alertedGaps.add(gap.key);
        while (alertedGaps.size > RECONCILE_ALERT_CAP) {
          const oldest = alertedGaps.values().next().value;
          if (oldest === undefined) break;
          alertedGaps.delete(oldest);
        }
      }
      const wakeEvent: Record<string, unknown> = { type: "auto-wake", gaps: confirmed };
      let nextConsecutive = 0;
      await store.updateState(
        (currentState) => {
          const latest = currentState.autoWake ?? {};
          nextConsecutive = retryAfterCooldown ? MAX_AUTO_WAKES : (latest.consecutive ?? 0) + 1;
          const next: TowerAutoWakeState = {
            ...latest,
            consecutive: nextConsecutive,
            lastWakeAt: timestamp,
          };
          delete next.pausedAt;
          delete next.backoffUntil;
          delete next.backoffKind;
          delete next.backoffFailures;
          currentState.autoWake = next;
          wakeEvent.consecutive = nextConsecutive;
        },
        wakeEvent,
      );
      return {
        ok: true,
        message: `Auto-wake notified the owner about ${confirmed.length} gap(s).`,
        data: { gaps: confirmed, woke: true },
      };
    },

    async noteWakeFailure(message: string, retryAfterMs?: number) {
      const kind = classifyWakeFailure(message);
      if (!kind) return;
      const state = await readState();
      if (!state || state.mode !== "on") return;
      const current = options.now?.() ?? new Date();
      const parsedRetryAfter = retryAfterMs ?? parseRetryAfterMs(message);
      const event: Record<string, unknown> = { type: "auto-wake-backoff", kind };
      await store.updateState(
        (currentState) => {
          const failures = (currentState.autoWake?.backoffFailures ?? 0) + 1;
          const delayMs = wakeBackoffDelayMs(kind, failures, parsedRetryAfter);
          const backoffUntil = new Date(current.getTime() + delayMs).toISOString();
          currentState.autoWake = {
            ...(currentState.autoWake ?? {}),
            backoffKind: kind,
            backoffFailures: failures,
            backoffUntil,
          };
          event.failures = failures;
          event.delayMs = delayMs;
          event.backoffUntil = backoffUntil;
        },
        event,
      );
    },

    async ownerSucceeded(sessionID: string) {
      const state = await readState();
      if (!state || state.ownerSessionID !== sessionID) return false;
      await noteProgress();
      return true;
    },

    async status() {
      const state = await readState();
      if (!state) {
        return { ok: true, message: "Tower: off | base: none | owner: none\nTower state is absent.", data: { mode: "off" } };
      }
      const missions = (await store.listMissions()) as Mission[];
      const reviews = new Map<string, ReviewFile>();
      for (const mission of missions) {
        const review = await store.readReview(mission.id);
        if (review) reviews.set(mission.id, review);
      }
      const graphMissions = missions.map((mission) => ({
        id: mission.id,
        status: mission.status,
        deps: mission.deps,
        scope: mission.scope,
        review: reviews.get(mission.id)?.status ?? "none",
      }));
      const graphByID = new Map(graphMissions.map((mission) => [mission.id, mission]));
      const gates = [];
      for (const mission of missions) {
        const review = reviews.get(mission.id);
        const graph = missionGraphState(graphByID.get(mission.id)!, graphMissions);
        gates.push({
          missionID: mission.id,
          ticketID: mission.ticketID ?? mission.id,
          status: mission.status,
          deps: mission.deps,
          ready: graph.ready,
          blocked: graph.blocked,
          reason: graph.reason,
          wave: graph.wave,
          review: review?.status ?? "none",
          merge: review?.merge ?? null,
          reviewTip: review?.tip ?? null,
          completionTip: mission.completionTip,
          worker: mission.owner ? state.roster[mission.owner]?.status ?? "unknown" : "unknown",
          workerLifecycle: mission.owner ? state.roster[mission.owner]?.lifecycle ?? null : null,
          workerRunning: await isWorkerRunning(mission),
          worktree: mission.worktree,
        });
      }
      return {
        ok: true,
        message: `Tower: ${state.mode} | base: ${state.base ?? "none"} | owner: ${state.ownerSessionID ?? "none"}\nTower ${state.mode}; ${missions.length} mission(s).`,
        data: {
          mode: state.mode,
          base: state.base,
          ownerSessionID: state.ownerSessionID,
          recoveredAt: state.recoveredAt,
          finalReview: state.finalReview ?? null,
          frontier: missionFrontier(graphMissions),
          nextWave: nextFrontierWave(graphMissions),
          missions: missions.map((mission) => {
            const graph = missionGraphState(graphByID.get(mission.id)!, graphMissions);
            return {
              id: mission.id,
              ticketID: mission.ticketID ?? mission.id,
              title: mission.title,
              status: mission.status,
              branch: mission.branch,
              worktree: mission.worktree,
              deps: mission.deps,
              scope: mission.scope,
              ready: graph.ready,
              blocked: graph.blocked,
              reason: graph.reason,
              wave: graph.wave,
              review: reviews.get(mission.id)?.status ?? "none",
              owner: mission.owner,
            };
          }),
          gates,
          roster: state.roster,
        },
      };
    },
  };
  return service;
}
