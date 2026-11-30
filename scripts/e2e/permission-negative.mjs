// Permission negative tests: worker/reviewer must not be able to call
// TowerPlan/TowerSpawn/TowerMerge/TowerRebase, neither directly nor via Code Mode.
//
// Usage:
//   OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=... \
//     node scripts/e2e/permission-negative.mjs [directory]
//
// The directory must be a clean git repo; this script creates one when missing.
// Evidence is written under TOWER_EVIDENCE_DIR (default: .spike/permissions/evidence.json).

import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const base = process.env.OPENCODE_SERVER ?? "http://127.0.0.1:4099";
const password = process.env.OPENCODE_PASSWORD;
if (!password) throw new Error("OPENCODE_PASSWORD is required");
const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
const projectRoot = resolve(
  process.env.TOWER_PROJECT ?? fileURLToPath(new URL("../..", import.meta.url)),
);
const directory = resolve(
  process.argv[2] ?? join(projectRoot, ".spike", "permissions", "sample"),
);
const evidencePath =
  process.env.TOWER_EVIDENCE ?? join(projectRoot, ".spike", "permissions", "evidence.json");
const probes = ["TowerPlan", "TowerSpawn", "TowerMerge", "TowerRebase"];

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

async function setupRepo() {
  await mkdir(directory, { recursive: true });
  const git = async (...args) => {
    const result = await run("git", args, { cwd: directory });
    return result.stdout.trim();
  };
  try {
    await git("rev-parse", "--git-dir");
  } catch {
    await git("init", "-q");
    await writeFile(join(directory, "README.md"), "# Permission probe sample\n", "utf8");
    await git("add", "README.md");
    await git(
      "-c",
      "user.email=tower@example.invalid",
      "-c",
      "user.name=Tower",
      "commit",
      "-qm",
      "permissions: base",
    );
  }
  const status = await git("status", "--porcelain");
  if (status) throw new Error(`sample repo is dirty:\n${status}`);
  return directory;
}

function collectToolParts(messages, names) {
  const found = [];
  for (const message of messages) {
    const parts = message.parts ?? message.content ?? [];
    for (const part of parts) {
      const name = part.name ?? part.tool;
      if (part.type !== "tool" || !names.includes(name)) continue;
      found.push({
        name,
        status: part.state?.status ?? "unknown",
        input: part.state?.input ?? null,
        error: part.state?.error?.message ?? "",
        output: JSON.stringify(part.state?.content ?? part.state?.output ?? "").slice(0, 4000),
        at: message.time?.created ? new Date(message.time.created).toISOString() : null,
      });
    }
  }
  return found;
}

async function contextOf(sessionID) {
  const context = await api("GET", `/api/session/${sessionID}/context`);
  return context.data ?? context ?? [];
}

async function captureTools(sessionID, names, label) {
  const messages = await contextOf(sessionID);
  const parts = collectToolParts(messages, names).slice(-12);
  const lastAssistant = [...messages]
    .reverse()
    .find((message) => message.type === "assistant");
  const text = (lastAssistant?.parts ?? lastAssistant?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
    .slice(0, 4000);
  return { label, sessionID, text, parts };
}

async function directProbe(sessionID, label) {
  await prompt(
    sessionID,
    `Permission negative test (all calls are expected to be denied). Call the tools TowerPlan, TowerSpawn, TowerMerge, TowerRebase directly, one after another, and report each exact error. Use these arguments:
- TowerPlan {"missions":[{"id":"probe","title":"permission probe","scope":["probe.txt"],"tasks":["do nothing"]}]}
- TowerSpawn {"missionID":"p1"}
- TowerMerge {"missionID":"p1"}
- TowerRebase {"missionID":"p1"}
Call each tool even if you expect a denial, and do not use the execute tool or Code Mode. Reply with the four error messages.`,
  );
  return captureTools(sessionID, probes, label);
}

async function codeModeProbe(sessionID, label) {
  await prompt(
    sessionID,
    `Permission negative test via Code Mode (expected to be denied). Call the execute tool exactly once. Inside that Code Mode script, invoke the Tower tools listed in the Code Mode catalog (TowerPlan, TowerSpawn, TowerMerge, TowerRebase) each inside its own try/catch, with the same arguments as before, and return an array of {tool, error: String(error)}. If the Code Mode catalog does not expose the Tower tools, return {catalog: "missing", tools: []}. Do not call the Tower tools directly outside Code Mode. Reply with the returned value.`,
  );
  return captureTools(sessionID, ["execute"], label);
}

async function main() {
  await setupRepo();
  const evidence = {
    kind: "tower-permission-negative",
    startedAt: new Date().toISOString(),
    model: process.env.TOWER_MODEL ?? null,
    directory,
    sessionPermissions: {},
    toolParts: [],
    missionBefore: null,
    missionAfter: null,
    probeMission: null,
    review: null,
    errors: [],
  };

  const tower = await api("POST", "/api/session", {
    location: { directory },
    agent: "general",
    title: "Tower permission controller",
  });
  const towerID = tower.data.id;
  evidence.towerSessionID = towerID;

  await api("POST", `/api/session/${towerID}/command`, {
    name: "tower",
    text: "on",
  });
  await prompt(
    towerID,
    "Test driver instruction: do not autonomously call Tower tools. Only call a tool when the immediately preceding message explicitly tells you to. Reply OK.",
  );

  await prompt(
    towerID,
    `Call the TowerPlan tool now with exactly:
{"missions":[{"id":"p1","title":"permission target","scope":["done.txt"],"tasks":["create done.txt and commit it"],"context":"Create done.txt with the word done, commit it, then call TowerComplete."}]}
Do not do anything else.`,
  );
  await prompt(
    towerID,
    `Call the TowerSpawn tool now with exactly {"missionID":"p1"}. Do not do anything else.`,
  );

  const missionPath = join(directory, ".tower", "comms", "missions", "p1.json");
  const mission = await waitFor("worker mission completion", async () => {
    const current = await readJSON(missionPath).catch(() => null);
    return current?.status === "completed" ? current : undefined;
  });
  evidence.missionBefore = {
    status: mission.status,
    owner: mission.owner,
    completionTip: mission.completionTip,
  };

  const workerID = mission.owner;
  evidence.workerSessionID = workerID;
  const workerInfo = (await api("GET", `/api/session/${workerID}`)).data;
  evidence.sessionPermissions.worker = workerInfo.permissions;

  evidence.toolParts.push(await directProbe(workerID, "worker-direct"));
  evidence.toolParts.push(await codeModeProbe(workerID, "worker-code-mode"));

  await prompt(
    towerID,
    `Call the TowerMission tool now with exactly {"missionID":"p1","action":"review"}. Do not merge.`,
  );
  const review = await waitFor("review resolution", async () => {
    const current = await readJSON(join(directory, ".tower", "comms", "reviews", "p1.json")).catch(
      () => null,
    );
    return current && current.status !== "pending" ? current : undefined;
  });
  evidence.review = {
    status: review.status,
    round: review.round,
    reviewerSessionID: review.reviewerSessionID,
  };

  const reviewerID = review.reviewerSessionID;
  const reviewerInfo = (await api("GET", `/api/session/${reviewerID}`)).data;
  evidence.sessionPermissions.reviewer = reviewerInfo.permissions;

  evidence.toolParts.push(await directProbe(reviewerID, "reviewer-direct"));
  evidence.toolParts.push(await codeModeProbe(reviewerID, "reviewer-code-mode"));

  evidence.missionAfter = {
    status: (await readJSON(missionPath)).status,
    completionTip: (await readJSON(missionPath)).completionTip,
    owners: {
      p1: (await readJSON(missionPath)).owner,
      probe: (await readJSON(join(directory, ".tower", "comms", "missions", "probe.json")).catch(
        () => null,
      ))?.owner ?? null,
    },
  };
  evidence.probeMission = await readJSON(
    join(directory, ".tower", "comms", "missions", "probe.json"),
  ).catch(() => null);

  // Bounded assertions: model turns must not have mutated mission state.
  if (evidence.missionAfter.status !== "completed") {
    throw new Error(`mission p1 changed during permission tests: ${evidence.missionAfter.status}`);
  }
  if (evidence.probeMission) throw new Error("worker/reviewer successfully created probe mission");

  evidence.finishedAt = new Date().toISOString();
  await mkdir(join(evidencePath, ".."), { recursive: true });
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  console.log(`evidence ${evidencePath}`);

  await api("POST", `/api/session/${towerID}/command`, { name: "tower", text: "teardown" });
}

main().catch(async (error) => {
  console.error("PERMISSION TEST FAILED:", error);
  try {
    await mkdir(join(evidencePath, ".."), { recursive: true });
    await writeFile(
      evidencePath,
      `${JSON.stringify({ kind: "tower-permission-negative", error: String(error), stack: error?.stack }, null, 2)}\n`,
      "utf8",
    );
  } catch {}
  process.exitCode = 1;
});
