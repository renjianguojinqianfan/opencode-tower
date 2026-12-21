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
    expect(isMainCheckoutDirectory("/repo/", "/repo")).toBe(true);
    expect(isMainCheckoutDirectory("/repo/src", "/repo")).toBe(true);
    expect(isMainCheckoutDirectory("/repo/.tower", "/repo")).toBe(true);
    expect(isMainCheckoutDirectory("/repo/.tower/worktrees", "/repo")).toBe(false);
    expect(isMainCheckoutDirectory("/repo/.tower/worktrees/wt-1", "/repo")).toBe(false);
    expect(isMainCheckoutDirectory("/repo/.tower/worktrees/wt-1/src", "/repo")).toBe(false);
    expect(isMainCheckoutDirectory("/repo/.tower/worktrees/wt-1/", "/repo")).toBe(false);
    expect(isMainCheckoutDirectory("/repo-other", "/repo")).toBe(false);
    expect(isMainCheckoutDirectory("/repo/../repo-other", "/repo")).toBe(false);
    expect(isMainCheckoutDirectory("/tmp/x", "/repo")).toBe(false);

    expect(isMainCheckoutDirectory("C:\\Repo", "C:\\Repo")).toBe(true);
    expect(isMainCheckoutDirectory("C:\\Repo\\", "C:\\Repo")).toBe(true);
    expect(isMainCheckoutDirectory("c:/repo/src", "C:\\Repo")).toBe(true);
    expect(isMainCheckoutDirectory("C:\\Repo\\.tower\\worktrees\\wt-1", "C:\\Repo")).toBe(false);
    expect(isMainCheckoutDirectory("C:\\Repo\\..\\Repo-other", "C:\\Repo")).toBe(false);
    expect(isMainCheckoutDirectory("D:\\Repo", "C:\\Repo")).toBe(false);
  });

  test("blocks rm commands touching .tower protocol data anywhere", () => {
    const locations = [
      { sessionDirectory: "/repo", canonical: "/repo" },
      { sessionDirectory: "/repo/.tower/worktrees/wt-1", canonical: "/repo" },
      { sessionDirectory: "/tmp/elsewhere", canonical: "/repo" },
      { canonical: "/repo" },
    ];
    for (const options of locations) {
      expect(detectDestructiveCommand("rm -rf .tower", options)).toBe("tower-rm");
      expect(detectDestructiveCommand("rm .tower/comms/state.json", options)).toBe("tower-rm");
      expect(detectDestructiveCommand("rm -rf ./.tower", options)).toBe("tower-rm");
      expect(detectDestructiveCommand("rm -rf foo/.tower/x", options)).toBe("tower-rm");
      expect(detectDestructiveCommand('/bin/rm -rf ".tower/comms"', options)).toBe("tower-rm");
      expect(detectDestructiveCommand("command rm -rf '.tower'", options)).toBe("tower-rm");
      expect(detectDestructiveCommand("echo hi && rm -rf .tower", options)).toBe("tower-rm");
      expect(detectDestructiveCommand("rm -rf .TOWER", options)).toBe("tower-rm");
      expect(detectDestructiveCommand("rm -rf .tower\\comms", options)).toBe("tower-rm");
      expect(detectDestructiveCommand("rm -rf C:\\Repo\\.TOWER\\comms", options)).toBe("tower-rm");
    }
    expect(detectDestructiveCommand("rm -rf ./src", { sessionDirectory: "/repo", canonical: "/repo" })).toBeNull();
    expect(
      detectDestructiveCommand("rm -rf ./src", {
        sessionDirectory: "/repo/.tower/worktrees/wt-1",
        canonical: "/repo",
      }),
    ).toBeNull();
  });

  test("blocks git reset --hard only for effective targets in the main checkout", () => {
    const main = { sessionDirectory: "/repo", canonical: "/repo" };
    const worktree = { sessionDirectory: "/repo/.tower/worktrees/wt-1", canonical: "/repo" };

    expect(detectDestructiveCommand("git reset --hard", main)).toBe("git-reset-hard");
    expect(detectDestructiveCommand("git reset --hard", worktree)).toBeNull();
    expect(detectDestructiveCommand("git -C . reset --hard HEAD~1", main)).toBe("git-reset-hard");
    expect(detectDestructiveCommand("git reset --soft HEAD~1", main)).toBeNull();
    expect(detectDestructiveCommand("git reset --mixed HEAD~1", main)).toBeNull();
    expect(detectDestructiveCommand("echo hi && git reset --hard", main)).toBe("git-reset-hard");
    expect(detectDestructiveCommand("git reset --hard", { canonical: "/repo" })).toBeNull();

    expect(detectDestructiveCommand("git -C /repo reset --hard", worktree)).toBe("git-reset-hard");
    expect(detectDestructiveCommand("git -C ../../.. reset --hard", worktree)).toBe("git-reset-hard");
    expect(detectDestructiveCommand("cd ../../.. && git reset --hard", worktree)).toBe("git-reset-hard");
    expect(detectDestructiveCommand("cd /repo && git reset --hard", worktree)).toBe("git-reset-hard");
    expect(
      detectDestructiveCommand("git --work-tree=/repo reset --hard", worktree),
    ).toBe("git-reset-hard");
    expect(
      detectDestructiveCommand("git --work-tree ../../.. reset --hard", worktree),
    ).toBe("git-reset-hard");

    expect(detectDestructiveCommand("git -C .tower/worktrees/wt-1 reset --hard", main)).toBeNull();
    expect(
      detectDestructiveCommand("git --work-tree=.tower/worktrees/wt-1 reset --hard", main),
    ).toBeNull();
    expect(detectDestructiveCommand("cd /repo-other && git reset --hard", worktree)).toBeNull();
  });

  test("blocks git clean with force and x flags only for main checkout targets", () => {
    const main = { sessionDirectory: "/repo", canonical: "/repo" };
    const worktree = { sessionDirectory: "/repo/.tower/worktrees/wt-1", canonical: "/repo" };

    expect(detectDestructiveCommand("git clean -fdx", main)).toBe("git-clean");
    expect(detectDestructiveCommand("git clean -xf", main)).toBe("git-clean");
    expect(detectDestructiveCommand("git clean -f -x", main)).toBe("git-clean");
    expect(detectDestructiveCommand("git clean -fdx", worktree)).toBeNull();
    expect(detectDestructiveCommand("git clean -fd", main)).toBeNull();
    expect(detectDestructiveCommand("git clean -n", main)).toBeNull();
    expect(detectDestructiveCommand("git clean -nfdx", main)).toBeNull();
    expect(detectDestructiveCommand("git -C ../../.. clean -fdx", worktree)).toBe("git-clean");
    expect(detectDestructiveCommand("cd ../../.. && git clean -fdx", worktree)).toBe("git-clean");
    expect(detectDestructiveCommand("git -C .tower/worktrees/wt-1 clean -fdx", main)).toBeNull();

    expect(detectDestructiveCommand("git clean -f -x -e*.n", main)).toBe("git-clean");
    expect(detectDestructiveCommand("git clean -f -x -e *.n", main)).toBe("git-clean");
    expect(detectDestructiveCommand("git clean -f -x --exclude *.n", main)).toBe("git-clean");
    expect(detectDestructiveCommand("git clean -f -x --exclude=*.n", main)).toBe("git-clean");
    expect(detectDestructiveCommand("git clean -f -e*.x", main)).toBeNull();
    expect(detectDestructiveCommand("git clean -f --exclude *.x", main)).toBeNull();
  });

  test("blocks destructive commands nested in shells and eval", () => {
    const main = { sessionDirectory: "/repo", canonical: "/repo" };
    const worktree = { sessionDirectory: "/repo/.tower/worktrees/wt-1", canonical: "/repo" };

    expect(detectDestructiveCommand("bash -c 'rm -rf .tower'", main)).toBe("tower-rm");
    expect(detectDestructiveCommand("bash -lc 'rm -rf .tower'", worktree)).toBe("tower-rm");
    expect(detectDestructiveCommand('sh -c "git reset --hard"', main)).toBe("git-reset-hard");
    expect(detectDestructiveCommand('sh -c "git reset --hard"', worktree)).toBeNull();
    expect(detectDestructiveCommand("bash -c 'cd /repo && git reset --hard'", worktree)).toBe(
      "git-reset-hard",
    );
    expect(detectDestructiveCommand('eval "git clean -f -x"', main)).toBe("git-clean");
    expect(detectDestructiveCommand("eval git clean -fdx", main)).toBe("git-clean");
    expect(detectDestructiveCommand("bash -c \"sh -c 'git clean -f -x'\"", main)).toBe("git-clean");

    expect(detectDestructiveCommand("bash -c 'echo hi'", main)).toBeNull();
    expect(detectDestructiveCommand('sh -c "git status"', main)).toBeNull();
    expect(detectDestructiveCommand('eval "git status"', main)).toBeNull();
    expect(detectDestructiveCommand("bash -c 'rm -rf ./src'", main)).toBeNull();
    expect(detectDestructiveCommand("git commit -m 'bash -c rm -rf .tower'", main)).toBeNull();
    expect(detectDestructiveCommand("echo bash -c rm -rf .tower", main)).toBeNull();

    expect(detectDestructiveCommand('cmd /c "git reset --hard"', main)).toBe("git-reset-hard");
    expect(detectDestructiveCommand('cmd /c "git reset --hard"', worktree)).toBeNull();
    expect(detectDestructiveCommand('cmd /c "git status"', main)).toBeNull();
    expect(detectDestructiveCommand('cmd /c "rm -rf .tower"', worktree)).toBe("tower-rm");
    expect(detectDestructiveCommand('cmd /c "cd /d /repo && git reset --hard"', worktree)).toBe(
      "git-reset-hard",
    );
    expect(
      detectDestructiveCommand('cmd /c "cd /d E:\\Repo && git reset --hard"', {
        sessionDirectory: "E:\\Repo\\.tower\\worktrees\\wt-1",
        canonical: "E:\\Repo",
      }),
    ).toBe("git-reset-hard");
    expect(detectDestructiveCommand('powershell -Command "git clean -f -x"', main)).toBe("git-clean");
    expect(detectDestructiveCommand('powershell -Command "git clean -f -x"', worktree)).toBeNull();
    expect(detectDestructiveCommand('powershell -Command "git status"', main)).toBeNull();
    expect(detectDestructiveCommand('pwsh -Command "git reset --hard"', main)).toBe("git-reset-hard");
    expect(detectDestructiveCommand("bash -c 'cd -P /repo && git reset --hard'", worktree)).toBe(
      "git-reset-hard",
    );
    expect(detectDestructiveCommand("bash -c 'cd -L /repo && git reset --hard'", worktree)).toBe(
      "git-reset-hard",
    );
    expect(detectDestructiveCommand("bash -c 'cd -LP -- /repo && git reset --hard'", worktree)).toBe(
      "git-reset-hard",
    );
  });

  test("conservatively blocks unparseable commands that look destructive", () => {
    const main = { sessionDirectory: "/repo", canonical: "/repo" };

    expect(detectDestructiveCommand('bash -c "rm -rf .tower', main)).toBe("tower-rm");
    expect(detectDestructiveCommand('sh -c "git reset --hard', main)).toBe("git-reset-hard");
    expect(detectDestructiveCommand("eval 'git clean -f -x", main)).toBe("git-clean");
    expect(detectDestructiveCommand("git -C reset --hard", main)).toBe("git-reset-hard");
    expect(detectDestructiveCommand('echo "unterminated', main)).toBeNull();
    expect(detectDestructiveCommand("git -C", main)).toBeNull();
    expect(detectDestructiveCommand('git commit -m "mention \\"rm in docs"', main)).toBeNull();
    expect(detectDestructiveCommand('sh -c "rm -rf /repo/.tower', main)).toBe("tower-rm");
    expect(detectDestructiveCommand('bash -c "rm -rf $DIR/.tower', main)).toBe("tower-rm");
    expect(detectDestructiveCommand('sh -c "rm -rf /repo/.tower"', main)).toBe("tower-rm");
  });
});
