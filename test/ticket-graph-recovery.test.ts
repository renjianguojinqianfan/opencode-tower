import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitPort } from "../src/git";
import {
  createMissionService,
  type Mission,
  type MissionService,
  type PermissionRule,
  type SessionPort,
  type WorktreePort,
} from "../src/mission";
import { createTowerMode } from "../src/mode";
import { TowerStore } from "../src/store";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

class RecoveryGit implements GitPort {
  readonly branches = new Set(["main"]);
  readonly current = new Map<string, string>();
  readonly heads = new Map<string, string>();
  readonly missing = new Set<string>();

  async currentBranch(cwd = "canonical"): Promise<string> { return this.current.get(cwd) ?? "main"; }
  async branchExists(name: string): Promise<boolean> { return this.branches.has(name); }
  async branchTip(name: string): Promise<string> { return `tip:${name}`; }
  async head(cwd: string): Promise<string> { return this.heads.get(cwd) ?? `tip:${cwd}`; }
  async isClean(): Promise<boolean> { return true; }
  async isAncestor(): Promise<boolean> { return true; }
  async hasCommitsSince(): Promise<boolean> { return true; }
  async changedFiles(): Promise<string[]> { return []; }
  async dirtyFiles(): Promise<string[]> { return []; }
  async switchNewBranch(cwd: string, branch: string): Promise<void> {
    this.branches.add(branch);
    this.current.set(cwd, branch);
    this.heads.set(cwd, `tip:${branch}`);
  }
  async isRegisteredWorktree(cwd?: string): Promise<boolean> { return cwd ? !this.missing.has(cwd) : true; }
  async mergeNoFf(): Promise<void> {}
  async abortMerge(): Promise<void> {}
  async rebase(): Promise<void> {}
  async abortRebase(): Promise<void> {}
}

class RecoveryWorktrees implements WorktreePort {
  readonly created: Array<{ name: string; ref: string; directory: string }> = [];
  readonly removed: string[] = [];

  constructor(
    private readonly root: string,
    private readonly git: RecoveryGit,
  ) {}

  async create(input: { name: string; ref: string }): Promise<{ directory: string }> {
    const directory = join(this.root, ".worktrees with spaces", input.name);
    this.created.push({ ...input, directory });
    this.git.heads.set(directory, input.ref);
    return { directory };
  }

  async list(): Promise<Array<{ directory: string }>> {
    return this.created
      .filter((entry) => !this.removed.includes(entry.directory))
      .map((entry) => ({ directory: entry.directory }));
  }

  async refresh(): Promise<void> {}

  async remove(input: { directory: string; force: boolean }): Promise<void> {
    this.removed.push(input.directory);
  }
}

class RecoverySessions implements SessionPort {
  readonly created: Array<{ id: string; directory: string; permissions: PermissionRule[] }> = [];
  readonly prompts: Array<{ sessionID: string; text: string; delivery?: "steer" | "queue" }> = [];
  readonly interrupted: string[] = [];
  readonly live = new Map<string, boolean>();
  private count = 0;

  async create(input: {
    agent: string;
    directory: string;
    title: string;
    permissions: PermissionRule[];
  }): Promise<string> {
    this.count += 1;
    const id = `ses_${this.count}`;
    this.created.push({ id, directory: input.directory, permissions: input.permissions });
    return id;
  }

  async prompt(input: { sessionID: string; text: string; delivery?: "steer" | "queue" }): Promise<void> {
    this.prompts.push(input);
  }

  async interrupt(sessionID: string): Promise<void> {
    this.interrupted.push(sessionID);
  }

  async inspect(sessionID: string): Promise<{ running: boolean }> {
    return { running: this.live.get(sessionID) ?? false };
  }
}

async function harness(reviewerTimeoutMs = 1_000) {
  const dir = await mkdtemp(join(tmpdir(), "tower recovery "));
  dirs.push(dir);
  const store = new TowerStore(dir);
  await store.updateState((state) => {
    state.mode = "on";
    state.base = "main";
    state.ownerSessionID = "ses_tower";
    state.roster.ses_tower = { role: "tower", mission: null, status: "active" };
  });
  const git = new RecoveryGit();
  const worktree = new RecoveryWorktrees(dir, git);
  const sessions = new RecoverySessions();
  const active = new Set<string>();
  const notifications: string[] = [];
  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  const service = createMissionService({
    store,
    git,
    worktree,
    sessions,
    notifyTower: async (text) => { notifications.push(text); },
    now: () => new Date(clock),
    reviewerTimeoutMs,
  });
  const mode = createTowerMode({
    store,
    git,
    isSessionActive: async (sessionID) => active.has(sessionID),
  });
  return {
    dir,
    store,
    git,
    worktree,
    sessions,
    active,
    notifications,
    service,
    mode,
    setNow: (value: number) => { clock = value; },
  };
}

async function spawn(service: MissionService): Promise<{ mission: Mission; sessionID: string; worktree: string }> {
  const planned = await service.plan({
    missions: [{ id: "alpha", title: "Alpha", scope: ["src\\alpha.ts"], tasks: ["implement alpha"] }],
  });
  if (!planned.ok) throw new Error(planned.message);
  const result = await service.spawn({ missionID: "alpha" });
  if (!result.ok) throw new Error(result.message);
  return { mission: result.data!.mission, sessionID: result.data!.sessionID, worktree: result.data!.worktree };
}

async function complete(service: MissionService, sessionID: string): Promise<void> {
  const result = await service.complete({
    missionID: "alpha",
    sessionID,
    summary: "alpha implemented",
    tasksDone: ["t1"],
  });
  if (!result.ok) throw new Error(result.message);
}

async function logText(store: TowerStore): Promise<string> {
  return readFile(store.paths.log, "utf8");
}

describe("ticket graph recovery controls", () => {
  test("abandon is terminal, keeps branch and worktree, writes audit, and permits tower off", async () => {
    const { store, git, worktree, sessions, service, mode, notifications } = await harness();
    const planned = await service.plan({
      missions: [{ id: "alpha", title: "Alpha", scope: ["src\\alpha.ts"], tasks: ["implement alpha"] }],
    });
    if (!planned.ok) throw new Error(planned.message);
    const invalidPause = await service.mission({ missionID: "alpha", action: "pause" });
    expect(invalidPause.ok).toBe(false);
    if (invalidPause.ok) throw new Error("expected failed result");
    expect(invalidPause.reason).toBe("invalid-transition");
    const spawned = await service.spawn({ missionID: "alpha" });
    if (!spawned.ok) throw new Error(spawned.message);
    const worker = { mission: spawned.data!.mission, sessionID: spawned.data!.sessionID, worktree: spawned.data!.worktree };

    const abandoned = await service.mission({ missionID: "alpha", action: "abandon" });

    expect(abandoned.ok).toBe(true);
    expect(await store.readMission("alpha")).toMatchObject({ status: "abandoned", branch: worker.mission.branch, worktree: worker.worktree });
    expect(git.branches.has(worker.mission.branch)).toBe(true);
    expect(worktree.removed).toEqual([]);
    expect((await store.readState())!.roster[worker.sessionID]).toMatchObject({ status: "released", lifecycle: "mission-abandoned" });
    expect(sessions.interrupted).toContain(worker.sessionID);
    expect((await logText(store)).trim().split("\n").map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ type: "mission-abandoned", missionID: "alpha" }),
    );
    expect(notifications.at(-1)).toContain("alpha");

    const repeated = await service.mission({ missionID: "alpha", action: "abandon" });
    expect(repeated.ok).toBe(false);
    if (repeated.ok) throw new Error("expected failed result");
    expect(repeated.reason).toBe("terminal-mission");
    const off = await mode.disable({ sessionID: "ses_tower" });
    expect(off.ok).toBe(true);
    expect((await store.readState())!.mode).toBe("off");
  });

  test("a live worker still blocks tower off with a stable reason", async () => {
    const { active, service, mode } = await harness();
    const worker = await spawn(service);
    active.add(worker.sessionID);

    const result = await mode.disable({ sessionID: "ses_tower" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failed result");
    expect(result.reason).toBe("worker-live");
  });

  test("pause and resume explicitly move state and reuse the same worker, branch, and worktree", async () => {
    const { store, worktree, sessions, service } = await harness();
    const worker = await spawn(service);

    const paused = await service.mission({ missionID: "alpha", action: "pause" });

    expect(paused.ok).toBe(true);
    expect(await store.readMission("alpha")).toMatchObject({ status: "paused", owner: worker.sessionID, branch: worker.mission.branch, worktree: worker.worktree });
    expect((await store.readState())!.roster[worker.sessionID]).toMatchObject({ status: "released", lifecycle: "paused" });
    expect(sessions.interrupted).toContain(worker.sessionID);

    const resumed = await service.mission({ missionID: "alpha", action: "resume" });

    expect(resumed.ok).toBe(true);
    expect(await store.readMission("alpha")).toMatchObject({ status: "active", owner: worker.sessionID, branch: worker.mission.branch, worktree: worker.worktree });
    expect((await store.readState())!.roster[worker.sessionID]).toMatchObject({ status: "active" });
    expect((await store.readState())!.roster[worker.sessionID]!.lifecycle).toBeUndefined();
    expect(sessions.created).toHaveLength(1);
    expect(worktree.created).toHaveLength(1);
    expect(sessions.prompts.at(-1)).toMatchObject({ sessionID: worker.sessionID, delivery: "steer" });

    sessions.live.set(worker.sessionID, true);
    const invalidResume = await service.mission({ missionID: "alpha", action: "resume" });
    expect(invalidResume.ok).toBe(false);
    if (invalidResume.ok) throw new Error("expected failed result");
    expect(invalidResume.reason).toBe("worker-running");
  });

  test("a pending review can be retried only after timeout without creating another reviewer", async () => {
    const { store, worktree, sessions, service, setNow } = await harness(1_000);
    const worker = await spawn(service);
    await complete(service, worker.sessionID);
    const requested = await service.requestReview({ missionID: "alpha" });
    if (!requested.ok) throw new Error(requested.message);
    const reviewerID = requested.data!.sessionID;
    const requestedAt = requested.data!.review.requestedAt;
    const createdBefore = sessions.created.length;

    setNow(Date.parse(requestedAt!) + 999);
    const tooEarly = await service.mission({ missionID: "alpha", action: "retry-review" });
    expect(tooEarly.ok).toBe(false);
    if (tooEarly.ok) throw new Error("expected failed result");
    expect(tooEarly.reason).toBe("review-not-timed-out");

    setNow(Date.parse(requestedAt!) + 1_000);
    const retried = await service.mission({ missionID: "alpha", action: "retry-review" });

    expect(retried.ok).toBe(true);
    expect(sessions.created).toHaveLength(createdBefore);
    expect(worktree.created).toHaveLength(2);
    expect(sessions.interrupted).toContain(reviewerID);
    expect(sessions.prompts.at(-1)).toMatchObject({ sessionID: reviewerID, delivery: "steer" });
    expect(await store.readReview("alpha")).toMatchObject({
      reviewerSessionID: reviewerID,
      status: "pending",
      requestedAt: new Date(Date.parse(requestedAt!) + 1_000).toISOString(),
      retryCount: 1,
    });
    expect((await store.readState())!.roster[reviewerID]).toMatchObject({ role: "reviewer", mission: "alpha", status: "active" });
    expect(await logText(store)).toContain("review-retried");
  });

  test("resuming a dead worker re-dispatches the existing session and clears stale lifecycle", async () => {
    const { store, sessions, worktree, service } = await harness();
    const worker = await spawn(service);
    await service.lifecycle({ sessionID: worker.sessionID, state: "idle" });
    expect((await store.readState())!.roster[worker.sessionID]!.lifecycle).toBe("idle-without-complete");
    sessions.live.set(worker.sessionID, false);

    const resumed = await service.mission({ missionID: "alpha", action: "resume" });

    expect(resumed.ok).toBe(true);
    expect(sessions.created).toHaveLength(1);
    expect(worktree.created).toHaveLength(1);
    expect(await store.readMission("alpha")).toMatchObject({ owner: worker.sessionID, worktree: worker.worktree, branch: worker.mission.branch, status: "active" });
    expect((await store.readState())!.roster[worker.sessionID]!.lifecycle).toBeUndefined();
    expect(sessions.prompts.at(-1)).toMatchObject({ sessionID: worker.sessionID, delivery: "steer" });
  });

  test("abandoning a pending review holds it and retains both worker and review worktrees", async () => {
    const { store, worktree, service } = await harness();
    const worker = await spawn(service);
    await complete(service, worker.sessionID);
    const requested = await service.requestReview({ missionID: "alpha" });
    if (!requested.ok) throw new Error(requested.message);

    const abandoned = await service.mission({ missionID: "alpha", action: "abandon" });

    expect(abandoned.ok).toBe(true);
    expect(await store.readMission("alpha")).toMatchObject({ status: "abandoned" });
    expect(await store.readReview("alpha")).toMatchObject({ status: "hold", merge: "hold" });
    expect(worktree.removed).toEqual([]);
    expect(worktree.created).toHaveLength(2);
  });
});
