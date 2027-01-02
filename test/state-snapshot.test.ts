import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTuiSnapshot } from "../src/state-snapshot";

const dirs: string[] = [];

async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "tower-snapshot-"));
  dirs.push(directory);
  return directory;
}

async function writeJSON(directory: string, path: string, value: unknown): Promise<void> {
  const target = join(directory, ".tower", "comms", path);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, JSON.stringify(value), "utf8");
}

async function validMission(directory: string, id = "M1"): Promise<void> {
  await writeJSON(directory, `missions/${id}.json`, { id, status: "completed" });
}

async function validState(directory: string): Promise<void> {
  await writeJSON(directory, "state.json", { mode: "on", base: "main", roster: {}, missions: ["M2", "M1"] });
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("readTuiSnapshot", () => {
  test("reads valid state and sorts missions and reviews", async () => {
    const directory = await fixture();
    await validState(directory);
    await validMission(directory, "M2");
    await validMission(directory, "M1");
    await writeJSON(directory, "missions/ignored.txt", { id: "M0", status: "completed" });
    await writeJSON(directory, "reviews/b.json", { missionID: "M2", status: "clean" });
    await writeJSON(directory, "reviews/a.json", { missionID: "M1", status: "hold" });
    const snapshot = await readTuiSnapshot(directory);
    expect(snapshot?.recovered).toBeUndefined();
    expect(snapshot?.state.mode).toBe("on");
    expect(snapshot?.missions.map((mission) => mission.id)).toEqual(["M1", "M2"]);
    expect(snapshot?.reviews.map((review) => review.missionID)).toEqual(["M1", "M2"]);
  });

  test("returns null for missing state without missions", async () => {
    expect(await readTuiSnapshot(await fixture())).toBeNull();
  });

  test("recovers missing state with mission index in off mode", async () => {
    const directory = await fixture();
    await validMission(directory);
    const snapshot = await readTuiSnapshot(directory);
    expect(snapshot?.recovered).toBe("missing");
    expect(snapshot?.state.mode).toBe("off");
  });

  test.each([JSON.stringify({ mode: "weird" }), "{invalid"])("recovers invalid state %s with missions", async (state) => {
    const directory = await fixture();
    await mkdir(join(directory, ".tower", "comms"), { recursive: true });
    await writeFile(join(directory, ".tower", "comms", "state.json"), state, "utf8");
    await validMission(directory);
    expect((await readTuiSnapshot(directory))?.recovered).toBe("corrupt");
  });

  test("treats a directory-only Kimi marker as foreign", async () => {
    const directory = await fixture();
    await mkdir(join(directory, ".tower", "comms"), { recursive: true });
    await writeFile(join(directory, ".tower", "comms", "MISSIONS.md"), "kimi", "utf8");
    const snapshot = await readTuiSnapshot(directory);
    expect(snapshot?.recovered).toBe("foreign");
    expect(snapshot?.missions).toEqual([]);
  });

  test("treats a standalone worktrees directory as foreign", async () => {
    const directory = await fixture();
    await mkdir(join(directory, ".tower", "worktrees"), { recursive: true });
    expect((await readTuiSnapshot(directory))?.recovered).toBe("foreign");
  });

  test("our log evidence suppresses the directory heuristic", async () => {
    const directory = await fixture();
    await mkdir(join(directory, ".tower", "comms"), { recursive: true });
    await writeFile(join(directory, ".tower", "comms", "MISSIONS.md"), "kimi", "utf8");
    await writeFile(join(directory, ".tower", "comms", "log.jsonl"), "", "utf8");
    await validState(directory);
    const snapshot = await readTuiSnapshot(directory);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.state.mode).toBe("on");
    expect(snapshot?.recovered).toBeUndefined();
  });

  test("Kimi-shaped state is foreign even though it fails our validator", async () => {
    const directory = await fixture();
    await writeJSON(directory, "state.json", { mode: "branch", roster: { agents: [] }, missions: [] });
    const snapshot = await readTuiSnapshot(directory);
    expect(snapshot?.recovered).toBe("foreign");
    expect(snapshot?.missions).toEqual([]);
  });

  test("skips missions with malformed array fields", async () => {
    const directory = await fixture();
    await validState(directory);
    await writeJSON(directory, "missions/bad.json", { id: "bad", status: "completed", deps: ["a", 123] });
    const snapshot = await readTuiSnapshot(directory);
    expect(snapshot?.missions).toEqual([]);
  });

  test("accepts review round zero, unlike the store validator", async () => {
    const directory = await fixture();
    await validState(directory);
    // TUI intentionally only checks status/missionID; the store requires an integer round >= 1.
    await writeJSON(directory, "reviews/round-zero.json", { missionID: "M1", status: "clean", round: 0 });
    expect((await readTuiSnapshot(directory))?.reviews).toMatchObject([{ missionID: "M1", status: "clean", round: 0 }]);
  });

  test("never backs up or writes while reading corrupt state", async () => {
    const directory = await fixture();
    await mkdir(join(directory, ".tower", "comms"), { recursive: true });
    await writeFile(join(directory, ".tower", "comms", "state.json"), "{broken", "utf8");
    const before = await readdir(join(directory, ".tower", "comms"));
    expect(await readTuiSnapshot(directory)).toBeNull();
    expect(await readdir(join(directory, ".tower", "comms"))).toEqual(before);
  });
});
