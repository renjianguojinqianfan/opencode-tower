// Restart recovery probe, phase 2: read the state written by restart-setup.mjs,
// wait for the mission to complete, and write restart/result.json.
// Run after killing and restarting the isolated server.
//
// Usage:
//   OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=... \
//     node scripts/e2e/restart-check.mjs
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const base = process.env.OPENCODE_SERVER ?? "http://127.0.0.1:4099";
const password = process.env.OPENCODE_PASSWORD;
if (!password) throw new Error("OPENCODE_PASSWORD is required");
const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
const projectRoot = resolve(
  process.env.TOWER_PROJECT ?? fileURLToPath(new URL("../..", import.meta.url)),
);
const restartDir = process.env.TOWER_RESTART_DIR ?? join(projectRoot, ".spike", "restart");

const state = JSON.parse(await readFile(join(restartDir, "state.json"), "utf8"));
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
async function readMission() {
  return JSON.parse(
    await readFile(join(state.directory, ".tower", "comms", "missions", "r1.json"), "utf8"),
  );
}
async function sessionInfo(sessionID) {
  try {
    return (await api("GET", `/api/session/${sessionID}`)).data;
  } catch {
    return undefined;
  }
}

const startedAt = new Date().toISOString();
const startedMs = Date.now();
const evidence = { startedAt, state, events: [], worker: null, mission: null, result: null };
const deadline = startedMs + 10 * 60_000;
const resumeAfterMs = Number(process.env.TOWER_RESUME_AFTER_MS ?? "5000");
let resumeSent = false;
let last = "";

while (Date.now() < deadline) {
  const mission = await readMission();
  const info = await sessionInfo(state.workerID);
  const active = (await api("GET", "/api/session/active")).data?.[state.workerID] ?? false;
  if (
    !resumeSent &&
    mission.status === "active" &&
    !active &&
    Date.now() - startedMs >= resumeAfterMs
  ) {
    await api("POST", `/api/session/${state.towerID}/prompt`, {
      text: `Call the TowerMission tool now with exactly {"missionID":"${state.missionID}","action":"resume"}. Do not do anything else.`,
    });
    evidence.resumeSentAt = new Date().toISOString();
    resumeSent = true;
  }
  const line = JSON.stringify({
    at: new Date().toISOString(),
    mission: mission.status,
    active,
    outcome: info?.outcome,
    time: info?.time,
    busy: info?.time?.busy,
    idle: info?.time?.idle,
  });
  if (line !== last) {
    evidence.events.push(JSON.parse(line));
    console.log(line);
    last = line;
  }
  evidence.mission = { status: mission.status, owner: mission.owner, completionTip: mission.completionTip };
  evidence.worker = info
    ? { outcome: info.outcome, time: info.time, cost: info.cost, model: info.model }
    : null;

  if (mission.status === "completed" || mission.status === "merged") {
    evidence.result = "completed";
    break;
  }
  await sleep(2000);
}

if (!evidence.result) {
  evidence.result = "timeout";
  evidence.mission = await readMission();
  evidence.worker = await sessionInfo(state.workerID);
  process.exitCode = 1;
}

evidence.finishedAt = new Date().toISOString();
const out = join(restartDir, "result.json");
await writeFile(out, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
console.log(`result ${evidence.result}; evidence ${out}`);
if (evidence.result !== "completed") {
  throw new Error(`restart worker did not complete: ${evidence.mission?.status}`);
}
