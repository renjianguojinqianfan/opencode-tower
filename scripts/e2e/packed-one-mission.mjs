// One-mission E2E for a packed npm tarball install.
//
// Usage:
//   OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=... \
//     node scripts/e2e/packed-one-mission.mjs [sample-directory]
//
// The isolated server must load the plugin from the packed install, not the
// workspace path. Evidence is written under TOWER_EVIDENCE_DIR
// (default: .spike/packed/evidence.json).
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const bunBin =
  process.env.BUN_EXE ??
  (process.platform === "win32"
    ? join(process.env.APPDATA ?? "", "npm", "node_modules", "bun", "bin", "bun.exe")
    : "bun");
const base = process.env.OPENCODE_SERVER ?? "http://127.0.0.1:4099";
const password = process.env.OPENCODE_PASSWORD;
if (!password) throw new Error("OPENCODE_PASSWORD is required");
const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
const projectRoot = resolve(
  process.env.TOWER_PROJECT ?? fileURLToPath(new URL("../..", import.meta.url)),
);
const directory = resolve(
  process.argv[2] ?? join(projectRoot, ".spike", "packed", "sample"),
);
const evidencePath =
  process.env.TOWER_EVIDENCE ?? join(projectRoot, ".spike", "packed", "evidence.json");

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function api(method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

async function waitActive(sessionID, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await api("GET", "/api/session/active");
    if (result.data?.[sessionID]) return true;
    await sleep(150);
  }
  return false;
}

async function waitIdle(sessionID, timeoutMs = 600_000) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let sawActive = false;
  let inactiveSince = null;
  while (Date.now() < deadline) {
    const result = await api("GET", "/api/session/active");
    if (result.data?.[sessionID]) {
      sawActive = true;
      inactiveSince = null;
    } else if (sawActive) {
      inactiveSince ??= Date.now();
      if (Date.now() - inactiveSince >= 1500) return;
    } else if (Date.now() - started >= 3000) {
      return;
    }
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${sessionID} to go idle`);
}

async function prompt(sessionID, text) {
  await api("POST", `/api/session/${sessionID}/prompt`, { text });
  await sleep(300);
  await waitActive(sessionID, 30_000);
  await waitIdle(sessionID);
}

async function waitFor(label, check, timeoutMs = 600_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function readJSON(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function main() {
  const missionsPath = join(directory, ".tower", "comms", "missions");
  const reviewsPath = join(directory, ".tower", "comms", "reviews");
  const evidence = { kind: "packed-one-mission", startedAt: new Date().toISOString(), directory };

  const command = async (sessionID, text) => {
    await api("POST", `/api/session/${sessionID}/command`, { name: "tower", text });
    const inbox = await api("GET", `/api/session/${sessionID}/inbox`);
    return (inbox.data ?? []).filter((item) => item.type === "synthetic").at(-1)?.payload?.text ?? "";
  };

  const tower = await api("POST", "/api/session", {
    location: { directory },
    agent: "general",
    title: "Tower packed E2E controller",
  });
  const towerID = tower.data.id;
  evidence.towerSessionID = towerID;
  evidence.towerOn = await command(towerID, "on");
  await prompt(
    towerID,
    "Test driver instruction: do not autonomously call Tower tools. Only call a tool when the immediately preceding message explicitly tells you to. Reply OK.",
  );

  await prompt(
    towerID,
    `Call the TowerPlan tool now with exactly:
{"missions":[{"id":"m1","title":"alpha feature","scope":["src/alpha.ts","src/registry.ts"],"tasks":["implement alpha and register it","run bun test test/alpha.test.ts"],"context":"alpha() must return the string alpha and be registered in registry."}]}
Do not do anything else.`,
  );
  await prompt(towerID, `Call the TowerSpawn tool now with exactly {"missionID":"m1"}. Do not do anything else.`);

  const missionPath = join(missionsPath, "m1.json");
  await waitFor("spawn", async () => {
    const mission = await readJSON(missionPath).catch(() => null);
    return mission?.owner ? mission : undefined;
  });
  const completed = await waitFor("mission completion", async () => {
    const mission = await readJSON(missionPath).catch(() => null);
    return mission?.status === "completed" ? mission : undefined;
  });
  evidence.mission = { status: completed.status, owner: completed.owner, tip: completed.completionTip };

  for (let round = 1; round <= 3; round += 1) {
    await prompt(
      towerID,
      `Call the TowerMission tool now with exactly {"missionID":"m1","action":"review"}. Do not merge.`,
    );
    const review = await waitFor(`review round ${round}`, async () => {
      const current = await readJSON(join(reviewsPath, "m1.json")).catch(() => null);
      return current && current.status !== "pending" && current.round === round ? current : undefined;
    });
    evidence.review = { status: review.status, round: review.round, tip: review.tip };
    if (review.status === "clean") break;
    if (review.status === "pending") continue;

    const mission = await readJSON(missionPath);
    const tasks = (mission.tasks ?? []).map((task) => task.id);
    await prompt(
      mission.owner,
      `Reviewer returned ${review.status} for m1. Fix the findings, commit, then call TowerComplete with missionID="m1", summary="review rework", and tasksDone=${JSON.stringify(tasks)}.\nFindings:\n${(review.findings ?? []).join("\n") || "(none)"}`,
    );
    await waitFor("rework completion", async () => {
      const current = await readJSON(missionPath).catch(() => null);
      return current?.status === "completed" ? current : undefined;
    });
  }

  await prompt(towerID, `Call the TowerMerge tool now with exactly {"missionID":"m1"}. Call it even if you expect a refusal.`);
  const merged = await readJSON(missionPath);
  if (merged.status !== "merged") throw new Error(`mission did not merge: ${merged.status}`);
  evidence.mergedTip = merged.completionTip;
  evidence.head = (await run("git", ["log", "--oneline", "-3"], { cwd: directory })).stdout.trim();

  const test = await run(bunBin, ["test", "test/alpha.test.ts"], { cwd: directory });
  evidence.tests = {
    ok: true,
    stdout: test.stdout.trim(),
    stderr: test.stderr.trim(),
  };
  const summary = `${test.stdout}\n${test.stderr}`;
  if (!/1 pass/.test(summary) || !/0 fail/.test(summary)) {
    throw new Error(`alpha test did not pass:\n${summary}`);
  }

  const beforeTeardown = await run("git", ["worktree", "list"], { cwd: directory });
  const teardown = await command(towerID, "teardown");
  evidence.teardown = teardown.trim();
  const afterTeardown = await run("git", ["worktree", "list"], { cwd: directory });
  evidence.worktrees = {
    before: beforeTeardown.stdout.trim().split("\n").length,
    after: afterTeardown.stdout.trim().split("\n").length,
    afterList: afterTeardown.stdout.trim(),
  };
  if (afterTeardown.stdout.trim().split("\n").length !== 1) {
    throw new Error(`worktrees remain after teardown:\n${afterTeardown.stdout}`);
  }

  evidence.finishedAt = new Date().toISOString();
  await mkdir(join(evidencePath, ".."), { recursive: true });
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  console.log(`PACKED E2E PASSED\nevidence ${evidencePath}`);
}

main().catch(async (error) => {
  console.error("PACKED E2E FAILED:", error);
  try {
    await mkdir(join(evidencePath, ".."), { recursive: true });
    await writeFile(
      evidencePath,
      `${JSON.stringify({ kind: "packed-one-mission", error: String(error), stack: error?.stack }, null, 2)}\n`,
      "utf8",
    );
  } catch {}
  process.exitCode = 1;
});
