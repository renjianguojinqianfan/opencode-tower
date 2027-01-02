import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitPort } from "../src/git";
import {
  createMissionService,
  type MissionService,
  type PermissionRule,
  type SessionPort,
  type WorktreePort,
} from "../src/mission";
import { TowerStore } from "../src/store";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

class AdvanceGit implements GitPort {
  readonly branches = new Set(["main"]);
  readonly current = new Map<string, string>();
  readonly heads = new Map<string, string>([["main", "base-tip"]]);
  readonly branchHeads = new Map<string, string>();
  readonly commits = new Set<string>();
  mergeError: Error | null = null;

  async currentBranch(cwd = "canonical"): Promise<string | null> {
    return this.current.get(cwd) ?? "main";
  }
  async branchExists(name: string): Promise<boolean> {
    return this.branches.has(name);
  }
  async branchTip(name: string): Promise<string> {
    return name === "main" ? this.heads.get("main")! : this.branchHeads.get(name) ?? `tip:${name}`;
  }
  async head(cwd: string): Promise<string> {
    return this.heads.get(cwd) ?? `tip:${cwd}`;
  }
  async isClean(): Promise<boolean> {
    return true;
  }
  async isAncestor(): Promise<boolean> {
    return true;
  }
  async hasCommitsSince(_base: string, cwd: string): Promise<boolean> {
    return this.commits.has(cwd);
  }
  async changedFiles(): Promise<string[]> {
    return [];
  }
  async dirtyFiles(): Promise<string[]> {
    return [];
  }
  async switchNewBranch(cwd: string, branch: string): Promise<void> {
    this.branches.add(branch);
    this.current.set(cwd, branch);
    this.heads.set(cwd, `tip:${branch}`);
  }
  async isRegisteredWorktree(): Promise<boolean> {
    return true;
  }
  async mergeNoFf(_cwd: string, branch: string): Promise<void> {
    if (this.mergeError) throw this.mergeError;
    this.heads.set("main", `merged:${branch}`);
  }
  async abortMerge(): Promise<void> {}
  async rebase(): Promise<void> {}
  async abortRebase(): Promise<void> {}
}

class AdvanceWorktrees implements WorktreePort {
  readonly created: string[] = [];
  constructor(
    private readonly root: string,
    private readonly git: AdvanceGit,
  ) {}
  async create(input: { name: string; ref: string }): Promise<{ directory: string }> {
    const directory = join(this.root, "worktrees", input.name);
    this.created.push(directory);
    this.git.heads.set(directory, input.ref);
    return { directory };
  }
  async refresh(): Promise<void> {}
  async list(): Promise<Array<{ directory: string }>> {
    return this.created.map((directory) => ({ directory }));
  }
  async remove(): Promise<void> {}
}

class AdvanceSessions implements SessionPort {
  readonly created: Array<{ sessionID: string; title: string; permissions: PermissionRule[] }> = [];
  readonly prompts: Array<{ sessionID: string; text: string; delivery?: "steer" | "queue" }> = [];
  private count = 0;

  async create(input: {
    agent: string;
    directory: string;
    title: string;
    permissions: PermissionRule[];
  }): Promise<string> {
    const sessionID = `ses_${++this.count}`;
    this.created.push({ sessionID, title: input.title, permissions: input.permissions });
    return sessionID;
  }
  async prompt(input: { sessionID: string; text: string; delivery?: "steer" | "queue" }): Promise<void> {
    this.prompts.push(input);
  }
  async interrupt(): Promise<void> {}
  async inspect(): Promise<{ running: boolean }> {
    return { running: false };
  }
}

async function harness(autoSpawn = false, ticketGraph = true, maxRunning?: number) {
  const dir = await mkdtemp(join(tmpdir(), "tower auto advance "));
  dirs.push(dir);
  const store = new TowerStore(dir);
  await store.updateState((state) => {
    state.mode = "on";
    state.base = "main";
    state.ownerSessionID = "ses_tower";
    state.roster.ses_tower = { role: "tower", mission: null, status: "active" };
  });
  const git = new AdvanceGit();
  const worktree = new AdvanceWorktrees(dir, git);
  const sessions = new AdvanceSessions();
  const notifications: string[] = [];
  const service = createMissionService({
    store,
    git,
    worktree,
    sessions,
    notifyTower: async (text) => {
      notifications.push(text);
    },
    ticketGraph,
    autoSpawn,
    ...(maxRunning !== undefined ? { maxRunning } : {}),
  });
  return { store, git, worktree, sessions, notifications, service };
}

const ITEMS = [
  { id: "alpha", title: "Alpha", acceptance: ["alpha works"], scope: ["src/alpha.ts"] },
  { id: "beta", title: "Beta", deps: ["alpha"], acceptance: ["beta works"], scope: ["src/beta.ts"] },
  { id: "independent", title: "Independent", acceptance: ["independent works"], scope: ["src/independent.ts"] },
];

async function plan(service: MissionService, items = ITEMS) {
  const result = await service.planItems({ items, apply: true });
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
}

async function completeAndReview(service: MissionService, git: AdvanceGit, missionID: string) {
  const spawned = await service.spawn({ missionID });
  if (!spawned.ok || !spawned.data) throw new Error(`${spawned.ok ? "no-data" : spawned.reason}`);
  git.commits.add(spawned.data.worktree);
  git.heads.set(spawned.data.worktree, `${missionID}-tip`);
  git.branchHeads.set(spawned.data.mission.branch, `${missionID}-tip`);
  git.branches.add(spawned.data.mission.branch);
  const completed = await service.complete({
    sessionID: spawned.data.sessionID,
    missionID,
    summary: "done",
    tasksDone: ["t1"],
  });
  if (!completed.ok) throw new Error(`${completed.reason}: ${completed.message}`);
  const requested = await service.requestReview({ missionID });
  if (!requested.ok || !requested.data) throw new Error(`${requested.ok ? "no-data" : requested.reason}`);
  const reviewed = await service.review({
    sessionID: requested.data.sessionID,
    missionID,
    status: "clean",
    summary: "clean",
  });
  if (!reviewed.ok) throw new Error(`${reviewed.reason}: ${reviewed.message}`);
}

describe("ticket graph merge auto-advance", () => {
  test("successful merge returns newly ready IDs and titles but autoSpawn false only notifies", async () => {
    const { service, git, sessions, notifications } = await harness(false);
    await plan(service);
    await completeAndReview(service, git, "alpha");
    const workersBefore = sessions.created.filter((entry) => entry.title.startsWith("Tower alpha")).length;

    const merged = await service.merge({ missionID: "alpha" });

    expect(merged.ok).toBe(true);
    if (!merged.ok || !merged.data || !("newlyReady" in merged.data)) throw new Error("expected merge data with newlyReady");
    expect(merged.data.newlyReady).toEqual([{ id: "beta", title: "Beta", wave: 2 }]);
    expect(merged.data.spawned).toEqual([]);
    expect(sessions.created.filter((entry) => entry.title.startsWith("Tower beta"))).toHaveLength(0);
    expect(sessions.created.filter((entry) => entry.title.startsWith("Tower alpha"))).toHaveLength(workersBefore);
    expect(notifications.some((text) => text.includes("beta") && text.includes("Beta") && text.includes("frontier"))).toBe(true);
    const status = await service.status();
    expect(status.ok).toBe(true);
    if (!status.ok || !status.data) throw new Error("expected successful result with data");
    expect(status.data).toMatchObject({ frontier: ["beta", "independent"], nextWave: 1 });
    expect((status.data as { missions: Array<{ id: string; wave: number }> }).missions.find((mission) => mission.id === "beta")?.wave).toBe(2);
  });

  test("autoSpawn true starts only newly unlocked missions, not an unrelated ready mission", async () => {
    const { service, git, sessions } = await harness(true);
    await plan(service);
    await completeAndReview(service, git, "alpha");

    const merged = await service.merge({ missionID: "alpha" });

    expect(merged.ok).toBe(true);
    if (!merged.ok || !merged.data || !("newlyReady" in merged.data)) throw new Error("expected merge data with newlyReady");
    expect(merged.data.newlyReady).toEqual([{ id: "beta", title: "Beta", wave: 2 }]);
    expect(merged.data.spawned.map((entry) => entry.missionID)).toEqual(["beta"]);
    expect(sessions.created.filter((entry) => entry.title.startsWith("Tower beta"))).toHaveLength(1);
    expect(sessions.created.filter((entry) => entry.title.startsWith("Tower independent"))).toHaveLength(0);
  });

  test("auto-advance reports scope-busy and does not spawn the conflicting dependent", async () => {
    const { service, git, sessions } = await harness(true);
    await plan(service, [
      ITEMS[0]!,
      { id: "beta", title: "Beta", deps: ["alpha"], acceptance: ["beta works"], scope: ["src/shared/beta.ts"] },
      { id: "busy", title: "Busy", acceptance: ["busy works"], scope: ["src/shared/"] },
    ]);
    expect((await service.spawn({ missionID: "busy" })).ok).toBe(true);
    await completeAndReview(service, git, "alpha");

    const merged = await service.merge({ missionID: "alpha" });

    expect(merged.ok).toBe(true);
    if (!merged.ok || !merged.data || !("newlyReady" in merged.data)) throw new Error("expected merge data with newlyReady");
    expect(merged.data.newlyReady.map((entry) => entry.id)).toEqual(["beta"]);
    expect(merged.data.spawned).toEqual([]);
    expect(merged.data.skipped).toEqual([{ missionID: "beta", reason: "scope-busy" }]);
    expect(sessions.created.filter((entry) => entry.title.startsWith("Tower beta"))).toHaveLength(0);
  });

  test("autoSpawn skips newly ready missions when maxRunning is reached", async () => {
    const { service, git, sessions } = await harness(true, true, 1);
    await plan(service);
    await completeAndReview(service, git, "alpha");
    expect((await service.spawn({ missionID: "independent" })).ok).toBe(true);
    const sessionsBefore = sessions.created.length;

    const merged = await service.merge({ missionID: "alpha" });

    expect(merged.ok).toBe(true);
    if (!merged.ok || !merged.data || !("newlyReady" in merged.data)) throw new Error("expected merge data with newlyReady");
    expect(merged.data.newlyReady.map((entry) => entry.id)).toEqual(["beta"]);
    expect(merged.data.spawned).toEqual([]);
    expect(merged.data.skipped).toEqual([{ missionID: "beta", reason: "max-running" }]);
    expect(sessions.created).toHaveLength(sessionsBefore);
  });

  test("ticketGraph false advance computes newlyReady and notifies without auto-spawning even when autoSpawn true", async () => {
    const { service, git, sessions, notifications } = await harness(true, false);
    const planned = await service.plan({
      missions: [
        { id: "alpha", title: "Alpha", scope: ["src/alpha.ts"] },
        { id: "beta", title: "Beta", deps: ["alpha"], scope: ["src/beta.ts"] },
      ],
    });
    if (!planned.ok) throw new Error(planned.message);
    await completeAndReview(service, git, "alpha");

    const merged = await service.merge({ missionID: "alpha" });

    expect(merged.ok).toBe(true);
    if (!merged.ok || !merged.data || !("newlyReady" in merged.data)) throw new Error("expected merge data with newlyReady");
    expect(merged.data.newlyReady).toEqual([{ id: "beta", title: "Beta", wave: 2 }]);
    expect(merged.data.spawned).toEqual([]);
    expect(sessions.created.some((entry) => entry.title.startsWith("Tower beta"))).toBe(false);
    expect(
      notifications.some((text) => text.includes("beta") && text.includes("ticket-graph") && text.includes("autoSpawn")),
    ).toBe(true);
  });

  test("a failed merge gate never advances or spawns", async () => {
    const { service, git, sessions, notifications } = await harness(true);
    await plan(service);
    const spawned = await service.spawn({ missionID: "alpha" });
    if (!spawned.ok || !spawned.data) throw new Error("spawn failed");
    git.commits.add(spawned.data.worktree);
    git.heads.set(spawned.data.worktree, "alpha-tip");
    git.branchHeads.set(spawned.data.mission.branch, "alpha-tip");
    git.branches.add(spawned.data.mission.branch);
    await service.complete({ sessionID: spawned.data.sessionID, missionID: "alpha", summary: "done", tasksDone: ["t1"] });
    const sessionsBefore = sessions.created.length;

    const merged = await service.merge({ missionID: "alpha" });

    expect(merged.ok).toBe(false);
    if (merged.ok) throw new Error("expected failed result");
    expect(merged.reason).toBe("no-review");
    expect(sessions.created).toHaveLength(sessionsBefore);
    expect(notifications.some((text) => text.includes("frontier"))).toBe(false);
  });

  test("a merge conflict aborts and never advances", async () => {
    const { service, git, sessions } = await harness(true);
    await plan(service);
    await completeAndReview(service, git, "alpha");
    git.mergeError = new Error("deliberate conflict");
    const sessionsBefore = sessions.created.length;

    const merged = await service.merge({ missionID: "alpha" });

    expect(merged.ok).toBe(false);
    if (merged.ok) throw new Error("expected failed result");
    expect(merged.reason).toBe("merge-conflict");
    expect(sessions.created).toHaveLength(sessionsBefore);
    expect((await service.status()).ok).toBe(true);
  });

  test("repeated merge cannot duplicate the new worker, branch, or worktree", async () => {
    const { service, git, sessions, worktree } = await harness(true);
    await plan(service);
    await completeAndReview(service, git, "alpha");
    const first = await service.merge({ missionID: "alpha" });
    expect(first.ok).toBe(true);
    const sessionsBefore = sessions.created.length;
    const branchesBefore = git.branches.size;
    const worktreesBefore = worktree.created.length;

    const repeated = await service.merge({ missionID: "alpha" });

    expect(repeated.ok).toBe(false);
    if (repeated.ok) throw new Error("expected failed result");
    expect(repeated.reason).toBe("not-completed");
    expect(sessions.created).toHaveLength(sessionsBefore);
    expect(git.branches.size).toBe(branchesBefore);
    expect(worktree.created).toHaveLength(worktreesBefore);
  });

  test("default build mode reports newlyReady on merge but never auto-spawns", async () => {
    const { service, git, sessions, notifications } = await harness(true, false);
    const planned = await service.plan({
      missions: [
        { id: "alpha", title: "Alpha", scope: ["src/alpha.ts"], deps: [], tasks: ["alpha works"] },
        { id: "beta", title: "Beta", scope: ["src/beta.ts"], deps: ["alpha"], tasks: ["beta works"] },
      ],
    });
    if (!planned.ok) throw new Error(`${planned.reason}: ${planned.message}`);
    await completeAndReview(service, git, "alpha");

    const merged = await service.merge({ missionID: "alpha" });

    expect(merged.ok).toBe(true);
    if (!merged.ok || !merged.data || !("newlyReady" in merged.data)) throw new Error("expected merge data with newlyReady");
    expect(merged.data.newlyReady.map((entry) => entry.id)).toEqual(["beta"]);
    expect(merged.data.spawned).toEqual([]);
    expect(sessions.created.filter((entry) => entry.title.startsWith("Tower beta"))).toHaveLength(0);
    expect(notifications.some((text) => text.includes("frontier") && text.includes("ticket-graph"))).toBe(true);
  });
});
