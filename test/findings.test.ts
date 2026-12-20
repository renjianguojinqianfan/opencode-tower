import { describe, expect, test } from "bun:test";
import { formatFinding, validateFinding, validateFindings, type Finding } from "../src/findings";

describe("structured findings", () => {
  test("validateFinding accepts each finding type and optional fields", () => {
    for (const type of ["bug", "improve", "vuln", "idea"] as const) {
      expect(validateFinding({ type, title: `${type} title` })).toEqual({ type, title: `${type} title` });
    }
    const full: Finding = {
      type: "bug",
      title: "Broken edge",
      severity: "high",
      summary: "null deref",
      location: "src/alpha.ts:10",
      details: "deref when x is null",
      suggestedFix: "guard x",
    };
    expect(validateFinding(full)).toEqual(full);
  });

  test("validateFinding rejects unknown type, missing title, and extra fields", () => {
    expect(validateFinding({ type: "nope", title: "x" })).toContain("type must be one of");
    expect(validateFinding({ type: "bug" })).toContain("title");
    expect(validateFinding({ type: "bug", title: "   " })).toContain("title");
    expect(validateFinding({ type: "bug", title: "x", extra: true })).toContain("unknown finding field: extra");
    expect(validateFinding({ type: "bug", title: "x", severity: 3 })).toContain("severity must be a string");
    expect(validateFinding("not an object")).toContain("object");
  });

  test("validateFindings mixes legacy strings and objects", () => {
    const result = validateFindings(["legacy", { type: "vuln", title: "Injection" }]);
    expect(result).toEqual({
      ok: true,
      findings: ["legacy", { type: "vuln", title: "Injection" }],
    });
    expect(validateFindings([{ type: "bug" }])).toEqual({
      ok: false,
      message: "findings[0]: finding title is required and must be a non-empty string",
    });
  });

  test("formatFinding keeps strings verbatim and formats objects readably", () => {
    expect(formatFinding("plain finding")).toBe("plain finding");
    expect(formatFinding({ type: "improve", title: "Rename helper" })).toBe("[improve] Rename helper");
    expect(
      formatFinding({
        type: "bug",
        title: "Broken edge",
        severity: "high",
        summary: "null deref",
        location: "src/alpha.ts:10",
        details: "deref when x is null",
        suggestedFix: "guard x",
      }),
    ).toBe("[bug/high] Broken edge — null deref (src/alpha.ts:10) deref when x is null suggestedFix: guard x");
  });
});
