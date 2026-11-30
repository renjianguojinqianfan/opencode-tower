import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TowerStore } from "../src/store";

const dirs: string[] = [];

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
});
