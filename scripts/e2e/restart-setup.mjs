// Restart recovery probe, phase 1: start a worker with a long shell sleep,
// write .spike/restart/state.json, then leave it running. Kill the isolated
// server manually, restart it, and run restart-check.mjs.
//
// Usage:
//   OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=... \
//     node scripts/e2e/restart-setup.mjs <sample-directory>
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const base = process.env.OPENCODE_SERVER ?? "http://127.0.0.1:4099";
const password = process.env.OPENCODE_PASSWORD;
if (!password) throw new Error("OPENCODE_PASSWORD is required");
const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
const directory = process.argv[2];
if (!directory) throw new Error("usage: node scripts/e2e/restart-setup.mjs <directory>");
const projectRoot = resolve(
  process.env.TOWER_PROJECT ?? fileURLToPath(new URL("../..", import.meta.url)),
);
const restartDir = process.env.TOWER_RESTART_DIR ?? join(projectRoot, ".spike", "restart");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
async function waitActive(sessionID, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await api("GET", "/api/session/active");
    if (result.data?.[sessionID]) return true;
    await sleep(100);
  }
  return false;
}
async function waitIdle(sessionID, timeoutMs = 600_000) {
  // Poll instead of the /wait long-poll: undici's 300s headers timeout can
  // fire on a slow turn.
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
  await waitActive(sessionID, 20_000);
  await waitIdle(sessionID);
}
async function readJSON(path) {
  const fs = await import("node:fs/promises");
  return JSON.parse(await fs.readFile(path, "utf8"));
}

const tower = await api("POST", "/api/session", {
  location: { directory },
  agent: "general",
  title: "Tower restart controller",
});
const towerID = tower.data.id;
console.log(`tower ${towerID}`);
await api("POST", `/api/session/${towerID}/command`, { name: "tower", text: "on" });
await prompt(
  towerID,
  "Test driver instruction: do not autonomously call Tower tools. Only call the tool named in the immediately preceding message. Reply OK.",
);
await prompt(
  towerID,
  `Call the TowerPlan tool now with exactly:
{"missions":[{"id":"r1","title":"restart probe","scope":["done.txt"],"tasks":["sleep at least 90 seconds, then create done.txt and commit"],"context":"Use the shell tool to run a long sleep before doing any work. After it finishes, create done.txt, commit it, and call TowerComplete."}]}
Do not do anything else. Reply with the mission id.`,
);
await prompt(
  towerID,
  `Call the TowerSpawn tool now with exactly {"missionID":"r1"}. Do not do anything else. Reply with the worker session id.`,
);

const missionPath = `${directory}/.tower/comms/missions/r1.json`;
let mission;
for (let i = 0; i < 200; i += 1) {
  try {
    mission = await readJSON(missionPath);
    if (mission.owner) break;
  } catch {}
  await sleep(200);
}
if (!mission?.owner) throw new Error("worker did not spawn");
const workerID = mission.owner;
console.log(`worker ${workerID}`);
const active = await waitActive(workerID, 60_000);
if (!active) throw new Error("worker never became active");

// Make the busy window explicit and long enough for the driver to kill the server.
await api("POST", `/api/session/${workerID}/prompt`, {
  text: "Before doing anything else, use the shell tool to run `bash -c 'sleep 120'` and wait for it to finish. Then create done.txt, commit it, and call TowerComplete with missionID='r1', summary='restart probe complete', tasksDone=['t1'].",
});
await sleep(10_000);

const current = await readJSON(missionPath);
const state = { towerID, workerID, missionID: "r1", directory, statusAtKill: current.status, at: new Date().toISOString() };
await mkdir(restartDir, { recursive: true });
await writeFile(
  join(restartDir, "state.json"),
  `${JSON.stringify(state, null, 2)}\n`,
  "utf8",
);
console.log(JSON.stringify(state));
if (current.status !== "active") throw new Error(`mission status at kill is ${current.status}, expected active`);
