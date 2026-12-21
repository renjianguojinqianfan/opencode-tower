import { describe, expect, test } from "bun:test";
import { gitLeaseActive, withGitLease } from "../src/lease";

describe("git lease", () => {
  test("serializes concurrent leases in call order without overlap", async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = withGitLease("ses_first", async () => {
      events.push("first-start");
      await gate;
      events.push("first-end");
      return "first";
    });
    const second = withGitLease("ses_second", async () => {
      events.push("second-start");
      events.push("second-end");
      return "second";
    });

    await Promise.resolve();
    expect(events).toEqual(["first-start"]);
    expect(gitLeaseActive()).toBe(true);
    expect(gitLeaseActive("ses_first")).toBe(true);
    expect(gitLeaseActive("ses_second")).toBe(false);
    expect(gitLeaseActive("ses_other")).toBe(false);

    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual(["first", "second"]);
    expect(events).toEqual(["first-start", "first-end", "second-start", "second-end"]);
    expect(gitLeaseActive()).toBe(false);
    expect(gitLeaseActive("ses_first")).toBe(false);
    expect(gitLeaseActive("ses_second")).toBe(false);
  });

  test("a failing lease releases the queue for the next caller", async () => {
    const events: string[] = [];
    const first = withGitLease("ses_fail", async () => {
      events.push("fail-start");
      throw new Error("boom");
    });
    const second = withGitLease("ses_after", async () => {
      events.push("after");
      return 42;
    });

    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe(42);
    expect(events).toEqual(["fail-start", "after"]);
    expect(gitLeaseActive()).toBe(false);
    expect(gitLeaseActive("ses_fail")).toBe(false);
  });
});
