import picomatch from "picomatch";
import { normalizeRepoPath, scopeToGlob } from "./scope";

export interface GraphMission {
  id: string;
  status: string;
  deps?: string[];
  scope?: string[];
  review?: string;
}

export interface MissionGraphState {
  ready: boolean;
  blocked: string[];
  reason: string | null;
  wave: number;
}

function entriesOverlap(left: string, right: string): boolean {
  if (normalizeRepoPath(left) === normalizeRepoPath(right)) return true;
  return picomatch.isMatch(normalizeRepoPath(left), scopeToGlob(right), { dot: true }) ||
    picomatch.isMatch(normalizeRepoPath(right), scopeToGlob(left), { dot: true });
}

export function isDependencySatisfied(status: string | undefined): boolean {
  return status === "merged" || status === "abandoned";
}

export function unmergedDependencies(
  mission: Pick<GraphMission, "deps">,
  missions: readonly GraphMission[],
): string[] {
  const byID = new Map(missions.map((entry) => [entry.id, entry]));
  return (mission.deps ?? []).filter((dep) => !isDependencySatisfied(byID.get(dep)?.status));
}

export function scopesOverlap(left: string[], right: string[]): boolean {
  return left.some((a) => right.some((b) => entriesOverlap(a, b)));
}

export function missionGraphState(
  mission: GraphMission,
  missions: readonly GraphMission[],
): MissionGraphState {
  const byID = new Map(missions.map((entry) => [entry.id, entry]));
  const blocked = unmergedDependencies(mission, missions);
  const scopeBusy = mission.status === "planned" && missions.some(
    (entry) => entry.id !== mission.id && entry.status === "active" && scopesOverlap(mission.scope ?? [], entry.scope ?? []),
  );
  const wave = missionWave(mission, byID, new Set());
  let reason: string | null = null;
  if (mission.status === "completed" && mission.review === "pending") reason = "review-pending";
  else if (mission.status === "blocked") reason = "mission-blocked";
  else if (mission.status === "planned" && blocked.length > 0) reason = "deps-unmerged";
  else if (scopeBusy) reason = "scope-busy";
  return { ready: mission.status === "planned" && blocked.length === 0 && !scopeBusy, blocked, reason, wave };
}

function missionWave(mission: GraphMission, byID: ReadonlyMap<string, GraphMission>, visiting: Set<string>): number {
  if (visiting.has(mission.id)) return 1;
  visiting.add(mission.id);
  let wave = 1;
  for (const dep of mission.deps ?? []) {
    const dependency = byID.get(dep);
    if (dependency) wave = Math.max(wave, missionWave(dependency, byID, visiting) + 1);
  }
  visiting.delete(mission.id);
  return wave;
}

export function missionFrontier(missions: readonly GraphMission[]): string[] {
  return missions.filter((mission) => missionGraphState(mission, missions).ready).map((mission) => mission.id);
}

export function nextFrontierWave(missions: readonly GraphMission[]): number | null {
  const waves = missionFrontier(missions).map((id) => missionGraphState(missions.find((mission) => mission.id === id)!, missions).wave);
  return waves.length > 0 ? Math.min(...waves) : null;
}

export function towerGraphCounts(missions: readonly GraphMission[]) {
  return {
    ready: missions.filter((mission) => missionGraphState(mission, missions).ready).length,
    active: missions.filter((mission) => mission.status === "active").length,
    blocked: missions.filter((mission) => missionGraphState(mission, missions).reason !== null).length,
    merged: missions.filter((mission) => mission.status === "merged").length,
  };
}
