import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkItemImporter, parseWorkItemsMarkdown } from "../src/importer";
import { createMissionService } from "../src/mission";
import { TowerStore } from "../src/store";
import { registerTowerTools } from "../src/tools";
import { createLocalTicketCloseAdapter } from "../src/ticket-close";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("to-tickets local markdown adapter", () => {
  test("parses the documented h1 fixture with an explicit scopeMap", async () => {
    const source = new URL("../docs/examples/to-tickets-work-items.md", import.meta.url);
    const markdown = await readFile(source, "utf8");

    const result = parseWorkItemsMarkdown(markdown, source.pathname, {
      "01": ["src/alpha.ts", "test/alpha.test.ts"],
      "02": ["src/beta.ts"],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.items).toEqual([
        {
          id: "01",
          title: "Alpha feature",
          deps: [],
          acceptance: ["implement alpha", "test alpha"],
          scope: ["src/alpha.ts", "test/alpha.test.ts"],
        },
        {
          id: "02",
          title: "Beta feature",
          deps: ["01"],
          acceptance: ["implement beta"],
          scope: ["src/beta.ts"],
        },
      ]);
    }
  });

  test("parses the real local issue 01 with an explicit scopeMap", async () => {
    const source = new URL("../.scratch/tower-ticket-graph/issues/01-event-driven-worker-lifecycle.md", import.meta.url);
    const markdown = await readFile(source, "utf8");

    const result = parseWorkItemsMarkdown(markdown, source.pathname, {
      "01": ["src/liveness.ts", "src/mission.ts", "test/liveness.test.ts"],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.items).toHaveLength(1);
      expect(result.data.items[0]).toMatchObject({
        id: "01",
        title: "Event-driven worker lifecycle",
        deps: [],
        scope: ["src/liveness.ts", "src/mission.ts", "test/liveness.test.ts"],
        context: "Worker and reviewer sessions wake Tower through OpenCode V2 session lifecycle signals instead of a polling loop. Steering reaches a running worker at the next step boundary, and a worker that goes idle without calling `TowerComplete` becomes visible to the controller.",
      });
      expect(result.data.items[0]!.acceptance).toHaveLength(6);
      expect(result.data.items[0]!.acceptance[0]).toBe("A worker that finishes a turn without calling `TowerComplete` produces a Tower-visible state (for example `idle-without-complete`) instead of disappearing silently.");
      expect(result.data.items[0]!.acceptance.at(-1)).toBe("Existing liveness, mission, and tool tests pass unchanged.");
    }
  });

  test("resolves numbered blockers in h2 tickets, including semicolon lists", () => {
    const markdown = [
      "## 01: Alpha feature",
      "**Blocked by:** None",
      "**Status:** ready-for-agent",
      "- [ ] implement alpha",
      "",
      "## 02: Beta feature",
      "**Blocked by:** 01 — Alpha feature",
      "**Status:** ready-for-agent",
      "- [ ] implement beta",
      "",
      "## 03: Gamma feature",
      "**Blocked by:** 01 — Alpha feature; 02 — Beta feature",
      "**Status:** ready-for-agent",
      "- [ ] implement gamma",
    ].join("\n");

    const result = parseWorkItemsMarkdown(markdown, "tickets.md", {
      "01": ["src/alpha.ts"],
      "02": ["src/beta.ts"],
      "03": ["src/gamma.ts"],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.items.map((item) => [item.id, item.deps])).toEqual([
        ["01", []],
        ["02", ["01"]],
        ["03", ["01", "02"]],
      ]);
    }
  });

  test("TowerPlanItems accepts scopeMap when previewing a local markdown source", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower to-tickets tool "));
    dirs.push(dir);
    const fixture = await readFile(new URL("../docs/examples/to-tickets-work-items.md", import.meta.url), "utf8");
    await writeFile(join(dir, "tickets.md"), fixture);
    const store = new TowerStore(dir);
    await store.updateState((state) => {
      state.mode = "on";
      state.base = "main";
      state.ownerSessionID = "ses_tower";
      state.roster.ses_tower = { role: "tower", mission: null, status: "active" };
    });
    const service = createMissionService({
      store,
      git: {} as never,
      worktree: {} as never,
      sessions: {} as never,
      notifyTower: async () => {},
      ticketGraph: true,
      importWorkItems: createWorkItemImporter(dir),
    });
    const tools = new Map<string, {
      input: { properties: Record<string, unknown> };
      execute(input: unknown, context: { sessionID: string }): Promise<{ content: string }>;
    }>();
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

    const result = await tools.get("TowerPlanItems")!.execute({
      source: "tickets.md",
      scopeMap: { "01": ["src/alpha.ts"], "02": ["src/beta.ts"] },
    }, { sessionID: "ses_tower" });

    expect(tools.get("TowerPlanItems")!.input.properties).toHaveProperty("scopeMap");
    expect(result.content).toContain('"id": "01"');
    expect(result.content).toContain('"id": "02"');
    expect(await store.listMissions()).toHaveLength(0);
  });

  test("rejects missing scope and unresolved blockers without inference", () => {
    const alpha = "# 01: Alpha feature\n**Blocked by:** None\n**Status:** ready-for-agent\n- [ ] implement alpha\n";
    const beta = "# 02: Beta feature\n**Blocked by:** 01\n**Status:** ready-for-agent\n- [ ] implement beta\n";

    expect(parseWorkItemsMarkdown(alpha, "tickets.md")).toMatchObject({ ok: false, reason: "missing-scope" });
    expect(parseWorkItemsMarkdown(alpha + "\n" + beta, "tickets.md", { "01": ["src/alpha.ts"] }))
      .toMatchObject({ ok: false, reason: "missing-scope" });
    expect(parseWorkItemsMarkdown(
      "# 01: Alpha feature\n**Blocked by:** not a ticket\n- [ ] implement alpha\n",
      "tickets.md",
      { "01": ["src/alpha.ts"] },
    )).toMatchObject({ ok: false, reason: "unknown-dep" });
    expect(parseWorkItemsMarkdown(
      "# 01: Alpha feature\n**Blocked by:** 99 — Missing ticket\n- [ ] implement alpha\n",
      "tickets.md",
      { "01": ["src/alpha.ts"] },
    )).toMatchObject({ ok: false, reason: "unknown-dep" });
  });

  test("close preserves h1 headings, bold status, CRLF, and neighboring tickets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower to-tickets close h1 "));
    dirs.push(dir);
    const source = join(dir, "tickets.md");
    const markdown = [
      "# 01: Alpha feature",
      "",
      "**Blocked by:** None",
      "**Status:** ready-for-agent",
      "- [ ] implement alpha",
      "",
      "# 02: Beta feature",
      "",
      "**Blocked by:** 01",
      "**Status:** ready-for-agent",
      "- [ ] implement beta",
      "",
    ].join("\r\n");
    const expected = markdown.replace("**Status:** ready-for-agent", "**Status:** closed");
    await writeFile(source, markdown);
    const adapter = createLocalTicketCloseAdapter(dir);

    await adapter.close({
      ticketID: "01",
      missionID: "01",
      source,
      target: "ticket-base",
      integrationTip: "integration-tip",
      idempotencyKey: "close-01",
    });

    expect(await readFile(source, "utf8")).toBe(expected);
    await adapter.close({
      ticketID: "01",
      missionID: "01",
      source,
      target: "ticket-base",
      integrationTip: "integration-tip",
      idempotencyKey: "close-01",
    });
    expect(await readFile(source, "utf8")).toBe(expected);
  });

  test("parses the documented h1 fixture with CRLF", async () => {
    const fixture = await readFile(new URL("../docs/examples/to-tickets-work-items.md", import.meta.url), "utf8");
    const result = parseWorkItemsMarkdown(fixture.replaceAll("\n", "\r\n"), "tickets.md", {
      "01": ["src/alpha.ts"],
      "02": ["src/beta.ts"],
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.items.map((item) => item.id)).toEqual(["01", "02"]);
  });

  test("close preserves h2 headings, bold status, and LF", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower to-tickets close h2 "));
    dirs.push(dir);
    const source = join(dir, "tickets.md");
    const markdown = [
      "## 01: Alpha feature",
      "",
      "**Blocked by:** None",
      "- **Status:** ready-for-agent",
      "- [ ] implement alpha",
      "",
      "## 02: Beta feature",
      "",
      "**Blocked by:** 01",
      "- **Status:** ready-for-agent",
      "- [ ] implement beta",
      "",
    ].join("\n");
    const expected = markdown.replace("- **Status:** ready-for-agent", "- **Status:** closed");
    await writeFile(source, markdown);
    const adapter = createLocalTicketCloseAdapter(dir);

    await adapter.close({
      ticketID: "01",
      missionID: "01",
      source,
      target: "ticket-base",
      integrationTip: "integration-tip",
      idempotencyKey: "close-01",
    });

    expect(await readFile(source, "utf8")).toBe(expected);
  });
});
