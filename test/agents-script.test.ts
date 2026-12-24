import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

const checker = (await import(new URL("../scripts/check-agents.mjs", import.meta.url).href)) as {
  checkAgentsText: (text: string) => { errors: string[]; lines: number; bytes: number };
};

describe("check-agents script", () => {
  test("accepts the repository AGENTS.md and normalizes CRLF", () => {
    const text = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
    const lf = text.replace(/\r\n?/g, "\n");
    const result = checker.checkAgentsText(lf.replace(/\n/g, "\r\n"));
    expect(result.errors).toEqual([]);
    expect(result.bytes).toBe(Buffer.byteLength(lf, "utf8"));
    expect(checker.checkAgentsText(text).errors).toEqual([]);
  });

  test("rejects line overflow and byte overflow", () => {
    const manyLines = checker.checkAgentsText(Array.from({ length: 46 }, () => "x").join("\n"));
    expect(manyLines.errors.some((error) => error.includes("line count"))).toBe(true);

    const longLine = checker.checkAgentsText(`# AGENTS\n${"字".repeat(1400)}`);
    expect(longLine.errors.some((error) => error.includes("byte size"))).toBe(true);
  });

  test("rejects volatile test counts and source line estimates", () => {
    for (const snippet of ["426 pass / 28 files", "测试（426 个 / 28 文件）", "状态机（约 3.4k 行）"]) {
      const result = checker.checkAgentsText(`# AGENTS\n${snippet}\n`);
      expect(result.errors.some((error) => error.startsWith("contains "))).toBe(true);
    }
    expect(checker.checkAgentsText("运行全量测试，本文件保持精简").errors).toEqual([]);
  });
});
