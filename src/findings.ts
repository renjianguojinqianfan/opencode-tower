export type FindingType = "bug" | "improve" | "vuln" | "idea";

export const FINDING_TYPES: readonly FindingType[] = ["bug", "improve", "vuln", "idea"];

export interface Finding {
  type: FindingType;
  title: string;
  severity?: string;
  summary?: string;
  location?: string;
  details?: string;
  suggestedFix?: string;
}

export type ReviewFinding = string | Finding;

const OPTIONAL_FIELDS = ["severity", "summary", "location", "details", "suggestedFix"] as const;
const ALLOWED_FIELDS = new Set<string>(["type", "title", ...OPTIONAL_FIELDS]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateFinding(value: unknown): Finding | string {
  if (!isPlainObject(value)) return "finding must be an object";
  for (const key of Object.keys(value)) {
    if (!ALLOWED_FIELDS.has(key)) return `unknown finding field: ${key}`;
  }
  if (typeof value.type !== "string" || !FINDING_TYPES.includes(value.type as FindingType)) {
    return `finding type must be one of ${FINDING_TYPES.join(", ")}`;
  }
  if (typeof value.title !== "string" || value.title.trim() === "") {
    return "finding title is required and must be a non-empty string";
  }
  const finding: Finding = { type: value.type as FindingType, title: value.title };
  for (const field of OPTIONAL_FIELDS) {
    const candidate = value[field];
    if (candidate === undefined) continue;
    if (typeof candidate !== "string") return `finding ${field} must be a string`;
    finding[field] = candidate;
  }
  return finding;
}

export function validateFindings(
  value: unknown,
): { ok: true; findings: ReviewFinding[] } | { ok: false; message: string } {
  if (!Array.isArray(value)) return { ok: false, message: "findings must be an array" };
  const findings: ReviewFinding[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (typeof entry === "string") {
      findings.push(entry);
      continue;
    }
    const validated = validateFinding(entry);
    if (typeof validated === "string") {
      return { ok: false, message: `findings[${index}]: ${validated}` };
    }
    findings.push(validated);
  }
  return { ok: true, findings };
}

export function formatFinding(finding: ReviewFinding): string {
  if (typeof finding === "string") return finding;
  const head = `[${finding.type}${finding.severity ? `/${finding.severity}` : ""}] ${finding.title}`;
  const parts: string[] = [head];
  if (finding.summary) parts.push(`— ${finding.summary}`);
  if (finding.location) parts.push(`(${finding.location})`);
  if (finding.details) parts.push(finding.details);
  if (finding.suggestedFix) parts.push(`suggestedFix: ${finding.suggestedFix}`);
  return parts.join(" ");
}
