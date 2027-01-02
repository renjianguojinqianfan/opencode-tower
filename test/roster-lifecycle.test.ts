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
    entry: { role: "worker", mission: "t1", status: "active" },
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
        lifecycleInput({
          entry: { role: "reviewer", mission: null, status: "active" },
          sessionID: "ses_reviewer",
        }),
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
    const entry: RosterEntry = { role: "worker", mission: "t1", status: "active" };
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
    const entry: RosterEntry = { role: "reviewer", mission: "t1", status: "active" };
    expect(
      planSessionLifecycle(
        lifecycleInput({ entry, sessionID: "ses_reviewer", missionStatus: "completed", review: review() }),
      ),
    ).toEqual({
      kind: "record",
      lifecycle: "idle-without-review",
      missionID: "t1",
      detail: undefined,
      isDeath: false,
      message: "Recorded idle-without-review for t1.",
      notifyText: "Session ses_reviewer for t1: idle-without-review.",
      logEvent: {
        type: "session-lifecycle",
        sessionID: "ses_reviewer",
        missionID: "t1",
        lifecycle: "idle-without-review",
        detail: undefined,
      },
    });
    expect(entry).toEqual({
      role: "reviewer",
      mission: "t1",
      status: "released",
      lifecycle: "idle-without-review",
      lifecycleAt: NOW,
    });

    for (const currentReview of [
      review({ reviewerSessionID: "someone-else" }),
      review({ status: "clean" }),
    ]) {
      const nonMatchingEntry: RosterEntry = { role: "reviewer", mission: "t1", status: "active" };
      expect(
        planSessionLifecycle(
          lifecycleInput({
            entry: nonMatchingEntry,
            sessionID: "ses_reviewer",
            missionStatus: "completed",
            review: currentReview,
          }),
        ),
      ).toEqual({
        kind: "noop",
        result: { ok: true, message: "No lifecycle update is needed." },
      });
      expect(nonMatchingEntry).toEqual({ role: "reviewer", mission: "t1", status: "active" });
    }
  });

  test("keeps final reviewer idle silent but records final reviewer death", () => {
    const entry: RosterEntry = { role: "reviewer", mission: null, status: "active" };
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
      const deathEntry: RosterEntry = { role: "reviewer", mission: null, status: "active" };
      const lifecycle = inputState === "failed" ? "execution-failed" : "execution-interrupted";
      const decision = planSessionLifecycle({
        ...facts,
        entry: deathEntry,
        inputState,
        detail: "final boom",
      });
      expect(decision).toEqual({
        kind: "record",
        lifecycle,
        missionID: "final-review",
        detail: "final boom",
        isDeath: true,
        message: `Recorded ${lifecycle} for final-review.`,
        notifyText: `Session ses_final for final-review: ${lifecycle}.`,
        logEvent: {
          type: "session-lifecycle",
          sessionID: "ses_final",
          missionID: "final-review",
          lifecycle,
          detail: "final boom",
        },
      });
      expect(deathEntry).toEqual({
        role: "reviewer",
        mission: null,
        status: "released",
        lifecycle,
        lifecycleAt: NOW,
        lifecycleDetail: "final boom",
        diedAt: NOW,
        deathStatus: inputState,
        deathReason: "final boom",
      });
    }
  });

  test("consumes expectedInterrupt only for interrupted events", () => {
    const interrupted: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "active",
      expectedInterrupt: "pause",
    };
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
    expect(interrupted).toEqual({ role: "worker", mission: "t1", status: "active" });

    const failed: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "active",
      expectedInterrupt: "pause",
    };
    expect(planSessionLifecycle(lifecycleInput({ entry: failed, inputState: "failed" }))).toEqual({
      kind: "record",
      lifecycle: "execution-failed",
      missionID: "t1",
      detail: undefined,
      isDeath: true,
      message: "Recorded execution-failed for t1.",
      notifyText: "Session ses_worker for t1: execution-failed.",
      logEvent: {
        type: "session-lifecycle",
        sessionID: "ses_worker",
        missionID: "t1",
        lifecycle: "execution-failed",
        detail: undefined,
      },
    });
    expect(failed).toEqual({
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "execution-failed",
      lifecycleAt: NOW,
      diedAt: NOW,
      deathStatus: "failed",
    });
  });

  test("deduplicates only matching released lifecycle state", () => {
    const idleEntry: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "idle-without-complete",
    };
    expect(planSessionLifecycle(lifecycleInput({ entry: idleEntry }))).toEqual({
      kind: "noop",
      result: { ok: true, message: "Lifecycle state idle-without-complete was already recorded." },
    });

    const failedEntry: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "execution-failed",
    };
    expect(planSessionLifecycle(lifecycleInput({ entry: failedEntry, inputState: "failed" }))).toEqual({
      kind: "record",
      lifecycle: "execution-failed",
      missionID: "t1",
      detail: undefined,
      isDeath: true,
      message: "Recorded execution-failed for t1.",
      notifyText: "Session ses_worker for t1: execution-failed.",
      logEvent: {
        type: "session-lifecycle",
        sessionID: "ses_worker",
        missionID: "t1",
        lifecycle: "execution-failed",
        detail: undefined,
      },
    });
    failedEntry.diedAt = NOW;
    expect(planSessionLifecycle(lifecycleInput({ entry: failedEntry, inputState: "failed" }))).toEqual({
      kind: "noop",
      result: { ok: true, message: "Lifecycle state execution-failed was already recorded." },
    });
  });

  test("records full death detail and truncates deathReason to 500 characters", () => {
    const entry: RosterEntry = { role: "worker", mission: "t1", status: "active" };
    const detail = "x".repeat(600);
    expect(planSessionLifecycle(lifecycleInput({ entry, inputState: "failed", detail }))).toEqual({
      kind: "record",
      lifecycle: "execution-failed",
      missionID: "t1",
      detail,
      isDeath: true,
      message: "Recorded execution-failed for t1.",
      notifyText: "Session ses_worker for t1: execution-failed.",
      logEvent: {
        type: "session-lifecycle",
        sessionID: "ses_worker",
        missionID: "t1",
        lifecycle: "execution-failed",
        detail,
      },
    });
    expect(entry).toEqual({
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "execution-failed",
      lifecycleAt: NOW,
      lifecycleDetail: detail,
      diedAt: NOW,
      deathStatus: "failed",
      deathReason: "x".repeat(500),
    });
  });
});

describe("roster transitions", () => {
  test("activeRosterEntry constructs a fresh active entry", () => {
    const first = activeRosterEntry("worker", "t1");
    const second = activeRosterEntry("worker", "t1");
    expect(first).toEqual({ role: "worker", mission: "t1", status: "active" });
    expect(first).not.toBe(second);
    expect(activeRosterEntry("reviewer", null)).toEqual({ role: "reviewer", mission: null, status: "active" });
  });

  test("clear helpers differ only in expectedInterrupt preservation", () => {
    const entry: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "execution-failed",
      lifecycleAt: NOW,
      lifecycleDetail: "boom",
      diedAt: NOW,
      deathStatus: "failed",
      deathReason: "boom",
      expectedInterrupt: "resume",
    };
    clearRosterLifecycleKeepingInterrupt(entry);
    expect(entry).toEqual({
      role: "worker",
      mission: "t1",
      status: "released",
      expectedInterrupt: "resume",
    });
    clearRosterLifecycle(entry);
    expect(entry).toEqual({ role: "worker", mission: "t1", status: "released" });
  });

  test("release returns a new entry and review completion mutates the reviewer", () => {
    const entry: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "active",
      lifecycle: "execution-failed",
      diedAt: NOW,
      expectedInterrupt: "resume",
    };
    const snapshot = { ...entry };
    const released = releaseRosterEntry(entry);
    expect(released).not.toBe(entry);
    expect(released).toEqual({
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "execution-failed",
      diedAt: NOW,
      expectedInterrupt: "resume",
    });
    expect(entry).toEqual(snapshot);

    const reviewer: RosterEntry = {
      role: "reviewer",
      mission: "t1",
      status: "active",
      lifecycle: "idle-without-review",
      lifecycleAt: NOW,
      lifecycleDetail: "idle",
      diedAt: NOW,
      deathStatus: "failed",
      deathReason: "boom",
      expectedInterrupt: "resume",
    };
    expect(completeReviewRoster(reviewer)).toBe(reviewer);
    expect(reviewer).toEqual({
      role: "reviewer",
      mission: "t1",
      status: "released",
      expectedInterrupt: "resume",
    });
  });

  test("resume keeps expectedInterrupt while steer clears it", () => {
    const resume: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "execution-failed",
      lifecycleAt: NOW,
      lifecycleDetail: "boom",
      diedAt: NOW,
      deathStatus: "failed",
      deathReason: "boom",
      expectedInterrupt: "resume",
    };
    expect(resumeRosterEntry(resume)).toBe(resume);
    expect(resume).toEqual({
      role: "worker",
      mission: "t1",
      status: "active",
      expectedInterrupt: "resume",
    });

    const steer: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "execution-failed",
      lifecycleAt: NOW,
      lifecycleDetail: "boom",
      diedAt: NOW,
      deathStatus: "failed",
      deathReason: "boom",
      expectedInterrupt: "resume",
    };
    expect(steerRosterEntry(steer)).toBe(steer);
    expect(steer).toEqual({ role: "worker", mission: "t1", status: "active" });
  });

  test("retry review rebuilds a fresh reviewer and preserves only expectedInterrupt", () => {
    const previous: RosterEntry = {
      role: "reviewer",
      mission: "t1",
      status: "released",
      lifecycle: "execution-failed",
      lifecycleAt: NOW,
      lifecycleDetail: "old",
      diedAt: NOW,
      deathStatus: "failed",
      deathReason: "old",
      expectedInterrupt: "retry-review",
    };
    const snapshot = { ...previous };
    const reset = resetReviewerRosterEntry(previous, "t1");
    expect(reset).not.toBe(previous);
    expect(reset).toEqual({
      role: "reviewer",
      mission: "t1",
      status: "active",
      expectedInterrupt: "retry-review",
    });
    expect(previous).toEqual(snapshot);
    expect(resetReviewerRosterEntry({ ...previous, expectedInterrupt: undefined }, "t1")).toEqual({
      role: "reviewer",
      mission: "t1",
      status: "active",
    });
    expect(resetReviewerRosterEntry(undefined, "t2")).toEqual({
      role: "reviewer",
      mission: "t2",
      status: "active",
    });
  });

  test("pause mutates in place and abandon returns a new entry", () => {
    const paused: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "active",
      diedAt: NOW,
      expectedInterrupt: "resume",
    };
    expect(pauseRosterEntry(paused, NOW, true)).toBe(paused);
    expect(paused).toEqual({
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "paused",
      lifecycleAt: NOW,
      diedAt: NOW,
      expectedInterrupt: "pause",
    });

    const abandoned: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "active",
      lifecycle: "execution-failed",
      expectedInterrupt: "resume",
    };
    const snapshot = { ...abandoned };
    const released = abandonRosterEntry(abandoned, NOW, false);
    expect(released).not.toBe(abandoned);
    expect(released).toEqual({
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "mission-abandoned",
      lifecycleAt: NOW,
      expectedInterrupt: "resume",
    });
    expect(abandoned).toEqual(snapshot);

    const interruptible = abandonRosterEntry(abandoned, NOW, true);
    expect(interruptible).not.toBe(abandoned);
    expect(interruptible).toEqual({
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "mission-abandoned",
      lifecycleAt: NOW,
      expectedInterrupt: "abandon",
    });
    expect(abandoned).toEqual(snapshot);

    const pauseWithoutInterrupt: RosterEntry = {
      role: "worker",
      mission: "t1",
      status: "active",
      expectedInterrupt: "resume",
    };
    pauseRosterEntry(pauseWithoutInterrupt, NOW, false);
    expect(pauseWithoutInterrupt).toEqual({
      role: "worker",
      mission: "t1",
      status: "released",
      lifecycle: "paused",
      lifecycleAt: NOW,
      expectedInterrupt: "resume",
    });
  });

  test("armExpectedInterrupt changes only the expectedInterrupt field", () => {
    const entry: RosterEntry = {
      role: "reviewer",
      mission: "t1",
      status: "released",
      lifecycle: "idle-without-review",
      diedAt: NOW,
    };
    armExpectedInterrupt(entry, "retry-review");
    expect(entry).toEqual({
      role: "reviewer",
      mission: "t1",
      status: "released",
      lifecycle: "idle-without-review",
      diedAt: NOW,
      expectedInterrupt: "retry-review",
    });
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
