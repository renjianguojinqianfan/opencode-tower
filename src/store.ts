import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, readdir, rename, stat, truncate, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { TowerRole } from "./roles";

export type TowerModeState = "on" | "off";

export interface RosterEntry {
  role: TowerRole;
  mission: string | null;
  status: "active" | "released";
  lifecycle?: "idle-without-complete" | "idle-without-review" | "execution-failed" | "execution-interrupted" | "paused" | "mission-abandoned";
  lifecycleAt?: string;
  lifecycleDetail?: string;
  [key: string]: unknown;
}

export interface FinalReviewRecord {
  target: string;
  targetTip: string;
  integrationTip: string;
  status: "pending" | "clean" | "hold";
  summary?: string;
  findings: string[];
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
  findings: string[];
  worktree?: string | null;
  summary?: string;
  requestedAt?: string;
  completedAt?: string;
  retryCount?: number;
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
  log: string;
  lock: string;
}

const TERMINAL_MISSION_STATUSES = new Set(["merged", "abandoned"]);
export const MISSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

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
  return isPlainObject(value);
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
}

export class TowerStore {
  private readonly now: () => number;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private lockDepth = 0;

  constructor(
    readonly canonical: string,
    options: TowerStoreOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    this.staleLockMs = options.staleLockMs ?? 30_000;
  }

  get paths(): TowerPaths {
    const comms = join(this.canonical, ".tower", "comms");
    return {
      comms,
      state: join(comms, "state.json"),
      missions: join(comms, "missions"),
      reviews: join(comms, "reviews"),
      log: join(comms, "log.jsonl"),
      lock: join(comms, "lock"),
    };
  }

  async readState(): Promise<TowerState | undefined> {
    const result = await readJsonFile(this.paths.state);
    if (result.kind === "ok" && isValidStateShape(result.value)) {
      const state = result.value;
      state.missions ??= [];
      state.roster ??= {};
      state.reviews ??= {};
      return state;
    }

    if (result.kind === "missing") {
      if (!(await this.commsDirExists())) return undefined;
      const missions = await this.listMissions();
      return {
        ...emptyState(),
        missions: missions.map((mission) => mission.id),
        recoveredAt: new Date(this.now()).toISOString(),
      };
    }

    const backupPath = await this.backupCorruptFile(this.paths.state);
    const backup = backupPath ? basename(backupPath) : undefined;
    await this.appendLogBestEffort({ type: "state-corrupt", backup });
    const missions = await this.listMissions();
    return {
      ...emptyState(),
      missions: missions.map((mission) => mission.id),
      recoveredAt: new Date(this.now()).toISOString(),
      recoveredFrom: "corrupt",
      ...(backup ? { recoveredBackup: backup } : {}),
    };
  }

  async updateState(
    mutate: (state: TowerState) => void | Promise<void>,
    event?: Record<string, unknown>,
  ): Promise<TowerState> {
    const hadCommsDir = await this.commsDirExists();
    await mkdir(this.paths.comms, { recursive: true });
    const release = await this.acquireLock();

    try {
      const state = (hadCommsDir ? await this.readState() : undefined) ?? emptyState();
      await mutate(state);
      await writeJsonAtomic(this.paths.state, state);
      if (event) await this.appendLogUnlocked(event);
      return state;
    } finally {
      await release();
    }
  }

  async appendLog(event: Record<string, unknown>): Promise<void> {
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
    const hadCommsDir = await this.commsDirExists();
    await mkdir(this.paths.comms, { recursive: true });
    const release = await this.acquireLock();

    try {
      const state = (hadCommsDir ? await this.readState() : undefined) ?? emptyState();
      const previousState = structuredClone(state);
      const previousMissions = new Map<string, MissionFile | undefined>();
      const previousReviews = new Map<string, ReviewFile | undefined>();
      const logExisted = await stat(this.paths.log).then(() => true, (error) => {
        if (isErrno(error, "ENOENT")) return false;
        throw error;
      });
      const logSize = logExisted ? (await stat(this.paths.log)).size : 0;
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
        for (const [id, previous] of previousMissions) {
          const target = join(this.paths.missions, `${id}.json`);
          if (previous) await writeJsonAtomic(target, previous).catch(() => undefined);
          else await unlink(target).catch(() => undefined);
        }
        for (const [id, previous] of previousReviews) {
          const target = join(this.paths.reviews, `${id}.json`);
          if (previous) await writeJsonAtomic(target, previous).catch(() => undefined);
          else await unlink(target).catch(() => undefined);
        }
        await writeJsonAtomic(this.paths.state, previousState).catch(() => undefined);
        if (logExisted) await truncate(this.paths.log, logSize).catch(() => undefined);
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

  async listMissions(): Promise<MissionFile[]> {
    let names: string[];
    try {
      names = await readdir(this.paths.missions);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return [];
      throw error;
    }

    const missions: MissionFile[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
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

  private async backupCorruptFile(target: string): Promise<string | undefined> {
    const stamp = new Date(this.now()).toISOString().replaceAll(":", "-").replaceAll(".", "-");
    for (let suffix = 0; suffix < 1_000; suffix += 1) {
      const backup = suffix === 0 ? `${target}.corrupt-${stamp}` : `${target}.corrupt-${stamp}-${suffix}`;
      try {
        await stat(backup);
        continue;
      } catch (error) {
        if (!isErrno(error, "ENOENT")) return undefined;
      }
      try {
        await rename(target, backup);
        return backup;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private async appendLogBestEffort(event: Record<string, unknown>): Promise<void> {
    try {
      if (this.lockDepth > 0) await this.appendLogUnlocked(event);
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

  private async appendLogUnlocked(event: Record<string, unknown>): Promise<void> {
    const line = JSON.stringify({ at: new Date(this.now()).toISOString(), ...event });
    await appendFile(this.paths.log, `${line}\n`, "utf8");
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    const started = Date.now();
    for (;;) {
      try {
        const handle = await open(this.paths.lock, "wx");
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: this.now() }));
        await handle.close();

        this.lockDepth += 1;
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          this.lockDepth = Math.max(0, this.lockDepth - 1);
          await unlink(this.paths.lock).catch(() => undefined);
        };
      } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;

        try {
          const info = await stat(this.paths.lock);
          if (this.now() - info.mtimeMs > this.staleLockMs) {
            await unlink(this.paths.lock).catch(() => undefined);
            continue;
          }
        } catch (statError) {
          if (isErrno(statError, "ENOENT")) continue;
          throw statError;
        }

        if (this.now() - started > this.lockTimeoutMs) {
          throw new Error(`tower-lock-timeout: ${this.paths.lock}`);
        }
        await sleep(10 + Math.floor(Math.random() * 20));
      }
    }
  }
}
