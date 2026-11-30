export type TowerRole = "tower" | "worker" | "reviewer";

export const TOWER_TOOLS = [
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
] as const;

export const WORKER_TOOLS = ["TowerComplete"] as const;
export const REVIEWER_TOOLS = ["TowerReview"] as const;

export const ALL_TOWER_TOOLS = [
  ...TOWER_TOOLS,
  ...WORKER_TOOLS,
  ...REVIEWER_TOOLS,
] as const;

export function allowedTools(role: TowerRole | null): ReadonlySet<string> {
  if (role === "tower") return new Set(TOWER_TOOLS);
  if (role === "worker") return new Set(WORKER_TOOLS);
  if (role === "reviewer") return new Set(REVIEWER_TOOLS);
  return new Set();
}
