import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitPort } from "../src/git";
import { parseWorkItemsMarkdown } from "../src/importer";
import {
  createMissionService,
  type FrontierSpawnData,
  type MissionService,
  type PermissionRule,
  type SessionPort,
  type WorktreePort,
} from "../src/mission";
import { createTowerMode } from "../src/mode";
import { registerTowerTools } from "../src/tools";
import { TowerStore, type ReviewFile } from "../src/store";
import type { WorkItem } from "../src/work-item";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

class FrontierGit implements GitPort {
  readonly branches = new Set(["main"]);
  readonly current = new Map<string, string>();
  readonly heads = new Map<string, string>();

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
  async isRegisteredWorktree(): Promise<boolean> { return true; }
  async mergeNoFf(): Promise<void> {}
  async abortMerge(): Promise<void> {}
  async rebase(): Promise<void> {}
  async abortRebase(): Promise<void> {}
}

class FrontierWorktrees implements WorktreePort {
  readonly created: Array<{ name: string; ref: string; directory: string }> = [];

  constructor(
    private readonly root: string,
    private readonly git: FrontierGit,
  ) {}

  async create(input: { name: string; ref: string }): Promise<{ directory: string }> {
    const directory = join(this.root, ".worktrees with spaces", input.name);
    this.created.push({ ...input, directory });
    this.git.heads.set(directory, input.ref);
    return { directory };
  }

  async list(): Promise<Array<{ directory: string }>> {
    return this.created.map((entry) => ({ directory: entry.directory }));
  }

  async refresh(): Promise<void> {}

  async remove(): Promise<void> {}
}

class FrontierSessions implements SessionPort {
  readonly created: Array<{ id: string; directory: string; permissions: PermissionRule[] }> = [];
  readonly prompts: Array<{ sessionID: string; text: string; delivery?: "steer" | "queue" }> = [];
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
}

async function harness(ticketGraph = true, spawnRequiresDeps?: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "tower frontier with spaces "));
  dirs.push(dir);
  const store = new TowerStore(dir);
  await store.updateState((state) => {
    state.mode = "on";
    state.base = "main";
    state.ownerSessionID = "ses_tower";
    state.roster.ses_tower = { role: "tower", mission: null, status: "active" };
  });
  const git = new FrontierGit();
  const worktree = new FrontierWorktrees(dir, git);
  const sessions = new FrontierSessions();
  const service = createMissionService({
    store,
    git,
    worktree,
    sessions,
    notifyTower: async () => {},
    ticketGraph,
    ...(spawnRequiresDeps !== undefined ? { spawnRequiresDeps } : {}),
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });
  const mode = createTowerMode({ store, git, isSessionActive: async () => false });
  return { store, git, worktree, sessions, service, mode };
}

function item(id: string, scope: string[], deps?: string[]): WorkItem {
  return {
    id,
    title: `${id} feature`,
    deps: deps ?? [],
    acceptance: [`implement ${id}`],
    scope,
    context: `context for ${id}`,
  };
}

async function apply(service: MissionService, items: WorkItem[]): Promise<void> {
  const result = await service.planItems({ items, apply: true });
  if (!result.ok) throw new Error(result.message);
}

async function frontier(service: MissionService): Promise<FrontierSpawnData> {
  const result = await service.spawnFrontier({});
  if (!result.ok || !result.data) throw new Error(result.message);
  return result.data;
}

describe("ticket graph Wave 3 frontier", () => {
  test("spawns only ready missions, reports blocked deps, and is idempotent", async () => {
    const { store, worktree, sessions, service } = await harness();
    await apply(service, [item("alpha", ["src\\alpha.ts"]), item("beta", ["src/beta.ts"], ["alpha"]), item("gamma", ["src/gamma.ts"])]);

    const first = await frontier(service);

    expect(first.ready).toEqual(["alpha", "gamma"]);
    expect(first.spawned.map((entry) => entry.missionID)).toEqual(["alpha", "gamma"]);
    expect(first.blocked).toEqual([{ missionID: "beta", reason: "deps-unmerged", deps: ["alpha"] }]);
    expect(sessions.created).toHaveLength(2);
    expect(worktree.created).toHaveLength(2);
    expect((await store.readMission("beta"))!.status).toBe("planned");

    const second = await frontier(service);

    expect(second.ready).toEqual([]);
    expect(second.spawned).toEqual([]);
    expect(second.skipped).toEqual(expect.arrayContaining([
      { missionID: "alpha", reason: "already-active" },
      { missionID: "gamma", reason: "already-active" },
    ]));
    expect(second.blocked).toEqual(first.blocked);
    expect(sessions.created).toHaveLength(2);
    expect(worktree.created).toHaveLength(2);
  });

  test("direct ticket-graph spawn refuses a mission with unmerged deps before creating resources", async () => {
    const { sessions, worktree, service } = await harness();
    await apply(service, [item("alpha", ["src/alpha.ts"]), item("beta", ["src/beta.ts"], ["alpha"])]);

    const result = await service.spawn({ missionID: "beta" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("deps-unmerged");
    expect(sessions.created).toEqual([]);
    expect(worktree.created).toEqual([]);
    expect((await service.spawnFrontier({})).ok).toBe(true);
  });

  test("an abandoned dependency satisfies the frontier", async () => {
    const { sessions, service } = await harness();
    await apply(service, [item("alpha", ["src/alpha.ts"]), item("beta", ["src/beta.ts"], ["alpha"])]);
    const abandoned = await service.abandon({ missionID: "alpha" });
    expect(abandoned.ok).toBe(true);

    const result = await frontier(service);

    expect(result.ready).toEqual(["beta"]);
    expect(result.spawned.map((entry) => entry.missionID)).toEqual(["beta"]);
    expect(result.blocked).toEqual([]);
    expect(sessions.created).toHaveLength(1);
  });

  test("skips active scope conflicts but still starts an independent mission", async () => {
    const { store, sessions, worktree, service } = await harness();
    await apply(service, [
      item("alpha", ["src\\shared\\"]),
      item("beta", ["src/shared/beta.ts"]),
      item("gamma", ["src/gamma.ts"]),
    ]);
    const spawned = await service.spawn({ missionID: "alpha" });
    expect(spawned.ok).toBe(true);

    const direct = await service.spawn({ missionID: "beta" });
    expect(direct.ok).toBe(false);
    if (!direct.ok) expect(direct.reason).toBe("scope-busy");
    expect(sessions.created).toHaveLength(1);
    expect(worktree.created).toHaveLength(1);

    const result = await frontier(service);
    const status = await service.status();

    expect(result.ready).toEqual(["gamma"]);
    expect(result.spawned.map((entry) => entry.missionID)).toEqual(["gamma"]);
    expect(result.skipped).toEqual(expect.arrayContaining([
      { missionID: "alpha", reason: "already-active" },
      { missionID: "beta", reason: "scope-busy" },
    ]));
    expect((await store.readMission("beta"))!.status).toBe("planned");
    expect(sessions.created).toHaveLength(2);
    expect(worktree.created).toHaveLength(2);
    expect(status.ok).toBe(true);
    if (status.ok) {
      const data = status.data as { missions: Array<{ id: string; reason: string | null }> };
      expect(data.missions.find((mission) => mission.id === "beta")!.reason).toBe("scope-busy");
    }
  });

  test("spawnRequiresDeps gates direct spawn independently of ticket-graph mode", async () => {
    const strict = await harness(false, true);
    const planned = await strict.service.plan({
      missions: [
        { id: "alpha", title: "Alpha", scope: ["src/alpha.ts"] },
        { id: "beta", title: "Beta", scope: ["src/beta.ts"], deps: ["alpha"] },
      ],
    });
    expect(planned.ok).toBe(true);

    const refused = await strict.service.spawn({ missionID: "beta" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toBe("deps-unmerged");
    expect(strict.sessions.created).toEqual([]);

    const relaxed = await harness(true, false);
    await apply(relaxed.service, [item("alpha", ["src/alpha.ts"]), item("beta", ["src/beta.ts"], ["alpha"])]);
    const allowed = await relaxed.service.spawn({ missionID: "beta" });
    expect(allowed.ok).toBe(true);
  });

  test("default mode direct spawn ignores deps while TowerSpawnFrontier checks deps and scope-busy", async () => {
    const direct = await harness(false);
    const plannedDirect = await direct.service.plan({
      missions: [
        { id: "alpha", title: "Alpha", scope: ["src/alpha.ts"] },
        { id: "beta", title: "Beta", scope: ["src/beta.ts"], deps: ["alpha"] },
      ],
    });
    expect(plannedDirect.ok).toBe(true);

    const spawned = await direct.service.spawn({ missionID: "beta" });
    expect(spawned.ok).toBe(true);
    expect(direct.sessions.created).toHaveLength(1);

    const frontier = await harness(false);
    await frontier.service.plan({
      missions: [
        { id: "alpha", title: "Alpha", scope: ["src/alpha.ts"] },
        { id: "beta", title: "Beta", scope: ["src/beta.ts"], deps: ["alpha"] },
        { id: "gamma", title: "Gamma", scope: ["src/gamma.ts"] },
      ],
    });
    await frontier.store.transaction(async (tx) => {
      const gamma = await tx.readMission("gamma");
      if (!gamma) throw new Error("gamma missing");
      await tx.writeMission({ ...gamma, scope: ["src/alpha.ts"] });
    });
    const result = await frontier.service.spawnFrontier({});
    expect(result.ok).toBe(true);
    if (!result.ok || !result.data) return;
    expect(result.data.blocked).toEqual([{ missionID: "beta", reason: "deps-unmerged", deps: ["alpha"] }]);
    expect(result.data.skipped).toContainEqual({ missionID: "gamma", reason: "scope-busy" });
    expect(result.data.spawned.map((entry) => entry.missionID)).toEqual(["alpha"]);
    expect(frontier.sessions.created).toHaveLength(1);
  });

  test("imported Status does not make a closed item ready while dependency blockers still apply", async () => {
    const { service, store, sessions } = await harness();
    const parsed = parseWorkItemsMarkdown([
      "## alpha: Alpha",
      "- Deps: none",
      "- Status: closed",
      "- Scope: src/alpha.ts",
      "- Acceptance:",
      "  - implement alpha",
      "",
      "## beta: Beta",
      "- Deps: alpha",
      "- Status: ready",
      "- Scope: src/beta.ts",
      "- Acceptance:",
      "  - implement beta",
    ].join("\n"), "status-items.md");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    await apply(service, parsed.data.items);

    const tools = new Map<string, { execute(input: unknown, context: { sessionID: string }): Promise<{ content: string }> }>();
    await registerTowerTools(
      {
        session: { get: async () => ({ model: undefined }) },
        tool: {
          transform: async (apply: (editor: { add(tool: never): void }) => void) =>
            apply({ add: (tool) => tools.set((tool as { name: string }).name, tool as never) }),
        },
      } as never,
      { mission: service, store },
    );
    const response = await tools.get("TowerSpawnFrontier")!.execute({}, { sessionID: "ses_tower" });
    const json = /```json\n([\s\S]*?)\n```/.exec(response.content);
    expect(json).not.toBeNull();
    const result = JSON.parse(json![1]!) as FrontierSpawnData;
    expect(result.spawned.map((entry) => entry.missionID)).toEqual(["alpha"]);
    expect(result.blocked).toEqual([{ missionID: "beta", reason: "deps-unmerged", deps: ["alpha"] }]);
    expect(sessions.created).toHaveLength(1);
    expect(await store.readMission("alpha")).toMatchObject({ status: "active", owner: "ses_1" });
  }, 30000);

  test("service and mode status expose frontier, blocked reasons, waves, and review state without sessions", async () => {
    const { store, service, mode, sessions } = await harness();
    await apply(service, [item("alpha", ["src/alpha.ts"]), item("beta", ["src/beta.ts"], ["alpha"])]);
    await store.transaction(async (tx) => {
      const alpha = await tx.readMission("alpha");
      if (!alpha) throw new Error("alpha missing");
      await tx.writeMission({ ...alpha, status: "completed" });
      const review: ReviewFile = {
        missionID: "alpha",
        tip: "tip:alpha",
        status: "pending",
        merge: null,
        reviewerSessionID: "ses_reviewer",
        round: 1,
        findings: [],
      };
      await tx.writeReview(review);
    });

    const status = await service.status();
    const modeStatus = await mode.status();

    expect(status.ok).toBe(true);
    if (status.ok) {
      const data = status.data as {
        frontier: string[];
        missions: Array<{ id: string; ready: boolean; blocked: string[]; reason: string; wave: number; review: string }>;
      };
      expect(data.frontier).toEqual([]);
      expect(data.missions.find((mission) => mission.id === "alpha")).toMatchObject({
        ready: false,
        blocked: [],
        reason: "review-pending",
        wave: 1,
        review: "pending",
      });
      expect(data.missions.find((mission) => mission.id === "beta")).toMatchObject({
        ready: false,
        blocked: ["alpha"],
        reason: "deps-unmerged",
        wave: 2,
        review: "none",
      });
    }
    expect(modeStatus.frontier).toEqual([]);
    expect(modeStatus.counts).toEqual({ ready: 0, active: 0, blocked: 2, merged: 0 });
    expect(modeStatus.missions.find((mission) => mission.id === "alpha")).toMatchObject({ reason: "review-pending", wave: 1, review: "pending" });
    expect(modeStatus.missions.find((mission) => mission.id === "beta")).toMatchObject({ reason: "deps-unmerged", wave: 2 });
    expect(sessions.created).toEqual([]);
    expect((await store.listMissions()).map((mission) => mission.id)).toEqual(["alpha", "beta"]);
  });
});
