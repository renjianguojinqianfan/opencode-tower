import { describe, expect, test } from "bun:test";

const compat = (await import(new URL("../scripts/check-compat-latest.mjs", import.meta.url).href)) as {
  parseSemver: (version: string) => { major: number; minor: number; patch: number } | null;
  isOutdated: (baseline: string, latest: string) => boolean;
  classifyVersionGap: (baseline: string, latest: string) => "none" | "patch" | "cross-minor";
  isMajorAhead: (baseline: string, latest: string) => boolean;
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

  test("classifyVersionGap separates patch lag from cross-minor/major lag", () => {
    expect(compat.classifyVersionGap("2.6.7", "2.6.7")).toBe("none");
    expect(compat.classifyVersionGap("^2.6.7", "2.6.7")).toBe("none");
    expect(compat.classifyVersionGap("2.6.7", "2.6.8")).toBe("patch");
    expect(compat.classifyVersionGap("2.6.7", "2.7.0")).toBe("cross-minor");
    expect(compat.classifyVersionGap("2.6.7", "3.0.0")).toBe("cross-minor");
    expect(compat.classifyVersionGap("2.6.7", "2.6.6")).toBe("none");
  });

  test("isMajorAhead ignores minor and patch upgrades", () => {
    expect(compat.isMajorAhead("2.6.7", "2.7.0")).toBe(false);
    expect(compat.isMajorAhead("^2.6.7", "2.7.0")).toBe(false);
    expect(compat.isMajorAhead("2.6.7", "2.6.8")).toBe(false);
    expect(compat.isMajorAhead("2.6.7", "2.6.6")).toBe(false);
  });

  test("isMajorAhead detects a newer major with or without a range prefix", () => {
    expect(compat.isMajorAhead("2.6.7", "3.0.0")).toBe(true);
    expect(compat.isMajorAhead("^2.6.7", "3.0.0")).toBe(true);
  });
});
