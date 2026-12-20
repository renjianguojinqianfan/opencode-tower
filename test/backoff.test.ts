import { describe, expect, test } from "bun:test";
import {
  classifyWakeFailure,
  parseRetryAfterMs,
  TOWER_OVERLOAD_BASE_BACKOFF_MS,
  TOWER_OVERLOAD_MAX_BACKOFF_MS,
  TOWER_QUOTA_BASE_BACKOFF_MS,
  TOWER_QUOTA_MAX_BACKOFF_MS,
  wakeBackoffDelayMs,
} from "../src/backoff";

describe("wake backoff", () => {
  test("classifies quota failures before overload failures", () => {
    expect(classifyWakeFailure("quota_exhausted")).toBe("quota");
    expect(classifyWakeFailure("exceeded_current_quota")).toBe("quota");
    expect(classifyWakeFailure("insufficient_quota")).toBe("quota");
    expect(classifyWakeFailure("HTTP 429 exceeded_current_quota_error")).toBe("quota");
  });

  test("classifies overload, rate limit, connection, timeout, and transient status codes", () => {
    expect(classifyWakeFailure("provider overloaded")).toBe("overload");
    expect(classifyWakeFailure("rate limit exceeded")).toBe("overload");
    expect(classifyWakeFailure("connection reset by peer")).toBe("overload");
    expect(classifyWakeFailure("request timeout")).toBe("overload");
    expect(classifyWakeFailure("status 408")).toBe("overload");
    expect(classifyWakeFailure("status 429")).toBe("overload");
    expect(classifyWakeFailure("status 500")).toBe("overload");
    expect(classifyWakeFailure("status 502")).toBe("overload");
    expect(classifyWakeFailure("status 503")).toBe("overload");
    expect(classifyWakeFailure("status 504")).toBe("overload");
    expect(classifyWakeFailure("status 529")).toBe("overload");
  });

  test("returns null for unrelated messages", () => {
    expect(classifyWakeFailure("model refused the request")).toBeNull();
    expect(classifyWakeFailure("")).toBeNull();
  });

  test("doubles overload delay and caps at 15 minutes", () => {
    expect(wakeBackoffDelayMs("overload", 1)).toBe(TOWER_OVERLOAD_BASE_BACKOFF_MS);
    expect(wakeBackoffDelayMs("overload", 2)).toBe(120_000);
    expect(wakeBackoffDelayMs("overload", 3)).toBe(240_000);
    expect(wakeBackoffDelayMs("overload", 10)).toBe(TOWER_OVERLOAD_MAX_BACKOFF_MS);
    expect(wakeBackoffDelayMs("overload", 0)).toBe(TOWER_OVERLOAD_BASE_BACKOFF_MS);
  });

  test("doubles quota delay and caps at 2 hours", () => {
    expect(wakeBackoffDelayMs("quota", 1)).toBe(TOWER_QUOTA_BASE_BACKOFF_MS);
    expect(wakeBackoffDelayMs("quota", 2)).toBe(30 * 60_000);
    expect(wakeBackoffDelayMs("quota", 3)).toBe(60 * 60_000);
    expect(wakeBackoffDelayMs("quota", 5)).toBe(TOWER_QUOTA_MAX_BACKOFF_MS);
    expect(wakeBackoffDelayMs("quota", 20)).toBe(TOWER_QUOTA_MAX_BACKOFF_MS);
  });

  test("honors retry-after with a 5 second buffer when it exceeds the exponential delay", () => {
    expect(wakeBackoffDelayMs("overload", 1, 200_000)).toBe(205_000);
    expect(wakeBackoffDelayMs("overload", 1, 1_000)).toBe(TOWER_OVERLOAD_BASE_BACKOFF_MS);
    expect(wakeBackoffDelayMs("quota", 1, 1_000_000)).toBe(1_005_000);
    expect(wakeBackoffDelayMs("overload", 1, 0)).toBe(TOWER_OVERLOAD_BASE_BACKOFF_MS);
  });

  test("parses retry-after hints from messages", () => {
    expect(parseRetryAfterMs("429 retry-after: 30")).toBe(30_000);
    expect(parseRetryAfterMs('error {"retryAfterMs": 1200}')).toBe(1200);
    expect(parseRetryAfterMs("retry-after-ms: 750")).toBe(750);
    expect(parseRetryAfterMs("429 no hint")).toBeUndefined();
  });
});
