import { describe, expect, test } from "bun:test";
import { mkdtemp, open, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTowerCommand } from "../src/command";
import {
  BaseSnapshotSensitiveError,
  isSensitiveSnapshotPath,
  isValidBranchName,
  type GitPort,
} from "../src/git";
import {
  AUTO_WAKE_COOLDOWN_MS,
  createMissionService,
  FINAL_REVIEWER_PERMISSIONS,
  normalizeSessionModel,
  finalReviewerBrief,
  MAX_AUTO_WAKES,
  MAX_BODY_LENGTH,
  MAX_FINDING_TEXT_LENGTH,
  MAX_INBOX_MESSAGES,
  MAX_NOTIFY_BODY_LENGTH,
  MAX_SUBJECT_LENGTH,
  RECONCILE_ALERT_CAP,
  REVIEWER_PERMISSIONS,
  reviewerBrief,
  WORKER_PERMISSIONS,
  workerBrief,
  type Mission,
  type MissionService,
  type PermissionRule,
  type SessionModel,
  type SessionPort,
  type WorktreePort,
} from "../src/mission";
import { createTowerMode } from "../src/mode";
import { TowerStore, type ReviewFile, type TowerStoreOptions } from "../src/store";
import { ForeignTowerStateError } from "../src/foreign-state";

const dirs: string[] = [];
const FIXED_NOW = Date.parse("2026-01-01T00:00:00.000Z");
const FIXED_ISO = new Date(FIXED_NOW).toISOString();

class FakeGit implements GitPort {
  readonly branches = new Set(["main"]);
  readonly current = new Map<string, string | null>();
  readonly heads = new Map<string, string>([["main", "base-tip"]]);
  readonly branchTips = new Map<string, string>([["main", "base-tip"]]);
  readonly clean = new Map<string, boolean>();
  readonly commits = new Set<string>();
  changed: string[] = [];
  changedPairs = new Map<string, string[]>();
  dirty: string[] = [];
  baseDirty: { paths: string[]; unmerged: string[] } = { paths: [], unmerged: [] };
  oversizedBaseFiles: string[] = [];
  snapshotCommit: string | null = null;
  snapshotCalls: Array<{ cwd: string; baseRef: string; message: string }> = [];
  switchCalls: Array<{ cwd: string; branch: string; startPoint?: string }> = [];
  hasCommitsSinceCalls: Array<{ base: string; cwd: string }> = [];
  changedFilesCalls: Array<{ from: string; to: string }> = [];
  isBlobCalls: Array<{ rev: string; path: string }> = [];
  blobs = new Map<string, boolean>();
  deleteBranchCalls: string[] = [];
  ancestorCalls: Array<{ ancestor: string; descendant: string }> = [];
  ancestorOverride?: (ancestor: string, descendant: string) => boolean | undefined;
  missing = new Set<string>();
  ancestor = true;
  ancestorAfterMerge = true;
  mergeConflict = false;
  rebaseConflict = false;
  merged = false;
  rebaseCount = 0;
  abortedMerges = 0;
  abortedRebases = 0;
  abortMergeError: Error | null = null;
  abortRebaseError: Error | null = null;
  headAfterAbort: string | null = null;
  dirtyAfterAbort: string[] | null = null;
  branchAfterAbort?: string | null;
  mergeCalls: Array<{ cwd: string; ref: string; message: string }> = [];
  mergeInProgress?: (cwd: string) => Promise<boolean>;
  rebaseInProgress?: (cwd: string) => Promise<boolean>;

  async currentBranch(cwd = "canonical"): Promise<string | null> {
    const value = this.current.get(cwd);
    return value === undefined ? "main" : value;
  }

  async branchExists(name: string): Promise<boolean> {
    return this.branches.has(name);
  }

  async branchTip(name: string): Promise<string> {
    return this.branchTips.get(name) ?? `tip:${name}`;
  }

  async head(cwd: string): Promise<string> {
    return this.heads.get(cwd) ?? `tip:${cwd}`;
  }

  async isClean(cwd: string): Promise<boolean> {
    return this.clean.get(cwd) ?? true;
  }

  async baseDirtyEntries(cwd: string): Promise<{ paths: string[]; unmerged: string[] }> {
    void cwd;
    return { paths: [...this.baseDirty.paths], unmerged: [...this.baseDirty.unmerged] };
  }

  snapshotError: Error | null = null;

  async snapshotBaseWip(cwd: string, baseRef: string, message: string): Promise<string | null> {
    this.snapshotCalls.push({ cwd, baseRef, message });
    if (this.snapshotError) throw this.snapshotError;
    return this.snapshotCommit;
  }

  async snapshotUnsafePaths(_cwd: string, paths: string[]): Promise<string[]> {
    return paths.filter((path) => isSensitiveSnapshotPath(path) || this.oversizedBaseFiles.includes(path));
  }

  async isAncestor(ancestor?: string, descendant?: string): Promise<boolean> {
    if (ancestor !== undefined && descendant !== undefined) {
      this.ancestorCalls.push({ ancestor, descendant });
      if (this.ancestorOverride) {
        const override = this.ancestorOverride(ancestor, descendant);
        if (override !== undefined) return override;
      }
    }
    if (this.merged && !this.ancestorAfterMerge) return false;
    return this.ancestor;
  }

  async hasCommitsSince(base: string, cwd: string): Promise<boolean> {
    this.hasCommitsSinceCalls.push({ base, cwd });
    return this.commits.has(cwd);
  }

  async changedFiles(from: string, to: string): Promise<string[]> {
    this.changedFilesCalls.push({ from, to });
    return this.changedPairs.get(`${from}..${to}`) ?? this.changed;
  }

  async isBlob(rev: string, path: string): Promise<boolean> {
    this.isBlobCalls.push({ rev, path });
    return this.blobs.get(`${rev}:${path}`) ?? true;
  }

  async deleteBranch(name: string): Promise<void> {
    this.deleteBranchCalls.push(name);
    this.branches.delete(name);
  }

  async dirtyFiles(): Promise<string[]> {
    return this.dirty;
  }

  async switchNewBranch(cwd: string, branch: string, startPoint?: string): Promise<void> {
    this.switchCalls.push({ cwd, branch, ...(startPoint !== undefined ? { startPoint } : {}) });
    this.branches.add(branch);
    this.current.set(cwd, branch);
    if (startPoint !== undefined) {
      this.heads.set(cwd, startPoint);
      this.branchTips.set(branch, startPoint);
    } else {
      this.heads.set(cwd, `tip:${branch}`);
    }
  }

  async isRegisteredWorktree(cwd?: string): Promise<boolean> {
    return cwd ? !this.missing.has(cwd) : true;
  }

  async mergeNoFf(cwd: string, ref: string, message: string): Promise<void> {
    this.mergeCalls.push({ cwd, ref, message });
    if (this.mergeConflict) throw new Error("conflict");
    this.merged = true;
    this.heads.set(cwd, "merge-tip");
  }

  async abortMerge(cwd: string): Promise<void> {
    this.abortedMerges += 1;
    if (this.abortMergeError) throw this.abortMergeError;
    if (this.headAfterAbort !== null) this.heads.set(cwd, this.headAfterAbort);
    if (this.dirtyAfterAbort !== null) this.dirty = [...this.dirtyAfterAbort];
  }

  async rebase(cwd: string, _onto: string): Promise<void> {
    if (this.rebaseConflict) throw new Error("conflict");
    this.rebaseCount += 1;
    const tip = this.rebaseCount === 1 ? "rebase-tip" : `rebase-tip-${this.rebaseCount}`;
    this.heads.set(cwd, tip);
    const branch = this.current.get(cwd) ?? "main";
    this.branchTips.set(branch, tip);
  }

  async abortRebase(cwd: string): Promise<void> {
    this.abortedRebases += 1;
    if (this.abortRebaseError) throw this.abortRebaseError;
    if (this.headAfterAbort !== null) this.heads.set(cwd, this.headAfterAbort);
    if (this.dirtyAfterAbort !== null) this.dirty = [...this.dirtyAfterAbort];
    if (this.branchAfterAbort !== undefined) this.current.set(cwd, this.branchAfterAbort);
  }
}

class FakeWorktrees implements WorktreePort {
  readonly created: Array<{ name: string; ref: string; directory: string }> = [];
  readonly removed: string[] = [];

  constructor(
    private readonly root: string,
    private readonly git: FakeGit,
  ) {}

  async create(input: { name: string; ref: string }): Promise<{ directory: string }> {
    const directory = join(this.root, ".worktrees", input.name);
    this.created.push({ ...input, directory });
    this.git.heads.set(directory, input.ref);
    return { directory };
  }

  async refresh(): Promise<void> {}

  async list(): Promise<Array<{ directory: string }>> {
    return this.created
      .filter((entry) => !this.removed.includes(entry.directory))
      .map((entry) => ({ directory: entry.directory }));
  }

  async remove(input: { directory: string; force: boolean }): Promise<void> {
    this.removed.push(input.directory);
  }
}

class FakeSessions implements SessionPort {
  readonly created: Array<{
    id: string;
    title: string;
    directory: string;
    permissions: PermissionRule[];
    model?: SessionModel;
  }> = [];
  readonly prompts: Array<{ sessionID: string; text: string }> = [];
  readonly interrupted: string[] = [];
  readonly transcriptCalls: string[] = [];
  readonly live = new Map<string, boolean>();
  transcriptLines: string[] = [];
  transcriptError: string | null = null;
  promptError: string | null = null;
  createError: string | null = null;
  onInterrupt?: (sessionID: string) => Promise<void>;
  private count = 0;

  async create(input: {
    agent: string;
    model?: SessionModel;
    directory: string;
    title: string;
    permissions: PermissionRule[];
  }): Promise<string> {
    if (this.createError) throw new Error(this.createError);
    this.count += 1;
    const id = `ses_${this.count}`;
    this.created.push({
      id,
      title: input.title,
      directory: input.directory,
      permissions: input.permissions,
      ...(input.model ? { model: input.model } : {}),
    });
    return id;
  }

  async prompt(input: { sessionID: string; text: string }): Promise<void> {
    if (this.promptError) throw new Error(this.promptError);
    this.prompts.push(input);
  }

  async interrupt(sessionID: string): Promise<void> {
    this.interrupted.push(sessionID);
    if (this.onInterrupt) await this.onInterrupt(sessionID);
  }

  async inspect(sessionID: string): Promise<{ running: boolean }> {
    return { running: this.live.get(sessionID) ?? true };
  }

  async transcript(sessionID: string): Promise<string[]> {
    this.transcriptCalls.push(sessionID);
    if (this.transcriptError) throw new Error(this.transcriptError);
    return [...this.transcriptLines];
  }
}

async function harness(options?: {
  reviewLimit?: number;
  ticketGraph?: boolean;
  autoSpawn?: boolean;
  model?: SessionModel;
  workerModel?: SessionModel;
  reviewerModel?: SessionModel;
  maxRunning?: number;
  now?: () => Date;
  storeOptions?: TowerStoreOptions;
}) {
  const dir = await mkdtemp(join(tmpdir(), "tower-mission-"));
  dirs.push(dir);
  const store = new TowerStore(dir, options?.storeOptions);
  await store.updateState((state) => {
    state.mode = "on";
    state.base = "main";
    state.ownerSessionID = "ses_tower";
    state.roster["ses_tower"] = { role: "tower", mission: null, status: "active" };
  });

  const git = new FakeGit();
  const worktree = new FakeWorktrees(dir, git);
  const sessions = new FakeSessions();
  const notifications: string[] = [];
  let notifyError: string | null = null;
  let tick = 0;
  const service = createMissionService({
    store,
    git,
    worktree,
    sessions,
    notifyTower: async (text) => {
      if (notifyError) throw new Error(notifyError);
      notifications.push(text);
    },
    now: options?.now ?? (() => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++))),
    reviewLimit: options?.reviewLimit,
    ...(options?.ticketGraph ? { ticketGraph: true } : {}),
    ...(options?.autoSpawn !== undefined ? { autoSpawn: options.autoSpawn } : {}),
    ...(options?.model ? { model: options.model } : {}),
    ...(options?.workerModel ? { workerModel: options.workerModel } : {}),
    ...(options?.reviewerModel ? { reviewerModel: options.reviewerModel } : {}),
    ...(options?.maxRunning !== undefined ? { maxRunning: options.maxRunning } : {}),
  });

  return {
    dir,
    store,
    git,
    worktree,
    sessions,
    notifications,
    failNotify: (message: string | null) => {
      notifyError = message;
    },
    service,
  };
}

const PLAN = [
  {
    id: "t1",
    title: "alpha feature",
    scope: ["src/alpha.ts", "src/registry.ts"],
    tasks: ["implement alpha", "run tests"],
    context: "alpha must return the string alpha",
  },
  {
    id: "t2",
    title: "beta feature",
    scope: ["src/beta.ts", "src/registry.ts"],
    tasks: ["implement beta"],
    context: "beta must return the string beta",
  },
  {
    id: "t3",
    title: "gamma feature",
    scope: ["src/gamma.ts"],
    deps: ["t1"],
    tasks: ["implement gamma"],
    context: "gamma reads alpha",
  },
  {
    id: "t4",
    title: "docs update",
    scope: ["README.md", "test/docs.test.ts"],
    deps: ["t1", "t2", "t3"],
    tasks: ["update docs"],
    context: "docs list all features",
  },
];

async function plan(service: MissionService) {
  const result = await service.plan({ missions: PLAN });
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
  return result.data!.missions;
}

async function readLog(store: TowerStore): Promise<Array<Record<string, unknown>>> {
  const content = await readFile(store.paths.log, "utf8");
  return content.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function expectNoInterruptedDeath(
  store: TowerStore,
  notifications: string[],
  sessionIDs: string[],
): Promise<void> {
  const roster = (await store.readState())?.roster ?? {};
  for (const sessionID of sessionIDs) {
    expect(roster[sessionID]?.diedAt).toBeUndefined();
    expect(roster[sessionID]?.expectedInterrupt).toBeUndefined();
  }
  expect(
    (await readLog(store)).some(
      (entry) => entry.type === "session-lifecycle" && entry.lifecycle === "execution-interrupted",
    ),
  ).toBe(false);
  expect(notifications.some((text) => text.includes(": execution-interrupted."))).toBe(false);
}

async function completeMission(
  service: MissionService,
  store: TowerStore,
  git: FakeGit,
  missionID: string,
) {
  const mission = (await store.readMission(missionID)) as Mission;
  const spawned = await service.spawn({ missionID });
  if (!spawned.ok) throw new Error(`${spawned.reason}: ${spawned.message}`);
  git.commits.add(spawned.data!.worktree);
  git.heads.set(spawned.data!.worktree, `tip:${missionID}`);
  git.branchTips.set(mission.branch, `tip:${missionID}`);
  const completed = await service.complete({
    sessionID: spawned.data!.sessionID,
    missionID,
    summary: `${missionID} done`,
    tasksDone: mission.tasks.map((task) => task.id),
  });
  if (!completed.ok) throw new Error(`${completed.reason}: ${completed.message}`);
  return { mission, spawned: spawned.data!, completed: completed.data! };
}

async function reviewedMission(
  service: MissionService,
  store: TowerStore,
  git: FakeGit,
  missionID = "t1",
) {
  const result = await completeMission(service, store, git, missionID);
  const request = await service.requestReview({ missionID });
  if (!request.ok) throw new Error(`${request.reason}: ${request.message}`);
  const verdict = await service.review({
    sessionID: request.data!.sessionID,
    missionID,
    status: "clean",
    summary: "clean",
  });
  if (!verdict.ok) throw new Error(`${verdict.reason}: ${verdict.message}`);
  return result;
}

async function artifactCompleted(
  service: MissionService,
  store: TowerStore,
  git: FakeGit,
  missionID = "a1",
  keyArtifacts: string[] = ["dist/bundle.txt"],
  changed: string[] = ["dist/bundle.txt"],
) {
  const mission = (await store.readMission(missionID)) as Mission;
  const spawned = await service.spawn({ missionID });
  if (!spawned.ok || !spawned.data) throw new Error(spawned.ok ? "no-data" : `${spawned.reason}: ${spawned.message}`);
  git.commits.add(spawned.data.worktree);
  git.heads.set(spawned.data.worktree, `tip:${missionID}`);
  git.branchTips.set(mission.branch, `tip:${missionID}`);
  git.changed = changed;
  const completed = await service.complete({
    sessionID: spawned.data.sessionID,
    missionID,
    summary: `${missionID} delivered`,
    tasksDone: mission.tasks.map((task) => task.id),
    keyArtifacts,
  });
  if (!completed.ok) throw new Error(`${completed.reason}: ${completed.message}`);
  return { mission, spawned: spawned.data, completed: completed.data! };
}

async function acceptedArtifact(
  service: MissionService,
  store: TowerStore,
  git: FakeGit,
  missionID = "a1",
  keyArtifacts: string[] = ["dist/bundle.txt"],
  changed: string[] = ["dist/bundle.txt"],
) {
  const result = await artifactCompleted(service, store, git, missionID, keyArtifacts, changed);
  const accepted = await service.mission({
    missionID,
    action: "accept",
    acceptanceTip: result.completed.tip,
    summary: "accepted by controller",
  });
  if (!accepted.ok) throw new Error(`${accepted.reason}: ${accepted.message}`);
  return result;
}

const ARTIFACT_MISSION = {
  id: "a1",
  title: "release bundle",
  kind: "artifact" as const,
  scope: ["dist/", "src/report.ts"],
  tasks: ["produce bundle"],
};

async function mergedBuild(
  service: MissionService,
  store: TowerStore,
  git: FakeGit,
  model?: SessionModel,
) {
  const planned = await service.plan({
    missions: [{ id: "m1", title: "mission one", scope: ["src/one.ts"], tasks: ["implement one"] }],
  });
  if (!planned.ok) throw new Error(`${planned.reason}: ${planned.message}`);
  const spawned = await service.spawn({ missionID: "m1", ...(model ? { model } : {}) });
  if (!spawned.ok || !spawned.data) throw new Error(`${spawned.ok ? "no-data" : spawned.reason}: ${spawned.message}`);
  const mission = (await store.readMission("m1")) as Mission;
  git.commits.add(spawned.data.worktree);
  git.heads.set(spawned.data.worktree, "tip:m1");
  git.branchTips.set(spawned.data.mission.branch, "tip:m1");
  const completed = await service.complete({
    sessionID: spawned.data.sessionID,
    missionID: "m1",
    summary: "mission one done",
    tasksDone: mission.tasks.map((task) => task.id),
  });
  if (!completed.ok) throw new Error(`${completed.reason}: ${completed.message}`);
  const request = await service.requestReview({ missionID: "m1", ...(model ? { model } : {}) });
  if (!request.ok || !request.data) throw new Error(`${request.ok ? "no-data" : request.reason}: ${request.message}`);
  const verdict = await service.review({
    sessionID: request.data.sessionID,
    missionID: "m1",
    status: "clean",
    summary: "clean",
  });
  if (!verdict.ok) throw new Error(`${verdict.reason}: ${verdict.message}`);
  const merged = await service.merge({ missionID: "m1", ...(model ? { model } : {}) });
  if (!merged.ok) throw new Error(`${merged.reason}: ${merged.message}`);
  git.branchTips.set("main", "merge-tip");
  git.branches.add("target");
  git.branchTips.set("target", "target-tip");
}

describe("mission service", () => {
  test("worker and reviewer permissions deny the other role's tools", () => {
    const workerActions = new Set(WORKER_PERMISSIONS.map((rule) => rule.action));
    const reviewerActions = new Set(REVIEWER_PERMISSIONS.map((rule) => rule.action));
    const finalReviewerActions = new Set(FINAL_REVIEWER_PERMISSIONS.map((rule) => rule.action));

    expect(workerActions.has("TowerPlan")).toBe(true);
    expect(workerActions.has("TowerReview")).toBe(true);
    expect(workerActions.has("TowerFinalReview")).toBe(true);
    expect(workerActions.has("TowerComplete")).toBe(false);
    expect(workerActions.has("TowerSend")).toBe(false);
    expect(workerActions.has("TowerFinding")).toBe(false);
    expect(reviewerActions.has("TowerMission")).toBe(true);
    expect(reviewerActions.has("TowerComplete")).toBe(true);
    expect(reviewerActions.has("TowerFinalReview")).toBe(true);
    expect(reviewerActions.has("TowerReview")).toBe(false);
    expect(reviewerActions.has("TowerSend")).toBe(false);
    expect(reviewerActions.has("TowerFinding")).toBe(false);
    expect(reviewerActions.has("edit")).toBe(true);
    expect(finalReviewerActions.has("TowerMission")).toBe(true);
    expect(finalReviewerActions.has("TowerComplete")).toBe(true);
    expect(finalReviewerActions.has("TowerReview")).toBe(true);
    expect(finalReviewerActions.has("TowerFinalReview")).toBe(false);
    expect(finalReviewerActions.has("TowerSend")).toBe(false);
    expect(finalReviewerActions.has("TowerFinding")).toBe(false);
    expect(finalReviewerActions.has("edit")).toBe(true);
  });

  test("plans a survey mission, persists kind, and rejects invalid kind", async () => {
    const { store, service } = await harness();
    const result = await service.plan({
      missions: [
        {
          id: "s1",
          title: "survey alpha",
          kind: "survey",
          scope: ["src/alpha.ts"],
          tasks: ["read alpha"],
          context: "report how alpha works",
        },
      ],
    });
    expect(result.ok).toBe(true);
    expect(await store.readMission("s1")).toMatchObject({ status: "planned", kind: "survey" });

    const invalid = await service.plan({
      missions: [{ id: "s2", title: "bad kind", kind: "other" as never, scope: ["src/beta.ts"] }],
    });
    expect(invalid).toMatchObject({ ok: false, reason: "invalid-kind" });
  });

  test("planItems carries kind and rejects invalid-kind", async () => {
    const { store, service } = await harness({ ticketGraph: true });
    const items = [
      { id: "s1", title: "survey alpha", kind: "survey" as const, acceptance: ["report"], scope: ["src/alpha.ts"] },
    ];
    const preview = await service.planItems({ items });
    expect(preview.ok).toBe(true);
    if (!preview.ok || !preview.data) return;
    expect(preview.data.missions[0]?.kind).toBe("survey");

    const invalid = await service.planItems({
      items: [{ id: "s2", title: "bad", kind: "other" as never, acceptance: ["x"], scope: ["src/beta.ts"] }],
    });
    expect(invalid).toMatchObject({ ok: false, reason: "invalid-kind" });

    const applied = await service.planItems({ items, apply: true });
    expect(applied.ok).toBe(true);
    expect(await store.readMission("s1")).toMatchObject({ kind: "survey" });
  });

  test("old mission data without kind defaults to build on read", async () => {
    const { store, service } = await harness();
    await plan(service);
    const mission = (await store.readMission("t1")) as Mission;
    await store.transaction(async (tx) => {
      const { kind: _kind, ...legacy } = mission;
      await tx.writeMission(legacy);
    });
    const status = await service.mission({ missionID: "t1" });
    expect(status.ok).toBe(true);
    if (!status.ok) return;
    expect((status.data as { mission: Mission }).mission.kind).toBe("build");
  });

  test("survey spawns with a read-only brief, completes with zero changes, and merges as a noop", async () => {
    const { store, service, git, sessions } = await harness({ now: () => new Date(FIXED_NOW) });
    const planned = await service.plan({
      missions: [
        {
          id: "s1",
          title: "read alpha",
          kind: "survey",
          scope: ["src/alpha.ts"],
          tasks: ["inspect alpha"],
        },
      ],
    });
    if (!planned.ok) throw new Error(planned.message);
    const spawned = await service.spawn({ missionID: "s1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const brief = sessions.prompts.find((prompt) => prompt.sessionID === spawned.data!.sessionID)?.text ?? "";
    expect(brief).toContain("read-only survey");
    expect(brief).toContain("Scope (read-only; inspect only)");
    expect(brief).not.toContain("Scope (edit only these paths)");
    expect(brief).toContain("Do not modify");
    expect(brief).toContain("identical to its starting point");
    expect(brief).not.toContain("identical to base");
    expect(brief).toContain("TowerComplete");

    const completed = await service.complete({
      sessionID: spawned.data.sessionID,
      missionID: "s1",
      summary: "alpha reads from the registry",
      tasksDone: ["t1"],
    });
    expect(completed.ok).toBe(true);

    const merged = await service.merge({ missionID: "s1" });
    expect(merged.ok).toBe(true);
    expect(git.merged).toBe(false);
    expect(git.mergeCalls).toHaveLength(0);
    expect(await store.readReview("s1")).toBeUndefined();
    const mission = (await store.readMission("s1")) as Mission;
    expect(mission.status).toBe("merged");
    expect(mission.mergedAt).toBe(FIXED_ISO);
    expect(mission.mergedTip).toBe("base-tip");
    const log = await readFile(store.paths.log, "utf8");
    expect(log).toContain('"noop":true');
  });

  test("survey merge also succeeds when the branch is already missing", async () => {
    const { store, service, git } = await harness();
    await service.plan({
      missions: [{ id: "s1", title: "read alpha", kind: "survey", scope: ["src/alpha.ts"], tasks: ["inspect"] }],
    });
    const spawned = await service.spawn({ missionID: "s1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const completed = await service.complete({
      sessionID: spawned.data.sessionID,
      missionID: "s1",
      summary: "done",
      tasksDone: ["t1"],
    });
    if (!completed.ok) throw new Error(completed.message);
    git.branches.delete("feat/read-alpha");

    const merged = await service.merge({ missionID: "s1" });
    expect(merged.ok).toBe(true);
    expect(git.merged).toBe(false);
    const mission = (await store.readMission("s1")) as Mission;
    expect(mission.status).toBe("merged");
    expect(mission.mergedTip).toBe("base-tip");
  });

  test("survey rejects file changes at complete and merge, and refuses review and rebase", async () => {
    const { service, git } = await harness();
    await service.plan({
      missions: [{ id: "s1", title: "read alpha", kind: "survey", scope: ["src/alpha.ts"], tasks: ["inspect"] }],
    });
    const spawned = await service.spawn({ missionID: "s1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);

    git.changed = ["src/alpha.ts"];
    const changedComplete = await service.complete({
      sessionID: spawned.data.sessionID,
      missionID: "s1",
      summary: "changed a file",
      tasksDone: ["t1"],
    });
    expect(changedComplete).toMatchObject({ ok: false, reason: "read-only-survey" });
    if (!changedComplete.ok) expect(changedComplete.message).toContain("diff base");

    git.changed = [];
    const completed = await service.complete({
      sessionID: spawned.data.sessionID,
      missionID: "s1",
      summary: "done",
      tasksDone: ["t1"],
    });
    if (!completed.ok) throw new Error(completed.message);

    git.changed = ["src/alpha.ts"];
    expect(await service.merge({ missionID: "s1" })).toMatchObject({ ok: false, reason: "read-only-survey" });
    expect(await service.requestReview({ missionID: "s1" })).toMatchObject({ ok: false, reason: "not-reviewable" });
    expect(await service.rebase({ missionID: "s1" })).toMatchObject({ ok: false, reason: "not-rebasable" });
    expect(git.merged).toBe(false);
  });

  test("survey treats a branch tip equal to base as zero change even when changedFiles would report changes", async () => {
    const { service, git } = await harness();
    await service.plan({
      missions: [{ id: "s1", title: "read alpha", kind: "survey", scope: ["src/alpha.ts"], tasks: ["inspect"] }],
    });
    const spawned = await service.spawn({ missionID: "s1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    git.branchTips.set("feat/read-alpha", "base-tip");
    git.heads.set(spawned.data.worktree, "base-tip");
    git.changed = ["src/alpha.ts"];

    const completed = await service.complete({
      sessionID: spawned.data.sessionID,
      missionID: "s1",
      summary: "done",
      tasksDone: ["t1"],
    });
    expect(completed.ok).toBe(true);
    const merged = await service.merge({ missionID: "s1" });
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect((merged.data as { mergedTip: string }).mergedTip).toBe("base-tip");
    expect(git.merged).toBe(false);
  });

  test("survey complete refuses when the worktree HEAD differs from the mission branch tip", async () => {
    const { service, git } = await harness();
    await service.plan({
      missions: [{ id: "s1", title: "read alpha", kind: "survey", scope: ["src/alpha.ts"], tasks: ["inspect"] }],
    });
    const spawned = await service.spawn({ missionID: "s1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    git.heads.set(spawned.data.worktree, "moved-tip");

    const completed = await service.complete({
      sessionID: spawned.data.sessionID,
      missionID: "s1",
      summary: "done",
      tasksDone: ["t1"],
    });
    expect(completed).toMatchObject({ ok: false, reason: "tip-moved" });
  });

  test("survey complete refuses when the mission branch is missing", async () => {
    const { service, git } = await harness();
    await service.plan({
      missions: [{ id: "s1", title: "read alpha", kind: "survey", scope: ["src/alpha.ts"], tasks: ["inspect"] }],
    });
    const spawned = await service.spawn({ missionID: "s1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    git.branches.delete("feat/read-alpha");

    const completed = await service.complete({
      sessionID: spawned.data.sessionID,
      missionID: "s1",
      summary: "done",
      tasksDone: ["t1"],
    });
    expect(completed).toMatchObject({ ok: false, reason: "branch-missing" });
  });

  test("plans artifact missions, planItems carries artifact kind, and briefs keyArtifacts rules", async () => {
    const { store, service, sessions } = await harness({ ticketGraph: true });
    const planned = await service.plan({ missions: [ARTIFACT_MISSION] });
    expect(planned.ok).toBe(true);
    expect(await store.readMission("a1")).toMatchObject({ status: "planned", kind: "artifact" });

    const preview = await service.planItems({
      items: [{ id: "a2", title: "artifact item", kind: "artifact", acceptance: ["deliver"], scope: ["dist/"] }],
    });
    expect(preview.ok).toBe(true);
    if (preview.ok && preview.data) expect(preview.data.missions[0]?.kind).toBe("artifact");

    const spawned = await service.spawn({ missionID: "a1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const brief = sessions.prompts.find((entry) => entry.sessionID === spawned.data!.sessionID)?.text ?? "";
    expect(brief).toContain("artifact mission");
    expect(brief).toContain("keyArtifacts");
    expect(brief).toContain("entire mission tip");
    expect(brief).toContain("blob");
  });

  test("artifact complete requires valid keyArtifacts in scope, diff, and tip blobs", async () => {
    const { store, service, git } = await harness();
    await service.plan({ missions: [ARTIFACT_MISSION] });
    const spawned = await service.spawn({ missionID: "a1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const { sessionID, worktree } = spawned.data;
    git.commits.add(worktree);
    git.heads.set(worktree, "tip:a1");
    git.branchTips.set("feat/release-bundle", "tip:a1");
    const base = { sessionID, missionID: "a1", summary: "bundle ready", tasksDone: ["t1"] };

    expect(await service.complete(base)).toMatchObject({ ok: false, reason: "missing-artifacts" });
    expect(await service.complete({ ...base, keyArtifacts: [] })).toMatchObject({
      ok: false,
      reason: "missing-artifacts",
    });

    for (const bad of ["/etc/passwd", "C:/temp/a.txt", "../outside.txt", "dist/../escape.txt", "   ", ""]) {
      expect(await service.complete({ ...base, keyArtifacts: [bad] })).toMatchObject({
        ok: false,
        reason: "invalid-artifacts",
      });
    }

    git.changed = ["dist/bundle.txt", "src/report.ts", "dist/extra.bin", "other/out.txt"];
    expect(await service.complete({ ...base, keyArtifacts: ["other/out.txt"] })).toMatchObject({
      ok: false,
      reason: "invalid-artifacts",
    });
    expect(await service.complete({ ...base, keyArtifacts: ["dist/missing.txt"] })).toMatchObject({
      ok: false,
      reason: "invalid-artifacts",
    });

    git.blobs.set("tip:a1:dist/bundle.txt", false);
    const notBlob = await service.complete({ ...base, keyArtifacts: ["dist/bundle.txt"] });
    expect(notBlob).toMatchObject({ ok: false, reason: "invalid-artifacts" });
    if (!notBlob.ok) expect(notBlob.message).toContain("blob");
    git.blobs.set("tip:a1:dist/bundle.txt", true);

    git.heads.set(worktree, "other-tip");
    expect(await service.complete({ ...base, keyArtifacts: ["dist/bundle.txt"] })).toMatchObject({
      ok: false,
      reason: "tip-moved",
    });
    git.heads.set(worktree, "tip:a1");

    expect((await store.readMission("a1"))?.status).toBe("active");
    const completed = await service.complete({
      ...base,
      keyArtifacts: ["dist/bundle.txt", "./dist/bundle.txt", "src\\report.ts"],
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok || !completed.data) return;
    expect(completed.data.tip).toBe("tip:a1");
    const updated = (await store.readMission("a1")) as Mission;
    expect(updated.status).toBe("completed");
    expect(updated.completionTip).toBe("tip:a1");
    expect(updated.keyArtifacts).toEqual(["dist/bundle.txt", "src/report.ts"]);
    expect(updated.completionReport).toContain("Key artifacts");
    expect(updated.completionReport).toContain("- dist/bundle.txt");
    expect(updated.completionReport).toContain("Completion tip: tip:a1");
    expect(updated.completionReport).toContain("entire");
    expect(updated.completionReport).toContain("Additional committed files included in this tip: 2");
    const log = await readFile(store.paths.log, "utf8");
    expect(log).toContain('"kind":"artifact"');
    expect(log).toContain('"keyArtifacts":["dist/bundle.txt","src/report.ts"]');
  });

  test("artifact complete refuses a missing branch and measures keyArtifacts against the spawn snapshot diff", async () => {
    const SPAWN_BASE = "abc1234def567890abc1234def567890abc1234d";
    const first = await harness();
    await first.service.plan({ missions: [ARTIFACT_MISSION] });
    const spawned = await first.service.spawn({ missionID: "a1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    first.git.commits.add(spawned.data.worktree);
    first.git.heads.set(spawned.data.worktree, "tip:a1");
    first.git.branchTips.set("feat/release-bundle", "tip:a1");
    first.git.branches.delete("feat/release-bundle");
    expect(
      await first.service.complete({
        sessionID: spawned.data.sessionID,
        missionID: "a1",
        summary: "ready",
        tasksDone: ["t1"],
        keyArtifacts: ["dist/bundle.txt"],
      }),
    ).toMatchObject({ ok: false, reason: "branch-missing" });

    const second = await harness();
    await second.service.plan({ missions: [ARTIFACT_MISSION] });
    second.git.baseDirty = { paths: ["snapshot-only.txt"], unmerged: [] };
    second.git.snapshotCommit = SPAWN_BASE;
    const snapSpawned = await second.service.spawn({ missionID: "a1" });
    if (!snapSpawned.ok || !snapSpawned.data) throw new Error(snapSpawned.message);
    expect(snapSpawned.data.mission.spawnBase).toBe(SPAWN_BASE);
    second.git.commits.add(snapSpawned.data.worktree);
    second.git.heads.set(snapSpawned.data.worktree, "tip:a1");
    second.git.branchTips.set("feat/release-bundle", "tip:a1");
    second.git.changed = ["snapshot-only.txt"];
    second.git.changedPairs.set(`${SPAWN_BASE}..tip:a1`, ["dist/bundle.txt"]);
    second.git.changedPairs.set("base-tip..tip:a1", ["dist/bundle.txt", "snapshot-only.txt"]);
    second.git.changedFilesCalls.length = 0;
    const completed = await second.service.complete({
      sessionID: snapSpawned.data.sessionID,
      missionID: "a1",
      summary: "ready",
      tasksDone: ["t1"],
      keyArtifacts: ["dist/bundle.txt"],
    });
    expect(completed.ok).toBe(true);
    expect(second.git.changedFilesCalls).toEqual([{ from: SPAWN_BASE, to: "tip:a1" }]);
    expect(second.git.isBlobCalls).toEqual([{ rev: "tip:a1", path: "dist/bundle.txt" }]);
  });

  test("build and survey missions reject non-empty keyArtifacts", async () => {
    const { store, service, git } = await harness();
    await plan(service);
    await service.plan({
      missions: [{ id: "s1", title: "read alpha", kind: "survey", scope: ["src/alpha.ts"], tasks: ["inspect"] }],
    });
    const build = await service.spawn({ missionID: "t1" });
    if (!build.ok || !build.data) throw new Error(build.message);
    const buildMission = (await store.readMission("t1")) as Mission;
    git.commits.add(build.data.worktree);
    git.heads.set(build.data.worktree, "tip:t1");
    git.branchTips.set(buildMission.branch, "tip:t1");
    expect(
      await service.complete({
        sessionID: build.data.sessionID,
        missionID: "t1",
        summary: "done",
        tasksDone: buildMission.tasks.map((task) => task.id),
        keyArtifacts: ["src/alpha.ts"],
      }),
    ).toMatchObject({ ok: false, reason: "invalid-artifacts" });

    const survey = await service.spawn({ missionID: "s1" });
    if (!survey.ok || !survey.data) throw new Error(survey.message);
    expect(
      await service.complete({
        sessionID: survey.data.sessionID,
        missionID: "s1",
        summary: "done",
        tasksDone: ["t1"],
        keyArtifacts: ["src/alpha.ts"],
      }),
    ).toMatchObject({ ok: false, reason: "invalid-artifacts" });
  });

  test("artifact accept validates mission state and records tip-bound acceptance", async () => {
    const { store, service, git } = await harness();
    await plan(service);
    await service.plan({ missions: [ARTIFACT_MISSION] });
    await service.plan({
      missions: [{ id: "b1", title: "build alpha", scope: ["src/other.ts"], tasks: ["build"] }],
    });

    expect(await service.mission({ action: "accept", acceptanceTip: "tip:a1" })).toMatchObject({
      ok: false,
      reason: "missing-mission",
    });
    expect(await service.mission({ missionID: "nope", action: "accept", acceptanceTip: "tip:a1" })).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(await service.mission({ missionID: "b1", action: "accept", acceptanceTip: "tip:b1" })).toMatchObject({
      ok: false,
      reason: "not-artifact",
    });

    const spawned = await service.spawn({ missionID: "a1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    expect(await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "tip:a1" })).toMatchObject({
      ok: false,
      reason: "not-completed",
    });

    const mission = (await store.readMission("a1")) as Mission;
    git.commits.add(spawned.data.worktree);
    git.heads.set(spawned.data.worktree, "tip:a1");
    git.branchTips.set("feat/release-bundle", "tip:a1");
    git.changed = ["dist/bundle.txt"];
    const completed = await service.complete({
      sessionID: spawned.data.sessionID,
      missionID: "a1",
      summary: "bundle ready",
      tasksDone: mission.tasks.map((task) => task.id),
      keyArtifacts: ["dist/bundle.txt"],
    });
    expect(completed.ok).toBe(true);

    expect(await service.mission({ missionID: "a1", action: "accept" })).toMatchObject({
      ok: false,
      reason: "missing-acceptance-tip",
    });
    expect(
      await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "   " }),
    ).toMatchObject({ ok: false, reason: "missing-acceptance-tip" });
    expect(
      await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "tip:a1", text: "note" }),
    ).toMatchObject({ ok: false, reason: "invalid-input" });
    expect(
      await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "other-tip" }),
    ).toMatchObject({ ok: false, reason: "completion-tip-mismatch" });

    git.branchTips.set("feat/release-bundle", "moved-tip");
    expect(
      await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "tip:a1" }),
    ).toMatchObject({ ok: false, reason: "tip-moved" });
    git.branches.delete("feat/release-bundle");
    expect(
      await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "tip:a1" }),
    ).toMatchObject({ ok: false, reason: "tip-moved" });
    git.branches.add("feat/release-bundle");
    git.branchTips.set("feat/release-bundle", "tip:a1");

    await store.updateState((state) => {
      state.autoWake = { consecutive: 3, pausedAt: "2026-01-01T00:00:00.000Z" };
    });
    const accepted = await service.mission({
      missionID: "a1",
      action: "accept",
      acceptanceTip: "tip:a1",
      summary: "  looks good  ",
    });
    expect(accepted.ok).toBe(true);
    const updated = (await store.readMission("a1")) as Mission;
    expect(updated.acceptance).toEqual({
      acceptanceTip: "tip:a1",
      acceptedAt: expect.any(String),
      summary: "looks good",
    });
    expect((await store.readState())?.autoWake?.consecutive).toBeUndefined();
    expect((await store.readState())?.autoWake?.pausedAt).toBeUndefined();
    const log = await readFile(store.paths.log, "utf8");
    expect(log).toContain("artifact-accepted");
    expect(log).toContain('"acceptanceTip":"tip:a1"');
  });

  test("artifact accept is refused while Tower is off", async () => {
    const { store, service, git } = await harness();
    await service.plan({ missions: [ARTIFACT_MISSION] });
    const completed = await artifactCompleted(service, store, git);
    await store.updateState((state) => {
      state.mode = "off";
    });

    expect(
      await service.mission({ missionID: "a1", action: "accept", acceptanceTip: completed.completed.tip }),
    ).toMatchObject({ ok: false, reason: "mode-off" });
    expect((await store.readMission("a1"))?.acceptance).toBeUndefined();
  });

  test("artifact acceptance is tip-bound: new commits and rebase require fresh acceptance", async () => {
    const { store, service, git } = await harness();
    await service.plan({ missions: [ARTIFACT_MISSION] });
    await acceptedArtifact(service, store, git);

    git.branchTips.set("feat/release-bundle", "new-tip");
    expect(
      await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "tip:a1" }),
    ).toMatchObject({ ok: false, reason: "tip-moved" });
    expect(await service.merge({ missionID: "a1" })).toMatchObject({ ok: false, reason: "tip-moved" });
    git.branchTips.set("feat/release-bundle", "tip:a1");

    git.ancestor = false;
    const rebased = await service.rebase({ missionID: "a1" });
    expect(rebased.ok).toBe(true);
    if (rebased.ok) expect(rebased.message).toContain("was cleared");
    let mission = (await store.readMission("a1")) as Mission;
    expect(mission.completionTip).toBe("rebase-tip");
    expect(mission.acceptance).toBeUndefined();
    expect(mission.rebaseWaivers).toBeUndefined();
    expect(await readFile(store.paths.log, "utf8")).toContain('"acceptanceCleared":true');

    git.ancestor = true;
    expect(await service.merge({ missionID: "a1" })).toMatchObject({ ok: false, reason: "no-acceptance" });
    expect(
      await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "tip:a1" }),
    ).toMatchObject({ ok: false, reason: "completion-tip-mismatch" });
    const reaccepted = await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "rebase-tip" });
    expect(reaccepted.ok).toBe(true);
    mission = (await store.readMission("a1")) as Mission;
    expect(mission.acceptance).toMatchObject({ acceptanceTip: "rebase-tip" });

    const merged = await service.merge({ missionID: "a1" });
    expect(merged.ok).toBe(true);
    expect(git.mergeCalls).toHaveLength(1);
    expect(git.mergeCalls[0]?.ref).toBe("rebase-tip");
    expect((await store.readMission("a1"))?.status).toBe("merged");
    expect(await readFile(store.paths.log, "utf8")).toContain('"kind":"artifact"');
  });

  test("artifact rebase wording matches acceptance state and conflict handoff mentions keyArtifacts", async () => {
    const { store, service, git, sessions } = await harness();
    await service.plan({ missions: [ARTIFACT_MISSION] });
    await artifactCompleted(service, store, git);

    git.ancestor = false;
    const rebased = await service.rebase({ missionID: "a1" });
    expect(rebased.ok).toBe(true);
    if (rebased.ok) expect(rebased.message).not.toContain("was cleared");
    expect(await readFile(store.paths.log, "utf8")).toContain('"acceptanceCleared":false');

    git.ancestor = false;
    git.rebaseConflict = true;
    expect(await service.rebase({ missionID: "a1" })).toMatchObject({ ok: false, reason: "rebase-conflict" });
    expect(sessions.prompts.at(-1)?.text).toContain("keyArtifacts");
  });

  test("artifact merge requires acceptance even with a clean review, and needs no review after acceptance", async () => {
    const { store, service, git } = await harness();
    await service.plan({ missions: [ARTIFACT_MISSION] });
    await artifactCompleted(service, store, git);
    const request = await service.requestReview({ missionID: "a1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const verdict = await service.review({
      sessionID: request.data.sessionID,
      missionID: "a1",
      status: "clean",
      summary: "advisory clean",
    });
    expect(verdict.ok).toBe(true);
    expect(await store.readReview("a1")).toMatchObject({ status: "clean", merge: "merge", tip: "tip:a1" });

    expect(await service.merge({ missionID: "a1" })).toMatchObject({ ok: false, reason: "no-acceptance" });
    expect(git.merged).toBe(false);

    const accepted = await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "tip:a1" });
    expect(accepted.ok).toBe(true);
    const merged = await service.merge({ missionID: "a1" });
    expect(merged.ok).toBe(true);
    expect(git.mergeCalls).toHaveLength(1);
    expect(git.mergeCalls[0]?.ref).toBe("tip:a1");
    expect((await store.readMission("a1"))?.status).toBe("merged");

    await service.plan({
      missions: [{ ...ARTIFACT_MISSION, id: "a2", title: "second bundle", scope: ["out/"] }],
    });
    await acceptedArtifact(service, store, git, "a2", ["out/result.txt"], ["out/result.txt"]);
    expect(await store.readReview("a2")).toBeUndefined();
    git.merged = false;
    git.mergeCalls.length = 0;
    const second = await service.merge({ missionID: "a2" });
    expect(second.ok).toBe(true);
    expect(git.mergeCalls[0]?.ref).toBe("tip:a2");
    expect((await store.readMission("a2"))?.status).toBe("merged");
  });

  test("artifact merge enforces completion-tip match, stale base, scope, and base-dirty", async () => {
    const { store, service, git } = await harness();
    await service.plan({ missions: [ARTIFACT_MISSION] });
    await acceptedArtifact(service, store, git);

    const mission = (await store.readMission("a1")) as Mission;
    await store.transaction(async (tx) => {
      await tx.writeMission({
        ...mission,
        acceptance: { acceptanceTip: "wrong-tip", acceptedAt: "2026-01-01T00:00:00.000Z" },
      });
    });
    expect(await service.merge({ missionID: "a1" })).toMatchObject({
      ok: false,
      reason: "completion-tip-mismatch",
    });
    await store.transaction(async (tx) => {
      await tx.writeMission({ ...mission, completionTip: null });
    });
    expect(await service.merge({ missionID: "a1" })).toMatchObject({ ok: false, reason: "tip-moved" });
    await store.transaction(async (tx) => {
      await tx.writeMission(mission);
    });

    git.ancestor = false;
    expect(await service.merge({ missionID: "a1" })).toMatchObject({ ok: false, reason: "stale-base" });
    git.ancestor = true;

    git.changed = ["dist/bundle.txt", "outside.txt"];
    expect(await service.merge({ missionID: "a1" })).toMatchObject({ ok: false, reason: "out-of-scope" });
    git.changed = ["dist/bundle.txt"];

    git.dirty = ["dist/bundle.txt"];
    expect(await service.merge({ missionID: "a1" })).toMatchObject({ ok: false, reason: "base-dirty" });
    git.dirty = [];

    expect((await service.merge({ missionID: "a1" })).ok).toBe(true);
  });

  test("artifact merge uses spawnBase diff for out-of-scope and base diff for base-dirty", async () => {
    const SPAWN_BASE = "abc1234def567890abc1234def567890abc1234d";
    const { store, service, git } = await harness();
    await service.plan({ missions: [ARTIFACT_MISSION] });
    git.baseDirty = { paths: ["snapshot-only.txt"], unmerged: [] };
    git.snapshotCommit = SPAWN_BASE;
    const spawned = await service.spawn({ missionID: "a1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const mission = (await store.readMission("a1")) as Mission;
    expect(mission.spawnBase).toBe(SPAWN_BASE);
    git.commits.add(spawned.data.worktree);
    git.heads.set(spawned.data.worktree, "tip:a1");
    git.branchTips.set("feat/release-bundle", "tip:a1");
    git.changedPairs.set(`${SPAWN_BASE}..tip:a1`, ["dist/bundle.txt"]);
    git.changedPairs.set("base-tip..tip:a1", ["dist/bundle.txt", "snapshot-only.txt"]);
    git.changed = ["dist/bundle.txt", "snapshot-only.txt"];
    const completed = await service.complete({
      sessionID: spawned.data.sessionID,
      missionID: "a1",
      summary: "ready",
      tasksDone: mission.tasks.map((task) => task.id),
      keyArtifacts: ["dist/bundle.txt"],
    });
    expect(completed.ok).toBe(true);
    expect((await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "tip:a1" })).ok).toBe(true);

    git.dirty = ["snapshot-only.txt"];
    expect(await service.merge({ missionID: "a1" })).toMatchObject({ ok: false, reason: "base-dirty" });
    git.dirty = [];
    git.changedFilesCalls.length = 0;
    const merged = await service.merge({ missionID: "a1" });
    expect(merged.ok).toBe(true);
    expect(git.changedFilesCalls).toEqual([
      { from: SPAWN_BASE, to: "tip:a1" },
      { from: "base-tip", to: "tip:a1" },
    ]);
  });

  test("artifact keyArtifacts and merge gates handle non-ASCII paths", async () => {
    const { store, service, git } = await harness();
    await service.plan({ missions: [ARTIFACT_MISSION] });
    const completed = await artifactCompleted(
      service,
      store,
      git,
      "a1",
      ["dist/报告.txt"],
      ["dist/报告.txt"],
    );
    expect(completed.completed.mission.keyArtifacts).toEqual(["dist/报告.txt"]);
    expect((await service.mission({ missionID: "a1", action: "accept", acceptanceTip: "tip:a1" })).ok).toBe(true);

    git.changed = ["dist/报告.txt", "其他/文件.txt"];
    const outside = await service.merge({ missionID: "a1" });
    expect(outside).toMatchObject({ ok: false, reason: "out-of-scope" });
    if (!outside.ok) expect(outside.message).toContain("其他/文件.txt");
    git.changed = ["dist/报告.txt"];
    git.dirty = ["dist/报告.txt"];
    expect(await service.merge({ missionID: "a1" })).toMatchObject({ ok: false, reason: "base-dirty" });
    git.dirty = [];
    const merged = await service.merge({ missionID: "a1" });
    expect(merged.ok).toBe(true);
    expect((await store.readMission("a1"))?.status).toBe("merged");
  });

  test("worker briefing stays project-generic", async () => {
    const { service, store } = await harness();
    await plan(service);
    const mission = (await store.readMission("t1")) as Mission;
    const text = workerBrief(mission);

    expect(text).toContain("TowerComplete");
    expect(text).not.toContain("sample tests");
    expect(text).not.toContain("bun install");
  });

  test("plans T1-T4, auto-adds the shared-registry merge dep, and persists branches", async () => {
    const { store, service } = await harness();
    const missions = await plan(service);
    const byId = new Map(missions.map((mission) => [mission.id, mission]));

    expect(byId.get("t1")?.deps).toEqual([]);
    expect(byId.get("t2")?.deps).toEqual(["t1"]);
    expect(byId.get("t2")?.notes).toContain("auto-merge-dep:t1");
    expect(byId.get("t3")?.deps).toEqual(["t1"]);
    expect(byId.get("t4")?.deps).toEqual(["t1", "t2", "t3"]);
    expect(byId.get("t1")?.branch).toBe("feat/alpha-feature");

    const state = await store.readState();
    expect(state?.missions.sort()).toEqual(["t1", "t2", "t3", "t4"]);
    expect(await store.readMission("t1")).toMatchObject({ status: "planned", kind: "build" });
  });

  test("auto-adds a merge dep when a directory scope overlaps a file scope", async () => {
    const { service } = await harness();
    const result = await service.plan({
      missions: [
        { id: "d1", title: "directory scope", scope: ["src/"], tasks: ["touch alpha"] },
        { id: "d2", title: "file scope", scope: ["src/alpha.ts"], tasks: ["touch alpha too"] },
      ],
    });
    if (!result.ok) throw new Error(result.message);
    const byId = new Map(result.data!.missions.map((mission) => [mission.id, mission]));

    expect(byId.get("d2")?.deps).toEqual(["d1"]);
    expect(byId.get("d2")?.notes).toContain("auto-merge-dep:d1");
  });

  test("refuses duplicate mission ids and existing branches", async () => {
    const { service, git } = await harness();
    await plan(service);

    const duplicate = await service.plan({ missions: [{ id: "t1", title: "again", scope: ["src/x.ts"] }] });
    expect(duplicate).toMatchObject({ ok: false, reason: "duplicate-id" });

    git.branches.add("feat/new-thing");
    const branch = await service.plan({ missions: [{ id: "t9", title: "new thing", scope: ["src/y.ts"] }] });
    expect(branch).toMatchObject({ ok: false, reason: "branch-exists" });
  });

  test("refuses a second mission that would reuse an existing branch", async () => {
    const { service } = await harness();
    await plan(service);

    const result = await service.plan({
      missions: [{ id: "t5", title: "alpha feature", scope: ["src/other.ts"] }],
    });
    expect(result).toMatchObject({ ok: false, reason: "branch-exists" });
  });

  test("spawns T1 and T2 in parallel, with branch, worktree, roster, and worker briefing", async () => {
    const { store, service, git, sessions } = await harness();
    await plan(service);

    const [t1, t2] = await Promise.all([
      service.spawn({ missionID: "t1" }),
      service.spawn({ missionID: "t2" }),
    ]);
    expect(t1.ok).toBe(true);
    expect(t2.ok).toBe(true);
    if (!t1.ok || !t2.ok) return;
    const a = t1.data;
    const b = t2.data;
    if (!a || !b) return;

    const state = await store.readState();
    expect(state?.roster[a.sessionID]).toMatchObject({ role: "worker", mission: "t1", status: "active" });
    expect(state?.roster[b.sessionID]).toMatchObject({ role: "worker", mission: "t2", status: "active" });
    expect(git.branches.has("feat/alpha-feature")).toBe(true);
    expect(git.branches.has("feat/beta-feature")).toBe(true);
    expect(await git.currentBranch(a.worktree)).toBe("feat/alpha-feature");
    expect(sessions.prompts.find((prompt) => prompt.sessionID === a.sessionID)?.text).toContain("TowerComplete");
    expect(sessions.prompts.find((prompt) => prompt.sessionID === a.sessionID)?.text).toContain("src/alpha.ts");
  });

  test("planItems previews and spawns an ASCII-safe branch for a non-ASCII title", async () => {
    const { service, store, git } = await harness({ ticketGraph: true });
    const items = [
      { id: "zh", title: "功能甲", acceptance: ["works"], scope: ["src/zh.ts"] },
    ];
    const preview = await service.planItems({ items });
    expect(preview.ok).toBe(true);
    if (!preview.ok || !preview.data) return;
    const branch = preview.data.missions[0]!.branch;
    expect(branch).toMatch(/^feat\/mission-[0-9a-f]{6}$/);
    expect(isValidBranchName(branch)).toBe(true);

    const applied = await service.planItems({ items, apply: true });
    expect(applied.ok).toBe(true);
    expect(await store.readMission("zh")).toMatchObject({ branch });
    const spawned = await service.spawn({ missionID: "zh" });
    expect(spawned.ok).toBe(true);
    expect(git.branches.has(branch)).toBe(true);
  });

  test("maxRunning limits concurrent active missions and releases the slot when a mission ends", async () => {
    const { service, worktree, sessions } = await harness({ maxRunning: 1 });
    await plan(service);

    const first = await service.spawn({ missionID: "t1" });
    expect(first.ok).toBe(true);
    const second = await service.spawn({ missionID: "t2" });
    expect(second).toMatchObject({ ok: false, reason: "max-running" });
    expect(worktree.created).toHaveLength(1);
    expect(sessions.created).toHaveLength(1);

    expect((await service.abandon({ missionID: "t1" })).ok).toBe(true);
    const afterAbandon = await service.spawn({ missionID: "t2" });
    expect(afterAbandon.ok).toBe(true);

    expect((await service.pause({ missionID: "t2" })).ok).toBe(true);
    const afterPause = await service.spawn({ missionID: "t3" });
    expect(afterPause.ok).toBe(true);
  });

  test("spawnFrontier stops at maxRunning and reports remaining ready missions as skipped", async () => {
    const { service } = await harness({ ticketGraph: true, maxRunning: 1 });
    const items = [
      { id: "alpha", title: "Alpha", acceptance: ["alpha works"], scope: ["src/alpha.ts"] },
      { id: "beta", title: "Beta", acceptance: ["beta works"], scope: ["src/beta.ts"] },
    ];
    expect((await service.planItems({ items, apply: true })).ok).toBe(true);

    const frontier = await service.spawnFrontier({});
    expect(frontier.ok).toBe(true);
    if (!frontier.ok || !frontier.data) return;
    expect(frontier.data.ready).toEqual(["alpha", "beta"]);
    expect(frontier.data.spawned.map((entry) => entry.missionID)).toEqual(["alpha"]);
    expect(frontier.data.skipped).toEqual([{ missionID: "beta", reason: "max-running" }]);
  });

  test("concurrent spawn requests in one service are serialized under maxRunning", async () => {
    const { service, store, worktree, sessions } = await harness({ maxRunning: 1 });
    await plan(service);

    const results = await Promise.all([
      service.spawn({ missionID: "t1" }),
      service.spawn({ missionID: "t2" }),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ ok: false, reason: "max-running" });
    expect(worktree.created).toHaveLength(1);
    expect(sessions.created).toHaveLength(1);
    const missions = await store.listMissions();
    expect(missions.filter((mission) => mission.status === "active")).toHaveLength(1);
  });

  test("concurrent spawn requests across service instances recheck the cap and clean up the loser", async () => {
    const { service, store, git, worktree, sessions } = await harness({ maxRunning: 1 });
    await plan(service);
    const other = createMissionService({
      store,
      git,
      worktree,
      sessions,
      notifyTower: async () => undefined,
      maxRunning: 1,
    });
    const originalCreate = worktree.create.bind(worktree);
    let arrivals = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolveBarrier) => {
      releaseBarrier = resolveBarrier;
    });
    worktree.create = async (input) => {
      arrivals += 1;
      if (arrivals === 2) releaseBarrier();
      await barrier;
      return originalCreate(input);
    };

    const results = await Promise.all([
      service.spawn({ missionID: "t1" }),
      other.spawn({ missionID: "t2" }),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ ok: false, reason: "max-running" });
    expect(worktree.created).toHaveLength(2);
    expect(worktree.removed).toHaveLength(1);
    expect(sessions.created).toHaveLength(2);
    expect(sessions.interrupted).toHaveLength(1);
    const missions = await store.listMissions();
    expect(missions.filter((mission) => mission.status === "active")).toHaveLength(1);
    const state = await store.readState();
    expect(
      Object.values(state?.roster ?? {}).filter((entry) => entry.role === "worker" && entry.status === "active"),
    ).toHaveLength(1);
  });

  test("concurrent spawn and spawnFrontier never exceed maxRunning", async () => {
    const { service, store, worktree, sessions } = await harness({ ticketGraph: true, maxRunning: 1 });
    const items = [
      { id: "alpha", title: "Alpha", acceptance: ["alpha works"], scope: ["src/alpha.ts"] },
      { id: "beta", title: "Beta", acceptance: ["beta works"], scope: ["src/beta.ts"] },
    ];
    expect((await service.planItems({ items, apply: true })).ok).toBe(true);

    await Promise.all([service.spawn({ missionID: "alpha" }), service.spawnFrontier({})]);
    expect(worktree.created).toHaveLength(1);
    expect(sessions.created).toHaveLength(1);
    const missions = await store.listMissions();
    expect(missions.filter((mission) => mission.status === "active")).toHaveLength(1);
  });

  test("spawn requires the base checkout when the main tree is dirty", async () => {
    const { service, git } = await harness();
    await plan(service);

    git.dirty = ["src/registry.ts"];
    git.current.set("canonical", "other");
    expect(await service.spawn({ missionID: "t1" })).toMatchObject({ ok: false, reason: "base-mismatch" });

    git.current.set("canonical", "main");
    const result = await service.spawn({ missionID: "t1" });
    expect(result.ok).toBe(true);
  });

  test("spawn refuses sensitive or oversized base snapshot files instead of silently dropping or committing them", async () => {
    const { service, git, worktree, sessions } = await harness();
    await plan(service);
    git.baseDirty = { paths: [".env.local", "src/registry.ts", "dist/big.bin"], unmerged: [] };
    git.oversizedBaseFiles = ["dist/big.bin"];

    const refused = await service.spawn({ missionID: "t1" });
    expect(refused).toMatchObject({ ok: false, reason: "base-snapshot-sensitive" });
    if (refused.ok) throw new Error("expected refusal");
    expect(refused.message).toContain(".env.local");
    expect(refused.message).toContain("dist/big.bin");
    expect(worktree.created).toHaveLength(0);
    expect(sessions.created).toHaveLength(0);
    expect(git.snapshotCalls).toHaveLength(0);

    git.baseDirty = { paths: ["src/registry.ts"], unmerged: [] };
    const allowed = await service.spawn({ missionID: "t1" });
    expect(allowed.ok).toBe(true);
  });

  test("spawn treats a git stub without snapshotUnsafePaths as having no unsafe snapshot paths", async () => {
    const { service, git } = await harness();
    await plan(service);
    git.baseDirty = { paths: [".env"], unmerged: [] };
    git.snapshotCommit = "abc1234def567890abc1234def567890abc1234d";
    const withoutGuard = git as { snapshotUnsafePaths?: GitPort["snapshotUnsafePaths"] };
    withoutGuard.snapshotUnsafePaths = undefined;

    const spawned = await service.spawn({ missionID: "t1" });
    expect(spawned.ok).toBe(true);
    expect(spawned.ok && spawned.data?.mission.spawnBase).toBe(git.snapshotCommit);
  });

  test("spawn maps a late BaseSnapshotSensitiveError from snapshotBaseWip to base-snapshot-sensitive", async () => {
    const { service, git, worktree, sessions } = await harness();
    await plan(service);
    git.baseDirty = { paths: ["src/registry.ts"], unmerged: [] };
    git.snapshotError = new BaseSnapshotSensitiveError([".env.late-created"]);

    const result = await service.spawn({ missionID: "t1" });
    expect(result).toMatchObject({ ok: false, reason: "base-snapshot-sensitive" });
    if (result.ok) throw new Error("expected refusal");
    expect(result.message).toContain(".env.late-created");
    expect(worktree.created).toHaveLength(0);
    expect(sessions.created).toHaveLength(0);

    git.snapshotError = new Error("disk full");
    const failed = await service.spawn({ missionID: "t1" });
    expect(failed).toMatchObject({ ok: false, reason: "base-snapshot-failed" });
  });

  test("spawn snapshots dirty base changes into spawnBase and briefs the worker", async () => {
    const SPAWN_BASE = "abc1234def567890abc1234def567890abc1234d";
    const { store, service, git, worktree, sessions } = await harness();
    await plan(service);
    git.baseDirty = { paths: ["src/registry.ts"], unmerged: [] };
    git.snapshotCommit = SPAWN_BASE;

    const result = await service.spawn({ missionID: "t1" });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.data) throw new Error(result.message);
    expect(result.data.mission.spawnBase).toBe(SPAWN_BASE);
    expect((await store.readMission("t1"))?.spawnBase).toBe(SPAWN_BASE);
    expect(git.snapshotCalls).toEqual([
      {
        cwd: store.canonical,
        baseRef: "main",
        message: "tower: snapshot of uncommitted base checkout changes (t1)",
      },
    ]);
    expect(worktree.created[0]?.ref).toBe("main");
    expect(git.switchCalls.at(-1)?.startPoint).toBe(SPAWN_BASE);
    const prompt = sessions.prompts.find((entry) => entry.sessionID === result.data!.sessionID)?.text ?? "";
    expect(prompt).toContain("snapshot commit abc1234");
    expect(prompt).toContain("never revert, amend, or claim it as your own work");
    expect(prompt).toContain("your own commits go on top of it");
    expect(await readFile(store.paths.log, "utf8")).toContain(`"spawnBase":"${SPAWN_BASE}"`);
  });

  test("spawn without dirty base changes or snapshot commit does not record spawnBase", async () => {
    const { store, service, git } = await harness();
    await plan(service);
    const clean = await service.spawn({ missionID: "t1" });
    expect(clean.ok).toBe(true);
    if (!clean.ok || !clean.data) throw new Error(clean.message);
    expect(clean.data.mission.spawnBase).toBeUndefined();
    expect((await store.readMission("t1"))?.spawnBase).toBeUndefined();
    expect(git.snapshotCalls).toHaveLength(0);
    expect(git.switchCalls.at(-1)?.startPoint).toBeUndefined();

    git.baseDirty = { paths: ["src/registry.ts"], unmerged: [] };
    git.snapshotCommit = null;
    const noSnapshot = await service.spawn({ missionID: "t2" });
    expect(noSnapshot.ok).toBe(true);
    if (!noSnapshot.ok || !noSnapshot.data) throw new Error(noSnapshot.message);
    expect(noSnapshot.data.mission.spawnBase).toBeUndefined();
    expect(git.snapshotCalls).toHaveLength(1);
    expect(git.switchCalls.at(-1)?.startPoint).toBeUndefined();
  });

  test("spawn refuses unmerged base paths and a dirty base checkout on another branch or detached HEAD", async () => {
    const { service, git, worktree, sessions } = await harness();
    await plan(service);
    git.baseDirty = { paths: [], unmerged: ["src/registry.ts"] };
    expect(await service.spawn({ missionID: "t1" })).toMatchObject({ ok: false, reason: "base-unmerged" });
    expect(worktree.created).toHaveLength(0);
    expect(sessions.created).toHaveLength(0);
    expect(git.snapshotCalls).toHaveLength(0);

    git.baseDirty = { paths: ["src/registry.ts"], unmerged: [] };
    git.current.set("canonical", "other");
    expect(await service.spawn({ missionID: "t1" })).toMatchObject({ ok: false, reason: "base-mismatch" });
    git.current.set("canonical", null);
    expect(await service.spawn({ missionID: "t1" })).toMatchObject({ ok: false, reason: "base-mismatch" });
    expect(worktree.created).toHaveLength(0);
    expect(sessions.created).toHaveLength(0);
    expect(git.snapshotCalls).toHaveLength(0);

    git.current.set("canonical", "main");
    git.snapshotCommit = "abc1234def567890abc1234def567890abc1234d";
    expect((await service.spawn({ missionID: "t1" })).ok).toBe(true);
  });

  test("spawn failure cleans up a newly created branch and worktree without touching pre-existing branches", async () => {
    let failLock = false;
    const { store, service, git, sessions, worktree } = await harness({
      storeOptions: {
        openLockFile: async (path, flags) => {
          if (failLock) throw new Error("store down");
          return open(path, flags);
        },
      },
    });
    await plan(service);
    const preexisting = await worktree.create({ name: "preexisting", ref: "main" });
    const originalSwitch = git.switchNewBranch.bind(git);
    git.switchNewBranch = async (cwd, branch, startPoint) => {
      await originalSwitch(cwd, branch, startPoint);
      throw new Error("switch failed after branch creation");
    };
    const switchFailed = await service.spawn({ missionID: "t1" });
    expect(switchFailed).toMatchObject({ ok: false, reason: "worktree-failed" });
    expect(git.deleteBranchCalls).toEqual(["feat/alpha-feature"]);
    expect(git.branches.has("feat/alpha-feature")).toBe(false);
    const newlyCreated = worktree.created.at(-1)!.directory;
    expect(newlyCreated).not.toBe(preexisting.directory);
    expect(worktree.removed).toEqual([newlyCreated]);
    expect(worktree.removed).not.toContain(preexisting.directory);
    expect(await worktree.list()).toEqual([{ directory: preexisting.directory }]);
    git.switchNewBranch = originalSwitch;

    sessions.createError = "session failed";
    const sessionFailed = await service.spawn({ missionID: "t1" });
    expect(sessionFailed).toMatchObject({ ok: false, reason: "session-failed" });
    expect(git.deleteBranchCalls).toHaveLength(2);
    expect(git.branches.has("feat/alpha-feature")).toBe(false);
    sessions.createError = null;

    failLock = true;
    const txFailed = await service.spawn({ missionID: "t1" });
    expect(txFailed).toMatchObject({ ok: false, reason: "store-error" });
    expect(git.deleteBranchCalls).toHaveLength(3);
    expect(git.branches.has("feat/alpha-feature")).toBe(false);
    failLock = false;

    git.branches.add("feat/alpha-feature");
    const exists = await service.spawn({ missionID: "t1" });
    expect(exists).toMatchObject({ ok: false, reason: "branch-exists" });
    expect(git.deleteBranchCalls).toHaveLength(3);
    expect(git.branches.has("feat/alpha-feature")).toBe(true);
  });

  test("complete requires a worker commit beyond the spawn snapshot", async () => {
    const SPAWN_BASE = "abc1234def567890abc1234def567890abc1234d";
    const { store, service, git } = await harness();
    await plan(service);
    git.baseDirty = { paths: ["src/registry.ts"], unmerged: [] };
    git.snapshotCommit = SPAWN_BASE;
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const { sessionID, worktree } = spawned.data;
    const mission = (await store.readMission("t1")) as Mission;

    expect(
      await service.complete({
        sessionID,
        missionID: "t1",
        summary: "done",
        tasksDone: mission.tasks.map((task) => task.id),
      }),
    ).toMatchObject({ ok: false, reason: "no-commits" });
    expect(git.hasCommitsSinceCalls.at(-1)).toEqual({ base: SPAWN_BASE, cwd: worktree });

    git.commits.add(worktree);
    git.heads.set(worktree, "tip:t1");
    git.branchTips.set(mission.branch, "tip:t1");
    const completed = await service.complete({
      sessionID,
      missionID: "t1",
      summary: "done",
      tasksDone: mission.tasks.map((task) => task.id),
    });
    expect(completed.ok).toBe(true);
  });

  test("survey zero-change is measured relative to the spawn snapshot", async () => {
    const SPAWN_BASE = "abc1234def567890abc1234def567890abc1234d";
    const { store, service, git, sessions } = await harness();
    await service.plan({
      missions: [{ id: "s1", title: "read alpha", kind: "survey", scope: ["src/alpha.ts"], tasks: ["inspect"] }],
    });
    git.baseDirty = { paths: ["snapshot-only.txt"], unmerged: [] };
    git.snapshotCommit = SPAWN_BASE;
    const spawned = await service.spawn({ missionID: "s1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    expect(spawned.data.mission.spawnBase).toBe(SPAWN_BASE);
    expect(git.branchTips.get("feat/read-alpha")).toBe(SPAWN_BASE);
    const brief = sessions.prompts.find((entry) => entry.sessionID === spawned.data!.sessionID)?.text ?? "";
    expect(brief).toContain("snapshot commit abc1234");
    expect(brief).toContain("create no commits");

    // Any diff computed against mission.base would be non-empty because the snapshot touched a file.
    git.changed = ["snapshot-only.txt"];
    git.changedPairs.set(`base-tip..${SPAWN_BASE}`, ["snapshot-only.txt"]);

    const completed = await service.complete({
      sessionID: spawned.data.sessionID,
      missionID: "s1",
      summary: "done",
      tasksDone: ["t1"],
    });
    expect(completed.ok).toBe(true);
    const merged = await service.merge({ missionID: "s1" });
    expect(merged.ok).toBe(true);
    expect(git.merged).toBe(false);
    expect((await store.readMission("s1"))?.status).toBe("merged");
  });

  test("merge excludes spawn snapshot files from out-of-scope but still guards base-dirty collisions", async () => {
    const SPAWN_BASE = "abc1234def567890abc1234def567890abc1234d";
    const { store, service, git } = await harness();
    await plan(service);
    git.baseDirty = { paths: ["snapshot-only.txt"], unmerged: [] };
    git.snapshotCommit = SPAWN_BASE;
    await reviewedMission(service, store, git, "t1");
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.spawnBase).toBe(SPAWN_BASE);
    expect(mission.completionTip).toBe("tip:t1");

    // The mission's own diff vs spawnBase stays in scope; the diff vs base also contains the snapshot file.
    git.changedPairs.set(`${SPAWN_BASE}..tip:t1`, ["src/alpha.ts"]);
    git.changedPairs.set("base-tip..tip:t1", ["src/alpha.ts", "snapshot-only.txt"]);

    git.ancestor = false;
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "stale-base" });
    git.ancestor = true;

    git.dirty = ["snapshot-only.txt"];
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "base-dirty" });

    git.dirty = [];
    git.changedFilesCalls.length = 0;
    const merged = await service.merge({ missionID: "t1" });
    expect(merged.ok).toBe(true);
    expect(git.changedFilesCalls).toEqual([
      { from: SPAWN_BASE, to: "tip:t1" },
      { from: "base-tip", to: "tip:t1" },
    ]);
    expect((await store.readMission("t1"))?.status).toBe("merged");
  });

  test("merge falls back to the base diff when spawnBase is no longer an ancestor after rebase", async () => {
    const SPAWN_BASE = "abc1234def567890abc1234def567890abc1234d";
    const { store, service, git } = await harness();
    await plan(service);
    git.baseDirty = { paths: ["snapshot-only.txt"], unmerged: [] };
    git.snapshotCommit = SPAWN_BASE;
    await reviewedMission(service, store, git, "t1");

    git.ancestor = false;
    const rebased = await service.rebase({ missionID: "t1" });
    expect(rebased.ok).toBe(true);
    expect((await store.readMission("t1"))?.completionTip).toBe("rebase-tip");

    git.ancestor = true;
    git.ancestorOverride = (ancestor) => (ancestor === SPAWN_BASE ? false : undefined);
    git.changed = ["src/alpha.ts"];
    git.changedFilesCalls.length = 0;
    const merged = await service.merge({ missionID: "t1" });
    expect(merged.ok).toBe(true);
    expect(git.changedFilesCalls).toEqual([{ from: "base-tip", to: "rebase-tip" }]);
  });

  test("refuses to spawn merged, abandoned, or completed missions", async () => {
    const { store, service } = await harness();
    await plan(service);
    const mission = (await store.readMission("t1")) as Mission;

    for (const status of ["merged", "abandoned", "completed"] as const) {
      await store.transaction(async (tx) => {
        await tx.writeMission({ ...mission, status });
      });
      const result = await service.spawn({ missionID: "t1" });
      expect(result).toMatchObject({ ok: false, reason: status === "completed" ? "already-completed" : "terminal-mission" });
    }
  });

  test("complete refuses dirty worktrees and open tasks, then completes and wakes Tower", async () => {
    const { store, service, git, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const { sessionID, worktree } = spawned.data;
    const mission = (await store.readMission("t1")) as Mission;

    git.clean.set(worktree, false);
    expect(await service.complete({ sessionID, missionID: "t1", summary: "done", tasksDone: ["t1", "t2"] })).toMatchObject({
      ok: false,
      reason: "worktree-dirty",
    });
    git.clean.set(worktree, true);

    expect(await service.complete({ sessionID, missionID: "t1", summary: "done", tasksDone: [] })).toMatchObject({
      ok: false,
      reason: "open-tasks",
    });
    expect(await service.complete({ sessionID, missionID: "t1", summary: "done", tasksDone: ["t1", "t2"] })).toMatchObject({
      ok: false,
      reason: "no-commits",
    });

    git.commits.add(worktree);
    git.heads.set(worktree, "tip:t1");
    const result = await service.complete({
      sessionID,
      missionID: "t1",
      summary: "alpha works",
      tasksDone: mission.tasks.map((task) => task.id),
    });
    expect(result.ok).toBe(true);
    const updated = (await store.readMission("t1")) as Mission;
    expect(updated.status).toBe("completed");
    expect(updated.completionTip).toBe("tip:t1");
    expect(updated.completionReport).toBe("alpha works");
    expect(notifications.at(-1)).toContain("Mission t1 completed");
  });

  test("requestReview maps foreign history failures to foreign-state", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    store.listReviewHistory = async () => { throw new ForeignTowerStateError("Kimi Code Tower state"); };

    expect(await service.requestReview({ missionID: "t1" })).toMatchObject({
      ok: false,
      reason: "foreign-state",
      message: "Kimi Code Tower state",
    });
  });

  test("requests a detached review worktree at the completion tip and binds the reviewer session", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    const { completed } = await completeMission(service, store, git, "t1");

    const request = await service.requestReview({ missionID: "t1" });
    expect(request.ok).toBe(true);
    if (!request.ok || !request.data) return;
    const { review, sessionID } = request.data;
    expect(review.tip).toBe(completed.tip);
    expect(review.round).toBe(1);
    expect(review.worktree).toContain("review-alpha-feature-r1");
    const permissions = sessions.created.find((session) => session.id === sessionID)?.permissions ?? [];
    expect(permissions).toEqual(
      expect.arrayContaining([
        { action: "edit", resource: "*", effect: "deny" },
        { action: "TowerFinalReview", resource: "*", effect: "deny" },
      ]),
    );
    expect(permissions.some((rule) => rule.action === "TowerReview")).toBe(false);
    expect(sessions.prompts.find((prompt) => prompt.sessionID === sessionID)?.text).toContain(completed.tip);

    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.reviewRound).toBe(1);
    expect(await store.readReview("t1")).toMatchObject({ status: "pending", round: 1, tip: completed.tip });
  });

  test("refuses a second review request while a review is pending", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");

    const first = await service.requestReview({ missionID: "t1" });
    expect(first.ok).toBe(true);
    const second = await service.requestReview({ missionID: "t1" });
    expect(second).toMatchObject({ ok: false, reason: "review-pending" });
  });

  test("review binds the exact tip and refuses a moved review worktree", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    const { completed } = await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const { review, sessionID } = request.data;

    git.heads.set(review.worktree!, "moved");
    expect(await service.review({ sessionID, missionID: "t1", status: "clean" })).toMatchObject({ ok: false, reason: "tip-moved" });

    git.heads.set(review.worktree!, completed.tip);
    const verdict = await service.review({ sessionID, missionID: "t1", status: "clean", summary: "looks good" });
    expect(verdict.ok).toBe(true);
    expect(await store.readReview("t1")).toMatchObject({ status: "clean", merge: "merge", tip: completed.tip });
    expect((await store.readState())?.roster[sessionID]).toMatchObject({ status: "released" });
  });

  test("lifecycle keeps a reviewer released without idle-without-review after its clean review", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const reviewerSessionID = request.data.sessionID;

    expect(await service.review({ sessionID: reviewerSessionID, missionID: "t1", status: "clean" })).toMatchObject({ ok: true });
    expect(await store.readReview("t1")).toMatchObject({ status: "clean", reviewerSessionID });
    expect(await service.lifecycle({ sessionID: reviewerSessionID, state: "idle" })).toMatchObject({ ok: true });

    const roster = (await store.readState())?.roster[reviewerSessionID];
    expect(roster).toMatchObject({ status: "released" });
    expect(roster?.lifecycle).toBeUndefined();
  });

  test("lifecycle rechecks review completion before writing reviewer state", async () => {
    let injectReview!: () => Promise<void>;
    let lifecycleStarted = false;
    const { service, store, git, notifications } = await harness({
      storeOptions: {
        openLockFile: async (path, flags) => {
          // lifecycle has completed its initial read but has not acquired its write lock.
          // Run the public review action at that external filesystem boundary, before lifecycle
          // can enter its transaction and read the review again.
          if (lifecycleStarted) await injectReview();
          return open(path, flags);
        },
      },
    });
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const reviewerSessionID = request.data.sessionID;
    let injected = false;
    injectReview = async () => {
      if (injected) return;
      injected = true;
      const reviewed = await service.review({
        sessionID: reviewerSessionID,
        missionID: "t1",
        status: "clean",
        summary: "clean",
      });
      expect(reviewed.ok).toBe(true);
    };

    lifecycleStarted = true;
    const result = await service.lifecycle({ sessionID: reviewerSessionID, state: "idle" });

    expect(result).toMatchObject({ ok: true });
    expect(injected).toBe(true);
    expect(await store.readReview("t1")).toMatchObject({ status: "clean", reviewerSessionID });
    const entry = (await store.readState())?.roster[reviewerSessionID];
    expect(entry).toMatchObject({ status: "released" });
    expect(entry?.lifecycle).toBeUndefined();
    expect(entry?.diedAt).toBeUndefined();
    expect(notifications.some((text) => text.includes("idle-without-review"))).toBe(false);
    const entries = await readLog(store);
    const reviewIndex = entries.findIndex((entry) => entry.type === "review-completed");
    expect(reviewIndex).toBeGreaterThanOrEqual(0);
    expect(
      entries.slice(reviewIndex + 1).some(
        (entry) => entry.type === "session-lifecycle" && entry.lifecycle === "idle-without-review",
      ),
    ).toBe(false);
  });

  test("lifecycle rechecks mission status before writing worker state", async () => {
    let injectPause!: () => Promise<void>;
    let lifecycleStarted = false;
    const { service, store, git, notifications } = await harness({
      storeOptions: {
        openLockFile: async (path, flags) => {
          // Pause through the public service after lifecycle's initial read but before its
          // transaction acquires the external lock-file boundary and rechecks mission status.
          if (lifecycleStarted) await injectPause();
          return open(path, flags);
        },
      },
    });
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const workerSessionID = spawned.data.sessionID;
    let injected = false;
    injectPause = async () => {
      if (injected) return;
      injected = true;
      expect(await service.pause({ missionID: "t1" })).toMatchObject({ ok: true });
    };

    lifecycleStarted = true;
    const result = await service.lifecycle({ sessionID: workerSessionID, state: "idle" });

    expect(result).toMatchObject({ ok: true });
    expect(injected).toBe(true);
    expect(await store.readMission("t1")).toMatchObject({ status: "paused" });
    const entry = (await store.readState())?.roster[workerSessionID];
    expect(entry).toMatchObject({ status: "released", lifecycle: "paused" });
    expect(notifications.some((text) => text.includes("idle-without-complete"))).toBe(false);
    const entries = await readLog(store);
    const pauseIndex = entries.findIndex((entry) => entry.type === "mission-paused");
    expect(pauseIndex).toBeGreaterThanOrEqual(0);
    expect(
      entries.slice(pauseIndex + 1).some(
        (entry) => entry.type === "session-lifecycle" && entry.lifecycle === "idle-without-complete",
      ),
    ).toBe(false);
  });

  test("lifecycle records idle-without-review while the reviewer's review is pending", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const reviewerSessionID = request.data.sessionID;

    expect(await store.readReview("t1")).toMatchObject({ status: "pending", reviewerSessionID });
    expect(await service.lifecycle({ sessionID: reviewerSessionID, state: "idle" })).toMatchObject({ ok: true });
    expect((await store.readState())?.roster[reviewerSessionID]).toMatchObject({
      status: "released",
      lifecycle: "idle-without-review",
    });
  });

  test("clean review clears a previously recorded idle-without-review", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const reviewerSessionID = request.data.sessionID;

    expect(await service.lifecycle({ sessionID: reviewerSessionID, state: "idle" })).toMatchObject({ ok: true });
    expect((await store.readState())?.roster[reviewerSessionID]).toMatchObject({
      status: "released",
      lifecycle: "idle-without-review",
    });

    expect(await service.review({ sessionID: reviewerSessionID, missionID: "t1", status: "clean" })).toMatchObject({ ok: true });
    const roster = (await store.readState())?.roster[reviewerSessionID];
    expect(roster).toMatchObject({ status: "released" });
    expect(roster?.lifecycle).toBeUndefined();
    expect(roster?.lifecycleAt).toBeUndefined();
  });

  test("lifecycle ignores a previous round's reviewer while a newer review is pending", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    const { spawned } = await completeMission(service, store, git, "t1");
    const first = await service.requestReview({ missionID: "t1" });
    if (!first.ok || !first.data) throw new Error(first.message);
    const firstReviewerID = first.data.sessionID;
    expect(await service.review({ sessionID: firstReviewerID, missionID: "t1", status: "hold", findings: ["missing test"] })).toMatchObject({
      ok: true,
    });

    const worktree = spawned.worktree;
    git.commits.add(worktree);
    git.heads.set(worktree, "tip:t1-rework");
    git.branchTips.set("feat/alpha-feature", "tip:t1-rework");
    const mission = (await store.readMission("t1")) as Mission;
    expect(
      await service.complete({
        sessionID: spawned.sessionID,
        missionID: "t1",
        summary: "added test",
        tasksDone: mission.tasks.map((task) => task.id),
      }),
    ).toMatchObject({ ok: true });

    const second = await service.requestReview({ missionID: "t1" });
    if (!second.ok || !second.data) throw new Error(second.message);
    const secondReviewerID = second.data.sessionID;
    expect(secondReviewerID).not.toBe(firstReviewerID);
    expect(await store.readReview("t1")).toMatchObject({ status: "pending", round: 2, reviewerSessionID: secondReviewerID });

    expect(await service.lifecycle({ sessionID: firstReviewerID, state: "idle" })).toMatchObject({ ok: true });
    const roster = (await store.readState())?.roster[firstReviewerID];
    expect(roster).toMatchObject({ status: "released" });
    expect(roster?.lifecycle).toBeUndefined();
  });

  test("a hold verdict sends the mission back to the worker without losing the review", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    const { spawned } = await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);

    const verdict = await service.review({
      sessionID: request.data.sessionID,
      missionID: "t1",
      status: "hold",
      findings: ["missing test"],
    });
    expect(verdict.ok).toBe(true);
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("active");
    expect(mission.blockers).toEqual([]);
    expect((await store.readReview("t1"))?.findings).toContain("missing test");
    expect((await store.readState())?.roster[spawned.sessionID]).toMatchObject({ status: "active" });
    expect(sessions.prompts.at(-1)?.text).toContain("missing test");
    expect(await store.readReview("t1")).toMatchObject({ status: "hold", merge: "hold" });
  });

  test("a hold can be reworked, re-reviewed clean, and merged", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    const { spawned } = await completeMission(service, store, git, "t1");
    const first = await service.requestReview({ missionID: "t1" });
    if (!first.ok || !first.data) throw new Error(first.message);
    await service.review({
      sessionID: first.data.sessionID,
      missionID: "t1",
      status: "hold",
      findings: ["missing test"],
    });

    const worktree = spawned.worktree;
    git.commits.add(worktree);
    git.heads.set(worktree, "tip:t1-rework");
    git.branchTips.set("feat/alpha-feature", "tip:t1-rework");
    const mission = (await store.readMission("t1")) as Mission;
    const rework = await service.complete({
      sessionID: spawned.sessionID,
      missionID: "t1",
      summary: "added test",
      tasksDone: mission.tasks.map((task) => task.id),
    });
    expect(rework.ok).toBe(true);

    const second = await service.requestReview({ missionID: "t1" });
    if (!second.ok || !second.data) throw new Error(second.message);
    const clean = await service.review({
      sessionID: second.data.sessionID,
      missionID: "t1",
      status: "clean",
      summary: "fixed",
    });
    expect(clean.ok).toBe(true);

    git.changed = ["src/alpha.ts", "src/registry.ts"];
    expect((await service.merge({ missionID: "t1" })).ok).toBe(true);
  });

  test("two review rounds archive history and brief the next reviewer with previous findings", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    const { spawned } = await completeMission(service, store, git, "t1");
    const first = await service.requestReview({ missionID: "t1" });
    if (!first.ok || !first.data) throw new Error(first.message);
    const hold = await service.review({
      sessionID: first.data.sessionID,
      missionID: "t1",
      status: "hold",
      summary: "missing coverage",
      findings: [
        "missing test",
        { type: "bug", title: "Edge case", severity: "high", summary: "empty input breaks" },
      ],
    });
    expect(hold.ok).toBe(true);
    expect((await store.listReviewHistory("t1")).map((review) => [review.round, review.status])).toEqual([
      [1, "hold"],
    ]);

    const worktree = spawned.worktree;
    git.commits.add(worktree);
    git.heads.set(worktree, "tip:t1-rework");
    git.branchTips.set("feat/alpha-feature", "tip:t1-rework");
    const mission = (await store.readMission("t1")) as Mission;
    const rework = await service.complete({
      sessionID: spawned.sessionID,
      missionID: "t1",
      summary: "added test",
      tasksDone: mission.tasks.map((task) => task.id),
    });
    expect(rework.ok).toBe(true);
    const second = await service.requestReview({ missionID: "t1" });
    if (!second.ok || !second.data) throw new Error(second.message);
    const brief = sessions.prompts.find((prompt) => prompt.sessionID === second.data!.sessionID)?.text ?? "";
    expect(brief).toContain("Previous review rounds:");
    expect(brief).toContain("Round 1: hold — missing coverage");
    expect(brief).toContain("missing test");
    expect(brief).toContain("[bug/high] Edge case — empty input breaks");

    const clean = await service.review({
      sessionID: second.data.sessionID,
      missionID: "t1",
      status: "clean",
      summary: "fixed",
    });
    expect(clean.ok).toBe(true);
    const history = await store.listReviewHistory("t1");
    expect(history.map((review) => [review.round, review.status])).toEqual([
      [1, "hold"],
      [2, "clean"],
    ]);
    expect((await store.readReview("t1"))?.status).toBe("clean");
    expect((await readdir(store.paths.reviewHistory)).sort()).toEqual(["t1-r1.json", "t1-r2.json"]);
  });

  test("reviewerBrief shows only the five most recent previous rounds and tolerates missing history", async () => {
    const { service, store } = await harness();
    const planned = await service.plan({ missions: [PLAN[0]!] });
    if (!planned.ok) throw new Error(planned.message);
    const mission = (await store.readMission("t1")) as Mission;
    const current: ReviewFile = {
      missionID: "t1",
      tip: "tip-8",
      status: "pending",
      merge: null,
      reviewerSessionID: "ses_r8",
      round: 8,
      findings: [],
    };
    const legacy = reviewerBrief(mission, current, "main");
    expect(legacy).not.toContain("Previous review rounds");

    const history: ReviewFile[] = Array.from({ length: 7 }, (_, index) => ({
      missionID: "t1",
      tip: `tip-${index + 1}`,
      status: "hold",
      merge: "hold",
      reviewerSessionID: "ses_r",
      round: index + 1,
      findings: [`finding-${index + 1}`],
      summary: `summary-${index + 1}`,
    }));
    const brief = reviewerBrief(mission, current, "main", history);
    expect(brief).toContain("Previous review rounds:");
    expect(brief).not.toContain("Round 1:");
    expect(brief).not.toContain("Round 2:");
    expect(brief).not.toContain("finding-1");
    expect(brief).toContain("Round 3: hold — summary-3");
    expect(brief).toContain("Round 7: hold — summary-7");
    expect(brief.indexOf("Round 3:")).toBeLessThan(brief.indexOf("Round 7:"));
  });

  test("caps review rounds at five", async () => {
    const { service, store, git } = await harness({ reviewLimit: 1 });
    await plan(service);
    const { completed } = await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    expect(request.ok).toBe(true);
    if (!request.ok) return;
    const verdict = await service.review({
      sessionID: request.data!.sessionID,
      missionID: "t1",
      status: "clean",
    });
    expect(verdict.ok).toBe(true);
    const second = await service.requestReview({ missionID: "t1" });
    expect(second).toMatchObject({ ok: false, reason: "rework-limit" });
    expect(completed.tip).toBe("tip:t1");
  });

  test("mission status lists deps and steering reaches the worker", async () => {
    const { service, sessions } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok) throw new Error(`${spawned.reason}: ${spawned.message}`);

    const summary = await service.mission({});
    expect(summary.ok).toBe(true);
    if (!summary.ok) return;
    const list = summary.data as Array<{ id: string; deps: string[] }>;
    expect(list).toMatchObject([
      { id: "t1", deps: [] },
      { id: "t2", deps: ["t1"] },
      { id: "t3", deps: ["t1"] },
      { id: "t4", deps: ["t1", "t2", "t3"] },
    ]);

    const steer = await service.mission({ missionID: "t1", action: "steer", text: "please add a test" });
    expect(steer.ok).toBe(true);
    expect(sessions.prompts.at(-1)).toMatchObject({ sessionID: spawned.data!.sessionID, text: "please add a test" });
  });

  test("lifecycle records death diagnostics for failed and interrupted sessions and truncates reason", async () => {
    const { service, store } = await harness({ now: () => new Date(FIXED_NOW) });
    await plan(service);
    const first = await service.spawn({ missionID: "t1" });
    const second = await service.spawn({ missionID: "t2" });
    const third = await service.spawn({ missionID: "t3" });
    if (!first.ok || !second.ok || !third.ok || !first.data || !second.data || !third.data) throw new Error("spawn failed");
    const long = "x".repeat(600);

    expect(await service.lifecycle({ sessionID: first.data.sessionID, state: "failed", detail: long })).toMatchObject({ ok: true });
    expect(await service.lifecycle({ sessionID: second.data.sessionID, state: "interrupted", detail: "shutdown" })).toMatchObject({ ok: true });
    expect(await service.lifecycle({ sessionID: third.data.sessionID, state: "idle" })).toMatchObject({ ok: true });

    const roster = (await store.readState())?.roster;
    expect(roster?.[first.data.sessionID]).toMatchObject({
      status: "released",
      lifecycle: "execution-failed",
      lifecycleDetail: long,
      deathStatus: "failed",
    });
    expect(roster?.[first.data.sessionID]?.diedAt).toBe(FIXED_ISO);
    expect(roster?.[first.data.sessionID]?.deathReason).toHaveLength(500);
    expect(roster?.[second.data.sessionID]).toMatchObject({
      status: "released",
      lifecycle: "execution-interrupted",
      deathStatus: "interrupted",
      deathReason: "shutdown",
    });
    expect(roster?.[second.data.sessionID]?.diedAt).toBe(FIXED_ISO);
    expect(roster?.[third.data.sessionID]).toMatchObject({ status: "released", lifecycle: "idle-without-complete" });
    expect(roster?.[third.data.sessionID]?.diedAt).toBeUndefined();
    expect(roster?.[third.data.sessionID]?.deathStatus).toBeUndefined();
  });

  test("resume, steer, and reactivation clear death diagnostics from the worker roster", async () => {
    const { service, store, git, sessions } = await harness({ now: () => new Date(FIXED_NOW) });
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const workerID = spawned.data.sessionID;

    await service.lifecycle({ sessionID: workerID, state: "failed", detail: "boom" });
    expect((await store.readState())?.roster[workerID]?.diedAt).toBe(FIXED_ISO);

    sessions.live.set(workerID, false);
    expect(await service.mission({ missionID: "t1", action: "resume" })).toMatchObject({ ok: true });
    let entry = (await store.readState())?.roster[workerID];
    expect(entry?.status).toBe("active");
    expect(entry?.diedAt).toBeUndefined();
    expect(entry?.deathStatus).toBeUndefined();
    expect(entry?.deathReason).toBeUndefined();
    expect(entry?.lifecycle).toBeUndefined();

    await store.updateState((state) => {
      const roster = state.roster[workerID]!;
      roster.status = "released";
      roster.diedAt = "2026-01-01T00:00:00.000Z";
      roster.deathStatus = "failed";
      roster.deathReason = "boom";
    });
    expect(await service.mission({ missionID: "t1", action: "steer", text: "continue" })).toMatchObject({ ok: true });
    entry = (await store.readState())?.roster[workerID];
    expect(entry?.status).toBe("active");
    expect(entry?.diedAt).toBeUndefined();
    expect(entry?.deathStatus).toBeUndefined();
    expect(entry?.deathReason).toBeUndefined();

    await completeMission(service, store, git, "t2");
    const request = await service.requestReview({ missionID: "t2" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const worker2 = ((await store.readMission("t2")) as Mission | undefined)?.owner;
    if (!worker2) throw new Error("missing worker");
    await store.updateState((state) => {
      state.roster[worker2] = {
        role: "worker",
        mission: "t2",
        status: "released",
        diedAt: "2026-01-01T00:00:00.000Z",
        deathStatus: "failed",
        deathReason: "boom",
      };
    });
    expect(
      await service.review({ sessionID: request.data.sessionID, missionID: "t2", status: "hold", findings: ["fix"] }),
    ).toMatchObject({ ok: true });
    expect((await store.readState())?.roster[worker2]).toMatchObject({ role: "worker", mission: "t2", status: "active" });
    expect((await store.readState())?.roster[worker2]?.diedAt).toBeUndefined();
  });

  test("reconcile skips foreign state without writing", async () => {
    const { service, store, notifications } = await harness();
    const content = JSON.stringify({ version: 1, mode: "branch", createdAt: "2026-01-01", roster: { agents: [] }, missions: [] });
    await writeFile(store.paths.state, content, "utf8");

    expect(await service.reconcile()).toEqual({
      ok: true,
      message: "Foreign Tower state; reconcile skipped.",
      data: { gaps: [], woke: false, skipped: "foreign-state" },
    });
    expect(await readFile(store.paths.state, "utf8")).toBe(content);
    expect(notifications).toEqual([]);
    expect(await readdir(store.paths.comms)).toEqual(["state.json"]);
  });

  test("reconcile confirms a worker gap on the second tick and records autoWake", async () => {
    const { service, store, sessions, notifications } = await harness({ now: () => new Date(FIXED_NOW) });
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    sessions.live.set("ses_tower", false);
    sessions.live.set(spawned.data.sessionID, false);

    const first = await service.reconcile();
    expect(first).toMatchObject({ ok: true, data: { gaps: [], woke: false } });
    expect(notifications).toHaveLength(0);

    const second = await service.reconcile();
    expect(second).toMatchObject({ ok: true, data: { woke: true } });
    if (!second.ok || !second.data) throw new Error("reconcile failed");
    expect(second.data.gaps.map((gap) => gap.key)).toEqual(["worker-ended:t1"]);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain("worker-ended:t1");
    expect(notifications[0]).toContain("ended-without-complete");
    expect(notifications[0]).toContain("TowerStatus");
    expect(notifications[0]).toContain("TowerMission");
    const state = await store.readState();
    expect(state?.autoWake?.consecutive).toBe(1);
    expect(state?.autoWake?.lastWakeAt).toBe(FIXED_ISO);
    const log = await readFile(store.paths.log, "utf8");
    expect(log).toContain('"type":"auto-wake"');
  });

  test("reconcile skips while the owner is running or Tower is off", async () => {
    const { service, store, sessions, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    sessions.live.set("ses_tower", true);
    sessions.live.set(spawned.data.sessionID, false);

    for (let index = 0; index < 3; index += 1) {
      expect(await service.reconcile()).toMatchObject({ ok: true, data: { woke: false } });
    }
    expect(notifications).toHaveLength(0);

    await store.updateState((state) => {
      state.mode = "off";
    });
    expect(await service.reconcile()).toMatchObject({
      ok: true,
      data: { gaps: [], woke: false, skipped: "mode-off" },
    });
  });

  test("reconcile re-alerts after a gap disappears and returns", async () => {
    const { service, sessions, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    const worker = spawned.data.sessionID;
    sessions.live.set("ses_tower", false);
    sessions.live.set(worker, false);

    await service.reconcile();
    await service.reconcile();
    expect(notifications).toHaveLength(1);

    sessions.live.set(worker, true);
    await service.reconcile();
    sessions.live.set(worker, false);
    await service.reconcile();
    expect(notifications).toHaveLength(1);
    await service.reconcile();
    expect(notifications).toHaveLength(2);
  });

  test("progress clears in-memory alerted gaps so a persistent gap re-confirms", async () => {
    const { service, sessions, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    const worker = spawned.data.sessionID;
    sessions.live.set("ses_tower", false);
    sessions.live.set(worker, false);

    await service.reconcile();
    expect(await service.reconcile()).toMatchObject({ ok: true, data: { woke: true } });
    expect(notifications).toHaveLength(1);

    const progressed = await service.plan({
      missions: [{ id: "extra", title: "extra work", scope: ["src/extra.ts"], tasks: ["implement extra"] }],
    });
    expect(progressed.ok).toBe(true);

    expect(await service.reconcile()).toMatchObject({ ok: true, data: { gaps: [], woke: false } });
    expect(await service.reconcile()).toMatchObject({ ok: true, data: { woke: true } });
    expect(notifications).toHaveLength(2);
  });

  test("reconcile pauses after 8 wakes without progress and retries after the cooldown", async () => {
    let current = Date.parse("2026-01-01T00:00:00.000Z");
    const { service, store, sessions, notifications } = await harness({ now: () => new Date(current) });
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    const worker = spawned.data.sessionID;
    sessions.live.set("ses_tower", false);
    sessions.live.set(worker, false);

    const wakeOnce = async () => {
      sessions.live.set(worker, false);
      const pending = await service.reconcile();
      expect(pending.ok && pending.data?.woke).toBe(false);
      const confirmed = await service.reconcile();
      expect(confirmed.ok && confirmed.data?.woke).toBe(true);
      sessions.live.set(worker, true);
      await service.reconcile();
    };
    for (let index = 1; index <= MAX_AUTO_WAKES; index += 1) {
      await wakeOnce();
      expect((await store.readState())?.autoWake?.consecutive).toBe(index);
    }
    expect(notifications).toHaveLength(MAX_AUTO_WAKES);

    sessions.live.set(worker, false);
    await service.reconcile();
    const paused = await service.reconcile();
    expect(paused).toMatchObject({ ok: true, data: { woke: false, skipped: "paused" } });
    expect(notifications).toHaveLength(MAX_AUTO_WAKES);
    let state = await store.readState();
    expect(state?.autoWake?.consecutive).toBe(MAX_AUTO_WAKES);
    expect(state?.autoWake?.pausedAt).toBe(new Date(current).toISOString());

    current += AUTO_WAKE_COOLDOWN_MS;
    sessions.live.set(worker, true);
    await service.reconcile();
    sessions.live.set(worker, false);
    await service.reconcile();
    const retried = await service.reconcile();
    expect(retried).toMatchObject({ ok: true, data: { woke: true } });
    expect(notifications).toHaveLength(MAX_AUTO_WAKES + 1);
    state = await store.readState();
    expect(state?.autoWake?.consecutive).toBe(MAX_AUTO_WAKES);
    expect(state?.autoWake?.pausedAt).toBeUndefined();
  });

  test("progress operations clear autoWake counters and backoff", async () => {
    const { service, store, sessions } = await harness({ now: () => new Date(FIXED_NOW) });
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    sessions.live.set("ses_tower", false);
    sessions.live.set(spawned.data.sessionID, false);
    await service.reconcile();
    await service.reconcile();
    await service.noteWakeFailure("provider overloaded");

    let state = await store.readState();
    expect(state?.autoWake?.consecutive).toBe(1);
    expect(state?.autoWake?.backoffUntil).toBe(new Date(FIXED_NOW + 60_000).toISOString());
    expect(state?.autoWake?.backoffFailures).toBe(1);

    const planned = await service.plan({
      missions: [{ id: "t5", title: "beta five", scope: ["src/beta5.ts"], tasks: ["implement"] }],
    });
    expect(planned.ok).toBe(true);
    state = await store.readState();
    expect(state?.autoWake?.consecutive).toBeUndefined();
    expect(state?.autoWake?.pausedAt).toBeUndefined();
    expect(state?.autoWake?.backoffUntil).toBeUndefined();
    expect(state?.autoWake?.backoffKind).toBeUndefined();
    expect(state?.autoWake?.backoffFailures).toBeUndefined();
    expect(state?.autoWake?.lastWakeAt).toBe(FIXED_ISO);
  });

  test("owner execution success clears autoWake backoff but worker success does not", async () => {
    const { service, store } = await harness();
    const seed = () =>
      store.updateState((state) => {
        state.autoWake = {
          lastWakeAt: "2026-01-01T00:00:00.000Z",
          consecutive: 3,
          pausedAt: "2026-01-01T00:01:00.000Z",
          backoffUntil: "2026-01-01T00:05:00.000Z",
          backoffKind: "overload",
          backoffFailures: 2,
        };
      });

    await seed();
    expect(await service.ownerSucceeded("ses_worker")).toBe(false);
    let state = await store.readState();
    expect(state?.autoWake).toMatchObject({
      lastWakeAt: "2026-01-01T00:00:00.000Z",
      consecutive: 3,
      pausedAt: "2026-01-01T00:01:00.000Z",
      backoffUntil: "2026-01-01T00:05:00.000Z",
      backoffKind: "overload",
      backoffFailures: 2,
    });

    expect(await service.ownerSucceeded("ses_tower")).toBe(true);
    state = await store.readState();
    expect(state?.autoWake).toMatchObject({ lastWakeAt: "2026-01-01T00:00:00.000Z" });
    expect(state?.autoWake?.consecutive).toBeUndefined();
    expect(state?.autoWake?.pausedAt).toBeUndefined();
    expect(state?.autoWake?.backoffUntil).toBeUndefined();
    expect(state?.autoWake?.backoffKind).toBeUndefined();
    expect(state?.autoWake?.backoffFailures).toBeUndefined();
  });

  test("reconcile skips waking until backoffUntil passes", async () => {
    let current = Date.parse("2026-01-01T00:00:00.000Z");
    const { service, store, sessions, notifications } = await harness({ now: () => new Date(current) });
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    const worker = spawned.data.sessionID;
    sessions.live.set("ses_tower", false);
    sessions.live.set(worker, false);
    await store.updateState((state) => {
      state.autoWake = {
        backoffUntil: new Date(current + 60_000).toISOString(),
        backoffKind: "overload",
        backoffFailures: 1,
      };
    });

    await service.reconcile();
    const skipped = await service.reconcile();
    expect(skipped).toMatchObject({ ok: true, data: { woke: false, skipped: "backoff" } });
    expect(notifications).toHaveLength(0);

    current += 60_000;
    sessions.live.set(worker, true);
    await service.reconcile();
    sessions.live.set(worker, false);
    await service.reconcile();
    expect(await service.reconcile()).toMatchObject({ ok: true, data: { woke: true } });
    expect(notifications).toHaveLength(1);
    const state = await store.readState();
    expect(state?.autoWake?.consecutive).toBe(1);
    expect(state?.autoWake?.backoffUntil).toBeUndefined();
  });

  test("noteWakeFailure applies overload and quota backoff and ignores unrelated messages", async () => {
    let current = Date.parse("2026-01-01T00:00:00.000Z");
    const { service, store } = await harness({ now: () => new Date(current) });

    await service.noteWakeFailure("something unrelated");
    expect((await store.readState())?.autoWake).toBeUndefined();

    await service.noteWakeFailure("provider overloaded (429)");
    let state = await store.readState();
    expect(state?.autoWake).toMatchObject({
      backoffKind: "overload",
      backoffFailures: 1,
      backoffUntil: new Date(current + 60_000).toISOString(),
    });

    current += 10_000;
    await service.noteWakeFailure("rate limit retry-after: 200");
    state = await store.readState();
    expect(state?.autoWake).toMatchObject({
      backoffKind: "overload",
      backoffFailures: 2,
      backoffUntil: new Date(current + 205_000).toISOString(),
    });

    current += 10_000;
    await service.noteWakeFailure("insufficient_quota", 120_000);
    state = await store.readState();
    expect(state?.autoWake).toMatchObject({
      backoffKind: "quota",
      backoffFailures: 3,
      backoffUntil: new Date(current + 3_600_000).toISOString(),
    });
    const log = await readFile(store.paths.log, "utf8");
    expect(log).toContain('"type":"auto-wake-backoff"');
  });

  test("reconcile reports notify-failed without incrementing autoWake", async () => {
    const { service, store, sessions, notifications, failNotify } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    sessions.live.set("ses_tower", false);
    sessions.live.set(spawned.data.sessionID, false);
    failNotify("synthetic failed");

    await service.reconcile();
    const failed = await service.reconcile();
    if (failed.ok) throw new Error("expected notify-failed");
    expect(failed.reason).toBe("notify-failed");
    expect(failed.message).toContain("synthetic failed");
    expect((await store.readState())?.autoWake?.consecutive).toBeUndefined();
    expect(notifications).toHaveLength(0);
  });

  test("reconcile detects reviewer-ended and died roster gaps", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    sessions.live.set("ses_tower", false);
    sessions.live.set(request.data.sessionID, false);

    await service.reconcile();
    const reviewer = await service.reconcile();
    expect(reviewer.ok && reviewer.data?.woke).toBe(true);
    expect(notifications.at(-1)).toContain("reviewer-ended:t1");
    expect(notifications.at(-1)).toContain("ended-without-review");

    await store.updateState((state) => {
      state.roster["ses_dead"] = {
        role: "worker",
        mission: "m-dead",
        status: "active",
        diedAt: "2026-01-01T00:00:00.000Z",
      };
    });
    await service.reconcile();
    const died = await service.reconcile();
    expect(died.ok && died.data?.woke).toBe(true);
    expect(notifications.at(-1)).toContain("died:ses_dead");
  });

  test("reconcile ignores died roster entries whose mission is terminal", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    await mergedBuild(service, store, git);
    const mission = (await store.readMission("m1")) as Mission;
    if (!mission.owner) throw new Error("missing worker");
    await store.updateState((state) => {
      state.roster[mission.owner!] = {
        role: "worker",
        mission: "m1",
        status: "released",
        diedAt: "2026-01-01T00:00:00.000Z",
        deathStatus: "failed",
      };
    });
    sessions.live.set("ses_tower", false);
    notifications.length = 0;

    expect(await service.reconcile()).toMatchObject({
      ok: true,
      data: { gaps: [], woke: false },
    });
    expect(await service.reconcile()).toMatchObject({
      ok: true,
      data: { gaps: [], woke: false },
    });
    expect(notifications).toHaveLength(0);
  });

  test("reconcile wakes a persistent gap after backoffUntil passes", async () => {
    let current = Date.parse("2026-01-01T00:00:00.000Z");
    const { service, store, sessions, notifications } = await harness({ now: () => new Date(current) });
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    const worker = spawned.data.sessionID;
    sessions.live.set("ses_tower", false);
    sessions.live.set(worker, false);
    await store.updateState((state) => {
      state.autoWake = {
        backoffUntil: new Date(current + 60_000).toISOString(),
        backoffKind: "overload",
        backoffFailures: 1,
      };
    });

    await service.reconcile();
    expect(await service.reconcile()).toMatchObject({
      ok: true,
      data: { woke: false, skipped: "backoff" },
    });
    expect(notifications).toHaveLength(0);

    current += 60_000;
    const woke = await service.reconcile();
    expect(woke).toMatchObject({ ok: true, data: { woke: true } });
    expect(notifications).toHaveLength(1);
    const state = await store.readState();
    expect(state?.autoWake?.consecutive).toBe(1);
    expect(state?.autoWake?.backoffUntil).toBeUndefined();
  });

  test("reconcile wakes a persistent gap after the pause cooldown expires", async () => {
    let current = Date.parse("2026-01-01T00:00:00.000Z");
    const { service, store, sessions, notifications } = await harness({ now: () => new Date(current) });
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    const worker = spawned.data.sessionID;
    sessions.live.set("ses_tower", false);
    sessions.live.set(worker, false);
    await store.updateState((state) => {
      state.autoWake = { consecutive: MAX_AUTO_WAKES };
    });

    await service.reconcile();
    expect(await service.reconcile()).toMatchObject({
      ok: true,
      data: { woke: false, skipped: "paused" },
    });
    expect(notifications).toHaveLength(0);
    let state = await store.readState();
    expect(state?.autoWake?.pausedAt).toBe(new Date(current).toISOString());

    current += AUTO_WAKE_COOLDOWN_MS;
    const woke = await service.reconcile();
    expect(woke).toMatchObject({ ok: true, data: { woke: true } });
    expect(notifications).toHaveLength(1);
    state = await store.readState();
    expect(state?.autoWake?.consecutive).toBe(MAX_AUTO_WAKES);
    expect(state?.autoWake?.pausedAt).toBeUndefined();
  });

  test("reconcile treats owner inspect errors or a missing inspect port as running", async () => {
    const { service, sessions, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    sessions.live.set(spawned.data.sessionID, false);
    const originalInspect = sessions.inspect;
    sessions.inspect = async () => {
      throw new Error("inspect boom");
    };

    expect(await service.reconcile()).toMatchObject({
      ok: true,
      data: { gaps: [], woke: false, skipped: "owner-running" },
    });
    (sessions as unknown as { inspect?: SessionPort["inspect"] }).inspect = undefined;
    expect(await service.reconcile()).toMatchObject({
      ok: true,
      data: { gaps: [], woke: false, skipped: "owner-running" },
    });
    expect(notifications).toHaveLength(0);
    sessions.inspect = originalInspect;
  });

  test("reconcile retries a notify failure after two more ticks", async () => {
    const { service, store, sessions, notifications, failNotify } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    sessions.live.set("ses_tower", false);
    sessions.live.set(spawned.data.sessionID, false);
    failNotify("synthetic failed");

    await service.reconcile();
    const failed = await service.reconcile();
    expect(failed).toMatchObject({ ok: false, reason: "notify-failed" });
    expect((await store.readState())?.autoWake?.consecutive).toBeUndefined();

    failNotify(null);
    const pendingAgain = await service.reconcile();
    expect(pendingAgain.ok && pendingAgain.data?.woke).toBe(false);
    const succeeded = await service.reconcile();
    expect(succeeded).toMatchObject({ ok: true, data: { woke: true } });
    expect(notifications).toHaveLength(1);
    expect((await store.readState())?.autoWake?.consecutive).toBe(1);
  });

  test("reconcile evicts the oldest alerted gap at the alert cap", async () => {
    const { service, store, sessions, notifications } = await harness();
    await store.updateState((state) => {
      for (let index = 0; index < RECONCILE_ALERT_CAP + 1; index += 1) {
        state.roster[`ses_dead_${index}`] = {
          role: "worker",
          mission: null,
          status: "active",
          diedAt: "2026-01-01T00:00:00.000Z",
          deathStatus: "failed",
        };
      }
    });
    sessions.live.set("ses_tower", false);

    await service.reconcile();
    const first = await service.reconcile();
    expect(first.ok && first.data?.woke).toBe(true);
    expect(notifications).toHaveLength(1);

    const pendingAgain = await service.reconcile();
    expect(pendingAgain.ok && pendingAgain.data?.woke).toBe(false);
    const second = await service.reconcile();
    expect(second.ok && second.data?.woke).toBe(true);
    if (!second.ok || !second.data) throw new Error("reconcile failed");
    expect(second.data.gaps.map((gap) => gap.key)).toEqual(["died:ses_dead_0"]);
    expect(notifications).toHaveLength(2);
  });

  test("reconcile skips with no-owner when ownerSessionID is empty", async () => {
    const { service, store, sessions, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    await store.updateState((state) => {
      state.ownerSessionID = null;
    });
    sessions.live.set(spawned.data.sessionID, false);

    expect(await service.reconcile()).toMatchObject({
      ok: true,
      data: { gaps: [], woke: false, skipped: "no-owner" },
    });
    expect(notifications).toHaveLength(0);
    expect((await store.readState())?.autoWake).toBeUndefined();
  });

  test("requestReview and retryReview clear autoWake progress counters", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const seedWake = async (consecutive: number) => {
      await store.updateState((state) => {
        state.autoWake = {
          consecutive,
          pausedAt: "2026-01-01T00:00:00.000Z",
          backoffUntil: "2026-01-01T01:00:00.000Z",
          backoffKind: "overload",
          backoffFailures: 2,
        };
      });
    };
    const expectCleared = async () => {
      const wake = (await store.readState())?.autoWake;
      expect(wake?.consecutive).toBeUndefined();
      expect(wake?.pausedAt).toBeUndefined();
      expect(wake?.backoffUntil).toBeUndefined();
      expect(wake?.backoffKind).toBeUndefined();
      expect(wake?.backoffFailures).toBeUndefined();
    };

    await seedWake(8);
    const request = await service.requestReview({ missionID: "t1" });
    expect(request.ok).toBe(true);
    await expectCleared();

    const review = await store.readReview("t1");
    if (!review) throw new Error("missing review");
    await store.transaction(async (tx) => {
      await tx.writeReview({ ...review, requestedAt: "2025-01-01T00:00:00.000Z" });
    });
    await seedWake(3);
    const retried = await service.mission({ missionID: "t1", action: "retry-review" });
    expect(retried.ok).toBe(true);
    await expectCleared();
  });

  test("mission transcript returns worker lines and reports missing, unavailable, and failed reads", async () => {
    const { service, sessions } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const workerID = spawned.data.sessionID;
    sessions.transcriptLines = ["user: hello", "assistant: done"];

    expect(await service.mission({ missionID: "t1", action: "transcript" })).toEqual({
      ok: true,
      message: `Transcript for t1 (${workerID}): 2 line(s).`,
      data: { missionID: "t1", sessionID: workerID, lines: ["user: hello", "assistant: done"] },
    });
    expect(sessions.transcriptCalls).toEqual([workerID]);

    expect(await service.mission({ action: "transcript" })).toMatchObject({ ok: false, reason: "missing-mission" });
    expect(await service.mission({ missionID: "nope", action: "transcript" })).toMatchObject({ ok: false, reason: "not-found" });
    expect(await service.mission({ missionID: "t1", action: "transcript", text: "nope" })).toMatchObject({
      ok: false,
      reason: "invalid-input",
    });

    await service.plan({ missions: [{ id: "unspawned", title: "unspawned", scope: ["src/unspawned.ts"] }] });
    expect(await service.mission({ missionID: "unspawned", action: "transcript" })).toMatchObject({
      ok: false,
      reason: "no-worker",
    });

    sessions.transcriptError = "session gone";
    expect(await service.mission({ missionID: "t1", action: "transcript" })).toMatchObject({
      ok: false,
      reason: "transcript-failed",
    });
    sessions.transcriptError = null;

    (sessions as unknown as { transcript?: SessionPort["transcript"] }).transcript = undefined;
    expect(await service.mission({ missionID: "t1", action: "transcript" })).toMatchObject({
      ok: false,
      reason: "transcript-unavailable",
    });
  });

  test("lifecycle failure surfaces through status warnings, command output, and reconcile died gaps", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    const workerID = spawned.data.sessionID;
    await service.lifecycle({ sessionID: workerID, state: "failed", detail: "boom" });
    sessions.live.set("ses_tower", false);
    const mode = createTowerMode({
      store,
      git,
      isSessionActive: async () => false,
    });

    const status = await mode.status();
    expect(status.deathWarnings?.some((line) => line.includes(workerID) && line.includes("boom"))).toBe(true);
    const commandText = await runTowerCommand(mode, "ses_tower", "status");
    expect(commandText).toContain("death warning:");
    expect(commandText).toContain(workerID);

    await service.reconcile();
    const confirmed = await service.reconcile();
    expect(confirmed.ok && confirmed.data?.woke).toBe(true);
    if (!confirmed.ok || !confirmed.data) throw new Error("reconcile failed");
    expect(confirmed.data.gaps.map((gap) => gap.key)).toContain(`died:${workerID}`);
  });

  test("lifecycle records death diagnostics for a blocked mission worker", async () => {
    const { service, store, git, sessions } = await harness({ now: () => new Date(FIXED_NOW) });
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    const workerID = spawned.data.sessionID;
    await store.transaction(async (tx) => {
      const mission = (await tx.readMission("t1")) as Mission;
      await tx.writeMission({ ...mission, status: "blocked" });
    });

    expect(await service.lifecycle({ sessionID: workerID, state: "failed", detail: "blocked boom" })).toMatchObject({
      ok: true,
    });
    const entry = (await store.readState())?.roster[workerID];
    expect(entry).toMatchObject({ deathStatus: "failed", deathReason: "blocked boom", diedAt: FIXED_ISO });

    sessions.live.set("ses_tower", false);
    const mode = createTowerMode({ store, git, isSessionActive: async () => false });
    const status = await mode.status();
    expect(status.deathWarnings?.some((line) => line.includes(workerID))).toBe(true);

    await service.reconcile();
    const confirmed = await service.reconcile();
    if (!confirmed.ok || !confirmed.data) throw new Error("reconcile failed");
    expect(confirmed.data.gaps.map((gap) => gap.key)).toEqual([`died:${workerID}`]);
    expect(confirmed.data.woke).toBe(true);
  });

  test("mission rejects invalid actions, status text, and incomplete steer inputs", async () => {
    const { service } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok) throw new Error(`${spawned.reason}: ${spawned.message}`);

    expect(await service.mission({ missionID: "t1", action: "unknown" as never })).toMatchObject({
      ok: false,
      reason: "invalid-action",
    });
    expect(await service.mission({ missionID: "t1", action: "status", text: "nope" })).toMatchObject({
      ok: false,
      reason: "invalid-input",
    });
    expect(await service.mission({ missionID: "t1", text: "nope" })).toMatchObject({
      ok: false,
      reason: "invalid-input",
    });
    expect(await service.mission({ missionID: "t1", action: "review", text: "nope" })).toMatchObject({
      ok: false,
      reason: "invalid-input",
    });
    expect(await service.mission({ missionID: "t1", action: "steer" })).toMatchObject({
      ok: false,
      reason: "missing-text",
    });
    expect(await service.mission({ missionID: "t1", action: "steer", text: "   " })).toMatchObject({
      ok: false,
      reason: "missing-text",
    });
    expect(await service.mission({ action: "steer", text: "nudge" })).toMatchObject({
      ok: false,
      reason: "missing-mission",
    });
    for (const action of ["review", "resume", "pause", "abandon", "retry-review"] as const) {
      expect(await service.mission({ action })).toMatchObject({
        ok: false,
        reason: "missing-mission",
      });
    }
  });

  test("mission steer refuses missions that are not active or blocked", async () => {
    const { service, store } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok) throw new Error(`${spawned.reason}: ${spawned.message}`);

    for (const status of ["completed", "merged", "abandoned", "paused", "planned"] as const) {
      await store.transaction(async (tx) => {
        const mission = (await tx.readMission("t1")) as Mission;
        await tx.writeMission({ ...mission, status });
      });
      expect(await service.mission({ missionID: "t1", action: "steer", text: "nudge" })).toMatchObject({
        ok: false,
        reason: "not-steerable",
      });
    }
  });

  test("mission steer preserves roster and lifecycle when prompting fails", async () => {
    const { service, store, sessions } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok) throw new Error(`${spawned.reason}: ${spawned.message}`);
    const workerID = spawned.data!.sessionID;
    await store.updateState((state) => {
      state.roster[workerID] = {
        role: "worker",
        mission: "t1",
        status: "released",
        lifecycle: "idle-without-complete",
        lifecycleAt: "2026-01-01T00:00:00.000Z",
      };
    });
    const before = (await store.readState())?.roster[workerID];
    sessions.promptError = "worker session is dead";

    const result = await service.mission({ missionID: "t1", action: "steer", text: "nudge" });

    expect(result).toMatchObject({ ok: false, reason: "worker-prompt-failed" });
    expect((await store.readState())?.roster[workerID]).toEqual(before);
  });

  test("mission steer succeeds for a blocked mission and clears lifecycle", async () => {
    const { service, store, sessions } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok) throw new Error(`${spawned.reason}: ${spawned.message}`);
    const workerID = spawned.data!.sessionID;
    await store.transaction(async (tx) => {
      const mission = (await tx.readMission("t1")) as Mission;
      await tx.writeMission({ ...mission, status: "blocked" });
    });
    await store.updateState((state) => {
      state.roster[workerID] = {
        ...state.roster[workerID]!,
        status: "released",
        lifecycle: "idle-without-complete",
      };
    });

    const result = await service.mission({ missionID: "t1", action: "steer", text: "unblock" });

    expect(result.ok).toBe(true);
    expect(sessions.prompts.at(-1)).toMatchObject({ sessionID: workerID, text: "unblock" });
    expect((await store.readState())?.roster[workerID]).toMatchObject({ status: "active" });
    expect((await store.readState())?.roster[workerID]?.lifecycle).toBeUndefined();
  });

  test("review rejects an invalid verdict and a non-completed mission", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);

    expect(
      await service.review({
        sessionID: request.data.sessionID,
        missionID: "t1",
        status: "bogus" as never,
      }),
    ).toMatchObject({ ok: false, reason: "invalid-verdict" });

    const mission = (await store.readMission("t1")) as Mission;
    await store.transaction(async (tx) => {
      await tx.writeMission({ ...mission, status: "active" });
    });
    expect(
      await service.review({
        sessionID: request.data.sessionID,
        missionID: "t1",
        status: "clean",
      }),
    ).toMatchObject({ ok: false, reason: "not-completed" });
    expect(await store.readReview("t1")).toMatchObject({ status: "pending" });
  });

  test("review still steers the worker when notifyTower fails", async () => {
    const { service, store, git, sessions, failNotify } = await harness();
    await plan(service);
    const { spawned } = await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    failNotify("tower notification offline");

    const result = await service.review({
      sessionID: request.data.sessionID,
      missionID: "t1",
      status: "hold",
      findings: ["missing test"],
    });

    expect(result.ok).toBe(true);
    expect(sessions.prompts.at(-1)).toMatchObject({ sessionID: spawned.sessionID });
    expect(sessions.prompts.at(-1)?.text).toContain("missing test");
  });

  test("review reports worker-prompt-failed when notifyTower and the worker prompt both fail", async () => {
    const { service, store, git, sessions, failNotify } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    failNotify("tower notification offline");
    sessions.promptError = "worker session is dead";

    const result = await service.review({
      sessionID: request.data.sessionID,
      missionID: "t1",
      status: "hold",
      findings: ["missing test"],
    });

    expect(result).toMatchObject({ ok: false, reason: "worker-prompt-failed" });
    expect(await store.readReview("t1")).toMatchObject({ status: "hold", merge: "hold" });
    expect((await store.readMission("t1"))?.status).toBe("active");
  });

  test("review returns worker-prompt-failed but keeps the committed verdict", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    sessions.promptError = "worker session is dead";

    const result = await service.review({
      sessionID: request.data.sessionID,
      missionID: "t1",
      status: "hold",
      findings: ["missing test"],
    });

    expect(result).toMatchObject({ ok: false, reason: "worker-prompt-failed" });
    expect(await store.readReview("t1")).toMatchObject({ status: "hold", merge: "hold" });
    expect((await store.readMission("t1"))?.status).toBe("active");
    expect((await store.readState())?.roster[request.data.sessionID]).toMatchObject({ status: "released" });
  });

  test("mission resume interrupts and prompts a stopped worker", async () => {
    const { service, sessions } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok) throw new Error(`${spawned.reason}: ${spawned.message}`);
    sessions.live.set(spawned.data!.sessionID, false);

    const result = await service.mission({ missionID: "t1", action: "resume" });

    expect(result.ok).toBe(true);
    expect(sessions.interrupted).toContain(spawned.data!.sessionID);
    expect(sessions.prompts.at(-1)).toMatchObject({ sessionID: spawned.data!.sessionID });
    expect(sessions.prompts.at(-1)?.text).toContain("Resume mission t1");
  });

  test("mission resume refuses a running worker", async () => {
    const { service, sessions } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok) throw new Error(`${spawned.reason}: ${spawned.message}`);

    expect(await service.mission({ missionID: "t1", action: "resume" })).toMatchObject({
      ok: false,
      reason: "worker-running",
    });
    expect(sessions.interrupted).not.toContain(spawned.data!.sessionID);
  });

  test("mission resume refuses a completed mission", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");

    expect(await service.mission({ missionID: "t1", action: "resume" })).toMatchObject({
      ok: false,
      reason: "not-resumable",
    });
  });

  test("merge refuses no review, hold, and fix-then-merge", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "no-review" });

    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok) throw new Error(request.message);
    const review = (await store.readReview("t1"))!;
    await store.transaction(async (tx) => {
      await tx.writeReview({ ...review, status: "hold", merge: "hold" });
    });
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "review-hold" });

    await store.transaction(async (tx) => {
      await tx.writeReview({ ...review, status: "fix-then-merge", merge: "fix-then-merge" });
    });
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "review-hold" });
  });

  test("merge checks stale base before asking for a review", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    git.ancestor = false;

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "stale-base" });
  });

  test("merge refuses a mission planned on another base", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    await store.transaction(async (tx) => {
      const mission = (await tx.readMission("t1")) as Mission;
      await tx.writeMission({ ...mission, base: "old-base" });
    });

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "base-mismatch" });
  });

  test("merge passes a clean review and records the --no-ff merge", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.changed = ["src/alpha.ts", "src/registry.ts"];

    const result = await service.merge({ missionID: "t1" });
    expect(result.ok).toBe(true);
    expect(git.merged).toBe(true);
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("merged");
    expect(mission.mergedTip).toBe("merge-tip");
  });

  test("merge invokes mergeNoFf with the evaluated completion tip", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    const mission = (await store.readMission("t1")) as Mission;

    const result = await service.merge({ missionID: "t1" });
    expect(result.ok).toBe(true);
    expect(git.mergeCalls).toHaveLength(1);
    expect(git.mergeCalls[0]?.ref).toBe(mission.completionTip!);
    expect(git.mergeCalls[0]?.ref).not.toBe(mission.branch);
  });

  test("merge refuses when the main checkout already has a merge in progress", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.changed = ["src/alpha.ts"];
    git.dirty = ["src/alpha.ts"];
    git.mergeInProgress = async () => true;
    const promptsBefore = sessions.prompts.length;

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "repo-busy" });
    expect(git.merged).toBe(false);
    expect(git.mergeCalls).toHaveLength(0);
    expect(git.abortedMerges).toBe(0);
    expect(sessions.prompts.length).toBe(promptsBefore);
    expect(await store.readMission("t1")).toMatchObject({ status: "completed" });
  });

  test("merge reports non-conflict failures without blocking or handing off", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    git.mergeConflict = true;
    git.mergeInProgress = async () => false;
    const promptsBefore = sessions.prompts.length;

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "merge-failed" });
    expect(git.abortedMerges).toBe(0);
    expect(sessions.prompts.length).toBe(promptsBefore);
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("completed");
    expect(mission.blockers).toEqual([]);
    expect((await store.readState())?.roster[spawned.sessionID]).toMatchObject({ status: "released" });
  });

  test("merge reports recovery-required when abort changes the base checkout", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.mergeConflict = true;
    let calls = 0;
    git.mergeInProgress = async () => {
      calls += 1;
      return calls === 2;
    };
    git.headAfterAbort = "unexpected-head";
    const promptsBefore = sessions.prompts.length;

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "recovery-required" });
    expect(git.abortedMerges).toBe(1);
    expect(sessions.prompts.length).toBe(promptsBefore);
    expect(await store.readMission("t1")).toMatchObject({ status: "completed", blockers: [] });
    expect(await readFile(store.paths.log, "utf8")).toContain("merge-recovery-required");
  });

  test("merge reports recovery-required when the merge state remains after abort", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.mergeConflict = true;
    let calls = 0;
    git.mergeInProgress = async () => {
      calls += 1;
      return calls >= 2;
    };
    const promptsBefore = sessions.prompts.length;

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "recovery-required" });
    expect(git.abortedMerges).toBe(1);
    expect(sessions.prompts.length).toBe(promptsBefore);
    expect(await store.readMission("t1")).toMatchObject({ status: "completed", blockers: [] });
  });

  test("merge reports recovery-required when abort leaves different dirty files", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.mergeConflict = true;
    git.dirtyAfterAbort = ["unexpected-dirt.txt"];
    const promptsBefore = sessions.prompts.length;

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "recovery-required" });
    expect(git.abortedMerges).toBe(1);
    expect(sessions.prompts.length).toBe(promptsBefore);
    expect(await store.readMission("t1")).toMatchObject({ status: "completed", blockers: [] });
    expect(await readFile(store.paths.log, "utf8")).toContain("merge-recovery-required");
  });

  test("merge continues conflict handoff when abort throws but the checkout recovered", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    git.mergeConflict = true;
    git.abortMergeError = new Error("abort reported a transient error");
    const promptsBefore = sessions.prompts.length;

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "merge-conflict" });
    expect(git.abortedMerges).toBe(1);
    expect(sessions.prompts.length).toBe(promptsBefore + 1);
    expect(sessions.prompts.at(-1)).toMatchObject({ sessionID: spawned.sessionID });
    expect(sessions.prompts.at(-1)?.text).toContain("Merge conflict");
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("blocked");
    expect(mission.blockers.join(" ")).toContain("merge-conflict");
    expect((await store.readState())?.roster[spawned.sessionID]).toMatchObject({ status: "active" });
  });

  test("merge reports recovery-required when the postcondition check fails", async () => {
    const { service, store, git, notifications } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.ancestorAfterMerge = false;

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "recovery-required" });
    expect(git.merged).toBe(true);
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("completed");
    expect(mission.mergedAt).toBeUndefined();
    expect(notifications.some((text) => text.includes("not in"))).toBe(true);
    expect(await readFile(store.paths.log, "utf8")).toContain("merge-postcondition");
  });

  test("merge reports tip-moved when the branch advances after the merged tip", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    const originalMerge = git.mergeNoFf.bind(git);
    git.mergeNoFf = async (cwd, ref, message) => {
      await originalMerge(cwd, ref, message);
      git.branchTips.set("feat/alpha-feature", "advanced-tip");
    };

    const result = await service.merge({ missionID: "t1" });
    expect(result).toMatchObject({ ok: false, reason: "tip-moved" });
    if (!result.ok) {
      expect(result.message).toContain("TowerRebase");
      expect(result.message).toContain("run TowerRebase, then review again before merging");
      expect(result.message).not.toContain("complete");
    }
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("completed");
    expect(mission.mergedAt).toBeUndefined();
    expect(await readFile(store.paths.log, "utf8")).toContain("merge-advanced");
  });

  test("artifact merge reports tip-moved with an accept hint when the branch advances during merge", async () => {
    const { service, store, git } = await harness();
    await service.plan({ missions: [ARTIFACT_MISSION] });
    await acceptedArtifact(service, store, git);
    const originalMerge = git.mergeNoFf.bind(git);
    git.mergeNoFf = async (cwd, ref, message) => {
      await originalMerge(cwd, ref, message);
      git.branchTips.set("feat/release-bundle", "advanced-tip");
    };

    const result = await service.merge({ missionID: "a1" });
    expect(result).toMatchObject({ ok: false, reason: "tip-moved" });
    if (!result.ok) {
      expect(result.message).toContain("run TowerRebase, then accept the new tip before merging");
      expect(result.message).not.toContain("complete");
    }
    const mission = (await store.readMission("a1")) as Mission;
    expect(mission.status).toBe("completed");
    expect(mission.mergedAt).toBeUndefined();
    expect(await readFile(store.paths.log, "utf8")).toContain("merge-advanced");
  });

  test("merge refuses a tip moved after review", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.branchTips.set("feat/alpha-feature", "moved");

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "tip-moved" });
    expect(git.merged).toBe(false);
  });

  test("merge refuses out-of-scope files without mutating the mission", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    const before = (await store.readMission("t1")) as Mission;
    const promptsBefore = sessions.prompts.length;
    git.changed = ["src/alpha.ts", "src/scratch.ts"];

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "out-of-scope" });
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("completed");
    expect(mission.notes).toEqual(before.notes);
    expect((await store.readState())?.roster[spawned.sessionID]).toMatchObject({ status: "released" });
    expect(sessions.prompts.length).toBe(promptsBefore);
  });

  test("merge accepts directory and glob scopes", async () => {
    const { service, store, git } = await harness();
    const planned = await service.plan({
      missions: [{ id: "g1", title: "glob scope", scope: ["src/"], tasks: ["touch alpha"] }],
    });
    if (!planned.ok) throw new Error(planned.message);
    await reviewedMission(service, store, git, "g1");
    git.changed = ["src/alpha.ts"];

    expect((await service.merge({ missionID: "g1" })).ok).toBe(true);
  });

  test("merge refuses dirty base files it would overwrite, but allows unrelated dirt", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.changed = ["src/alpha.ts", "src/registry.ts"];
    git.dirty = ["src/registry.ts"];
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "base-dirty" });

    git.dirty = ["README.md"];
    expect((await service.merge({ missionID: "t1" })).ok).toBe(true);
  });

  test("merge refuses unmerged deps", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git, "t1");
    await reviewedMission(service, store, git, "t3");

    const result = await service.merge({ missionID: "t3" });
    expect(result).toMatchObject({ ok: false, reason: "deps-unmerged" });
  });

  test("merge dryRun reports the first blocking gate reason without merging or mutating state", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t3");

    const deps = await service.merge({ missionID: "t3", dryRun: true });
    expect(deps).toMatchObject({
      ok: true,
      data: { ready: false, blocks: [{ reason: "deps-unmerged" }] },
    });

    await service.plan({ missions: [{ id: "solo", title: "solo feature", scope: ["src/solo.ts"] }] });
    await completeMission(service, store, git, "solo");
    const noReview = await service.merge({ missionID: "solo", dryRun: true });
    expect(noReview).toMatchObject({
      ok: true,
      data: { ready: false, blocks: [{ reason: "no-review" }] },
    });

    const request = await service.requestReview({ missionID: "solo" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const verdict = await service.review({
      sessionID: request.data.sessionID,
      missionID: "solo",
      status: "clean",
      summary: "clean",
    });
    if (!verdict.ok) throw new Error(verdict.message);

    git.ancestor = false;
    const stale = await service.merge({ missionID: "solo", dryRun: true });
    expect(stale).toMatchObject({
      ok: true,
      data: { ready: false, blocks: [{ reason: "stale-base" }] },
    });
    expect(await service.merge({ missionID: "solo" })).toMatchObject({ ok: false, reason: "stale-base" });

    expect(git.mergeCalls).toHaveLength(0);
    expect(git.merged).toBe(false);
    expect(await store.readMission("solo")).toMatchObject({ status: "completed" });
    expect(await store.readMission("t3")).toMatchObject({ status: "completed" });
  });

  test("merge dryRun reports ready without merging and without touching review or lease side effects", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.changed = ["src/alpha.ts"];

    const logBefore = await readFile(store.paths.log, "utf8");
    const promptsBefore = sessions.prompts.length;
    const dry = await service.merge({ missionID: "t1", dryRun: true });
    expect(dry).toMatchObject({ ok: true, data: { ready: true, blocks: [] } });
    expect(git.mergeCalls).toHaveLength(0);
    expect(git.merged).toBe(false);
    expect(sessions.prompts.length).toBe(promptsBefore);
    expect((await store.readMission("t1"))?.status).toBe("completed");
    expect(await readFile(store.paths.log, "utf8")).toBe(logBefore);

    const real = await service.merge({ missionID: "t1" });
    expect(real).toMatchObject({ ok: true });
    expect(git.merged).toBe(true);
  });

  test("merge dryRun checks survey preconditions without marking it merged", async () => {
    const { service, store, git } = await harness();
    await service.plan({ missions: [{ id: "s1", title: "survey repo", kind: "survey", scope: ["src/alpha.ts"] }] });
    await completeMission(service, store, git, "s1");

    expect(await service.merge({ missionID: "s1", dryRun: true })).toMatchObject({
      ok: true,
      data: { ready: true, blocks: [] },
    });
    expect((await store.readMission("s1"))?.status).toBe("completed");

    git.changed = ["src/alpha.ts"];
    expect(await service.merge({ missionID: "s1", dryRun: true })).toMatchObject({
      ok: true,
      data: { ready: false, blocks: [{ reason: "read-only-survey" }] },
    });
    expect((await store.readMission("s1"))?.status).toBe("completed");
  });

  test("merge refuses a busy worker and an unknown worker", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    const workerID = spawned.sessionID;

    await store.updateState((state) => {
      state.roster[workerID] = { ...state.roster[workerID]!, status: "active" };
    });
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "worker-busy" });

    await store.updateState((state) => {
      delete state.roster[workerID];
    });
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "worker-unknown" });
  });

  test("merge refuses a missing branch, base mismatch, and stale base", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);

    git.branches.delete("feat/alpha-feature");
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "branch-missing" });
    git.branches.add("feat/alpha-feature");

    git.current.set("canonical", "other");
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "base-mismatch" });
    git.current.set("canonical", "main");

    git.ancestor = false;
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "stale-base" });
  });

  test("merge refuses a branch owned by another mission record", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    const mission = (await store.readMission("t1")) as Mission;
    await store.transaction(async (tx) => {
      await tx.writeMission({ ...mission, id: "other", status: "abandoned" });
    });

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "branch-owned" });
  });

  test("merge conflict aborts, hands off to the worker, and can be completed again", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    git.changed = ["src/alpha.ts", "src/registry.ts"];
    git.mergeConflict = true;

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "merge-conflict" });
    expect(git.abortedMerges).toBe(1);
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("blocked");
    expect(mission.blockers.join(" ")).toContain("merge-conflict");
    expect((await store.readState())?.roster[spawned.sessionID]).toMatchObject({ status: "active" });
    expect(sessions.prompts.at(-1)?.text).toContain("Merge conflict");

    git.commits.add(spawned.worktree);
    git.heads.set(spawned.worktree, "tip:t1-resolved");
    const resolved = await service.complete({
      sessionID: spawned.sessionID,
      missionID: "t1",
      summary: "resolved conflict",
      tasksDone: mission.tasks.map((task) => task.id),
    });
    expect(resolved.ok).toBe(true);
    const updated = (await store.readMission("t1")) as Mission;
    expect(updated.status).toBe("completed");
    expect(updated.blockers.join(" ")).not.toContain("merge-conflict");
  });

  test("rebase records a waiver and keeps the old clean review valid for merge", async () => {
    const { service, store, git } = await harness({ now: () => new Date(FIXED_NOW) });
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    git.ancestor = false;

    const result = await service.rebase({ missionID: "t1" });
    expect(result.ok).toBe(true);
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.completionTip).toBe("rebase-tip");
    expect(mission.lastRebaseAt).toBe(FIXED_ISO);
    expect(mission.rebaseWaivers).toEqual([{ fromCommit: "tip:t1", toCommit: "rebase-tip" }]);
    expect(await store.readReview("t1")).toMatchObject({ status: "clean", merge: "merge", tip: "tip:t1" });
    expect(spawned.worktree === mission.worktree).toBe(true);
    expect(mission.worktree).toBe(join(store.canonical, ".worktrees", "alpha-feature"));

    git.ancestor = true;
    const merged = await service.merge({ missionID: "t1" });
    expect(merged.ok).toBe(true);
    expect(git.merged).toBe(true);
    expect(git.mergeCalls).toHaveLength(1);
    expect((await store.readMission("t1"))?.status).toBe("merged");
    expect(await readFile(store.paths.log, "utf8")).toContain('"review_waived":"yes"');
  });

  test("chained clean rebases waive the review across A to B to C", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);

    git.ancestor = false;
    expect((await service.rebase({ missionID: "t1" })).ok).toBe(true);
    git.ancestor = false;
    expect((await service.rebase({ missionID: "t1" })).ok).toBe(true);

    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.completionTip).toBe("rebase-tip-2");
    expect(mission.rebaseWaivers).toEqual([
      { fromCommit: "tip:t1", toCommit: "rebase-tip" },
      { fromCommit: "rebase-tip", toCommit: "rebase-tip-2" },
    ]);
    expect(await store.readReview("t1")).toMatchObject({ status: "clean", merge: "merge", tip: "tip:t1" });

    git.ancestor = true;
    const merged = await service.merge({ missionID: "t1" });
    expect(merged.ok).toBe(true);
    expect(git.merged).toBe(true);
  });

  test("a new worker commit after rebase still requires a fresh review", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    git.ancestor = false;
    const rebased = await service.rebase({ missionID: "t1" });
    if (!rebased.ok) throw new Error(rebased.message);

    const mission = (await store.readMission("t1")) as Mission;
    await store.transaction(async (tx) => {
      await tx.writeMission({ ...mission, status: "active" });
    });
    git.commits.add(spawned.worktree);
    git.heads.set(spawned.worktree, "new-tip");
    git.branchTips.set("feat/alpha-feature", "new-tip");
    const completed = await service.complete({
      sessionID: spawned.sessionID,
      missionID: "t1",
      summary: "follow-up commit",
      tasksDone: mission.tasks.map((task) => task.id),
    });
    expect(completed.ok).toBe(true);

    git.ancestor = true;
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "tip-moved" });
    expect(git.merged).toBe(false);
  });

  test("a conflicting rebase records no waiver and the old clean review is not reused", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    git.ancestor = false;
    git.rebaseConflict = true;

    expect(await service.rebase({ missionID: "t1" })).toMatchObject({ ok: false, reason: "rebase-conflict" });
    expect(git.abortedRebases).toBe(1);
    let mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("blocked");
    expect(mission.rebaseWaivers ?? []).toEqual([]);
    expect(mission.completionTip).toBe("tip:t1");
    expect(await store.readReview("t1")).toMatchObject({ status: "clean", merge: "merge", tip: "tip:t1" });

    // The worker resolves the conflict with a manual rebase and commits a new tip.
    git.rebaseConflict = false;
    git.commits.add(spawned.worktree);
    git.heads.set(spawned.worktree, "resolved-tip");
    git.branchTips.set("feat/alpha-feature", "resolved-tip");
    const completed = await service.complete({
      sessionID: spawned.sessionID,
      missionID: "t1",
      summary: "resolved conflict",
      tasksDone: mission.tasks.map((task) => task.id),
    });
    expect(completed.ok).toBe(true);
    mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("completed");
    expect(mission.rebaseWaivers ?? []).toEqual([]);
    expect(mission.completionTip).toBe("resolved-tip");

    git.ancestor = true;
    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "tip-moved" });
    expect(git.merged).toBe(false);
  });

  test("a manual branch tip change without a waiver is still tip-moved", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.branchTips.set("feat/alpha-feature", "manual-tip");
    const mission = (await store.readMission("t1")) as Mission;
    await store.transaction(async (tx) => {
      await tx.writeMission({ ...mission, completionTip: "manual-tip" });
    });

    expect(await service.merge({ missionID: "t1" })).toMatchObject({ ok: false, reason: "tip-moved" });
    expect(git.merged).toBe(false);
  });

  test("rebase refuses dirty worktrees and blocks on conflict", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);

    git.clean.set(spawned.worktree, false);
    expect(await service.rebase({ missionID: "t1" })).toMatchObject({ ok: false, reason: "worktree-dirty" });
    git.clean.set(spawned.worktree, true);

    git.ancestor = false;
    git.rebaseConflict = true;
    expect(await service.rebase({ missionID: "t1" })).toMatchObject({ ok: false, reason: "rebase-conflict" });
    expect(git.abortedRebases).toBe(1);
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("blocked");
  });

  test("rebase reports recovery-required when abort leaves the worktree dirty", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.ancestor = false;
    git.rebaseConflict = true;
    git.dirtyAfterAbort = ["conflict.txt"];
    const promptsBefore = sessions.prompts.length;
    const notificationsBefore = notifications.length;

    expect(await service.rebase({ missionID: "t1" })).toMatchObject({ ok: false, reason: "recovery-required" });
    expect(git.abortedRebases).toBe(1);
    expect(sessions.prompts.length).toBe(promptsBefore);
    expect(notifications.length).toBe(notificationsBefore);
    expect(await store.readMission("t1")).toMatchObject({ status: "completed", blockers: [] });
    const log = await readFile(store.paths.log, "utf8");
    expect(log).toContain("rebase-recovery-required");
    expect(log).toContain("conflict.txt");
  });

  test("rebase reports recovery-required when abort changes the worktree head", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.ancestor = false;
    git.rebaseConflict = true;
    git.headAfterAbort = "unexpected-head";
    const promptsBefore = sessions.prompts.length;
    const notificationsBefore = notifications.length;

    expect(await service.rebase({ missionID: "t1" })).toMatchObject({ ok: false, reason: "recovery-required" });
    expect(git.abortedRebases).toBe(1);
    expect(sessions.prompts.length).toBe(promptsBefore);
    expect(notifications.length).toBe(notificationsBefore);
    expect(await store.readMission("t1")).toMatchObject({ status: "completed", blockers: [] });
    const log = await readFile(store.paths.log, "utf8");
    expect(log).toContain("rebase-recovery-required");
    expect(log).toContain("unexpected-head");
  });

  test("rebase reports recovery-required when the rebase state remains after abort", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    git.ancestor = false;
    git.rebaseConflict = true;
    git.rebaseInProgress = async () => true;
    const promptsBefore = sessions.prompts.length;
    const notificationsBefore = notifications.length;

    expect(await service.rebase({ missionID: "t1" })).toMatchObject({ ok: false, reason: "recovery-required" });
    expect(git.abortedRebases).toBe(1);
    expect(sessions.prompts.length).toBe(promptsBefore);
    expect(notifications.length).toBe(notificationsBefore);
    expect(await store.readMission("t1")).toMatchObject({ status: "completed", blockers: [] });
    const log = await readFile(store.paths.log, "utf8");
    expect(log).toContain("rebase-recovery-required");
    expect(log).toContain('"rebaseInProgress":true');
  });

  test("rebase continues conflict handoff when abort throws but the worktree recovered", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    git.ancestor = false;
    git.rebaseConflict = true;
    git.abortRebaseError = new Error("abort reported a transient error");
    const promptsBefore = sessions.prompts.length;

    expect(await service.rebase({ missionID: "t1" })).toMatchObject({ ok: false, reason: "rebase-conflict" });
    expect(git.abortedRebases).toBe(1);
    expect(sessions.prompts.length).toBe(promptsBefore + 1);
    expect(sessions.prompts.at(-1)).toMatchObject({ sessionID: spawned.sessionID });
    expect(sessions.prompts.at(-1)?.text).toContain("Rebase conflict");
    const mission = (await store.readMission("t1")) as Mission;
    expect(mission.status).toBe("blocked");
    expect(mission.blockers.join(" ")).toContain("rebase-conflict");
    expect((await store.readState())?.roster[spawned.sessionID]).toMatchObject({ status: "active" });
  });

  test("teardown keeps dirty worktrees unless force and never removes a live agent", async () => {
    const { service, store, git, worktree } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    const worktreePath = spawned.worktree;

    git.clean.set(worktreePath, false);
    expect(await service.teardown({ missionID: "t1" })).toMatchObject({ ok: false, reason: "worktree-dirty" });
    expect(worktree.removed).toEqual([]);

    await store.updateState((state) => {
      state.roster[spawned.sessionID] = { ...state.roster[spawned.sessionID]!, status: "active" };
    });
    expect(await service.teardown({ missionID: "t1", force: true })).toMatchObject({ ok: false, reason: "live-agent" });

    await store.updateState((state) => {
      state.roster[spawned.sessionID] = { ...state.roster[spawned.sessionID]!, status: "released" };
    });
    const result = await service.teardown({ missionID: "t1", force: true });
    expect(result.ok).toBe(true);
    expect(worktree.removed).toContain(worktreePath);
    expect((await store.readMission("t1"))?.worktree).toBeNull();
    expect((await store.readReview("t1"))?.worktree).toBeNull();
    expect(git.branches.has("feat/alpha-feature")).toBe(true);
  });

  test("teardown allows removal when the worker session is dead", async () => {
    const { service, store, git, worktree, sessions } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);

    await store.updateState((state) => {
      state.roster[spawned.sessionID] = { ...state.roster[spawned.sessionID]!, status: "active" };
    });
    sessions.live.set(spawned.sessionID, false);

    const result = await service.teardown({ missionID: "t1", force: true });
    expect(result.ok).toBe(true);
    expect(worktree.removed).toContain(spawned.worktree);
  });

  test("teardown dry-run reports without removing", async () => {
    const { service, store, git, worktree } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);

    const result = await service.teardown({ missionID: "t1", dryRun: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data?.removed).toEqual([]);
    expect(result.data?.skipped).toContain(spawned.worktree);
    expect(worktree.removed).toEqual([]);
  });

  test("teardown dry-run does not promise to remove dirty orphan worktrees", async () => {
    const { dir, service, store, git, worktree } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    const orphan = join(dir, ".worktrees", "review-alpha-feature-r0");
    worktree.created.push({ name: "review-alpha-feature-r0", ref: "tip:t1", directory: orphan });
    git.clean.set(orphan, false);

    const dry = await service.teardown({ missionID: "t1", dryRun: true });
    expect(dry.ok).toBe(true);
    if (!dry.ok || !dry.data) return;
    expect(dry.data.skipped).toContain(orphan);
    expect(dry.message).toContain("require force");

    const real = await service.teardown({ missionID: "t1" });
    expect(real).toMatchObject({ ok: false, reason: "worktree-dirty" });
    expect(worktree.removed).toEqual([]);
  });

  test("teardown treats an already-missing worktree as removed", async () => {
    const { service, store, git, worktree } = await harness();
    await plan(service);
    const { spawned } = await reviewedMission(service, store, git);
    git.missing.add(spawned.worktree);

    const result = await service.teardown({ missionID: "t1" });
    expect(result.ok).toBe(true);
    expect(worktree.removed).not.toContain(spawned.worktree);
    expect((await store.readMission("t1"))?.worktree).toBeNull();
  });

  test("teardown removes orphan review worktrees from older rounds", async () => {
    const { dir, service, store, git, worktree } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    const orphan = join(dir, ".worktrees", "review-alpha-feature-r0");
    worktree.created.push({ name: "review-alpha-feature-r0", ref: "tip:t1", directory: orphan });

    const result = await service.teardown({ missionID: "t1" });
    expect(result.ok).toBe(true);
    expect(worktree.removed).toContain(orphan);
  });

  test("status returns missions, roster, and gate data", async () => {
    const { service, store, git } = await harness();
    await plan(service);
    await reviewedMission(service, store, git);
    const status = await service.status();
    expect(status.ok).toBe(true);
    expect(status.message.split("\n")[0]).toBe("Tower: on | base: main | owner: ses_tower");
    if (!status.ok) return;
    const data = status.data as { gates: Array<{ missionID: string; review: string; merge: string }> };
    const gate = data.gates.find((entry) => entry.missionID === "t1");
    expect(gate).toMatchObject({ review: "clean", merge: "merge" });
  });

  test("default build mode finalizes terminal missions and reports merged, abandoned, findings, and retained tickets", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    const planned = await service.plan({
      missions: [
        { id: "m1", title: "mission one", scope: ["src/one.ts"], tasks: ["implement one"] },
        { id: "m2", title: "mission two", scope: ["src/two.ts"], tasks: ["implement two"] },
      ],
    });
    expect(planned.ok).toBe(true);
    await reviewedMission(service, store, git, "m1");
    const merged = await service.merge({ missionID: "m1" });
    expect(merged.ok).toBe(true);
    const abandoned = await service.abandon({ missionID: "m2" });
    expect(abandoned.ok).toBe(true);

    git.branchTips.set("main", "merge-tip");
    git.branches.add("target");
    git.branchTips.set("target", "target-tip");

    const started = await service.finalize({ target: "target" });
    expect(started.ok).toBe(true);
    if (!started.ok || !started.data) return;
    expect(started.data.finalReview).toMatchObject({ status: "pending", target: "target", targetTip: "target-tip", integrationTip: "merge-tip" });
    expect(started.data.report).toMatchObject({ merged: ["m1"], abandoned: ["m2"] });
    const finalReviewer = sessions.created.at(-1)!;
    expect(finalReviewer.directory).toBe(store.canonical);
    expect(finalReviewer.permissions).toEqual(
      expect.arrayContaining([
        { action: "edit", resource: "*", effect: "deny" },
        { action: "TowerFinalize", resource: "*", effect: "deny" },
        { action: "TowerReview", resource: "*", effect: "deny" },
      ]),
    );
    expect(sessions.prompts.at(-1)?.text).toContain("git diff target..merge-tip");
    expect(sessions.prompts.at(-1)?.text).toContain(
      "Acceptance criteria:\n- mission one\n- implement one\n- mission two\n- implement two",
    );
    expect(sessions.prompts.at(-1)?.text).not.toContain("- (none)");

    const submitted = await service.submitFinalReview({
      sessionID: started.data.finalReview.reviewerSessionID!,
      status: "clean",
      summary: "integrated cleanly",
      findings: ["non-blocking note"],
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok || !submitted.data) return;
    expect(submitted.data.finalReview).toMatchObject({
      status: "clean",
      summary: "integrated cleanly",
      findings: ["non-blocking note"],
      ticketsClosed: true,
      closedTickets: [],
    });
    expect(submitted.data.report).toMatchObject({
      status: "clean",
      merged: ["m1"],
      abandoned: ["m2"],
      findings: ["non-blocking note"],
    });
    expect(submitted.data.report.tickets).toEqual([
      { missionID: "m1", status: "retained" },
      { missionID: "m2", status: "retained" },
    ]);
    expect((await store.readMission("m1"))?.ticketStatus).toBeUndefined();
    expect((await store.readMission("m2"))?.ticketStatus).toBeUndefined();
    expect(notifications.at(-1)).toContain("Final review clean");
  });

  test("default build mode finalize hold keeps tickets and missions retained", async () => {
    const { service, store, git } = await harness();
    await service.plan({
      missions: [{ id: "m1", title: "mission one", scope: ["src/one.ts"], tasks: ["implement one"] }],
    });
    await reviewedMission(service, store, git, "m1");
    expect((await service.merge({ missionID: "m1" })).ok).toBe(true);
    git.branchTips.set("main", "merge-tip");
    git.branches.add("target");
    git.branchTips.set("target", "target-tip");

    const started = await service.finalize({ target: "target" });
    expect(started.ok).toBe(true);
    if (!started.ok || !started.data) return;
    const submitted = await service.submitFinalReview({
      sessionID: started.data.finalReview.reviewerSessionID!,
      status: "hold",
      summary: "regression found",
      findings: ["integration regression"],
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok || !submitted.data) return;
    expect(submitted.data.finalReview).toMatchObject({ status: "hold", ticketsClosed: false, closedTickets: [] });
    expect(submitted.data.report).toMatchObject({
      status: "hold",
      findings: ["integration regression"],
      merged: ["m1"],
      tickets: [{ missionID: "m1", status: "retained" }],
    });
    expect((await store.readMission("m1"))?.ticketStatus).toBeUndefined();
  });

  test("finalize refuses open missions and mode-off in default build mode", async () => {
    const { service, store, sessions } = await harness();
    await service.plan({
      missions: [{ id: "m1", title: "mission one", scope: ["src/one.ts"], tasks: ["implement one"] }],
    });

    const open = await service.finalize({ target: "main" });
    expect(open).toMatchObject({ ok: false, reason: "open-missions" });
    if (!open.ok) expect(open.message).toContain("m1 (planned)");
    expect(sessions.created).toHaveLength(0);

    await store.updateState((state) => {
      state.mode = "off";
    });
    expect(await service.finalize({ target: "main" })).toMatchObject({ ok: false, reason: "mode-off" });
  });

  test("final reviewer failure records death diagnostics and reconcile died gap", async () => {
    const { service, store, git, sessions, notifications } = await harness({ now: () => new Date(FIXED_NOW) });
    await service.plan({
      missions: [{ id: "m1", title: "mission one", scope: ["src/one.ts"], tasks: ["implement one"] }],
    });
    await reviewedMission(service, store, git, "m1");
    expect((await service.merge({ missionID: "m1" })).ok).toBe(true);
    git.branchTips.set("main", "merge-tip");
    git.branches.add("target");
    git.branchTips.set("target", "target-tip");
    const started = await service.finalize({ target: "target" });
    if (!started.ok || !started.data) throw new Error(started.message);
    const reviewerID = started.data.finalReview.reviewerSessionID!;
    expect((await store.readState())?.roster[reviewerID]).toMatchObject({
      role: "reviewer",
      mission: null,
      status: "active",
    });

    expect(await service.lifecycle({ sessionID: reviewerID, state: "idle" })).toMatchObject({ ok: true });
    let entry = (await store.readState())?.roster[reviewerID];
    expect(entry?.diedAt).toBeUndefined();

    expect(
      await service.lifecycle({ sessionID: reviewerID, state: "failed", detail: "final boom" }),
    ).toMatchObject({ ok: true });
    entry = (await store.readState())?.roster[reviewerID];
    expect(entry).toMatchObject({
      role: "reviewer",
      mission: null,
      status: "released",
      lifecycle: "execution-failed",
      deathStatus: "failed",
      deathReason: "final boom",
    });
    expect(entry?.diedAt).toBe(FIXED_ISO);
    expect(entry?.expectedInterrupt).toBeUndefined();

    const mode = createTowerMode({ store, git, isSessionActive: async () => false });
    const status = await mode.status();
    expect(status.deathWarnings?.some((line) => line.includes(reviewerID) && line.includes("final boom"))).toBe(true);
    const log = await readFile(store.paths.log, "utf8");
    expect(log).toContain('"missionID":"final-review"');
    expect(notifications.some((text) => text.includes(`Session ${reviewerID} for final-review: execution-failed.`))).toBe(true);

    sessions.live.set("ses_tower", false);
    expect(await service.reconcile()).toMatchObject({ ok: true, data: { gaps: [], woke: false } });
    const confirmed = await service.reconcile();
    expect(confirmed.ok && confirmed.data?.woke).toBe(true);
    if (!confirmed.ok || !confirmed.data) throw new Error("reconcile failed");
    expect(confirmed.data.gaps.map((gap) => gap.key)).toContain(`died:${reviewerID}`);
  });

  test("final reviewer failure after submission is ignored and records no death gap", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    await service.plan({
      missions: [{ id: "m1", title: "mission one", scope: ["src/one.ts"], tasks: ["implement one"] }],
    });
    await reviewedMission(service, store, git, "m1");
    expect((await service.merge({ missionID: "m1" })).ok).toBe(true);
    git.branchTips.set("main", "merge-tip");
    git.branches.add("target");
    git.branchTips.set("target", "target-tip");
    const started = await service.finalize({ target: "target" });
    if (!started.ok || !started.data) throw new Error(started.message);
    const reviewerID = started.data.finalReview.reviewerSessionID!;
    const submitted = await service.submitFinalReview({
      sessionID: reviewerID,
      status: "hold",
      summary: "regression",
      findings: ["needs work"],
    });
    expect(submitted.ok).toBe(true);

    expect(
      await service.lifecycle({ sessionID: reviewerID, state: "failed", detail: "late failure" }),
    ).toMatchObject({ ok: false, reason: "not-roster" });
    const entry = (await store.readState())?.roster[reviewerID];
    expect(entry).toMatchObject({ role: "reviewer", mission: null, status: "released" });
    expect(entry?.diedAt).toBeUndefined();
    expect(entry?.deathStatus).toBeUndefined();
    expect(entry?.deathReason).toBeUndefined();

    const mode = createTowerMode({ store, git, isSessionActive: async () => false });
    const status = await mode.status();
    expect(status.deathWarnings?.some((line) => line.includes(reviewerID))).toBeFalsy();
    expect(notifications.some((text) => text.includes("late failure"))).toBe(false);

    sessions.live.set("ses_tower", false);
    expect(await service.reconcile()).toMatchObject({ ok: true, data: { gaps: [], woke: false } });
    expect(await service.reconcile()).toMatchObject({ ok: true, data: { gaps: [], woke: false } });
  });

  test("configured workerModel and reviewerModel override the owner model for spawn, review, and finalize", async () => {
    const workerModel: SessionModel = { providerID: "provider", id: "worker-model", variant: "high" };
    const reviewerModel: SessionModel = { providerID: "provider", id: "reviewer-model", variant: "low" };
    const ownerModel: SessionModel = { providerID: "owner-provider", id: "owner-model" };
    const { service, store, git, sessions } = await harness({ workerModel, reviewerModel });
    await mergedBuild(service, store, git, ownerModel);

    const finalReview = await service.finalize({ target: "target", model: ownerModel });
    expect(finalReview.ok).toBe(true);
    expect(sessions.created).toHaveLength(3);
    expect(sessions.created[0]?.model).toEqual(workerModel);
    expect(sessions.created[1]?.model).toEqual(reviewerModel);
    expect(sessions.created[2]?.model).toEqual(reviewerModel);
    expect(sessions.created[2]?.model?.variant).toBe("low");
  });

  test("owner model is passed to spawn, review, and finalize when role models are unconfigured", async () => {
    const ownerModel: SessionModel = { providerID: "owner-provider", id: "owner-model" };
    const { service, store, git, sessions } = await harness();
    await mergedBuild(service, store, git, ownerModel);

    const finalReview = await service.finalize({ target: "target", model: ownerModel });
    expect(finalReview.ok).toBe(true);
    expect(sessions.created).toHaveLength(3);
    expect(sessions.created[0]?.model).toEqual(ownerModel);
    expect(sessions.created[1]?.model).toEqual(ownerModel);
    expect(sessions.created[2]?.model).toEqual(ownerModel);
  });

  test("normalizeSessionModel trims fields and drops blank or non-string variants", () => {
    expect(normalizeSessionModel({ providerID: " p ", id: " m ", variant: " high " })).toEqual({
      providerID: "p",
      id: "m",
      variant: "high",
    });
    expect(normalizeSessionModel({ providerID: "p", id: "m", variant: "  " })).toEqual({ providerID: "p", id: "m" });
    expect(normalizeSessionModel({ providerID: " ", id: "m" })).toBeUndefined();
    expect(normalizeSessionModel({ providerID: "p", id: "m", variant: 1 })).toBeUndefined();
    expect(normalizeSessionModel("provider/model")).toBeUndefined();
    expect(normalizeSessionModel(undefined)).toBeUndefined();
  });

  test("spawn overrideModel beats mission.model, workerModel, and owner model and persists to mission.model", async () => {
    const workerModel: SessionModel = { providerID: "provider", id: "worker-model" };
    const storedModel: SessionModel = { providerID: "provider", id: "stored-model" };
    const overrideModel = { providerID: " override-p ", id: " override-m ", variant: " low " };
    const ownerModel: SessionModel = { providerID: "owner", id: "owner-model" };
    const { service, store, sessions } = await harness({ workerModel });
    await plan(service);
    await store.transaction(async (tx) => {
      const m1 = (await tx.readMission("t1")) as Mission;
      await tx.writeMission({ ...m1, model: storedModel });
    });

    const spawned = await service.spawn({ missionID: "t1", model: ownerModel, overrideModel });
    expect(spawned.ok).toBe(true);
    expect(sessions.created[0]?.model).toEqual({ providerID: "override-p", id: "override-m", variant: "low" });
    expect((await store.readMission("t1"))?.model).toEqual({
      providerID: "override-p",
      id: "override-m",
      variant: "low",
    });

    await store.transaction(async (tx) => {
      const m2 = (await tx.readMission("t2")) as Mission;
      await tx.writeMission({ ...m2, model: storedModel });
    });
    const reused = await service.spawn({ missionID: "t2", model: ownerModel });
    expect(reused.ok).toBe(true);
    expect(sessions.created[1]?.model).toEqual(storedModel);

    const fallback = await service.spawn({ missionID: "t3", model: ownerModel });
    expect(fallback.ok).toBe(true);
    expect(sessions.created[2]?.model).toEqual(workerModel);

    await store.transaction(async (tx) => {
      const m4 = (await tx.readMission("t4")) as Mission;
      await tx.writeMission({ ...m4, model: "corrupted" });
    });
    const dirty = await service.spawn({ missionID: "t4", model: ownerModel });
    expect(dirty.ok).toBe(true);
    expect(sessions.created[3]?.model).toEqual(workerModel);
  });

  test("spawn rejects invalid overrideModel shape with invalid-input before creating resources", async () => {
    const { service, store, sessions, worktree } = await harness();
    await plan(service);

    for (const overrideModel of [
      "provider/model",
      { providerID: "", id: "m" },
      { providerID: "p", id: " " },
      { providerID: "p", id: "m", variant: 7 },
    ]) {
      const result = await service.spawn({ missionID: "t1", overrideModel: overrideModel as never });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("invalid-input");
    }
    expect(sessions.created).toEqual([]);
    expect(worktree.created).toEqual([]);
    expect((await store.readMission("t1"))?.status).toBe("planned");
  });

  test("structured review findings persist, format in worker steer, and coexist with legacy strings", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const finding = {
      type: "bug" as const,
      title: "Broken edge",
      severity: "high",
      summary: "null deref",
      location: "src/alpha.ts:10",
      details: "deref when x is null",
      suggestedFix: "guard x",
    };

    const verdict = await service.review({
      sessionID: request.data.sessionID,
      missionID: "t1",
      status: "hold",
      summary: "fix edge cases",
      findings: ["legacy string finding", finding],
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.data!.review.findings).toEqual(["legacy string finding", finding]);
    expect((await store.readReview("t1"))?.findings).toEqual(["legacy string finding", finding]);

    const steer = sessions.prompts.at(-1)?.text ?? "";
    expect(steer).toContain("legacy string finding");
    expect(steer).toContain("[bug/high] Broken edge — null deref (src/alpha.ts:10) deref when x is null suggestedFix: guard x");
  });

  test("review and final review reject invalid structured findings with invalid-findings", async () => {
    const { service, store, git } = await harness();
    const planned = await service.plan({ missions: [PLAN[0]!] });
    if (!planned.ok) throw new Error(planned.message);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);

    for (const findings of [
      [{ type: "nope", title: "x" }],
      [{ type: "bug" }],
      [{ type: "bug", title: "x", extra: true }],
    ]) {
      const verdict = await service.review({
        sessionID: request.data.sessionID,
        missionID: "t1",
        status: "clean",
        findings: findings as never,
      });
      expect(verdict).toMatchObject({ ok: false, reason: "invalid-findings" });
      if (!verdict.ok) expect(verdict.message).toContain("findings[0]");
    }
    expect((await store.readReview("t1"))?.status).toBe("pending");

    const reviewed = await service.review({
      sessionID: request.data.sessionID,
      missionID: "t1",
      status: "clean",
    });
    expect(reviewed.ok).toBe(true);
    expect((await service.merge({ missionID: "t1" })).ok).toBe(true);
    git.branchTips.set("main", "merge-tip");
    git.branches.add("target");
    git.branchTips.set("target", "target-tip");

    const started = await service.finalize({ target: "target" });
    if (!started.ok || !started.data) throw new Error(started.message);
    const reviewerID = started.data.finalReview.reviewerSessionID!;
    const invalid = await service.submitFinalReview({
      sessionID: reviewerID,
      status: "clean",
      findings: [{ type: "bug", title: "x", extra: true }] as never,
    });
    expect(invalid).toMatchObject({ ok: false, reason: "invalid-findings" });

    const finding = { type: "improve" as const, title: "Add regression test", summary: "cover empty input" };
    const submitted = await service.submitFinalReview({
      sessionID: reviewerID,
      status: "clean",
      findings: ["legacy note", finding],
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok || !submitted.data) return;
    expect(submitted.data.finalReview.findings).toEqual(["legacy note", finding]);
    expect(submitted.data.report.findings).toEqual(["legacy note", finding]);
  });

  test("TowerSend writes an inbox message, logs it, and notifies the owner for an active worker", async () => {
    const { service, store, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const workerID = spawned.data.sessionID;

    const sent = await service.sendMessage({
      sessionID: workerID,
      subject: "Need input",
      body: "Found an API mismatch",
    });
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    const id = sent.data!.id;
    const inbox = await store.listInbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      id,
      from: workerID,
      fromRole: "worker",
      missionID: "t1",
      subject: "Need input",
      body: "Found an API mismatch",
      read: false,
    });
    expect(notifications.at(-1)).toBe(
      `Inbox message from worker ${workerID}: Need input\nFound an API mismatch`,
    );
    expect(await readFile(store.paths.log, "utf8")).toContain("inbox-sent");
  });

  test("TowerSend allows tower, reviewer, and final reviewer roster entries and validates input", async () => {
    const { service, store, failNotify } = await harness();
    await store.updateState((state) => {
      state.roster["ses_reviewer"] = { role: "reviewer", mission: "m1", status: "active" };
      state.roster["ses_final"] = { role: "reviewer", mission: null, status: "active" };
      state.roster["ses_released"] = { role: "worker", mission: "m1", status: "released" };
    });
    failNotify("notify down");
    expect((await service.sendMessage({ sessionID: "ses_tower", subject: "note", body: "from tower" })).ok).toBe(true);
    expect((await service.sendMessage({ sessionID: "ses_reviewer", subject: "r", body: "b" })).ok).toBe(true);
    expect((await service.sendMessage({ sessionID: "ses_final", subject: "f", body: "b" })).ok).toBe(true);
    const messages = await store.listInbox();
    expect(messages.map((message) => message.fromRole)).toEqual(["tower", "reviewer", "reviewer"]);
    expect(messages[1]?.missionID).toBe("m1");
    expect(messages[2]?.missionID).toBeUndefined();

    expect(await service.sendMessage({ sessionID: "ses_unknown", subject: "s", body: "b" })).toMatchObject({
      ok: false,
      reason: "not-roster",
    });
    expect(await service.sendMessage({ sessionID: "ses_released", subject: "s", body: "b" })).toMatchObject({
      ok: false,
      reason: "not-roster",
    });
    expect(await service.sendMessage({ sessionID: "ses_tower", subject: "   ", body: "b" })).toMatchObject({
      ok: false,
      reason: "invalid-input",
    });
    expect(await service.sendMessage({ sessionID: "ses_tower", subject: "s", body: "" })).toMatchObject({
      ok: false,
      reason: "invalid-input",
    });
    await store.updateState((state) => {
      state.mode = "off";
    });
    expect(await service.sendMessage({ sessionID: "ses_tower", subject: "s", body: "b" })).toMatchObject({
      ok: false,
      reason: "mode-off",
    });
  });

  test("TowerMission inbox lists messages, acks them, and validates messageID and text", async () => {
    const { service, store } = await harness();
    const first = await service.sendMessage({ sessionID: "ses_tower", subject: "first", body: "one" });
    const second = await service.sendMessage({ sessionID: "ses_tower", subject: "second", body: "two" });
    if (!first.ok || !second.ok) throw new Error("send failed");
    const firstID = first.data!.id;
    const secondID = second.data!.id;

    const listed = await service.mission({ action: "inbox" });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.data).toMatchObject({ unread: 2, total: 2 });
    const data = listed.data as { messages: Array<{ id: string }> };
    expect(data.messages.map((message) => message.id)).toEqual([firstID, secondID]);

    const acked = await service.mission({ action: "inbox-ack", messageID: firstID });
    expect(acked).toMatchObject({ ok: true, data: { id: firstID, unread: 1 } });
    expect((await store.listInbox()).find((message) => message.id === firstID)?.read).toBe(true);
    const after = await service.mission({ action: "inbox" });
    expect(after.ok && (after.data as { unread: number }).unread).toBe(1);

    expect(await service.mission({ action: "inbox-ack", messageID: "missing-id" })).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(await service.mission({ action: "inbox-ack" })).toMatchObject({
      ok: false,
      reason: "missing-message",
    });
    expect(await service.mission({ action: "inbox-ack", messageID: "../bad" })).toMatchObject({
      ok: false,
      reason: "invalid-input",
    });
    expect(await service.mission({ action: "inbox", text: "hello" })).toMatchObject({
      ok: false,
      reason: "invalid-input",
    });
  });

  test("TowerFinding records structured findings, logs them, and rejects invalid or non-roster input", async () => {
    const { service, store, notifications } = await harness();
    const finding = {
      type: "vuln" as const,
      title: "Path traversal",
      severity: "high",
      summary: "unsafe join",
      location: "src/store.ts",
      details: "ids are not validated",
      suggestedFix: "validate ids",
    };
    const recorded = await service.recordFinding({ sessionID: "ses_tower", finding });
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) return;
    const id = recorded.data!.id;
    const stored = await store.listFindings();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id, from: "ses_tower", fromRole: "tower", ...finding });
    expect(await store.listInbox()).toEqual([]);
    expect(notifications).toEqual([]);
    expect(await readFile(store.paths.log, "utf8")).toContain("finding-recorded");

    await store.updateState((state) => {
      state.roster["ses_worker"] = { role: "worker", mission: "m1", status: "active" };
    });
    const workerFinding = await service.recordFinding({ sessionID: "ses_worker", finding });
    expect(workerFinding.ok).toBe(true);
    if (!workerFinding.ok) return;
    expect((await store.listFindings()).find((entry) => entry.id === workerFinding.data!.id)).toMatchObject({
      from: "ses_worker",
      fromRole: "worker",
      missionID: "m1",
    });

    expect(
      await service.recordFinding({
        sessionID: "ses_tower",
        finding: { type: "nope", title: "x", details: "d" } as never,
      }),
    ).toMatchObject({ ok: false, reason: "invalid-findings" });
    expect(
      await service.recordFinding({
        sessionID: "ses_tower",
        finding: { type: "bug", title: "x", details: "d", extra: true } as never,
      }),
    ).toMatchObject({ ok: false, reason: "invalid-findings" });
    expect(
      await service.recordFinding({
        sessionID: "ses_tower",
        finding: { type: "bug", title: "x", details: "   " },
      }),
    ).toMatchObject({ ok: false, reason: "invalid-input" });
    expect(await service.recordFinding({ sessionID: "ses_unknown", finding })).toMatchObject({
      ok: false,
      reason: "not-roster",
    });
  });

  test("pause ignores its expected interrupted event and records no death gap", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const workerID = spawned.data.sessionID;

    expect(await service.pause({ missionID: "t1" })).toMatchObject({ ok: true });
    expect(sessions.interrupted).toContain(workerID);
    let entry = (await store.readState())?.roster[workerID];
    expect(entry).toMatchObject({ status: "released", lifecycle: "paused", expectedInterrupt: "pause" });

    expect(
      await service.lifecycle({ sessionID: workerID, state: "interrupted", detail: "user" }),
    ).toMatchObject({ ok: true });
    entry = (await store.readState())?.roster[workerID];
    expect(entry).toMatchObject({ status: "released", lifecycle: "paused" });
    expect(entry?.diedAt).toBeUndefined();
    expect(entry?.deathStatus).toBeUndefined();
    expect(entry?.deathReason).toBeUndefined();
    expect(entry?.expectedInterrupt).toBeUndefined();

    const mode = createTowerMode({ store, git, isSessionActive: async () => false });
    const status = await mode.status();
    expect(status.deathWarnings?.some((line) => line.includes(workerID))).toBeFalsy();

    sessions.live.set("ses_tower", false);
    notifications.length = 0;
    expect(await service.reconcile()).toMatchObject({ ok: true, data: { gaps: [], woke: false } });
    expect(await service.reconcile()).toMatchObject({ ok: true, data: { gaps: [], woke: false } });
    expect(notifications.some((note) => note.includes("died:"))).toBe(false);
  });

  test("abandon marks expected interrupts for the worker and pending reviewer", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const reviewerID = request.data.sessionID;
    const mission = (await store.readMission("t1")) as Mission;
    const workerID = mission.owner!;

    expect(await service.abandon({ missionID: "t1" })).toMatchObject({ ok: true });
    expect(sessions.interrupted).toEqual(expect.arrayContaining([workerID, reviewerID]));
    for (const sessionID of [workerID, reviewerID]) {
      expect((await store.readState())?.roster[sessionID]?.expectedInterrupt).toBe("abandon");
      expect(
        await service.lifecycle({ sessionID, state: "interrupted", detail: "user" }),
      ).toMatchObject({ ok: true });
      const entry = (await store.readState())?.roster[sessionID];
      expect(entry).toMatchObject({ status: "released", lifecycle: "mission-abandoned" });
      expect(entry?.diedAt).toBeUndefined();
      expect(entry?.expectedInterrupt).toBeUndefined();
    }
  });

  test("retryReview ignores a late interrupted event for the retried reviewer", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const reviewerID = request.data.sessionID;
    const review = await store.readReview("t1");
    if (!review) throw new Error("missing review");
    await store.transaction(async (tx) => {
      await tx.writeReview({ ...review, requestedAt: "2025-01-01T00:00:00.000Z" });
    });

    expect(await service.mission({ missionID: "t1", action: "retry-review" })).toMatchObject({ ok: true });
    expect(sessions.interrupted).toContain(reviewerID);
    let entry = (await store.readState())?.roster[reviewerID];
    expect(entry).toMatchObject({
      role: "reviewer",
      mission: "t1",
      status: "active",
      expectedInterrupt: "retry-review",
    });

    expect(
      await service.lifecycle({ sessionID: reviewerID, state: "interrupted", detail: "timeout" }),
    ).toMatchObject({ ok: true });
    entry = (await store.readState())?.roster[reviewerID];
    expect(entry).toMatchObject({ role: "reviewer", mission: "t1", status: "active" });
    expect(entry?.diedAt).toBeUndefined();
    expect(entry?.expectedInterrupt).toBeUndefined();
  });

  test("review completion preserves an in-flight expectedInterrupt so a late interrupted event is ignored", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const reviewerID = request.data.sessionID;
    const review = await store.readReview("t1");
    if (!review) throw new Error("missing review");
    await store.transaction(async (tx) => {
      await tx.writeReview({ ...review, requestedAt: "2025-01-01T00:00:00.000Z" });
    });

    expect(await service.mission({ missionID: "t1", action: "retry-review" })).toMatchObject({ ok: true });
    expect(sessions.interrupted).toContain(reviewerID);
    expect((await store.readState())?.roster[reviewerID]).toMatchObject({
      status: "active",
      expectedInterrupt: "retry-review",
    });

    expect(await service.review({ sessionID: reviewerID, missionID: "t1", status: "clean" })).toMatchObject({ ok: true });
    let entry = (await store.readState())?.roster[reviewerID];
    expect(entry).toMatchObject({ status: "released", expectedInterrupt: "retry-review" });

    expect(
      await service.lifecycle({ sessionID: reviewerID, state: "interrupted", detail: "timeout" }),
    ).toMatchObject({ ok: true });
    entry = (await store.readState())?.roster[reviewerID];
    expect(entry).toMatchObject({ status: "released" });
    expect(entry?.expectedInterrupt).toBeUndefined();
    expect(entry?.diedAt).toBeUndefined();
    expect(entry?.deathStatus).toBeUndefined();
    expect(entry?.lifecycle).toBeUndefined();
  });

  test("resume ignores its expected interrupted event after reactivating the worker", async () => {
    const { service, store, sessions } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const workerID = spawned.data.sessionID;
    sessions.live.set(workerID, false);

    expect(await service.mission({ missionID: "t1", action: "resume" })).toMatchObject({ ok: true });
    expect(sessions.interrupted).toContain(workerID);
    let entry = (await store.readState())?.roster[workerID];
    expect(entry).toMatchObject({ status: "active", expectedInterrupt: "resume" });

    expect(
      await service.lifecycle({ sessionID: workerID, state: "interrupted", detail: "user" }),
    ).toMatchObject({ ok: true });
    entry = (await store.readState())?.roster[workerID];
    expect(entry).toMatchObject({ status: "active" });
    expect(entry?.diedAt).toBeUndefined();
    expect(entry?.deathStatus).toBeUndefined();
    expect(entry?.expectedInterrupt).toBeUndefined();
  });

  test("retryReview does not re-attach expectedInterrupt consumed during the interrupt", async () => {
    const { service, store, git, sessions } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const reviewerID = request.data.sessionID;
    const review = await store.readReview("t1");
    if (!review) throw new Error("missing review");
    await store.transaction(async (tx) => {
      await tx.writeReview({ ...review, requestedAt: "2025-01-01T00:00:00.000Z" });
    });
    const interrupt = sessions.interrupt.bind(sessions);
    sessions.interrupt = async (sessionID) => {
      await interrupt(sessionID);
      await service.lifecycle({ sessionID, state: "interrupted", detail: "consumed early" });
    };

    expect(await service.mission({ missionID: "t1", action: "retry-review" })).toMatchObject({ ok: true });
    const entry = (await store.readState())?.roster[reviewerID];
    expect(entry).toMatchObject({ role: "reviewer", mission: "t1", status: "active" });
    expect(entry?.expectedInterrupt).toBeUndefined();
    expect(entry?.diedAt).toBeUndefined();
  });

  test("resume does not re-attach expectedInterrupt consumed during the interrupt", async () => {
    const { service, store, sessions } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const workerID = spawned.data.sessionID;
    sessions.live.set(workerID, false);
    const interrupt = sessions.interrupt.bind(sessions);
    sessions.interrupt = async (sessionID) => {
      await interrupt(sessionID);
      await service.lifecycle({ sessionID, state: "interrupted", detail: "consumed early" });
    };

    expect(await service.mission({ missionID: "t1", action: "resume" })).toMatchObject({ ok: true });
    const entry = (await store.readState())?.roster[workerID];
    expect(entry).toMatchObject({ role: "worker", mission: "t1", status: "active" });
    expect(entry?.expectedInterrupt).toBeUndefined();
    expect(entry?.diedAt).toBeUndefined();
  });

  test("pause consumes an interrupted event delivered during sessions.interrupt", async () => {
    const { service, store, sessions, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const workerID = spawned.data.sessionID;
    sessions.onInterrupt = async (sessionID) => {
      await service.lifecycle({ sessionID, state: "interrupted", detail: "host-interrupt" });
    };

    expect(await service.pause({ missionID: "t1" })).toMatchObject({ ok: true });
    expect((await store.readState())?.roster[workerID]).toMatchObject({
      status: "released",
      lifecycle: "paused",
    });
    await expectNoInterruptedDeath(store, notifications, [workerID]);
  });

  test("abandon consumes interrupted events delivered during sessions.interrupt", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const reviewerID = request.data.sessionID;
    const workerID = ((await store.readMission("t1")) as Mission).owner!;
    sessions.onInterrupt = async (sessionID) => {
      await service.lifecycle({ sessionID, state: "interrupted", detail: "host-interrupt" });
    };

    expect(await service.abandon({ missionID: "t1" })).toMatchObject({ ok: true });
    const roster = (await store.readState())?.roster ?? {};
    for (const sessionID of [workerID, reviewerID]) {
      expect(roster[sessionID]).toMatchObject({ status: "released", lifecycle: "mission-abandoned" });
    }
    await expectNoInterruptedDeath(store, notifications, [workerID, reviewerID]);
  });

  test("retryReview consumes an interrupted event delivered during sessions.interrupt", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    const reviewerID = request.data.sessionID;
    const review = await store.readReview("t1");
    if (!review) throw new Error("missing review");
    await store.transaction(async (tx) => {
      await tx.writeReview({ ...review, requestedAt: "2025-01-01T00:00:00.000Z" });
    });
    sessions.onInterrupt = async (sessionID) => {
      await service.lifecycle({ sessionID, state: "interrupted", detail: "host-interrupt" });
    };

    expect(await service.mission({ missionID: "t1", action: "retry-review" })).toMatchObject({ ok: true });
    expect((await store.readState())?.roster[reviewerID]).toMatchObject({
      role: "reviewer",
      mission: "t1",
      status: "active",
    });
    await expectNoInterruptedDeath(store, notifications, [reviewerID]);
  });

  test("resume consumes an interrupted event delivered during sessions.interrupt", async () => {
    const { service, store, sessions, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const workerID = spawned.data.sessionID;
    sessions.live.set(workerID, false);
    sessions.onInterrupt = async (sessionID) => {
      await service.lifecycle({ sessionID, state: "interrupted", detail: "host-interrupt" });
    };

    expect(await service.mission({ missionID: "t1", action: "resume" })).toMatchObject({ ok: true });
    expect((await store.readState())?.roster[workerID]).toMatchObject({ status: "active" });
    await expectNoInterruptedDeath(store, notifications, [workerID]);
  });

  test("spawn re-dispatch clears old owner death diagnostics and reconcile gaps", async () => {
    const { service, store, git, sessions } = await harness({ now: () => new Date(FIXED_NOW) });
    await plan(service);
    const oldOwner = "ses_old";
    await store.transaction(async (tx) => {
      const mission = (await tx.readMission("t1")) as Mission;
      await tx.writeMission({ ...mission, status: "blocked", owner: oldOwner });
      tx.state.roster[oldOwner] = { role: "worker", mission: "t1", status: "active" };
    });
    expect(
      await service.lifecycle({ sessionID: oldOwner, state: "failed", detail: "blocked boom" }),
    ).toMatchObject({ ok: true });
    expect((await store.readState())?.roster[oldOwner]?.diedAt).toBe(FIXED_ISO);

    const second = await service.spawn({ missionID: "t1" });
    expect(second.ok).toBe(true);
    if (!second.ok || !second.data) throw new Error(second.message);
    expect(second.data.sessionID).not.toBe(oldOwner);

    const oldEntry = (await store.readState())?.roster[oldOwner];
    expect(oldEntry?.diedAt).toBeUndefined();
    expect(oldEntry?.deathStatus).toBeUndefined();
    expect(oldEntry?.deathReason).toBeUndefined();
    expect(oldEntry?.expectedInterrupt).toBeUndefined();
    expect(oldEntry?.lifecycle).toBeUndefined();
    expect(oldEntry?.lifecycleAt).toBeUndefined();
    expect(oldEntry?.lifecycleDetail).toBeUndefined();

    const mode = createTowerMode({ store, git, isSessionActive: async () => false });
    const status = await mode.status();
    expect(status.deathWarnings?.some((line) => line.includes(oldOwner))).toBeFalsy();

    sessions.live.set("ses_tower", false);
    expect(await service.reconcile()).toMatchObject({ ok: true, data: { gaps: [], woke: false } });
    expect(await service.reconcile()).toMatchObject({ ok: true, data: { gaps: [], woke: false } });
  });

  test("review treats review archive failure as best-effort and still steers the worker", async () => {
    const { service, store, git, sessions, notifications } = await harness();
    await plan(service);
    await completeMission(service, store, git, "t1");
    const request = await service.requestReview({ missionID: "t1" });
    if (!request.ok || !request.data) throw new Error(request.message);
    store.archiveReview = async () => {
      throw new Error("disk full");
    };

    const verdict = await service.review({
      sessionID: request.data.sessionID,
      missionID: "t1",
      status: "hold",
      findings: ["fix the edge"],
    });
    expect(verdict).toMatchObject({ ok: true });
    expect((await store.readReview("t1"))?.status).toBe("hold");
    expect(notifications.some((note) => note.includes("Review hold"))).toBe(true);
    expect(sessions.prompts.at(-1)?.text).toContain("fix the edge");
    expect(await readFile(store.paths.log, "utf8")).toContain("review-archive-failed");
  });

  for (const foreignLog of [false, true]) {
    test(`review keeps a committed verdict when archive throws foreign-state${foreignLog ? " and logging also fails" : ""}`, async () => {
      const { service, store, git, sessions, notifications } = await harness();
      await plan(service);
      await completeMission(service, store, git, "t1");
      const request = await service.requestReview({ missionID: "t1" });
      if (!request.ok || !request.data) throw new Error(request.message);
      store.archiveReview = async () => { throw new ForeignTowerStateError("Kimi Code Tower state"); };
      if (foreignLog) store.appendLog = async () => { throw new ForeignTowerStateError("Kimi Code Tower state"); };

      const verdict = await service.review({
        sessionID: request.data.sessionID,
        missionID: "t1",
        status: "hold",
        findings: ["fix the edge"],
      });
      expect(verdict).toMatchObject({ ok: true });
      expect((await store.readReview("t1"))?.status).toBe("hold");
      expect(notifications.some((note) => note.includes("Review hold"))).toBe(true);
      expect(sessions.prompts.at(-1)?.text).toContain("fix the edge");
    });
  }

  test("reviewerBrief tolerates malformed history findings and finalReviewerBrief formats structured findings", async () => {
    const { service, store } = await harness();
    await plan(service);
    const mission = (await store.readMission("t1")) as Mission;
    const current: ReviewFile = {
      missionID: "t1",
      tip: "tip-2",
      status: "pending",
      merge: null,
      reviewerSessionID: "ses_r2",
      round: 2,
      findings: [],
    };
    const history: ReviewFile[] = [
      { ...current, round: 1, status: "hold", merge: "hold", findings: [null as never, "legacy"] },
    ];
    const brief = reviewerBrief(mission, current, "main", history);
    expect(brief).toContain("null");
    expect(brief).toContain("legacy");

    const baseReview = {
      target: "main",
      targetTip: "tip-main",
      integrationTip: "tip-int",
      status: "pending" as const,
      findings: [{ type: "bug" as const, title: "Broken edge", details: "boom" }],
      reviewerSessionID: "ses_r",
      requestedAt: "2026-01-01T00:00:00.000Z",
      closedTickets: [],
      ticketsClosed: false,
    };
    const finalBrief = finalReviewerBrief(baseReview, "main", ["acceptance one"]);
    expect(finalBrief).toContain("[bug] Broken edge");
    expect(finalBrief).toContain("boom");
    expect(finalBrief).toContain("acceptance one");
    expect(() => finalReviewerBrief({ ...baseReview, findings: undefined as never }, "main", [])).not.toThrow();
  });

  test("TowerSend rejects overlong subject and body and truncates the notification body", async () => {
    const { service, store, notifications } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok || !spawned.data) throw new Error(spawned.message);
    const workerID = spawned.data.sessionID;

    const longSubject = await service.sendMessage({
      sessionID: workerID,
      subject: "s".repeat(MAX_SUBJECT_LENGTH + 1),
      body: "body",
    });
    expect(longSubject).toMatchObject({ ok: false, reason: "invalid-input" });
    if (!longSubject.ok) expect(longSubject.message).toContain(String(MAX_SUBJECT_LENGTH));
    const longBody = await service.sendMessage({
      sessionID: workerID,
      subject: "subject",
      body: "b".repeat(MAX_BODY_LENGTH + 1),
    });
    expect(longBody).toMatchObject({ ok: false, reason: "invalid-input" });
    if (!longBody.ok) expect(longBody.message).toContain(String(MAX_BODY_LENGTH));
    expect(await store.listInbox()).toEqual([]);

    const body = "b".repeat(MAX_NOTIFY_BODY_LENGTH + 100);
    expect(await service.sendMessage({ sessionID: workerID, subject: "long body", body })).toMatchObject({
      ok: true,
    });
    expect((await store.listInbox())[0]?.body).toHaveLength(body.length);
    const note = notifications.at(-1) ?? "";
    expect(note).toContain(`${"b".repeat(MAX_NOTIFY_BODY_LENGTH)}…`);
    expect(note).not.toContain("b".repeat(MAX_NOTIFY_BODY_LENGTH + 1));
  });

  test("TowerFinding rejects text fields over the finding length limit", async () => {
    const { service, store } = await harness();
    for (const field of ["title", "summary", "location", "details", "suggestedFix"] as const) {
      const result = await service.recordFinding({
        sessionID: "ses_tower",
        finding: {
          type: "bug",
          title: "valid title",
          details: "valid details",
          [field]: "x".repeat(MAX_FINDING_TEXT_LENGTH + 1),
        },
      });
      expect(result).toMatchObject({ ok: false, reason: "invalid-findings" });
    }
    expect(await store.listFindings()).toEqual([]);
  });

  test("TowerMission inbox returns the latest messages capped with full totals", async () => {
    const { service, store } = await harness();
    const total = MAX_INBOX_MESSAGES + 5;
    for (let index = 0; index < total; index += 1) {
      await store.writeInbox({
        id: `m-${index}`,
        from: "ses_tower",
        fromRole: "tower",
        subject: `subject ${index}`,
        body: `body ${index}`,
        sentAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        read: index < 2,
      });
    }

    const listed = await service.mission({ action: "inbox" });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const data = listed.data as { unread: number; total: number; messages: Array<{ id: string }> };
    expect(data.total).toBe(total);
    expect(data.unread).toBe(total - 2);
    expect(data.messages).toHaveLength(MAX_INBOX_MESSAGES);
    expect(data.messages.map((message) => message.id)).toEqual(
      Array.from({ length: MAX_INBOX_MESSAGES }, (_, offset) => `m-${total - MAX_INBOX_MESSAGES + offset}`),
    );
  });

  test("failed resume prompt preserves autoWake counters and backoff", async () => {
    const { service, store, sessions } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok) throw new Error(spawned.message);
    sessions.live.set(spawned.data!.sessionID, false);
    await store.updateState((state) => {
      state.autoWake = {
        consecutive: 3,
        backoffKind: "overload",
        backoffFailures: 2,
        lastWakeAt: "2026-01-01T00:00:00.000Z",
      };
    });
    sessions.promptError = "provider down";

    const result = await service.mission({ missionID: "t1", action: "resume" });

    expect(result).toMatchObject({ ok: false, reason: "resume-failed" });
    expect((await store.readState())?.autoWake).toEqual({
      consecutive: 3,
      backoffKind: "overload",
      backoffFailures: 2,
      lastWakeAt: "2026-01-01T00:00:00.000Z",
    });
  });

  test("successful steer preserves lastWakeAt and clears only dirty wake counters", async () => {
    const { service, store } = await harness();
    await plan(service);
    const spawned = await service.spawn({ missionID: "t1" });
    if (!spawned.ok) throw new Error(spawned.message);
    const clean = { lastWakeAt: "2026-01-01T00:00:00.000Z" };
    await store.updateState((state) => {
      state.autoWake = clean;
    });

    expect(await service.mission({ missionID: "t1", action: "steer", text: "go" })).toMatchObject({ ok: true });
    expect((await store.readState())?.autoWake).toEqual(clean);

    await store.updateState((state) => {
      state.autoWake = {
        consecutive: 4,
        pausedAt: "2026-01-01T00:01:00.000Z",
        backoffUntil: "2026-01-01T00:05:00.000Z",
        backoffKind: "quota",
        backoffFailures: 1,
        lastWakeAt: clean.lastWakeAt,
      };
    });

    expect(await service.mission({ missionID: "t1", action: "steer", text: "go" })).toMatchObject({ ok: true });
    expect((await store.readState())?.autoWake).toEqual(clean);
  });
});
