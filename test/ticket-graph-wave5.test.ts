import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitPort } from "../src/git";
import {
  createMissionService,
  type FinalizeResult,
  type Mission,
  type MissionService,
  type PermissionRule,
  type SessionPort,
  type TicketCloseAdapter,
  type WorktreePort,
} from "../src/mission";
import { TowerStore } from "../src/store";
import { createTowerMode } from "../src/mode";
import { registerTowerTools } from "../src/tools";
import { createWorkItemImporter, type WorkItemImporter } from "../src/importer";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

class FinalizeGit implements GitPort {
  readonly branches = new Set(["main", "target", "other"]);
  readonly current = new Map<string, string>();
  readonly heads = new Map<string, string>([
    ["canonical", "integration-tip"],
    ["main", "integration-tip"],
    ["target", "target-tip"],
    ["other", "other-tip"],
  ]);
  readonly branchHeads = new Map<string, string>([
    ["main", "integration-tip"],
    ["target", "target-tip"],
    ["other", "other-tip"],
  ]);
  dirty: string[] = [];
  ancestry = true;
  constructor(private readonly canonical: string) {}

  async currentBranch(cwd = "canonical"): Promise<string | null> {
    return this.current.get(cwd === this.canonical ? "canonical" : cwd) ?? "main";
  }
  async branchExists(name: string): Promise<boolean> {
    return this.branches.has(name);
  }
  async branchTip(name: string): Promise<string> {
    return this.branchHeads.get(name) ?? `tip:${name}`;
  }
  async head(cwd: string): Promise<string> {
    return this.heads.get(cwd === this.canonical ? "canonical" : cwd) ?? `tip:${cwd}`;
  }
  async isClean(): Promise<boolean> {
    return this.dirty.length === 0;
  }
  async isAncestor(): Promise<boolean> {
    return this.ancestry;
  }
  async hasCommitsSince(): Promise<boolean> {
    return true;
  }
  async changedFiles(): Promise<string[]> {
    return [];
  }
  async dirtyFiles(): Promise<string[]> {
    return this.dirty;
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

class FinalizeWorktrees implements WorktreePort {
  readonly created: string[] = [];
  constructor(private readonly root: string) {}
  async create(input: { name: string; ref: string }): Promise<{ directory: string }> {
    const directory = join(this.root, "worktrees with spaces", input.name);
    this.created.push(directory);
    return { directory };
  }
  async list(): Promise<Array<{ directory: string }>> {
    return this.created.map((directory) => ({ directory }));
  }
  async refresh(): Promise<void> {}
  async remove(): Promise<void> {}
}

class FinalizeSessions implements SessionPort {
  readonly created: Array<{
    id: string;
    directory: string;
    title: string;
    permissions: PermissionRule[];
  }> = [];
  readonly prompts: Array<{ sessionID: string; text: string; delivery?: "steer" | "queue" }> = [];
  readonly interrupted: string[] = [];
  private count = 0;

  async create(input: {
    agent: string;
    directory: string;
    title: string;
    permissions: PermissionRule[];
  }): Promise<string> {
    const id = `ses_${++this.count}`;
    this.created.push({ id, directory: input.directory, title: input.title, permissions: input.permissions });
    return id;
  }
  async prompt(input: { sessionID: string; text: string; delivery?: "steer" | "queue" }): Promise<void> {
    this.prompts.push(input);
  }
  async interrupt(sessionID: string): Promise<void> {
    this.interrupted.push(sessionID);
  }
  async inspect(): Promise<{ running: boolean }> {
    return { running: false };
  }
}

async function harness(options: {
  ticketGraph?: boolean;
  closeTicket?: TicketCloseAdapter;
  importWorkItems?: WorkItemImporter;
  workItemSource?: string;
  existingDir?: string;
} = {}) {
  const dir = options.existingDir ?? await mkdtemp(join(tmpdir(), "tower finalize "));
  if (!options.existingDir) dirs.push(dir);
  const store = new TowerStore(dir);
  await store.updateState((state) => {
    state.mode = "on";
    state.base = "main";
    state.ownerSessionID = "ses_tower";
    state.roster.ses_tower = { role: "tower", mission: null, status: "active" };
  });
  const git = new FinalizeGit(store.canonical);
  const worktree = new FinalizeWorktrees(dir);
  const sessions = new FinalizeSessions();
  const notifications: string[] = [];
  const service = createMissionService({
    store,
    git,
    worktree,
    sessions,
    notifyTower: async (text) => { notifications.push(text); },
    ticketGraph: options.ticketGraph ?? true,
    ...(options.closeTicket ? { closeTicket: options.closeTicket } : {}),
    ...(options.importWorkItems ? { importWorkItems: options.importWorkItems } : {}),
    ...(options.workItemSource ? { workItemSource: options.workItemSource } : {}),
  });
  return { dir, store, git, worktree, sessions, notifications, service };
}

const ITEMS = [
  { id: "alpha", title: "Alpha", acceptance: ["alpha works"], scope: ["src\\alpha.ts"] },
  { id: "beta", title: "Beta", deps: ["alpha"], acceptance: ["beta works"], scope: ["src/beta.ts"] },
];

async function plan(service: MissionService): Promise<void> {
  const result = await service.planItems({ items: ITEMS, apply: true });
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
}

async function terminalGraph(
  store: TowerStore,
  service: MissionService,
  options: { betaAbandoned?: boolean } = {},
): Promise<void> {
  await plan(service);
  await store.transaction(async (tx) => {
    const alpha = (await tx.readMission("alpha")) as Mission;
    await tx.writeMission({ ...alpha, status: "merged", mergedTip: "integration-tip" });
    const beta = (await tx.readMission("beta")) as Mission;
    await tx.writeMission(
      options.betaAbandoned
        ? { ...beta, status: "abandoned" }
        : { ...beta, status: "merged", mergedTip: "integration-tip" },
    );
  });
}

async function finalize(service: MissionService, target = "target"): Promise<FinalizeResult> {
  const result = await service.finalize({ target });
  if (!result.ok || !result.data) throw new Error(`${result.ok ? "no-data" : result.reason}: ${result.message}`);
  return result.data;
}

describe("ticket graph finalize", () => {
  test("default build mode finalizes and keeps non-ticket missions retained", async () => {
    const { service, store, sessions } = await harness({ ticketGraph: false });
    const planned = await service.plan({
      missions: [{ id: "alpha", title: "Alpha", scope: ["src/alpha.ts"], tasks: ["implement alpha"] }],
    });
    expect(planned.ok).toBe(true);
    await store.transaction(async (tx) => {
      const alpha = (await tx.readMission("alpha")) as Mission;
      await tx.writeMission({ ...alpha, status: "merged", mergedTip: "integration-tip" });
    });

    const pending = await finalize(service);
    expect(pending.finalReview.status).toBe("pending");
    expect(sessions.created).toHaveLength(1);
    expect(await store.readMission("alpha")).toMatchObject({ status: "merged" });
    expect((await store.readMission("alpha"))?.ticketStatus).toBeUndefined();

    const submitted = await service.submitFinalReview({
      sessionID: pending.finalReview.reviewerSessionID!,
      status: "clean",
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok || !submitted.data) throw new Error("expected successful result with data");
    expect(submitted.data.finalReview).toMatchObject({ ticketsClosed: true, closedTickets: [] });
    expect(submitted.data.report).toMatchObject({ merged: ["alpha"], abandoned: [], status: "clean" });
    expect(submitted.data.report.tickets).toEqual([
      { missionID: "alpha", status: "retained" },
    ]);
    expect((await store.readMission("alpha"))?.ticketStatus).toBeUndefined();
  });

  test("repeated finalize without ticket missions does not rewrite state or append closeout logs", async () => {
    const { service, store } = await harness({ ticketGraph: false });
    await service.plan({
      missions: [{ id: "alpha", title: "Alpha", scope: ["src/alpha.ts"], tasks: ["implement alpha"] }],
    });
    await store.transaction(async (tx) => {
      const alpha = (await tx.readMission("alpha")) as Mission;
      await tx.writeMission({ ...alpha, status: "merged", mergedTip: "integration-tip" });
    });
    const pending = await finalize(service);
    const submitted = await service.submitFinalReview({
      sessionID: pending.finalReview.reviewerSessionID!,
      status: "clean",
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok || !submitted.data) throw new Error("expected successful result with data");

    const logBefore = await readFile(store.paths.log, "utf8");
    const stateBefore = await readFile(store.paths.state, "utf8");
    expect(logBefore.match(/final-tickets-closed/g)).toHaveLength(1);

    const repeated = await finalize(service);
    expect(repeated.finalReview).toEqual(submitted.data.finalReview);
    expect(repeated.report).toEqual(submitted.data.report);
    expect(await readFile(store.paths.log, "utf8")).toBe(logBefore);
    expect(await readFile(store.paths.state, "utf8")).toBe(stateBefore);
  });

  test("mixed ticket-backed and plain build missions close only ticket-backed missions", async () => {
    const closes: string[] = [];
    const adapter: TicketCloseAdapter = {
      async close(input) {
        closes.push(input.missionID);
      },
    };
    const { service, store } = await harness({ closeTicket: adapter });
    expect(
      (
        await service.planItems({
          items: [{ id: "alpha", title: "Alpha", acceptance: ["alpha works"], scope: ["src/alpha.ts"] }],
          apply: true,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await service.plan({
          missions: [{ id: "plain", title: "Plain build", scope: ["src/plain.ts"], tasks: ["implement plain"] }],
        })
      ).ok,
    ).toBe(true);
    await store.transaction(async (tx) => {
      for (const id of ["alpha", "plain"]) {
        const mission = (await tx.readMission(id)) as Mission;
        await tx.writeMission({ ...mission, status: "merged", mergedTip: "integration-tip" });
      }
    });

    const pending = await finalize(service);
    const submitted = await service.submitFinalReview({
      sessionID: pending.finalReview.reviewerSessionID!,
      status: "clean",
    });

    expect(submitted.ok).toBe(true);
    if (!submitted.ok || !submitted.data) throw new Error("expected successful result with data");
    expect(closes).toEqual(["alpha"]);
    expect(submitted.data.finalReview).toMatchObject({ ticketsClosed: true, closedTickets: ["alpha"] });
    expect(submitted.data.report.tickets).toEqual([
      { missionID: "alpha", ticketID: "alpha", status: "closed" },
      { missionID: "plain", status: "retained" },
    ]);
    expect(await store.readMission("alpha")).toMatchObject({ ticketStatus: "closed" });
    expect((await store.readMission("plain"))?.ticketStatus).toBeUndefined();
  });

  test("open missions are listed and no reviewer is created", async () => {
    const { service, sessions } = await harness();
    await plan(service);

    const result = await service.finalize({ target: "target" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failed finalize");
    expect(result.reason).toBe("open-missions");
    expect(result.message).toContain("alpha (planned)");
    expect(result.message).toContain("beta (planned)");
    expect(sessions.created).toHaveLength(0);
  });

  test("a dirty integration checkout is refused", async () => {
    const { service, store, git, sessions } = await harness();
    await terminalGraph(store, service);
    git.dirty = ["src\\uncommitted.ts"];

    const result = await service.finalize({ target: "target" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failed finalize");
    expect(result.reason).toBe("base-dirty");
    expect(result.message).toContain("src/uncommitted.ts");
    expect(sessions.created).toHaveLength(0);
  });

  test("the integration checkout must be on the recorded base", async () => {
    const { service, store, git, sessions } = await harness();
    await terminalGraph(store, service);
    git.current.set("canonical", "other");

    const result = await service.finalize({ target: "target" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failed result");
    expect(result.reason).toBe("base-mismatch");
    expect(sessions.created).toHaveLength(0);
  });

  test("missing, invalid, and non-ancestor targets are refused", async () => {
    const { service, store, git, sessions } = await harness();
    await terminalGraph(store, service);

    const missing = await service.finalize({ target: "missing" });
    expect(missing.ok).toBe(false);
    if (missing.ok) throw new Error("expected failed result");
    expect(missing.reason).toBe("target-missing");

    const invalid = await service.finalize({ target: "--force" });
    expect(invalid.ok).toBe(false);
    if (invalid.ok) throw new Error("expected failed result");
    expect(invalid.reason).toBe("invalid-target");

    git.ancestry = false;
    const unrelated = await service.finalize({ target: "other" });
    expect(unrelated.ok).toBe(false);
    if (unrelated.ok) throw new Error("expected failed result");
    expect(unrelated.reason).toBe("target-not-ancestor");
    expect(sessions.created).toHaveLength(0);
  });

  test("pending finalize creates one read-only reviewer and is idempotent", async () => {
    const { service, store, sessions } = await harness();
    await terminalGraph(store, service);

    const first = await finalize(service);
    const second = await finalize(service);

    expect(first.finalReview).toMatchObject({
      target: "target",
      targetTip: "target-tip",
      integrationTip: "integration-tip",
      status: "pending",
      ticketsClosed: false,
    });
    expect(second.finalReview).toEqual(first.finalReview);
    expect(sessions.created).toHaveLength(1);
    expect(sessions.prompts).toHaveLength(1);
    expect(sessions.created[0]).toMatchObject({ directory: store.canonical, title: "Tower final review target" });
    const finalReviewerPermissions = sessions.created[0]!.permissions;
    expect(finalReviewerPermissions).toEqual(
      expect.arrayContaining([
        { action: "edit", resource: "*", effect: "deny" },
        { action: "TowerFinalize", resource: "*", effect: "deny" },
        { action: "TowerReview", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
      ]),
    );
    expect(finalReviewerPermissions.some((rule) => rule.action === "TowerFinalReview")).toBe(false);
    expect(sessions.prompts[0]!.text).toContain("git diff target..integration-tip");
    expect(sessions.prompts[0]!.text).toContain("TowerFinalReview");
    const status = await service.status();
    expect(status.ok).toBe(true);
    if (!status.ok || !status.data) throw new Error("expected status data");
    expect(status.data).toMatchObject({ finalReview: first.finalReview });
  });

  test("only the exact pending reviewer can submit a verdict", async () => {
    const { service, store } = await harness();
    await terminalGraph(store, service);
    const pending = await finalize(service);
    const reviewerID = pending.finalReview.reviewerSessionID!;

    const wrong = await service.submitFinalReview({ sessionID: "ses_other", status: "clean" });
    expect(wrong.ok).toBe(false);
    if (wrong.ok) throw new Error("expected failed result");
    expect(wrong.reason).toBe("not-final-reviewer");

    const clean = await service.submitFinalReview({ sessionID: reviewerID, status: "clean", summary: "integrated", findings: [] });
    expect(clean.ok).toBe(true);
    const repeated = await service.submitFinalReview({ sessionID: reviewerID, status: "clean" });
    expect(repeated.ok).toBe(false);
    if (repeated.ok) throw new Error("expected failed result");
    expect(repeated.reason).toBe("no-pending-final-review");
  });

  test("a clean verdict closes every local ticket through the adapter and reports it", async () => {
    const closes: Array<{ ticketID: string; missionID: string; target: string; integrationTip: string; idempotencyKey: string }> = [];
    const adapter: TicketCloseAdapter = {
      async close(input) { closes.push(input); },
    };
    const { service, store, sessions, notifications } = await harness({ closeTicket: adapter });
    await terminalGraph(store, service);
    const pending = await finalize(service);

    const submitted = await service.submitFinalReview({
      sessionID: pending.finalReview.reviewerSessionID!,
      status: "clean",
      summary: "integration is clean",
      findings: ["non-blocking note"],
    });

    expect(submitted.ok).toBe(true);
    if (!submitted.ok || !submitted.data) throw new Error("expected successful result with data");
    expect(submitted.data.finalReview).toMatchObject({
      status: "clean",
      summary: "integration is clean",
      findings: ["non-blocking note"],
      ticketsClosed: true,
      closedTickets: ["alpha", "beta"],
    });
    expect(submitted.data.report).toMatchObject({ status: "clean", target: "target", integrationTip: "integration-tip" });
    expect(submitted.data.report.tickets).toEqual([
      { missionID: "alpha", ticketID: "alpha", status: "closed" },
      { missionID: "beta", ticketID: "beta", status: "closed" },
    ]);
    expect(closes.map((entry) => entry.missionID)).toEqual(["alpha", "beta"]);
    expect(closes.every((entry) => entry.target === "target" && entry.integrationTip === "integration-tip")).toBe(true);
    expect(new Set(closes.map((entry) => entry.idempotencyKey)).size).toBe(2);
    expect(await store.readMission("alpha")).toMatchObject({ ticketStatus: "closed" });
    expect(await store.readMission("beta")).toMatchObject({ ticketStatus: "closed" });
    expect((await store.readState())!.roster[pending.finalReview.reviewerSessionID!]).toMatchObject({ role: "reviewer", status: "released" });
    expect(notifications.some((text) => text.includes("Final review clean"))).toBe(true);

    const repeated = await finalize(service);
    expect(repeated.finalReview).toEqual(submitted.data.finalReview);
    expect(repeated.report).toEqual(submitted.data.report);
    expect(sessions.created).toHaveLength(1);
    expect(closes).toHaveLength(2);
  });

  test("an abandoned mission retains its ticket instead of closing it", async () => {
    const closes: string[] = [];
    const adapter: TicketCloseAdapter = { async close(input) { closes.push(input.missionID); } };
    const { service, store } = await harness({ closeTicket: adapter });
    await terminalGraph(store, service, { betaAbandoned: true });
    const pending = await finalize(service);

    const submitted = await service.submitFinalReview({
      sessionID: pending.finalReview.reviewerSessionID!,
      status: "clean",
      findings: [],
    });

    expect(submitted.ok).toBe(true);
    if (!submitted.ok || !submitted.data) throw new Error("expected successful result with data");
    expect(submitted.data.finalReview).toMatchObject({ ticketsClosed: true, closedTickets: ["alpha"] });
    expect(submitted.data.report.abandoned).toEqual(["beta"]);
    expect(submitted.data.report.tickets).toEqual([
      { missionID: "alpha", ticketID: "alpha", status: "closed" },
      { missionID: "beta", ticketID: "beta", status: "retained" },
    ]);
    expect(closes).toEqual(["alpha"]);
    expect(await store.readMission("beta")).toMatchObject({ ticketStatus: "open" });
  });

  test("a clean finalize writes closed status back to imported markdown tickets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower finalize markdown "));
    dirs.push(dir);
    const source = join(dir, "tickets.md");
    const markdown = [
      "# Tickets",
      "",
      "## alpha: Alpha",
      "- Status: ready",
      "- Scope: src\\alpha.ts",
      "- Acceptance:",
      "  - alpha works",
      "",
      "## beta: Beta",
      "- Deps: alpha",
      "- Status: ready",
      "- Scope: src/beta.ts",
      "- Acceptance:",
      "  - beta works",
      "",
    ].join("\r\n");
    await writeFile(source, markdown);
    const { service, store, git, sessions } = await harness({
      existingDir: dir,
      importWorkItems: createWorkItemImporter(dir),
      workItemSource: "tickets.md",
    });

    const applied = await service.importItems({ apply: true });
    expect(applied.ok).toBe(true);
    expect(await store.readMission("alpha")).toMatchObject({ ticketSource: source, ticketStatus: "open" });
    await store.transaction(async (tx) => {
      const alpha = (await tx.readMission("alpha")) as Mission;
      await tx.writeMission({ ...alpha, status: "merged", mergedTip: "integration-tip" });
      const beta = (await tx.readMission("beta")) as Mission;
      await tx.writeMission({ ...beta, status: "merged", mergedTip: "integration-tip" });
    });
    const pending = await finalize(service);

    const submitted = await service.submitFinalReview({
      sessionID: pending.finalReview.reviewerSessionID!,
      status: "clean",
      findings: [],
    });

    expect(submitted).toMatchObject({ ok: true });
    if (!submitted.ok || !submitted.data) throw new Error("expected successful result with data");
    expect(submitted.data.finalReview).toMatchObject({ ticketsClosed: true, closedTickets: ["alpha", "beta"] });
    const updated = await readFile(source, "utf8");
    expect(updated.match(/- Status: closed/g)).toHaveLength(2);
    expect(updated).not.toContain("- Status: ready");
    expect(updated).toContain("\r\n");
    expect(await store.readMission("alpha")).toMatchObject({ ticketStatus: "closed", ticketSource: source });
    expect(await store.readMission("beta")).toMatchObject({ ticketStatus: "closed", ticketSource: source });
    expect(sessions.created).toHaveLength(1);

    git.dirty = ["tickets.md"];
    const repeated = await service.finalize({ target: "target" });
    expect(repeated.ok).toBe(true);
    if (!repeated.ok || !repeated.data) throw new Error("expected repeated finalize data");
    expect(repeated.data.finalReview).toEqual(submitted.data.finalReview);
    expect(repeated.data.report).toEqual(submitted.data.report);
    expect(sessions.created).toHaveLength(1);

    git.dirty = ["src/unrelated.ts"];
    const blocked = await service.finalize({ target: "target" });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) throw new Error("expected failed result");
    expect(blocked.reason).toBe("base-dirty");
  });

  test("a hold verdict records findings and leaves tickets open", async () => {
    const closes: string[] = [];
    const { service, store } = await harness({ closeTicket: { async close(input) { closes.push(input.missionID); } } });
    await terminalGraph(store, service);
    const pending = await finalize(service);

    const submitted = await service.submitFinalReview({
      sessionID: pending.finalReview.reviewerSessionID!,
      status: "hold",
      summary: "integration regression",
      findings: ["alpha breaks beta"],
    });

    expect(submitted.ok).toBe(true);
    if (!submitted.ok || !submitted.data) throw new Error("expected successful result with data");
    expect(submitted.data.finalReview).toMatchObject({ status: "hold", ticketsClosed: false, closedTickets: [] });
    expect(submitted.data.report.tickets.every((ticket) => ticket.status === "retained")).toBe(true);
    expect(closes).toEqual([]);
    expect(await store.readMission("alpha")).toMatchObject({ ticketStatus: "open" });
    const repeated = await finalize(service);
    expect(repeated.finalReview.status).toBe("hold");
  });

  test("the default local adapter closes tickets without an external integration", async () => {
    const { service, store } = await harness();
    await terminalGraph(store, service);
    const pending = await finalize(service);

    const submitted = await service.submitFinalReview({ sessionID: pending.finalReview.reviewerSessionID!, status: "clean" });

    expect(submitted.ok).toBe(true);
    expect(await store.readMission("alpha")).toMatchObject({ ticketStatus: "closed" });
    expect(await store.readMission("beta")).toMatchObject({ ticketStatus: "closed" });
    expect((await store.readState())!.finalReview).toMatchObject({ status: "clean", ticketsClosed: true });
  });

  test("verdict submission rechecks base cleanliness, branch, head, and target tip", async () => {
    const { service, store, git } = await harness();
    await terminalGraph(store, service);
    const pending = await finalize(service);
    const reviewerID = pending.finalReview.reviewerSessionID!;
    git.dirty = ["src/late.ts"];

    const dirty = await service.submitFinalReview({ sessionID: reviewerID, status: "clean" });
    expect(dirty.ok).toBe(false);
    if (dirty.ok) throw new Error("expected failed result");
    expect(dirty.reason).toBe("base-dirty");

    git.dirty = [];
    git.current.set("canonical", "other");
    const wrongBranch = await service.submitFinalReview({ sessionID: reviewerID, status: "clean" });
    expect(wrongBranch.ok).toBe(false);
    if (wrongBranch.ok) throw new Error("expected failed result");
    expect(wrongBranch.reason).toBe("base-mismatch");

    git.current.set("canonical", "main");
    git.heads.set("canonical", "moved-integration-tip");
    const movedBase = await service.submitFinalReview({ sessionID: reviewerID, status: "clean" });
    expect(movedBase.ok).toBe(false);
    if (movedBase.ok) throw new Error("expected failed result");
    expect(movedBase.reason).toBe("tip-moved");

    git.heads.set("canonical", "integration-tip");
    git.branchHeads.set("target", "moved-target-tip");
    const movedTarget = await service.submitFinalReview({ sessionID: reviewerID, status: "clean" });
    expect(movedTarget.ok).toBe(false);
    if (movedTarget.ok) throw new Error("expected failed result");
    expect(movedTarget.reason).toBe("tip-moved");
    expect((await store.readState())!.finalReview).toMatchObject({ status: "pending" });
  });

  test("a changed integration tip starts a fresh review without reclosing tickets", async () => {
    const closes: string[] = [];
    const { service, store, git, sessions } = await harness({ closeTicket: { async close(input) { closes.push(input.missionID); } } });
    await terminalGraph(store, service);
    const first = await finalize(service);
    expect((await service.submitFinalReview({ sessionID: first.finalReview.reviewerSessionID!, status: "clean" })).ok).toBe(true);

    git.branchHeads.set("main", "integration-tip-2");
    git.heads.set("main", "integration-tip-2");
    git.heads.set("canonical", "integration-tip-2");
    const second = await finalize(service);

    expect(second.finalReview).toMatchObject({ integrationTip: "integration-tip-2", status: "pending", closedTickets: ["alpha", "beta"] });
    expect(second.finalReview.reviewerSessionID).not.toBe(first.finalReview.reviewerSessionID);
    expect(sessions.created).toHaveLength(2);
    expect(closes).toEqual(["alpha", "beta"]);
  });

  test("an adapter failure keeps the clean verdict and retries only unclosed tickets", async () => {
    const closes: string[] = [];
    let failBeta = true;
    const adapter: TicketCloseAdapter = {
      async close(input) {
        if (input.missionID === "beta" && failBeta) {
          failBeta = false;
          throw new Error("local ticket store unavailable");
        }
        closes.push(input.missionID);
      },
    };
    const { service, store, sessions } = await harness({ closeTicket: adapter });
    await terminalGraph(store, service);
    const pending = await finalize(service);

    const submitted = await service.submitFinalReview({ sessionID: pending.finalReview.reviewerSessionID!, status: "clean" });
    expect(submitted.ok).toBe(false);
    if (submitted.ok) throw new Error("expected failed result");
    expect(submitted.reason).toBe("ticket-close-failed");
    expect((await store.readState())!.finalReview).toMatchObject({ status: "clean", ticketsClosed: false, closedTickets: ["alpha"] });

    const retried = await finalize(service);
    expect(retried.finalReview).toMatchObject({ status: "clean", ticketsClosed: true, closedTickets: ["alpha", "beta"] });
    expect(closes).toEqual(["alpha", "beta"]);
    expect(sessions.created).toHaveLength(1);
  });

  test("registered tools finalize through the exact reviewer and mode status exposes the verdict", async () => {
    const { service, store, git } = await harness();
    await terminalGraph(store, service);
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

    expect(tools.has("TowerFinalize")).toBe(true);
    expect(tools.has("TowerFinalReview")).toBe(true);
    const started = await tools.get("TowerFinalize")!.execute({ target: "target" }, { sessionID: "ses_tower" });
    expect(started.content).toContain("Started final review");
    const reviewerID = (await store.readState())!.finalReview!.reviewerSessionID!;
    await expect(
      tools.get("TowerFinalReview")!.execute({ status: "clean" }, { sessionID: "ses_tower" }),
    ).rejects.toThrow("not-final-reviewer");
    const clean = await tools.get("TowerFinalReview")!.execute(
      { status: "clean", summary: "registered tool path", findings: [] },
      { sessionID: reviewerID },
    );
    expect(clean.content).toContain("Final review clean");

    const mode = createTowerMode({ store, git, isSessionActive: async () => true });
    expect((await mode.status()).finalReview).toMatchObject({
      target: "target",
      status: "clean",
      ticketsClosed: true,
      closedTickets: ["alpha", "beta"],
    });
  });
});
