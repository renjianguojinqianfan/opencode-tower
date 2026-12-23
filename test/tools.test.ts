import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_TOWER_TOOLS } from "../src/roles";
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

  test("registers all 15 Tower tools including TowerSend and TowerFinding", async () => {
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

    expect(tools.size).toBe(15);
    for (const name of ALL_TOWER_TOOLS) expect(tools.has(name)).toBe(true);
    const sendInput = tools.get("TowerSend")!.input as { required: string[]; additionalProperties: boolean };
    expect(sendInput.required).toEqual(["subject", "body"]);
    expect(sendInput.additionalProperties).toBe(false);
    const findingInput = tools.get("TowerFinding")!.input as {
      required: string[];
      additionalProperties: boolean;
    };
    expect(findingInput.required).toEqual(["type", "title", "details"]);
    expect(findingInput.additionalProperties).toBe(false);
  });

  test("TowerMerge dryRun runs precheck without lease or model lookup and never throws on gate refusal", async () => {
    const tower = await store();
    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });
    const tools = new Map<
      string,
      {
        input: Record<string, unknown>;
        execute: (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>;
      }
    >();
    const calls: Array<{ name: string; input: unknown }> = [];
    let modelLookups = 0;
    await registerTowerTools(
      {
        session: {
          get: async () => {
            modelLookups += 1;
            return { model: undefined };
          },
        },
        tool: {
          transform: async (apply: (editor: { add(tool: never): void }) => void) =>
            apply({ add: (tool) => tools.set((tool as { name: string }).name, tool as never) }),
        },
      } as never,
      {
        mission: {
          merge: async (input: unknown) => {
            calls.push({ name: "merge", input });
            const dryRun = (input as { dryRun?: boolean }).dryRun;
            if (dryRun) {
              return {
                ok: true,
                message: "precheck",
                data: { ready: false, blocks: [{ reason: "deps-unmerged", message: "Dependency m0 is active." }] },
              };
            }
            return { ok: false, reason: "deps-unmerged", message: "Dependency m0 is active." };
          },
        } as never,
        store: tower,
      },
    );

    const mergeTool = tools.get("TowerMerge")!;
    const mergeInput = mergeTool.input as {
      required?: string[];
      properties: { dryRun?: unknown };
    };
    expect(mergeInput.properties.dryRun).toEqual({ type: "boolean" });
    expect(mergeInput.required).toEqual(["missionID"]);

    const dryResult = await mergeTool.execute({ missionID: "m1", dryRun: true }, { sessionID: "ses_a" });
    expect(dryResult.content).toContain('"ready": false');
    expect(dryResult.content).toContain('"reason": "deps-unmerged"');
    expect(calls).toEqual([{ name: "merge", input: { missionID: "m1", dryRun: true } }]);
    expect(modelLookups).toBe(0);

    await expect(mergeTool.execute({ missionID: "m1" }, { sessionID: "ses_a" })).rejects.toThrow(
      "Tower refused (deps-unmerged)",
    );
    expect(calls[1]).toEqual({ name: "merge", input: { missionID: "m1", model: undefined } });
  });

  test("owner model includes variant when the session has one", async () => {
    const tower = await store();
    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });
    const tools = new Map<
      string,
      { execute: (input: unknown, context: { sessionID: string }) => Promise<unknown> }
    >();
    let sessionModel: { providerID: string; id: string; variant?: string } | undefined = {
      providerID: "provider",
      id: "owner-model",
      variant: "high",
    };
    const calls: Array<{ name: string; input: unknown }> = [];
    await registerTowerTools(
      {
        session: { get: async () => ({ model: sessionModel }) },
        tool: {
          transform: async (apply: (editor: { add(tool: never): void }) => void) =>
            apply({ add: (tool) => tools.set((tool as { name: string }).name, tool as never) }),
        },
      } as never,
      {
        mission: {
          mission: async (input: unknown) => {
            calls.push({ name: "mission", input });
            return { ok: true, message: "ok" };
          },
          spawn: async (input: unknown) => {
            calls.push({ name: "spawn", input });
            return { ok: true, message: "ok" };
          },
        } as never,
        store: tower,
      },
    );

    await tools.get("TowerMission")!.execute({ missionID: "m1", action: "status" }, { sessionID: "ses_a" });
    await tools.get("TowerSpawn")!.execute({ missionID: "m1" }, { sessionID: "ses_a" });
    expect(calls).toEqual([
      {
        name: "mission",
        input: {
          missionID: "m1",
          action: "status",
          model: { providerID: "provider", id: "owner-model", variant: "high" },
        },
      },
      {
        name: "spawn",
        input: {
          missionID: "m1",
          model: { providerID: "provider", id: "owner-model", variant: "high" },
        },
      },
    ]);

    sessionModel = { providerID: "provider", id: "owner-model" };
    await tools.get("TowerMission")!.execute({ missionID: "m1", action: "status" }, { sessionID: "ses_a" });
    expect(calls.at(-1)).toEqual({
      name: "mission",
      input: {
        missionID: "m1",
        action: "status",
        model: { providerID: "provider", id: "owner-model" },
      },
    });
  });

  test("artifact schemas accept kind, keyArtifacts, and TowerMission accept fields", async () => {
    const tower = await store();
    const tools = new Map<string, { input: Record<string, unknown>; execute: (input: unknown, context: { sessionID: string }) => Promise<unknown> }>();
    const calls: Array<{ name: string; input: unknown }> = [];
    await registerTowerTools(
      {
        session: { get: async () => ({ model: undefined }) },
        tool: {
          transform: async (apply: (editor: { add(tool: never): void }) => void) =>
            apply({ add: (tool) => tools.set((tool as { name: string }).name, tool as never) }),
        },
      } as never,
      {
        mission: {
          complete: async (input: unknown) => {
            calls.push({ name: "complete", input });
            return { ok: true, message: "completed" };
          },
          mission: async (input: unknown) => {
            calls.push({ name: "mission", input });
            return { ok: true, message: "accepted" };
          },
        } as never,
        store: tower,
      },
    );

    const planInput = tools.get("TowerPlan")!.input as {
      properties: { missions: { items: { properties: { kind: { enum: string[] } } } } };
    };
    expect(planInput.properties.missions.items.properties.kind.enum).toEqual(["build", "survey", "artifact"]);
    const itemsInput = tools.get("TowerPlanItems")!.input as {
      properties: { items: { items: { properties: { kind: { enum: string[] } } } } };
    };
    expect(itemsInput.properties.items.items.properties.kind.enum).toEqual(["build", "survey", "artifact"]);

    const missionInput = tools.get("TowerMission")!.input as {
      properties: { action: { enum: string[] }; acceptanceTip: unknown; summary: unknown };
    };
    expect(missionInput.properties.action.enum).toContain("accept");
    expect(missionInput.properties.acceptanceTip).toEqual({ type: "string" });
    expect(missionInput.properties.summary).toEqual({ type: "string" });

    const completeInput = tools.get("TowerComplete")!.input as {
      required: string[];
      properties: { keyArtifacts: { type: string; items: { type: string } } };
    };
    expect(completeInput.required).toEqual(["missionID", "summary", "tasksDone"]);
    expect(completeInput.properties.keyArtifacts).toEqual({
      type: "array",
      items: { type: "string" },
    });

    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });
    await tools.get("TowerComplete")!.execute(
      { missionID: "a1", summary: "ready", tasksDone: ["t1"], keyArtifacts: ["dist/bundle.txt"] },
      { sessionID: "ses_a" },
    );
    await tools.get("TowerMission")!.execute(
      { missionID: "a1", action: "accept", acceptanceTip: "tip:a1", summary: "looks good" },
      { sessionID: "ses_a" },
    );
    expect(calls).toEqual([
      {
        name: "complete",
        input: {
          sessionID: "ses_a",
          missionID: "a1",
          summary: "ready",
          tasksDone: ["t1"],
          keyArtifacts: ["dist/bundle.txt"],
        },
      },
      {
        name: "mission",
        input: {
          missionID: "a1",
          action: "accept",
          acceptanceTip: "tip:a1",
          summary: "looks good",
          model: undefined,
        },
      },
    ]);
  });
});
