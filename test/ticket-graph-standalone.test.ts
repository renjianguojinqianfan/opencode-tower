import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import plugin, { parseSessionModelOption } from "../src/index";
import { ALL_TOWER_TOOLS } from "../src/roles";
import { TowerStore } from "../src/store";

type ContextEvent = {
  sessionID: string;
  tools: Record<string, unknown>;
  system: Array<{ type: string; text: string }>;
};

type ToolBeforeEvent = {
  tool: string;
  sessionID: string;
  input?: { command?: string };
};

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function repository(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tower zero skills "));
  dirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tower@example.invalid"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Tower Test"], { cwd: dir });
  await writeFile(join(dir, "README.md"), "fixture\n");
  await writeFile(join(dir, ".gitignore"), ".tower/\n");
  execFileSync("git", ["add", "README.md", ".gitignore"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "fixture"], { cwd: dir, stdio: "ignore" });
  return dir;
}

async function load(options: Record<string, unknown> = {}, version = "2.6.7", enable = true) {
  const dir = await repository();
  const tools = new Map<string, { execute: (input: unknown, context: { sessionID: string }) => Promise<{ content: string }> }>();
  const commands = new Map<string, { execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void> }>();
  const contextHooks: Array<(event: ContextEvent) => Promise<void>> = [];
  const toolBeforeHooks: Array<(event: ToolBeforeEvent) => Promise<void>> = [];
  const eventQueue: Array<{ type: string; data: Record<string, unknown> }> = [];
  let eventClosed = false;
  let eventNotify: (() => void) | undefined;
  const emitEvent = (event: { type: string; data: Record<string, unknown> }) => {
    eventQueue.push(event);
    eventNotify?.();
    eventNotify = undefined;
  };
  const eventStream = {
    async *[Symbol.asyncIterator]() {
      while (!eventClosed) {
        if (eventQueue.length === 0) {
          await new Promise<void>((resolve) => {
            eventNotify = resolve;
          });
          continue;
        }
        yield eventQueue.shift()!;
      }
    },
  };
  const sessionDirectories = new Map<string, string>();
  const syntheticTexts: string[] = [];
  const promptedSessions: Array<{ sessionID: string; text: string; delivery?: string }> = [];
  const modelSwitches: unknown[] = [];
  let contextMessages: unknown[] = [];
  const createdSessions: Array<{
    agent: string;
    model?: unknown;
    location?: { directory?: string };
    title: string;
    permissions?: unknown;
  }> = [];
  let sessionCount = 0;
  type RpcDefinition = { id: string; methods: Record<string, unknown>; events: Record<string, unknown> };
  type RpcHandler = (
    input: unknown,
    context: { error: (name: string, message: string, data: unknown) => unknown },
  ) => Promise<unknown>;
  let rpcDefinition: RpcDefinition | undefined;
  let rpcHandlers: Record<string, RpcHandler> | undefined;
  let rpcDisposeCalls = 0;
  const rpc = Object.assign(async () => ({}), {
    register: async (definition: RpcDefinition, handlers: Record<string, RpcHandler>) => {
      rpcDefinition = definition;
      rpcHandlers = handlers;
      return {
        dispose: async () => {
          rpcDisposeCalls += 1;
        },
        events: { emit: async () => undefined },
      };
    },
  });
  const context = {
    app: { version },
    location: { directory: dir, project: { canonical: dir, id: "project" } },
    options,
    rpc,
    tool: {
      transform: async (apply: (editor: { add: (tool: never) => void }) => void) => apply({ add: (tool) => tools.set((tool as { name: string }).name, tool as never) }),
      hook: async (name: string, handler: (event: ToolBeforeEvent) => Promise<void>) => {
        if (name === "execute.before") toolBeforeHooks.push(handler);
      },
    },
    command: { transform: async (apply: (editor: { add: (command: never) => void }) => void) => apply({ add: (command) => commands.set((command as { name: string }).name, command as never) }) },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        model: undefined,
        location: { directory: sessionDirectories.get(sessionID) ?? dir },
      }),
      create: async (input: {
        agent: string;
        model?: unknown;
        parentID?: unknown;
        location?: { directory?: string };
        title: string;
        permissions?: unknown;
      }) => {
        createdSessions.push(input);
        sessionCount += 1;
        const id = `ses_created_${sessionCount}`;
        if (input.location?.directory) sessionDirectories.set(id, input.location.directory);
        return { id };
      },
      prompt: async (input: { sessionID: string; text: string; delivery?: string }) => {
        promptedSessions.push(input);
      },
      interrupt: async () => undefined,
      context: async (_input: { sessionID: string }) => contextMessages,
      synthetic: async ({ text }: { text: string }) => {
        syntheticTexts.push(text);
      },
      hook: async (name: string, handler: (event: ContextEvent) => Promise<void>) => {
        if (name === "context") contextHooks.push(handler);
      },
    },
    model: {
      set: async (input: unknown) => { modelSwitches.push(input); },
    },
    event: { subscribe: () => eventStream },
    worktree: {
      create: async ({ name, branch }: { name: string; branch: string }) => {
        const directory = join(dir, ".tower", "worktrees", name);
        await mkdir(dirname(directory), { recursive: true });
        execFileSync("git", ["worktree", "add", "--detach", directory, branch], { cwd: dir, stdio: "ignore" });
        return { directory };
      },
      refresh: async () => undefined,
      list: async () => [],
      remove: async ({ directory, force }: { directory: string; force?: boolean }) => {
        execFileSync("git", ["worktree", "remove", ...(force ? ["--force"] : []), directory], {
          cwd: dir,
          stdio: "ignore",
        });
      },
    },
  };
  expect("skill" in context).toBe(false);
  const cleanup = await plugin.setup(context as never);
  if (enable) await commands.get("tower")!.execute({ sessionID: "ses_tower", prompt: { text: "on" } });
  const runContext = async (sessionID: string, toolNames: string[]): Promise<ContextEvent> => {
    const event: ContextEvent = {
      sessionID,
      tools: Object.fromEntries(toolNames.map((name) => [name, {}])),
      system: [],
    };
    for (const hook of contextHooks) await hook(event);
    return event;
  };
  const executeShell = async (sessionID: string, command: string): Promise<void> => {
    const event: ToolBeforeEvent = { tool: "shell", sessionID, input: { command } };
    for (const hook of toolBeforeHooks) await hook(event);
  };
  return {
    dir,
    tools,
    commands,
    syntheticTexts,
    createdSessions,
    promptedSessions,
    modelSwitches,
    context: runContext,
    executeShell,
    setSessionDirectory: (sessionID: string, directory: string) => {
      sessionDirectories.set(sessionID, directory);
    },
    setContextMessages: (messages: unknown[]) => {
      contextMessages = messages;
    },
    emitEvent,
    rpc: {
      get definition() {
        return rpcDefinition;
      },
      get handlers() {
        return rpcHandlers;
      },
      disposeCalls: () => rpcDisposeCalls,
    },
    cleanup: async () => {
      eventClosed = true;
      eventNotify?.();
      eventNotify = undefined;
      if (typeof cleanup === "function") await cleanup();
    },
  };
}

test("server plugin registers only the read-only snapshot RPC and disposes it on cleanup", async () => {
  const loaded = await load({}, "2.6.7", false);
  try {
    expect(loaded.rpc.definition?.id).toBe("tower");
    expect(Object.keys(loaded.rpc.definition?.methods ?? {})).toEqual(["snapshot"]);
    expect(loaded.rpc.definition?.events).toEqual({});

    const snapshotHandler = loaded.rpc.handlers?.snapshot;
    expect(snapshotHandler).toBeDefined();
    const snapshot = await snapshotHandler!({}, {
      error: (name, message) => ({ name, message }),
    });
    expect(snapshot).toEqual({
      canonical: loaded.dir,
      commsDir: join(loaded.dir, ".tower", "comms"),
      mode: "off",
      generatedAt: expect.any(Number),
      agents: [],
    });
    expect(loaded.rpc.disposeCalls()).toBe(0);
  } finally {
    await loaded.cleanup();
  }
  expect(loaded.rpc.disposeCalls()).toBe(1);
}, 30000);

test("execute.before blocks destructive shell commands while Tower is on", async () => {
  const loaded = await load();
  try {
    await expect(loaded.executeShell("ses_tower", "git reset --hard")).rejects.toThrow(
      "Tower refused (git-reset-hard)",
    );
    await expect(loaded.executeShell("ses_tower", "git clean -fdx")).rejects.toThrow(
      "Tower refused (git-clean)",
    );
    await expect(loaded.executeShell("ses_tower", "echo hi && rm -rf .tower")).rejects.toThrow(
      "Tower refused (tower-rm)",
    );
    await loaded.executeShell("ses_tower", "git -C .tower/worktrees/wt-1 reset --hard");
    await loaded.executeShell("ses_tower", "git --work-tree=.tower/worktrees/wt-1 clean -fdx");

    const worktree = join(loaded.dir, ".tower", "worktrees", "wt-1");
    loaded.setSessionDirectory("ses_worker", worktree);
    await loaded.executeShell("ses_worker", "git reset --hard");
    await loaded.executeShell("ses_worker", "git clean -fdx");
    await expect(loaded.executeShell("ses_worker", "rm -rf .tower")).rejects.toThrow(
      "Tower refused (tower-rm)",
    );
    await expect(loaded.executeShell("ses_worker", "rm -rf .TOWER")).rejects.toThrow(
      "Tower refused (tower-rm)",
    );
    await expect(
      loaded.executeShell("ses_worker", `git -C "${loaded.dir}" reset --hard`),
    ).rejects.toThrow("Tower refused (git-reset-hard)");
    await expect(loaded.executeShell("ses_worker", "git -C ../../.. clean -fdx")).rejects.toThrow(
      "Tower refused (git-clean)",
    );
    await expect(
      loaded.executeShell("ses_worker", "cd ../../.. && git reset --hard"),
    ).rejects.toThrow("Tower refused (git-reset-hard)");
    await loaded.executeShell("ses_worker", "cd /tmp && git reset --hard");
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("execute.before preserves worker and reviewer merge refusals", async () => {
  const loaded = await load();
  try {
    const store = new TowerStore(loaded.dir);
    await store.updateState((state) => {
      state.roster["ses_worker"] = { role: "worker", mission: "m1", status: "active" };
      state.roster["ses_reviewer"] = { role: "reviewer", mission: "m1", status: "active" };
    });
    await expect(loaded.executeShell("ses_worker", "git merge main")).rejects.toThrow(
      "Tower refused (worker-merge)",
    );
    await expect(loaded.executeShell("ses_reviewer", "git merge main")).rejects.toThrow(
      "Tower refused (worker-merge)",
    );
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("execute.before preserves tower manual-git refusals", async () => {
  const loaded = await load();
  try {
    await expect(loaded.executeShell("ses_tower", "git rebase main")).rejects.toThrow(
      "Tower refused (manual-git)",
    );
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("execute.before fails open when reading Tower state throws", async () => {
  const loaded = await load();
  const readState = spyOn(TowerStore.prototype, "readState").mockImplementation(async () => {
    throw new ReferenceError("hasKimiOnlyDirectory is not defined");
  });
  try {
    await loaded.executeShell("ses_tower", "git reset --hard");
  } finally {
    readState.mockRestore();
    await loaded.cleanup();
  }
}, 30000);

test("context hook fails open without partial mutation when reading Tower state throws", async () => {
  const loaded = await load();
  const readState = spyOn(TowerStore.prototype, "readState").mockImplementation(async () => {
    throw new Error("boom");
  });
  try {
    const event = await loaded.context("ses_tower", ["TowerPlan", "read"]);
    expect(Object.keys(event.tools).sort()).toEqual(["TowerPlan", "read"]);
    expect(event.system).toEqual([]);
  } finally {
    readState.mockRestore();
    await loaded.cleanup();
  }
}, 30000);

test("context hook fails open without partial mutation when reading a worker mission throws", async () => {
  const loaded = await load();
  const store = new TowerStore(loaded.dir);
  await store.updateState((state) => {
    state.roster["ses_worker"] = { role: "worker", mission: "m1", status: "active" };
  });
  const readMission = spyOn(TowerStore.prototype, "readMission").mockImplementation(async () => {
    throw new Error("boom");
  });
  try {
    const event = await loaded.context("ses_worker", ["TowerPlan", "TowerComplete", "subagent", "question", "read"]);
    expect(Object.keys(event.tools).sort()).toEqual(["TowerComplete", "TowerPlan", "question", "read", "subagent"]);
    expect(event.system).toEqual([]);
  } finally {
    readMission.mockRestore();
    await loaded.cleanup();
  }
}, 30000);

test("server plugin loads with zero skills and keeps manual TowerPlan available", async () => {
  const loaded = await load();
  try {
    const result = await loaded.tools.get("TowerPlan")!.execute(
      { missions: [{ id: "manual", title: "Manual mission", scope: ["src/manual.ts"], tasks: ["implement"] }] },
      { sessionID: "ses_tower" },
    );
    expect(result.content).toContain("Planned 1 mission");
    const store = new TowerStore(loaded.dir);
    expect((await store.readMission("manual"))?.title).toBe("Manual mission");
    await expect(
      loaded.tools.get("TowerPlanItems")!.execute(
        { items: [{ id: "item", title: "Item", acceptance: ["done"], scope: ["src/item.ts"] }], apply: true },
        { sessionID: "ses_tower" },
      ),
    ).rejects.toThrow("ticket-graph-off");
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("neutral WorkItems preview and apply through the server plugin without skills", async () => {
  const loaded = await load({ ticketGraph: true });
  try {
    const items = [
      { id: "alpha", title: "Alpha", deps: [], acceptance: ["alpha works"], scope: ["src/alpha.ts"], context: "neutral" },
      { id: "beta", title: "Beta", deps: ["alpha"], acceptance: ["beta works"], scope: ["src/beta.ts"] },
    ];
    const preview = await loaded.tools.get("TowerPlanItems")!.execute({ items }, { sessionID: "ses_tower" });
    expect(preview.content).toContain("no state was written");
    expect((await new TowerStore(loaded.dir).listMissions())).toHaveLength(0);
    const applied = await loaded.tools.get("TowerPlanItems")!.execute({ items, apply: true }, { sessionID: "ses_tower" });
    expect(applied.content).toContain("Applied 2 work item(s) as missions");
    const store = new TowerStore(loaded.dir);
    expect((await store.readMission("beta"))?.deps).toEqual(["alpha"]);
    expect((await store.readMission("alpha"))?.context).toBe("neutral");
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("context hook exposes only the role-appropriate Tower tool", async () => {
  const loaded = await load();
  try {
    const store = new TowerStore(loaded.dir);
    await store.updateState((state) => {
      state.roster["ses_final"] = { role: "reviewer", mission: null, status: "active" };
      state.roster["ses_review"] = { role: "reviewer", mission: "m1", status: "active" };
      state.roster["ses_worker"] = { role: "worker", mission: "m1", status: "active" };
      state.finalReview = {
        target: "target",
        targetTip: "target-tip",
        integrationTip: "integration-tip",
        status: "pending",
        findings: [],
        reviewerSessionID: "ses_final",
        requestedAt: "2026-01-01T00:00:00.000Z",
        closedTickets: [],
        ticketsClosed: false,
      };
    });
    const allTools = [...ALL_TOWER_TOOLS, "subagent", "question"];

    const finalReviewer = await loaded.context("ses_final", allTools);
    expect(Object.keys(finalReviewer.tools).sort()).toEqual([
      "TowerFinalReview",
      "TowerFinding",
      "TowerSend",
    ]);

    const reviewer = await loaded.context("ses_review", allTools);
    expect(Object.keys(reviewer.tools).sort()).toEqual(["TowerFinding", "TowerReview", "TowerSend"]);

    const worker = await loaded.context("ses_worker", allTools);
    expect(Object.keys(worker.tools).sort()).toEqual(["TowerComplete", "TowerFinding", "TowerSend"]);

    const outsider = await loaded.context("ses_outsider", allTools);
    expect(Object.keys(outsider.tools).sort()).toEqual(["question", "subagent"]);
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("context hook injects recent review history into the reviewer brief", async () => {
  const loaded = await load();
  try {
    const store = new TowerStore(loaded.dir);
    await store.updateState((state) => {
      state.roster["ses_review"] = { role: "reviewer", mission: "m1", status: "active" };
    });
    await store.transaction(async (tx) => {
      await tx.writeMission({
        id: "m1",
        title: "Alpha",
        status: "completed",
        kind: "build",
        base: "main",
        branch: "feat/alpha",
        slug: "alpha",
        scope: ["src/a.ts"],
        deps: [],
        tasks: [{ id: "t1", text: "implement alpha", done: true }],
        context: "",
        notes: [],
        blockers: [],
        completionTip: "tip-2",
        completionReport: "done",
        reviewRound: 2,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        worktree: null,
        owner: null,
      });
      await tx.writeReview({
        missionID: "m1",
        tip: "tip-2",
        status: "pending",
        merge: null,
        reviewerSessionID: "ses_review",
        round: 2,
        findings: [],
      });
    });
    await store.archiveReview({
      missionID: "m1",
      tip: "tip-1",
      status: "hold",
      merge: "hold",
      reviewerSessionID: "ses_old",
      round: 1,
      findings: [],
      summary: "fix the edge",
    });

    const event = await loaded.context("ses_review", [...ALL_TOWER_TOOLS]);
    const brief = event.system.find((entry) => entry.text.includes("Tower reviewer briefing"))?.text ?? "";
    expect(brief).toContain("Previous review rounds:");
    expect(brief).toContain("- Round 1: hold — fix the edge");
    expect(brief).toContain("Findings: (none)");

    const listReviewHistory = spyOn(TowerStore.prototype, "listReviewHistory").mockImplementation(async () => {
      throw new Error("boom");
    });
    try {
      const withoutHistory = await loaded.context("ses_review", [...ALL_TOWER_TOOLS]);
      expect(Object.keys(withoutHistory.tools).sort()).toEqual(["TowerFinding", "TowerReview", "TowerSend"]);
      expect(withoutHistory.system.some((entry) => entry.text.includes("Tower reviewer briefing"))).toBe(true);
    } finally {
      listReviewHistory.mockRestore();
    }
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("TowerSend and TowerFinding work for active roster workers without owner access", async () => {
  const loaded = await load();
  try {
    const store = new TowerStore(loaded.dir);
    await store.updateState((state) => {
      state.roster["ses_worker"] = { role: "worker", mission: "m1", status: "active" };
    });
    const sent = await loaded.tools.get("TowerSend")!.execute(
      { subject: "Need input", body: "please check" },
      { sessionID: "ses_worker" },
    );
    expect(sent.content).toContain("Sent inbox message");
    expect((await store.listInbox())[0]).toMatchObject({
      from: "ses_worker",
      fromRole: "worker",
      missionID: "m1",
      subject: "Need input",
      body: "please check",
      read: false,
    });
    expect(loaded.syntheticTexts.at(-1)).toContain(
      "Inbox message from worker ses_worker: Need input\nplease check",
    );

    const finding = await loaded.tools.get("TowerFinding")!.execute(
      { type: "bug", title: "Broken", details: "details here" },
      { sessionID: "ses_worker" },
    );
    expect(finding.content).toContain("Recorded bug finding");
    expect((await store.listFindings())[0]).toMatchObject({
      from: "ses_worker",
      fromRole: "worker",
      missionID: "m1",
      type: "bug",
      title: "Broken",
      details: "details here",
    });
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("server plugin warns on untested OpenCode version and surfaces it in /tower status", async () => {
  const warns: string[] = [];
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((arg) => String(arg)).join(" "));
  };
  console.log = () => undefined;
  try {
    const loaded = await load({}, "3.0.0");
    try {
      expect(
        warns.some(
          (line) =>
            line.startsWith("[tower]") &&
            line.includes("3.0.0") &&
            line.includes(">=2.6.7") &&
            line.includes("2.6.7"),
        ),
      ).toBe(true);

      await loaded.commands.get("tower")!.execute({ sessionID: "ses_tower", prompt: { text: "status" } });
      const output = loaded.syntheticTexts.at(-1) ?? "";
      expect(output).toContain("warning: OpenCode 3.0.0 is outside the supported >=2.6.7");
      expect(output).toContain('"runtimeWarning": "OpenCode 3.0.0 is outside the supported >=2.6.7');
    } finally {
      await loaded.cleanup();
    }
  } finally {
    console.warn = originalWarn;
    console.log = originalLog;
  }
}, 30000);

test("server plugin does not warn on supported 2.x OpenCode versions", async () => {
  const warns: string[] = [];
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((arg) => String(arg)).join(" "));
  };
  console.log = () => undefined;
  try {
    for (const version of ["2.6.7", "2.7.0", "2.8.1"]) {
      warns.length = 0;
      const loaded = await load({}, version);
      try {
        expect(warns.filter((line) => line.startsWith("[tower]"))).toEqual([]);
      } finally {
        await loaded.cleanup();
      }
    }
  } finally {
    console.warn = originalWarn;
    console.log = originalLog;
  }
}, 30000);

test("server plugin passes the reviewerModel option and variant to the final reviewer session", async () => {
  const reviewerModel = { providerID: "provider", id: "reviewer-model", variant: "high" };
  const loaded = await load({ reviewerModel });
  try {
    const started = await loaded.tools.get("TowerFinalize")!.execute(
      { target: "main" },
      { sessionID: "ses_tower" },
    );
    expect(started.content).toContain("Started final review");
    expect(loaded.createdSessions).toHaveLength(1);
    expect(loaded.createdSessions[0]).toMatchObject({
      agent: "general",
      model: reviewerModel,
      location: { directory: loaded.dir },
    });
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("parseSessionModelOption validates shapes and trims accepted values", () => {
  const warns: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    expect(parseSessionModelOption("workerModel", undefined)).toBeUndefined();
    const invalidValues: unknown[] = [
      null,
      ["provider", "id"],
      {},
      { providerID: "provider", id: "" },
      { providerID: "provider", id: "   " },
      { providerID: "  ", id: "id" },
      { providerID: "provider", id: "id", variant: 3 },
    ];
    for (const value of invalidValues) {
      const before = warns.length;
      expect(parseSessionModelOption("workerModel", value)).toBeUndefined();
      expect(warns).toHaveLength(before + 1);
      expect(warns.at(-1)).toContain("workerModel");
    }
    expect(warns).toHaveLength(invalidValues.length);
    expect(parseSessionModelOption("workerModel", { providerID: " provider ", id: " model " })).toEqual({
      providerID: "provider",
      id: "model",
    });
    expect(
      parseSessionModelOption("workerModel", { providerID: " provider ", id: " model ", variant: " high " }),
    ).toEqual({ providerID: "provider", id: "model", variant: "high" });
    expect(
      parseSessionModelOption("workerModel", { providerID: " provider ", id: " model ", variant: "   " }),
    ).toEqual({ providerID: "provider", id: "model" });
    expect(warns).toHaveLength(invalidValues.length);
  } finally {
    console.warn = originalWarn;
  }
});

test("server plugin creates a top-level general worker with the configured workerModel", async () => {
  const workerModel = { providerID: "provider", id: "worker-model", variant: "high" };
  const loaded = await load({ workerModel });
  try {
    const planned = await loaded.tools.get("TowerPlan")!.execute(
      { missions: [{ id: "m1", title: "Worker model", scope: ["src/m1.ts"], tasks: ["implement"] }] },
      { sessionID: "ses_tower" },
    );
    expect(planned.content).toContain("Planned 1 mission");
    const spawned = await loaded.tools.get("TowerSpawn")!.execute(
      { missionID: "m1" },
      { sessionID: "ses_tower" },
    );
    expect(spawned.content).toContain("Spawned m1");
    expect(loaded.createdSessions).toHaveLength(1);
    expect(loaded.createdSessions[0]).toMatchObject({
      agent: "general",
      model: workerModel,
      title: "Tower m1: Worker model",
      location: { directory: join(loaded.dir, ".tower", "worktrees", "worker-model") },
    });
    expect(loaded.createdSessions[0]).not.toHaveProperty("parentID");
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("server plugin reads workerModel but ignores global model, agent, and unknown options", async () => {
  const workerModel = { providerID: "p", id: "allowed-model" };
  const loaded = await load({
    workerModel,
    model: { providerID: "p", id: "forbidden-global" },
    agent: "reviewer",
    unknownOption: true,
  });
  try {
    await loaded.tools.get("TowerPlan")!.execute(
      { missions: [{ id: "m1", title: "Option whitelist", scope: ["src/m1.ts"], tasks: ["implement"] }] },
      { sessionID: "ses_tower" },
    );
    const spawned = await loaded.tools.get("TowerSpawn")!.execute({ missionID: "m1" }, { sessionID: "ses_tower" });
    expect(spawned.content).toContain("Spawned m1");
    expect(loaded.createdSessions).toHaveLength(1);
    expect(loaded.createdSessions[0]).toMatchObject({
      agent: "general",
      model: workerModel,
      location: { directory: join(loaded.dir, ".tower", "worktrees", "option-whitelist") },
    });
  } finally {
    await loaded.cleanup();
  }

  const forbiddenOnly = await load({ model: { providerID: "p", id: "forbidden-global" }, agent: "reviewer" });
  try {
    await forbiddenOnly.tools.get("TowerPlan")!.execute(
      { missions: [{ id: "m2", title: "Forbidden globals", scope: ["src/m2.ts"], tasks: ["implement"] }] },
      { sessionID: "ses_tower" },
    );
    expect((await forbiddenOnly.tools.get("TowerSpawn")!.execute(
      { missionID: "m2" }, { sessionID: "ses_tower" },
    )).content).toContain("Spawned m2");
    expect(forbiddenOnly.createdSessions[0]?.agent).toBe("general");
    expect(forbiddenOnly.createdSessions[0]?.model).toBeUndefined();
  } finally {
    await forbiddenOnly.cleanup();
  }
}, 30000);

test("single spawn model overrides stay on session creation during resume and steer", async () => {
  const loaded = await load();
  try {
    await loaded.tools.get("TowerPlan")!.execute(
      { missions: [
        { id: "m1", title: "First", scope: ["src/m1.ts"], tasks: ["implement"] },
        { id: "m2", title: "Second", scope: ["src/m2.ts"], tasks: ["implement"] },
      ] },
      { sessionID: "ses_tower" },
    );
    const firstModel = { providerID: "p", id: "m1", variant: "high" };
    const secondModel = { providerID: "p", id: "m2" };
    expect((await loaded.tools.get("TowerSpawn")!.execute(
      { missionID: "m1", model: firstModel }, { sessionID: "ses_tower" },
    )).content).toContain("Spawned m1");
    expect((await loaded.tools.get("TowerSpawn")!.execute(
      { missionID: "m2", model: secondModel }, { sessionID: "ses_tower" },
    )).content).toContain("Spawned m2");
    expect(loaded.createdSessions.map((session) => session.model)).toEqual([firstModel, secondModel]);

    expect((await loaded.tools.get("TowerMission")!.execute(
      { missionID: "m1", action: "resume" }, { sessionID: "ses_tower" },
    )).content).toContain("Resumed worker ses_created_1 for m1");
    expect((await loaded.tools.get("TowerMission")!.execute(
      { missionID: "m1", action: "steer", text: "continue" }, { sessionID: "ses_tower" },
    )).content).toContain("Sent steering message to the worker for m1");
    expect(loaded.createdSessions).toHaveLength(2);
    expect(loaded.promptedSessions.filter((prompt) => prompt.sessionID === "ses_created_1").map((prompt) => prompt.delivery)).toEqual([
      undefined,
      "steer",
      "steer",
    ]);
    for (const prompt of loaded.promptedSessions) expect(prompt).not.toHaveProperty("model");
    expect(loaded.modelSwitches).toEqual([]);
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("plugin ticket-graph mode refuses importer-free planning until the importer is enabled", async () => {
  const loaded = await load({ ticketGraph: true });
  try {
    await expect(loaded.tools.get("TowerPlanItems")!.execute({}, { sessionID: "ses_tower" })).rejects.toThrow(
      "Tower refused (importer-disabled)",
    );
  } finally {
    await loaded.cleanup();
  }

  const enabled = await load({ ticketGraph: true, workItemImporter: true });
  try {
    const preview = await enabled.tools.get("TowerPlanItems")!.execute(
      {
        items: [{ id: "alpha", title: "Alpha", deps: [], acceptance: ["implement alpha"], scope: ["src/alpha.ts"] }],
      },
      { sessionID: "ses_tower" },
    );
    expect(preview.content).toContain('"missions"');
  } finally {
    await enabled.cleanup();
  }
}, 30000);

test("server plugin ignores invalid workerModel and reviewerModel options with a warning", async () => {
  const warns: string[] = [];
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((arg) => String(arg)).join(" "));
  };
  console.log = () => undefined;
  try {
    const loaded = await load({
      workerModel: { providerID: "", id: "worker-model" },
      reviewerModel: { providerID: "provider", id: "reviewer-model", variant: 3 },
    });
    try {
      expect(warns.some((line) => line.startsWith("[tower]") && line.includes("workerModel"))).toBe(true);
      expect(warns.some((line) => line.startsWith("[tower]") && line.includes("reviewerModel"))).toBe(true);
      const started = await loaded.tools.get("TowerFinalize")!.execute(
        { target: "main" },
        { sessionID: "ses_tower" },
      );
      expect(started.content).toContain("Started final review");
      expect(loaded.createdSessions).toHaveLength(1);
      expect(loaded.createdSessions[0]?.model).toBeUndefined();
    } finally {
      await loaded.cleanup();
    }
  } finally {
    console.warn = originalWarn;
    console.log = originalLog;
  }
}, 30000);

test("server plugin ignores invalid maxRunning options with a warning", async () => {
  const warns: string[] = [];
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((arg) => String(arg)).join(" "));
  };
  console.log = () => undefined;
  try {
    const maxRunningWarnings = () =>
      warns.filter((line) => line.startsWith("[tower]") && line.includes("maxRunning")).length;
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2"]) {
      const before = maxRunningWarnings();
      const loaded = await load({ maxRunning: invalid });
      try {
        expect(maxRunningWarnings()).toBe(before + 1);
      } finally {
        await loaded.cleanup();
      }
    }
  } finally {
    console.warn = originalWarn;
    console.log = originalLog;
  }
}, 30000);

test("plugin default reviewer timeout allows retryReview only after 300000ms", async () => {
  const baseMs = 1_800_000_000_000;
  setSystemTime(new Date(baseMs));
  try {
    const loaded = await load();
    try {
      const store = new TowerStore(loaded.dir);
      await store.transaction(async (tx) => {
        await tx.writeMission({
          id: "m1", title: "Review timeout", branch: "tower/m1", base: "main",
          scope: ["src/m1.ts"], tasks: ["implement"], acceptance: ["works"],
          status: "completed", deps: [], reviewRound: 1,
          createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
        });
        await tx.writeReview({
          missionID: "m1", tip: "tip:m1", status: "pending", merge: null,
          reviewerSessionID: "ses_reviewer", round: 1, findings: [],
          requestedAt: new Date(baseMs - 299_999).toISOString(),
        });
        tx.state.roster.ses_reviewer = { role: "reviewer", mission: "m1", status: "released" };
      });
      await expect(loaded.tools.get("TowerMission")!.execute(
        { missionID: "m1", action: "retry-review" }, { sessionID: "ses_tower" },
      )).rejects.toThrow("Tower refused (review-not-timed-out)");

      setSystemTime(new Date(baseMs + 1));
      expect((await loaded.tools.get("TowerMission")!.execute(
        { missionID: "m1", action: "retry-review" }, { sessionID: "ses_tower" },
      )).content).toContain("Retried review");
    } finally {
      await loaded.cleanup();
    }
  } finally {
    setSystemTime();
  }
}, 30000);

test("server plugin ignores an invalid reviewerTimeoutMs option with a warning", async () => {
  const warns: string[] = [];
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map((arg) => String(arg)).join(" "));
  };
  console.log = () => undefined;
  try {
    const loaded = await load({ reviewerTimeoutMs: 0 });
    try {
      expect(
        warns.some((line) => line.startsWith("[tower]") && line.includes("reviewerTimeoutMs")),
      ).toBe(true);
    } finally {
      await loaded.cleanup();
    }
  } finally {
    console.warn = originalWarn;
    console.log = originalLog;
  }
}, 30000);

test("server plugin clears owner autoWake backoff on owner success but not worker success", async () => {
  const loaded = await load();
  try {
    const store = new TowerStore(loaded.dir);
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
    loaded.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_worker" } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect((await store.readState())?.autoWake).toMatchObject({
      consecutive: 3,
      pausedAt: "2026-01-01T00:01:00.000Z",
      backoffUntil: "2026-01-01T00:05:00.000Z",
      backoffKind: "overload",
      backoffFailures: 2,
    });

    loaded.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_tower" } });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await store.readState())?.autoWake?.backoffUntil === undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const state = await store.readState();
    expect(state?.autoWake).toMatchObject({ lastWakeAt: "2026-01-01T00:00:00.000Z" });
    expect(state?.autoWake?.consecutive).toBeUndefined();
    expect(state?.autoWake?.pausedAt).toBeUndefined();
    expect(state?.autoWake?.backoffUntil).toBeUndefined();
    expect(state?.autoWake?.backoffKind).toBeUndefined();
    expect(state?.autoWake?.backoffFailures).toBeUndefined();

    await seed();
    loaded.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_worker" } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect((await store.readState())?.autoWake?.consecutive).toBe(3);
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("event subscription skips malformed events and continues processing", async () => {
  const loaded = await load();
  try {
    const store = new TowerStore(loaded.dir);
    await store.updateState((state) => {
      state.autoWake = {
        lastWakeAt: "2026-01-01T00:00:00.000Z",
        consecutive: 3,
        backoffUntil: "2026-01-01T00:05:00.000Z",
      };
    });
    loaded.emitEvent({ type: "session.execution.failed", data: {} });
    loaded.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_tower" } });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await store.readState())?.autoWake?.backoffUntil === undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((await store.readState())?.autoWake?.backoffUntil).toBeUndefined();
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("server plugin serves worker transcript through TowerMission", async () => {
  const loaded = await load();
  try {
    const store = new TowerStore(loaded.dir);
    await store.transaction(async (tx) => {
      await tx.writeMission({ id: "m1", status: "active", owner: "ses_worker" } as never);
    });
    loaded.setContextMessages([
      { type: "user", text: "hello" },
      { type: "assistant", content: [{ type: "text", text: "done" }] },
    ]);

    const result = await loaded.tools.get("TowerMission")!.execute(
      { missionID: "m1", action: "transcript" },
      { sessionID: "ses_tower" },
    );

    expect(result.content).toContain("Transcript for m1 (ses_worker): 2 line(s).");
    expect(result.content).toContain("user: hello");
    expect(result.content).toContain("assistant: done");
  } finally {
    await loaded.cleanup();
  }
}, 30000);

test("core source has no skill API, skill package, tracker convention, or scratch coupling", async () => {
  const sourceDir = join(import.meta.dir, "..", "src");
  const files = (await readdir(sourceDir)).filter((file) => /\.tsx?$/.test(file));
  for (const file of files) {
    const source = await readFile(join(sourceDir, file), "utf8");
    expect(source).not.toMatch(/from\s+["'][^"']*skill|require\(["'][^"']*skill/);
    expect(source).not.toMatch(/ctx\.skill|context\.skill|\.skills\b/);
    expect(source).not.toContain("docs/agents/issue-tracker.md");
    expect(source).not.toContain(".scratch");
  }
});

test("ticket-template vocabulary stays confined to the optional importer adapter", async () => {
  const sourceDir = join(import.meta.dir, "..", "src");
  const adapter = await readFile(join(sourceDir, "importer.ts"), "utf8");
  expect(adapter).toContain("Blocked by");
  expect(adapter).toContain("What to build");
  const core = [
    "work-item.ts",
    "graph.ts",
    "mission.ts",
    "tools.ts",
    "index.ts",
    "store.ts",
    "mode.ts",
    "command.ts",
    "roles.ts",
    "git.ts",
    "lease.ts",
    "guards.ts",
    "liveness.ts",
  ];
  for (const file of core) {
    const source = await readFile(join(sourceDir, file), "utf8");
    expect(source).not.toMatch(/Blocked by|What to build|ready-for-agent|tracer bullet|\.scratch/);
  }
});
