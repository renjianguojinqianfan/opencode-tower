import { describe, expect, test } from "bun:test";
import { ALL_TOWER_TOOLS, allowedTools } from "../src/roles";

function expectTools(actual: ReadonlySet<string>, expected: readonly string[]) {
  expect([...actual].sort()).toEqual([...expected].sort());
}

describe("Tower role matrix", () => {
  test("Tower sees control tools plus shared tools but not Complete or Review", () => {
    expectTools(allowedTools("tower"), [
      "TowerPlan",
      "TowerPlanItems",
      "TowerSpawn",
      "TowerSpawnFrontier",
      "TowerMission",
      "TowerMerge",
      "TowerRebase",
      "TowerTeardown",
      "TowerFinalize",
      "TowerStatus",
      "TowerSend",
      "TowerFinding",
    ]);
  });

  test("worker sees Complete plus shared tools", () => {
    expectTools(allowedTools("worker"), ["TowerComplete", "TowerSend", "TowerFinding"]);
  });

  test("reviewer sees Review plus shared tools", () => {
    expectTools(allowedTools("reviewer"), ["TowerReview", "TowerSend", "TowerFinding"]);
    expectTools(allowedTools("reviewer", { finalReviewer: false }), [
      "TowerReview",
      "TowerSend",
      "TowerFinding",
    ]);
  });

  test("final reviewer sees FinalReview plus shared tools", () => {
    expectTools(allowedTools("reviewer", { finalReviewer: true }), [
      "TowerFinalReview",
      "TowerSend",
      "TowerFinding",
    ]);
  });

  test("no role sees no Tower tools", () => {
    expectTools(allowedTools(null), []);
  });

  test("the full registry is covered by a role", () => {
    const union = new Set([
      ...allowedTools("tower"),
      ...allowedTools("worker"),
      ...allowedTools("reviewer"),
      ...allowedTools("reviewer", { finalReviewer: true }),
    ]);
    expectTools(union, ALL_TOWER_TOOLS);
  });
});
