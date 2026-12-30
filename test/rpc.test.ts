import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildAgentCards } from "../src/agent-cards";
import { TowerRpc } from "../src/rpc";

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

// Minimal JSON Schema subset validator for the keywords used by TowerRpc (no external deps).
function validateSchema(schema: unknown, value: unknown, path = "$"): string[] {
  if (!isRecord(schema)) return [`${path}: invalid schema`];
  const errors: string[] = [];

  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || !schema.enum.includes(value)) errors.push(`${path}: not in enum`);
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeof t === "string" && matchesType(t, value))) {
      errors.push(`${path}: type mismatch (${JSON.stringify(types)})`);
      return errors;
    }
  }

  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  const allowsObject = types.length === 0 || types.includes("object");
  if (allowsObject && isRecord(value)) {
    const props = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(value, key)) {
        errors.push(`${path}.${key}: missing required`);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) errors.push(`${path}.${key}: additionalProperty`);
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        errors.push(...validateSchema(propSchema, value[key], `${path}.${key}`));
      }
    }
  }

  const allowsArray = types.length === 0 || types.includes("array");
  if (allowsArray && Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => {
      errors.push(...validateSchema(schema.items, item, `${path}[${index}]`));
    });
  }

  return errors;
}

describe("TowerRpc contract", () => {
  test("exposes exactly one read-only snapshot method with declared schema and no events", () => {
    expect(TowerRpc.id).toBe("tower");
    expect(Object.keys(TowerRpc.methods)).toEqual(["snapshot"]);
    expect(TowerRpc.events).toEqual({});
    const method = TowerRpc.methods.snapshot;
    expect(method.input).toBeDefined();
    expect(method.output).toBeDefined();
    expect(Object.keys(method.errors ?? {})).toEqual(["snapshot_failed"]);
    for (const key of Object.keys(method.errors ?? {})) expect(key.startsWith("rpc.")).toBe(false);
    const errorSchema = method.errors?.snapshot_failed;
    expect(errorSchema).toBeDefined();
    expect(validateSchema(errorSchema, { reason: "store unavailable" })).toEqual([]);
    expect(validateSchema(errorSchema, { reason: "foreign-state" })).toEqual([]);
    expect(validateSchema(errorSchema, { reason: 42 }).length).toBeGreaterThan(0);
    expect(validateSchema(errorSchema, {}).length).toBeGreaterThan(0);
  });

  test("input schema accepts {} and rejects extra fields", () => {
    expect(validateSchema(TowerRpc.methods.snapshot.input, {})).toEqual([]);
    expect(validateSchema(TowerRpc.methods.snapshot.input, { sessionID: "spoof" }).length).toBeGreaterThan(0);
  });

  test("mapped snapshot DTO satisfies output schema; broken shapes fail", () => {
    const cards = buildAgentCards({
      roster: {
        w: { role: "worker", mission: "M1", status: "active" },
        r: { role: "reviewer", mission: "M1", status: "released" },
      },
      missions: [{ id: "M1", title: "任务", branch: "feat/m1", status: "active" }],
      reviews: [{ round: 1, status: "clean", reviewerSessionID: "r", completedAt: "2026-12-30T00:00:10.000Z" }],
      sessions: {
        w: { model: { id: "m", providerID: "p", variant: "high" }, time: { created: 1000, busy: 5000, updated: 5000 } },
        r: { time: { created: 1000, busy: 2000, idle: 10_000 }, outcome: "succeeded" },
      },
      now: 20_000,
    });
    const dto = {
      canonical: "E:\\repo",
      commsDir: "E:\\repo\\.tower\\comms",
      mode: "on" as const,
      generatedAt: 20_000,
      agents: cards,
    };
    expect(validateSchema(TowerRpc.methods.snapshot.output, dto)).toEqual([]);

    const missingField: Record<string, unknown> = { ...dto, agents: [{ ...cards[0], title: undefined }] };
    expect(validateSchema(TowerRpc.methods.snapshot.output, missingField).length).toBeGreaterThan(0);

    const badEnum: Record<string, unknown> = { ...dto, mode: "paused" };
    expect(validateSchema(TowerRpc.methods.snapshot.output, badEnum).length).toBeGreaterThan(0);
  });

  test("src/rpc.ts does not import server implementation or node builtins", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "rpc.ts"), "utf8");
    expect(source).not.toMatch(/from\s+["']\.\/(index|mode|store|mission)/);
    expect(source).not.toMatch(/node:/);
  });
});
