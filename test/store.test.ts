import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shouldRetryLockOpen, TowerStore } from "../src/store";

const dirs: string[] = [];

function errnoError(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tower-store-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("TowerStore", () => {
  test("writes state atomically and preserves unknown fields", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);

    await store.updateState((state) => {
      state.mode = "on";
      state.base = "main";
      state.ownerSessionID = "ses_owner";
      (state as Record<string, unknown>).custom = { keep: true };
    });

    const state = await store.readState();
    expect(state?.mode).toBe("on");
    expect(state?.base).toBe("main");
    expect((state as Record<string, unknown> | undefined)?.custom).toEqual({ keep: true });

    const entries = await readdir(store.paths.comms);
    expect(entries.filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  test("serializes concurrent updates under the lock", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await store.updateState((state) => {
      (state as Record<string, unknown>).counter = 0;
    });

    await Promise.all(
      Array.from({ length: 8 }, () =>
        store.updateState((state) => {
          const record = state as Record<string, unknown>;
          record.counter = (record.counter as number) + 1;
        }),
      ),
    );

    const state = await store.readState();
    expect((state as Record<string, unknown>).counter).toBe(8);
  });

  test("recovers an index from mission files when state.json is missing", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await mkdir(store.paths.missions, { recursive: true });
    await writeFile(
      join(store.paths.missions, "m1.json"),
      JSON.stringify({ id: "m1", status: "active" }),
      "utf8",
    );

    const state = await store.readState();
    expect(state?.recoveredAt).toBeTruthy();
    expect(state?.mode).toBe("off");
    expect(state?.missions).toContain("m1");
  });

  test("transaction writes mission and review files and indexes them", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);

    await store.transaction(async (tx) => {
      await tx.writeMission({ id: "m1", status: "planned", title: "alpha" });
      await tx.writeReview({
        missionID: "m1",
        tip: "abc123",
        status: "clean",
        merge: "merge",
        reviewerSessionID: "ses_reviewer",
        round: 1,
        findings: [],
      });
    }, { type: "test-transaction" });

    expect(await store.readMission("m1")).toMatchObject({ id: "m1", status: "planned" });
    expect(await store.readReview("m1")).toMatchObject({ status: "clean", tip: "abc123" });

    const state = await store.readState();
    expect(state?.missions).toContain("m1");
    expect(state?.reviews["m1"]).toMatchObject({ tip: "abc123", status: "clean" });
  });

  test("recovers from corrupt state.json by backing it up", async () => {
    const dir = await tempDir();
    let tick = 0;
    const store = new TowerStore(dir, { now: () => Date.UTC(2026, 0, 1, 0, 0, tick++) });
    await mkdir(store.paths.missions, { recursive: true });
    await writeFile(
      join(store.paths.missions, "m1.json"),
      JSON.stringify({ id: "m1", status: "active" }),
      "utf8",
    );
    const corrupt = "{not json";
    await writeFile(store.paths.state, corrupt, "utf8");

    const state = await store.readState();
    expect(state?.mode).toBe("off");
    expect(state?.recoveredAt).toBeTruthy();
    expect(state?.recoveredFrom).toBe("corrupt");
    expect(state?.missions).toEqual(["m1"]);
    const backupName = state?.recoveredBackup as string | undefined;
    expect(backupName).toMatch(/^state\.json\.corrupt-/);
    expect(await readFile(join(store.paths.comms, backupName!), "utf8")).toBe(corrupt);
    await expect(stat(store.paths.state)).rejects.toThrow();
    expect(await readFile(store.paths.log, "utf8")).toContain("state-corrupt");
  });

  for (const [label, content] of [
    ["array", "[]"],
    ["null", "null"],
    ["invalid mode", JSON.stringify({ version: 1, mode: "maybe", missions: [], roster: {}, reviews: {} })],
    ["invalid missions", JSON.stringify({ version: 1, mode: "off", missions: {}, roster: {}, reviews: {} })],
    ["invalid roster", JSON.stringify({ version: 1, mode: "off", missions: [], roster: [], reviews: {} })],
  ] as const) {
    test(`treats an invalid state shape (${label}) as corrupt`, async () => {
      const dir = await tempDir();
      const store = new TowerStore(dir);
      await mkdir(store.paths.comms, { recursive: true });
      await writeFile(store.paths.state, content, "utf8");

      const state = await store.readState();
      expect(state).toMatchObject({ mode: "off", recoveredFrom: "corrupt", missions: [] });
      expect(state?.recoveredAt).toBeTruthy();
      expect(state?.recoveredBackup).toMatch(/^state\.json\.corrupt-/);
      expect(await readFile(join(store.paths.comms, state!.recoveredBackup as string), "utf8")).toBe(content);
      await expect(stat(store.paths.state)).rejects.toThrow();
    });
  }

  test("keeps one corrupt state backup per timestamp collision", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, { now: () => Date.UTC(2026, 0, 1, 0, 0, 0) });
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.state, "first{", "utf8");
    const first = await store.readState();
    await writeFile(store.paths.state, "second{", "utf8");
    const second = await store.readState();

    expect(first?.recoveredBackup).toBeTruthy();
    expect(second?.recoveredBackup).toBeTruthy();
    expect(second?.recoveredBackup).not.toBe(first?.recoveredBackup);
    expect(await readFile(join(store.paths.comms, first!.recoveredBackup as string), "utf8")).toBe("first{");
    expect(await readFile(join(store.paths.comms, second!.recoveredBackup as string), "utf8")).toBe("second{");
  });

  test("skips and backs up corrupt mission files", async () => {
    const dir = await tempDir();
    let tick = 0;
    const store = new TowerStore(dir, { now: () => Date.UTC(2026, 0, 1, 0, 0, tick++) });
    await mkdir(store.paths.missions, { recursive: true });
    await writeFile(
      join(store.paths.missions, "good.json"),
      JSON.stringify({ id: "good", status: "active" }),
      "utf8",
    );
    await writeFile(join(store.paths.missions, "bad.json"), "{broken", "utf8");
    await writeFile(join(store.paths.missions, "shape.json"), JSON.stringify({ id: 7, status: "active" }), "utf8");
    await writeFile(join(store.paths.missions, "list.json"), "[]", "utf8");

    const missions = await store.listMissions();
    expect(missions.map((mission) => mission.id)).toEqual(["good"]);
    const entries = await readdir(store.paths.missions);
    expect(entries.filter((name) => name.endsWith(".json"))).toEqual(["good.json"]);
    for (const name of ["bad.json", "shape.json", "list.json"]) {
      expect(entries.some((entry) => entry.startsWith(`${name}.corrupt-`))).toBe(true);
    }
  });

  test("readMission and readReview return undefined for corrupt files and back them up", async () => {
    const dir = await tempDir();
    let tick = 0;
    const store = new TowerStore(dir, { now: () => Date.UTC(2026, 0, 1, 0, 0, tick++) });
    await mkdir(store.paths.missions, { recursive: true });
    await mkdir(store.paths.reviews, { recursive: true });
    await writeFile(
      join(store.paths.missions, "m1.json"),
      JSON.stringify({ id: "m1", status: "active" }),
      "utf8",
    );
    await writeFile(join(store.paths.missions, "m2.json"), "not json", "utf8");
    await writeFile(
      join(store.paths.reviews, "r1.json"),
      JSON.stringify({ missionID: "r1", status: "clean" }),
      "utf8",
    );
    await writeFile(join(store.paths.reviews, "r2.json"), "[]", "utf8");

    expect(await store.readMission("m2")).toBeUndefined();
    expect(await store.readMission("m1")).toMatchObject({ id: "m1" });
    expect(await store.readReview("r2")).toBeUndefined();
    expect(await store.readReview("r1")).toMatchObject({ status: "clean" });

    const missionEntries = await readdir(store.paths.missions);
    expect(missionEntries).not.toContain("m2.json");
    expect(missionEntries.some((name) => name.startsWith("m2.json.corrupt-"))).toBe(true);
    const reviewEntries = await readdir(store.paths.reviews);
    expect(reviewEntries).not.toContain("r2.json");
    expect(reviewEntries.some((name) => name.startsWith("r2.json.corrupt-"))).toBe(true);
  });

  test("transaction reads tolerate corrupt mission and review files", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await mkdir(store.paths.missions, { recursive: true });
    await mkdir(store.paths.reviews, { recursive: true });
    await writeFile(join(store.paths.missions, "m1.json"), "not json", "utf8");
    await writeFile(join(store.paths.reviews, "m1.json"), "not json", "utf8");

    const seen = await store.transaction(async (tx) => ({
      mission: await tx.readMission("m1"),
      review: await tx.readReview("m1"),
    }));
    expect(seen).toEqual({ mission: undefined, review: undefined });
    const missionEntries = await readdir(store.paths.missions);
    expect(missionEntries.some((name) => name.startsWith("m1.json.corrupt-"))).toBe(true);
    const reviewEntries = await readdir(store.paths.reviews);
    expect(reviewEntries.some((name) => name.startsWith("m1.json.corrupt-"))).toBe(true);
  });

  test("reclaims a lock whose pid is dead without waiting for staleLockMs", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, { isPidAlive: () => false, staleLockMs: 60_000, lockTimeoutMs: 1_000 });
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.lock, JSON.stringify({ pid: 999_999, at: Date.now() }), "utf8");

    const started = Date.now();
    await store.updateState((state) => {
      state.mode = "on";
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect((await store.readState())?.mode).toBe("on");
    await expect(stat(store.paths.lock)).rejects.toThrow();
  });

  test("does not reclaim a lock held by a live pid even when mtime is stale", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, {
      isPidAlive: () => true,
      staleLockMs: 1_000,
      lockTimeoutMs: 60,
    });
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.lock, JSON.stringify({ pid: 424_242, at: 0 }), "utf8");
    const old = new Date(Date.now() - 120_000);
    await utimes(store.paths.lock, old, old);

    await expect(store.appendLog({ type: "blocked" })).rejects.toThrow(/tower-lock-timeout/);
    expect(JSON.parse(await readFile(store.paths.lock, "utf8"))).toMatchObject({ pid: 424_242 });
    expect(await readFile(store.paths.log, "utf8").catch(() => "")).toBe("");
  });

  test("treats the current process pid as a live lock holder", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, {
      isPidAlive: () => false,
      staleLockMs: 1_000,
      lockTimeoutMs: 60,
    });
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.lock, JSON.stringify({ pid: process.pid, at: 0 }), "utf8");
    const old = new Date(Date.now() - 120_000);
    await utimes(store.paths.lock, old, old);

    await expect(store.appendLog({ type: "blocked" })).rejects.toThrow(/tower-lock-timeout/);
    expect(await stat(store.paths.lock)).toBeTruthy();
  });

  test("falls back to mtime staleness for an unparseable lock file", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, { staleLockMs: 1_000, lockTimeoutMs: 60 });
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.lock, "not json", "utf8");
    const old = new Date(Date.now() - 120_000);
    await utimes(store.paths.lock, old, old);

    await store.appendLog({ type: "reclaimed" });
    expect(await readFile(store.paths.log, "utf8")).toContain("reclaimed");
    await expect(stat(store.paths.lock)).rejects.toThrow();
  });

  test("waits on a fresh unparseable lock file until the timeout", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, { staleLockMs: 60_000, lockTimeoutMs: 60 });
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.lock, "not json", "utf8");

    await expect(store.appendLog({ type: "blocked" })).rejects.toThrow(/tower-lock-timeout/);
    expect(await readFile(store.paths.lock, "utf8")).toBe("not json");
  });

  test("retries transient Windows lock-open errors at most four attempts", () => {
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      expect(shouldRetryLockOpen(errnoError(code), "win32", 0)).toBe(true);
      expect(shouldRetryLockOpen(errnoError(code), "win32", 2)).toBe(true);
      expect(shouldRetryLockOpen(errnoError(code), "win32", 3)).toBe(false);
      expect(shouldRetryLockOpen(errnoError(code), "linux", 0)).toBe(false);
    }
    expect(shouldRetryLockOpen(errnoError("EEXIST"), "win32", 0)).toBe(false);
    expect(shouldRetryLockOpen(errnoError("ENOENT"), "win32", 0)).toBe(false);
    expect(shouldRetryLockOpen(new Error("plain"), "win32", 0)).toBe(false);
  });

  test("retries transient Windows lock opens and succeeds on the fourth attempt", async () => {
    const dir = await tempDir();
    let calls = 0;
    const store = new TowerStore(dir, {
      platform: "win32",
      lockTimeoutMs: 500,
      openLockFile: async (path, flags) => {
        calls += 1;
        if (calls < 4) throw errnoError("EPERM");
        return open(path, flags);
      },
    });

    await store.appendLog({ type: "retried" });
    expect(calls).toBe(4);
    expect(await readFile(store.paths.log, "utf8")).toContain("retried");
    await expect(stat(store.paths.lock)).rejects.toThrow();
  });

  test("throws the last error after four failed transient Windows lock opens", async () => {
    const dir = await tempDir();
    let calls = 0;
    const store = new TowerStore(dir, {
      platform: "win32",
      lockTimeoutMs: 20,
      openLockFile: async () => {
        calls += 1;
        throw errnoError("EPERM");
      },
    });

    let caught: unknown;
    try {
      await store.appendLog({ type: "blocked" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "EPERM" });
    expect(calls).toBe(4);
  });

  test("does not retry transient lock-open errors on non-Windows platforms", async () => {
    const dir = await tempDir();
    let calls = 0;
    const store = new TowerStore(dir, {
      platform: "linux",
      lockTimeoutMs: 500,
      openLockFile: async () => {
        calls += 1;
        throw errnoError("EPERM");
      },
    });

    let caught: unknown;
    try {
      await store.appendLog({ type: "blocked" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "EPERM" });
    expect(calls).toBe(1);
  });
});
