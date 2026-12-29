import { describe, expect, test } from "bun:test";
import { MIN_OPENCODE_VERSION, opencodeVersionWarning } from "../src/version";

describe("OpenCode version guard", () => {
  test("accepts >=2.6.7 on 2.x without warning", () => {
    for (const version of ["2.6.7", "v2.6.9", "2.7.0", "2.8.3", "  v2.9  "]) {
      expect(opencodeVersionWarning(version)).toBeNull();
    }
  });

  test("warns below the minimum baseline or outside major 2", () => {
    for (const version of ["2.6.0", "2.6.6", "2.5.9", "2.4.2", "1.9.0", "3.0.0", "4.1.0"]) {
      const warning = opencodeVersionWarning(version);
      expect(warning).toBeTruthy();
      expect(warning).toContain(version);
      expect(warning).toContain(MIN_OPENCODE_VERSION);
      expect(warning).toContain(">=2.6.7");
    }
  });

  test("warns when the version cannot be parsed", () => {
    for (const raw of ["", "garbage", "2.6.7-rc.1"]) {
      expect(opencodeVersionWarning(raw)).toContain("Unrecognized OpenCode version");
    }
  });
});
