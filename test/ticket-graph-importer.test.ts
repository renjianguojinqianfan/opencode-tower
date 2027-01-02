import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import {
  createWorkItemImporter,
  parseWorkItemsJson,
  parseWorkItemsMarkdown,
  type WorkItemImporter,
} from "../src/importer";
import { TowerStore } from "../src/store";
import { registerTowerTools } from "../src/tools";
import type { Mission } from "../src/mission";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

class ImportGit implements GitPort {
  readonly branches = new Set(["main"]);
  async currentBranch(): Promise<string> { return "main"; }
  async branchExists(name: string): Promise<boolean> { return this.branches.has(name); }
  async branchTip(name: string): Promise<string> { return `tip:${name}`; }
  async head(): Promise<string> { return "tip:main"; }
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

class ImportWorktrees implements WorktreePort {
  async create(): Promise<{ directory: string }> { throw new Error("not used"); }
  async list(): Promise<Array<{ directory: string }>> { return []; }
  async refresh(): Promise<void> {}
  async remove(): Promise<void> {}
}

class ImportSessions implements SessionPort {
  async create(_input: {
    agent: string;
    directory: string;
    title: string;
    permissions: PermissionRule[];
  }): Promise<string> { throw new Error("not used"); }
  async prompt(): Promise<void> {}
}

async function harness(importer?: WorkItemImporter, workItemSource?: string, existingDir?: string) {
  const dir = existingDir ?? await mkdtemp(join(tmpdir(), "tower importer with spaces "));
  if (!existingDir) dirs.push(dir);
  const store = new TowerStore(dir);
  await store.updateState((state) => {
    state.mode = "on";
    state.base = "main";
    state.ownerSessionID = "ses_tower";
    state.roster.ses_tower = { role: "tower", mission: null, status: "active" };
  });
  const service: MissionService = createMissionService({
    store,
    git: new ImportGit(),
    worktree: new ImportWorktrees(),
    sessions: new ImportSessions(),
    notifyTower: async () => {},
    ticketGraph: true,
    ...(importer ? { importWorkItems: importer } : {}),
    ...(workItemSource ? { workItemSource } : {}),
  });
  return { dir, store, service };
}

const MARKDOWN = [
  "# Work Items",
  "",
  "## alpha: Alpha feature",
  "- Deps: none",
  "- Scope: src\\alpha.ts, test/alpha.test.ts",
  "- Acceptance:",
  "  - implement alpha",
  "  - test alpha",
  "- Context: return alpha",
  "",
  "## beta: Beta feature",
  "- Deps: alpha",
  "- Scope: src/beta.ts",
  "- Acceptance:",
  "  - implement beta",
].join("\r\n");

const JSON_ITEMS = [
  { id: "alpha", title: "Alpha feature", acceptance: ["implement alpha"], scope: ["src/alpha.ts"] },
  { id: "beta", title: "Beta feature", deps: ["alpha"], acceptance: ["implement beta"], scope: ["src/beta.ts"] },
];

describe("optional local work item importer", () => {
  test("reads array and items-wrapper JSON formats", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower json "));
    dirs.push(dir);
    await writeFile(join(dir, "items.json"), JSON.stringify(JSON_ITEMS));
    await writeFile(join(dir, "wrapped.json"), JSON.stringify({ items: JSON_ITEMS }));
    const importer = createWorkItemImporter(dir);
    for (const source of ["items.json", "wrapped.json"]) {
      const result = await importer.read({ source });
      expect(result.ok).toBe(true);
      if (!result.ok || !result.data) throw new Error("expected imported JSON data");
      expect(result.data.items).toEqual(JSON_ITEMS);
      expect(result.data.format).toBe("json");
    }
  });

  test("reads minimal markdown with CRLF and Windows scope paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower markdown "));
    dirs.push(dir);
    await writeFile(join(dir, "tickets.md"), MARKDOWN);
    const result = await createWorkItemImporter(dir).read({ source: "tickets.md" });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.data) throw new Error("expected imported markdown data");
    expect(result.data.items.map((item) => item.id)).toEqual(["alpha", "beta"]);
    expect(result.data.items[1]!.deps).toEqual(["alpha"]);
    expect(result.data.items[0]!.scope).toEqual(["src\\alpha.ts", "test/alpha.test.ts"]);
    expect(result.data.items[0]!.acceptance).toEqual(["implement alpha", "test alpha"]);
  });

  test("reads a markdown directory with a file pattern and validates cross-file deps", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower markdown directory "));
    dirs.push(dir);
    const tickets = join(dir, "tickets");
    await mkdir(tickets);
    await writeFile(join(tickets, "01-alpha.md"), MARKDOWN.split("## beta:")[0]!);
    await writeFile(join(tickets, "02-beta.md"), "## beta: Beta feature" + MARKDOWN.split("## beta:")[1]!);
    await writeFile(join(tickets, "notes.txt"), "not a ticket");

    const result = await createWorkItemImporter(dir).read({ source: "tickets", format: "markdown", pattern: "*.md" });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok || !result.data) throw new Error("expected imported directory data");
    expect(result.data.items.map((item) => item.id)).toEqual(["alpha", "beta"]);
    expect(result.data.items[1]!.deps).toEqual(["alpha"]);
    expect(result.data.sources.alpha).toBe(join(tickets, "01-alpha.md"));
    expect(result.data.sources.beta).toBe(join(tickets, "02-beta.md"));
  });

  test("returns clear errors for missing, malformed, duplicate, unknown-dep and missing-scope input", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower invalid import "));
    dirs.push(dir);
    const importer = createWorkItemImporter(dir);
    expect(await importer.read({ source: "missing.json" })).toMatchObject({ ok: false, reason: "source-not-found" });
    await writeFile(join(dir, "bad.json"), "{");
    expect(await importer.read({ source: "bad.json" })).toMatchObject({ ok: false, reason: "invalid-json" });
    await writeFile(join(dir, "duplicate.json"), JSON.stringify([JSON_ITEMS[0], JSON_ITEMS[0]]));
    expect(await importer.read({ source: "duplicate.json" })).toMatchObject({ ok: false, reason: "duplicate-id" });
    await writeFile(join(dir, "unknown.json"), JSON.stringify([{ ...JSON_ITEMS[0], deps: ["missing"] }]));
    expect(await importer.read({ source: "unknown.json" })).toMatchObject({ ok: false, reason: "unknown-dep" });
    const markdown = "## alpha: Alpha\n- Deps: none\n- Acceptance:\n  - implement alpha\n";
    expect(parseWorkItemsMarkdown(markdown, "input.md")).toMatchObject({ ok: false, reason: "missing-scope" });
    expect(parseWorkItemsJson("{}", "input.json")).toMatchObject({ ok: false, reason: "invalid-json" });
  });

  test("disabled importer short-circuits before reading and returns importer-disabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower disabled import "));
    dirs.push(dir);
    await writeFile(join(dir, "items.json"), JSON.stringify(JSON_ITEMS));
    const disabled = await harness(undefined, "items.json", dir);
    expect(await disabled.service.importItems({})).toMatchObject({ ok: false, reason: "importer-disabled" });
    expect(await disabled.service.importItems({ source: "items.json" })).toMatchObject({ ok: false, reason: "importer-disabled" });
    expect(await disabled.store.listMissions()).toEqual([]);

    const enabled = await harness(createWorkItemImporter(dir), "items.json", dir);
    const imported = await enabled.service.importItems({});
    expect(imported.ok).toBe(true);
    if (!imported.ok || !imported.data) throw new Error("expected enabled importer data");
    expect(imported.data.missions.map((mission) => ({ id: mission.id, deps: mission.deps }))).toEqual([
      { id: "alpha", deps: [] },
      { id: "beta", deps: ["alpha"] },
    ]);
    expect(await disabled.store.listMissions()).toEqual([]);
  });

  test("configured source is read only on import and applies all dependencies", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower configured import "));
    dirs.push(dir);
    const { store, service } = await harness(createWorkItemImporter(dir), "items.json", dir);
    await writeFile(join(dir, "items.json"), JSON.stringify(JSON_ITEMS));
    expect((await store.listMissions()).length).toBe(0);
    const preview = await service.importItems({});
    expect(preview.ok).toBe(true);
    expect((await store.listMissions()).length).toBe(0);
    const applied = await service.importItems({ apply: true });
    expect(applied.ok).toBe(true);
    const missions = (await store.listMissions()) as Mission[];
    expect(missions.length).toBe(2);
    expect(missions.find((mission) => mission.id === "beta")!.deps).toEqual(["alpha"]);
    expect(missions.find((mission) => mission.id === "beta")!.ticketID).toBe("beta");
    expect(await readFile(store.paths.log, "utf8")).toContain("work-items-applied");
  });

  test("TowerPlanItems uses the configured source when items and source are omitted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower configured tool import "));
    dirs.push(dir);
    const { store, service } = await harness(createWorkItemImporter(dir), "items.json", dir);
    await writeFile(join(dir, "items.json"), JSON.stringify(JSON_ITEMS));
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

    const preview = await tools.get("TowerPlanItems")!.execute({}, { sessionID: "ses_tower" });
    expect(preview.content).toContain('"missions"');
    expect((await store.listMissions()).length).toBe(0);
    await tools.get("TowerPlanItems")!.execute({ apply: true }, { sessionID: "ses_tower" });
    const missions = (await store.listMissions()) as Mission[];
    expect(missions).toHaveLength(2);
    expect(missions.find((mission) => mission.id === "beta")!.deps).toEqual(["alpha"]);
  });

  test("core planning does not require an optional to-tickets producer fixture", async () => {
    const { store, service } = await harness();
    const result = await service.planItems({ items: JSON_ITEMS });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.data) throw new Error("expected core preview data");
    expect(result.data.missions.map((mission) => ({ id: mission.id, deps: mission.deps }))).toEqual([
      { id: "alpha", deps: [] },
      { id: "beta", deps: ["alpha"] },
    ]);
    expect(await store.listMissions()).toEqual([]);
  });

  test("documented markdown example parses to the exact WorkItem contract", async () => {
    const fixture = await readFile(new URL("../docs/examples/work-items.md", import.meta.url), "utf8");
    const result = parseWorkItemsMarkdown(fixture, "docs/examples/work-items.md");
    expect(result.ok).toBe(true);
    if (!result.ok || !result.data) throw new Error("expected parsed WorkItems");
    expect(result.data.items).toEqual([
      {
        id: "alpha",
        title: "Alpha feature",
        deps: [],
        acceptance: ["implement alpha", "test alpha"],
        scope: ["src/alpha.ts", "test/alpha.test.ts"],
        context: "return alpha",
      },
      {
        id: "beta",
        title: "Beta feature",
        deps: ["alpha"],
        acceptance: ["implement beta"],
        scope: ["src/beta.ts"],
      },
    ]);
  });
});
