import type { ReviewFile } from "./store";

export type ReviewBindingKind = "exact-tip" | "clean-rebase-waived" | "stale-tip";

type Refusal = { ok: false; reason: string; message: string };

interface WaiverMission {
  rebaseWaivers?: Array<{ fromCommit: string; toCommit: string }>;
}

export function reviewBindingFor(
  mission: WaiverMission,
  reviewTip: string,
  missionTip: string,
): ReviewBindingKind {
  if (reviewTip === missionTip) return "exact-tip";
  const waivers = mission.rebaseWaivers ?? [];
  let cursor = reviewTip;
  const visited = new Set([cursor]);
  for (;;) {
    const hop = waivers.find((waiver) => waiver.fromCommit === cursor);
    if (!hop) return "stale-tip";
    if (hop.toCommit === missionTip) return "clean-rebase-waived";
    if (visited.has(hop.toCommit)) return "stale-tip";
    visited.add(hop.toCommit);
    cursor = hop.toCommit;
  }
}

export function evaluateArtifactMergeTipBinding(input: {
  mission: { id: string; acceptance?: unknown; completionTip?: string | null };
  missionTip: string;
}): { ok: true } | Refusal {
  const { mission, missionTip } = input;
  const acceptance = mission.acceptance;
  if (!acceptance || Array.isArray(acceptance)) {
    return {
      ok: false,
      reason: "no-acceptance",
      message: `Artifact mission ${mission.id} has no acceptance; record one with TowerMission action "accept" before merging.`,
    };
  }
  if (!mission.completionTip || missionTip !== mission.completionTip) {
    return {
      ok: false,
      reason: "tip-moved",
      message: `Branch tip ${missionTip} moved after completion ${mission.completionTip ?? "(none)"} for artifact mission ${mission.id}.`,
    };
  }
  const acceptanceRecord = acceptance as { acceptanceTip: string };
  if (acceptanceRecord.acceptanceTip !== mission.completionTip) {
    return {
      ok: false,
      reason: "completion-tip-mismatch",
      message: `Acceptance tip ${acceptanceRecord.acceptanceTip} does not match completion tip ${mission.completionTip} for mission ${mission.id}.`,
    };
  }
  return { ok: true };
}

export function evaluateBuildMergeTipBinding(input: {
  mission: {
    id: string;
    completionTip?: string | null;
    rebaseWaivers?: Array<{ fromCommit: string; toCommit: string }>;
  };
  review: ReviewFile | undefined;
  missionTip: string;
}): { ok: true; reviewBinding: ReviewBindingKind } | Refusal {
  const { mission, review, missionTip } = input;
  if (!review) return { ok: false, reason: "no-review", message: `Mission ${mission.id} has no review.` };
  if (review.status === "hold" || review.status === "fix-then-merge") {
    return { ok: false, reason: "review-hold", message: `Review is ${review.status}.` };
  }
  if (review.status !== "clean") return { ok: false, reason: "not-clean", message: `Review is ${review.status}.` };
  if (review.merge !== "merge") {
    return { ok: false, reason: "review-not-approved", message: "Review did not approve a merge." };
  }
  if (missionTip !== mission.completionTip) {
    return { ok: false, reason: "tip-moved", message: `Branch tip ${missionTip} moved after completion.` };
  }
  const reviewBinding = reviewBindingFor(mission, review.tip, missionTip);
  if (reviewBinding === "stale-tip") {
    return { ok: false, reason: "tip-moved", message: `Review tip ${review.tip} does not match ${missionTip}.` };
  }
  return { ok: true, reviewBinding };
}

export function evaluateAcceptTipBinding(input: {
  mission: { id: string; branch: string; completionTip?: string | null };
  branchTip: string | undefined;
  acceptanceTip: string;
}): { ok: true } | Refusal {
  const { mission, branchTip, acceptanceTip } = input;
  if (branchTip === undefined) {
    return { ok: false, reason: "tip-moved", message: `Mission ${mission.id} branch ${mission.branch} does not exist.` };
  }
  if (branchTip !== mission.completionTip) {
    return {
      ok: false,
      reason: "tip-moved",
      message: `Branch ${mission.branch} is at ${branchTip}, but mission ${mission.id} completed at ${mission.completionTip ?? "(none)"}.`,
    };
  }
  if (acceptanceTip !== mission.completionTip) {
    return {
      ok: false,
      reason: "completion-tip-mismatch",
      message: `acceptanceTip ${acceptanceTip} does not match completion tip ${mission.completionTip} for mission ${mission.id}.`,
    };
  }
  return { ok: true };
}

export function hasArtifactAcceptanceRecord(mission: { acceptance?: unknown }): boolean {
  return mission.acceptance !== undefined && !Array.isArray(mission.acceptance);
}
