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

type RegisteredTool = {
  input: Record<string, unknown>;
  execute: (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>;
};

async function registerTools(
  tower: TowerStore,
  mission: Record<string, unknown> = {},
  context: Record<string, unknown> = {},
): Promise<Map<string, RegisteredTool>> {
  const tools = new Map<string, RegisteredTool>();
  await registerTowerTools(
    {
      session: { get: async () => ({ model: undefined }) },
      ...context,
      tool: {
        transform: async (apply: (editor: { add(tool: never): void }) => void) =>
          apply({ add: (tool) => tools.set((tool as { name: string }).name, tool as never) }),
      },
    } as never,
    { mission: mission as never, store: tower },
  );
  return tools;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

// Validate the JSON Schema subset used by registered Tower tool inputs.
function validateSchema(schema: unknown, value: unknown, path = "$"): string[] {
  if (!isRecord(schema)) return [`${path}: invalid schema`];
  const errors: string[] = [];

  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.includes(value))) {
    errors.push(`${path}: not in enum`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch) => validateSchema(branch, value, path).length === 0).length;
    if (matches !== 1) errors.push(`${path}: expected exactly one matching schema`);
  }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((branch) => validateSchema(branch, value, path).length === 0)) {
    errors.push(`${path}: no matching schema`);
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeof type === "string" && matchesType(type, value))) {
      errors.push(`${path}: type mismatch`);
      return errors;
    }
  }

  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if ((types.length === 0 || types.includes("object")) && isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(value, key)) {
        errors.push(`${path}.${key}: missing required`);
      }
    }
    for (const [key, property] of Object.entries(value)) {
      const propertySchema = properties[key];
      if (propertySchema !== undefined) {
        errors.push(...validateSchema(propertySchema, property, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: additional property`);
      } else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
        errors.push(...validateSchema(schema.additionalProperties, property, `${path}.${key}`));
      }
    }
  }

  if ((types.length === 0 || types.includes("array")) && Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => errors.push(...validateSchema(schema.items, item, `${path}[${index}]`)));
  }
  return errors;
}

function toolData(result: { content: string }): unknown {
  const match = /```json\r?\n([\s\S]*?)\r?\n```/.exec(result.content);
  expect(match).not.toBeNull();
  return JSON.parse(match![1]!);
}

describe("Tower tool ownership", () => {
  test("owner and worker tools return the uniform foreign-state refusal without writes", async () => {
    const tower = await store();
    await mkdir(tower.paths.comms, { recursive: true });
    const content = JSON.stringify({ version: 1, mode: "branch", createdAt: "2026-01-01", roster: { agents: [] }, missions: [] });
    await writeFile(tower.paths.state, content, "utf8");
    const tools = await registerTools(tower, {
      sendMessage: async () => {
        await tower.readState();
        throw new Error("unreachable");
      },
      complete: async () => {
        await tower.readState();
        throw new Error("unreachable");
      },
    });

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
  test("schemas accept documented enum vocabularies and reject unknown values", async () => {
    const tools = await registerTools(await store());
    const missionKinds = ["build", "survey", "artifact"] as const;
    const findingTypes = ["bug", "improve", "vuln", "idea"] as const;
    expect(new Set(MISSION_KINDS)).toEqual(new Set(missionKinds));
    expect(new Set(FINDING_TYPES)).toEqual(new Set(findingTypes));

    for (const kind of missionKinds) {
      expect(validateSchema(tools.get("TowerPlan")!.input, {
        missions: [{ id: "m1", title: "mission", kind, scope: [] }],
      })).toEqual([]);
      expect(validateSchema(tools.get("TowerPlanItems")!.input, {
        items: [{ id: "m1", title: "mission", kind, acceptance: [], scope: [] }],
      })).toEqual([]);
    }
    expect(validateSchema(tools.get("TowerPlan")!.input, {
      missions: [{ id: "m1", title: "mission", kind: "typo", scope: [] }],
    }).length).toBeGreaterThan(0);

    for (const type of findingTypes) {
      expect(validateSchema(tools.get("TowerFinding")!.input, { type, title: "finding", details: "detail" })).toEqual([]);
    }
    expect(validateSchema(tools.get("TowerFinding")!.input, {
      type: "typo",
      title: "finding",
      details: "detail",
    }).length).toBeGreaterThan(0);

    const missionActions = [
      "status",
      "review",
      "steer",
      "resume",
      "abandon",
      "pause",
      "retry-review",
      "transcript",
      "inbox",
      "inbox-ack",
      "accept",
    ] as const;
    const reviewVerdicts = ["clean", "hold", "fix-then-merge"] as const;
    const finalReviewVerdicts = ["clean", "hold"] as const;
    expect([...MISSION_ACTIONS].sort()).toEqual([...missionActions].sort());
    expect([...REVIEW_VERDICTS].sort()).toEqual([...reviewVerdicts].sort());
    expect([...FINAL_REVIEW_VERDICTS].sort()).toEqual([...finalReviewVerdicts].sort());

    for (const action of missionActions) {
      expect(validateSchema(tools.get("TowerMission")!.input, { missionID: "m1", action })).toEqual([]);
    }
    expect(validateSchema(tools.get("TowerMission")!.input, { missionID: "m1", action: "typo" }).length).toBeGreaterThan(0);

    for (const status of reviewVerdicts) {
      expect(validateSchema(tools.get("TowerReview")!.input, { missionID: "m1", status })).toEqual([]);
    }
    for (const status of finalReviewVerdicts) {
      expect(validateSchema(tools.get("TowerFinalReview")!.input, { status })).toEqual([]);
    }
    expect(validateSchema(tools.get("TowerReview")!.input, { missionID: "m1", status: "typo" }).length).toBeGreaterThan(0);
    expect(validateSchema(tools.get("TowerFinalReview")!.input, { status: "typo" }).length).toBeGreaterThan(0);
  });

  test("review and final review findings accept strings and every structured finding type", async () => {
    const tools = await registerTools(await store());
    const findingTypes = ["bug", "improve", "vuln", "idea"] as const;

    for (const name of ["TowerReview", "TowerFinalReview"]) {
      const schema = tools.get(name)!.input;
      const base = name === "TowerReview" ? { missionID: "m1", status: "clean" } : { status: "clean" };
      expect(validateSchema(schema, { ...base, findings: ["legacy finding"] })).toEqual([]);
      for (const type of findingTypes) {
        expect(validateSchema(schema, {
          ...base,
          findings: [{ type, title: "finding", severity: "high", summary: "summary", location: "src/a.ts", details: "details", suggestedFix: "fix" }],
        })).toEqual([]);
      }
      for (const finding of [
        { type: "bug" },
        { type: "typo", title: "finding" },
        { type: "bug", title: "finding", unexpected: true },
        { type: "bug", title: 42 },
      ]) {
        expect(validateSchema(schema, { ...base, findings: [finding] }).length).toBeGreaterThan(0);
      }
    }
  });

  test("registers all 15 Tower tools including TowerSend and TowerFinding", async () => {
    const tools = await registerTools(await store());

    expect(tools.size).toBe(15);
    for (const name of ALL_TOWER_TOOLS) expect(tools.has(name)).toBe(true);
    expect(validateSchema(tools.get("TowerSend")!.input, { subject: "subject", body: "body" })).toEqual([]);
    expect(validateSchema(tools.get("TowerSend")!.input, { subject: "subject" }).length).toBeGreaterThan(0);
    expect(validateSchema(tools.get("TowerSend")!.input, { subject: "subject", body: "body", extra: true }).length).toBeGreaterThan(0);
    expect(validateSchema(tools.get("TowerFinding")!.input, {
      type: "bug",
      title: "finding",
      details: "detail",
    })).toEqual([]);
    expect(validateSchema(tools.get("TowerFinding")!.input, { type: "bug", title: "finding" }).length).toBeGreaterThan(0);
  });

  test("TowerMerge dryRun formats structured prechecks and preserves refusal contracts", async () => {
    const tower = await store();
    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });
    const blocked = {
      ready: false,
      blocks: [{ reason: "deps-unmerged", message: "Dependency m0 is active." }],
    };
    let mergeCalls = 0;
    let sessionLookups = 0;
    const tools = await registerTools(
      tower,
      {
        merge: async (input: unknown) => {
          mergeCalls += 1;
          return (input as { dryRun?: boolean }).dryRun
            ? { ok: true, message: "precheck", data: blocked }
            : { ok: false, reason: "deps-unmerged", message: "Dependency m0 is active." };
        },
      },
      {
        session: {
          get: async () => {
            sessionLookups += 1;
            return { model: undefined };
          },
        },
      },
    );

    const mergeTool = tools.get("TowerMerge")!;
    expect(validateSchema(mergeTool.input, { missionID: "m1", dryRun: true })).toEqual([]);
    expect(validateSchema(mergeTool.input, { missionID: "m1", dryRun: "yes" }).length).toBeGreaterThan(0);

    const dryResult = await mergeTool.execute({ missionID: "m1", dryRun: true }, { sessionID: "ses_a" });
    expect(dryResult.content).toContain("precheck");
    expect(toolData(dryResult)).toEqual(blocked);
    expect(sessionLookups).toBe(0);

    const callsBeforeRefusal = mergeCalls;
    await expect(mergeTool.execute({ missionID: "m1", dryRun: true }, { sessionID: "ses_intruder" })).rejects.toThrow("not-owner");
    expect(mergeCalls).toBe(callsBeforeRefusal);

    await expect(mergeTool.execute({ missionID: "m1" }, { sessionID: "ses_a" })).rejects.toThrow(
      "Tower refused (deps-unmerged)",
    );
  });

  test("owner model mapping preserves an explicit variant and omits an absent variant", async () => {
    const tower = await store();
    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });
    let sessionModel: { providerID: string; id: string; variant?: string } | undefined = {
      providerID: "provider",
      id: "owner-model",
      variant: "high",
    };
    const missionInputs: unknown[] = [];
    const spawnInputs: unknown[] = [];
    const tools = await registerTools(
      tower,
      {
        mission: async (input: unknown) => {
          missionInputs.push(input);
          return { ok: true, message: "ok" };
        },
        spawn: async (input: unknown) => {
          spawnInputs.push(input);
          return { ok: true, message: "ok" };
        },
      },
      { session: { get: async () => ({ model: sessionModel }) } },
    );

    await tools.get("TowerMission")!.execute({ missionID: "m1", action: "status" }, { sessionID: "ses_a" });
    await tools.get("TowerSpawn")!.execute({ missionID: "m1" }, { sessionID: "ses_a" });
    expect(missionInputs).toContainEqual(expect.objectContaining({
      missionID: "m1",
      action: "status",
      model: { providerID: "provider", id: "owner-model", variant: "high" },
    }));
    expect(spawnInputs).toContainEqual(expect.objectContaining({
      missionID: "m1",
      model: { providerID: "provider", id: "owner-model", variant: "high" },
    }));

    sessionModel = { providerID: "provider", id: "owner-model" };
    await tools.get("TowerMission")!.execute({ missionID: "m1", action: "status" }, { sessionID: "ses_a" });
    expect(missionInputs).toContainEqual(expect.objectContaining({
      missionID: "m1",
      action: "status",
      model: { providerID: "provider", id: "owner-model" },
    }));
  });

  test("TowerSpawn validates model shape and catalog before calling mission.spawn", async () => {
    const tower = await store();
    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });
    const spawnInputs: unknown[] = [];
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
    const tools = await registerTools(
      tower,
      {
        spawn: async (input: unknown) => {
          spawnInputs.push(input);
          return { ok: true, message: "spawned" };
        },
      },
      {
        session: { get: async () => ({ model: { providerID: "owner-p", id: "owner-m" } }) },
        model: {
          list: async () => {
            listCalls += 1;
            if (listError) throw new Error("RPC unavailable");
            return { data: catalog };
          },
        },
      },
    );

    const spawnTool = tools.get("TowerSpawn")!;
    expect(validateSchema(spawnTool.input, {
      missionID: "m1",
      model: { providerID: "prov", id: "cat-id", variant: "high" },
    })).toEqual([]);
    for (const model of [
      { providerID: "prov" },
      { providerID: "prov", id: "cat-id", variant: 5 },
      { providerID: "prov", id: "cat-id", extra: true },
    ]) {
      expect(validateSchema(spawnTool.input, { missionID: "m1", model }).length).toBeGreaterThan(0);
    }
    expect(validateSchema(tools.get("TowerSpawnFrontier")!.input, {})).toEqual([]);
    expect(validateSchema(tools.get("TowerSpawnFrontier")!.input, { missionID: "m1" }).length).toBeGreaterThan(0);

    await spawnTool.execute(
      { missionID: "m1", model: { providerID: " prov ", id: " cat-id ", variant: " high " } },
      { sessionID: "ses_a" },
    );
    expect(listCalls).toBeGreaterThan(0);
    expect(spawnInputs).toContainEqual(expect.objectContaining({
      missionID: "m1",
      model: { providerID: "owner-p", id: "owner-m" },
      overrideModel: { providerID: "prov", id: "cat-id", variant: "high" },
    }));

    await spawnTool.execute(
      { missionID: "m2", model: { providerID: "prov", id: "wire-id" } },
      { sessionID: "ses_a" },
    );
    expect(spawnInputs).toContainEqual(expect.objectContaining({
      missionID: "m2",
      overrideModel: { providerID: "prov", id: "wire-id" },
    }));

    for (const model of [
      { providerID: "prov", id: "missing-model" },
      { providerID: "prov", id: "disabled-m" },
      { providerID: "other-p", id: "cat-id" },
      { providerID: "prov", id: "cat-id", variant: "nonexistent" },
    ]) {
      const callsBefore = spawnInputs.length;
      await expect(spawnTool.execute({ missionID: "m3", model }, { sessionID: "ses_a" })).rejects.toThrow(
        "Tower refused (model-unavailable)",
      );
      expect(spawnInputs).toHaveLength(callsBefore);
    }

    for (const model of [
      { providerID: " ", id: "cat-id" },
      { providerID: "prov", id: "cat-id", variant: 5 },
    ]) {
      const listsBefore = listCalls;
      const callsBefore = spawnInputs.length;
      await expect(spawnTool.execute({ missionID: "m4", model }, { sessionID: "ses_a" })).rejects.toThrow(
        "Tower refused (invalid-input)",
      );
      expect(listCalls).toBe(listsBefore);
      expect(spawnInputs).toHaveLength(callsBefore);
    }

    listError = true;
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      await spawnTool.execute(
        { missionID: "m5", model: { providerID: "unknown", id: "anything" } },
        { sessionID: "ses_a" },
      );
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings.length).toBeGreaterThan(0);
    expect(spawnInputs).toContainEqual(expect.objectContaining({
      missionID: "m5",
      overrideModel: { providerID: "unknown", id: "anything" },
    }));

    const listCallsBeforeNonOwner = listCalls;
    const callsBeforeNonOwner = spawnInputs.length;
    await expect(
      spawnTool.execute(
        { missionID: "m6", model: { providerID: "prov", id: "cat-id" } },
        { sessionID: "ses_intruder" },
      ),
    ).rejects.toThrow("not-owner");
    expect(listCalls).toBe(listCallsBeforeNonOwner);
    expect(spawnInputs).toHaveLength(callsBeforeNonOwner);

    await spawnTool.execute({ missionID: "m7" }, { sessionID: "ses_a" });
    expect(spawnInputs).toContainEqual(expect.objectContaining({
      missionID: "m7",
      model: { providerID: "owner-p", id: "owner-m" },
    }));
  });

  test("artifact schemas accept documented fields and tool results preserve service messages", async () => {
    const tower = await store();
    const completeInputs: unknown[] = [];
    const missionInputs: unknown[] = [];
    const tools = await registerTools(tower, {
      complete: async (input: unknown) => {
        completeInputs.push(input);
        return { ok: true, message: "completed" };
      },
      mission: async (input: unknown) => {
        missionInputs.push(input);
        return { ok: true, message: "accepted" };
      },
    });

    for (const name of ["TowerPlan", "TowerPlanItems"]) {
      const schema = tools.get(name)!.input;
      const input = name === "TowerPlan"
        ? { missions: [{ id: "a1", title: "artifact", kind: "artifact", scope: [] }] }
        : { items: [{ id: "a1", title: "artifact", kind: "artifact", acceptance: [], scope: [] }] };
      expect(validateSchema(schema, input)).toEqual([]);
      expect(validateSchema(schema, name === "TowerPlan"
        ? { missions: [{ id: "a1", title: "artifact", kind: "typo", scope: [] }] }
        : { items: [{ id: "a1", title: "artifact", kind: "typo", acceptance: [], scope: [] }] }
      ).length).toBeGreaterThan(0);
    }

    const missionSchema = tools.get("TowerMission")!.input;
    expect(validateSchema(missionSchema, {
      missionID: "a1",
      action: "accept",
      acceptanceTip: "tip:a1",
      summary: "looks good",
    })).toEqual([]);
    expect(validateSchema(missionSchema, { missionID: "a1", action: "accept", acceptanceTip: 42 }).length).toBeGreaterThan(0);
    expect(validateSchema(missionSchema, { missionID: "a1", action: "accept", summary: 42 }).length).toBeGreaterThan(0);

    const completeSchema = tools.get("TowerComplete")!.input;
    expect(validateSchema(completeSchema, {
      missionID: "a1",
      summary: "ready",
      tasksDone: ["t1"],
      keyArtifacts: ["dist/bundle.txt"],
    })).toEqual([]);
    expect(validateSchema(completeSchema, { missionID: "a1", summary: "ready" }).length).toBeGreaterThan(0);
    expect(validateSchema(completeSchema, {
      missionID: "a1",
      summary: "ready",
      tasksDone: [],
      keyArtifacts: "dist/bundle.txt",
    }).length).toBeGreaterThan(0);

    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });
    const completed = await tools.get("TowerComplete")!.execute(
      { missionID: "a1", summary: "ready", tasksDone: ["t1"], keyArtifacts: ["dist/bundle.txt"] },
      { sessionID: "ses_a" },
    );
    const accepted = await tools.get("TowerMission")!.execute(
      { missionID: "a1", action: "accept", acceptanceTip: "tip:a1", summary: "looks good" },
      { sessionID: "ses_a" },
    );
    expect(completed.content).toContain("completed");
    expect(accepted.content).toContain("accepted");
    expect(completeInputs).toContainEqual(expect.objectContaining({
      sessionID: "ses_a",
      missionID: "a1",
      summary: "ready",
      tasksDone: ["t1"],
      keyArtifacts: ["dist/bundle.txt"],
    }));
    expect(missionInputs).toContainEqual(expect.objectContaining({
      missionID: "a1",
      action: "accept",
      acceptanceTip: "tip:a1",
      summary: "looks good",
    }));
  });
});
