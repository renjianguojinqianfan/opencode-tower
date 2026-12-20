import { describe, expect, test } from "bun:test";
import {
  detectDestructiveCommand,
  isConflictResolutionCommand,
  isForbiddenWorkerGitCommand,
  isMainCheckoutDirectory,
  manualGitRefusal,
} from "../src/guards";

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

describe("destructive command guard", () => {
  test("identifies the main checkout and worktree slots", () => {
    expect(isMainCheckoutDirectory("/repo", "/repo")).toBe(true);
    expect(isMainCheckoutDirectory("/repo/src", "/repo")).toBe(true);
    expect(isMainCheckoutDirectory("/repo/.tower", "/repo")).toBe(true);
    expect(isMainCheckoutDirectory("/repo/.tower/worktrees/wt-1", "/repo")).toBe(false);
    expect(isMainCheckoutDirectory("/repo/.tower/worktrees/wt-1/src", "/repo")).toBe(false);

    expect(isMainCheckoutDirectory("C:\\Repo", "C:\\Repo")).toBe(true);
    expect(isMainCheckoutDirectory("c:/repo/src", "C:\\Repo")).toBe(true);
    expect(isMainCheckoutDirectory("C:\\Repo\\.tower\\worktrees\\wt-1", "C:\\Repo")).toBe(false);
  });

  test("blocks rm commands touching .tower protocol data anywhere", () => {
    for (const mainCheckout of [true, false]) {
      expect(detectDestructiveCommand("rm -rf .tower", { mainCheckout })).toBe("tower-rm");
      expect(detectDestructiveCommand("rm .tower/comms/state.json", { mainCheckout })).toBe("tower-rm");
      expect(detectDestructiveCommand("rm -rf ./.tower", { mainCheckout })).toBe("tower-rm");
      expect(detectDestructiveCommand("rm -rf foo/.tower/x", { mainCheckout })).toBe("tower-rm");
      expect(detectDestructiveCommand('/bin/rm -rf ".tower/comms"', { mainCheckout })).toBe("tower-rm");
      expect(detectDestructiveCommand("command rm -rf '.tower'", { mainCheckout })).toBe("tower-rm");
      expect(detectDestructiveCommand("echo hi && rm -rf .tower", { mainCheckout })).toBe("tower-rm");
    }
    expect(detectDestructiveCommand("rm -rf ./src", { mainCheckout: true })).toBeNull();
    expect(detectDestructiveCommand("rm -rf ./src", { mainCheckout: false })).toBeNull();
  });

  test("blocks git reset --hard only in the main checkout", () => {
    expect(detectDestructiveCommand("git reset --hard", { mainCheckout: true })).toBe("git-reset-hard");
    expect(detectDestructiveCommand("git reset --hard", { mainCheckout: false })).toBeNull();
    expect(detectDestructiveCommand("git -C . reset --hard HEAD~1", { mainCheckout: true })).toBe(
      "git-reset-hard",
    );
    expect(detectDestructiveCommand("git -C . reset --hard HEAD~1", { mainCheckout: false })).toBeNull();
    expect(detectDestructiveCommand("git reset --soft HEAD~1", { mainCheckout: true })).toBeNull();
    expect(detectDestructiveCommand("git reset --mixed HEAD~1", { mainCheckout: true })).toBeNull();
    expect(detectDestructiveCommand("echo hi && git reset --hard", { mainCheckout: true })).toBe(
      "git-reset-hard",
    );
  });

  test("blocks git clean with force and x flags only in the main checkout", () => {
    expect(detectDestructiveCommand("git clean -fdx", { mainCheckout: true })).toBe("git-clean");
    expect(detectDestructiveCommand("git clean -xf", { mainCheckout: true })).toBe("git-clean");
    expect(detectDestructiveCommand("git clean -f -x", { mainCheckout: true })).toBe("git-clean");
    expect(detectDestructiveCommand("git clean -fdx", { mainCheckout: false })).toBeNull();
    expect(detectDestructiveCommand("git clean -fd", { mainCheckout: true })).toBeNull();
    expect(detectDestructiveCommand("git clean -n", { mainCheckout: true })).toBeNull();
    expect(detectDestructiveCommand("git clean -nfdx", { mainCheckout: true })).toBeNull();
  });
});
