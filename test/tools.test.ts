import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_TOWER_TOOLS } from "../src/roles";
import { TowerStore } from "../src/store";
import { registerTowerTools, requireTowerOwner } from "../src/tools";
import { FINDING_TYPES } from "../src/findings";
import { FINAL_REVIEW_VERDICTS, MISSION_ACTIONS, REVIEW_VERDICTS } from "../src/mission";
import { MISSION_KINDS } from "../src/work-item";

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
  test("owner and worker tools return the uniform foreign-state refusal without writes", async () => {
    const tower = await store();
    await mkdir(tower.paths.comms, { recursive: true });
    const content = JSON.stringify({ version: 1, mode: "branch", createdAt: "2026-01-01", roster: { agents: [] }, missions: [] });
    await writeFile(tower.paths.state, content, "utf8");
    const tools = new Map<string, { execute: (input: unknown, context: { sessionID: string }) => Promise<{ content: string }> }>();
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
          sendMessage: async () => {
            await tower.readState();
            throw new Error("unreachable");
          },
          complete: async () => {
            await tower.readState();
            throw new Error("unreachable");
          },
        } as never,
        store: tower,
      },
    );

    await expect(requireTowerOwner(tower, "ses_owner")).rejects.toThrow("Tower refused (foreign-state)");
    await expect(tools.get("TowerStatus")!.execute({}, { sessionID: "ses_owner" })).rejects.toThrow("Tower refused (foreign-state)");
    await expect(tools.get("TowerPlan")!.execute({ missions: [] }, { sessionID: "ses_owner" })).rejects.toThrow("Tower refused (foreign-state)");
    await expect(tools.get("TowerSend")!.execute({ subject: "x", body: "x" }, { sessionID: "ses_worker" })).rejects.toThrow("Tower refused (foreign-state)");
    await expect(tools.get("TowerComplete")!.execute({ missionID: "M1", summary: "x", tasksDone: [] }, { sessionID: "ses_worker" })).rejects.toThrow("Tower refused (foreign-state)");
    expect(await readFile(tower.paths.state, "utf8")).toBe(content);
    expect(await readdir(tower.paths.comms)).toEqual(["state.json"]);
  });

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
  test("enum vocabularies come from their exported domain constants", async () => {
    const tower = await store();
    const tools = new Map<string, { input: any }>();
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
    const properties = (name: string) => tools.get(name)!.input.properties;
    expect(properties("TowerPlan").missions.items.properties.kind.enum).toEqual([...MISSION_KINDS]);
    expect(properties("TowerPlanItems").items.items.properties.kind.enum).toEqual([...MISSION_KINDS]);
    expect(properties("TowerFinding").type.enum).toEqual([...FINDING_TYPES]);
    expect(properties("TowerMission").action.enum).toEqual([...MISSION_ACTIONS]);
    expect(properties("TowerReview").status.enum).toEqual([...REVIEW_VERDICTS]);
    expect(properties("TowerFinalReview").status.enum).toEqual([...FINAL_REVIEW_VERDICTS]);
    for (const name of ["TowerReview", "TowerFinalReview"]) {
      expect(properties(name).findings.items.oneOf[1].properties.type.enum).toEqual([...FINDING_TYPES]);
    }
  });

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

  test("TowerSpawn model validates shape and model catalog before calling mission.spawn", async () => {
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
    let listCalls = 0;
    let listError = false;
    const catalog = [
      {
        providerID: "prov",
        id: "cat-id",
        modelID: "wire-id",
        enabled: true,
        variants: [{ id: "high" }],
      },
      {
        providerID: "prov",
        id: "disabled-m",
        modelID: "disabled-wire",
        enabled: false,
        variants: [],
      },
    ];
    await registerTowerTools(
      {
        session: { get: async () => ({ model: { providerID: "owner-p", id: "owner-m" } }) },
        model: {
          list: async () => {
            listCalls += 1;
            if (listError) throw new Error("RPC unavailable");
            return { data: catalog };
          },
        },
        tool: {
          transform: async (apply: (editor: { add(tool: never): void }) => void) =>
            apply({ add: (tool) => tools.set((tool as { name: string }).name, tool as never) }),
        },
      } as never,
      {
        mission: {
          spawn: async (input: unknown) => {
            calls.push({ name: "spawn", input });
            return { ok: true, message: "spawned" };
          },
        } as never,
        store: tower,
      },
    );

    const spawnTool = tools.get("TowerSpawn")!;
    const modelSchema = (spawnTool.input.properties as Record<string, Record<string, unknown>>).model!;
    expect(modelSchema).toMatchObject({
      type: "object",
      required: ["providerID", "id"],
      additionalProperties: false,
    });
    expect(tools.get("TowerSpawnFrontier")!.input).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });

    await spawnTool.execute(
      { missionID: "m1", model: { providerID: " prov ", id: " cat-id ", variant: " high " } },
      { sessionID: "ses_a" },
    );
    expect(calls[0]).toEqual({
      name: "spawn",
      input: {
        missionID: "m1",
        model: { providerID: "owner-p", id: "owner-m" },
        overrideModel: { providerID: "prov", id: "cat-id", variant: "high" },
      },
    });
    expect(listCalls).toBe(1);

    await spawnTool.execute(
      { missionID: "m2", model: { providerID: "prov", id: "wire-id" } },
      { sessionID: "ses_a" },
    );
    expect(calls[1]?.input).toMatchObject({ overrideModel: { providerID: "prov", id: "wire-id" } });

    for (const model of [
      { providerID: "prov", id: "missing-model" },
      { providerID: "prov", id: "disabled-m" },
      { providerID: "other-p", id: "cat-id" },
      { providerID: "prov", id: "cat-id", variant: "nonexistent" },
    ]) {
      const countBefore = calls.length;
      await expect(spawnTool.execute({ missionID: "m3", model }, { sessionID: "ses_a" })).rejects.toThrow(
        "Tower refused (model-unavailable)",
      );
      expect(calls).toHaveLength(countBefore);
    }

    for (const model of [
      { providerID: " ", id: "cat-id" },
      { providerID: "prov", id: "cat-id", variant: 5 },
    ]) {
      const listsBefore = listCalls;
      await expect(spawnTool.execute({ missionID: "m4", model }, { sessionID: "ses_a" })).rejects.toThrow(
        "Tower refused (invalid-input)",
      );
      expect(listCalls).toBe(listsBefore);
    }

    listError = true;
    const warnSpy = { calls: 0 };
    const originalWarn = console.warn;
    console.warn = () => {
      warnSpy.calls += 1;
    };
    try {
      await spawnTool.execute(
        { missionID: "m5", model: { providerID: "unknown", id: "anything" } },
        { sessionID: "ses_a" },
      );
    } finally {
      console.warn = originalWarn;
    }
    expect(warnSpy.calls).toBe(1);
    expect(calls.at(-1)?.input).toMatchObject({
      missionID: "m5",
      overrideModel: { providerID: "unknown", id: "anything" },
    });

    const listCallsBeforeNonOwner = listCalls;
    await expect(
      spawnTool.execute(
        { missionID: "m6", model: { providerID: "prov", id: "cat-id" } },
        { sessionID: "ses_intruder" },
      ),
    ).rejects.toThrow("not-owner");
    expect(listCalls).toBe(listCallsBeforeNonOwner);

    await spawnTool.execute({ missionID: "m7" }, { sessionID: "ses_a" });
    expect(calls.at(-1)?.input).toEqual({
      missionID: "m7",
      model: { providerID: "owner-p", id: "owner-m" },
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
