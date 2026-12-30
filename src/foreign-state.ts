import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export class ForeignTowerStateError extends Error {
  readonly reason = "foreign-state" as const;

  constructor(message: string) {
    super(message);
    this.name = "ForeignTowerStateError";
  }
}

export function isForeignTowerStateError(error: unknown): error is ForeignTowerStateError {
  return error instanceof ForeignTowerStateError;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function looksLikeKimiTowerState(value: unknown): boolean {
  return kimiStateEvidence(value).length > 0;
}

export function kimiStateEvidence(value: unknown): string[] {
  if (!isPlainObject(value)) return [];
  const evidence: string[] = [];
  if (value.mode === "branch" || value.mode === "pr") evidence.push(`mode=${JSON.stringify(value.mode)}`);
  if (isPlainObject(value.roster) && Array.isArray(value.roster.agents)) evidence.push("roster.agents");
  if (Array.isArray(value.missions) && value.missions.some(isPlainObject)) evidence.push("missions[]");
  if ("sessionId" in value) evidence.push("sessionId");
  if ("createdAt" in value) evidence.push("createdAt");
  if ("inboxAckIds" in value) evidence.push("inboxAckIds");
  return evidence;
}

export function foreignRefusalMessage(error: ForeignTowerStateError): string {
  return `Tower refused (foreign-state): ${error.message}`;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === code;
}

async function pathKindExists(path: string, kind: "file" | "dir"): Promise<boolean> {
  try {
    const info = await stat(path);
    return kind === "file" ? info.isFile() : info.isDirectory();
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

async function directoryHasFile(directory: string, matches: (name: string) => boolean): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
  for (const name of names) {
    if (matches(name) && await pathKindExists(join(directory, name), "file")) return true;
  }
  return false;
}

export async function hasKimiOnlyDirectory(canonical: string): Promise<boolean> {
  const comms = join(canonical, ".tower", "comms");
  if (
    await pathKindExists(join(comms, "log.jsonl"), "file") ||
    await pathKindExists(join(comms, "lock"), "file") ||
    await directoryHasFile(join(comms, "missions"), (name) => name.endsWith(".json")) ||
    await directoryHasFile(join(comms, "reviews"), (name) => name.endsWith(".json")) ||
    await directoryHasFile(join(comms, "reviews", "history"), (name) => name.endsWith(".json")) ||
    await directoryHasFile(join(comms, "inbox"), (name) => name.endsWith(".json")) ||
    await directoryHasFile(join(comms, "findings"), (name) => name.endsWith(".json"))
  ) return false;
  return await pathKindExists(join(comms, "MISSIONS.md"), "file") ||
    await pathKindExists(join(comms, "log", "activity.log"), "file") ||
    await pathKindExists(join(comms, "state.json.lock"), "file") ||
    await pathKindExists(join(canonical, ".tower", "worktrees"), "dir") ||
    await directoryHasFile(join(comms, "missions"), (name) => name.endsWith(".md")) ||
    await directoryHasFile(join(comms, "reviews"), (name) => name.startsWith("review-") && name.endsWith(".md")) ||
    await directoryHasFile(join(comms, "inbox"), (name) => name.endsWith(".md")) ||
    await directoryHasFile(join(comms, "findings"), (name) => name.endsWith(".md"));
}
