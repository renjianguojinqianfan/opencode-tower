import { describe, expect, test } from "bun:test";
import { ALL_TOWER_TOOLS, allowedTools } from "../src/roles";

describe("Tower role matrix", () => {
  test("Tower sees control tools plus shared tools but not Complete or Review", () => {
    const tools = allowedTools("tower");
    expect(tools.has("TowerPlan")).toBe(true);
    expect(tools.has("TowerSpawn")).toBe(true);
    expect(tools.has("TowerMission")).toBe(true);
    expect(tools.has("TowerMerge")).toBe(true);
    expect(tools.has("TowerRebase")).toBe(true);
    expect(tools.has("TowerStatus")).toBe(true);
    expect(tools.has("TowerSend")).toBe(true);
    expect(tools.has("TowerFinding")).toBe(true);
    expect(tools.has("TowerComplete")).toBe(false);
    expect(tools.has("TowerReview")).toBe(false);
    expect(tools.has("TowerFinalReview")).toBe(false);
  });

  test("worker sees Complete plus shared tools", () => {
    expect([...allowedTools("worker")]).toEqual(["TowerComplete", "TowerSend", "TowerFinding"]);
  });

  test("reviewer sees Review plus shared tools", () => {
    expect([...allowedTools("reviewer")]).toEqual(["TowerReview", "TowerSend", "TowerFinding"]);
    expect([...allowedTools("reviewer", { finalReviewer: false })]).toEqual([
      "TowerReview",
      "TowerSend",
      "TowerFinding",
    ]);
  });

  test("final reviewer sees FinalReview plus shared tools", () => {
    expect([...allowedTools("reviewer", { finalReviewer: true })]).toEqual([
      "TowerFinalReview",
      "TowerSend",
      "TowerFinding",
    ]);
  });

  test("no role sees no Tower tools", () => {
    expect([...allowedTools(null)]).toEqual([]);
  });

  test("the full registry is covered by a role", () => {
    const union = new Set([
      ...allowedTools("tower"),
      ...allowedTools("worker"),
      ...allowedTools("reviewer"),
      ...allowedTools("reviewer", { finalReviewer: true }),
    ]);
    expect([...union].sort()).toEqual([...ALL_TOWER_TOOLS].sort());
  });
});
