import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TowerStore } from "../src/store";
import { requireTowerOwner } from "../src/tools";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function store(): Promise<TowerStore> {
  const dir = await mkdtemp(join(tmpdir(), "tower-tools-"));
  dirs.push(dir);
  return new TowerStore(dir);
}

describe("Tower tool ownership", () => {
  test("refuses when Tower is off", async () => {
    const tower = await store();
    await expect(requireTowerOwner(tower, "ses_a")).rejects.toThrow("mode-off");
  });

  test("refuses a session that is not the owner", async () => {
    const tower = await store();
    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });

    await expect(requireTowerOwner(tower, "ses_b")).rejects.toThrow("not-owner");
  });

  test("accepts the owner", async () => {
    const tower = await store();
    await tower.updateState((state) => {
      state.mode = "on";
      state.ownerSessionID = "ses_a";
    });

    await expect(requireTowerOwner(tower, "ses_a")).resolves.toBeUndefined();
  });
});
