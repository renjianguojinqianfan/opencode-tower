import type { MissionFile, TowerStore } from "./store";
import {
  mergeInProgressAfterAbort,
  mergeInProgressAfterFailure,
  rebaseInProgressAfterAbort,
  type GitPort,
} from "./git";
import { normalizeRepoPath } from "./scope";
import { activeRosterEntry } from "./roster-lifecycle";

interface ConflictMissionRecord extends MissionFile {
  blockers: string[];
  updatedAt: string;
}

interface RecoveryState {
  ok: boolean;
  mergeInProgress?: boolean;
  rebaseInProgress?: boolean;
  headAfter?: string;
  branchAfter?: string | null;
  statusAfter?: string[];
  detail?: string;
}

interface RecoveryRefusal {
  ok: false;
  reason: string;
  message: string;
}

export interface RecoverGitOperationFailureInput {
  kind: "merge" | "rebase";
  missionID: string;
  isArtifact: boolean;
  owner?: string | null;
  base: string;
  cwd: string;
  headBefore: string;
  statusBefore: string[];
  branchBefore?: string | null;
  error: unknown;
  store: TowerStore;
  git: GitPort;
  now: () => string;
  handOff: (text: string) => Promise<void>;
  onRecoveredBeforeBlock?: () => Promise<RecoveryRefusal | null>;
}

export function isConflictBlocker(blocker: string): boolean {
  return blocker.startsWith("merge-conflict:") || blocker.startsWith("rebase-conflict:");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(reason: string, message: string): RecoveryRefusal {
  return { ok: false, reason, message };
}

// Orchestration boundary: recovery owns the git/store/handoff state machine, while callers inject their existing services.
export async function recoverGitOperationFailure(
  input: RecoverGitOperationFailureInput,
): Promise<RecoveryRefusal> {
  const {
    kind,
    missionID,
    isArtifact,
    owner,
    base,
    cwd,
    headBefore,
    statusBefore,
    branchBefore,
    store,
    git,
    now,
    handOff,
    onRecoveredBeforeBlock,
  } = input;
  const message = errorMessage(input.error);
  if (kind === "merge" && !(await mergeInProgressAfterFailure(git, cwd))) {
    return fail("merge-failed", `Merge failed before a merge state was created: ${message}`);
  }

  let abortError: string | undefined;
  try {
    await (kind === "merge" ? git.abortMerge(cwd) : git.abortRebase(cwd));
  } catch (abortFailure) {
    abortError = errorMessage(abortFailure);
  }

  let recovery: RecoveryState;
  try {
    const stillInProgress =
      kind === "merge"
        ? await mergeInProgressAfterAbort(git, cwd)
        : await rebaseInProgressAfterAbort(git, cwd);
    const headAfter = await git.head(cwd);
    const branchAfter = kind === "rebase" ? await git.currentBranch(cwd) : undefined;
    const statusAfter = (await git.dirtyFiles(cwd)).map(normalizeRepoPath).sort();
    const statusSame =
      statusAfter.length === statusBefore.length &&
      statusAfter.every((path, index) => path === statusBefore[index]);
    recovery = {
      ok:
        !stillInProgress &&
        headAfter === headBefore &&
        (kind === "rebase" ? branchAfter === branchBefore : true) &&
        statusSame,
      ...(kind === "merge" ? { mergeInProgress: stillInProgress } : { rebaseInProgress: stillInProgress }),
      headAfter,
      ...(kind === "rebase" ? { branchAfter } : {}),
      statusAfter,
    };
  } catch (validationError) {
    recovery = { ok: false, detail: errorMessage(validationError) };
  }

  if (!recovery.ok) {
    await store
      .appendLog(
        kind === "merge"
          ? {
              type: "merge-recovery-required",
              missionID,
              abortError,
              mergeInProgress: recovery.mergeInProgress,
              headBefore,
              headAfter: recovery.headAfter,
              statusBefore,
              statusAfter: recovery.statusAfter,
              detail: recovery.detail,
            }
          : {
              type: "rebase-recovery-required",
              missionID,
              abortError,
              rebaseInProgress: recovery.rebaseInProgress,
              headBefore,
              headAfter: recovery.headAfter,
              branchBefore,
              branchAfter: recovery.branchAfter,
              statusBefore,
              statusAfter: recovery.statusAfter,
              detail: recovery.detail,
            },
      )
      .catch(() => undefined);
    return fail(
      "recovery-required",
      kind === "merge"
        ? `Merge failed and abort recovery could not be verified for ${missionID}; inspect ${cwd} before retrying: ${message}`
        : `Rebase failed and abort recovery could not be verified for ${missionID}; inspect ${cwd} before retrying: ${message}`,
    );
  }

  if (onRecoveredBeforeBlock) {
    const early = await onRecoveredBeforeBlock();
    if (early) return early;
  }

  await store.transaction(
    async (tx) => {
      const current = (await tx.readMission(missionID)) as ConflictMissionRecord;
      current.status = "blocked";
      current.blockers = Array.from(new Set([...current.blockers, `${kind}-conflict: ${message}`]));
      current.updatedAt = now();
      await tx.writeMission(current);
      if (owner) tx.state.roster[owner] = activeRosterEntry("worker", missionID);
    },
    { type: kind === "merge" ? "merge-conflict" : "rebase-conflict", missionID },
  );

  const conflictName = kind === "merge" ? "Merge" : "Rebase";
  const operation = kind === "merge" ? "merge" : "rebase";
  const relation = kind === "merge" ? "on" : "onto";
  const artifactSuffix = isArtifact ? " with keyArtifacts." : ".";
  await handOff(
    `${conflictName} conflict for ${missionID} ${relation} ${base}. Tower${conflictName} aborted the ${operation}. Rebase your branch on ${base} in your worktree, resolve the conflict, commit, then call TowerComplete again${artifactSuffix}`,
  );
  return fail(
    kind === "merge" ? "merge-conflict" : "rebase-conflict",
    kind === "merge"
      ? `Merge conflict; merge was aborted: ${message}`
      : `Rebase conflict; rebase was aborted: ${message}`,
  );
}
