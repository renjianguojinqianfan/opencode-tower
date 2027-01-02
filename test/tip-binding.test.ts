import { describe, expect, test } from "bun:test";
import {
  evaluateAcceptTipBinding,
  evaluateArtifactMergeTipBinding,
  evaluateBuildMergeTipBinding,
  hasArtifactAcceptanceRecord,
  reviewBindingFor,
} from "../src/tip-binding";
import { reviewBindingFor as missionReviewBindingFor } from "../src/mission";
import type { ReviewFile } from "../src/store";

function review(overrides: Partial<ReviewFile> = {}): ReviewFile {
  return {
    missionID: "t1",
    tip: "tip-a",
    status: "clean",
    merge: "merge",
    reviewerSessionID: "ses_r1",
    round: 1,
    findings: [],
    ...overrides,
  };
}

describe("evaluateArtifactMergeTipBinding", () => {
  for (const acceptance of [undefined, []]) {
    test(`no acceptance takes precedence over a moved tip (${JSON.stringify(acceptance)})`, () => {
      expect(
        evaluateArtifactMergeTipBinding({
          mission: { id: "t1", acceptance, completionTip: "tip-a" },
          missionTip: "tip-b",
        }),
      ).toEqual({
        ok: false,
        reason: "no-acceptance",
        message: 'Artifact mission t1 has no acceptance; record one with TowerMission action "accept" before merging.',
      });
    });
  }

  test("missing completion tip reports tip-moved with (none)", () => {
    expect(
      evaluateArtifactMergeTipBinding({
        mission: { id: "t1", acceptance: { acceptanceTip: "tip-a" } },
        missionTip: "tip-a",
      }),
    ).toEqual({
      ok: false,
      reason: "tip-moved",
      message: "Branch tip tip-a moved after completion (none) for artifact mission t1.",
    });
  });

  test("moved branch tip reports the recorded completion tip", () => {
    expect(
      evaluateArtifactMergeTipBinding({
        mission: { id: "t1", acceptance: { acceptanceTip: "tip-a" }, completionTip: "tip-a" },
        missionTip: "tip-b",
      }),
    ).toEqual({
      ok: false,
      reason: "tip-moved",
      message: "Branch tip tip-b moved after completion tip-a for artifact mission t1.",
    });
  });

  test("acceptance mismatch preserves the capitalized merge-gate message", () => {
    expect(
      evaluateArtifactMergeTipBinding({
        mission: { id: "t1", acceptance: { acceptanceTip: "tip-old" }, completionTip: "tip-a" },
        missionTip: "tip-a",
      }),
    ).toEqual({
      ok: false,
      reason: "completion-tip-mismatch",
      message: "Acceptance tip tip-old does not match completion tip tip-a for mission t1.",
    });
  });

  test("matching acceptance, completion, and branch tips pass", () => {
    expect(
      evaluateArtifactMergeTipBinding({
        mission: { id: "t1", acceptance: { acceptanceTip: "tip-a" }, completionTip: "tip-a" },
        missionTip: "tip-a",
      }),
    ).toEqual({ ok: true });
  });
});

describe("evaluateBuildMergeTipBinding", () => {
  test("missing review takes precedence over a moved tip", () => {
    expect(
      evaluateBuildMergeTipBinding({
        mission: { id: "t1", completionTip: "tip-a" },
        review: undefined,
        missionTip: "tip-b",
      }),
    ).toEqual({ ok: false, reason: "no-review", message: "Mission t1 has no review." });
  });

  for (const status of ["hold", "fix-then-merge"] as const) {
    test(`${status} review takes precedence over merge approval`, () => {
      expect(
        evaluateBuildMergeTipBinding({
          mission: { id: "t1", completionTip: "tip-a" },
          review: review({ status, merge: "hold" }),
          missionTip: "tip-b",
        }),
      ).toEqual({ ok: false, reason: "review-hold", message: `Review is ${status}.` });
    });
  }

  test("pending review is not clean", () => {
    expect(
      evaluateBuildMergeTipBinding({
        mission: { id: "t1", completionTip: "tip-a" },
        review: review({ status: "pending", merge: null }),
        missionTip: "tip-a",
      }),
    ).toEqual({ ok: false, reason: "not-clean", message: "Review is pending." });
  });

  for (const merge of ["hold", null] as const) {
    test(`clean review without merge approval is refused (${merge})`, () => {
      expect(
        evaluateBuildMergeTipBinding({
          mission: { id: "t1", completionTip: "tip-a" },
          review: review({ merge }),
          missionTip: "tip-a",
        }),
      ).toEqual({ ok: false, reason: "review-not-approved", message: "Review did not approve a merge." });
    });
  }

  test("branch tip movement takes precedence over stale review binding", () => {
    expect(
      evaluateBuildMergeTipBinding({
        mission: { id: "t1", completionTip: "tip-a" },
        review: review({ tip: "tip-a" }),
        missionTip: "tip-b",
      }),
    ).toEqual({ ok: false, reason: "tip-moved", message: "Branch tip tip-b moved after completion." });
  });

  test("exact review tip binds exactly", () => {
    expect(
      evaluateBuildMergeTipBinding({
        mission: { id: "t1", completionTip: "tip-a" },
        review: review({ tip: "tip-a" }),
        missionTip: "tip-a",
      }),
    ).toEqual({ ok: true, reviewBinding: "exact-tip" });
  });

  for (const waivers of [
    [{ fromCommit: "tip-a", toCommit: "tip-c" }],
    [
      { fromCommit: "tip-a", toCommit: "tip-b" },
      { fromCommit: "tip-b", toCommit: "tip-c" },
    ],
  ]) {
    test(`clean rebase waiver chain binds (${waivers.length} hop)`, () => {
      expect(
        evaluateBuildMergeTipBinding({
          mission: { id: "t1", completionTip: "tip-c", rebaseWaivers: waivers },
          review: review({ tip: "tip-a" }),
          missionTip: "tip-c",
        }),
      ).toEqual({ ok: true, reviewBinding: "clean-rebase-waived" });
    });
  }

  test("waiver cycle terminates with stale-tip", () => {
    expect(
      evaluateBuildMergeTipBinding({
        mission: {
          id: "t1",
          completionTip: "tip-c",
          rebaseWaivers: [
            { fromCommit: "tip-a", toCommit: "tip-b" },
            { fromCommit: "tip-b", toCommit: "tip-a" },
          ],
        },
        review: review({ tip: "tip-a" }),
        missionTip: "tip-c",
      }),
    ).toEqual({ ok: false, reason: "tip-moved", message: "Review tip tip-a does not match tip-c." });
  });

  test("missing waivers leave a different review tip stale", () => {
    expect(
      evaluateBuildMergeTipBinding({
        mission: { id: "t1", completionTip: "tip-b" },
        review: review({ tip: "tip-a" }),
        missionTip: "tip-b",
      }),
    ).toEqual({ ok: false, reason: "tip-moved", message: "Review tip tip-a does not match tip-b." });
  });
});

describe("reviewBindingFor", () => {
  test("returns each binding kind and is re-exported unchanged from mission", () => {
    expect(missionReviewBindingFor).toBe(reviewBindingFor);
    expect(reviewBindingFor({}, "tip-a", "tip-a")).toBe("exact-tip");
    expect(
      reviewBindingFor({ rebaseWaivers: [{ fromCommit: "tip-a", toCommit: "tip-b" }] }, "tip-a", "tip-b"),
    ).toBe("clean-rebase-waived");
    expect(reviewBindingFor({}, "tip-a", "tip-b")).toBe("stale-tip");
  });
});

describe("evaluateAcceptTipBinding", () => {
  test("missing branch reports tip-moved", () => {
    expect(
      evaluateAcceptTipBinding({
        mission: { id: "t1", branch: "feat/t1", completionTip: "tip-a" },
        branchTip: undefined,
        acceptanceTip: "tip-a",
      }),
    ).toEqual({ ok: false, reason: "tip-moved", message: "Mission t1 branch feat/t1 does not exist." });
  });

  test("moved branch reports its current tip", () => {
    expect(
      evaluateAcceptTipBinding({
        mission: { id: "t1", branch: "feat/t1", completionTip: "tip-a" },
        branchTip: "tip-b",
        acceptanceTip: "tip-b",
      }),
    ).toEqual({
      ok: false,
      reason: "tip-moved",
      message: "Branch feat/t1 is at tip-b, but mission t1 completed at tip-a.",
    });
  });

  test("acceptance mismatch preserves the lowercase accept-gate message", () => {
    expect(
      evaluateAcceptTipBinding({
        mission: { id: "t1", branch: "feat/t1", completionTip: "tip-a" },
        branchTip: "tip-a",
        acceptanceTip: "tip-old",
      }),
    ).toEqual({
      ok: false,
      reason: "completion-tip-mismatch",
      message: "acceptanceTip tip-old does not match completion tip tip-a for mission t1.",
    });
  });

  test("missing completion tip uses (none) in the moved-branch message", () => {
    expect(
      evaluateAcceptTipBinding({
        mission: { id: "t1", branch: "feat/t1" },
        branchTip: "tip-a",
        acceptanceTip: "tip-a",
      }),
    ).toEqual({
      ok: false,
      reason: "tip-moved",
      message: "Branch feat/t1 is at tip-a, but mission t1 completed at (none).",
    });
  });

  test("matching branch, completion, and acceptance tips pass", () => {
    expect(
      evaluateAcceptTipBinding({
        mission: { id: "t1", branch: "feat/t1", completionTip: "tip-a" },
        branchTip: "tip-a",
        acceptanceTip: "tip-a",
      }),
    ).toEqual({ ok: true });
  });
});

describe("hasArtifactAcceptanceRecord", () => {
  test("distinguishes artifact acceptance from legacy string criteria", () => {
    expect(hasArtifactAcceptanceRecord({})).toBe(false);
    expect(hasArtifactAcceptanceRecord({ acceptance: ["criteria"] })).toBe(false);
    expect(hasArtifactAcceptanceRecord({ acceptance: { acceptanceTip: "tip-a", acceptedAt: "now" } })).toBe(true);
  });
});
