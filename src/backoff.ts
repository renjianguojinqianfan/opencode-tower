export const TOWER_OVERLOAD_BASE_BACKOFF_MS = 60_000;
export const TOWER_OVERLOAD_MAX_BACKOFF_MS = 15 * 60_000;
export const TOWER_QUOTA_BASE_BACKOFF_MS = 15 * 60_000;
export const TOWER_QUOTA_MAX_BACKOFF_MS = 2 * 60 * 60_000;
export const TOWER_RETRY_AFTER_BUFFER_MS = 5_000;

export type WakeFailureKind = "overload" | "quota";

// Quota signatures are checked first because quota exhaustion can also mention
// HTTP 429. The overload matcher intentionally stays broad (substring match):
// false positives only delay an automatic wake, while missing a real provider
// overload/quota failure causes repeated wake storms. Callers that need tighter
// classification should inspect structured error fields before falling back to
// this message-only helper.
const QUOTA_PATTERN =
  /quota_exhausted|exceeded_current_quota|insufficient_quota|quota[\s_-]*(?:exhausted|exceeded)|insufficient[\s_-]*quota/i;
const OVERLOAD_PATTERN =
  /overload(?:ed)?|rate[\s_-]*limit|connection|timeout|timed[\s_-]*out|\b(?:408|429|500|502|503|504|529)\b/i;

export function classifyWakeFailure(message: string): WakeFailureKind | null {
  if (typeof message !== "string" || message.length === 0) return null;
  if (QUOTA_PATTERN.test(message)) return "quota";
  if (OVERLOAD_PATTERN.test(message)) return "overload";
  return null;
}

export function wakeBackoffDelayMs(
  kind: WakeFailureKind,
  failures: number,
  retryAfterMs?: number,
): number {
  const base = kind === "quota" ? TOWER_QUOTA_BASE_BACKOFF_MS : TOWER_OVERLOAD_BASE_BACKOFF_MS;
  const max = kind === "quota" ? TOWER_QUOTA_MAX_BACKOFF_MS : TOWER_OVERLOAD_MAX_BACKOFF_MS;
  const count = Number.isFinite(failures) ? Math.floor(failures) : 1;
  const exponent = Math.min(Math.max(0, count - 1), 16);
  const exponential = Math.min(base * 2 ** exponent, max);
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return exponential;
  }
  return Math.max(exponential, retryAfterMs + TOWER_RETRY_AFTER_BUFFER_MS);
}

export function parseRetryAfterMs(message: string): number | undefined {
  if (typeof message !== "string") return undefined;
  const direct = /retryAfterMs["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(message);
  if (direct) {
    const value = Number(direct[1]);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  const headerMs = /retry-after-ms["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(message);
  if (headerMs) {
    const value = Number(headerMs[1]);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  const seconds = /retry-after["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(message);
  if (seconds) {
    const value = Number(seconds[1]);
    return Number.isFinite(value) && value > 0 ? value * 1000 : undefined;
  }
  return undefined;
}
