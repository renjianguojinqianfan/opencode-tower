import { describe, expect, test } from "bun:test";
import { opencodeVersionWarning, TESTED_OPENCODE_VERSION } from "../src/version";

describe("OpenCode version guard", () => {
  test("accepts the tested 2.6.x range", () => {
    expect(opencodeVersionWarning("2.6.3")).toBeNull();
    expect(opencodeVersionWarning("2.6.0")).toBeNull();
    expect(opencodeVersionWarning("v2.6.9")).toBeNull();
    expect(opencodeVersionWarning("  v2.6 ")).toBeNull();
  });

  test("warns outside the tested range", () => {
    for (const version of ["2.7.0", "3.0.0", "2.4.2"]) {
      const warning = opencodeVersionWarning(version);
      expect(warning).toBeTruthy();
      expect(warning).toContain(version);
      expect(warning).toContain("2.6.x");
      expect(warning).toContain(TESTED_OPENCODE_VERSION);
    }
  });

  test("warns when the version cannot be parsed", () => {
    expect(opencodeVersionWarning("")).toContain("Unrecognized OpenCode version");
    expect(opencodeVersionWarning("garbage")).toContain("Unrecognized OpenCode version");
  });
});
