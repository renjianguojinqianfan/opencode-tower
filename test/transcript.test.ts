import { describe, expect, test } from "bun:test";
import {
  formatTranscript,
  TRANSCRIPT_MAX_LINE_LENGTH,
  TRANSCRIPT_MAX_LINES,
  TRANSCRIPT_MAX_TOTAL_LENGTH,
} from "../src/transcript";

describe("transcript formatter", () => {
  test("formats user, synthetic, system, shell, and assistant text and tool messages", () => {
    const lines = formatTranscript([
      { type: "user", text: "please fix the bug" },
      { type: "synthetic", description: "Tower", text: "Mission t1 completed." },
      { type: "system", text: "You are the Tower worker." },
      { type: "shell", command: "bun test", status: "exited", exit: 0, output: { output: "all green\n3 pass" } },
      {
        type: "assistant",
        content: [
          { type: "reasoning", text: "hidden chain" },
          { type: "text", text: "I will run the tests." },
          { type: "tool", name: "shell", state: { status: "completed", input: { command: "bun test" } } },
        ],
      },
      { type: "idle", outcome: "succeeded" },
      { type: "compaction", status: "completed", summary: "compacted history" },
    ]);

    expect(lines).toEqual([
      "user: please fix the bug",
      "synthetic(Tower): Mission t1 completed.",
      "system: You are the Tower worker.",
      "shell: bun test [exited exit=0] all green 3 pass",
      "assistant: I will run the tests.",
      'assistant tool shell [completed]: {"command":"bun test"}',
      "[idle] succeeded",
      "[compaction] compacted history",
    ]);
  });

  test("keeps the latest 40 lines with an omission marker", () => {
    const messages = Array.from({ length: 60 }, (_, index) => ({ type: "user", text: `message ${index}` }));
    const lines = formatTranscript(messages);

    expect(lines).toHaveLength(TRANSCRIPT_MAX_LINES);
    expect(lines[0]).toBe("… 21 earlier line(s) omitted");
    expect(lines.at(-1)).toBe("user: message 59");
  });

  test("truncates each line to 500 characters and the total to 12000 characters", () => {
    const long = "x".repeat(900);
    const single = formatTranscript([{ type: "assistant", content: [{ type: "text", text: long }] }]);
    expect(single).toHaveLength(1);
    expect(single[0]!.length).toBe(TRANSCRIPT_MAX_LINE_LENGTH);
    expect(single[0]!.endsWith("…")).toBe(true);

    const many = Array.from({ length: 40 }, () => ({ type: "user", text: long }));
    const lines = formatTranscript(many);
    expect(lines[0]).toContain("earlier line(s) omitted");
    expect(lines.join("\n").length).toBeLessThanOrEqual(TRANSCRIPT_MAX_TOTAL_LENGTH);
    expect(lines.length).toBeGreaterThan(1);
  });

  test("handles non-serializable tool input without throwing", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const lines = formatTranscript([
      {
        type: "assistant",
        content: [{ type: "tool", name: "shell", state: { status: "completed", input: circular } }],
      },
    ]);
    expect(lines[0]).toBe("assistant tool shell [completed]");
  });
});
