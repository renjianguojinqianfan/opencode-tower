import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  BaseSnapshotSensitiveError,
  createGitPort,
  baseDirtyEntriesOrEmpty,
  baseSnapshotCapability,
  isBlobOrSkipped,
  mergeInProgressAfterAbort,
  mergeInProgressAfterFailure,
  mergeInProgressBeforeMerge,
  rebaseInProgressAfterAbort,
  removeMissionBranchIfPresent,
  isSensitiveSnapshotPath,
  isValidBranchName,
  MAX_SNAPSHOT_FILE_BYTES,
} from "../src/git";
import { slugify } from "../src/work-item";
import type { GitPort } from "../src/git";

const exec = promisify(execFile);
const dirs: string[] = [];

async function repo(prefix = "tower-git-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  await exec("git", ["init", "-b", "main"], { cwd: dir });
  await exec("git", ["config", "user.name", "Tower Test"], { cwd: dir });
  await exec("git", ["config", "user.email", "tower@example.invalid"], { cwd: dir });
  await writeFile(join(dir, "README.md"), "base\n", "utf8");
  await exec("git", ["add", "."], { cwd: dir });
  await exec("git", ["commit", "-m", "base"], { cwd: dir });
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("GitPort optional stub policies", () => {
  const requiredOnly = () => ({
    currentBranch: async () => "main",
    branchExists: async () => true,
    branchTip: async () => "tip",
    head: async () => "head",
    isClean: async () => true,
    isAncestor: async () => true,
    hasCommitsSince: async () => false,
    changedFiles: async () => [],
    dirtyFiles: async () => [],
    switchNewBranch: async () => undefined,
    isRegisteredWorktree: async () => true,
    mergeNoFf: async () => undefined,
    abortMerge: async () => undefined,
    rebase: async () => undefined,
    abortRebase: async () => undefined,
  }) satisfies GitPort;

  test("absent optional members use their scenario-specific defaults", async () => {
    const git = requiredOnly();
    expect(await baseDirtyEntriesOrEmpty(git, "/repo")).toEqual({ paths: [], unmerged: [] });
    expect(await isBlobOrSkipped(git, "tip", "file")).toBe(true);
    expect(await mergeInProgressBeforeMerge(git, "/repo")).toBe(false);
    expect(await mergeInProgressAfterFailure(git, "/repo")).toBe(true);
    expect(await mergeInProgressAfterAbort(git, "/repo")).toBe(false);
    expect(await rebaseInProgressAfterAbort(git, "/worktree")).toBe(false);
    await removeMissionBranchIfPresent(git, "feat/x");
    const snapshot = baseSnapshotCapability(git);
    expect(await snapshot.unsafePaths("/repo", ["file"])).toEqual([]);
    expect(await snapshot.capture("/repo", "main", "snapshot")).toBeNull();
  });

  test("present optional members pass through, including failure cleanup", async () => {
    const calls: string[] = [];
    const git: GitPort = {
      ...requiredOnly(),
      branchExists: async (name) => { calls.push(`exists:${name}`); return true; },
      deleteBranch: async (name) => { calls.push(`delete:${name}`); },
      baseDirtyEntries: async (cwd) => { calls.push(`dirty:${cwd}`); return { paths: ["a"], unmerged: ["b"] }; },
      isBlob: async (rev, path) => { calls.push(`blob:${rev}:${path}`); return false; },
      mergeInProgress: async (cwd) => { calls.push(`merge:${cwd}`); return true; },
      rebaseInProgress: async (cwd) => { calls.push(`rebase:${cwd}`); return true; },
      snapshotUnsafePaths: async (cwd, paths) => { calls.push(`unsafe:${cwd}:${paths.join(",")}`); return ["secret"]; },
      snapshotBaseWip: async (cwd, base, message) => { calls.push(`snapshot:${cwd}:${base}:${message}`); return "snapshot-tip"; },
    };
    await removeMissionBranchIfPresent(git, "feat/x");
    expect(calls).toEqual(["exists:feat/x", "delete:feat/x"]);
    expect(await baseDirtyEntriesOrEmpty(git, "/repo")).toEqual({ paths: ["a"], unmerged: ["b"] });
    expect(await isBlobOrSkipped(git, "tip", "file")).toBe(false);
    expect(await mergeInProgressBeforeMerge(git, "/repo")).toBe(true);
    expect(await mergeInProgressAfterFailure(git, "/repo")).toBe(true);
    expect(await mergeInProgressAfterAbort(git, "/repo")).toBe(true);
    expect(await rebaseInProgressAfterAbort(git, "/worktree")).toBe(true);
    const snapshot = baseSnapshotCapability(git);
    expect(await snapshot.unsafePaths("/repo", ["a", "b"])).toEqual(["secret"]);
    expect(await snapshot.capture("/repo", "main", "message")).toBe("snapshot-tip");
    expect(calls).toEqual([
      "exists:feat/x",
      "delete:feat/x",
      "dirty:/repo",
      "blob:tip:file",
      "merge:/repo",
      "merge:/repo",
      "merge:/repo",
      "rebase:/worktree",
      "unsafe:/repo:a,b",
      "snapshot:/repo:main:message",
    ]);
  });

  test("snapshot safety and capture require both capabilities in the same order as spawn", async () => {
    const capture = baseSnapshotCapability({ ...requiredOnly(), snapshotBaseWip: async () => "tip" });
    expect(await capture.unsafePaths("/repo", ["a"])).toEqual([]);
    expect(await capture.capture("/repo", "main", "message")).toBe("tip");

    const unsafe = baseSnapshotCapability({
      ...requiredOnly(),
      snapshotUnsafePaths: async () => ["secret"],
      snapshotBaseWip: async () => { throw new Error("must not snapshot unsafe paths"); },
    });
    expect(await unsafe.unsafePaths("/repo", ["a"])).toEqual(["secret"]);

    const sensitive = new BaseSnapshotSensitiveError(["secret"]);
    const throwing: GitPort = {
      ...requiredOnly(),
      snapshotBaseWip: async () => { throw sensitive; },
    };
    await expect(baseSnapshotCapability(throwing).capture("/repo", "main", "message")).rejects.toBe(sensitive);
  });
});

describe("git port", () => {
  test("reports branch, head, cleanliness, and commit distance", async () => {
    const dir = await repo();
    const git = createGitPort(dir);

    expect(await git.currentBranch()).toBe("main");
    expect(await git.branchExists("main")).toBe(true);
    expect(await git.branchExists("feat/nope")).toBe(false);
    expect(await git.isClean(dir)).toBe(true);
    expect(await git.hasCommitsSince("main", dir)).toBe(false);
    expect(await git.head(dir)).toMatch(/^[0-9a-f]{40}$/);
    expect(await git.isRegisteredWorktree(dir)).toBe(true);

    await writeFile(join(dir, "README.md"), "changed\n", "utf8");
    expect(await git.isClean(dir)).toBe(false);
    expect(await git.dirtyFiles(dir)).toContain("README.md");
  }, 60_000);

  test("handles a path with spaces and CRLF files", async () => {
    const dir = await repo("tower git space ");
    const git = createGitPort(dir);

    await writeFile(join(dir, "crlf.txt"), "one\r\ntwo\r\n", "utf8");
    await exec("git", ["add", "."], { cwd: dir });
    await exec("git", ["commit", "-m", "crlf"], { cwd: dir });

    expect(await git.isClean(dir)).toBe(true);
    const committed = await exec("git", ["show", "HEAD:crlf.txt"], { cwd: dir });
    expect(committed.stdout.replace(/\r\n/g, "\n")).toBe("one\ntwo\n");
    await writeFile(join(dir, "crlf.txt"), "one\r\ntwo\r\nthree\r\n", "utf8");
    expect(await git.dirtyFiles(dir)).toContain("crlf.txt");
  }, 60_000);

  test("dirtyFiles reports untracked directory contents as file paths", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    await mkdir(join(dir, "newdir"), { recursive: true });
    await writeFile(join(dir, "newdir", "file.txt"), "new\n", "utf8");

    const dirty = await git.dirtyFiles(dir);
    expect(dirty).toEqual(["newdir/file.txt"]);
    expect(dirty).not.toContain("newdir/");
  }, 60_000);

  test("changedFiles and dirtyFiles preserve non-ASCII and spaced paths", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    const report = "dist/报告.txt";
    const spaced = "dist/with space.txt";
    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(join(dir, report), "报告\n", "utf8");
    await writeFile(join(dir, spaced), "space\n", "utf8");
    await exec("git", ["add", "."], { cwd: dir });
    await exec("git", ["commit", "-m", "non-ascii and spaces"], { cwd: dir });

    const changed = await git.changedFiles("HEAD~1", "HEAD");
    expect(changed.sort()).toEqual([report, spaced].sort());

    await writeFile(join(dir, report), "changed\n", "utf8");
    await writeFile(join(dir, "dist/新 文件.txt"), "new\n", "utf8");
    const dirty = await git.dirtyFiles(dir);
    expect(dirty.sort()).toEqual([report, "dist/新 文件.txt"].sort());
  }, 60_000);

  test("changedFiles and dirtyFiles return raw paths containing double quotes", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    const quotePath = 'dist/quote"file.txt';
    const blobFile = join(dir, ".quote-blob");
    await writeFile(blobFile, "quoted\n", "utf8");
    const blob = (await exec("git", ["hash-object", "-w", ".quote-blob"], { cwd: dir })).stdout.trim();
    await rm(blobFile, { force: true });
    await exec("git", ["-c", "core.protectNTFS=false", "update-index", "--add", "--cacheinfo", "100644", blob, quotePath], { cwd: dir });
    const tree = (await exec("git", ["write-tree"], { cwd: dir })).stdout.trim();
    const parent = (await exec("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
    const commit = (
      await exec("git", ["commit-tree", tree, "-p", parent, "-m", "quoted path"], {
        cwd: dir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Tower Test",
          GIT_AUTHOR_EMAIL: "tower@example.invalid",
          GIT_COMMITTER_NAME: "Tower Test",
          GIT_COMMITTER_EMAIL: "tower@example.invalid",
        },
      })
    ).stdout.trim();
    await exec("git", ["update-ref", "refs/heads/quote-tip", commit], { cwd: dir });

    expect(await git.changedFiles(parent, "quote-tip")).toEqual([quotePath]);
    expect(await git.dirtyFiles(dir)).toContain(quotePath);
  }, 60_000);

  test("creates a new branch and reports commits since base", async () => {
    const dir = await repo();
    const git = createGitPort(dir);

    await git.switchNewBranch(dir, "feat/alpha");
    expect(await git.currentBranch()).toBe("feat/alpha");

    await writeFile(join(dir, "alpha.txt"), "alpha\n", "utf8");
    await exec("git", ["add", "."], { cwd: dir });
    await exec("git", ["commit", "-m", "alpha"], { cwd: dir });
    expect(await git.hasCommitsSince("main", dir)).toBe(true);
  }, 60_000);

  test("creates a branch from a non-ASCII work item slug", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    const branch = `feat/${slugify("功能甲")}`;

    expect(isValidBranchName(branch)).toBe(true);
    await git.switchNewBranch(dir, branch);
    expect(await git.currentBranch()).toBe(branch);
    expect(await git.branchExists(branch)).toBe(true);
  }, 60_000);

  test("rejects an invalid branch name", async () => {
    const dir = await repo();
    const git = createGitPort(dir);

    expect(await git.branchExists("-bad")).toBe(false);
    expect(await git.branchExists("../escape")).toBe(false);
  }, 60_000);

  test("lists dirty base entries, separates unmerged paths, and ignores .tower and ignored files", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    await writeFile(join(dir, ".gitignore"), "ignored.txt\n", "utf8");
    await mkdir(join(dir, ".tower", "comms"), { recursive: true });
    await writeFile(join(dir, ".tower", "comms", "state.json"), "{}\n", "utf8");
    await exec("git", ["add", ".gitignore", ".tower"], { cwd: dir });
    await exec("git", ["commit", "-m", "ignore rules and tower state"], { cwd: dir });

    await writeFile(join(dir, "README.md"), "changed\n", "utf8");
    await writeFile(join(dir, "new file.txt"), "new\n", "utf8");
    await writeFile(join(dir, "ignored.txt"), "ignored\n", "utf8");
    await writeFile(join(dir, ".tower", "comms", "state.json"), "{\"mode\":\"on\"}\n", "utf8");
    await mkdir(join(dir, ".tower", "worktrees"), { recursive: true });
    await writeFile(join(dir, ".tower", "worktrees", "wip.txt"), "x\n", "utf8");

    const entries = await git.baseDirtyEntries!(dir);
    expect(entries.unmerged).toEqual([]);
    expect(entries.paths.sort()).toEqual(["README.md", "new file.txt"]);
  }, 60_000);

  test("baseDirtyEntries filters nested and case-variant .tower directories but keeps foo.tower", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    await mkdir(join(dir, "assets", ".tower"), { recursive: true });
    await writeFile(join(dir, "assets", ".tower", "nested.txt"), "nested\n", "utf8");
    await mkdir(join(dir, ".Tower"), { recursive: true });
    await writeFile(join(dir, ".Tower", "secret.txt"), "secret\n", "utf8");
    await writeFile(join(dir, "foo.tower"), "keep\n", "utf8");

    const entries = await git.baseDirtyEntries!(dir);
    expect(entries.unmerged).toEqual([]);
    expect(entries.paths.sort()).toEqual(["foo.tower"]);
  }, 60_000);

  test("deleteBranch removes an existing branch and rejects invalid names", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    await git.switchNewBranch(dir, "feat/temp");
    await exec("git", ["switch", "main"], { cwd: dir });
    await git.deleteBranch!("feat/temp");
    expect(await git.branchExists("feat/temp")).toBe(false);
    await expect(git.deleteBranch!("-bad")).rejects.toThrow("invalid branch name: -bad");
  }, 60_000);

  test("reports unmerged base entries separately from ordinary dirty paths", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    await exec("git", ["switch", "-c", "side"], { cwd: dir });
    await writeFile(join(dir, "README.md"), "side\n", "utf8");
    await exec("git", ["commit", "-am", "side"], { cwd: dir });
    await exec("git", ["switch", "main"], { cwd: dir });
    await writeFile(join(dir, "README.md"), "main\n", "utf8");
    await exec("git", ["commit", "-am", "main"], { cwd: dir });
    await expect(exec("git", ["merge", "side"], { cwd: dir })).rejects.toThrow("Command failed: git merge side");
    await writeFile(join(dir, "untracked.txt"), "new\n", "utf8");

    const entries = await git.baseDirtyEntries!(dir);
    expect(entries.unmerged).toEqual(["README.md"]);
    expect(entries.paths).toEqual(["untracked.txt"]);
  }, 60_000);

  test("snapshots dirty base changes into a commit without touching the checkout, index, or HEAD", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    await writeFile(join(dir, ".gitignore"), "ignored.txt\n", "utf8");
    await exec("git", ["add", ".gitignore"], { cwd: dir });
    await exec("git", ["commit", "-m", "ignore"], { cwd: dir });
    const baseTip = await git.head(dir);

    await writeFile(join(dir, "README.md"), "wip readme\n", "utf8");
    await writeFile(join(dir, "wip file.txt"), "wip new\n", "utf8");
    await writeFile(join(dir, "ignored.txt"), "ignored\n", "utf8");
    await mkdir(join(dir, ".tower"), { recursive: true });
    await writeFile(join(dir, ".tower", "secret.txt"), "secret\n", "utf8");
    const beforeStatus = (await exec("git", ["status", "--porcelain"], { cwd: dir })).stdout;
    const beforeIndex = (await exec("git", ["diff", "--cached", "--name-only"], { cwd: dir })).stdout;

    const snapshot = await git.snapshotBaseWip!(dir, "main", "tower: snapshot test");
    expect(snapshot).toMatch(/^[0-9a-f]{40}$/);
    expect(await git.head(dir)).toBe(baseTip);
    expect(await git.currentBranch()).toBe("main");
    expect((await exec("git", ["status", "--porcelain"], { cwd: dir })).stdout).toBe(beforeStatus);
    expect((await exec("git", ["diff", "--cached", "--name-only"], { cwd: dir })).stdout).toBe(beforeIndex);
    expect(await readFile(join(dir, "README.md"), "utf8")).toBe("wip readme\n");

    expect((await exec("git", ["rev-parse", `${snapshot}^`], { cwd: dir })).stdout.trim()).toBe(baseTip);
    expect((await exec("git", ["show", "-s", "--format=%s", snapshot!], { cwd: dir })).stdout.trim()).toBe("tower: snapshot test");
    expect((await exec("git", ["show", `${snapshot}:README.md`], { cwd: dir })).stdout).toBe("wip readme\n");
    expect((await exec("git", ["show", `${snapshot}:wip file.txt`], { cwd: dir })).stdout).toBe("wip new\n");
    const snapshotFiles = (await exec("git", ["show", "--name-only", "--format=", snapshot!], { cwd: dir })).stdout;
    expect(snapshotFiles).not.toContain(".tower");
    expect(snapshotFiles).not.toContain("ignored.txt");
    await expect(exec("git", ["cat-file", "-e", `${snapshot}:.tower/secret.txt`], { cwd: dir })).rejects.toThrow("exists on disk, but not in");
  }, 60_000);

  test("snapshotBaseWip returns null when there are no snapshot-worthy changes and falls back to a Tower identity", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    expect(await git.snapshotBaseWip!(dir, "main", "noop")).toBeNull();
    await mkdir(join(dir, ".tower"), { recursive: true });
    await writeFile(join(dir, ".tower", "state.json"), "{}\n", "utf8");
    expect(await git.snapshotBaseWip!(dir, "main", "noop")).toBeNull();

    await exec("git", ["config", "--unset", "user.name"], { cwd: dir });
    await exec("git", ["config", "--unset", "user.email"], { cwd: dir });
    await writeFile(join(dir, "README.md"), "needs identity fallback\n", "utf8");
    const snapshot = await git.snapshotBaseWip!(dir, "main", "snapshot without config");
    expect(snapshot).toMatch(/^[0-9a-f]{40}$/);
    const parent = (await exec("git", ["rev-parse", `${snapshot}^`], { cwd: dir })).stdout.trim();
    expect(parent).toBe(await git.branchTip("main"));
  }, 60_000);

  test("identifies sensitive snapshot paths while allowing env examples", () => {
    for (const path of [
      ".env",
      ".env.local",
      ".env.production",
      "config/.env.staging",
      ".ENV.LOCAL",
      "certs/server.pem",
      "private.KEY",
      "cert.p12",
      "cert.pfx",
      "keys/id_rsa",
      "id_ed25519",
      "id_ecdsa",
    ]) {
      expect(isSensitiveSnapshotPath(path)).toBe(true);
    }
    for (const path of [".env.example", "config/.env.example", "src/env.ts", "src/keys.ts", "id_rsa.pub", "README.md"]) {
      expect(isSensitiveSnapshotPath(path)).toBe(false);
    }
  });

  test("snapshotUnsafePaths flags sensitive names and oversized files without flagging deletions or symlinks", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    await exec("git", ["rm", "README.md"], { cwd: dir });
    await writeFile(join(dir, ".env"), "TOKEN=secret\n", "utf8");
    await exec("git", ["add", ".env"], { cwd: dir });
    await exec("git", ["commit", "-m", "track env for deletion test"], { cwd: dir });
    await exec("git", ["rm", ".env"], { cwd: dir });

    await writeFile(join(dir, ".env.local"), "TOKEN=secret\n", "utf8");
    await writeFile(join(dir, ".env.example"), "TOKEN=\n", "utf8");
    await writeFile(join(dir, "normal.txt"), "fine\n", "utf8");
    await writeFile(join(dir, "big.bin"), Buffer.alloc(MAX_SNAPSHOT_FILE_BYTES + 1, 1));

    const unsafe = await git.snapshotUnsafePaths!(dir, [
      ".env",
      "README.md",
      ".env.local",
      ".env.example",
      "normal.txt",
      "big.bin",
    ]);
    expect(unsafe).toEqual([".env.local", "big.bin"]);
    expect(MAX_SNAPSHOT_FILE_BYTES).toBe(10 * 1024 * 1024);

    await rm(join(dir, ".env.local"));
    await rm(join(dir, "big.bin"));
    const targetDir = await mkdtemp(join(tmpdir(), "tower-symlink-target-"));
    dirs.push(targetDir);
    const outsideTarget = join(targetDir, "outside-big.bin");
    await writeFile(outsideTarget, Buffer.alloc(MAX_SNAPSHOT_FILE_BYTES + 1, 1));

    try {
      await symlink(outsideTarget, join(dir, "link-to-big.bin"));
      expect(await git.snapshotUnsafePaths!(dir, ["link-to-big.bin"])).toEqual([]);
      expect(await git.snapshotBaseWip!(dir, "main", "snapshot with symlink")).toMatch(/^[0-9a-f]{40}$/);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EPERM" || (error as NodeJS.ErrnoException)?.code === "EACCES") {
        // Symlink creation can require Developer Mode or elevation on Windows.
      } else {
        throw error;
      }
    }
  }, 60_000);

  test("snapshotBaseWip itself refuses unsafe snapshot paths with BaseSnapshotSensitiveError", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    await writeFile(join(dir, ".env"), "TOKEN=secret\n", "utf8");

    let caught: unknown;
    try {
      await git.snapshotBaseWip!(dir, "main", "should refuse");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BaseSnapshotSensitiveError);
    expect((caught as InstanceType<typeof BaseSnapshotSensitiveError>).paths).toEqual([".env"]);
    expect((await git.dirtyFiles(dir)).sort()).toEqual([".env"]);
  }, 60_000);

  test("creates a new branch from an explicit start point", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    await writeFile(join(dir, "README.md"), "wip\n", "utf8");
    const snapshot = await git.snapshotBaseWip!(dir, "main", "snap");
    if (!snapshot) throw new Error("expected a snapshot commit");
    const wtRoot = await mkdtemp(join(tmpdir(), "tower-git-wt-"));
    dirs.push(wtRoot);
    const wt = join(wtRoot, "worktree");
    await exec("git", ["worktree", "add", "--detach", wt, "main"], { cwd: dir });

    await git.switchNewBranch(wt, "feat/from-snapshot", snapshot);
    expect(await git.currentBranch(wt)).toBe("feat/from-snapshot");
    expect(await git.head(wt)).toBe(snapshot);
    expect(await git.branchTip("feat/from-snapshot")).toBe(snapshot);
    expect((await readFile(join(wt, "README.md"), "utf8")).replace(/\r\n/g, "\n")).toBe("wip\n");
    expect(await git.head(dir)).toBe(await git.branchTip("main"));
  }, 60_000);

  test("reports and aborts rebase state inside a worktree", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    const wtRoot = await mkdtemp(join(tmpdir(), "tower-git-rebase-"));
    dirs.push(wtRoot);
    const wt = join(wtRoot, "worktree");
    await exec("git", ["worktree", "add", "-b", "feat/conflict", wt, "main"], { cwd: dir });
    await writeFile(join(wt, "README.md"), "feature\n", "utf8");
    await exec("git", ["commit", "-am", "feature"], { cwd: wt });
    await writeFile(join(dir, "README.md"), "main\n", "utf8");
    await exec("git", ["commit", "-am", "main"], { cwd: dir });

    expect(await git.rebaseInProgress!(wt)).toBe(false);
    await expect(git.rebase(wt, "main")).rejects.toThrow("could not apply");
    expect(await git.rebaseInProgress!(wt)).toBe(true);
    await git.abortRebase(wt);
    expect(await git.rebaseInProgress!(wt)).toBe(false);
    expect(await git.currentBranch(wt)).toBe("feat/conflict");
    await expect(git.abortRebase(wt)).rejects.toThrow("no rebase in progress");
  }, 60_000);

  test("merges an evaluated commit tip and reports merge state and abort failures", async () => {
    const dir = await repo();
    const git = createGitPort(dir);
    await git.switchNewBranch(dir, "feat/alpha");
    await writeFile(join(dir, "alpha.txt"), "alpha\n", "utf8");
    await exec("git", ["add", "."], { cwd: dir });
    await exec("git", ["commit", "-m", "alpha"], { cwd: dir });
    const tip = await git.head(dir);
    expect(await git.mergeInProgress?.(dir)).toBe(false);
    await exec("git", ["switch", "main"], { cwd: dir });

    await git.mergeNoFf(dir, tip, "merge alpha");
    expect(await git.mergeInProgress?.(dir)).toBe(false);
    expect(await git.isAncestor(tip, await git.head(dir))).toBe(true);
    await expect(git.abortMerge(dir)).rejects.toThrow("no merge to abort");
    await expect(git.mergeNoFf(dir, "--bad ref", "bad")).rejects.toThrow("invalid merge ref: --bad ref");
  }, 60_000);
});
