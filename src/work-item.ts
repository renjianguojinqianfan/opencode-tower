import { createHash } from "node:crypto";
import { isValidBranchName } from "./git";
import { normalizeScope, validateScope } from "./scope";
import { MISSION_ID_PATTERN } from "./store";

export const MISSION_KINDS = ["build", "survey", "artifact"] as const;

export type MissionKind = (typeof MISSION_KINDS)[number];

export interface WorkItem {
  id: string;
  title: string;
  kind?: MissionKind;
  deps?: string[];
  acceptance: string[];
  scope: string[];
  context?: string;
}

export interface WorkItemTask {
  id: string;
  text: string;
  done: false;
}

export interface WorkItemMissionPlan {
  id: string;
  ticketID: string;
  source: "work-item";
  title: string;
  slug: string;
  kind: MissionKind;
  base: string;
  scope: string[];
  deps: string[];
  acceptance: string[];
  tasks: WorkItemTask[];
  context: string;
  status: "planned";
  branch: string;
}

export type WorkItemPlanResult =
  | { ok: true; data: { missions: WorkItemMissionPlan[]; warnings: string[] } }
  | { ok: false; reason: string; message: string };

function fail(reason: string, message: string): WorkItemPlanResult {
  return { ok: false, reason, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SLUG_MAX_LENGTH = 40;

function slugHash(title: string): string {
  return createHash("sha256").update(title).digest("hex").slice(0, 6);
}

export function slugify(title: string): string {
  const normalized = title.normalize("NFKC");
  const ascii = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const needsSuffix = /[^\x00-\x7F]/.test(title);
  if (!needsSuffix) {
    return ascii.slice(0, SLUG_MAX_LENGTH).replace(/-+$/g, "") || "mission";
  }
  const suffix = `-${slugHash(title)}`;
  const base = ascii || "mission";
  const truncated = base.slice(0, SLUG_MAX_LENGTH - suffix.length).replace(/-+$/g, "");
  return `${truncated || "mission"}${suffix}`;
}

function findCycle(ids: string[], deps: Map<string, string[]>): string[] | undefined {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  function visit(id: string): string[] | undefined {
    if (visiting.has(id)) {
      const start = stack.indexOf(id);
      return [...stack.slice(start), id];
    }
    if (visited.has(id)) return undefined;
    visiting.add(id);
    stack.push(id);
    for (const dep of deps.get(id) ?? []) {
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
    return undefined;
  }

  for (const id of ids) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return undefined;
}

export class TicketGraphPlanner {
  preview(
    items: WorkItem[],
    options: { base: string; existingIDs?: Iterable<string> },
  ): WorkItemPlanResult {
    if (!Array.isArray(items) || items.length === 0) return fail("no-items", "No work items were provided.");

    const ids = new Set<string>();
    const deps = new Map<string, string[]>();
    for (const value of items as unknown[]) {
      if (!isRecord(value)) return fail("invalid-item", "Every work item must be an object.");
      const id = value.id;
      if (typeof id !== "string" || !MISSION_ID_PATTERN.test(id)) {
        return fail("invalid-id", `Invalid work item id: ${String(id)}`);
      }
      if (ids.has(id)) return fail("duplicate-id", `Duplicate work item id: ${id}`);
      ids.add(id);

      if (typeof value.title !== "string" || !value.title.trim()) {
        return fail("missing-title", `Work item ${id} requires a title.`);
      }
      if (value.kind !== undefined && value.kind !== "build" && value.kind !== "survey" && value.kind !== "artifact") {
        return fail("invalid-kind", `Work item ${id} kind must be "build", "survey", or "artifact".`);
      }
      if (!Array.isArray(value.scope)) return fail("missing-scope", `Work item ${id} requires scope.`);
      if (value.scope.length === 0) return fail("empty-scope", `Work item ${id} has empty scope.`);
      if (value.scope.some((entry) => typeof entry !== "string")) {
        return fail("invalid-scope", `Work item ${id} scope must contain only strings.`);
      }
      const scope = normalizeScope(value.scope as string[]);
      const scopeError = validateScope(scope);
      if (scopeError) return fail("invalid-scope", `Work item ${id}: ${scopeError}`);

      if (!Array.isArray(value.acceptance) || value.acceptance.length === 0) {
        return fail("empty-acceptance", `Work item ${id} requires acceptance criteria.`);
      }
      if (value.acceptance.some((entry) => typeof entry !== "string" || !entry.trim())) {
        return fail("invalid-acceptance", `Work item ${id} acceptance criteria must be non-empty strings.`);
      }
      if (value.context !== undefined && typeof value.context !== "string") {
        return fail("invalid-context", `Work item ${id} context must be a string.`);
      }
      if (value.deps !== undefined && !Array.isArray(value.deps)) {
        return fail("invalid-deps", `Work item ${id} deps must be an array.`);
      }
      const itemDeps = (value.deps ?? []) as unknown[];
      if (itemDeps.some((dep) => typeof dep !== "string" || !MISSION_ID_PATTERN.test(dep))) {
        return fail("invalid-deps", `Work item ${id} has an invalid dependency id.`);
      }
      const uniqueDeps = [...new Set(itemDeps as string[])];
      if (uniqueDeps.length !== itemDeps.length) return fail("duplicate-dep", `Work item ${id} repeats a dependency.`);
      deps.set(id, uniqueDeps);
    }

    for (const [id, itemDeps] of deps) {
      for (const dep of itemDeps) {
        if (dep === id) return fail("self-dep", `Work item ${id} cannot depend on itself.`);
        if (!ids.has(dep)) return fail("unknown-dep", `Work item ${id} depends on unknown work item ${dep}.`);
      }
    }
    const cycle = findCycle([...ids], deps);
    if (cycle) return fail("cycle", `Work item dependency cycle: ${cycle.join(" -> ")}`);

    const existingIDs = new Set(options.existingIDs ?? []);
    for (const id of ids) {
      if (existingIDs.has(id)) return fail("mission-exists", `Mission id already exists: ${id}`);
    }

    const branches = new Set<string>();
    const missions: WorkItemMissionPlan[] = [];
    for (const value of items) {
      const scope = normalizeScope(value.scope);
      const slug = slugify(value.title);
      const branch = `feat/${slug}`;
      if (!isValidBranchName(branch)) {
        return fail("invalid-branch", `Work item ${value.id} generated an invalid branch name: ${branch}`);
      }
      if (branches.has(branch)) return fail("duplicate-branch", `Two planned missions would use ${branch}.`);
      branches.add(branch);
      missions.push({
        id: value.id,
        ticketID: value.id,
        source: "work-item",
        title: value.title,
        slug,
        kind: value.kind ?? "build",
        base: options.base,
        scope,
        deps: [...(value.deps ?? [])],
        acceptance: [...value.acceptance],
        tasks: value.acceptance.map((text, index) => ({ id: `t${index + 1}`, text, done: false })),
        context: value.context ?? "",
        status: "planned",
        branch,
      });
    }

    return { ok: true, data: { missions, warnings: [] } };
  }
}
