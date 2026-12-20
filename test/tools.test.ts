import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TowerStore } from "../src/store";
import { registerTowerTools, requireTowerOwner } from "../src/tools";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function store(): Promise<TowerStore> {
  const dir = await mkdtemp(join(tmpdir(), "tower-tools-"));
  dirs.push(dir);
  return new TowerStore(dir);
}

describe("Tower tool ownership", () => {
  test("refuses when Tower is off", async () => {
    const tower = await store();
    await expect(requireTowerOwner(tower, "ses_a")).rejects.toThrow("mode-off");
  });

  test("refuses a session that is not the owner", async () => {
    const tower = await store();
    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });

    await expect(requireTowerOwner(tower, "ses_b")).rejects.toThrow("not-owner");
  });

  test("accepts the owner", async () => {
    const tower = await store();
    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });

    await expect(requireTowerOwner(tower, "ses_a")).resolves.toBeUndefined();
  });
});

describe("Tower tool schemas", () => {
  test("review and final review findings accept string or structured finding objects", async () => {
    const tower = await store();
    const tools = new Map<string, { input: Record<string, unknown> }>();
    await registerTowerTools(
      {
        session: { get: async () => ({ model: undefined }) },
        tool: {
          transform: async (apply: (editor: { add(tool: never): void }) => void) =>
            apply({ add: (tool) => tools.set((tool as { name: string }).name, tool as never) }),
        },
      } as never,
      { mission: {} as never, store: tower },
    );

    for (const name of ["TowerReview", "TowerFinalReview"]) {
      const input = tools.get(name)!.input as {
        properties: { findings: { type: string; items: { oneOf: unknown[] } } };
      };
      expect(input.properties.findings.type).toBe("array");
      expect(input.properties.findings.items.oneOf).toEqual([
        { type: "string" },
        {
          type: "object",
          properties: {
            type: { type: "string", enum: ["bug", "improve", "vuln", "idea"] },
            title: { type: "string" },
            severity: { type: "string" },
            summary: { type: "string" },
            location: { type: "string" },
            details: { type: "string" },
            suggestedFix: { type: "string" },
          },
          required: ["type", "title"],
          additionalProperties: false,
        },
      ]);
    }
  });
});
