import { describe, expect, test } from "bun:test";
import {
  abandonRosterEntry,
  activeRosterEntry,
  armExpectedInterrupt,
  clearRosterLifecycle,
  clearRosterLifecycleKeepingInterrupt,
  completeReviewRoster,
  isRosterDeathWarning,
  pauseRosterEntry,
  planSessionLifecycle,
  releaseRosterEntry,
  resetReviewerRosterEntry,
  resumeRosterEntry,
  steerRosterEntry,
  type SessionLifecycleInput,
} from "../src/roster-lifecycle";
import type { ReviewFile, RosterEntry } from "../src/store";

const NOW = "2026-01-01T00:00:00.000Z";

function review(overrides: Partial<ReviewFile> = {}): ReviewFile {
  return {
    missionID: "t1",
    tip: "tip-1",
    status: "pending",
    merge: null,
    reviewerSessionID: "ses_reviewer",
    round: 1,
    findings: [],
    ...overrides,
  };
}

function lifecycleInput(overrides: Partial<SessionLifecycleInput> = {}): SessionLifecycleInput {
  return {
    stateMode: "on",
    entry: activeRosterEntry("worker", "t1"),
    missionStatus: "active",
    finalReviewStatus: undefined,
    finalReviewReviewerID: undefined,
    now: NOW,
    sessionID: "ses_worker",
    inputState: "idle",
    ...overrides,
  };
}

describe("planSessionLifecycle", () => {
  test("preserves mode-off, not-roster, and not-found failures", () => {
    expect(planSessionLifecycle(lifecycleInput({ stateMode: "off", entry: undefined }))).toEqual({
      kind: "fail",
      result: { ok: false, reason: "mode-off", message: "Tower is off." },
    });
    expect(planSessionLifecycle(lifecycleInput({ entry: undefined }))).toEqual({
      kind: "fail",
      result: {
        ok: false,
        reason: "not-roster",
        message: "Session ses_worker is not a Tower worker or reviewer.",
      },
    });
    expect(
      planSessionLifecycle(
        lifecycleInput({ entry: activeRosterEntry("reviewer", null), sessionID: "ses_reviewer" }),
      ),
    ).toEqual({
      kind: "fail",
      result: {
        ok: false,
        reason: "not-roster",
        message: "Session ses_reviewer is not a Tower worker or reviewer.",
      },
    });
    expect(planSessionLifecycle(lifecycleInput({ missionStatus: undefined }))).toEqual({
      kind: "fail",
      result: { ok: false, reason: "not-found", message: "Mission not found: t1" },
    });
  });

  test("records idle-without-complete for an active worker", () => {
    const entry = activeRosterEntry("worker", "t1");
    expect(planSessionLifecycle(lifecycleInput({ entry }))).toEqual({
      kind: "record",
      lifecycle: "idle-without-complete",
      missionID: "t1",
      detail: undefined,
      isDeath: false,
      message: "Recorded idle-without-complete for t1.",
      notifyText: "Session ses_worker for t1: idle-without-complete.",
      logEvent: {
        type: "session-lifecycle",
        sessionID: "ses_worker",
        missionID: "t1",
        lifecycle: "idle-without-complete",
        detail: undefined,
      },
    });
    expect(entry).toEqual({
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "idle-without-complete",
      lifecycleAt: NOW,
    });
  });

  test("records reviewer idle only for the matching pending review", () => {
    const entry = activeRosterEntry("reviewer", "t1");
    expect(
      planSessionLifecycle(
        lifecycleInput({ entry, sessionID: "ses_reviewer", missionStatus: "completed", review: review() }),
      ).kind,
    ).toBe("record");
    for (const currentReview of [
      review({ reviewerSessionID: "someone-else" }),
      review({ status: "clean" }),
    ]) {
      expect(
        planSessionLifecycle(
          lifecycleInput({
            entry: activeRosterEntry("reviewer", "t1"),
            sessionID: "ses_reviewer",
            missionStatus: "completed",
            review: currentReview,
          }),
        ),
      ).toEqual({
        kind: "noop",
        result: { ok: true, message: "No lifecycle update is needed." },
      });
    }
  });

  test("keeps final reviewer idle silent but records final reviewer death", () => {
    const entry = activeRosterEntry("reviewer", null);
    const facts = lifecycleInput({
      entry,
      sessionID: "ses_final",
      missionStatus: undefined,
      finalReviewStatus: "pending",
      finalReviewReviewerID: "ses_final",
    });
    expect(planSessionLifecycle(facts)).toEqual({
      kind: "noop",
      result: { ok: true, message: "No lifecycle update is needed for the final reviewer." },
    });
    for (const inputState of ["failed", "interrupted"] as const) {
      const deathEntry = activeRosterEntry("reviewer", null);
      const decision = planSessionLifecycle({
        ...facts,
        entry: deathEntry,
        inputState,
        detail: "final boom",
      });
      expect(decision).toMatchObject({
        kind: "record",
        lifecycle: inputState === "failed" ? "execution-failed" : "execution-interrupted",
        missionID: "final-review",
        isDeath: true,
        message: `Recorded ${inputState === "failed" ? "execution-failed" : "execution-interrupted"} for final-review.`,
      });
      expect(deathEntry).toMatchObject({
        status: "released",
        diedAt: NOW,
        deathStatus: inputState,
        deathReason: "final boom",
      });
    }
  });

  test("consumes expectedInterrupt only for interrupted events", () => {
    const interrupted = activeRosterEntry("worker", "t1");
    armExpectedInterrupt(interrupted, "pause");
    expect(
      planSessionLifecycle(lifecycleInput({ entry: interrupted, inputState: "interrupted" })),
    ).toEqual({
      kind: "expected-interrupt",
      expected: "pause",
      rosterMissionID: "t1",
      result: { ok: true, message: "Ignored expected interrupt for t1." },
      logEvent: {
        type: "session-lifecycle-expected-interrupt",
        sessionID: "ses_worker",
        missionID: "t1",
        expected: "pause",
      },
    });
    expect(interrupted.expectedInterrupt).toBeUndefined();

    const failed = activeRosterEntry("worker", "t1");
    armExpectedInterrupt(failed, "pause");
    expect(planSessionLifecycle(lifecycleInput({ entry: failed, inputState: "failed" }))).toMatchObject({
      kind: "record",
      lifecycle: "execution-failed",
      isDeath: true,
    });
    expect(failed.expectedInterrupt).toBeUndefined();
    expect(failed.diedAt).toBe(NOW);
  });

  test("deduplicates only matching released lifecycle state", () => {
    const idleEntry: RosterEntry = {
      ...activeRosterEntry("worker", "t1"),
      status: "released",
      lifecycle: "idle-without-complete",
    };
    expect(planSessionLifecycle(lifecycleInput({ entry: idleEntry }))).toEqual({
      kind: "noop",
      result: { ok: true, message: "Lifecycle state idle-without-complete was already recorded." },
    });

    const failedEntry: RosterEntry = {
      ...activeRosterEntry("worker", "t1"),
      status: "released",
      lifecycle: "execution-failed",
    };
    expect(planSessionLifecycle(lifecycleInput({ entry: failedEntry, inputState: "failed" })).kind).toBe(
      "record",
    );
    failedEntry.diedAt = NOW;
    expect(planSessionLifecycle(lifecycleInput({ entry: failedEntry, inputState: "failed" }))).toEqual({
      kind: "noop",
      result: { ok: true, message: "Lifecycle state execution-failed was already recorded." },
    });
  });

  test("records full death detail and truncates deathReason to 500 characters", () => {
    const entry = activeRosterEntry("worker", "t1");
    const detail = "x".repeat(600);
    expect(planSessionLifecycle(lifecycleInput({ entry, inputState: "failed", detail }))).toMatchObject({
      kind: "record",
      detail,
      message: "Recorded execution-failed for t1.",
      notifyText: "Session ses_worker for t1: execution-failed.",
    });
    expect(entry.lifecycleDetail).toBe(detail);
    expect(entry.deathReason).toHaveLength(500);
  });
});

describe("roster transitions", () => {
  test("clear helpers differ only in expectedInterrupt preservation", () => {
    const entry: RosterEntry = {
      ...activeRosterEntry("worker", "t1"),
      lifecycle: "execution-failed",
      lifecycleAt: NOW,
      lifecycleDetail: "boom",
      diedAt: NOW,
      deathStatus: "failed",
      deathReason: "boom",
      expectedInterrupt: "resume",
    };
    clearRosterLifecycleKeepingInterrupt(entry);
    expect(entry).toEqual({ ...activeRosterEntry("worker", "t1"), expectedInterrupt: "resume" });
    clearRosterLifecycle(entry);
    expect(entry).toEqual(activeRosterEntry("worker", "t1"));
  });

  test("release and review completion preserve the required fields", () => {
    const entry: RosterEntry = {
      ...activeRosterEntry("worker", "t1"),
      lifecycle: "execution-failed",
      diedAt: NOW,
      expectedInterrupt: "resume",
    };
    expect(releaseRosterEntry(entry)).toEqual({ ...entry, status: "released" });
    const reviewer: RosterEntry = { ...entry, role: "reviewer", lifecycle: "idle-without-review" };
    expect(completeReviewRoster(reviewer)).toBe(reviewer);
    expect(reviewer).toEqual({
      ...activeRosterEntry("reviewer", "t1"),
      status: "released",
      expectedInterrupt: "resume",
    });
  });

  test("resume keeps expectedInterrupt while steer clears it", () => {
    const resume: RosterEntry = {
      ...activeRosterEntry("worker", "t1"),
      status: "released",
      lifecycle: "execution-failed",
      diedAt: NOW,
      expectedInterrupt: "resume",
    };
    expect(resumeRosterEntry(resume)).toBe(resume);
    expect(resume).toEqual({ ...activeRosterEntry("worker", "t1"), expectedInterrupt: "resume" });

    const steer: RosterEntry = { ...resume, expectedInterrupt: "resume" };
    expect(steerRosterEntry(steer)).toBe(steer);
    expect(steer).toEqual(activeRosterEntry("worker", "t1"));
  });

  test("retry review rebuilds a fresh reviewer and preserves only expectedInterrupt", () => {
    const previous: RosterEntry = {
      ...activeRosterEntry("reviewer", "t1"),
      status: "released",
      lifecycle: "execution-failed",
      lifecycleAt: NOW,
      lifecycleDetail: "old",
      diedAt: NOW,
      deathStatus: "failed",
      deathReason: "old",
      expectedInterrupt: "retry-review",
    };
    expect(resetReviewerRosterEntry(previous, "t1")).toEqual({
      ...activeRosterEntry("reviewer", "t1"),
      expectedInterrupt: "retry-review",
    });
    expect(resetReviewerRosterEntry({ ...previous, expectedInterrupt: undefined }, "t1")).toEqual(
      activeRosterEntry("reviewer", "t1"),
    );
  });

  test("pause mutates in place and abandon preserves spread semantics", () => {
    const paused: RosterEntry = {
      ...activeRosterEntry("worker", "t1"),
      diedAt: NOW,
      expectedInterrupt: "resume",
    };
    expect(pauseRosterEntry(paused, NOW, true)).toBe(paused);
    expect(paused).toEqual({
      ...activeRosterEntry("worker", "t1"),
      status: "released",
      lifecycle: "paused",
      lifecycleAt: NOW,
      diedAt: NOW,
      expectedInterrupt: "pause",
    });

    const abandoned: RosterEntry = {
      ...activeRosterEntry("worker", "t1"),
      lifecycle: "execution-failed",
      expectedInterrupt: "resume",
    };
    expect(abandonRosterEntry(abandoned, NOW, false)).toEqual({
      ...abandoned,
      status: "released",
      lifecycle: "mission-abandoned",
      lifecycleAt: NOW,
    });
    expect(abandonRosterEntry(abandoned, NOW, true)).toEqual({
      ...abandoned,
      status: "released",
      lifecycle: "mission-abandoned",
      lifecycleAt: NOW,
      expectedInterrupt: "abandon",
    });
  });

  test("armExpectedInterrupt changes only the expectedInterrupt field", () => {
    const entry: RosterEntry = {
      ...activeRosterEntry("reviewer", "t1"),
      status: "released",
      lifecycle: "idle-without-review",
      diedAt: NOW,
    };
    const before = { ...entry };
    armExpectedInterrupt(entry, "retry-review");
    expect(entry).toEqual({ ...before, expectedInterrupt: "retry-review" });
  });
});

describe("isRosterDeathWarning", () => {
  test("keeps the role, diedAt, mission, and terminal-status rules", () => {
    const diedAt = NOW;
    expect(isRosterDeathWarning({ role: "tower", mission: null, diedAt }, () => "active", () => false)).toBe(
      false,
    );
    expect(isRosterDeathWarning({ role: "worker", mission: "t1", diedAt: "" }, () => "active", () => false)).toBe(
      false,
    );
    expect(isRosterDeathWarning({ role: "worker", mission: "t1", diedAt }, () => "active", () => false)).toBe(
      true,
    );
    expect(isRosterDeathWarning({ role: "reviewer", mission: null, diedAt }, () => undefined, () => false)).toBe(
      true,
    );
    expect(isRosterDeathWarning({ role: "worker", mission: "t1", diedAt }, () => "merged", () => true)).toBe(
      false,
    );
    const expectedInterruptEntry: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "active",
      diedAt,
      expectedInterrupt: "pause",
    };
    expect(
      isRosterDeathWarning(expectedInterruptEntry, () => "paused", () => false),
    ).toBe(true);
  });
});
