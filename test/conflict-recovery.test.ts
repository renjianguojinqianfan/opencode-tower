import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isConflictBlocker, recoverGitOperationFailure } from "../src/conflict-recovery";
import type { GitPort } from "../src/git";
import { TowerStore, type MissionFile } from "../src/store";

const dirs: string[] = [];
const now = () => "2026-01-02T00:00:00.000Z";

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tower-conflict-recovery-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface MissionSeed {
  blockers?: string[];
}

async function seedStore(seed: MissionSeed = {}) {
  const store = new TowerStore(await tempDir());
  await store.updateState((state) => {
    state.mode = "on";
    state.base = "main";
    state.roster.ses_w1 = { role: "worker", mission: "t1", status: "released" };
  });
  const mission: MissionFile = {
    id: "t1",
    status: "active",
    title: "Task",
    owner: "ses_w1",
    blockers: seed.blockers ?? [],
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  await store.transaction(async (tx) => tx.writeMission(mission));
  return { store, mission };
}

function makeGit() {
  const calls = { abortMerge: [] as string[], abortRebase: [] as string[], head: [] as string[], dirtyFiles: [] as string[] };
  const state = {
    mergeInProgress: true,
    rebaseInProgress: false,
    head: "head-before" as string | (() => Promise<string>),
    branch: "feat/t1" as string | null,
    dirty: ["src/a.ts"],
    abortMergeError: undefined as unknown,
    abortRebaseError: undefined as unknown,
  };
  return {
    calls,
    state,
    mergeInProgress: async () => state.mergeInProgress,
    rebaseInProgress: async () => state.rebaseInProgress,
    head: async (cwd: string) => {
      calls.head.push(cwd);
      return typeof state.head === "function" ? state.head() : state.head;
    },
    currentBranch: async () => state.branch,
    dirtyFiles: async (cwd: string) => {
      calls.dirtyFiles.push(cwd);
      return state.dirty;
    },
    abortMerge: async (cwd: string) => {
      calls.abortMerge.push(cwd);
      if (state.abortMergeError !== undefined) throw state.abortMergeError;
    },
    abortRebase: async (cwd: string) => {
      calls.abortRebase.push(cwd);
      if (state.abortRebaseError !== undefined) throw state.abortRebaseError;
    },
  };
}

async function logEvents(store: TowerStore): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(store.paths.log, "utf8").catch(() => "");
  return text.trim() === ""
    ? []
    : text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

function recoveryInput(
  store: TowerStore,
  git: GitPort,
  handOff: string[],
  overrides: Partial<Parameters<typeof recoverGitOperationFailure>[0]> = {},
): Parameters<typeof recoverGitOperationFailure>[0] {
  return {
    kind: "merge",
    missionID: "t1",
    isArtifact: false,
    owner: "ses_w1",
    base: "main",
    cwd: store.canonical,
    headBefore: "head-before",
    statusBefore: ["src/a.ts"],
    error: new Error("boom"),
    store,
    git,
    now,
    handOff: async (text) => {
      handOff.push(text);
    },
    ...overrides,
  };
}

describe("recoverGitOperationFailure", () => {
  test("merge without an in-progress state fails without abort, mutation, log, or handoff", async () => {
    const { store } = await seedStore();
    const fake = makeGit();
    let probes = 0;
    fake.mergeInProgress = async () => {
      probes += 1;
      return false;
    };
    fake.state.mergeInProgress = false;
    const handOff: string[] = [];

    expect(await recoverGitOperationFailure(recoveryInput(store, fake as unknown as GitPort, handOff))).toEqual({
      ok: false,
      reason: "merge-failed",
      message: "Merge failed before a merge state was created: boom",
    });
    expect(probes).toBe(1);
    expect(fake.calls.abortMerge).toEqual([]);
    expect(await store.readMission("t1")).toMatchObject({ status: "active", blockers: [] });
    expect((await store.readState())?.roster.ses_w1?.status).toBe("released");
    expect(await logEvents(store)).toEqual([]);
    expect(handOff).toEqual([]);
  });

  test("merge defaults to abort flow when the optional probe is absent", async () => {
    const { store } = await seedStore();
    const fake = makeGit();
    const git = { ...fake, mergeInProgress: undefined } as unknown as GitPort;
    const handOff: string[] = [];

    expect(await recoverGitOperationFailure(recoveryInput(store, git, handOff))).toEqual({
      ok: false,
      reason: "merge-conflict",
      message: "Merge conflict; merge was aborted: boom",
    });
    expect(fake.calls.abortMerge).toEqual([store.canonical]);
    expect(handOff).toHaveLength(1);
  });

  for (const isArtifact of [false, true]) {
    test(`merge recovery blocks, deduplicates blockers, reactivates the worker, and hands off (artifact=${isArtifact})`, async () => {
      const { store } = await seedStore({ blockers: ["merge-conflict: boom", "existing"] });
      const fake = makeGit();
      let probes = 0;
      fake.mergeInProgress = async () => ++probes === 1;
      const handOff: string[] = [];

      expect(
        await recoverGitOperationFailure(
          recoveryInput(store, fake as unknown as GitPort, handOff, { isArtifact }),
        ),
      ).toEqual({ ok: false, reason: "merge-conflict", message: "Merge conflict; merge was aborted: boom" });
      expect(await store.readMission("t1")).toMatchObject({
        status: "blocked",
        blockers: ["merge-conflict: boom", "existing"],
        updatedAt: now(),
      });
      expect((await store.readState())?.roster.ses_w1).toEqual({ role: "worker", mission: "t1", status: "active" });
      expect((await logEvents(store)).map((event) => event.type)).toEqual(["merge-conflict"]);
      expect(handOff).toEqual([
        `Merge conflict for t1 on main. TowerMerge aborted the merge. Rebase your branch on main in your worktree, resolve the conflict, commit, then call TowerComplete again${isArtifact ? " with keyArtifacts" : ""}.`,
      ]);
    });
  }

  test("merge post-recovery base-dirty check returns before blocked state and handoff", async () => {
    const { store } = await seedStore();
    const fake = makeGit();
    let probes = 0;
    fake.mergeInProgress = async () => ++probes === 1;
    const handOff: string[] = [];
    const early = { ok: false as const, reason: "base-dirty", message: "Uncommitted base changes would be overwritten: src/a.ts." };

    expect(
      await recoverGitOperationFailure(
        recoveryInput(store, fake as unknown as GitPort, handOff, { onRecoveredBeforeBlock: async () => early }),
      ),
    ).toEqual(early);
    expect(await store.readMission("t1")).toMatchObject({ status: "active", blockers: [] });
    expect((await store.readState())?.roster.ses_w1?.status).toBe("released");
    expect(await logEvents(store)).toEqual([]);
    expect(handOff).toEqual([]);
  });

  test("merge propagates post-recovery callback errors", async () => {
    const { store } = await seedStore();
    const fake = makeGit();
    let probes = 0;
    fake.mergeInProgress = async () => ++probes === 1;
    const handOff: string[] = [];

    await expect(
      recoverGitOperationFailure(
        recoveryInput(store, fake as unknown as GitPort, handOff, {
          onRecoveredBeforeBlock: async () => {
            throw new Error("callback boom");
          },
        }),
      ),
    ).rejects.toThrow("callback boom");
    expect(await store.readMission("t1")).toMatchObject({ status: "active", blockers: [] });
    expect(handOff).toEqual([]);
  });

  const mergeRecoveryFailures = [
    {
      name: "merge state remains",
      arrange: (fake: ReturnType<typeof makeGit>) => {
        fake.state.mergeInProgress = true;
      },
      expected: { mergeInProgress: true },
    },
    {
      name: "head changed",
      arrange: (fake: ReturnType<typeof makeGit>) => {
        let probes = 0;
        fake.mergeInProgress = async () => ++probes === 1;
        fake.state.head = "head-after";
      },
      expected: { mergeInProgress: false, headAfter: "head-after" },
    },
    {
      name: "dirty files changed",
      arrange: (fake: ReturnType<typeof makeGit>) => {
        let probes = 0;
        fake.mergeInProgress = async () => ++probes === 1;
        fake.state.dirty = ["src/other.ts"];
      },
      expected: { mergeInProgress: false, statusAfter: ["src/other.ts"] },
    },
    {
      name: "verification throws",
      arrange: (fake: ReturnType<typeof makeGit>) => {
        fake.state.head = async () => {
          throw new Error("verify boom");
        };
      },
      expected: { detail: "verify boom" },
    },
  ] as const;

  for (const failure of mergeRecoveryFailures) {
    test(`merge recovery-required preserves state and log shape when ${failure.name}`, async () => {
      const { store } = await seedStore();
      const fake = makeGit();
      failure.arrange(fake);
      const handOff: string[] = [];

      expect(await recoverGitOperationFailure(recoveryInput(store, fake as unknown as GitPort, handOff))).toEqual({
        ok: false,
        reason: "recovery-required",
        message: `Merge failed and abort recovery could not be verified for t1; inspect ${store.canonical} before retrying: boom`,
      });
      expect(fake.calls.abortMerge).toEqual([store.canonical]);
      expect(await store.readMission("t1")).toMatchObject({ status: "active", blockers: [] });
      expect((await store.readState())?.roster.ses_w1?.status).toBe("released");
      expect(handOff).toEqual([]);
      const events = await logEvents(store);
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event).toMatchObject({
        type: "merge-recovery-required",
        missionID: "t1",
        headBefore: "head-before",
        statusBefore: ["src/a.ts"],
        ...failure.expected,
      });
      expect(event).not.toHaveProperty("branchBefore");
      expect(event).not.toHaveProperty("branchAfter");
      expect(event).not.toHaveProperty("rebaseInProgress");
      if (failure.name === "verification throws") {
        expect(event).not.toHaveProperty("mergeInProgress");
        expect(event).not.toHaveProperty("headAfter");
        expect(event).not.toHaveProperty("statusAfter");
      }
    });
  }

  test("merge records abort errors when recovery still cannot be verified", async () => {
    const { store } = await seedStore();
    const fake = makeGit();
    fake.state.abortMergeError = new Error("abort boom");
    const handOff: string[] = [];

    expect(await recoverGitOperationFailure(recoveryInput(store, fake as unknown as GitPort, handOff))).toMatchObject({
      ok: false,
      reason: "recovery-required",
    });
    expect((await logEvents(store))[0]).toMatchObject({ abortError: "abort boom", mergeInProgress: true });
  });

  for (const isArtifact of [false, true]) {
    test(`rebase recovery blocks and hands off with exact text (artifact=${isArtifact})`, async () => {
      const { store } = await seedStore();
      const fake = makeGit();
      const handOff: string[] = [];

      expect(
        await recoverGitOperationFailure(
          recoveryInput(store, fake as unknown as GitPort, handOff, {
            kind: "rebase",
            isArtifact,
            branchBefore: "feat/t1",
          }),
        ),
      ).toEqual({ ok: false, reason: "rebase-conflict", message: "Rebase conflict; rebase was aborted: boom" });
      expect(fake.calls.abortRebase).toEqual([store.canonical]);
      expect(await store.readMission("t1")).toMatchObject({
        status: "blocked",
        blockers: ["rebase-conflict: boom"],
      });
      expect((await store.readState())?.roster.ses_w1?.status).toBe("active");
      expect((await logEvents(store)).map((event) => event.type)).toEqual(["rebase-conflict"]);
      expect(handOff).toEqual([
        `Rebase conflict for t1 onto main. TowerRebase aborted the rebase. Rebase your branch on main in your worktree, resolve the conflict, commit, then call TowerComplete again${isArtifact ? " with keyArtifacts" : ""}.`,
      ]);
    });
  }

  test("rebase branch drift produces the rebase-specific recovery log and refusal", async () => {
    const { store } = await seedStore();
    const fake = makeGit();
    fake.state.branch = "feat/other";
    const handOff: string[] = [];

    expect(
      await recoverGitOperationFailure(
        recoveryInput(store, fake as unknown as GitPort, handOff, {
          kind: "rebase",
          branchBefore: "feat/t1",
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "recovery-required",
      message: `Rebase failed and abort recovery could not be verified for t1; inspect ${store.canonical} before retrying: boom`,
    });
    const event = (await logEvents(store))[0]!;
    expect(event).toMatchObject({
      type: "rebase-recovery-required",
      rebaseInProgress: false,
      branchBefore: "feat/t1",
      branchAfter: "feat/other",
    });
    expect(event).not.toHaveProperty("mergeInProgress");
    expect(await store.readMission("t1")).toMatchObject({ status: "active", blockers: [] });
    expect((await store.readState())?.roster.ses_w1?.status).toBe("released");
    expect(handOff).toEqual([]);
  });

  test("isConflictBlocker pins the persisted blocker prefixes", () => {
    expect(isConflictBlocker("merge-conflict: x")).toBe(true);
    expect(isConflictBlocker("rebase-conflict: x")).toBe(true);
    expect(isConflictBlocker("tip-moved")).toBe(false);
    expect(isConflictBlocker("merge-conflict-no-colon")).toBe(false);
    expect(isConflictBlocker("merge-conflict")).toBe(false);
  });
});
