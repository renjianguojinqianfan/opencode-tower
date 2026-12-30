export const MIN_OPENCODE_VERSION = "2.6.7";
export const SUPPORTED_OPENCODE_MAJOR = 2;

const VERSION_PATTERN = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/i;

function baselineRangeWarning(version: string): string {
  return `OpenCode ${version} is outside the supported >=${MIN_OPENCODE_VERSION} <3.0.0 range (minimum baseline ${MIN_OPENCODE_VERSION}); Tower may misbehave.`;
}

export function opencodeVersionWarning(version: string): string | null {
  const raw = typeof version === "string" ? version.trim() : "";
  const match = VERSION_PATTERN.exec(raw);
  if (!match) {
    return `Unrecognized OpenCode version "${raw}"; Tower requires >=${MIN_OPENCODE_VERSION} <3.0.0 (minimum baseline ${MIN_OPENCODE_VERSION}).`;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] === undefined ? 0 : Number(match[3]);
  if (major !== SUPPORTED_OPENCODE_MAJOR) return baselineRangeWarning(raw);
  if (minor < 6 || (minor === 6 && patch < 7)) return baselineRangeWarning(raw);
  return null;
}
