import { describe, expect, test } from "bun:test";
import { isConflictResolutionCommand, isForbiddenWorkerGitCommand, manualGitRefusal } from "../src/guards";

describe("worker git guard", () => {
  test("blocks merge and rebase, including flags and paths", () => {
    expect(isForbiddenWorkerGitCommand("git merge main")).toBe(true);
    expect(isForbiddenWorkerGitCommand("git -C /tmp/wt merge main")).toBe(true);
    expect(isForbiddenWorkerGitCommand("git rebase main")).toBe(true);
    expect(isForbiddenWorkerGitCommand("git -c core.autocrlf=false merge --no-ff main")).toBe(true);
  });

  test("allows ordinary git commands", () => {
    expect(isForbiddenWorkerGitCommand("git status --short")).toBe(false);
    expect(isForbiddenWorkerGitCommand("git commit -m done")).toBe(false);
    expect(isForbiddenWorkerGitCommand("git log --oneline -3")).toBe(false);
    expect(isForbiddenWorkerGitCommand("git merge-base main HEAD")).toBe(false);
  });

  test("allows only base-targeted conflict resolution commands", () => {
    expect(isConflictResolutionCommand("git rebase main", "main")).toBe(true);
    expect(isConflictResolutionCommand("cd worktree && git rebase main", "main")).toBe(true);
    expect(isConflictResolutionCommand("git -C worktree merge --no-ff main", "main")).toBe(true);
    expect(isConflictResolutionCommand("git rebase --continue", "main")).toBe(true);
    expect(isConflictResolutionCommand("git merge --abort", "main")).toBe(true);
    expect(isConflictResolutionCommand("git rebase feat/other", "main")).toBe(false);
    expect(isConflictResolutionCommand("git merge feat/other", "main")).toBe(false);
    expect(isConflictResolutionCommand("git rebase main && git merge feat/other", "main")).toBe(false);
    expect(isConflictResolutionCommand("git status", "main")).toBe(false);
  });

  test("allows manual git when Tower is off", () => {
    expect(manualGitRefusal({ mode: "off", role: undefined, lease: false })).toBeNull();
    expect(manualGitRefusal({ mode: "off", role: "worker", lease: false })).toBeNull();
  });

  test("blocks workers and reviewers only while Tower is on", () => {
    expect(manualGitRefusal({ mode: "on", role: "worker", lease: false })).toBe("worker-merge");
    expect(manualGitRefusal({ mode: "on", role: "reviewer", lease: false })).toBe("worker-merge");
    expect(manualGitRefusal({ mode: "on", role: "tower", lease: false })).toBe("manual-git");
    expect(manualGitRefusal({ mode: "on", role: "tower", lease: true })).toBeNull();
  });

  test("allows a worker to resolve a blocked conflict", () => {
    expect(
      manualGitRefusal({ mode: "on", role: "worker", lease: false, conflictResolution: true }),
    ).toBeNull();
  });
});
