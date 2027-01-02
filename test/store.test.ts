import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shouldRetryLockOpen, TowerStore, type InboxMessage, type StoredFinding } from "../src/store";
import { ForeignTowerStateError, isForeignTowerStateError } from "../src/foreign-state";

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
  test("refuses Kimi state without changing the directory", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await mkdir(store.paths.comms, { recursive: true });
    const content = JSON.stringify({ version: 1, base: "main", mode: "branch", createdAt: "2026-01-01", roster: { agents: [] }, missions: [{ id: "M1", title: "x" }] });
    await writeFile(store.paths.state, content, "utf8");
    const before = (await readdir(store.paths.comms)).sort();

    for (const run of [
      () => store.readState(),
      () => store.updateState(() => undefined),
      () => store.transaction(() => undefined),
      () => store.appendLog({ type: "foreign-test" }),
    ]) {
      const error = await run().catch((cause: unknown) => cause);
      expect(isForeignTowerStateError(error)).toBe(true);
      expect(error).toBeInstanceOf(ForeignTowerStateError);
      expect(error instanceof Error ? error.message : "").toContain('mode="branch"');
    }
    expect(await readFile(store.paths.state, "utf8")).toBe(content);
    expect((await readdir(store.paths.comms)).sort()).toEqual(before);
  });

  for (const [label, fields] of [
    ["mode branch", { mode: "branch" }],
    ["mode pr", { mode: "pr" }],
    ["roster agents", { roster: { agents: [] } }],
    ["mission objects", { missions: [{ id: "M1", title: "x" }] }],
    ["sessionId", { sessionId: null }],
    ["createdAt", { createdAt: "2026-01-01" }],
    ["inboxAckIds", { inboxAckIds: [] }],
  ] as const) {
    test(`refuses Kimi state identified by ${label} on every store entry point`, async () => {
      const dir = await tempDir();
      const store = new TowerStore(dir);
      await mkdir(store.paths.comms, { recursive: true });
      const content = JSON.stringify({ version: 1, ...fields });
      await writeFile(store.paths.state, content, "utf8");
      const before = (await readdir(store.paths.comms)).sort();

      for (const run of [
        () => store.readState(),
        () => store.updateState(() => undefined),
        () => store.transaction(() => undefined),
      ]) {
        const error = await run().catch((cause: unknown) => cause);
        expect(isForeignTowerStateError(error)).toBe(true);
        expect(error instanceof Error ? error.message : "").toContain("Kimi Code Tower");
      }
      expect(await readFile(store.paths.state, "utf8")).toBe(content);
      expect((await readdir(store.paths.comms)).sort()).toEqual(before);
    });
  }

  for (const [label, markers] of [
    ["legacy top-level files", ["MISSIONS.md", "log/activity.log", "state.json.lock"]],
    ["mission markdown", ["missions/M1-x.md"]],
    ["review markdown", ["reviews/review-feat-x-r1.md"]],
    ["inbox markdown", ["inbox/a.md"]],
    ["finding markdown", ["findings/f.md"]],
  ] as const) {
    test(`refuses missing state with only Kimi ${label}`, async () => {
      const dir = await tempDir();
      const store = new TowerStore(dir);
      for (const marker of markers) {
        const path = join(store.paths.comms, marker);
        await mkdir(join(path, ".."), { recursive: true });
        await writeFile(path, "kimi", "utf8");
      }
      const before = (await readdir(store.paths.comms)).sort();

      for (const run of [
        () => store.readState(),
        () => store.updateState(() => undefined),
        () => store.transaction(() => undefined),
      ]) {
        const error = await run().catch((cause: unknown) => cause);
        expect(isForeignTowerStateError(error)).toBe(true);
      }
      expect((await readdir(store.paths.comms)).sort()).toEqual(before);
      await expect(stat(store.paths.state)).rejects.toThrow();
      await expect(stat(store.paths.log)).rejects.toThrow();
      await expect(stat(store.paths.lock)).rejects.toThrow();
    });
  }

  test("refuses corrupt state in a Kimi-only directory without backing it up", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(join(store.paths.comms, "MISSIONS.md"), "kimi", "utf8");
    await writeFile(store.paths.state, "{broken", "utf8");

    for (const run of [
      () => store.readState(),
      () => store.updateState(() => undefined),
      () => store.transaction(() => undefined),
    ]) {
      expect(isForeignTowerStateError(await run().catch((error: unknown) => error))).toBe(true);
    }
    expect(await readFile(store.paths.state, "utf8")).toBe("{broken");
    expect((await readdir(store.paths.comms)).sort()).toEqual(["MISSIONS.md", "state.json"]);
  });

  test("refuses a Kimi worktrees marker when state is missing", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await mkdir(store.paths.comms, { recursive: true });
    await mkdir(join(dir, ".tower", "worktrees", "wt-1"), { recursive: true });

    expect(isForeignTowerStateError(await store.readState().catch((error: unknown) => error))).toBe(true);
    expect(await readdir(store.paths.comms)).toEqual([]);
  });

  for (const evidence of ["log.jsonl", "missions/M1.json"]) {
    test(`keeps existing missing recovery with our ${evidence} and a Kimi marker`, async () => {
      const dir = await tempDir();
      const store = new TowerStore(dir);
      for (const path of [evidence, "MISSIONS.md"]) {
        const target = join(store.paths.comms, path);
        await mkdir(join(target, ".."), { recursive: true });
        await writeFile(target, path.endsWith(".json") ? JSON.stringify({ id: "M1", status: "active" }) : "", "utf8");
      }

      expect(await store.readState()).toMatchObject({ mode: "off", recoveredAt: expect.any(String) });
    });
  }

  test("keeps existing corrupt backup with our evidence and a Kimi marker", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.log, "", "utf8");
    await writeFile(join(store.paths.comms, "MISSIONS.md"), "kimi", "utf8");
    await writeFile(store.paths.state, "{broken", "utf8");

    expect(await store.readState()).toMatchObject({ mode: "off", recoveredFrom: "corrupt" });
    expect((await readdir(store.paths.comms)).some((name) => name.startsWith("state.json.corrupt-"))).toBe(true);
  });

  for (const state of [{ version: 1 }, { mode: "off" }]) {
    test(`checks Kimi directory markers even when state.json parses as ${JSON.stringify(state)}`, async () => {
      const dir = await tempDir();
      const store = new TowerStore(dir);
      await mkdir(store.paths.comms, { recursive: true });
      const content = JSON.stringify(state);
      await writeFile(store.paths.state, content, "utf8");
      await writeFile(join(store.paths.comms, "MISSIONS.md"), "kimi", "utf8");

      for (const run of [
        () => store.readState(),
        () => store.updateState(() => undefined),
        () => store.transaction(() => undefined),
        () => store.appendLog({ type: "foreign-test" }),
        () => store.writeInbox({ id: "a", from: "a", fromRole: "worker", subject: "x", body: "x", sentAt: "2026-01-01", read: false }),
        () => store.writeFinding({ id: "f", type: "bug", title: "x", details: "x", from: "a", fromRole: "worker", createdAt: "2026-01-01" }),
        () => store.archiveReview({ missionID: "M1", tip: "x", status: "clean", merge: "merge", reviewerSessionID: null, round: 1, findings: [] }),
        () => store.markInboxRead("a"),
      ]) {
        const error = await run().catch((cause: unknown) => cause);
        expect(isForeignTowerStateError(error)).toBe(true);
        expect(await readFile(store.paths.state, "utf8")).toBe(content);
        expect((await readdir(store.paths.comms)).sort()).toEqual(["MISSIONS.md", "state.json"]);
      }
    });
  }

  test("refuses a Kimi worktrees marker without creating .tower/comms", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await mkdir(join(dir, ".tower", "worktrees", "wt-1"), { recursive: true });

    for (const run of [
      () => store.readState(),
      () => store.updateState(() => undefined),
      () => store.transaction(() => undefined),
    ]) {
      const error = await run().catch((cause: unknown) => cause);
      expect(isForeignTowerStateError(error)).toBe(true);
      expect(error).toBeInstanceOf(ForeignTowerStateError);
      expect(error instanceof Error ? error.message : "").toContain(".tower/worktrees");
      expect(error instanceof Error ? error.message : "").toContain("Move .tower/comms (and .tower/worktrees");
    }
    await expect(stat(store.paths.comms)).rejects.toThrow();
  });

  for (const withState of [true, false]) {
    test(`public read/list helpers refuse a Kimi directory (${withState ? "Kimi state" : "markers only"}) without touching files`, async () => {
      const dir = await tempDir();
      const store = new TowerStore(dir);
      await mkdir(store.paths.missions, { recursive: true });
      await mkdir(store.paths.reviews, { recursive: true });
      await mkdir(store.paths.reviewHistory, { recursive: true });
      await mkdir(store.paths.inbox, { recursive: true });
      await mkdir(store.paths.findings, { recursive: true });
      await writeFile(join(store.paths.comms, "MISSIONS.md"), "kimi", "utf8");
      if (withState) {
        await writeFile(store.paths.state, JSON.stringify({ mode: "branch", roster: { agents: [] }, missions: [] }), "utf8");
      }
      const files = [
        join(store.paths.missions, "M1.json"),
        join(store.paths.reviews, "M1.json"),
        join(store.paths.reviewHistory, "M1-r1.json"),
        join(store.paths.inbox, "a.json"),
        join(store.paths.findings, "f.json"),
      ];
      if (withState) for (const file of files) await writeFile(file, "{broken", "utf8");
      const before = (await readdir(store.paths.comms)).sort();

      for (const run of [
        () => store.listMissions(),
        () => store.readMission("M1"),
        () => store.readReview("M1"),
        () => store.listReviewHistory("M1"),
        () => store.listInbox(),
        () => store.listFindings(),
      ]) {
        expect(isForeignTowerStateError(await run().catch((error: unknown) => error))).toBe(true);
      }
      if (withState) {
        for (const file of files) expect(await readFile(file, "utf8")).toBe("{broken");
        expect((await readdir(store.paths.reviewHistory)).sort()).toEqual(["M1-r1.json"]);
      }
      expect((await readdir(store.paths.comms)).sort()).toEqual(before);
    });
  }

  test("review history JSON counts as our evidence for directory heuristics", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await mkdir(store.paths.reviewHistory, { recursive: true });
    await writeFile(join(store.paths.comms, "MISSIONS.md"), "kimi", "utf8");
    await writeFile(join(store.paths.reviewHistory, "M1-r1.json"), "{}", "utf8");

    expect(await store.readState()).toMatchObject({ mode: "off", recoveredAt: expect.any(String) });
  });

  test("valid state with our evidence and a Kimi marker remains ours", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await store.updateState((state) => { state.mode = "on"; });
    await writeFile(store.paths.log, "", "utf8");
    await writeFile(join(store.paths.comms, "MISSIONS.md"), "kimi", "utf8");

    expect((await store.readState())?.mode).toBe("on");
    await store.updateState((state) => { state.base = "main"; });
    expect((await store.readState())?.base).toBe("main");
  });

  test("valid-shape state with Kimi evidence is refused without writes", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await mkdir(store.paths.comms, { recursive: true });
    const content = JSON.stringify({
      version: 1, mode: "off", createdAt: "2026-01-01", roster: { agents: [] }, missions: [], reviews: {},
    });
    await writeFile(store.paths.state, content, "utf8");

    for (const run of [() => store.readState(), () => store.updateState(() => undefined)]) {
      const error = await run().catch((cause: unknown) => cause);
      expect(isForeignTowerStateError(error)).toBe(true);
      expect(error instanceof Error ? error.message : "").toContain("createdAt");
    }
    expect(await readFile(store.paths.state, "utf8")).toBe(content);
    expect((await readdir(store.paths.comms)).sort()).toEqual(["state.json"]);
  });

  test("Kimi-shaped state is refused even when our evidence exists", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.log, "", "utf8");
    await writeFile(store.paths.state, JSON.stringify({ mode: "branch" }), "utf8");

    expect(isForeignTowerStateError(await store.readState().catch((error: unknown) => error))).toBe(true);
    expect((await readdir(store.paths.comms)).sort()).toEqual(["log.jsonl", "state.json"]);
  });

  test("preserves unknown fields on write and leaves only the committed state file", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);

    await store.updateState((state) => {
      state.mode = "on";
      state.base = "main";
      state.ownerSessionID = "ses_owner";
      (state as Record<string, unknown>).custom = { keep: true };
    });

    const expected = {
      version: 1 as const,
      base: "main",
      ownerSessionID: "ses_owner",
      mode: "on" as const,
      missions: [],
      roster: {},
      reviews: {},
      custom: { keep: true },
    };
    expect(await store.readState()).toEqual(expected);
    expect(JSON.parse(await readFile(store.paths.state, "utf8"))).toEqual(expected);
    expect((await readdir(store.paths.comms)).sort()).toEqual(["state.json"]);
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
    expect(state?.recoveredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Number.isFinite(Date.parse(state!.recoveredAt!))).toBe(true);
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
    const store = new TowerStore(dir, { now: () => Date.UTC(2026, 0, 1) });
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
    expect(state?.recoveredAt).toBe(new Date(Date.UTC(2026, 0, 1)).toISOString());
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
      expect(state?.recoveredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(Number.isFinite(Date.parse(state!.recoveredAt!))).toBe(true);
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
    const expected: Record<string, string> = {
      "bad.json": "{broken",
      "shape.json": JSON.stringify({ id: 7, status: "active" }),
      "list.json": "[]",
    };
    for (const [name, content] of Object.entries(expected)) {
      const backupName = entries.find((entry) => entry.startsWith(`${name}.corrupt-`));
      expect(backupName).toBeTruthy();
      expect(await readFile(join(store.paths.missions, backupName!), "utf8")).toBe(content);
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
    const missionBackup = missionEntries.find((name) => name.startsWith("m2.json.corrupt-"));
    expect(missionBackup).toBeTruthy();
    expect(await readFile(join(store.paths.missions, missionBackup!), "utf8")).toBe("not json");
    const reviewEntries = await readdir(store.paths.reviews);
    expect(reviewEntries).not.toContain("r2.json");
    const reviewBackup = reviewEntries.find((name) => name.startsWith("r2.json.corrupt-"));
    expect(reviewBackup).toBeTruthy();
    expect(await readFile(join(store.paths.reviews, reviewBackup!), "utf8")).toBe("[]");
  });

  test("readReview rejects and backs up invalid review shapes", async () => {
    const dir = await tempDir();
    let tick = 0;
    const store = new TowerStore(dir, { now: () => Date.UTC(2026, 0, 1, 0, 0, tick++) });
    await mkdir(store.paths.reviews, { recursive: true });
    const cases: Array<[string, string]> = [
      ["missing-status", "{}"],
      ["bad-status", JSON.stringify({ status: 7 })],
      ["bad-mission-id", JSON.stringify({ status: "clean", missionID: 7 })],
      ["bad-findings", JSON.stringify({ status: "clean", findings: "oops" })],
      ["invalid-finding-element", JSON.stringify({ status: "clean", round: 1, findings: [null] })],
      ["bad-round", JSON.stringify({ status: "clean", round: 0, findings: [] })],
      ["fractional-round", JSON.stringify({ status: "clean", round: 1.5, findings: [] })],
    ];
    for (const [id, content] of cases) {
      await writeFile(join(store.paths.reviews, `${id}.json`), content, "utf8");
      expect(await store.readReview(id)).toBeUndefined();
      const entries = await readdir(store.paths.reviews);
      expect(entries).not.toContain(`${id}.json`);
      const backupName = entries.find((entry) => entry.startsWith(`${id}.json.corrupt-`));
      expect(backupName).toBeTruthy();
      expect(await readFile(join(store.paths.reviews, backupName!), "utf8")).toBe(content);
    }
  });

  test("archiveReview stores one file per round and listReviewHistory returns rounds ascending", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    const baseReview = {
      missionID: "m1",
      tip: "tip-1",
      status: "hold" as const,
      merge: "hold" as const,
      reviewerSessionID: "ses_r",
      round: 1,
      findings: ["missing test"],
    };
    await store.archiveReview(baseReview);
    await store.archiveReview({
      ...baseReview,
      round: 2,
      status: "clean",
      merge: "merge",
      tip: "tip-2",
      findings: [],
    });
    await store.archiveReview({ ...baseReview, findings: ["updated"] });

    expect((await readdir(store.paths.reviewHistory)).sort()).toEqual(["m1-r1.json", "m1-r2.json"]);
    const history = await store.listReviewHistory("m1");
    expect(history.map((review) => review.round)).toEqual([1, 2]);
    expect(history[0]?.findings).toEqual(["updated"]);
    expect(history[1]?.status).toBe("clean");
    expect(await store.readReview("m1")).toBeUndefined();
    expect(await store.listReviewHistory("other")).toEqual([]);
  });

  test("listReviewHistory skips corrupt history files without throwing", async () => {
    const dir = await tempDir();
    let tick = 0;
    const store = new TowerStore(dir, { now: () => Date.UTC(2026, 0, 1, 0, 0, tick++) });
    await store.archiveReview({
      missionID: "m1",
      tip: "tip-1",
      status: "clean",
      merge: "merge",
      reviewerSessionID: "ses_r",
      round: 1,
      findings: [],
    });
    await mkdir(store.paths.reviewHistory, { recursive: true });
    await writeFile(join(store.paths.reviewHistory, "m1-r2.json"), "{broken", "utf8");
    await writeFile(join(store.paths.reviewHistory, "m1-r3.json"), JSON.stringify({ status: 7 }), "utf8");
    await writeFile(join(store.paths.reviewHistory, "m1-rx.json"), "{}", "utf8");
    await writeFile(
      join(store.paths.reviewHistory, "m1-r4.json"),
      JSON.stringify({ missionID: "m2", status: "clean", round: 4, findings: [] }),
      "utf8",
    );

    const history = await store.listReviewHistory("m1");
    expect(history.map((review) => review.round)).toEqual([1]);
    expect(await store.listReviewHistory("m2")).toEqual([]);
  });

  test("listReviewHistory skips invalid finding elements and mismatched round files", async () => {
    const dir = await tempDir();
    let tick = 0;
    const store = new TowerStore(dir, { now: () => Date.UTC(2026, 0, 1, 0, 0, tick++) });
    await mkdir(store.paths.reviewHistory, { recursive: true });
    const base = {
      missionID: "m1",
      tip: "tip-1",
      status: "clean",
      merge: "merge",
      reviewerSessionID: "ses_r",
      findings: ["ok"],
    };
    await writeFile(
      join(store.paths.reviewHistory, "m1-r1.json"),
      JSON.stringify({ ...base, round: 1 }),
      "utf8",
    );
    await writeFile(
      join(store.paths.reviewHistory, "m1-r2.json"),
      JSON.stringify({ ...base, round: 2, findings: [null] }),
      "utf8",
    );
    await writeFile(
      join(store.paths.reviewHistory, "m1-r4.json"),
      JSON.stringify({ ...base, round: 3 }),
      "utf8",
    );
    await writeFile(
      join(store.paths.reviewHistory, "m1-r5.json"),
      JSON.stringify({ ...base, round: 5, findings: [{ type: "bug" }] }),
      "utf8",
    );

    const history = await store.listReviewHistory("m1");
    expect(history.map((review) => review.round)).toEqual([1]);
    const entries = await readdir(store.paths.reviewHistory);
    for (const skipped of ["m1-r2.json", "m1-r4.json", "m1-r5.json"]) {
      expect(entries).not.toContain(skipped);
      expect(entries.some((name) => name.startsWith(`${skipped}.corrupt-`))).toBe(true);
    }
  });

  test("writeInbox, listInbox, and markInboxRead round-trip and skip corrupt entries", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    const first: InboxMessage = {
      id: "m-1",
      from: "ses_worker",
      fromRole: "worker",
      missionID: "m1",
      subject: "first",
      body: "body one",
      sentAt: "2026-01-01T00:00:02.000Z",
      read: false,
    };
    const second: InboxMessage = {
      id: "m-2",
      from: "ses_tower",
      fromRole: "tower",
      subject: "second",
      body: "body two",
      sentAt: "2026-01-01T00:00:01.000Z",
      read: false,
    };
    await store.writeInbox(first);
    await store.writeInbox(second);
    await mkdir(store.paths.inbox, { recursive: true });
    await writeFile(join(store.paths.inbox, "corrupt.json"), "{broken", "utf8");
    await writeFile(join(store.paths.inbox, "bad.json"), JSON.stringify({ id: "bad" }), "utf8");

    const inbox = await store.listInbox();
    expect(inbox.map((message) => message.id)).toEqual(["m-2", "m-1"]);
    expect(await store.markInboxRead("m-1")).toBe(true);
    expect((await store.listInbox()).find((message) => message.id === "m-1")?.read).toBe(true);
    expect(await store.markInboxRead("m-1")).toBe(true);
    expect(await store.markInboxRead("missing")).toBe(false);
    expect(await store.markInboxRead("../escape")).toBe(false);
    await expect(store.writeInbox({ ...first, id: "../escape" })).rejects.toThrow("invalid inbox id");
  });

  test("writeFinding and listFindings persist structured findings and skip corrupt entries", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir);
    const finding: StoredFinding = {
      id: "f-1",
      from: "ses_worker",
      fromRole: "worker",
      missionID: "m1",
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "bug",
      title: "Broken edge",
      severity: "high",
      summary: "null deref",
      location: "src/a.ts",
      details: "deref when x is null",
      suggestedFix: "guard x",
    };
    await store.writeFinding(finding);
    await mkdir(store.paths.findings, { recursive: true });
    await writeFile(join(store.paths.findings, "corrupt.json"), "{broken", "utf8");
    await writeFile(
      join(store.paths.findings, "invalid.json"),
      JSON.stringify({ id: "f-2", from: "ses_worker", fromRole: "worker", createdAt: "2026-01-01T00:00:00.000Z" }),
      "utf8",
    );

    expect(await store.listFindings()).toEqual([finding]);
    await expect(store.writeFinding({ ...finding, id: "../escape" })).rejects.toThrow("invalid finding id");
  });

  test("comms writes and inbox read-modify-write acquire the store lock", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, {
      isPidAlive: () => true,
      staleLockMs: 1_000,
      lockTimeoutMs: 50,
    });
    const review = {
      missionID: "m1",
      tip: "tip-1",
      status: "clean" as const,
      merge: "merge" as const,
      reviewerSessionID: "ses_r",
      round: 1,
      findings: [],
    };
    const message: InboxMessage = {
      id: "m-1",
      from: "ses_worker",
      fromRole: "worker",
      subject: "subject",
      body: "body",
      sentAt: "2026-01-01T00:00:00.000Z",
      read: false,
    };
    const finding: StoredFinding = {
      id: "f-1",
      from: "ses_worker",
      fromRole: "worker",
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "bug",
      title: "Broken edge",
      details: "details",
    };
    await store.archiveReview(review);
    await store.writeInbox(message);
    await store.writeFinding(finding);
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.lock, JSON.stringify({ pid: 424_242, at: Date.now() }), "utf8");

    await expect(store.archiveReview({ ...review, round: 2 })).rejects.toThrow(/tower-lock-timeout/);
    await expect(store.writeInbox({ ...message, id: "m-2" })).rejects.toThrow(/tower-lock-timeout/);
    await expect(store.writeFinding({ ...finding, id: "f-2" })).rejects.toThrow(/tower-lock-timeout/);
    expect(await store.markInboxRead("m-1")).toBe(false);
    expect((await store.listInbox())[0]?.read).toBe(false);

    await unlink(store.paths.lock);
    expect(await store.markInboxRead("m-1")).toBe(true);
    expect((await store.listInbox())[0]?.read).toBe(true);
  });

  test("refuses to recover corrupt state when backup fails and the source remains", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, {
      backupFile: async () => {
        throw errnoError("EPERM");
      },
    });
    await mkdir(store.paths.comms, { recursive: true });
    const corrupt = "{broken";
    await writeFile(store.paths.state, corrupt, "utf8");

    await expect(store.readState()).rejects.toThrow(/tower-state-corrupt-unbacked/);
    expect(await readFile(store.paths.state, "utf8")).toBe(corrupt);
    await expect(
      store.updateState((state) => {
        state.mode = "on";
      }),
    ).rejects.toThrow(/tower-state-corrupt-unbacked/);
    expect(await readFile(store.paths.state, "utf8")).toBe(corrupt);
  });

  test("recovers when the corrupt state file was already moved away (ENOENT)", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, {
      backupFile: async (source) => {
        await unlink(source);
        throw errnoError("ENOENT");
      },
    });
    await mkdir(store.paths.missions, { recursive: true });
    await writeFile(
      join(store.paths.missions, "m1.json"),
      JSON.stringify({ id: "m1", status: "active" }),
      "utf8",
    );
    await writeFile(store.paths.state, "{broken", "utf8");

    const state = await store.readState();
    expect(state).toMatchObject({ mode: "off", recoveredFrom: "corrupt", missions: ["m1"] });
    expect(state?.recoveredBackup).toBeUndefined();
    await expect(stat(store.paths.state)).rejects.toThrow();
  });

  test("recovers corrupt state under a held lock without self-deadlock", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, { lockTimeoutMs: 60 });
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.state, "{broken", "utf8");

    const started = Date.now();
    const updated = await store.updateState((state) => {
      state.mode = "on";
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(updated.mode).toBe("on");
    expect((await store.readState())?.mode).toBe("on");
    expect(await readFile(store.paths.log, "utf8")).toContain("state-corrupt");

    await writeFile(store.paths.state, "{broken again", "utf8");
    await store.transaction(async (tx) => {
      tx.state.mode = "off";
    });
    expect((await store.readState())?.mode).toBe("off");
    const entries = await readdir(store.paths.comms);
    expect(entries.some((name) => name.endsWith(".reap"))).toBe(false);
    await expect(stat(store.paths.lock)).rejects.toThrow();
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

  test("serializes dead-lock reclamation across concurrent stores", async () => {
    const dir = await tempDir();
    const comms = join(dir, ".tower", "comms");
    const lockPath = join(comms, "lock");
    await mkdir(comms, { recursive: true });
    await writeFile(lockPath, JSON.stringify({ pid: 999_999, at: 1 }), "utf8");
    let initialRemovals = 0;
    const removeLockFile = async (path: string) => {
      const text = await readFile(path, "utf8").catch(() => "");
      if (text.includes("999999")) initialRemovals += 1;
      await unlink(path);
    };
    const options = { isPidAlive: () => false, removeLockFile, lockTimeoutMs: 2_000 };
    const first = new TowerStore(dir, options);
    const second = new TowerStore(dir, options);

    await Promise.all([
      first.updateState((state) => {
        const record = state as Record<string, unknown>;
        record.counter = Number(record.counter ?? 0) + 1;
      }),
      second.updateState((state) => {
        const record = state as Record<string, unknown>;
        record.counter = Number(record.counter ?? 0) + 1;
      }),
    ]);

    const state = await first.readState();
    expect((state as Record<string, unknown>).counter).toBe(2);
    expect(initialRemovals).toBe(1);
    await expect(stat(lockPath)).rejects.toThrow();
    const entries = await readdir(comms);
    expect(entries.some((name) => name.endsWith(".reap"))).toBe(false);
  });

  test("cleans up a stale reap claim when reclaiming a dead lock", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, { isPidAlive: () => false, staleLockMs: 1_000, lockTimeoutMs: 500 });
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.lock, JSON.stringify({ pid: 999_999, at: 1 }), "utf8");
    const reapPath = `${store.paths.lock}.reap`;
    await writeFile(reapPath, JSON.stringify({ pid: 888_888, at: 1 }), "utf8");
    const old = new Date(Date.now() - 120_000);
    await utimes(reapPath, old, old);

    await store.appendLog({ type: "reclaimed" });
    expect(await readFile(store.paths.log, "utf8")).toContain("reclaimed");
    await expect(stat(reapPath)).rejects.toThrow();
    await expect(stat(store.paths.lock)).rejects.toThrow();
  });

  test("waits on a fresh reap claim until timeout", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, { isPidAlive: () => false, lockTimeoutMs: 60 });
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.lock, JSON.stringify({ pid: 999_999, at: 1 }), "utf8");
    const reapPath = `${store.paths.lock}.reap`;
    await writeFile(reapPath, JSON.stringify({ pid: 888_888, at: 1 }), "utf8");

    await expect(store.appendLog({ type: "blocked" })).rejects.toThrow(/tower-lock-timeout/);
    expect(JSON.parse(await readFile(store.paths.lock, "utf8"))).toMatchObject({ pid: 999_999 });
    expect(JSON.parse(await readFile(reapPath, "utf8"))).toMatchObject({ pid: 888_888 });
  });

  test("times out instead of hot-looping when dead lock removal fails", async () => {
    const dir = await tempDir();
    let removeCalls = 0;
    const store = new TowerStore(dir, {
      isPidAlive: () => false,
      lockTimeoutMs: 60,
      removeLockFile: async () => {
        removeCalls += 1;
        throw errnoError("EPERM");
      },
    });
    await mkdir(store.paths.comms, { recursive: true });
    await writeFile(store.paths.lock, JSON.stringify({ pid: 999_999, at: 1 }), "utf8");

    const started = Date.now();
    await expect(store.appendLog({ type: "blocked" })).rejects.toThrow(/tower-lock-timeout/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(removeCalls).toBeGreaterThanOrEqual(1);
    expect(removeCalls).toBeLessThan(20);
    expect(JSON.parse(await readFile(store.paths.lock, "utf8"))).toMatchObject({ pid: 999_999 });
    const entries = await readdir(store.paths.comms);
    expect(entries.some((name) => name.endsWith(".reap"))).toBe(false);
  });

  for (const [label, content] of [
    ["missing pid", JSON.stringify({ at: 1 })],
    ["non-integer pid", JSON.stringify({ pid: 1.5, at: 1 })],
    ["string pid", JSON.stringify({ pid: "123", at: 1 })],
  ] as const) {
    test(`falls back to mtime for lock JSON with ${label}`, async () => {
      const dir = await tempDir();
      const store = new TowerStore(dir, { staleLockMs: 1_000, lockTimeoutMs: 60 });
      await mkdir(store.paths.comms, { recursive: true });
      await writeFile(store.paths.lock, content, "utf8");
      const old = new Date(Date.now() - 120_000);
      await utimes(store.paths.lock, old, old);

      await store.appendLog({ type: "reclaimed" });
      expect(await readFile(store.paths.log, "utf8")).toContain("reclaimed");
      await expect(stat(store.paths.lock)).rejects.toThrow();
    });
  }

  test("waits on a fresh lock with no integer pid until timeout", async () => {
    const dir = await tempDir();
    const store = new TowerStore(dir, { staleLockMs: 60_000, lockTimeoutMs: 60 });
    await mkdir(store.paths.comms, { recursive: true });
    const content = JSON.stringify({ pid: 1.5, at: 1 });
    await writeFile(store.paths.lock, content, "utf8");

    await expect(store.appendLog({ type: "blocked" })).rejects.toThrow(/tower-lock-timeout/);
    expect(await readFile(store.paths.lock, "utf8")).toBe(content);
  });

  test("stops Windows lock-open retries when the deadline expires", async () => {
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
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/tower-lock-timeout/);
    expect(calls).toBeLessThan(4);
  });
});
