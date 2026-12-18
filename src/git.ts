import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface GitPort {
  currentBranch(cwd?: string): Promise<string | null>;
  branchExists(name: string): Promise<boolean>;
  branchTip(name: string): Promise<string>;
  head(cwd: string): Promise<string>;
  mergeInProgress?(cwd: string): Promise<boolean>;
  isClean(cwd: string): Promise<boolean>;
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
  hasCommitsSince(base: string, cwd: string): Promise<boolean>;
  changedFiles(from: string, to: string): Promise<string[]>;
  dirtyFiles(cwd: string): Promise<string[]>;
  switchNewBranch(cwd: string, branch: string): Promise<void>;
  isRegisteredWorktree(cwd: string): Promise<boolean>;
  mergeNoFf(cwd: string, branch: string, message: string): Promise<void>;
  abortMerge(cwd: string): Promise<void>;
  rebase(cwd: string, onto: string): Promise<void>;
  abortRebase(cwd: string): Promise<void>;
}

const BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/;
const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,64}$/i;

export function isValidBranchName(name: string): boolean {
  if (!BRANCH_PATTERN.test(name)) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) return false;
  if (name.includes("..") || name.includes("//") || name.endsWith(".lock")) return false;
  return true;
}

function isValidMergeRef(ref: string): boolean {
  return isValidBranchName(ref) || COMMIT_HASH_PATTERN.test(ref);
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

export function createGitPort(cwd: string): GitPort {
  return {
    async currentBranch(worktree = cwd) {
      try {
        const branch = await git(worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
        return branch || null;
      } catch {
        return null;
      }
    },

    async branchExists(name) {
      if (!isValidBranchName(name)) return false;
      try {
        await git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
        return true;
      } catch {
        return false;
      }
    },

    async branchTip(name) {
      if (!isValidBranchName(name)) throw new Error(`invalid branch name: ${name}`);
      return git(cwd, ["rev-parse", `refs/heads/${name}`]);
    },

    async head(worktree) {
      return git(worktree, ["rev-parse", "HEAD"]);
    },

    async mergeInProgress(worktree) {
      try {
        await git(worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
        return true;
      } catch {
        return false;
      }
    },

    async isClean(worktree) {
      return (await git(worktree, ["status", "--porcelain", "--untracked-files=normal"])) === "";
    },

    async hasCommitsSince(base, worktree) {
      if (!isValidBranchName(base)) throw new Error(`invalid base branch: ${base}`);
      const count = await git(worktree, ["rev-list", "--count", `${base}..HEAD`]);
      return Number.parseInt(count, 10) > 0;
    },

    async isAncestor(ancestor, descendant) {
      try {
        await git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
        return true;
      } catch {
        return false;
      }
    },

    async changedFiles(from, to) {
      const output = await git(cwd, ["diff", "--name-only", `${from}..${to}`]);
      return output
        .split(/\r?\n/)
        .map((line) => line.trim().replaceAll("\\", "/"))
        .filter(Boolean);
    },

    async dirtyFiles(worktree) {
      const { stdout } = await exec("git", ["status", "--porcelain", "--untracked-files=normal"], {
        cwd: worktree,
        windowsHide: true,
      });
      return stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const path = line.slice(3).trim();
          const renamed = path.includes(" -> ") ? path.split(" -> ").at(-1)! : path;
          return renamed.replace(/^"|"$/g, "").replaceAll("\\", "/");
        });
    },

    async mergeNoFf(worktree, ref, message) {
      if (!isValidMergeRef(ref)) throw new Error(`invalid merge ref: ${ref}`);
      await exec("git", ["merge", "--no-ff", "-m", message, ref], {
        cwd: worktree,
        windowsHide: true,
        env: { ...process.env, GIT_EDITOR: "true" },
      });
    },

    async abortMerge(worktree) {
      await exec("git", ["merge", "--abort"], {
        cwd: worktree,
        windowsHide: true,
        env: { ...process.env, GIT_EDITOR: "true" },
      });
    },

    async rebase(worktree, onto) {
      await exec("git", ["rebase", onto], {
        cwd: worktree,
        windowsHide: true,
        env: { ...process.env, GIT_EDITOR: "true" },
      });
    },

    async abortRebase(worktree) {
      await exec("git", ["rebase", "--abort"], {
        cwd: worktree,
        windowsHide: true,
        env: { ...process.env, GIT_EDITOR: "true" },
      }).catch(() => undefined);
    },

    async switchNewBranch(worktree, branch) {
      if (!isValidBranchName(branch)) throw new Error(`invalid branch name: ${branch}`);
      await git(worktree, ["switch", "-c", branch]);
    },

    async isRegisteredWorktree(worktree) {
      try {
        await stat(join(worktree, ".git"));
        return (await git(worktree, ["rev-parse", "--is-inside-work-tree"])) === "true";
      } catch {
        return false;
      }
    },
  };
}
