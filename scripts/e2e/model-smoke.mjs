#!/usr/bin/env node
// Minimal real-model smoke for release gates (costs real model quota).
// Starts an isolated `opencode serve` with its own temp profile/database and a real
// provider API key from DEEPSEEK_API_KEY (or OPENCODE_API_KEY for other providers), runs ONE small build mission in normal mode
// spawned with explicit TowerSpawn `model`, lets the worker act on Tower's own brief
// (no scripted lines), and verifies completion + persisted mission.model + TowerMerge
// dryRun structure. Fails once (no retries) on quota/model/timeout/budget errors.

import { execFile, spawn } from "node:child_process";
import http from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const projectRoot = resolve(
  process.env.TOWER_PROJECT ?? fileURLToPath(new URL("../..", import.meta.url)),
);
const modelRef = process.env.TOWER_MODEL ?? "deepseek/deepseek-v4-flash";
const slashIndex = modelRef.indexOf("/");
if (slashIndex <= 0 || slashIndex === modelRef.length - 1) {
  throw new Error(`TOWER_MODEL must look like provider/id, got: ${modelRef}`);
}
const providerID = modelRef.slice(0, slashIndex);
const modelID = modelRef.slice(slashIndex + 1);
const apiKeyEnvName = providerID === "deepseek" ? "DEEPSEEK_API_KEY" : "OPENCODE_API_KEY";
const budgetUSD = Number(process.env.TOWER_SMOKE_BUDGET_USD ?? 0.28);
const workerTimeoutMs = Number(process.env.TOWER_SMOKE_TIMEOUT_MS ?? 360_000);
const evidenceDir = process.env.TOWER_SMOKE_EVIDENCE_DIR ?? join(projectRoot, ".spike", "model-smoke");
const apiKey = process.env[apiKeyEnvName];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const evidence = {
  status: "running",
  startedAt: new Date().toISOString(),
  model: modelRef,
  budgetUSD,
  checks: [],
};

let root = "";
let server = null;
let serverLog = "";
let baseURL = "";
let auth = "";
let port = 0;
let trackedSessions = [];
let trackedRepo = "";

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function redact(text) {
  let result = String(text).replace(/(server password[:\s]+)([^\s]+)/gi, "$1<REDACTED>");
  const password = serverLog.match(/server password[:\s]+([^\s]+)/i)?.[1];
  if (password) result = result.split(password).join("<REDACTED>");
  if (apiKey) result = result.split(apiKey).join("<REDACTED>");
  return result;
}

async function api(method, path, body, timeout = 30_000) {
  const response = await fetch(`${baseURL}${path}`, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${redact(text).slice(0, 1000)}`);
  return text ? JSON.parse(text) : undefined;
}

async function git(cwd, args) {
  return (await exec("git", args, { cwd, windowsHide: true })).stdout.trim();
}

async function readJSON(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeJSON(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function freePort() {
  const probe = http.createServer();
  await new Promise((done, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", done);
  });
  const allocated = probe.address().port;
  await new Promise((done) => probe.close(done));
  return allocated;
}

async function killServer() {
  const child = server;
  server = null;
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((done) => child.once("exit", done));
  if (process.platform === "win32") {
    await exec("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }).catch(() => undefined);
  } else {
    child.kill("SIGTERM");
  }
  await Promise.race([exited, sleep(5_000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
  await Promise.race([exited, sleep(3_000)]);
}

async function sessionCostUSD(sessionID) {
  try {
    const info = await api("GET", `/api/session/${sessionID}`, undefined, 10_000);
    return Number(info?.data?.cost ?? info?.cost ?? 0) || 0;
  } catch {
    return 0;
  }
}

function contextParts(message) {
  return message.parts ?? message.content ?? [];
}

function partText(part) {
  if (part.state?.status === "error" && part.state?.error?.message) return String(part.state.error.message);
  const raw = part.state?.output ?? part.state?.content ?? part.state?.error?.message ?? part.output ?? part.text ?? "";
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw.map((entry) => (typeof entry === "string" ? entry : String(entry?.text ?? JSON.stringify(entry)))).join("");
  return JSON.stringify(raw);
}

function parseToolData(text) {
  let inner = text;
  if (inner.startsWith('"')) {
    try {
      const parsed = JSON.parse(inner);
      if (typeof parsed === "string") inner = parsed;
    } catch {}
  }
  const match = inner.match(/```json\s*([\s\S]*?)\s*```/);
  if (match) {
    try {
      return JSON.parse(match[1]);
    } catch {}
  }
  try {
    const direct = JSON.parse(inner);
    if (direct && typeof direct === "object") return direct.data ?? direct;
  } catch {}
  return undefined;
}

async function contextMessages(sessionID) {
  const result = await api("GET", `/api/session/${sessionID}/context`, undefined, 20_000);
  return result?.data ?? result ?? [];
}

async function findToolCallAfter(sessionID, marker) {
  const messages = await contextMessages(sessionID);
  const start = messages.findLastIndex(
    (message) => (message.type === "user" || message.role === "user") && JSON.stringify(message).includes(marker),
  );
  if (start < 0) return undefined;
  for (let index = start + 1; index < messages.length; index += 1) {
    for (const part of contextParts(messages[index])) {
      if (part.type !== "tool") continue;
      if (part.state?.status !== "completed" && part.state?.status !== "error") continue;
      const text = partText(part);
      if (part.name === "TowerMerge" || text.includes('"ready"')) {
        return { name: part.name, status: part.state?.status, text, data: parseToolData(text) };
      }
    }
  }
  return undefined;
}

async function promptAndWaitIdle(sessionID, text, timeoutMs) {
  const marker = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  await api("POST", `/api/session/${sessionID}/prompt`, { text: `${text}\n\n[ref:${marker}]` });
  const end = Date.now() + timeoutMs;
  let inactiveSince = 0;
  while (Date.now() < end) {
    const activeResult = await api("GET", "/api/session/active", undefined, 10_000);
    if (activeResult?.data?.[sessionID]) {
      inactiveSince = 0;
    } else {
      inactiveSince ||= Date.now();
      if (Date.now() - inactiveSince >= 2_500) {
        const messages = await contextMessages(sessionID);
        const idx = messages.findLastIndex(
          (message) => (message.type === "user" || message.role === "user") && JSON.stringify(message).includes(marker),
        );
        if (idx >= 0 && messages.slice(idx + 1).some((message) => message.type === "assistant" || message.role === "assistant")) {
          return marker;
        }
        if (Date.now() - inactiveSince >= 8_000) {
          throw new Error(`session ${sessionID} went idle without an assistant reply to ${marker}`);
        }
      }
    }
    await sleep(400);
  }
  throw new Error(`session ${sessionID} did not go idle within ${timeoutMs}ms`);
}

async function main() {
  assert(apiKey, `${apiKeyEnvName} is required for the real-model smoke`);
  assert(Number.isFinite(budgetUSD) && budgetUSD > 0, "TOWER_SMOKE_BUDGET_USD must be positive");

  root = await mkdtemp(join(tmpdir(), "tower model smoke "));
  const repo = join(root, "repo");
  const profile = join(root, "profile");
  await mkdir(join(profile, "config", "opencode"), { recursive: true });
  await mkdir(repo, { recursive: true });
  await git(repo, ["init", "-b", "main"]);
  await git(repo, ["config", "user.email", "tower@example.invalid"]);
  await git(repo, ["config", "user.name", "Tower Model Smoke"]);
  await writeFile(join(repo, "README.md"), "# Model smoke\n", "utf8");
  await writeFile(join(repo, ".gitignore"), ".tower/\n", "utf8");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "fixture init"]);

  port = await freePort();
  baseURL = `http://127.0.0.1:${port}`;
  const opencodeExecutable =
    process.env.OPENCODE_EXE ??
    (process.platform === "win32"
      ? join(process.env.APPDATA ?? "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe")
      : "opencode");
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: modelRef,
    plugins: [{ package: projectRoot.replaceAll("\\", "/"), options: { ticketGraph: false } }],
    permission: { shell: "allow", edit: "allow" },
    providers: {
      [providerID]: {
        name: providerID,
        env: [apiKeyEnvName],
        models: {
          [modelID]: {
            name: modelID,
            limit: { context: 128_000, output: 8_192 },
            cost: { input: 0.15, output: 0.6, cache: { read: 0.003, write: 0.15 } },
            capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true },
          },
        },
      },
    },
  };
  await writeJSON(join(profile, "config", "opencode", "opencode.json"), config);

  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(profile, "config"),
    XDG_DATA_HOME: join(profile, "data"),
    XDG_CACHE_HOME: join(profile, "cache"),
    XDG_STATE_HOME: join(profile, "state"),
    OPENCODE_DB: join(profile, "opencode.db"),
  };
  server = spawn(opencodeExecutable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: profile,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => {
    serverLog += chunk.toString();
  });
  server.stderr.on("data", (chunk) => {
    serverLog += chunk.toString();
  });

  const serverDeadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < serverDeadline) {
    if (server.exitCode !== null) throw new Error(`opencode serve exited ${server.exitCode}: ${redact(serverLog).slice(-2000)}`);
    const match = serverLog.match(/server password[:\s]+([^\s]+)/i);
    if (match) {
      auth = `Basic ${Buffer.from(`opencode:${match[1]}`).toString("base64")}`;
      try {
        const health = await fetch(`${baseURL}/api/info`, { headers: { authorization: auth }, signal: AbortSignal.timeout(3_000) });
        if (health.ok) {
          ready = true;
          break;
        }
      } catch {}
    }
    await sleep(500);
  }
  if (!ready) throw new Error(`isolated server not healthy: ${redact(serverLog).slice(-2000)}`);

  const catalogDeadline = Date.now() + 60_000;
  let modelAvailable = false;
  while (Date.now() < catalogDeadline) {
    try {
      const models = await api("GET", "/api/model", undefined, 10_000);
      const entry = (models?.data ?? []).find(
        (item) => item.providerID === providerID && (item.id === modelID || item.modelID === modelID),
      );
      if (entry) {
        modelAvailable = entry.enabled !== false;
        break;
      }
    } catch {}
    await sleep(1000);
  }
  if (!modelAvailable) {
    throw new Error(`model ${modelRef} not found or disabled in catalog before spending tokens`);
  }
  evidence.checks.push("catalog precheck passed without model tokens");

  const towerSession = await api("POST", "/api/session", {
    location: { directory: repo },
    agent: "general",
    model: { providerID, id: modelID },
    title: "Tower real model smoke controller",
  });
  const towerID = towerSession.data.id;
  trackedSessions = [towerID];
  trackedRepo = repo;
  evidence.towerSessionID = towerID;
  await api("POST", `/api/session/${towerID}/command`, { name: "tower", text: "on" });
  await sleep(1000);

  const spawnModelArg = { providerID, id: modelID };
  const controllerPrompt = [
    "You are operating Tower. Do these two steps using your Tower tools (they run via the execute Code Mode tool as tools.TowerPlan / tools.TowerSpawn):",
    `1. Call TowerPlan with {"missions":[{"id":"smoke","title":"smoke","scope":["smoke.txt"],"tasks":["create smoke.txt and commit"]}]}.`,
    `2. Immediately after it succeeds, call TowerSpawn with {"missionID":"smoke","model":${JSON.stringify(spawnModelArg)}}.`,
    "Do not write files or implement the mission yourself. After both calls finish, reply OK.",
  ].join("\n");
  await promptAndWaitIdle(towerID, controllerPrompt, 120_000);

  let mission = await readMission(repo, "smoke");
  if (mission?.status !== "active" && mission?.status !== "completed") {
    throw new Error(`controller did not spawn smoke mission (status=${mission?.status ?? "missing"})`);
  }
  if (!mission.owner) throw new Error("smoke mission has no worker session");
  evidence.workerSessionID = mission.owner;
  trackedSessions.push(mission.owner);
  assert(mission.model?.providerID === providerID && mission.model?.id === modelID, "mission.model persisted the explicit model");
  evidence.checks.push("TowerPlan + TowerSpawn with explicit model succeeded; mission.model persisted");

  const workerDeadline = Date.now() + workerTimeoutMs;
  let workerIdleTicks = 0;
  while (Date.now() < workerDeadline) {
    mission = await readMission(repo, "smoke");
    if (mission?.status === "completed") break;
    const totalCost = (await sessionCostUSD(towerID)) + (await sessionCostUSD(mission.owner));
    if (totalCost > budgetUSD) {
      throw new Error(`smoke cost $${totalCost.toFixed(4)} exceeded budget $${budgetUSD}`);
    }
    const active = await api("GET", "/api/session/active", undefined, 10_000).catch(() => ({ data: {} }));
    if (active?.data?.[mission.owner]) {
      workerIdleTicks = 0;
    } else {
      workerIdleTicks += 1;
      if (workerIdleTicks >= 8) {
        throw new Error(`worker session idle without completing mission (status=${mission?.status}, blockers=${JSON.stringify(mission?.blockers)})`);
      }
    }
    await sleep(2000);
  }
  if (mission?.status !== "completed") {
    throw new Error(`worker timed out after ${workerTimeoutMs}ms (status=${mission?.status})`);
  }
  const workerWorktree = mission.worktree;
  assert(workerWorktree && existsSync(join(workerWorktree, "smoke.txt")), "worker created smoke.txt in its worktree");
  const content = (await readFile(join(workerWorktree, "smoke.txt"), "utf8")).trim();
  assert(content.length > 0, "smoke.txt is non-empty");
  evidence.checks.push({ workerCompletedWithoutScriptedLines: true, smokeFileBytes: content.length });

  const mergeMarker = await promptAndWaitIdle(
    towerID,
    'Call TowerMerge now with exactly {"missionID":"smoke","dryRun":true} (via tools.TowerMerge in execute). Do not call non-dryRun merge. After it returns, reply DONE.',
    90_000,
  );
  const mergeTool = await findToolCallAfter(towerID, mergeMarker);
  assert(mergeTool && mergeTool.data && typeof mergeTool.data.ready === "boolean" && Array.isArray(mergeTool.data.blocks), `TowerMerge dryRun returned expected structure: ${JSON.stringify(mergeTool)?.slice(0, 400)}`);
  evidence.checks.push({ dryRunStructure: { ready: mergeTool.data.ready, blocks: mergeTool.data.blocks } });
  evidence.costUSD = (await sessionCostUSD(towerID)) + (await sessionCostUSD(mission.owner));
  assert(evidence.costUSD <= budgetUSD, `total cost $${evidence.costUSD} exceeded budget $${budgetUSD}`);
  evidence.status = "passed";
}

async function readMission(directory, missionID) {
  return readJSON(join(directory, ".tower", "comms", "missions", `${missionID}.json`));
}

try {
  await main();
} catch (error) {
  evidence.status = "failed";
  evidence.error = redact(error.stack ?? String(error));
  for (const sessionID of trackedSessions) {
    try {
      const info = await api("GET", `/api/session/${sessionID}`, undefined, 10_000);
      const messages = await contextMessages(sessionID);
      evidence.sessions ??= {};
      evidence.sessions[sessionID] = {
        outcome: info?.data?.outcome ?? info?.outcome,
        cost: info?.data?.cost ?? info?.cost,
        lastMessages: messages.slice(-4).map((message) => ({
          type: message.type ?? message.role,
          parts: contextParts(message).map((part) =>
            part.type === "tool"
              ? { type: "tool", name: part.name, status: part.state?.status, text: partText(part).slice(0, 600) }
              : { type: part.type, text: String(part.text ?? "").slice(0, 600) },
          ),
        })),
      };
    } catch (diagError) {
      evidence.sessions = evidence.sessions ?? {};
      evidence.sessions[sessionID] = { diagnosticError: String(diagError) };
    }
  }
  if (trackedRepo) {
    const mission = await readMission(trackedRepo, "smoke").catch(() => undefined);
    if (mission) evidence.mission = { status: mission.status, blockers: mission.blockers, notes: mission.notes?.slice(-3) };
  }
  evidence.serverLogTail = redact(serverLog).slice(-3000);
  console.error(`MODEL SMOKE FAIL (no retry): ${evidence.error}`);
  console.error(`Last session context saved to evidence.`);
  process.exitCode = 1;
} finally {
  evidence.finishedAt = new Date().toISOString();
  await killServer().catch(() => undefined);
  if (root) {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch((error) => {
      console.error(`temp cleanup warning: ${error.message}`);
    });
  }
  await mkdir(evidenceDir, { recursive: true }).catch(() => undefined);
  await writeFile(join(evidenceDir, "evidence.json"), redact(JSON.stringify(evidence, null, 2)) + "\n", "utf8").catch(() => undefined);
  console.log(`Model smoke ${evidence.status}; evidence at ${join(evidenceDir, "evidence.json")}`);
}
