import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import {
  handleOwnerWakeFailure,
  isCanonicalLocation,
  parseReconcileOptions,
  parseReviewerTimeoutMs,
  startReconcileTimer,
} from "../src/index";
import type { TowerState } from "../src/store";

function baseState(overrides: Partial<TowerState> = {}): TowerState {
  return {
    version: 1,
    base: "main",
    ownerSessionID: "ses_owner",
    mode: "on",
    missions: [],
    roster: {},
    reviews: {},
    ...overrides,
  };
}

describe("index reconcile helpers", () => {
  test("parseReconcileOptions applies defaults and clamps the interval", () => {
    expect(parseReconcileOptions({})).toEqual({ enabled: true, intervalMs: 60_000 });
    expect(parseReconcileOptions({ reconcile: false, reconcileIntervalMs: 5_000 })).toEqual({
      enabled: false,
      intervalMs: 5_000,
    });
    expect(parseReconcileOptions({ reconcileIntervalMs: 50 })).toEqual({
      enabled: true,
      intervalMs: 1_000,
    });
    expect(parseReconcileOptions({ reconcileIntervalMs: Number.NaN })).toEqual({
      enabled: true,
      intervalMs: 60_000,
    });
    expect(parseReconcileOptions({ reconcileIntervalMs: "1000" })).toEqual({
      enabled: true,
      intervalMs: 60_000,
    });
  });

  test("parseReviewerTimeoutMs accepts only positive finite numbers", () => {
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      expect(parseReviewerTimeoutMs(undefined)).toBeUndefined();
      expect(warns).toEqual([]);
      expect(parseReviewerTimeoutMs(5000)).toBe(5000);
      expect(parseReviewerTimeoutMs(1)).toBe(1);
      expect(warns).toEqual([]);
      const invalidValues: unknown[] = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "1000"];
      for (const value of invalidValues) {
        const before = warns.length;
        expect(parseReviewerTimeoutMs(value)).toBeUndefined();
        expect(warns).toHaveLength(before + 1);
        expect(warns.at(-1)).toContain("[tower] Ignoring invalid reviewerTimeoutMs option");
      }
    } finally {
      console.warn = originalWarn;
    }
  });

  test("isCanonicalLocation compares normalized directories", () => {
    const dir = resolve("tmp", "tower-location");
    expect(isCanonicalLocation(dir, dir)).toBe(true);
    expect(isCanonicalLocation(join(dir, "worker"), dir)).toBe(false);
    if (process.platform === "win32") {
      expect(isCanonicalLocation(dir.toUpperCase(), dir)).toBe(true);
    }
  });

  test("startReconcileTimer schedules only canonical locations, unrefs, runs reconcile, and clears on cleanup", async () => {
    const dir = resolve("tmp", "tower-canonical");
    let scheduled: { callback: () => void; ms: number } | undefined;
    let cleared = 0;
    let unrefCalls = 0;
    const handle = {
      unref: () => {
        unrefCalls += 1;
      },
    };
    let calls = 0;
    const stop = startReconcileTimer({
      enabled: true,
      intervalMs: 1234,
      directory: dir,
      canonical: dir,
      reconcile: async () => {
        calls += 1;
      },
      setIntervalFn: (callback, ms) => {
        scheduled = { callback, ms };
        return handle;
      },
      clearIntervalFn: (clearedHandle) => {
        expect(clearedHandle).toBe(handle);
        cleared += 1;
      },
    });

    expect(scheduled?.ms).toBe(1234);
    expect(unrefCalls).toBe(1);
    scheduled!.callback();
    await Promise.resolve();
    expect(calls).toBe(1);
    stop();
    stop();
    expect(cleared).toBe(1);

    let scheduleCalls = 0;
    startReconcileTimer({
      enabled: false,
      intervalMs: 1000,
      directory: dir,
      canonical: dir,
      reconcile: async () => undefined,
      setIntervalFn: () => {
        scheduleCalls += 1;
        return handle;
      },
    });
    startReconcileTimer({
      enabled: true,
      intervalMs: 1000,
      directory: join(dir, "worker"),
      canonical: dir,
      reconcile: async () => undefined,
      setIntervalFn: () => {
        scheduleCalls += 1;
        return handle;
      },
    });
    expect(scheduleCalls).toBe(0);
  });

  test("startReconcileTimer routes reconcile errors to onError", async () => {
    const dir = resolve("tmp", "tower-canonical-errors");
    let callback: (() => void) | undefined;
    const errors: unknown[] = [];
    startReconcileTimer({
      enabled: true,
      intervalMs: 1000,
      directory: dir,
      canonical: dir,
      reconcile: async () => {
        throw new Error("scan boom");
      },
      setIntervalFn: (scheduled) => {
        callback = scheduled;
        return {};
      },
      onError: (error) => {
        errors.push(error);
      },
    });

    callback!();
    await Promise.resolve();
    await Promise.resolve();
    expect(errors.map((error) => String(error))).toContain("Error: scan boom");
  });

  test("handleOwnerWakeFailure records failures only for the owner after an auto-wake", async () => {
    const calls: Array<[string, number | undefined]> = [];
    const deps = (state: TowerState | undefined) => ({
      readState: async () => state,
      noteWakeFailure: async (message: string, retryAfterMs?: number) => {
        calls.push([message, retryAfterMs]);
      },
      warn: () => undefined,
    });

    expect(
      await handleOwnerWakeFailure(
        { sessionID: "ses_owner", message: "429", retryAfterMs: 1000 },
        deps(baseState({ autoWake: { lastWakeAt: "2026-01-01T00:00:00.000Z" } })),
      ),
    ).toBe(true);
    expect(calls).toEqual([["429", 1000]]);
    expect(
      await handleOwnerWakeFailure(
        { sessionID: "ses_other", message: "429" },
        deps(baseState({ autoWake: { lastWakeAt: "2026-01-01T00:00:00.000Z" } })),
      ),
    ).toBe(false);
    expect(
      await handleOwnerWakeFailure(
        { sessionID: "ses_owner", message: "429" },
        deps(baseState({ autoWake: {} })),
      ),
    ).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("handleOwnerWakeFailure warns instead of throwing when bookkeeping fails", async () => {
    const warns: string[] = [];
    const result = await handleOwnerWakeFailure(
      { sessionID: "ses_owner", message: "overloaded" },
      {
        readState: async () => baseState({ autoWake: { lastWakeAt: "2026-01-01T00:00:00.000Z" } }),
        noteWakeFailure: async () => {
          throw new Error("store locked");
        },
        warn: (line) => warns.push(line),
      },
    );

    expect(result).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("[tower]");
    expect(warns[0]).toContain("store locked");
  });
});
