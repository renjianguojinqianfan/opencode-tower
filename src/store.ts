import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, readdir, rename, stat, truncate, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { validateFinding, validateFindings, type Finding, type ReviewFinding } from "./findings";
import type { TowerRole } from "./roles";
import { ForeignTowerStateError, kimiStateEvidence, looksLikeKimiTowerState } from "./foreign-state";

export { ForeignTowerStateError, isForeignTowerStateError } from "./foreign-state";

export type TowerModeState = "on" | "off";

export interface RosterEntry {
  role: TowerRole;
  mission: string | null;
  status: "active" | "released";
  lifecycle?: "idle-without-complete" | "idle-without-review" | "execution-failed" | "execution-interrupted" | "paused" | "mission-abandoned";
  lifecycleAt?: string;
  lifecycleDetail?: string;
  diedAt?: string;
  deathStatus?: string;
  deathReason?: string;
  expectedInterrupt?: "pause" | "abandon" | "retry-review" | "resume";
  [key: string]: unknown;
}

export interface FinalReviewRecord {
  target: string;
  targetTip: string;
  integrationTip: string;
  status: "pending" | "clean" | "hold";
  summary?: string;
  findings: ReviewFinding[];
  reviewerSessionID: string | null;
  requestedAt: string;
  reviewedAt?: string;
  closedTickets: string[];
  ticketsClosed: boolean;
  [key: string]: unknown;
}

export type ReviewBinding = Pick<FinalReviewRecord, "target" | "targetTip" | "integrationTip">;

export function sameReviewBinding(left: ReviewBinding, right: ReviewBinding): boolean {
  return left.target === right.target &&
    left.targetTip === right.targetTip &&
    left.integrationTip === right.integrationTip;
}

export interface TowerAutoWakeState {
  consecutive?: number;
  pausedAt?: string;
  lastWakeAt?: string;
  backoffUntil?: string;
  backoffKind?: "overload" | "quota";
  backoffFailures?: number;
  [key: string]: unknown;
}

export interface TowerState {
  version: 1;
  base: string | null;
  ownerSessionID: string | null;
  mode: TowerModeState;
  missions: string[];
  roster: Record<string, RosterEntry>;
  reviews: Record<string, unknown>;
  recoveredAt?: string;
  ticketGraph?: boolean;
  autoSpawn?: boolean;
  autoWake?: TowerAutoWakeState;
  finalReview?: FinalReviewRecord;
  [key: string]: unknown;
}

export interface MissionFile {
  id: string;
  status: string;
  title?: string;
  [key: string]: unknown;
}

export interface ReviewFile {
  missionID: string;
  tip: string;
  status: "pending" | "clean" | "hold" | "fix-then-merge";
  merge: "merge" | "hold" | "fix-then-merge" | null;
  reviewerSessionID: string | null;
  round: number;
  findings: ReviewFinding[];
  worktree?: string | null;
  summary?: string;
  requestedAt?: string;
  completedAt?: string;
  retryCount?: number;
  [key: string]: unknown;
}

export interface InboxMessage {
  id: string;
  from: string;
  fromRole: string;
  missionID?: string;
  subject: string;
  body: string;
  sentAt: string;
  read: boolean;
  [key: string]: unknown;
}

export interface StoredFinding extends Finding {
  id: string;
  from: string;
  fromRole: string;
  missionID?: string;
  createdAt: string;
  [key: string]: unknown;
}

export interface TowerTransaction {
  state: TowerState;
  readMission(id: string): Promise<MissionFile | undefined>;
  writeMission(mission: MissionFile): Promise<void>;
  readReview(id: string): Promise<ReviewFile | undefined>;
  writeReview(review: ReviewFile): Promise<void>;
}

export interface TowerPaths {
  comms: string;
  state: string;
  missions: string;
  reviews: string;
  reviewHistory: string;
  inbox: string;
  findings: string;
  log: string;
  lock: string;
}

const TERMINAL_MISSION_STATUSES = new Set(["merged", "abandoned"]);
export const MISSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
export const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function emptyState(): TowerState {
  return {
    version: 1,
    base: null,
    ownerSessionID: null,
    mode: "off",
    missions: [],
    roster: {},
    reviews: {},
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === code;
}

async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
  const temp = `${target}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidStateShape(value: unknown): value is TowerState {
  if (!isPlainObject(value)) return false;
  if (value.mode !== "on" && value.mode !== "off") return false;
  if (value.missions !== undefined && !Array.isArray(value.missions)) return false;
  if (value.roster !== undefined && !isPlainObject(value.roster)) return false;
  if (value.reviews !== undefined && !isPlainObject(value.reviews)) return false;
  return true;
}

function isValidMissionShape(value: unknown): value is MissionFile {
  return isPlainObject(value) && typeof value.id === "string" && typeof value.status === "string";
}

function isValidReviewShape(value: unknown): value is ReviewFile {
  if (!isPlainObject(value)) return false;
  if (typeof value.status !== "string") return false;
  if (value.missionID !== undefined && typeof value.missionID !== "string") return false;
  if (
    value.round !== undefined &&
    (typeof value.round !== "number" || !Number.isInteger(value.round) || value.round < 1)
  ) {
    return false;
  }
  if (value.findings !== undefined) {
    if (!Array.isArray(value.findings)) return false;
    if (!validateFindings(value.findings).ok) return false;
  }
  return true;
}

function isValidInboxShape(value: unknown): value is InboxMessage {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || !SAFE_ID_PATTERN.test(value.id)) return false;
  if (typeof value.from !== "string" || typeof value.fromRole !== "string") return false;
  if (value.missionID !== undefined && typeof value.missionID !== "string") return false;
  if (typeof value.subject !== "string" || typeof value.body !== "string") return false;
  if (typeof value.sentAt !== "string" || typeof value.read !== "boolean") return false;
  return true;
}

function isValidStoredFindingShape(value: unknown): value is StoredFinding {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || !SAFE_ID_PATTERN.test(value.id)) return false;
  if (typeof value.from !== "string" || typeof value.fromRole !== "string") return false;
  if (value.missionID !== undefined && typeof value.missionID !== "string") return false;
  if (typeof value.createdAt !== "string") return false;
  const finding: Record<string, unknown> = {};
  for (const key of ["type", "title", "severity", "summary", "location", "details", "suggestedFix"]) {
    if (value[key] !== undefined) finding[key] = value[key];
  }
  return typeof validateFinding(finding) !== "string";
}

type JsonFileRead =
  | { kind: "ok"; value: unknown }
  | { kind: "missing" }
  | { kind: "corrupt" };

async function readJsonFile(target: string): Promise<JsonFileRead> {
  let text: string;
  try {
    text = await readFile(target, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "missing" };
    throw error;
  }
  try {
    return { kind: "ok", value: JSON.parse(text) as unknown };
  } catch {
    return { kind: "corrupt" };
  }
}

export interface TowerStoreOptions {
  now?: () => number;
  lockTimeoutMs?: number;
  staleLockMs?: number;
  isPidAlive?: (pid: number) => boolean;
  platform?: NodeJS.Platform;
  openLockFile?: (path: string, flags: string) => Promise<FileHandle>;
  removeLockFile?: (path: string) => Promise<void>;
  backupFile?: (source: string, destination: string) => Promise<void>;
}

export const MAX_LOCK_OPEN_ATTEMPTS = 4;

export function shouldRetryLockOpen(error: unknown, platform: NodeJS.Platform, attempt: number): boolean {
  if (platform !== "win32") return false;
  if (attempt >= MAX_LOCK_OPEN_ATTEMPTS - 1) return false;
  return isErrno(error, "EPERM") || isErrno(error, "EACCES") || isErrno(error, "EBUSY");
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isErrno(error, "EPERM")) return true;
    if (isErrno(error, "ESRCH")) return false;
    return true;
  }
}

export class TowerStore {
  private readonly now: () => number;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly platform: NodeJS.Platform;
  private readonly openLockFile: (path: string, flags: string) => Promise<FileHandle>;
  private readonly removeLockFile: (path: string) => Promise<void>;
  private readonly backupFile: (source: string, destination: string) => Promise<void>;

  constructor(
    readonly canonical: string,
    options: TowerStoreOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    this.staleLockMs = options.staleLockMs ?? 30_000;
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.platform = options.platform ?? process.platform;
    this.openLockFile = options.openLockFile ?? ((path, flags) => open(path, flags));
    this.removeLockFile = options.removeLockFile ?? ((path) => unlink(path));
    this.backupFile = options.backupFile ?? ((source, destination) => rename(source, destination));
  }

  get paths(): TowerPaths {
    const comms = join(this.canonical, ".tower", "comms");
    const reviews = join(comms, "reviews");
    return {
      comms,
      state: join(comms, "state.json"),
      missions: join(comms, "missions"),
      reviews,
      reviewHistory: join(reviews, "history"),
      inbox: join(comms, "inbox"),
      findings: join(comms, "findings"),
      log: join(comms, "log.jsonl"),
      lock: join(comms, "lock"),
    };
  }

  async readState(): Promise<TowerState | undefined> {
    return this.readStateInternal(false);
  }

  private async readStateInternal(heldLock: boolean): Promise<TowerState | undefined> {
    const result = await readJsonFile(this.paths.state);
    if (result.kind === "ok" && isValidStateShape(result.value)) {
      const state = result.value;
      state.missions ??= [];
      state.roster ??= {};
      state.reviews ??= {};
      return state;
    }

    if (result.kind === "ok" && !isValidStateShape(result.value) && looksLikeKimiTowerState(result.value)) {
      throw this.foreignStateError(`state.json looks like Kimi Code Tower (${kimiStateEvidence(result.value).join(", ")})`);
    }

    if (result.kind === "missing") {
      if (!(await this.commsDirExists())) return undefined;
      if (await this.isForeignDirectory()) throw this.foreignStateError("directory looks like Kimi Code Tower");
      const missions = await this.listMissions();
      return {
        ...emptyState(),
        missions: missions.map((mission) => mission.id),
        recoveredAt: new Date(this.now()).toISOString(),
      };
    }

    if (await this.isForeignDirectory()) {
      throw this.foreignStateError("directory looks like Kimi Code Tower");
    }

    const backupResult = await this.backupCorruptFile(this.paths.state);
    let backup: string | undefined;
    if (backupResult.backup) {
      backup = basename(backupResult.backup);
    } else {
      const stillExists = await stat(this.paths.state).then(
        () => true,
        (error) => {
          if (isErrno(error, "ENOENT")) return false;
          throw error;
        },
      );
      if (stillExists) {
        const cause =
          backupResult.error instanceof Error
            ? backupResult.error.message
            : String(backupResult.error ?? "backup failed");
        throw new Error(`tower-state-corrupt-unbacked: ${this.paths.state}: ${cause}`);
      }
    }
    await this.appendLogBestEffort({ type: "state-corrupt", backup }, heldLock);
    const missions = await this.listMissions();
    return {
      ...emptyState(),
      missions: missions.map((mission) => mission.id),
      recoveredAt: new Date(this.now()).toISOString(),
      recoveredFrom: "corrupt",
      ...(backup ? { recoveredBackup: backup } : {}),
    };
  }

  private async precheckForeignState(): Promise<void> {
    const result = await readJsonFile(this.paths.state);
    if (result.kind === "ok") {
      if (!isValidStateShape(result.value) && looksLikeKimiTowerState(result.value)) {
        throw this.foreignStateError(`state.json looks like Kimi Code Tower (${kimiStateEvidence(result.value).join(", ")})`);
      }
      return;
    }
    if (await this.commsDirExists() && await this.isForeignDirectory()) {
      throw this.foreignStateError("directory looks like Kimi Code Tower");
    }
  }

  private foreignStateError(evidence: string): ForeignTowerStateError {
    return new ForeignTowerStateError(
      `Foreign Tower state at .tower/comms: ${evidence}; this plugin refuses to read, back up, or overwrite it. Move .tower/comms away or continue in Kimi Code Tower.`,
    );
  }

  async updateState(
    mutate: (state: TowerState) => void | Promise<void>,
    event?: Record<string, unknown>,
  ): Promise<TowerState> {
    await this.precheckForeignState();
    const hadCommsDir = await this.commsDirExists();
    await mkdir(this.paths.comms, { recursive: true });
    const release = await this.acquireLock();

    try {
      const state = (hadCommsDir ? await this.readStateInternal(true) : undefined) ?? emptyState();
      await mutate(state);
      await writeJsonAtomic(this.paths.state, state);
      if (event) await this.appendLogUnlocked(event);
      return state;
    } finally {
      await release();
    }
  }

  async appendLog(event: Record<string, unknown>): Promise<void> {
    await this.precheckForeignState();
    await mkdir(this.paths.comms, { recursive: true });
    const release = await this.acquireLock();
    try {
      await this.appendLogUnlocked(event);
    } finally {
      await release();
    }
  }

  async transaction<T>(
    run: (tx: TowerTransaction) => Promise<T> | T,
    event?: Record<string, unknown>,
  ): Promise<T> {
    await this.precheckForeignState();
    const hadCommsDir = await this.commsDirExists();
    await mkdir(this.paths.comms, { recursive: true });
    const release = await this.acquireLock();

    try {
      const state = (hadCommsDir ? await this.readStateInternal(true) : undefined) ?? emptyState();
      const previousState = structuredClone(state);
      const previousMissions = new Map<string, MissionFile | undefined>();
      const previousReviews = new Map<string, ReviewFile | undefined>();
      const restoredLogSize = await stat(this.paths.log).then(
        (info) => info.size,
        (error) => {
          if (isErrno(error, "ENOENT")) return undefined;
          throw error;
        },
      );
      const tx: TowerTransaction = {
        state,
        readMission: (id) => this.readMission(id),
        writeMission: async (mission) => {
          if (!MISSION_ID_PATTERN.test(mission.id)) throw new Error(`invalid mission id: ${mission.id}`);
          if (!previousMissions.has(mission.id)) {
            previousMissions.set(mission.id, await this.readMission(mission.id));
          }
          await mkdir(this.paths.missions, { recursive: true });
          await writeJsonAtomic(join(this.paths.missions, `${mission.id}.json`), mission);
          state.missions = Array.from(new Set([...state.missions, mission.id])).sort();
        },
        readReview: (id) => this.readReview(id),
        writeReview: async (review) => {
          if (!MISSION_ID_PATTERN.test(review.missionID)) throw new Error(`invalid mission id: ${review.missionID}`);
          if (!previousReviews.has(review.missionID)) {
            previousReviews.set(review.missionID, await this.readReview(review.missionID));
          }
          await mkdir(this.paths.reviews, { recursive: true });
          await writeJsonAtomic(join(this.paths.reviews, `${review.missionID}.json`), review);
          state.reviews[review.missionID] = {
            tip: review.tip,
            status: review.status,
            merge: review.merge,
            reviewerSessionID: review.reviewerSessionID,
            round: review.round,
          };
        },
      };

      try {
        const result = await run(tx);
        await writeJsonAtomic(this.paths.state, state);
        if (event) await this.appendLogUnlocked(event);
        return result;
      } catch (error) {
        const restore = async <T,>(entries: Map<string, T | undefined>, directory: string) => {
          for (const [id, previous] of entries) {
            const target = join(directory, `${id}.json`);
            if (previous) await writeJsonAtomic(target, previous).catch(() => undefined);
            else await unlink(target).catch(() => undefined);
          }
        };
        await restore(previousMissions, this.paths.missions);
        await restore(previousReviews, this.paths.reviews);
        await writeJsonAtomic(this.paths.state, previousState).catch(() => undefined);
        if (restoredLogSize !== undefined) await truncate(this.paths.log, restoredLogSize).catch(() => undefined);
        else await unlink(this.paths.log).catch(() => undefined);
        throw error;
      }
    } finally {
      await release();
    }
  }

  async readReview(id: string): Promise<ReviewFile | undefined> {
    if (!MISSION_ID_PATTERN.test(id)) throw new Error(`invalid mission id: ${id}`);
    return this.readValidatedFile(join(this.paths.reviews, `${id}.json`), isValidReviewShape);
  }

  async archiveReview(review: ReviewFile): Promise<void> {
    if (!MISSION_ID_PATTERN.test(review.missionID)) throw new Error(`invalid mission id: ${review.missionID}`);
    await this.precheckForeignState();
    if (!Number.isInteger(review.round) || review.round < 1) {
      throw new Error(`invalid review round: ${String(review.round)}`);
    }
    await mkdir(this.paths.comms, { recursive: true });
    const release = await this.acquireLock();
    try {
      await mkdir(this.paths.reviewHistory, { recursive: true });
      await writeJsonAtomic(
        join(this.paths.reviewHistory, `${review.missionID}-r${review.round}.json`),
        review,
      );
    } finally {
      await release();
    }
  }

  private async listJsonFiles(directory: string): Promise<string[]> {
    try {
      return (await readdir(directory)).filter((name) => name.endsWith(".json"));
    } catch (error) {
      if (isErrno(error, "ENOENT")) return [];
      throw error;
    }
  }

  async listReviewHistory(missionID: string): Promise<ReviewFile[]> {
    if (!MISSION_ID_PATTERN.test(missionID)) return [];
    const names = await this.listJsonFiles(this.paths.reviewHistory);
    const prefix = `${missionID}-r`;
    const history: ReviewFile[] = [];
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const roundText = name.slice(prefix.length, -".json".length);
      if (!/^\d+$/.test(roundText)) continue;
      const target = join(this.paths.reviewHistory, name);
      try {
        const result = await readJsonFile(target);
        if (result.kind !== "ok") {
          if (result.kind === "corrupt") await this.backupCorruptFile(target);
          continue;
        }
        if (
          !isValidReviewShape(result.value) ||
          result.value.missionID !== missionID ||
          result.value.round !== Number(roundText) ||
          String(result.value.round) !== roundText
        ) {
          await this.backupCorruptFile(target);
          continue;
        }
        history.push(result.value);
      } catch {
        // History is reviewer context; unreadable entries are skipped, never fatal.
      }
    }
    return history.sort((a, b) => a.round - b.round);
  }

  async writeInbox(message: InboxMessage): Promise<void> {
    if (!SAFE_ID_PATTERN.test(message.id)) throw new Error(`invalid inbox id: ${message.id}`);
    await this.precheckForeignState();
    await mkdir(this.paths.comms, { recursive: true });
    const release = await this.acquireLock();
    try {
      await mkdir(this.paths.inbox, { recursive: true });
      await writeJsonAtomic(join(this.paths.inbox, `${message.id}.json`), message);
    } finally {
      await release();
    }
  }

  async listInbox(): Promise<InboxMessage[]> {
    const messages: InboxMessage[] = [];
    for (const name of await this.listJsonFiles(this.paths.inbox)) {
      try {
        const result = await readJsonFile(join(this.paths.inbox, name));
        if (result.kind === "ok" && isValidInboxShape(result.value)) messages.push(result.value);
      } catch {
        // Inbox is best-effort; skip unreadable or corrupt entries.
      }
    }
    return messages.sort(
      (a, b) => a.sentAt.localeCompare(b.sentAt) || a.id.localeCompare(b.id),
    );
  }

  async markInboxRead(id: string): Promise<boolean> {
    if (!SAFE_ID_PATTERN.test(id)) return false;
    await this.precheckForeignState();
    const target = join(this.paths.inbox, `${id}.json`);
    try {
      await mkdir(this.paths.comms, { recursive: true });
      const release = await this.acquireLock();
      try {
        const result = await readJsonFile(target);
        if (result.kind !== "ok" || !isValidInboxShape(result.value) || result.value.id !== id) return false;
        if (!result.value.read) await writeJsonAtomic(target, { ...result.value, read: true });
        return true;
      } finally {
        await release();
      }
    } catch {
      return false;
    }
  }

  async writeFinding(record: StoredFinding): Promise<void> {
    if (!SAFE_ID_PATTERN.test(record.id)) throw new Error(`invalid finding id: ${record.id}`);
    await this.precheckForeignState();
    await mkdir(this.paths.comms, { recursive: true });
    const release = await this.acquireLock();
    try {
      await mkdir(this.paths.findings, { recursive: true });
      await writeJsonAtomic(join(this.paths.findings, `${record.id}.json`), record);
    } finally {
      await release();
    }
  }

  async listFindings(): Promise<StoredFinding[]> {
    const findings: StoredFinding[] = [];
    for (const name of await this.listJsonFiles(this.paths.findings)) {
      try {
        const result = await readJsonFile(join(this.paths.findings, name));
        if (result.kind === "ok" && isValidStoredFindingShape(result.value)) findings.push(result.value);
      } catch {
        // Recorded findings are best-effort; skip unreadable or corrupt entries.
      }
    }
    return findings.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  }

  async listMissions(): Promise<MissionFile[]> {
    const names = await this.listJsonFiles(this.paths.missions);
    const missions: MissionFile[] = [];
    for (const name of names) {
      const target = join(this.paths.missions, name);
      const result = await readJsonFile(target);
      if (result.kind === "missing") continue;
      if (result.kind === "ok" && isValidMissionShape(result.value)) {
        missions.push(result.value);
        continue;
      }
      await this.backupCorruptFile(target);
    }
    return missions.sort((a, b) => a.id.localeCompare(b.id));
  }

  async readMission(id: string): Promise<MissionFile | undefined> {
    if (!MISSION_ID_PATTERN.test(id)) throw new Error(`invalid mission id: ${id}`);
    return this.readValidatedFile(join(this.paths.missions, `${id}.json`), isValidMissionShape);
  }

  private async readValidatedFile<T>(target: string, isValid: (value: unknown) => value is T): Promise<T | undefined> {
    const result = await readJsonFile(target);
    if (result.kind === "missing") return undefined;
    if (result.kind === "ok" && isValid(result.value)) return result.value;
    await this.backupCorruptFile(target);
    return undefined;
  }

  private async backupCorruptFile(target: string): Promise<{ backup?: string; error?: unknown }> {
    const stamp = new Date(this.now()).toISOString().replaceAll(":", "-").replaceAll(".", "-");
    for (let suffix = 0; suffix < 1_000; suffix += 1) {
      const backup = suffix === 0 ? `${target}.corrupt-${stamp}` : `${target}.corrupt-${stamp}-${suffix}`;
      try {
        await stat(backup);
        continue;
      } catch (error) {
        if (!isErrno(error, "ENOENT")) return { error };
      }
      try {
        await this.backupFile(target, backup);
        return { backup };
      } catch (error) {
        return { error };
      }
    }
    return { error: new Error("no available backup name") };
  }

  private async appendLogBestEffort(event: Record<string, unknown>, heldLock: boolean): Promise<void> {
    try {
      if (heldLock) await this.appendLogUnlocked(event);
      else await this.appendLog(event);
    } catch {
      // Best-effort diagnostics; recovery still succeeds.
    }
  }

  isTerminalMission(status: string): boolean {
    return TERMINAL_MISSION_STATUSES.has(status);
  }

  private async commsDirExists(): Promise<boolean> {
    try {
      return (await stat(this.paths.comms)).isDirectory();
    } catch (error) {
      if (isErrno(error, "ENOENT")) return false;
      throw error;
    }
  }

  private async markerFileExists(path: string): Promise<boolean> {
    try {
      return (await stat(path)).isFile();
    } catch (error) {
      if (isErrno(error, "ENOENT")) return false;
      return false;
    }
  }

  private async markerDirectoryExists(path: string): Promise<boolean> {
    try {
      return (await stat(path)).isDirectory();
    } catch (error) {
      if (isErrno(error, "ENOENT")) return false;
      return false;
    }
  }

  private async directoryHasMarker(directory: string, matches: (name: string) => boolean): Promise<boolean> {
    try {
      const names = await readdir(directory);
      for (const name of names) {
        if (matches(name) && await this.markerFileExists(join(directory, name))) return true;
      }
      return false;
    } catch (error) {
      if (isErrno(error, "ENOENT")) return false;
      return false;
    }
  }

  private async hasOurEvidence(): Promise<boolean> {
    if (await this.markerFileExists(this.paths.log) || await this.markerFileExists(this.paths.lock)) return true;
    for (const directory of [this.paths.missions, this.paths.reviews, this.paths.inbox, this.paths.findings]) {
      if (await this.directoryHasMarker(directory, (name) => name.endsWith(".json"))) return true;
    }
    return false;
  }

  private async isForeignDirectory(): Promise<boolean> {
    if (await this.hasOurEvidence()) return false;
    if (
      await this.markerFileExists(join(this.paths.comms, "MISSIONS.md")) ||
      await this.markerFileExists(join(this.paths.comms, "log", "activity.log")) ||
      await this.markerFileExists(`${this.paths.state}.lock`) ||
      await this.markerDirectoryExists(join(this.canonical, ".tower", "worktrees"))
    ) return true;
    if (await this.directoryHasMarker(this.paths.missions, (name) => name.endsWith(".md"))) return true;
    if (await this.directoryHasMarker(this.paths.reviews, (name) => name.startsWith("review-") && name.endsWith(".md"))) return true;
    if (await this.directoryHasMarker(this.paths.inbox, (name) => name.endsWith(".md"))) return true;
    return this.directoryHasMarker(this.paths.findings, (name) => name.endsWith(".md"));
  }

  private async appendLogUnlocked(event: Record<string, unknown>): Promise<void> {
    const line = JSON.stringify({ at: new Date(this.now()).toISOString(), ...event });
    await appendFile(this.paths.log, `${line}\n`, "utf8");
  }

  private lockPollDelay(): number {
    return 10 + Math.floor(Math.random() * 20);
  }

  private async readLockHolderPid(): Promise<number | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.paths.lock, "utf8")) as unknown;
      if (!isPlainObject(parsed)) return undefined;
      const pid = parsed.pid;
      return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
      return undefined;
    }
  }

  private async attemptReap(): Promise<"retry" | "wait"> {
    const reapPath = `${this.paths.lock}.reap`;
    let reapHandle: FileHandle | undefined;
    let reapOwned = false;
    try {
      try {
        reapHandle = await this.openLockFile(reapPath, "wx");
        reapOwned = true;
      } catch (error) {
        if (!isErrno(error, "EEXIST")) return "wait";
        try {
          const info = await stat(reapPath);
          if (this.now() - info.mtimeMs > this.staleLockMs) {
            await unlink(reapPath);
            return "retry";
          }
        } catch (statError) {
          if (isErrno(statError, "ENOENT")) return "retry";
        }
        return "wait";
      }

      try {
        await reapHandle.writeFile(JSON.stringify({ pid: process.pid, at: this.now() }));
      } catch {
        return "wait";
      } finally {
        await reapHandle.close().catch(() => undefined);
        reapHandle = undefined;
      }

      // Re-read the lock under the reap claim before removing it.
      const holder = await this.readLockHolderPid();
      let reclaimable = false;
      if (holder !== undefined) {
        if (holder === process.pid || this.isPidAlive(holder)) return "wait";
        reclaimable = true;
      } else {
        try {
          const info = await stat(this.paths.lock);
          if (this.now() - info.mtimeMs > this.staleLockMs) reclaimable = true;
        } catch (statError) {
          if (isErrno(statError, "ENOENT")) return "retry";
          return "wait";
        }
      }
      if (!reclaimable) return "wait";

      try {
        await this.removeLockFile(this.paths.lock);
      } catch (removeError) {
        if (isErrno(removeError, "ENOENT")) return "retry";
        return "wait";
      }
      return "retry";
    } finally {
      if (reapHandle) await reapHandle.close().catch(() => undefined);
      if (reapOwned) await unlink(reapPath).catch(() => undefined);
    }
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    const started = this.now();
    const elapsed = () => this.now() - started;
    const remaining = () => this.lockTimeoutMs - elapsed();
    const timeoutError = () => new Error(`tower-lock-timeout: ${this.paths.lock}`);
    const wait = async () => {
      if (elapsed() > this.lockTimeoutMs) throw timeoutError();
      await sleep(Math.min(this.lockPollDelay(), Math.max(0, remaining())));
    };

    for (;;) {
      if (elapsed() > this.lockTimeoutMs) throw timeoutError();

      let handle: FileHandle | undefined;
      let openAttempt = 0;
      for (;;) {
        if (openAttempt > 0 && remaining() <= 0) throw timeoutError();
        try {
          handle = await this.openLockFile(this.paths.lock, "wx");
          break;
        } catch (error) {
          if (!shouldRetryLockOpen(error, this.platform, openAttempt)) {
            if (isErrno(error, "EEXIST")) break;
            throw error;
          }
          openAttempt += 1;
          const left = remaining();
          if (left <= 0) throw timeoutError();
          await sleep(Math.min(this.lockPollDelay(), left));
        }
      }

      if (handle) {
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, at: this.now() }));
        } finally {
          await handle.close().catch(() => undefined);
        }
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          await this.removeLockFile(this.paths.lock).catch(() => undefined);
        };
      }

      const holder = await this.readLockHolderPid();
      let reclaimable = false;
      if (holder !== undefined) {
        reclaimable = holder !== process.pid && !this.isPidAlive(holder);
      } else {
        try {
          const info = await stat(this.paths.lock);
          if (this.now() - info.mtimeMs > this.staleLockMs) reclaimable = true;
        } catch (statError) {
          if (isErrno(statError, "ENOENT")) continue;
          throw statError;
        }
      }

      if (reclaimable) {
        const outcome = await this.attemptReap();
        if (outcome === "retry") continue;
      }
      await wait();
    }
  }
}
