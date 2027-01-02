import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitPort } from "../src/git";
import {
  createMissionService,
  type MissionService,
  type SessionPort,
  type WorktreePort,
} from "../src/mission";
import { TowerStore } from "../src/store";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

class GraphGit implements GitPort {
  readonly branches = new Set(["main"]);
  readonly current = new Map<string, string>();
  readonly heads = new Map<string, string>([["main", "base-tip"]]);
  readonly commits = new Set<string>();

  async currentBranch(cwd = "canonical"): Promise<string | null> {
    return this.current.get(cwd) ?? "main";
  }
  async branchExists(name: string): Promise<boolean> {
    return this.branches.has(name);
  }
  async branchTip(name: string): Promise<string> {
    return this.branches.has(name) ? `tip:${name}` : `tip:${name}`;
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
  async mergeNoFf(): Promise<void> {}
  async abortMerge(): Promise<void> {}
  async rebase(): Promise<void> {}
  async abortRebase(): Promise<void> {}
}

class GraphWorktrees implements WorktreePort {
  readonly created: string[] = [];
  constructor(
    private readonly root: string,
    private readonly git: GraphGit,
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

class GraphSessions implements SessionPort {
  readonly created: string[] = [];
  readonly prompts: Array<{ sessionID: string; text: string; delivery?: "steer" | "queue" }> = [];
  readonly interrupted: string[] = [];
  inspectError = false;

  async create(): Promise<string> {
    const sessionID = `ses_${this.created.length + 1}`;
    this.created.push(sessionID);
    return sessionID;
  }
  async prompt(input: { sessionID: string; text: string; delivery?: "steer" | "queue" }): Promise<void> {
    this.prompts.push(input);
  }
  async interrupt(sessionID: string): Promise<void> {
    this.interrupted.push(sessionID);
  }
  async inspect(): Promise<{ running: boolean }> {
    if (this.inspectError) throw new Error("lookup unavailable");
    return { running: true };
  }
}

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "tower ticket graph "));
  dirs.push(dir);
  const store = new TowerStore(dir);
  await store.updateState((state) => {
    state.mode = "on";
    state.base = "main";
    state.ownerSessionID = "ses_tower";
    state.roster.ses_tower = { role: "tower", mission: null, status: "active" };
  });
  const git = new GraphGit();
  const worktree = new GraphWorktrees(dir, git);
  const sessions = new GraphSessions();
  const notifications: string[] = [];
  let tick = 0;
  const service = createMissionService({
    store,
    git,
    worktree,
    sessions,
    notifyTower: async (text) => {
      notifications.push(text);
    },
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
  });
  return { dir, store, git, worktree, sessions, notifications, service };
}

const ITEMS = [
  {
    id: "alpha",
    title: "Alpha feature",
    acceptance: ["implement alpha", "test alpha"],
    scope: ["src\\alpha.ts"],
    context: "return alpha",
  },
  {
    id: "beta",
    title: "Beta feature",
    deps: ["alpha"],
    acceptance: ["implement beta"],
    scope: ["src/beta.ts"],
  },
];

async function spawnWorker(service: MissionService) {
  await service.plan({
    missions: [{ id: "alpha", title: "Alpha feature", scope: ["src/alpha.ts"], tasks: ["implement alpha"] }],
  });
  const spawned = await service.spawn({ missionID: "alpha" });
  if (!spawned.ok) throw new Error(`${spawned.reason}: ${spawned.message}`);
  return spawned.data!;
}

describe("ticket graph Wave 1", () => {
  test("TowerPlanItems previews neutral items without writing Tower state", async () => {
    const { dir, store, service } = await harness();
    const before = await readFile(join(dir, ".tower", "comms", "state.json"), "utf8");

    const result = await service.planItems({ items: ITEMS });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected successful result");
    expect(result.data!.missions).toHaveLength(2);
    expect(result.data!.missions[0]).toMatchObject({
      id: "alpha",
      ticketID: "alpha",
      source: "work-item",
      scope: ["src/alpha.ts"],
      deps: [],
      context: "return alpha",
    });
    expect(result.data!.missions[0]!.tasks.map((task) => task.text)).toEqual([
      "implement alpha",
      "test alpha",
    ]);
    expect(result.data!.missions[1]!.deps).toEqual(["alpha"]);
    expect(await store.listMissions()).toEqual([]);
    expect(await readFile(join(dir, ".tower", "comms", "state.json"), "utf8")).toBe(before);
  });

  test("TowerPlanItems preview is correct with existing missions and branches and writes nothing", async () => {
    const { store, git, worktree, sessions, service } = await harness();
    const seeded = await service.plan({
      missions: [{ id: "existing", title: "Existing", scope: ["src/existing.ts"], tasks: ["existing task"] }],
    });
    expect(seeded.ok).toBe(true);
    git.branches.add("feat/existing-existing");
    const stateBefore = await readFile(store.paths.state, "utf8");
    const missionBefore = await readFile(join(store.paths.missions, "existing.json"), "utf8");
    const logBefore = await readFile(store.paths.log, "utf8");
    const commsBefore = (await readdir(store.paths.comms)).sort();
    const missionsBefore = (await readdir(store.paths.missions)).sort();
    const branchesBefore = [...git.branches].sort();
    const sessionsBefore = sessions.created.length;
    const worktreesBefore = worktree.created.length;

    const result = await service.planItems({ items: ITEMS });

    expect(result.ok).toBe(true);
    if (!result.ok || !result.data) throw new Error("expected preview data");
    expect(result.data.missions.map((mission) => ({ id: mission.id, deps: mission.deps }))).toEqual([
      { id: "alpha", deps: [] },
      { id: "beta", deps: ["alpha"] },
    ]);
    expect(await readFile(store.paths.state, "utf8")).toBe(stateBefore);
    expect(await readFile(join(store.paths.missions, "existing.json"), "utf8")).toBe(missionBefore);
    expect(await readFile(store.paths.log, "utf8")).toBe(logBefore);
    expect((await readdir(store.paths.comms)).sort()).toEqual(commsBefore);
    expect((await readdir(store.paths.missions)).sort()).toEqual(missionsBefore);
    expect([...git.branches].sort()).toEqual(branchesBefore);
    expect(sessions.created).toHaveLength(sessionsBefore);
    expect(worktree.created).toHaveLength(worktreesBefore);
  });

  test("invalid WorkItem preview returns no partial plan and writes nothing", async () => {
    const { dir, store, service } = await harness();
    const before = await readFile(join(dir, ".tower", "comms", "state.json"), "utf8");
    const result = await service.planItems({
      items: [
        ...ITEMS,
        { id: "gamma", title: "Gamma feature", deps: ["beta"], acceptance: ["gamma"], scope: ["src/gamma.ts"] },
        { id: "beta", title: "Duplicate beta", deps: ["gamma"], acceptance: ["beta"], scope: ["src/other.ts"] },
      ],
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failed result");
    expect(result.reason).toBe("duplicate-id");
    expect("data" in result).toBe(false);
    expect(await store.listMissions()).toEqual([]);
    expect(await readFile(join(dir, ".tower", "comms", "state.json"), "utf8")).toBe(before);
  });

  test("manual TowerPlan behavior remains available", async () => {
    const { store, service } = await harness();
    const result = await service.plan({
      missions: [{ id: "manual", title: "Manual feature", scope: ["src/manual.ts"], tasks: ["manual task"] }],
    });
    expect(result.ok).toBe(true);
    expect((await store.readMission("manual"))?.title).toBe("Manual feature");
  });

  test("an idle worker without TowerComplete becomes visible and lifecycle recording is idempotent", async () => {
    const { store, service, notifications } = await harness();
    const worker = await spawnWorker(service);

    expect((await service.lifecycle({ sessionID: worker.sessionID, state: "idle" })).ok).toBe(true);
    const first = await store.readState();
    expect(first!.roster[worker.sessionID]).toMatchObject({
      role: "worker",
      status: "released",
      lifecycle: "idle-without-complete",
    });
    expect(notifications.some((text) => text.includes("idle-without-complete"))).toBe(true);

    const lifecycleAt = first!.roster[worker.sessionID]!.lifecycleAt;
    expect((await service.lifecycle({ sessionID: worker.sessionID, state: "idle" })).ok).toBe(true);
    expect((await store.readState())!.roster[worker.sessionID]!.lifecycleAt).toBe(lifecycleAt);

    const status = await service.status();
    expect(status.ok).toBe(true);
    if (!status.ok) throw new Error("expected successful result");
    const gate = (status.data as { gates: Array<{ workerLifecycle: string; workerRunning: boolean }> }).gates[0];
    expect(gate).toMatchObject({ workerLifecycle: "idle-without-complete", workerRunning: false });
  });

  test("reviewer failure and interruption are recorded without time-based liveness", async () => {
    const { store, git, service } = await harness();
    const worker = await spawnWorker(service);
    git.commits.add(worker.worktree);
    git.heads.set(worker.worktree, "alpha-tip");
    git.branches.add("feat/alpha-feature");
    const completed = await service.complete({
      sessionID: worker.sessionID,
      missionID: "alpha",
      summary: "done",
      tasksDone: ["t1"],
    });
    expect(completed.ok).toBe(true);
    const review = await service.requestReview({ missionID: "alpha" });
    expect(review.ok).toBe(true);
    if (!review.ok) throw new Error("expected successful result");

    expect(
      (
        await service.lifecycle({
          sessionID: review.data!.sessionID,
          state: "failed",
          detail: "model execution failed",
        })
      ).ok,
    ).toBe(true);
    expect((await store.readState())!.roster[review.data!.sessionID]).toMatchObject({
      status: "released",
      lifecycle: "execution-failed",
      lifecycleDetail: "model execution failed",
    });

    expect(
      (
        await service.lifecycle({
          sessionID: review.data!.sessionID,
          state: "interrupted",
          detail: "user stop",
        })
      ).ok,
    ).toBe(true);
    expect((await store.readState())!.roster[review.data!.sessionID]!.lifecycle).toBe("execution-interrupted");
    expect((await store.readState())!.roster[review.data!.sessionID]!.lifecycleDetail).toBe("user stop");
  });

  test("TowerMission steer records delivery and clears the stale lifecycle marker", async () => {
    const { store, sessions, service } = await harness();
    const worker = await spawnWorker(service);
    await service.lifecycle({ sessionID: worker.sessionID, state: "idle" });

    const result = await service.mission({ missionID: "alpha", action: "steer", text: "continue and call TowerComplete" });

    expect(result.ok).toBe(true);
    expect(sessions.prompts.at(-1)).toMatchObject({
      sessionID: worker.sessionID,
      text: "continue and call TowerComplete",
      delivery: "steer",
    });
    expect((await store.readState())!.roster[worker.sessionID]).toMatchObject({ status: "active" });
    expect((await store.readState())!.roster[worker.sessionID]!.lifecycle).toBeUndefined();
  });

  test("a failed liveness lookup never marks an active worker dead", async () => {
    const { sessions, service } = await harness();
    await spawnWorker(service);
    sessions.inspectError = true;

    const status = await service.status();
    expect(status.ok).toBe(true);
    if (!status.ok) throw new Error("expected successful result");
    const gate = (status.data as { gates: Array<{ missionID: string; workerRunning: boolean }> }).gates.find(
      (entry) => entry.missionID === "alpha",
    );
    expect(gate!.workerRunning).toBe(true);
  });

  test("review rework wakes the existing worker with steer delivery", async () => {
    const { git, sessions, service } = await harness();
    const worker = await spawnWorker(service);
    git.commits.add(worker.worktree);
    git.heads.set(worker.worktree, "alpha-tip");
    git.branches.add("feat/alpha-feature");
    await service.complete({ sessionID: worker.sessionID, missionID: "alpha", summary: "done", tasksDone: ["t1"] });
    const review = await service.requestReview({ missionID: "alpha" });
    expect(review.ok).toBe(true);
    if (!review.ok) throw new Error("expected successful result");

    const result = await service.review({
      sessionID: review.data!.sessionID,
      missionID: "alpha",
      status: "fix-then-merge",
      findings: ["fix alpha"],
    });

    expect(result.ok).toBe(true);
    expect(sessions.prompts.at(-1)).toMatchObject({ sessionID: worker.sessionID, delivery: "steer" });
  });
});
