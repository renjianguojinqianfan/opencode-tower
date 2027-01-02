import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { missionGraphState } from "../src/graph";
import type { GitPort } from "../src/git";
import {
  createMissionService,
  reviewerBrief,
  workerBrief,
  type Mission,
  type PermissionRule,
  type SessionPort,
  type WorktreePort,
} from "../src/mission";
import { createTowerMode } from "../src/mode";
import { TowerStore, type TowerStoreOptions } from "../src/store";
import type { WorkItem } from "../src/work-item";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

class GraphGit implements GitPort {
  readonly branches = new Set(["main"]);
  async currentBranch(): Promise<string> { return "main"; }
  async branchExists(name: string): Promise<boolean> { return this.branches.has(name); }
  async branchTip(name: string): Promise<string> { return `tip:${name}`; }
  async head(cwd: string): Promise<string> { return `tip:${cwd}`; }
  async isClean(): Promise<boolean> { return true; }
  async isAncestor(): Promise<boolean> { return true; }
  async hasCommitsSince(): Promise<boolean> { return true; }
  async changedFiles(): Promise<string[]> { return []; }
  async dirtyFiles(): Promise<string[]> { return []; }
  async switchNewBranch(_cwd: string, branch: string): Promise<void> { this.branches.add(branch); }
  async isRegisteredWorktree(): Promise<boolean> { return true; }
  async mergeNoFf(): Promise<void> {}
  async abortMerge(): Promise<void> {}
  async rebase(): Promise<void> {}
  async abortRebase(): Promise<void> {}
}

class GraphWorktrees implements WorktreePort {
  async create(): Promise<{ directory: string }> { throw new Error("not used"); }
  async list(): Promise<Array<{ directory: string }>> { return []; }
  async refresh(): Promise<void> {}
  async remove(): Promise<void> {}
}

class GraphSessions implements SessionPort {
  async create(_input: {
    agent: string;
    directory: string;
    title: string;
    permissions: PermissionRule[];
  }): Promise<string> { throw new Error("not used"); }
  async prompt(): Promise<void> {}
}

async function harness(ticketGraph = true, storeOptions: TowerStoreOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tower wave two "));
  dirs.push(dir);
  const store = new TowerStore(dir, storeOptions);
  await store.updateState((state) => {
    state.mode = "on";
    state.base = "main";
    state.ownerSessionID = "ses_tower";
    state.roster.ses_tower = { role: "tower", mission: null, status: "active" };
  });
  const git = new GraphGit();
  const service = createMissionService({
    store,
    git,
    worktree: new GraphWorktrees(),
    sessions: new GraphSessions(),
    notifyTower: async () => {},
    ticketGraph,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });
  const mode = createTowerMode({
    store,
    git,
    isSessionActive: async () => false,
  });
  return { dir, store, service, mode };
}

const ITEMS: WorkItem[] = [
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
    context: "beta follows alpha",
  },
];

async function logText(store: TowerStore): Promise<string> {
  return readFile(store.paths.log, "utf8");
}

describe("ticket graph Wave 2 plan apply", () => {
  test("applies every WorkItem under the store lock with mapped fields and an audit event", async () => {
    const { store, service } = await harness();
    const result = await service.planItems({ items: ITEMS, apply: true });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected successful result");
    expect(result.data!.applied).toHaveLength(2);
    expect((await store.readState())!.missions).toEqual(["alpha", "beta"]);
    expect(await store.readMission("alpha")).toMatchObject({
      id: "alpha",
      ticketID: "alpha",
      source: "work-item",
      status: "planned",
      deps: [],
      scope: ["src/alpha.ts"],
      acceptance: ["implement alpha", "test alpha"],
      context: "return alpha",
      worktree: null,
      owner: null,
      tasks: [
        { id: "t1", text: "implement alpha", done: false },
        { id: "t2", text: "test alpha", done: false },
      ],
    });
    expect(await store.readMission("beta")).toMatchObject({
      deps: ["alpha"],
      context: "beta follows alpha",
      tasks: [{ id: "t1", text: "implement beta", done: false }],
    });
    expect((await logText(store)).trim().split("\n").map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ type: "work-items-applied", ids: ["alpha", "beta"] }),
    );

    const alpha = (await store.readMission("alpha")) as Mission;
    const beta = (await store.readMission("beta")) as Mission;
    expect(workerBrief(alpha)).toContain("Context: return alpha");
    expect(workerBrief(alpha)).toContain("t2: test alpha");
    expect(reviewerBrief(beta, {
      missionID: "beta",
      tip: "beta-tip",
      status: "pending",
      merge: null,
      reviewerSessionID: null,
      round: 1,
      findings: [],
      worktree: "review-beta",
    }, "main")).toContain("Context: beta follows alpha");
  });

  test("apply is refused while ticket-graph mode is off", async () => {
    const { store, service } = await harness(false);
    const before = await readFile(store.paths.state, "utf8");

    const result = await service.planItems({ items: ITEMS, apply: true });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failed result");
    expect(result.reason).toBe("ticket-graph-off");
    expect(await store.listMissions()).toEqual([]);
    expect(await readFile(store.paths.state, "utf8")).toBe(before);
  });

  test("an existing ID rejects the whole apply before any mission or log write", async () => {
    const { store, service } = await harness();
    await service.plan({ missions: [{ id: "alpha", title: "Existing alpha", scope: ["src/old.ts"] }] });
    const stateBefore = await readFile(store.paths.state, "utf8");
    const missionBefore = await readFile(join(store.paths.missions, "alpha.json"), "utf8");
    const logBefore = await logText(store);

    const result = await service.planItems({ items: ITEMS, apply: true });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failed result");
    expect(result.reason).toBe("mission-exists");
    expect(await store.readMission("beta")).toBeUndefined();
    expect(await readFile(store.paths.state, "utf8")).toBe(stateBefore);
    expect(await readFile(join(store.paths.missions, "alpha.json"), "utf8")).toBe(missionBefore);
    expect(await logText(store)).toBe(logBefore);
  });

  test("invalid apply leaves the previous mission set unchanged", async () => {
    const { store, service } = await harness();
    await service.plan({ missions: [{ id: "sentinel", title: "Sentinel", scope: ["src/sentinel.ts"] }] });
    const before = await readFile(store.paths.state, "utf8");
    const logBefore = await logText(store);

    const result = await service.planItems({
      items: [{ id: "broken", title: "Broken", acceptance: ["fix"], scope: [] }],
      apply: true,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failed result");
    expect(result.reason).toBe("empty-scope");
    expect((await store.listMissions()).map((mission) => mission.id)).toEqual(["sentinel"]);
    expect(await readFile(store.paths.state, "utf8")).toBe(before);
    expect(await logText(store)).toBe(logBefore);
  });

  test("a store failure rolls back partial writes and the same plan can be retried safely", async () => {
    let blockAfterLock = false;
    let lockOpened = false;
    const { store, service } = await harness(true, {
      openLockFile: async (path, flags) => {
        const handle = await open(path, flags);
        if (blockAfterLock && basename(path) === "lock") {
          blockAfterLock = false;
          await chmod(dirname(path), 0o555);
          lockOpened = true;
        }
        return handle;
      },
    });
    await service.plan({ missions: [{ id: "sentinel", title: "Sentinel", scope: ["src/sentinel.ts"] }] });
    const stateBefore = await readFile(store.paths.state, "utf8");
    const sentinelBefore = await readFile(join(store.paths.missions, "sentinel.json"), "utf8");
    const logBefore = await logText(store);
    // Both missions reach disk before state.json is committed. Block that commit:
    // Windows rejects replacing a read-only file; POSIX acquires the lock first,
    // then rejects creating the state temp file in a non-writable comms directory.
    const isWindows = process.platform === "win32";
    const obstructedPath = isWindows ? store.paths.state : store.paths.comms;
    const previousMode = (await stat(obstructedPath)).mode & 0o777;

    try {
      // Prove the real store cannot commit through the obstructed filesystem boundary.
      if (isWindows) {
        await chmod(obstructedPath, 0o444);
        await expect(store.updateState((state) => { state.base = "blocked"; })).rejects.toThrow(/EPERM|EACCES/);
      }
      blockAfterLock = !isWindows;
      const failed = await service.planItems({ items: ITEMS, apply: true });

      expect(failed.ok).toBe(false);
      if (failed.ok) throw new Error("expected failed result");
      expect(failed.reason).toBe("store-error");
      expect(failed.message).toContain(store.paths.state);
      if (!isWindows) {
        expect(lockOpened).toBe(true);
        expect(JSON.parse(await readFile(store.paths.lock, "utf8"))).toMatchObject({ pid: process.pid });
      }
      expect((await store.listMissions()).map((mission) => mission.id)).toEqual(["sentinel"]);
      expect(await store.readMission("alpha")).toBeUndefined();
      expect(await store.readMission("beta")).toBeUndefined();
      expect(await readFile(store.paths.state, "utf8")).toBe(stateBefore);
      expect(await readFile(join(store.paths.missions, "sentinel.json"), "utf8")).toBe(sentinelBefore);
      expect(await logText(store)).toBe(logBefore);
      expect(await readdir(store.paths.missions)).not.toContain("alpha.json");
      expect(await readdir(store.paths.missions)).not.toContain("beta.json");
    } finally {
      await chmod(obstructedPath, previousMode);
      if (!isWindows) await rm(store.paths.lock, { force: true });
    }

    expect(await store.readMission("beta")).toBeUndefined();
    expect((await readdir(store.paths.missions)).filter((name) => name.includes(".tmp-"))).toEqual([]);
    const retried = await service.planItems({ items: ITEMS, apply: true });
    expect(retried.ok).toBe(true);
    expect((await store.listMissions()).map((mission) => mission.id)).toEqual(["alpha", "beta", "sentinel"]);
    expect((await logText(store)).match(/"type":"work-items-applied"/g)).toHaveLength(1);

    const repeated = await service.planItems({ items: ITEMS, apply: true });
    expect(repeated.ok).toBe(false);
    if (repeated.ok) throw new Error("expected failed result");
    expect(repeated.reason).toBe("mission-exists");
    expect((await store.listMissions())).toHaveLength(3);
  });

  test("service status, mode status, and missionGraphState expose ticket deps and readiness", async () => {
    const { store, service, mode } = await harness();
    await service.planItems({ items: ITEMS, apply: true });

    const status = await service.status();
    expect(status.ok).toBe(true);
    if (!status.ok) throw new Error("expected successful result");
    const data = status.data as { missions: Array<{ id: string; deps: string[]; ready: boolean; blocked: string[] }> };
    expect(data.missions.find((mission) => mission.id === "alpha")).toMatchObject({ deps: [], ready: true, blocked: [] });
    expect(data.missions.find((mission) => mission.id === "beta")).toMatchObject({ deps: ["alpha"], ready: false, blocked: ["alpha"] });

    const modeStatus = await mode.status();
    expect(modeStatus.missions.find((mission) => mission.id === "beta")).toMatchObject({
      ticketID: "beta",
      deps: ["alpha"],
      ready: false,
      blocked: ["alpha"],
    });

    const missions = await store.listMissions();
    const beta = missions.find((mission) => mission.id === "beta")!;
    expect(missionGraphState(beta, missions)).toEqual({ ready: false, blocked: ["alpha"], reason: "deps-unmerged", wave: 2 });
    await store.transaction(async (tx) => {
      const alpha = await tx.readMission("alpha");
      if (!alpha) throw new Error("alpha missing");
      await tx.writeMission({ ...alpha, status: "abandoned" });
    });
    expect(missionGraphState(beta, await store.listMissions())).toEqual({ ready: true, blocked: [], reason: null, wave: 2 });
    expect((await mode.status()).missions.find((mission) => mission.id === "beta")).toMatchObject({
      ready: true,
      blocked: [],
    });
  });
});
