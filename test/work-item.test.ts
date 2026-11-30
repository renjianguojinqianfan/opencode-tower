import { describe, expect, test } from "bun:test";
import { TicketGraphPlanner, type WorkItem } from "../src/work-item";

const planner = new TicketGraphPlanner();
const item = (overrides: Partial<WorkItem> = {}): WorkItem => ({
  id: "a",
  title: "alpha",
  acceptance: ["alpha works"],
  scope: ["src/alpha.ts"],
  ...overrides,
});

function reason(items: WorkItem[], existingIDs?: string[]): string {
  const result = planner.preview(items, { base: "main", existingIDs });
  expect(result.ok).toBe(false);
  return result.ok ? "" : result.reason;
}

describe("TicketGraphPlanner", () => {
  test("previews a valid DAG with neutral mission fields", () => {
    const result = planner.preview(
      [
        item(),
        item({
          id: "b",
          title: "beta",
          deps: ["a"],
          acceptance: ["beta works", "beta is documented"],
          scope: ["docs\\beta.md"],
          context: "read alpha first",
        }),
      ],
      { base: "main" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.warnings).toEqual([]);
    expect(result.data.missions[1]).toMatchObject({
      id: "b",
      ticketID: "b",
      source: "work-item",
      deps: ["a"],
      acceptance: ["beta works", "beta is documented"],
      scope: ["docs/beta.md"],
      context: "read alpha first",
      branch: "feat/beta",
      tasks: [
        { id: "t1", text: "beta works", done: false },
        { id: "t2", text: "beta is documented", done: false },
      ],
    });
  });

  test("rejects duplicate IDs", () => expect(reason([item(), item()])).toBe("duplicate-id"));
  test("rejects unknown dependencies", () => expect(reason([item({ deps: ["missing"] })])).toBe("unknown-dep"));
  test("rejects self dependencies", () => expect(reason([item({ deps: ["a"] })])).toBe("self-dep"));
  test("rejects cycles with no partial preview", () => {
    expect(reason([item({ deps: ["b"] }), item({ id: "b", deps: ["a"] })])).toBe("cycle");
  });
  test("rejects missing and empty scope", () => {
    expect(reason([{ id: "a", title: "alpha", acceptance: ["works"] } as WorkItem])).toBe("missing-scope");
    expect(reason([item({ scope: [] })])).toBe("empty-scope");
  });
  test("rejects empty acceptance", () => expect(reason([item({ acceptance: [] })])).toBe("empty-acceptance"));
  test("rejects existing mission IDs", () => expect(reason([item()], ["a"])).toBe("mission-exists"));
  test("rejects duplicate branches", () => {
    expect(reason([item(), item({ id: "b" })])).toBe("duplicate-branch");
  });
  test("rejects paths outside the repository", () => {
    expect(reason([item({ scope: ["../outside.ts"] })])).toBe("invalid-scope");
  });
  test("accepts non-ASCII titles and keeps distinct branches", () => {
    const result = planner.preview(
      [item({ id: "a", title: "功能甲" }), item({ id: "b", title: "功能乙" })],
      { base: "main" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.missions.map((mission) => mission.slug)).toEqual(["功能甲", "功能乙"]);
    expect(result.data.missions.map((mission) => mission.branch)).toEqual(["feat/功能甲", "feat/功能乙"]);
  });
});
