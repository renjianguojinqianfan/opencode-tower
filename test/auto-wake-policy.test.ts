import { describe, expect, test } from "bun:test";
import {
  applyAutoWakePaused,
  applyAutoWakeSent,
  AUTO_WAKE_COOLDOWN_MS,
  clearWakeBackoffFields,
  computeNextWakeBackoff,
  confirmPendingGaps,
  decideAutoWake,
  hasWakeBackoffState,
  markGapsAlerted,
  MAX_AUTO_WAKES,
  pruneGapTracking,
  RECONCILE_ALERT_CAP,
} from "../src/auto-wake-policy";
import { TOWER_OVERLOAD_BASE_BACKOFF_MS } from "../src/backoff";
import type { TowerAutoWakeState } from "../src/store";

const NOW_MS = Date.parse("2026-01-01T00:10:00.000Z");
const TIMESTAMP = new Date(NOW_MS).toISOString();
const isoBefore = (ms: number) => new Date(NOW_MS - ms).toISOString();
const isoAfter = (ms: number) => new Date(NOW_MS + ms).toISOString();

describe("auto-wake backoff state helpers", () => {
  test("detects and clears every counter field while preserving lastWakeAt and other fields", () => {
    const wake: TowerAutoWakeState = {
      consecutive: 4,
      pausedAt: TIMESTAMP,
      backoffUntil: isoAfter(60_000),
      backoffKind: "quota" as const,
      backoffFailures: 2,
      lastWakeAt: isoBefore(300_000),
      other: "kept",
    };
    expect(hasWakeBackoffState(wake)).toBe(true);
    clearWakeBackoffFields(wake);
    expect(wake).toEqual({ lastWakeAt: isoBefore(300_000), other: "kept" });
    expect(hasWakeBackoffState(wake)).toBe(false);
    expect(hasWakeBackoffState()).toBe(false);
  });

  test("detects each counter field independently and ignores a clean lastWakeAt-only state", () => {
    expect(hasWakeBackoffState({ lastWakeAt: TIMESTAMP })).toBe(false);
    expect(hasWakeBackoffState({ consecutive: 0 })).toBe(true);
    expect(hasWakeBackoffState({ pausedAt: TIMESTAMP })).toBe(true);
    expect(hasWakeBackoffState({ backoffUntil: TIMESTAMP })).toBe(true);
    expect(hasWakeBackoffState({ backoffKind: "overload" })).toBe(true);
    expect(hasWakeBackoffState({ backoffFailures: 0 })).toBe(true);
  });
});

describe("auto-wake policy decisions", () => {
  const decide = (autoWake?: Parameters<typeof decideAutoWake>[0]["autoWake"]) =>
    decideAutoWake({ autoWake, nowMs: NOW_MS });

  test("backoff skips only before its deadline, and falls through on past or invalid dates", () => {
    expect(decide({ backoffUntil: isoAfter(1) })).toEqual({
      kind: "backoff",
      message: `Auto-wake is in backoff until ${isoAfter(1)}.`,
    });
    expect(decide({ backoffUntil: isoBefore(1) })).toEqual({ kind: "wake", retryAfterCooldown: false });
    expect(decide({ backoffUntil: "garbage" })).toEqual({ kind: "wake", retryAfterCooldown: false });
  });

  test("wakes below the eight-wake limit", () => {
    expect(decide({ consecutive: 0 })).toEqual({ kind: "wake", retryAfterCooldown: false });
    expect(decide({ consecutive: 7 })).toEqual({ kind: "wake", retryAfterCooldown: false });
  });

  test("marks paused when consecutive reaches the limit without a valid pausedAt", () => {
    expect(decide({ consecutive: 8 })).toEqual({
      kind: "mark-paused",
      consecutive: 8,
      message: "Auto-wake paused after 8 wake(s) without progress.",
    });
    expect(decide({ consecutive: 8, pausedAt: "garbage" })).toEqual({
      kind: "mark-paused",
      consecutive: 8,
      message: "Auto-wake paused after 8 wake(s) without progress.",
    });
  });

  test("stays paused before cooldown and wakes at or after its exact boundary", () => {
    const pausedAt = isoBefore(60_000);
    expect(decide({ consecutive: 8, pausedAt })).toEqual({
      kind: "paused",
      message: `Auto-wake paused until ${new Date(Date.parse(pausedAt) + AUTO_WAKE_COOLDOWN_MS).toISOString()}.`,
    });
    expect(decide({ consecutive: 8, pausedAt: isoBefore(AUTO_WAKE_COOLDOWN_MS) })).toEqual({
      kind: "wake",
      retryAfterCooldown: true,
    });
    expect(decide({ consecutive: 8, pausedAt: isoBefore(6 * 60_000) })).toEqual({
      kind: "wake",
      retryAfterCooldown: true,
    });
  });
});

describe("auto-wake state update helpers", () => {
  test("applyAutoWakePaused prefers the latest consecutive count and preserves pausedAt", () => {
    const pausedEvent: Record<string, unknown> = { type: "auto-wake-paused", gaps: [] };
    const next = applyAutoWakePaused({ consecutive: 9 }, TIMESTAMP, 8, pausedEvent);
    expect(next).toEqual({ consecutive: 9, pausedAt: TIMESTAMP });
    expect(pausedEvent).toEqual({ type: "auto-wake-paused", gaps: [], consecutive: 9 });
    expect(pausedEvent.consecutive).toBe(9);
    expect(applyAutoWakePaused({ pausedAt: "earlier" }, TIMESTAMP, 8, {}).pausedAt).toBe("earlier");
  });

  test("applyAutoWakeSent increments, clears policy fields, and records lastWakeAt", () => {
    for (const [previous, retry, expected] of [
      [undefined, false, 1],
      [{ consecutive: 3 }, false, 4],
      [{ consecutive: 12 }, true, 8],
    ] as const) {
      const wakeEvent: Record<string, unknown> = { type: "auto-wake", gaps: [] };
      const next = applyAutoWakeSent(
        {
          ...previous,
          pausedAt: "old",
          backoffUntil: "old",
          backoffKind: "overload",
          backoffFailures: 2,
          other: "kept",
        },
        TIMESTAMP,
        retry,
        wakeEvent,
      );
      expect(next).toEqual({ consecutive: expected, lastWakeAt: TIMESTAMP, other: "kept" });
      expect(wakeEvent).toEqual({ type: "auto-wake", gaps: [], consecutive: expected });
    }
    expect(MAX_AUTO_WAKES).toBe(8);
  });

  test("computeNextWakeBackoff increments failures, preserves prior fields, and fills the event", () => {
    const event: Record<string, unknown> = { type: "auto-wake-backoff", kind: "overload" };
    const next = computeNextWakeBackoff(
      { consecutive: 3, lastWakeAt: isoBefore(60_000), backoffFailures: 1 },
      "overload",
      NOW_MS,
      undefined,
      event,
    );
    expect(next).toEqual({
      consecutive: 3,
      lastWakeAt: isoBefore(60_000),
      backoffFailures: 2,
      backoffKind: "overload",
      backoffUntil: isoAfter(TOWER_OVERLOAD_BASE_BACKOFF_MS * 2),
    });
    expect(event).toEqual({
      type: "auto-wake-backoff",
      kind: "overload",
      failures: 2,
      delayMs: TOWER_OVERLOAD_BASE_BACKOFF_MS * 2,
      backoffUntil: isoAfter(TOWER_OVERLOAD_BASE_BACKOFF_MS * 2),
    });
    const firstEvent: Record<string, unknown> = {};
    expect(computeNextWakeBackoff(undefined, "overload", NOW_MS, undefined, firstEvent).backoffFailures).toBe(1);
    expect(firstEvent.failures).toBe(1);
  });
});

describe("auto-wake gap tracking helpers", () => {
  const gap = (key: string, reason = "ended-without-complete", sessionID?: string) => ({ key, reason, sessionID });

  test("prunes vanished gaps from pending and alerted but keeps current keys", () => {
    const pending = new Map([["kept", "fingerprint"], ["vanished", "fingerprint"]]);
    const alerted = new Set(["kept-alerted", "vanished-alerted"]);
    pruneGapTracking(pending, alerted, new Set(["kept", "kept-alerted"]));
    expect([...pending]).toEqual([["kept", "fingerprint"]]);
    expect([...alerted]).toEqual(["kept-alerted"]);
  });

  test("confirms only matching fingerprints on the second tick", () => {
    const pending = new Map<string, string>();
    const alerted = new Set<string>();
    const original = gap("a");
    expect(confirmPendingGaps(pending, alerted, [original])).toEqual([]);
    expect(confirmPendingGaps(pending, alerted, [original])).toEqual([original]);
  });

  test("changed fingerprints require confirmation again and alerted gaps are not re-pended", () => {
    const pending = new Map<string, string>();
    const alerted = new Set(["alerted"]);
    expect(confirmPendingGaps(pending, alerted, [gap("a")])).toEqual([]);
    const changed = gap("a", "died");
    expect(confirmPendingGaps(pending, alerted, [changed])).toEqual([]);
    expect(confirmPendingGaps(pending, alerted, [changed])).toEqual([changed]);
    expect(confirmPendingGaps(pending, alerted, [gap("alerted")])).toEqual([]);
    expect(pending.has("alerted")).toBe(false);
  });

  test("mission and session changes each restart two-tick confirmation", () => {
    const pending = new Map<string, string>();
    const alerted = new Set<string>();
    const withMission = { key: "a", reason: "died", missionID: "m1", sessionID: "s1" };
    const changedMission = { ...withMission, missionID: "m2" };
    const changedSession = { ...changedMission, sessionID: "s2" };
    expect(confirmPendingGaps(pending, alerted, [withMission])).toEqual([]);
    expect(confirmPendingGaps(pending, alerted, [withMission])).toEqual([withMission]);
    expect(confirmPendingGaps(pending, alerted, [changedMission])).toEqual([]);
    expect(confirmPendingGaps(pending, alerted, [changedMission])).toEqual([changedMission]);
    expect(confirmPendingGaps(pending, alerted, [changedSession])).toEqual([]);
    expect(confirmPendingGaps(pending, alerted, [changedSession])).toEqual([changedSession]);
  });

  test("marks alerted gaps and evicts the oldest entries beyond the FIFO cap", () => {
    expect(RECONCILE_ALERT_CAP).toBe(200);
    const pending = new Map(["a", "b", "c", "d"].map((key) => [key, "fingerprint"]));
    const alerted = new Set<string>();
    markGapsAlerted(pending, alerted, [gap("a"), gap("b"), gap("c"), gap("d")], 3);
    expect([...alerted]).toEqual(["b", "c", "d"]);
    expect(pending.size).toBe(0);
    markGapsAlerted(pending, alerted, [gap("e")]);
    expect([...alerted]).toEqual(["b", "c", "d", "e"]);
    const capped = new Set(Array.from({ length: 200 }, (_, index) => `old-${index}`));
    markGapsAlerted(new Map(), capped, [gap("new")]);
    expect(capped.size).toBe(200);
    expect(capped.has("old-0")).toBe(false);
    expect(capped.has("new")).toBe(true);
  });
});
