import { describe, expect, test } from "bun:test";
import { formatFinding, MAX_FINDING_TEXT_LENGTH, validateFinding, validateFindings, type Finding } from "../src/findings";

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

  test("formatFinding tolerates malformed non-finding values without throwing", () => {
    expect(formatFinding(null as never)).toBe("null");
    expect(formatFinding(undefined as never)).toBe("undefined");
    expect(formatFinding(42 as never)).toBe("42");
    expect(formatFinding({ type: "bug" } as never)).toBe('{"type":"bug"}');
    expect(() => formatFinding({ type: "bug", title: "x", details: {} as never })).not.toThrow();
  });

  test("validateFinding rejects text fields over the length limit", () => {
    const long = "x".repeat(MAX_FINDING_TEXT_LENGTH + 1);
    expect(validateFinding({ type: "bug", title: long })).toContain(`exceeds ${MAX_FINDING_TEXT_LENGTH}`);
    for (const field of ["summary", "location", "details", "suggestedFix"] as const) {
      expect(validateFinding({ type: "bug", title: "ok", [field]: long })).toContain(
        `finding ${field} exceeds ${MAX_FINDING_TEXT_LENGTH}`,
      );
    }
    expect(validateFinding({ type: "bug", title: "x".repeat(MAX_FINDING_TEXT_LENGTH) })).toMatchObject({
      type: "bug",
    });
  });
});
