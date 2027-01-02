import { describe, expect, test } from "bun:test";
import { isValidBranchName } from "../src/git";
import { slugify, TicketGraphPlanner, type WorkItem } from "../src/work-item";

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

  test("defaults kind to build and accepts survey and artifact", () => {
    const build = planner.preview([item()], { base: "main" });
    expect(build.ok).toBe(true);
    if (!build.ok) return;
    expect(build.data.missions[0]?.kind).toBe("build");

    const survey = planner.preview([item({ kind: "survey" })], { base: "main" });
    expect(survey.ok).toBe(true);
    if (!survey.ok) return;
    expect(survey.data.missions[0]?.kind).toBe("survey");

    const artifact = planner.preview([item({ kind: "artifact" })], { base: "main" });
    expect(artifact.ok).toBe(true);
    if (!artifact.ok) return;
    expect(artifact.data.missions[0]?.kind).toBe("artifact");
  });

  test("rejects invalid kind", () => {
    expect(reason([item({ kind: "other" as never })])).toBe("invalid-kind");
    expect(reason([item({ kind: 42 as never })])).toBe("invalid-kind");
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
  test("accepts non-ASCII titles and generates ASCII-safe distinct branches", () => {
    const result = planner.preview(
      [item({ id: "a", title: "功能甲" }), item({ id: "b", title: "功能乙" })],
      { base: "main" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const branches = result.data.missions.map((mission) => mission.branch);
    const slugs = result.data.missions.map((mission) => mission.slug);
    expect(new Set(branches).size).toBe(2);
    expect(slugs.every((slug) => /^mission-[0-9a-f]{6}$/.test(slug))).toBe(true);
    expect(branches.every((branch) => branch.startsWith("feat/mission-"))).toBe(true);
    expect(branches.every((branch) => isValidBranchName(branch))).toBe(true);
  });

  test("slugify keeps ASCII titles and produces deterministic hashed suffixes", () => {
    expect(slugify("Alpha feature")).toBe("alpha-feature");
    expect(slugify("Alpha feature")).toBe("alpha-feature");

    const first = slugify("功能甲");
    expect(first).toBe(slugify("功能甲"));
    expect(first).toMatch(/^mission-[0-9a-f]{6}$/);
    expect(first).not.toBe(slugify("功能乙"));
    expect(isValidBranchName(`feat/${first}`)).toBe(true);

    const mixed = slugify("功能 Alpha");
    expect(mixed).toMatch(/^alpha-[0-9a-f]{6}$/);
    expect(isValidBranchName(`feat/${mixed}`)).toBe(true);

    const empty = slugify("!!!");
    expect(empty).toBe("mission");
    expect(isValidBranchName(`feat/${empty}`)).toBe(true);
  });

  test("slugify hashes the original title instead of its NFKC projection", () => {
    const cjk = slugify("功能甲");
    expect(cjk).toMatch(/^mission-[0-9a-f]{6}$/);
    expect(slugify("功能甲")).toBe(cjk);

    // "Ａ" and "Ⓐ" share the same NFKC projection ("A"), so identical slugs would prove
    // the hash ran on the normalized projection rather than the original title.
    const fullwidth = slugify("Ａ");
    const circled = slugify("Ⓐ");
    expect(fullwidth).toMatch(/^a-[0-9a-f]{6}$/);
    expect(circled).toMatch(/^a-[0-9a-f]{6}$/);
    expect(fullwidth).not.toBe(circled);
    expect(fullwidth).not.toBe(slugify("A"));
    expect(isValidBranchName(`feat/${fullwidth}`)).toBe(true);
    expect(isValidBranchName(`feat/${circled}`)).toBe(true);

    const composed = slugify("é");
    const decomposed = slugify("e\u0301");
    expect(composed).not.toBe(decomposed);
    expect(isValidBranchName(`feat/${composed}`)).toBe(true);
    expect(isValidBranchName(`feat/${decomposed}`)).toBe(true);
  });

  test("slugify bounds slugs to 40 characters without dropping the suffix", () => {
    const longAscii = slugify("a".repeat(60));
    expect(longAscii.length).toBeLessThanOrEqual(40);
    expect(longAscii).toBe("a".repeat(40));
    expect(isValidBranchName(`feat/${longAscii}`)).toBe(true);

    const longMixed = slugify(`${"beta ".repeat(20)}功能甲`);
    expect(longMixed.length).toBeLessThanOrEqual(40);
    expect(longMixed).toMatch(/-[0-9a-f]{6}$/);
    expect(longMixed.endsWith("-")).toBe(false);
    expect(isValidBranchName(`feat/${longMixed}`)).toBe(true);
  });
});
