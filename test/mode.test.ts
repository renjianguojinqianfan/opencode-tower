import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTowerMode, type GitPort, type ModeResult } from "../src/mode";
import { TowerStore } from "../src/store";
import { ForeignTowerStateError } from "../src/foreign-state";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tower-mode-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fakeGit(current: string | null, local: string[] = []): GitPort {
  const branches = new Set(local.length > 0 ? local : current ? [current] : []);
  return {
    currentBranch: async () => current,
    branchExists: async (name) => branches.has(name),
    branchTip: async (name) => `tip:${name}`,
    head: async () => "tip",
    isClean: async () => true,
    isAncestor: async () => true,
    hasCommitsSince: async () => true,
    changedFiles: async () => [],
    dirtyFiles: async () => [],
    switchNewBranch: async () => undefined,
    isRegisteredWorktree: async () => true,
    mergeNoFf: async () => undefined,
    abortMerge: async () => undefined,
    rebase: async () => undefined,
    abortRebase: async () => undefined,
  };
}

async function harness(options?: {
  current?: string | null;
  local?: string[];
  teardown?: () => Promise<ModeResult> | ModeResult;
  versionWarning?: string;
  now?: () => number;
}) {
  const dir = await tempDir();
  const store = new TowerStore(dir, { now: options?.now });
  const active = new Set<string>();
  const teardownCalls: string[] = [];
  const mode = createTowerMode({
    store,
    git: fakeGit(options?.current === undefined ? "main" : options.current, options?.local),
    isSessionActive: async (sessionID) => active.has(sessionID),
    teardown: async () => {
      teardownCalls.push("teardown");
      return options?.teardown ? await options.teardown() : { ok: true, message: "removed 1 worktree" };
    },
    ...(options?.versionWarning ? { versionWarning: options.versionWarning } : {}),
  });
  return { dir, store, mode, active, teardownCalls };
}

async function writeMission(store: TowerStore, id: string, status: string): Promise<void> {
  await mkdir(store.paths.missions, { recursive: true });
  await writeFile(join(store.paths.missions, `${id}.json`), JSON.stringify({ id, status }), "utf8");
}

describe("Tower mode", () => {
  test("refuses foreign state through every mode entry point without writing", async () => {
    const { store, mode, teardownCalls } = await harness();
    await mkdir(store.paths.comms, { recursive: true });
    const content = JSON.stringify({ version: 1, mode: "branch", createdAt: "2026-01-01", roster: { agents: [] }, missions: [] });
    await writeFile(store.paths.state, content, "utf8");

    for (const result of [
      await mode.enable({ sessionID: "ses_owner" }),
      await mode.disable({ sessionID: "ses_owner" }),
      await mode.teardown({ sessionID: "ses_owner" }),
    ]) expect(result).toMatchObject({ ok: false, reason: "foreign-state" });
    await expect(mode.status()).rejects.toBeInstanceOf(ForeignTowerStateError);
    expect(teardownCalls).toEqual([]);
    expect(await readFile(store.paths.state, "utf8")).toBe(content);
    expect(await readdir(store.paths.comms)).toEqual(["state.json"]);
  });

  test("enable records mode, base, and owner", async () => {
    const { store, mode } = await harness();
    const result = await mode.enable({ sessionID: "ses_owner" });

    expect(result.ok).toBe(true);
    const state = await store.readState();
    expect(state?.mode).toBe("on");
    expect(state?.base).toBe("main");
    expect(state?.ownerSessionID).toBe("ses_owner");
    expect(state?.recoveredAt).toBeUndefined();
    expect(state?.roster["ses_owner"]).toMatchObject({ role: "tower", status: "active" });

    const log = await readFile(store.paths.log, "utf8");
    expect(log).toContain("mode-on");
  });

  test("enable refuses a detached checkout", async () => {
    const { store, mode } = await harness({ current: null });
    await store.updateState((state) => { state.mode = "off"; });
    const before = await readFile(store.paths.state, "utf8");

    const result = await mode.enable({ sessionID: "ses_owner" });

    expect(result).toMatchObject({ ok: false, reason: "base-not-local" });
    expect(await readFile(store.paths.state, "utf8")).toBe(before);
    const state = await store.readState();
    expect(state).toBeDefined();
    expect(state?.mode).toBe("off");
  });

  test("enable refuses a base that is not a local branch", async () => {
    const { mode } = await harness();
    const result = await mode.enable({ sessionID: "ses_owner", base: "origin/main" });

    expect(result).toMatchObject({ ok: false, reason: "base-not-local" });
  });

  test("a named base is refused while Tower is on", async () => {
    const { mode } = await harness();
    await mode.enable({ sessionID: "ses_owner" });

    const result = await mode.enable({ sessionID: "ses_owner", base: "main" });

    expect(result).toMatchObject({ ok: false, reason: "mode-on" });
  });

  test("on while Tower is already on keeps the recorded base", async () => {
    const { store, mode } = await harness({ current: "other", local: ["main", "other"] });
    await store.updateState((state) => {
      state.mode = "on";
      state.base = "main";
      state.ownerSessionID = "ses_a";
      state.roster["ses_a"] = { role: "tower", mission: null, status: "active" };
    });

    const result = await mode.enable({ sessionID: "ses_b" });

    expect(result.ok).toBe(true);
    const state = await store.readState();
    expect(state?.base).toBe("main");
    expect(state?.ownerSessionID).toBe("ses_b");
  });

  test("an active owner refuses takeover", async () => {    const { store, mode, active } = await harness();
    await mode.enable({ sessionID: "ses_a" });
    active.add("ses_a");

    const result = await mode.enable({ sessionID: "ses_b" });

    expect(result).toMatchObject({ ok: false, reason: "owner-busy" });
    expect((await store.readState())?.ownerSessionID).toBe("ses_a");
  });

  test("an idle or dead owner allows takeover and transfers the roster", async () => {
    const { store, mode } = await harness();
    await mode.enable({ sessionID: "ses_a" });

    const result = await mode.enable({ sessionID: "ses_b" });

    expect(result.ok).toBe(true);
    const state = await store.readState();
    expect(state?.ownerSessionID).toBe("ses_b");
    expect(state?.roster["ses_a"]).toMatchObject({ role: "tower", status: "released" });
    expect(state?.roster["ses_b"]).toMatchObject({ role: "tower", status: "active" });
  });

  test("off refuses while a worker is live", async () => {
    const { store, mode, active } = await harness();
    await mode.enable({ sessionID: "ses_owner" });
    await store.updateState((state) => {
      state.roster["ses_worker"] = { role: "worker", mission: "m1", status: "active" };
    });
    active.add("ses_worker");

    const result = await mode.disable({ sessionID: "ses_owner" });

    expect(result).toMatchObject({ ok: false, reason: "worker-live" });
    expect((await store.readState())?.mode).toBe("on");
  });

  test("off allows a dead worker whose roster entry is still active", async () => {
    const { store, mode } = await harness();
    await mode.enable({ sessionID: "ses_owner" });
    await store.updateState((state) => {
      state.roster["ses_worker"] = { role: "worker", mission: "m1", status: "active" };
    });
    await writeMission(store, "m1", "merged");

    const result = await mode.disable({ sessionID: "ses_owner" });

    expect(result.ok).toBe(true);
    expect((await store.readState())?.mode).toBe("off");
  });

  test("off refuses while a non-terminal mission exists", async () => {
    const { store, mode } = await harness();
    await mode.enable({ sessionID: "ses_owner" });
    await writeMission(store, "m1", "active");

    const result = await mode.disable({ sessionID: "ses_owner" });

    expect(result).toMatchObject({ ok: false, reason: "mission-open" });
    expect((await store.readState())?.mode).toBe("on");
  });

  test("off succeeds when workers are released and missions are terminal", async () => {
    const { store, mode } = await harness();
    await mode.enable({ sessionID: "ses_owner" });
    await store.updateState((state) => {
      state.roster["ses_worker"] = { role: "worker", mission: "m1", status: "released" };
    });
    await writeMission(store, "m1", "merged");

    const result = await mode.disable({ sessionID: "ses_owner" });

    expect(result.ok).toBe(true);
    const state = await store.readState();
    expect(state?.mode).toBe("off");
    expect(state?.ownerSessionID).toBeNull();
    expect(state?.missions).toContain("m1");
    expect(JSON.parse(await readFile(join(store.paths.missions, "m1.json"), "utf8"))).toEqual({ id: "m1", status: "merged" });
  });

  test("teardown delegates cleanup and keeps Tower mode on", async () => {
    const { store, mode, teardownCalls } = await harness();
    await mode.enable({ sessionID: "ses_owner" });

    const result = await mode.teardown({ sessionID: "ses_owner" });

    expect(result).toEqual({ ok: true, message: "removed 1 worktree" });
    expect(teardownCalls).toEqual(["teardown"]);
    expect((await store.readState())?.mode).toBe("on");
    expect(await readFile(store.paths.log, "utf8")).toContain("teardown");
  });

  test("teardown keeps a structured cleanup failure", async () => {
    const { mode } = await harness({
      teardown: async () => ({ ok: false, reason: "worktree-dirty", message: "dirty worktree" }),
    });
    await mode.enable({ sessionID: "ses_owner" });

    const result = await mode.teardown({ sessionID: "ses_owner" });

    expect(result).toMatchObject({ ok: false, reason: "worktree-dirty" });
  });

  test("teardown refuses a non-owner", async () => {
    const { mode, teardownCalls } = await harness();
    await mode.enable({ sessionID: "ses_owner" });

    const result = await mode.teardown({ sessionID: "ses_other" });

    expect(result).toMatchObject({ ok: false, reason: "not-owner" });
    expect(teardownCalls).toEqual([]);
  });

  test("status reports recovery when state.json is missing", async () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const { store, mode } = await harness({ now: () => now });
    await writeMission(store, "m1", "active");

    const status = await mode.status();

    expect(status.recoveredAt).toBe(new Date(now).toISOString());
    expect(status.mode).toBe("off");
    expect(status.missions.map((mission) => mission.id)).toEqual(["m1"]);
  });

  test("status reports inboxUnread only while unread inbox messages exist", async () => {
    const { store, mode } = await harness();
    await mode.enable({ sessionID: "ses_owner" });
    expect((await mode.status()).inboxUnread).toBeUndefined();
    await store.writeInbox({
      id: "msg-1",
      from: "ses_worker",
      fromRole: "worker",
      missionID: "m1",
      subject: "s",
      body: "b",
      sentAt: "2026-01-01T00:00:00.000Z",
      read: false,
    });
    await store.writeInbox({
      id: "msg-2",
      from: "ses_worker",
      fromRole: "worker",
      missionID: "m1",
      subject: "s2",
      body: "b2",
      sentAt: "2026-01-01T00:00:01.000Z",
      read: false,
    });
    expect((await mode.status()).inboxUnread).toBe(2);
    await store.markInboxRead("msg-1");
    expect((await mode.status()).inboxUnread).toBe(1);
    await store.markInboxRead("msg-2");
    expect((await mode.status()).inboxUnread).toBeUndefined();
  });

  test("status exposes runtimeWarning when versionWarning is configured", async () => {
    const warning = "OpenCode 2.7.0 is outside the tested 2.6.x range (tested with 2.6.3); Tower may misbehave.";
    const { mode } = await harness({ versionWarning: warning });

    const status = await mode.status();

    expect(status.runtimeWarning).toBe(warning);
  });

  test("status omits runtimeWarning when versionWarning is not configured", async () => {
    const { mode } = await harness();

    const status = await mode.status();

    expect("runtimeWarning" in status).toBe(false);
  });

  test("status reports death warnings for workers and reviewers with diedAt unless the mission is terminal", async () => {
    const { store, mode } = await harness();
    await mode.enable({ sessionID: "ses_owner" });
    await writeMission(store, "m1", "active");
    await writeMission(store, "m2", "completed");
    await writeMission(store, "m3", "merged");
    await writeMission(store, "m4", "paused");
    await store.updateState((state) => {
      state.roster["ses_worker"] = {
        role: "worker",
        mission: "m1",
        status: "released",
        diedAt: "2026-01-01T00:00:00.000Z",
        deathStatus: "failed",
        deathReason: "boom",
      };
      state.roster["ses_reviewer"] = {
        role: "reviewer",
        mission: "m2",
        status: "active",
        diedAt: "2026-01-01T00:01:00.000Z",
        deathStatus: "interrupted",
      };
      state.roster["ses_terminal"] = {
        role: "worker",
        mission: "m3",
        status: "released",
        diedAt: "2026-01-01T00:02:00.000Z",
      };
      state.roster["ses_paused"] = {
        role: "worker",
        mission: "m4",
        status: "released",
        diedAt: "2026-01-01T00:03:00.000Z",
        deathStatus: "failed",
      };
      state.roster["ses_orphan"] = {
        role: "worker",
        mission: "missing",
        status: "released",
        diedAt: "2026-01-01T00:04:00.000Z",
        deathStatus: "failed",
      };
      state.roster["ses_plain"] = { role: "worker", mission: "m4", status: "active" };
    });

    const status = await mode.status();

    expect(status.deathWarnings).toHaveLength(4);
    expect(status.deathWarnings?.[0]).toContain("worker");
    expect(status.deathWarnings?.[0]).toContain("ses_worker");
    expect(status.deathWarnings?.[0]).toContain("m1");
    expect(status.deathWarnings?.[0]).toContain("failed");
    expect(status.deathWarnings?.[0]).toContain("2026-01-01T00:00:00.000Z");
    expect(status.deathWarnings?.[0]).toContain("boom");
    expect(status.deathWarnings?.[1]).toContain("reviewer");
    expect(status.deathWarnings?.[1]).toContain("(no detail)");
    expect(status.deathWarnings?.some((line) => line.includes("ses_terminal"))).toBe(false);
    expect(status.deathWarnings?.some((line) => line.includes("ses_paused"))).toBe(true);
    expect(status.deathWarnings?.some((line) => line.includes("ses_orphan"))).toBe(true);
  });

  test("status caps death warnings at 10 and omits the field when empty", async () => {
    const { store, mode } = await harness();
    await mode.enable({ sessionID: "ses_owner" });
    expect("deathWarnings" in (await mode.status())).toBe(false);
    await store.updateState((state) => {
      for (let index = 0; index < 12; index += 1) {
        state.roster[`ses_dead_${index}`] = {
          role: "worker",
          mission: `m${index}`,
          status: "active",
          diedAt: "2026-01-01T00:00:00.000Z",
          deathStatus: "failed",
        };
      }
    });

    const status = await mode.status();

    expect(status.deathWarnings).toHaveLength(10);
  });
});
