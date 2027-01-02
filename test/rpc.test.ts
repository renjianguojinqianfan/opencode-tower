import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import {
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isStringLiteral,
  SyntaxKind,
  type Node,
} from "typescript/ast";
import { API } from "typescript/sync";
import { collectAgentsSnapshot } from "../src/agent-cards";
import { TowerRpc } from "../src/rpc";

const ts = new API();
afterAll(() => ts.close());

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
    if (!types.some((type) => typeof type === "string" && matchesType(type, value))) {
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

function moduleSpecifiers(source: string): string[] {
  const retained = ts.createSourceFile("rpc.ts", source);
  try {
    const specifiers: string[] = [];
    const visit = (node: Node): void => {
      if ((isImportDeclaration(node) || isExportDeclaration(node)) && node.moduleSpecifier && isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      } else if (
        isImportEqualsDeclaration(node) &&
        isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        isStringLiteral(node.moduleReference.expression)
      ) {
        specifiers.push(node.moduleReference.expression.text);
      } else if (
        isImportTypeNode(node) &&
        node.argument &&
        isLiteralTypeNode(node.argument) &&
        isStringLiteral(node.argument.literal)
      ) {
        specifiers.push(node.argument.literal.text);
      } else if (isCallExpression(node)) {
        const expression = node.expression;
        const argument = node.arguments[0];
        if (expression && argument && isStringLiteral(argument)) {
          const isDynamicImport = expression.kind === SyntaxKind.ImportKeyword;
          const isRequire = isIdentifier(expression) && expression.text === "require";
          if (isDynamicImport || isRequire) specifiers.push(argument.text);
        }
      }
      node.forEachChild(visit);
    };
    retained.sourceFile.forEachChild(visit);
    return specifiers;
  } finally {
    retained.dispose();
  }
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

  test("real snapshot producer output satisfies the schema and mutated copies fail", async () => {
    const now = 20_000;
    const snapshot = await collectAgentsSnapshot(
      {
        canonical: "E:\\repo",
        paths: { comms: "E:\\repo\\.tower\\comms" },
        readState: async () => ({
          version: 1,
          base: "main",
          ownerSessionID: "ses_owner",
          mode: "on",
          missions: ["M1"],
          roster: {
            w: { role: "worker", mission: "M1", status: "active" },
            r: { role: "reviewer", mission: "M1", status: "released" },
          },
          reviews: {},
        }),
        listMissions: async () => [{ id: "M1", title: "任务", status: "active" }],
        readReview: async () => ({
          missionID: "M1",
          tip: "tip:M1",
          status: "clean",
          merge: "merge",
          reviewerSessionID: "r",
          round: 1,
          findings: [],
          completedAt: "2026-12-30T00:00:10.000Z",
        }),
        listReviewHistory: async () => [],
      },
      async (sessionID) => sessionID === "w"
        ? { model: { id: "m", providerID: "p", variant: "high" }, time: { created: 1000, busy: 5000, updated: 5000 } }
        : { time: { created: 1000, busy: 2000, idle: 10_000 }, outcome: "succeeded" },
      now,
    );

    expect(snapshot.agents.length).toBeGreaterThan(0);
    expect(validateSchema(TowerRpc.methods.snapshot.output, snapshot)).toEqual([]);

    const missingField = structuredClone(snapshot) as unknown as Record<string, unknown>;
    delete missingField.canonical;
    expect(validateSchema(TowerRpc.methods.snapshot.output, missingField).length).toBeGreaterThan(0);

    const missingCardTitle = structuredClone(snapshot) as unknown as { agents: Array<Record<string, unknown>> };
    delete missingCardTitle.agents[0]!.title;
    expect(validateSchema(TowerRpc.methods.snapshot.output, missingCardTitle).length).toBeGreaterThan(0);

    const badEnum = { ...structuredClone(snapshot), mode: "paused" };
    expect(validateSchema(TowerRpc.methods.snapshot.output, badEnum).length).toBeGreaterThan(0);
  });

  test("src/rpc.ts imports only public read-only dependencies", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "rpc.ts"), "utf8");
    const specifiers = moduleSpecifiers(source);
    expect(specifiers).toEqual(expect.arrayContaining(["@opencode/plugin/rpc", "../gui/types"]));
    const forbidden = specifiers.filter((specifier) =>
      specifier.startsWith("node:") ||
      isBuiltin(specifier) ||
      specifier === "@opencode/server" ||
      specifier.startsWith("@opencode/server/") ||
      /^\.\/(?:index|mode|store|mission)(?:\.|$)/.test(specifier)
    );
    expect(forbidden).toEqual([]);
  });
});
