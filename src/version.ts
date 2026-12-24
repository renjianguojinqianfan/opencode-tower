export const TESTED_OPENCODE_VERSION = "2.6.7";
export const TESTED_OPENCODE_MINOR = "2.6";

const VERSION_PATTERN = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/i;

function testedRangeWarning(version: string): string {
  return `OpenCode ${version} is outside the tested ${TESTED_OPENCODE_MINOR}.x range (tested with ${TESTED_OPENCODE_VERSION}); Tower may misbehave.`;
}

export function opencodeVersionWarning(version: string): string | null {
  const raw = typeof version === "string" ? version.trim() : "";
  const match = VERSION_PATTERN.exec(raw);
  if (!match) {
    return `Unrecognized OpenCode version "${raw}"; Tower is tested with ${TESTED_OPENCODE_VERSION} (${TESTED_OPENCODE_MINOR}.x).`;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const [testedMajor, testedMinor] = TESTED_OPENCODE_MINOR.split(".").map(Number);
  if (major !== testedMajor || minor !== testedMinor) return testedRangeWarning(raw);
  return null;
}
