import { describe, expect, test } from "bun:test";
import { isSessionRunning } from "../src/liveness";

describe("session liveness", () => {
  test("treats a turn started at or after load as running", () => {
    expect(isSessionRunning({ busy: 250, idle: 200 }, 200)).toBe(true);
    expect(isSessionRunning({ busy: 250 }, 200)).toBe(true);
    expect(isSessionRunning({ busy: 200, idle: 100 }, 200)).toBe(true);
    expect(isSessionRunning({ busy: 200 }, 200)).toBe(true);
  });

  test("does not mistake an idle timestamp at the load boundary for activity", () => {
    expect(isSessionRunning({ busy: 200, idle: 200 }, 100)).toBe(false);
    expect(isSessionRunning({ busy: 200, idle: 200 }, 200)).toBe(false);
  });

  test("treats an idle session as not running", () => {
    expect(isSessionRunning({ busy: 200, idle: 250 }, 200)).toBe(false);
    expect(isSessionRunning({}, 200)).toBe(false);
    expect(isSessionRunning(undefined, 200)).toBe(false);
  });

  test("treats a busy timestamp from before load as a dead run", () => {
    expect(isSessionRunning({ busy: 100, idle: 50 }, 200)).toBe(false);
    expect(isSessionRunning({ busy: 100 }, 200)).toBe(false);
  });
});
