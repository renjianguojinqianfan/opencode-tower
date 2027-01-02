import type { TowerRole } from "./roles";
import type { FinalReviewRecord, ReviewFile, RosterEntry } from "./store";

export type SessionLifecycleResult =
  | { ok: true; message: string }
  | { ok: false; reason: "mode-off" | "not-roster" | "not-found"; message: string };

export interface SessionLifecycleInput {
  stateMode: "on" | "off";
  entry?: RosterEntry;
  missionStatus?: string;
  review?: ReviewFile;
  finalReviewStatus?: FinalReviewRecord["status"];
  finalReviewReviewerID?: string | null;
  now: string;
  sessionID: string;
  inputState: "idle" | "failed" | "interrupted";
  detail?: string;
}

export type SessionLifecycleDecision =
  | { kind: "fail"; result: Extract<SessionLifecycleResult, { ok: false }> }
  | {
      kind: "expected-interrupt";
      expected: string;
      rosterMissionID: string;
      result: { ok: true; message: string };
      logEvent: Record<string, unknown>;
    }
  | { kind: "noop"; result: { ok: true; message: string } }
  | {
      kind: "record";
      lifecycle: NonNullable<RosterEntry["lifecycle"]>;
      missionID: string;
      detail?: string;
      isDeath: boolean;
      message: string;
      notifyText: string;
      logEvent: Record<string, unknown>;
    };

export class LifecycleAbort extends Error {
  constructor(readonly result: SessionLifecycleResult) {
    super("lifecycle-abort");
  }
}

export function activeRosterEntry(role: TowerRole, mission: string | null): RosterEntry {
  return { role, mission, status: "active" };
}

export function clearRosterLifecycle(entry: RosterEntry): void {
  delete entry.lifecycle;
  delete entry.lifecycleAt;
  delete entry.lifecycleDetail;
  delete entry.diedAt;
  delete entry.deathStatus;
  delete entry.deathReason;
  delete entry.expectedInterrupt;
}

export function clearRosterLifecycleKeepingInterrupt(entry: RosterEntry): void {
  const expectedInterrupt = entry.expectedInterrupt;
  clearRosterLifecycle(entry);
  if (expectedInterrupt !== undefined) entry.expectedInterrupt = expectedInterrupt;
}

export function releaseRosterEntry(entry: RosterEntry): RosterEntry {
  return { ...entry, status: "released" };
}

export function completeReviewRoster(entry: RosterEntry): RosterEntry {
  entry.status = "released";
  clearRosterLifecycleKeepingInterrupt(entry);
  return entry;
}

export function resumeRosterEntry(entry: RosterEntry): RosterEntry {
  entry.status = "active";
  clearRosterLifecycleKeepingInterrupt(entry);
  return entry;
}

export function steerRosterEntry(entry: RosterEntry): RosterEntry {
  entry.status = "active";
  clearRosterLifecycle(entry);
  return entry;
}

export function resetReviewerRosterEntry(
  entry: RosterEntry | undefined,
  missionID: string,
): RosterEntry {
  return {
    ...activeRosterEntry("reviewer", missionID),
    ...(entry?.expectedInterrupt !== undefined ? { expectedInterrupt: entry.expectedInterrupt } : {}),
  };
}

export function pauseRosterEntry(
  entry: RosterEntry,
  timestamp: string,
  canInterrupt: boolean,
): RosterEntry {
  entry.status = "released";
  entry.lifecycle = "paused";
  entry.lifecycleAt = timestamp;
  if (canInterrupt) entry.expectedInterrupt = "pause";
  return entry;
}

export function abandonRosterEntry(
  entry: RosterEntry,
  timestamp: string,
  canInterrupt: boolean,
): RosterEntry {
  return {
    ...entry,
    status: "released",
    lifecycle: "mission-abandoned",
    lifecycleAt: timestamp,
    ...(canInterrupt ? { expectedInterrupt: "abandon" as const } : {}),
  };
}

export function armExpectedInterrupt(
  entry: RosterEntry,
  reason: NonNullable<RosterEntry["expectedInterrupt"]>,
): void {
  entry.expectedInterrupt = reason;
}

export function planSessionLifecyclePreflight(input: SessionLifecycleInput): SessionLifecycleDecision | null {
  if (input.stateMode !== "on") {
    return {
      kind: "fail",
      result: { ok: false, reason: "mode-off", message: "Tower is off." },
    };
  }

  const entry = input.entry;
  const isFinalReviewer =
    entry?.role === "reviewer" &&
    !entry.mission &&
    input.finalReviewStatus === "pending" &&
    input.finalReviewReviewerID === input.sessionID;
  if (!entry || (entry.role !== "worker" && entry.role !== "reviewer") || (!entry.mission && !isFinalReviewer)) {
    return {
      kind: "fail",
      result: {
        ok: false,
        reason: "not-roster",
        message: `Session ${input.sessionID} is not a Tower worker or reviewer.`,
      },
    };
  }

  const rosterMissionID = entry.mission ?? "final-review";
  if (
    input.inputState === "interrupted" &&
    typeof entry.expectedInterrupt === "string" &&
    entry.expectedInterrupt.length > 0
  ) {
    const expected = entry.expectedInterrupt;
    delete entry.expectedInterrupt;
    return {
      kind: "expected-interrupt",
      expected,
      rosterMissionID,
      result: { ok: true, message: `Ignored expected interrupt for ${rosterMissionID}.` },
      logEvent: {
        type: "session-lifecycle-expected-interrupt",
        sessionID: input.sessionID,
        missionID: rosterMissionID,
        expected,
      },
    };
  }

  const isDeath = input.inputState === "failed" || input.inputState === "interrupted";
  if (!isDeath && isFinalReviewer) {
    return {
      kind: "noop",
      result: { ok: true, message: "No lifecycle update is needed for the final reviewer." },
    };
  }
  return null;
}

export function planSessionLifecycle(input: SessionLifecycleInput): SessionLifecycleDecision {
  const preflight = planSessionLifecyclePreflight(input);
  if (preflight) return preflight;
  const entry = input.entry!;
  const rosterMissionID = entry.mission ?? "final-review";
  const isDeath = input.inputState === "failed" || input.inputState === "interrupted";
  if (!isDeath) {
    if (entry.mission && input.missionStatus === undefined) {
      return {
        kind: "fail",
        result: { ok: false, reason: "not-found", message: `Mission not found: ${entry.mission}` },
      };
    }
    const expectsCompletion =
      entry.role === "worker"
        ? input.missionStatus === "active"
        : input.missionStatus === "completed" &&
          input.review?.status === "pending" &&
          input.review.reviewerSessionID === input.sessionID;
    if (!expectsCompletion) {
      return { kind: "noop", result: { ok: true, message: "No lifecycle update is needed." } };
    }
  }

  const missionID = entry.mission ?? rosterMissionID;
  let lifecycle: NonNullable<RosterEntry["lifecycle"]>;
  if (input.inputState === "idle") {
    lifecycle = entry.role === "worker" ? "idle-without-complete" : "idle-without-review";
  } else if (input.inputState === "failed") {
    lifecycle = "execution-failed";
  } else {
    lifecycle = "execution-interrupted";
  }

  if (entry.status === "released" && entry.lifecycle === lifecycle && (!isDeath || entry.diedAt)) {
    return {
      kind: "noop",
      result: { ok: true, message: `Lifecycle state ${lifecycle} was already recorded.` },
    };
  }

  entry.status = "released";
  entry.lifecycle = lifecycle;
  if (input.detail) entry.lifecycleDetail = input.detail;
  entry.lifecycleAt = input.now;
  if (isDeath) {
    entry.diedAt = input.now;
    entry.deathStatus = input.inputState;
    if (input.detail !== undefined) entry.deathReason = input.detail.slice(0, 500);
    delete entry.expectedInterrupt;
  }

  return {
    kind: "record",
    lifecycle,
    missionID,
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
    isDeath,
    message: `Recorded ${lifecycle} for ${missionID}.`,
    notifyText: `Session ${input.sessionID} for ${missionID}: ${lifecycle}.`,
    logEvent: {
      type: "session-lifecycle",
      sessionID: input.sessionID,
      missionID,
      lifecycle,
      detail: input.detail,
    },
  };
}

export function isRosterDeathWarning(
  entry: Pick<RosterEntry, "role" | "mission" | "diedAt">,
  missionStatusOf: (missionID: string) => string | undefined,
  isTerminal: (status: string) => boolean,
): boolean {
  if (entry.role !== "worker" && entry.role !== "reviewer") return false;
  if (typeof entry.diedAt !== "string" || entry.diedAt.length === 0) return false;
  if (typeof entry.mission === "string" && entry.mission.length > 0) {
    const status = missionStatusOf(entry.mission);
    if (status !== undefined && isTerminal(status)) return false;
  }
  return true;
}
