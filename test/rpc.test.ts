import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { API } from "typescript/sync";
import { collectAgentsSnapshot } from "../src/agent-cards";
import { TowerRpc } from "../src/rpc";
import { collectModuleSpecifiers, validateSchema } from "./helpers";

const ts = new API();
afterAll(() => ts.close());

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
    const specifiers = collectModuleSpecifiers(ts, source, "rpc.ts");
    expect(specifiers.length).toBeGreaterThan(0);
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
