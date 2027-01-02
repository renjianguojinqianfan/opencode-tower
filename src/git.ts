import { execFile } from "node:child_process";
import { lstat, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface BaseDirtyEntries {
  paths: string[];
  unmerged: string[];
}

export interface GitPort {
  currentBranch(cwd?: string): Promise<string | null>;
  branchExists(name: string): Promise<boolean>;
  branchTip(name: string): Promise<string>;
  head(cwd: string): Promise<string>;
  mergeInProgress?(cwd: string): Promise<boolean>;
  rebaseInProgress?(cwd: string): Promise<boolean>;
  baseDirtyEntries?(cwd: string): Promise<BaseDirtyEntries>;
  snapshotUnsafePaths?(cwd: string, paths: string[]): Promise<string[]>;
  snapshotBaseWip?(cwd: string, baseRef: string, message: string): Promise<string | null>;
  isBlob?(rev: string, path: string): Promise<boolean>;
  deleteBranch?(name: string): Promise<void>;
  isClean(cwd: string): Promise<boolean>;
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
  hasCommitsSince(base: string, cwd: string): Promise<boolean>;
  changedFiles(from: string, to: string): Promise<string[]>;
  dirtyFiles(cwd: string): Promise<string[]>;
  switchNewBranch(cwd: string, branch: string, startPoint?: string): Promise<void>;
  isRegisteredWorktree(cwd: string): Promise<boolean>;
  mergeNoFf(cwd: string, branch: string, message: string): Promise<void>;
  abortMerge(cwd: string): Promise<void>;
  rebase(cwd: string, onto: string): Promise<void>;
  abortRebase(cwd: string): Promise<void>;
}

/** Optional capabilities resolve conservatively or optimistically for each scenario. */
export async function removeMissionBranchIfPresent(git: GitPort, branch: string): Promise<void> {
  if (!git.deleteBranch) return;
  if (!(await git.branchExists(branch).catch(() => false))) return;
  await git.deleteBranch(branch).catch(() => undefined);
}

export async function baseDirtyEntriesOrEmpty(git: GitPort, cwd: string): Promise<BaseDirtyEntries> {
  return git.baseDirtyEntries ? git.baseDirtyEntries(cwd) : { paths: [], unmerged: [] };
}

/** Two phases preserve branch-exists refusal precedence before creating a snapshot. */
export function baseSnapshotCapability(git: GitPort) {
  return {
    async unsafePaths(cwd: string, paths: string[]): Promise<string[]> {
      if (!git.snapshotBaseWip || !git.snapshotUnsafePaths) return [];
      return git.snapshotUnsafePaths(cwd, paths);
    },
    async capture(cwd: string, baseRef: string, message: string): Promise<string | null> {
      return git.snapshotBaseWip ? git.snapshotBaseWip(cwd, baseRef, message) : null;
    },
  };
}

export async function isBlobOrSkipped(git: GitPort, rev: string, path: string): Promise<boolean> {
  return git.isBlob ? git.isBlob(rev, path) : true;
}

/** Optimistically allow the merge attempt when the optional probe is unavailable. */
export async function mergeInProgressBeforeMerge(git: GitPort, cwd: string): Promise<boolean> {
  return git.mergeInProgress ? git.mergeInProgress(cwd) : false;
}

/** Conservatively assume a failed merge left state that needs aborting. */
export async function mergeInProgressAfterFailure(git: GitPort, cwd: string): Promise<boolean> {
  return git.mergeInProgress ? git.mergeInProgress(cwd) : true;
}

/** Recovery succeeds only when the optional probe confirms merge state is gone. */
export async function mergeInProgressAfterAbort(git: GitPort, cwd: string): Promise<boolean> {
  return git.mergeInProgress ? git.mergeInProgress(cwd) : false;
}

export async function rebaseInProgressAfterAbort(git: GitPort, cwd: string): Promise<boolean> {
  return git.rebaseInProgress ? git.rebaseInProgress(cwd) : false;
}

const BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/;
const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,64}$/i;
const UNMERGED_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const ADD_PATHS_CHUNK = 100;
const TOWER_DIR = ".tower";
export const MAX_SNAPSHOT_FILE_BYTES = 10 * 1024 * 1024;
const SNAPSHOT_SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx"];
const SNAPSHOT_SECRET_BASENAMES = new Set(["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]);

export class BaseSnapshotSensitiveError extends Error {
  constructor(readonly paths: string[]) {
    super(`unsafe snapshot paths: ${paths.join(", ")}`);
    this.name = "BaseSnapshotSensitiveError";
  }
}

export function isSensitiveSnapshotPath(path: string): boolean {
  const segments = path.replaceAll("\\", "/").split("/");
  const name = (segments[segments.length - 1] ?? "").toLowerCase();
  if (name === ".env.example") return false;
  if (name === ".env" || name.startsWith(".env.")) return true;
  if (SNAPSHOT_SECRET_EXTENSIONS.some((extension) => name.endsWith(extension))) return true;
  return SNAPSHOT_SECRET_BASENAMES.has(name);
}

export async function findSnapshotUnsafePaths(cwd: string, paths: string[]): Promise<string[]> {
  const unsafe: string[] = [];
  for (const path of paths) {
    let info;
    try {
      info = await lstat(resolve(cwd, path));
    } catch {
      continue;
    }
    if (isSensitiveSnapshotPath(path)) {
      unsafe.push(path);
    } else if (info.isFile() && info.size > MAX_SNAPSHOT_FILE_BYTES) {
      unsafe.push(path);
    }
  }
  return unsafe;
}

export function isValidBranchName(name: string): boolean {
  if (!BRANCH_PATTERN.test(name)) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) return false;
  if (name.includes("..") || name.includes("//") || name.endsWith(".lock")) return false;
  return true;
}

function isValidMergeRef(ref: string): boolean {
  return isValidBranchName(ref) || COMMIT_HASH_PATTERN.test(ref);
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    windowsHide: true,
    ...(env ? { env } : {}),
  });
  return stdout.trim();
}

async function listBaseDirty(cwd: string): Promise<BaseDirtyEntries> {
  const { stdout } = await exec(
    "git",
    ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"],
    { cwd, windowsHide: true },
  );
  const paths: string[] = [];
  const unmerged: string[] = [];
  for (const record of stdout.split("\0")) {
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    const raw = record
      .slice(3)
      .replaceAll("\\", "/")
      .replace(/\/+$/, "");
    if (raw.length === 0 || raw.split("/").some((segment) => segment.toLowerCase() === TOWER_DIR)) continue;
    if (UNMERGED_CODES.has(code)) unmerged.push(raw);
    else paths.push(raw);
  }
  return { paths, unmerged };
}

function snapshotEnv(indexDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_INDEX_FILE: join(indexDir, "index"),
    GIT_LITERAL_PATHSPECS: "1",
  };
  if (!env.GIT_AUTHOR_NAME) env.GIT_AUTHOR_NAME = "Tower";
  if (!env.GIT_AUTHOR_EMAIL) env.GIT_AUTHOR_EMAIL = "tower@localhost";
  if (!env.GIT_COMMITTER_NAME) env.GIT_COMMITTER_NAME = "Tower";
  if (!env.GIT_COMMITTER_EMAIL) env.GIT_COMMITTER_EMAIL = "tower@localhost";
  return env;
}

async function createBaseWipSnapshot(cwd: string, baseRef: string, message: string): Promise<string | null> {
  const topLevel = await git(cwd, ["rev-parse", "--show-toplevel"]);
  const baseTip = await git(topLevel, ["rev-parse", baseRef]);
  const dirty = await listBaseDirty(topLevel);
  if (dirty.paths.length === 0) return null;
  const unsafe = await findSnapshotUnsafePaths(topLevel, dirty.paths);
  if (unsafe.length > 0) throw new BaseSnapshotSensitiveError(unsafe);
  const indexDir = await mkdtemp(join(tmpdir(), "tower-wip-index-"));
  const env = snapshotEnv(indexDir);
  try {
    await git(topLevel, ["read-tree", baseTip], env);
    for (let i = 0; i < dirty.paths.length; i += ADD_PATHS_CHUNK) {
      await git(topLevel, ["add", "-A", "--", ...dirty.paths.slice(i, i + ADD_PATHS_CHUNK)], env);
    }
    const tree = await git(topLevel, ["write-tree"], env);
    const baseTree = await git(topLevel, ["rev-parse", `${baseTip}^{tree}`]);
    if (tree === baseTree) return null;
    return await git(topLevel, ["commit-tree", tree, "-p", baseTip, "-m", message], env);
  } finally {
    await rm(indexDir, { recursive: true, force: true });
  }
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

    async rebaseInProgress(worktree) {
      for (const name of ["rebase-merge", "rebase-apply"]) {
        const path = await git(worktree, ["rev-parse", "--git-path", name]).catch(() => "");
        if (!path) continue;
        try {
          await stat(resolve(worktree, path));
          return true;
        } catch {
        }
      }
      return false;
    },

    async baseDirtyEntries(cwd) {
      return listBaseDirty(cwd);
    },

    async snapshotUnsafePaths(cwd, paths) {
      return findSnapshotUnsafePaths(cwd, paths);
    },

    async snapshotBaseWip(cwd, baseRef, message) {
      return createBaseWipSnapshot(cwd, baseRef, message);
    },

    async isBlob(rev, path) {
      try {
        return (await git(cwd, ["cat-file", "-t", `${rev}:${path}`])) === "blob";
      } catch {
        return false;
      }
    },

    async deleteBranch(name) {
      if (!isValidBranchName(name)) throw new Error(`invalid branch name: ${name}`);
      await git(cwd, ["branch", "-D", name]);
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
      const { stdout } = await exec("git", ["diff", "--name-only", "-z", `${from}..${to}`], {
        cwd,
        windowsHide: true,
      });
      return stdout
        .split("\0")
        .filter((path) => path.length > 0)
        .map((path) => path.replaceAll("\\", "/"));
    },

    async dirtyFiles(worktree) {
      const { stdout } = await exec(
        "git",
        ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"],
        {
          cwd: worktree,
          windowsHide: true,
        },
      );
      const paths: string[] = [];
      for (const record of stdout.split("\0")) {
        if (record.length < 4) continue;
        const path = record.slice(3).replaceAll("\\", "/");
        if (path.length > 0) paths.push(path);
      }
      return paths;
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
      });
    },

    async switchNewBranch(worktree, branch, startPoint) {
      if (!isValidBranchName(branch)) throw new Error(`invalid branch name: ${branch}`);
      if (startPoint !== undefined) {
        if (!isValidMergeRef(startPoint)) throw new Error(`invalid start point: ${startPoint}`);
        await git(worktree, ["switch", "-c", branch, startPoint]);
      } else {
        await git(worktree, ["switch", "-c", branch]);
      }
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
