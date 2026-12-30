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
  if (!isPlainObject(value)) return false;
  return value.mode === "branch" ||
    value.mode === "pr" ||
    (isPlainObject(value.roster) && Array.isArray(value.roster.agents)) ||
    (Array.isArray(value.missions) && value.missions.some(isPlainObject)) ||
    typeof value.sessionId === "string" ||
    "createdAt" in value ||
    "inboxAckIds" in value;
}

export function kimiStateEvidence(value: unknown): string[] {
  if (!isPlainObject(value)) return [];
  const evidence: string[] = [];
  if (value.mode === "branch" || value.mode === "pr") evidence.push(`mode=${JSON.stringify(value.mode)}`);
  if (isPlainObject(value.roster) && Array.isArray(value.roster.agents)) evidence.push("roster.agents");
  if (Array.isArray(value.missions) && value.missions.some(isPlainObject)) evidence.push("missions[]");
  if (typeof value.sessionId === "string") evidence.push("sessionId");
  if ("createdAt" in value) evidence.push("createdAt");
  if ("inboxAckIds" in value) evidence.push("inboxAckIds");
  return evidence;
}
