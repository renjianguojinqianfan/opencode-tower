import { describe, expect, test } from "bun:test";

const compat = (await import(new URL("../scripts/check-compat-latest.mjs", import.meta.url).href)) as {
  parseSemver: (version: string) => { major: number; minor: number; patch: number } | null;
  isOutdated: (baseline: string, latest: string) => boolean;
};

describe("compat latest script", () => {
  test("parseSemver parses plain and v-prefixed versions", () => {
    expect(compat.parseSemver("2.6.3")).toEqual({ major: 2, minor: 6, patch: 3 });
    expect(compat.parseSemver("v2.6.3")).toEqual({ major: 2, minor: 6, patch: 3 });
    expect(compat.parseSemver(" 2.6 ")).toEqual({ major: 2, minor: 6, patch: 0 });
    expect(compat.parseSemver("garbage")).toBeNull();
    expect(compat.parseSemver("")).toBeNull();
  });

  test("isOutdated compares major/minor/patch numerically", () => {
    expect(compat.isOutdated("2.6.3", "2.6.3")).toBe(false);
    expect(compat.isOutdated("2.6.3", "v2.6.3")).toBe(false);
    expect(compat.isOutdated("2.6.3", "2.6.2")).toBe(false);
    expect(compat.isOutdated("2.6.3", "2.6.4")).toBe(true);
    expect(compat.isOutdated("2.6.9", "2.6.10")).toBe(true);
    expect(compat.isOutdated("2.6.3", "2.10.0")).toBe(true);
    expect(compat.isOutdated("2.6.3", "3.0.0")).toBe(true);
  });
});
