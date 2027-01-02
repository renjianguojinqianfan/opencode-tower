import { describe, expect, test } from "bun:test";
import {
  detectDestructiveCommand,
  evaluateShellRefusal,
  isConflictResolutionCommand,
  isForbiddenWorkerGitCommand,
  isMainCheckoutDirectory,
  manualGitRefusal,
  TowerRefusal,
} from "../src/guards";

function shellFacts(
  overrides: Partial<Parameters<typeof evaluateShellRefusal>[0]> = {},
): Parameters<typeof evaluateShellRefusal>[0] {
  return {
    command: "git status",
    mode: "on",
    lease: false,
    canonical: "/repo",
    sessionDirectory: "/repo",
    platform: "linux",
    ...overrides,
  };
}

const detectOnHost = (
  command: string,
  options: { sessionDirectory?: string; canonical: string; platform?: NodeJS.Platform },
) => detectDestructiveCommand(command, { ...options, platform: options.platform ?? process.platform });

const isMainOnHost = (
  directory: string,
  canonical: string,
  platform: NodeJS.Platform = process.platform,
) => isMainCheckoutDirectory(directory, canonical, platform);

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
    expect(isMainOnHost("/repo", "/repo")).toBe(true);
    expect(isMainOnHost("/repo/", "/repo")).toBe(true);
    expect(isMainOnHost("/repo/src", "/repo")).toBe(true);
    expect(isMainOnHost("/repo/.tower", "/repo")).toBe(true);
    expect(isMainOnHost("/repo/.tower/worktrees", "/repo")).toBe(false);
    expect(isMainOnHost("/repo/.tower/worktrees/wt-1", "/repo")).toBe(false);
    expect(isMainOnHost("/repo/.tower/worktrees/wt-1/src", "/repo")).toBe(false);
    expect(isMainOnHost("/repo/.tower/worktrees/wt-1/", "/repo")).toBe(false);
    expect(isMainOnHost("/repo-other", "/repo")).toBe(false);
    expect(isMainOnHost("/repo/../repo-other", "/repo")).toBe(false);
    expect(isMainOnHost("/tmp/x", "/repo")).toBe(false);

    expect(isMainOnHost("C:\\Repo", "C:\\Repo")).toBe(true);
    expect(isMainOnHost("C:\\Repo\\", "C:\\Repo")).toBe(true);
    expect(isMainOnHost("c:/repo/src", "C:\\Repo")).toBe(true);
    expect(isMainOnHost("C:\\Repo\\.tower\\worktrees\\wt-1", "C:\\Repo")).toBe(false);
    expect(isMainOnHost("C:\\Repo\\..\\Repo-other", "C:\\Repo")).toBe(false);
    expect(isMainOnHost("D:\\Repo", "C:\\Repo")).toBe(false);
  });

  test("blocks rm commands touching .tower protocol data anywhere", () => {
    const locations = [
      { sessionDirectory: "/repo", canonical: "/repo" },
      { sessionDirectory: "/repo/.tower/worktrees/wt-1", canonical: "/repo" },
      { sessionDirectory: "/tmp/elsewhere", canonical: "/repo" },
      { canonical: "/repo" },
    ];
    for (const options of locations) {
      expect(detectOnHost("rm -rf .tower", options)).toBe("tower-rm");
      expect(detectOnHost("rm .tower/comms/state.json", options)).toBe("tower-rm");
      expect(detectOnHost("rm -rf ./.tower", options)).toBe("tower-rm");
      expect(detectOnHost("rm -rf foo/.tower/x", options)).toBe("tower-rm");
      expect(detectOnHost('/bin/rm -rf ".tower/comms"', options)).toBe("tower-rm");
      expect(detectOnHost("command rm -rf '.tower'", options)).toBe("tower-rm");
      expect(detectOnHost("echo hi && rm -rf .tower", options)).toBe("tower-rm");
      expect(detectOnHost("rm -rf .TOWER", options)).toBe("tower-rm");
      expect(detectOnHost("rm -rf .tower\\comms", options)).toBe("tower-rm");
      expect(detectOnHost("rm -rf C:\\Repo\\.TOWER\\comms", options)).toBe("tower-rm");
    }
    expect(detectOnHost("rm -rf ./src", { sessionDirectory: "/repo", canonical: "/repo" })).toBeNull();
    expect(
      detectOnHost("rm -rf ./src", {
        sessionDirectory: "/repo/.tower/worktrees/wt-1",
        canonical: "/repo",
      }),
    ).toBeNull();
  });

  test("blocks git reset --hard only for effective targets in the main checkout", () => {
    const main = { sessionDirectory: "/repo", canonical: "/repo" };
    const worktree = { sessionDirectory: "/repo/.tower/worktrees/wt-1", canonical: "/repo" };

    expect(detectOnHost("git reset --hard", main)).toBe("git-reset-hard");
    expect(detectOnHost("git reset --hard", worktree)).toBeNull();
    expect(detectOnHost("git -C . reset --hard HEAD~1", main)).toBe("git-reset-hard");
    expect(detectOnHost("git reset --soft HEAD~1", main)).toBeNull();
    expect(detectOnHost("git reset --mixed HEAD~1", main)).toBeNull();
    expect(detectOnHost("echo hi && git reset --hard", main)).toBe("git-reset-hard");
    expect(detectOnHost("git reset --hard", { canonical: "/repo" })).toBeNull();

    expect(detectOnHost("git -C /repo reset --hard", worktree)).toBe("git-reset-hard");
    expect(detectOnHost("git -C ../../.. reset --hard", worktree)).toBe("git-reset-hard");
    expect(detectOnHost("cd ../../.. && git reset --hard", worktree)).toBe("git-reset-hard");
    expect(detectOnHost("cd /repo && git reset --hard", worktree)).toBe("git-reset-hard");
    expect(
      detectOnHost("git --work-tree=/repo reset --hard", worktree),
    ).toBe("git-reset-hard");
    expect(
      detectOnHost("git --work-tree ../../.. reset --hard", worktree),
    ).toBe("git-reset-hard");

    expect(detectOnHost("git -C .tower/worktrees/wt-1 reset --hard", main)).toBeNull();
    expect(
      detectOnHost("git --work-tree=.tower/worktrees/wt-1 reset --hard", main),
    ).toBeNull();
    expect(detectOnHost("cd /repo-other && git reset --hard", worktree)).toBeNull();
  });

  test("blocks git clean with force and x flags only for main checkout targets", () => {
    const main = { sessionDirectory: "/repo", canonical: "/repo" };
    const worktree = { sessionDirectory: "/repo/.tower/worktrees/wt-1", canonical: "/repo" };

    expect(detectOnHost("git clean -fdx", main)).toBe("git-clean");
    expect(detectOnHost("git clean -xf", main)).toBe("git-clean");
    expect(detectOnHost("git clean -f -x", main)).toBe("git-clean");
    expect(detectOnHost("git clean -fdx", worktree)).toBeNull();
    expect(detectOnHost("git clean -fd", main)).toBeNull();
    expect(detectOnHost("git clean -n", main)).toBeNull();
    expect(detectOnHost("git clean -nfdx", main)).toBeNull();
    expect(detectOnHost("git -C ../../.. clean -fdx", worktree)).toBe("git-clean");
    expect(detectOnHost("cd ../../.. && git clean -fdx", worktree)).toBe("git-clean");
    expect(detectOnHost("git -C .tower/worktrees/wt-1 clean -fdx", main)).toBeNull();

    expect(detectOnHost("git clean -f -x -e*.n", main)).toBe("git-clean");
    expect(detectOnHost("git clean -f -x -e *.n", main)).toBe("git-clean");
    expect(detectOnHost("git clean -f -x --exclude *.n", main)).toBe("git-clean");
    expect(detectOnHost("git clean -f -x --exclude=*.n", main)).toBe("git-clean");
    expect(detectOnHost("git clean -f -e*.x", main)).toBeNull();
    expect(detectOnHost("git clean -f --exclude *.x", main)).toBeNull();
  });

  test("blocks destructive commands nested in shells and eval", () => {
    const main = { sessionDirectory: "/repo", canonical: "/repo" };
    const worktree = { sessionDirectory: "/repo/.tower/worktrees/wt-1", canonical: "/repo" };

    expect(detectOnHost("bash -c 'rm -rf .tower'", main)).toBe("tower-rm");
    expect(detectOnHost("bash -lc 'rm -rf .tower'", worktree)).toBe("tower-rm");
    expect(detectOnHost('sh -c "git reset --hard"', main)).toBe("git-reset-hard");
    expect(detectOnHost('sh -c "git reset --hard"', worktree)).toBeNull();
    expect(detectOnHost("bash -c 'cd /repo && git reset --hard'", worktree)).toBe(
      "git-reset-hard",
    );
    expect(detectOnHost('eval "git clean -f -x"', main)).toBe("git-clean");
    expect(detectOnHost("eval git clean -fdx", main)).toBe("git-clean");
    expect(detectOnHost("bash -c \"sh -c 'git clean -f -x'\"", main)).toBe("git-clean");

    expect(detectOnHost("bash -c 'echo hi'", main)).toBeNull();
    expect(detectOnHost('sh -c "git status"', main)).toBeNull();
    expect(detectOnHost('eval "git status"', main)).toBeNull();
    expect(detectOnHost("bash -c 'rm -rf ./src'", main)).toBeNull();
    expect(detectOnHost("git commit -m 'bash -c rm -rf .tower'", main)).toBeNull();
    expect(detectOnHost("echo bash -c rm -rf .tower", main)).toBeNull();

    expect(detectOnHost('cmd /c "git reset --hard"', main)).toBe("git-reset-hard");
    expect(detectOnHost('cmd /c "git reset --hard"', worktree)).toBeNull();
    expect(detectOnHost('cmd /c "git status"', main)).toBeNull();
    expect(detectOnHost('cmd /c "rm -rf .tower"', worktree)).toBe("tower-rm");
    expect(detectOnHost('cmd /c "cd /d /repo && git reset --hard"', worktree)).toBe(
      "git-reset-hard",
    );
    expect(
      detectOnHost('cmd /c "cd /d E:\\Repo && git reset --hard"', {
        sessionDirectory: "E:\\Repo\\.tower\\worktrees\\wt-1",
        canonical: "E:\\Repo",
      }),
    ).toBe("git-reset-hard");
    expect(detectOnHost('powershell -Command "git clean -f -x"', main)).toBe("git-clean");
    expect(detectOnHost('powershell -Command "git clean -f -x"', worktree)).toBeNull();
    expect(detectOnHost('powershell -Command "git status"', main)).toBeNull();
    expect(detectOnHost('pwsh -Command "git reset --hard"', main)).toBe("git-reset-hard");
    expect(detectOnHost("bash -c 'cd -P /repo && git reset --hard'", worktree)).toBe(
      "git-reset-hard",
    );
    expect(detectOnHost("bash -c 'cd -L /repo && git reset --hard'", worktree)).toBe(
      "git-reset-hard",
    );
    expect(detectOnHost("bash -c 'cd -LP -- /repo && git reset --hard'", worktree)).toBe(
      "git-reset-hard",
    );
  });

  test("conservatively blocks unparseable commands that look destructive", () => {
    const main = { sessionDirectory: "/repo", canonical: "/repo" };

    expect(detectOnHost('bash -c "rm -rf .tower', main)).toBe("tower-rm");
    expect(detectOnHost('sh -c "git reset --hard', main)).toBe("git-reset-hard");
    expect(detectOnHost("eval 'git clean -f -x", main)).toBe("git-clean");
    expect(detectOnHost("git -C reset --hard", main)).toBe("git-reset-hard");
    expect(detectOnHost('echo "unterminated', main)).toBeNull();
    expect(detectOnHost("git -C", main)).toBeNull();
    expect(detectOnHost('git commit -m "mention \\"rm in docs"', main)).toBeNull();
    expect(detectOnHost('sh -c "rm -rf /repo/.tower', main)).toBe("tower-rm");
    expect(detectOnHost('bash -c "rm -rf $DIR/.tower', main)).toBe("tower-rm");
    expect(detectOnHost('sh -c "rm -rf /repo/.tower"', main)).toBe("tower-rm");
  });

  test("uses the requested platform for main-checkout path casing", () => {
    expect(isMainOnHost("/Repo/src", "/repo", "win32")).toBe(true);
    expect(isMainOnHost("/Repo/src", "/repo", "linux")).toBe(false);
    expect(isMainOnHost("C:\\Repo\\src", "c:/repo", "win32")).toBe(true);
    expect(isMainOnHost("C:\\Repo\\src", "c:/repo", "linux")).toBe(true);

    expect(
      detectOnHost("git reset --hard", {
        sessionDirectory: "/Repo",
        canonical: "/repo",
        platform: "win32",
      }),
    ).toBe("git-reset-hard");
    expect(
      detectOnHost("git reset --hard", {
        sessionDirectory: "/Repo",
        canonical: "/repo",
        platform: "linux",
      }),
    ).toBeNull();
  });

  test("normalizes separators and excludes worktree slots on simulated platforms", () => {
    for (const platform of ["win32", "linux"] as const) {
      expect(isMainOnHost("/repo/src", "/repo", platform)).toBe(true);
      expect(isMainOnHost("C:/Repo/src", "C:\\Repo", platform)).toBe(true);
      expect(
        isMainOnHost("/repo/.tower/worktrees/w1", "/repo", platform),
      ).toBe(false);
      expect(
        isMainOnHost("C:\\Repo\\.tower\\worktrees\\w1", "C:/Repo", platform),
      ).toBe(false);
    }
  });
});

describe("evaluateShellRefusal", () => {
  test("returns the exact refusal messages for all five reasons", () => {
    const cases = [
      {
        facts: shellFacts({ command: "rm -rf .tower" }),
        message: "Tower refused (tower-rm): do not delete .tower protocol data.",
      },
      {
        facts: shellFacts({ command: "git reset --hard" }),
        message:
          "Tower refused (git-reset-hard): git reset --hard is blocked in the main checkout while Tower is on.",
      },
      {
        facts: shellFacts({ command: "git clean -f -x" }),
        message: "Tower refused (git-clean): git clean -f -x is blocked in the main checkout while Tower is on.",
      },
      {
        facts: shellFacts({ command: "git merge main", role: "worker" }),
        message: "Tower refused (worker-merge): workers and reviewers cannot merge or rebase.",
      },
      {
        facts: shellFacts({ command: "git rebase main", role: "tower" }),
        message:
          "Tower refused (manual-git): use TowerMerge or TowerRebase; manual git merge/rebase is blocked.",
      },
    ] as const;

    for (const { facts, message } of cases) {
      const refusal = evaluateShellRefusal(facts);
      expect(refusal).toBeInstanceOf(TowerRefusal);
      expect(refusal?.message).toBe(message);
    }
  });

  test("allows only worker conflict-resolution commands with a conflict base", () => {
    for (const command of ["git merge --abort", "git rebase --continue", "git merge main"]) {
      expect(
        evaluateShellRefusal(shellFacts({ command, role: "worker", workerConflictBase: "main" })),
      ).toBeNull();
    }
    for (const command of ["git merge other-branch", "git merge main extra"]) {
      expect(
        evaluateShellRefusal(shellFacts({ command, role: "worker", workerConflictBase: "main" }))
          ?.message,
      ).toBe("Tower refused (worker-merge): workers and reviewers cannot merge or rebase.");
    }
  });

  test("keeps destructive refusals ahead of worker merge refusals", () => {
    expect(
      evaluateShellRefusal(
        shellFacts({ command: "git reset --hard", role: "worker", workerConflictBase: "main" }),
      )?.message,
    ).toBe(
      "Tower refused (git-reset-hard): git reset --hard is blocked in the main checkout while Tower is on.",
    );
  });

  test("keeps destructive precedence for chained worker commands", () => {
    expect(
      evaluateShellRefusal(
        shellFacts({
          command: "git reset --hard && git merge main",
          role: "worker",
          workerConflictBase: "main",
        }),
      )?.message,
    ).toBe(
      "Tower refused (git-reset-hard): git reset --hard is blocked in the main checkout while Tower is on.",
    );
  });

  test("blocks reviewers regardless of lease or conflict base", () => {
    expect(
      evaluateShellRefusal(
        shellFacts({
          command: "git merge main",
          role: "reviewer",
          lease: true,
          workerConflictBase: "main",
        }),
      )?.message,
    ).toBe("Tower refused (worker-merge): workers and reviewers cannot merge or rebase.");
  });

  test("requires a lease for other roles", () => {
    expect(evaluateShellRefusal(shellFacts({ command: "git merge main", role: "tower" }))?.message).toBe(
      "Tower refused (manual-git): use TowerMerge or TowerRebase; manual git merge/rebase is blocked.",
    );
    expect(
      evaluateShellRefusal(shellFacts({ command: "git merge main", role: "tower", lease: true })),
    ).toBeNull();
    expect(evaluateShellRefusal(shellFacts({ command: "git merge main" }))?.message).toBe(
      "Tower refused (manual-git): use TowerMerge or TowerRebase; manual git merge/rebase is blocked.",
    );
  });

  test("allows everything while Tower is off", () => {
    expect(evaluateShellRefusal(shellFacts({ command: "rm -rf .tower", mode: "off" }))).toBeNull();
  });

  test("still blocks .tower deletion when the session directory is unknown", () => {
    expect(
      evaluateShellRefusal(shellFacts({ command: "rm -rf .tower", sessionDirectory: undefined }))
        ?.message,
    ).toBe("Tower refused (tower-rm): do not delete .tower protocol data.");
    expect(
      evaluateShellRefusal(shellFacts({ command: "git reset --hard", sessionDirectory: undefined })),
    ).toBeNull();
  });

  test("keeps .tower deletion case-insensitive on every platform", () => {
    for (const platform of ["win32", "linux"] as const) {
      expect(
        evaluateShellRefusal(shellFacts({ command: "rm -rf .TOWER", platform }))?.message,
      ).toBe("Tower refused (tower-rm): do not delete .tower protocol data.");
    }
  });
});
