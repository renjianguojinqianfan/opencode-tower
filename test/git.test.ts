import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createGitPort, isValidBranchName } from "../src/git";
import { slugify } from "../src/work-item";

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

    expect(dir).toContain(" ");
    expect(await git.isClean(dir)).toBe(true);
    await writeFile(join(dir, "crlf.txt"), "one\r\ntwo\r\nthree\r\n", "utf8");
    expect(await git.dirtyFiles(dir)).toContain("crlf.txt");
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
    await expect(git.abortMerge(dir)).rejects.toThrow();
    await expect(git.mergeNoFf(dir, "--bad ref", "bad")).rejects.toThrow();
  }, 60_000);
});
