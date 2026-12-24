#!/usr/bin/env node
// Zero-token E2E: real isolated `opencode serve` backed by a local OpenAI-compatible
// mock HTTP server. Exercises default-mode (ticketGraph: false) TowerSpawn model override,
// TowerSpawnFrontier, cross-location .tower sharing, TowerComplete/TowerReview/TowerMerge,
// TowerMerge dryRun, model-unavailable precheck, advanceAfterMerge without auto-spawn, and
// an actual server kill/restart cycle. Requires no provider API key or model quota.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
const evidenceDir = process.env.TOWER_MOCK_EVIDENCE_DIR ?? join(projectRoot, ".spike", "mock-e2e");
const providerID = "mockprov";
const defaultModelID = "mock-model";
const overrideModelID = "mock-model-2";
const timeoutMs = Number(process.env.TOWER_MOCK_E2E_TIMEOUT_MS ?? 300_000);
const deadline = Date.now() + timeoutMs;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const evidence = {
  status: "running",
  startedAt: new Date().toISOString(),
  projectRoot,
  profileIsolation: {},
  checks: [],
  mockRequests: [],
  errors: [],
};

let root = "";
let mockServer = null;
let mockBaseURL = "";
let server = null;
let serverLog = "";
let baseURL = "";
let auth = "";
let port = 0;

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function noteCheck(name, detail) {
  evidence.checks.push({ name, ok: true, detail, at: new Date().toISOString() });
  console.log(`OK ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
}

const knownPasswords = new Set();

function redact(text) {
  let result = String(text).replace(/(server password[:\s]+)([^\s]+)/gi, "$1<REDACTED>");
  for (const password of knownPasswords) {
    if (password) result = result.split(password).join("<REDACTED>");
  }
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
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

async function git(cwd, args) {
  const result = await exec("git", args, { cwd, windowsHide: true });
  return result.stdout.trim();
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

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : String(part?.text ?? ""))).join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

function toOpenAIToolCall(step, callID) {
  if (step.name.startsWith("Tower")) {
    const code = [
      "try {",
      `  return await tools.${step.name}(${JSON.stringify(step.args ?? {})});`,
      "} catch (error) {",
      '  return "TOWER_ERROR: " + (error && error.message ? error.message : String(error));',
      "}",
    ].join("\n");
    return {
      id: callID,
      type: "function",
      function: { name: "execute", arguments: JSON.stringify({ code }) },
    };
  }
  return {
    id: callID,
    type: "function",
    function: { name: step.name, arguments: JSON.stringify(step.args ?? {}) },
  };
}

function workerSteps(missionID, filePath) {
  const escapedPath = filePath.replaceAll("\\", "/").replaceAll("'", "");
  const content = `// mock worker for ${missionID}\\n`;
  const nodeScript = [
    `const fs=require('fs'),path=require('path'),cp=require('child_process');`,
    `const file='${escapedPath}';`,
    `fs.mkdirSync(path.dirname(file),{recursive:true});`,
    `fs.writeFileSync(file,'${content}');`,
    `cp.execFileSync('git',['add','--',file]);`,
    `if(cp.spawnSync('git',['diff','--cached','--quiet']).status!==0)cp.execFileSync('git',['commit','-m','mock-${missionID}']);`,
  ].join("");
  return [
    { name: "shell", args: { command: `node -e "${nodeScript}"` } },
    {
      name: "TowerComplete",
      args: { missionID, summary: `mock worker finished ${missionID}`, tasksDone: ["t1"] },
    },
  ];
}

function decideSteps(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) return { steps: [], key: "empty" };
  const lastUserText = textOfContent(messages[lastUserIndex].content);
  const after = messages.slice(lastUserIndex + 1);
  const completedToolCalls = after.filter((message) => message.role === "tool").length;

  let steps = [];
  let segmentTag = lastUserText;
  const markerIndex = lastUserText.indexOf("MOCK_STEPS ");
  if (markerIndex >= 0) {
    const jsonLine = lastUserText.slice(markerIndex + "MOCK_STEPS ".length).split("\n")[0].trim();
    const envelope = JSON.parse(jsonLine);
    steps = envelope.steps;
    segmentTag = `nonce:${envelope.nonce}`;
  } else if (lastUserText.includes("You are the Tower worker")) {
    const missionMatch = lastUserText.match(/Mission ([A-Za-z0-9_-]+):/);
    const scopeMatch = lastUserText.match(/Scope \(edit only these paths\): ([^\n,]+)/);
    if (!missionMatch) return { steps: [], key: segmentTag };
    steps = workerSteps(missionMatch[1], scopeMatch ? scopeMatch[1].trim() : `src/${missionMatch[1]}.ts`);
  } else if (lastUserText.includes("You are the independent Tower reviewer")) {
    const missionMatch = lastUserText.match(/Mission ([A-Za-z0-9_-]+):/);
    if (!missionMatch) return { steps: [], key: segmentTag };
    steps = [
      {
        name: "TowerReview",
        args: { missionID: missionMatch[1], status: "clean", summary: "mock reviewer clean" },
      },
    ];
  } else if (lastUserText.includes("Resume mission ")) {
    const missionMatch = lastUserText.match(/Resume mission ([A-Za-z0-9_-]+)\./);
    if (!missionMatch) return { steps: [], key: segmentTag };
    steps = workerSteps(missionMatch[1], `src/${missionMatch[1]}.ts`);
  }

  if (completedToolCalls >= steps.length) return { steps: [], done: true, key: segmentTag };
  const prefix = createHash("sha1").update(segmentTag).digest("hex").slice(0, 12);
  return { steps, next: steps[completedToolCalls], callID: `call_${prefix}_${completedToolCalls}`, done: false };
}

function sendMockResponse(res, body) {
  const decided = decideSteps(body);
  evidence.mockRequests.push({
    at: new Date().toISOString(),
    model: body.model,
    stream: body.stream === true,
    done: decided.done,
    nextTool: decided.next?.name ?? null,
  });

  const responseBase = {
    id: `chatcmpl-${Math.random().toString(36).slice(2, 10)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model,
  };

  if (decided.next) {
    const toolCall = toOpenAIToolCall(decided.next, decided.callID);
    if (body.stream) {
      const first = {
        ...responseBase,
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: null, tool_calls: [{ index: 0, ...toolCall }] },
            finish_reason: null,
          },
        ],
      };
      const last = {
        ...responseBase,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ...responseBase,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: null, tool_calls: [toolCall] },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
    return;
  }

  const text = decided.done ? "DONE" : "OK";
  if (body.stream) {
    const first = {
      ...responseBase,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    };
    const last = {
      ...responseBase,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    };
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      ...responseBase,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
  );
}

function startMockProvider() {
  return new Promise((resolvePromise, reject) => {
    mockServer = http.createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        if (req.method === "POST" && req.url?.includes("chat/completions")) {
          try {
            sendMockResponse(res, JSON.parse(raw));
          } catch (error) {
            evidence.errors.push({ type: "mock-server", error: error.stack ?? String(error) });
            if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: error.message, type: "server_error" } }));
          }
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
      });
    });
    mockServer.once("error", reject);
    mockServer.listen(0, "127.0.0.1", async () => {
      mockBaseURL = `http://127.0.0.1:${mockServer.address().port}/v1`;
      resolvePromise();
    });
  });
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

async function spawnOpenCodeServer(portNumber, profile) {
  serverLog = "";
  const opencodeExecutable =
    process.env.OPENCODE_EXE ??
    (process.platform === "win32"
      ? join(process.env.APPDATA ?? "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe")
      : "opencode");
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(profile, "config"),
    XDG_DATA_HOME: join(profile, "data"),
    XDG_CACHE_HOME: join(profile, "cache"),
    XDG_STATE_HOME: join(profile, "state"),
    OPENCODE_DB: join(profile, "opencode.db"),
  };
  delete env.OPENCODE_API_KEY;
  server = spawn(
    opencodeExecutable,
    ["serve", "--hostname", "127.0.0.1", "--port", String(portNumber)],
    { cwd: profile, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  server.stdout.on("data", (chunk) => {
    serverLog += chunk.toString();
  });
  server.stderr.on("data", (chunk) => {
    serverLog += chunk.toString();
  });
  baseURL = `http://127.0.0.1:${portNumber}`;
  for (let attempt = 0; attempt < 180; attempt += 1) {
    if (server.exitCode !== null) {
      throw new Error(`opencode serve exited ${server.exitCode}: ${redact(serverLog).slice(-3000)}`);
    }
    const match = serverLog.match(/server password[:\s]+([^\s]+)/i);
    if (match) {
      knownPasswords.add(match[1]);
      auth = `Basic ${Buffer.from(`opencode:${match[1]}`).toString("base64")}`;
      try {
        const health = await fetch(`${baseURL}/api/info`, {
          headers: { authorization: auth },
          signal: AbortSignal.timeout(3_000),
        });
        if (health.ok) return;
      } catch {}
    }
    await sleep(500);
  }
  throw new Error(`opencode serve did not become healthy: ${redact(serverLog).slice(-3000)}`);
}

function contextParts(message) {
  return message.parts ?? message.content ?? [];
}

function partText(part) {
  if (part.state?.status === "error" && part.state?.error?.message) {
    return String(part.state.error.message);
  }
  const raw = part.state?.output ?? part.state?.content ?? part.state?.error?.message ?? part.output ?? part.text ?? "";
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw.map((entry) => (typeof entry === "string" ? entry : String(entry?.text ?? JSON.stringify(entry)))).join("");
  return JSON.stringify(raw);
}

function parseToolText(text) {
  let inner = text;
  if (inner.startsWith('"')) {
    try {
      const parsed = JSON.parse(inner);
      if (typeof parsed === "string") inner = parsed;
    } catch {}
  }
  const fenced = inner.match(/```json\n([\s\S]*?)\n```/);
  let data;
  if (fenced) {
    try {
      data = JSON.parse(fenced[1]);
    } catch {}
  }
  return { text: inner, data, error: inner.startsWith("TOWER_ERROR:") ? inner : undefined };
}

async function replyPendingPermissions(sessionID) {
  try {
    const result = await api("GET", `/api/session/${sessionID}/permission`, undefined, 5_000);
    for (const item of result?.data ?? []) {
      await api("POST", `/api/session/${sessionID}/permission/${item.id}/reply`, { reply: "once" }, 5_000).catch(
        () => undefined,
      );
    }
  } catch {}
}

async function sessionActive(sessionID) {
  const active = await api("GET", "/api/session/active", undefined, 10_000);
  return Boolean(active?.data?.[sessionID]);
}

async function contextMessages(sessionID) {
  const result = await api("GET", `/api/session/${sessionID}/context`, undefined, 20_000);
  return result?.data ?? result ?? [];
}

async function runSteps(sessionID, steps, limitMs = 120_000) {
  const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await api("POST", `/api/session/${sessionID}/prompt`, {
    text: `MOCK_STEPS ${JSON.stringify({ nonce, steps })}`,
  });
  const end = Date.now() + Math.min(limitMs, Math.max(5_000, deadline - Date.now()));
  while (Date.now() < end) {
    await replyPendingPermissions(sessionID);
    const messages = await contextMessages(sessionID);
    const targetIndex = messages.findLastIndex(
      (message) => (message.type === "user" || message.role === "user") && JSON.stringify(message).includes(nonce),
    );
    if (targetIndex >= 0) {
      const segment = messages.slice(targetIndex + 1);
      const toolParts = segment.flatMap((message) =>
        contextParts(message).filter((part) => part.type === "tool"),
      );
      const doneText = segment.some((message) =>
        contextParts(message).some((part) => part.type === "text" && String(part.text ?? "").trim() === "DONE"),
      );
      const active = await sessionActive(sessionID).catch(() => true);
      if ((doneText || toolParts.some((part) => part.state?.status === "error")) && !active) {
        return toolParts.map((part) => ({
          name: part.name ?? part.tool,
          status: part.state?.status ?? "unknown",
          ...parseToolText(partText(part)),
        }));
      }
    }
    await sleep(400);
  }
  const messages = await contextMessages(sessionID).catch(() => []);
  throw new Error(
    `timeout running mock steps (${steps.map((step) => step.name).join(",")}) on ${sessionID}: ${JSON.stringify(messages).slice(-2000)}`,
  );
}

async function runOne(sessionID, name, args, expectedError) {
  const results = await runSteps(sessionID, [{ name, args }], 150_000);
  assert(results.length > 0, `no tool result for ${name}: ${JSON.stringify(results)}`);
  const result = results[results.length - 1];
  if (expectedError) {
    assert(
      result.text.includes(expectedError) || (result.error ?? "").includes(expectedError),
      `expected ${name} to report ${expectedError}, got: ${result.text.slice(0, 500)}`,
    );
    return result;
  }
  assert(
    result.status !== "error" && !result.error,
    `${name} failed unexpectedly: status=${result.status} ${result.text.slice(0, 800)}`,
  );
  return result;
}

async function towerCommand(sessionID, text) {
  await api("POST", `/api/session/${sessionID}/command`, { name: "tower", text });
  await sleep(500);
}

async function readMission(directory, missionID) {
  return readJSON(join(directory, ".tower", "comms", "missions", `${missionID}.json`));
}

async function waitFor(label, check, limitMs = 150_000) {
  const end = Date.now() + limitMs;
  let lastError;
  while (Date.now() < end && Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(400);
  }
  throw new Error(`timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function waitMissionCompleted(directory, missionID) {
  return waitFor(`mission ${missionID} completed`, async () => {
    const mission = await readMission(directory, missionID);
    if (mission?.status === "completed") return mission;
    if (mission && (mission.status === "blocked" || mission.status === "abandoned")) {
      throw new Error(`mission ${missionID} entered ${mission.status}: ${JSON.stringify(mission.blockers)}`);
    }
    return undefined;
  });
}

async function waitReviewClean(directory, missionID) {
  return waitFor(`review clean for ${missionID}`, async () => {
    const review = await readJSON(join(directory, ".tower", "comms", "reviews", `${missionID}.json`));
    return review?.status === "clean" && review?.merge === "merge" ? review : undefined;
  });
}

async function tryMergeOnce(towerID, missionID) {
  const results = await runSteps(towerID, [{ name: "TowerMerge", args: { missionID } }], 120_000);
  assert(results.length > 0, `no TowerMerge tool result for ${missionID}`);
  return results[results.length - 1];
}

async function reviewAndMerge(directory, towerID, missionID) {
  await runOne(towerID, "TowerMission", { missionID, action: "review" });
  await waitReviewClean(directory, missionID);
  let merged = await tryMergeOnce(towerID, missionID);
  for (let attempt = 0; attempt < 2 && merged.error; attempt += 1) {
    if (!merged.text.includes("stale-base")) break;
    await runOne(towerID, "TowerRebase", { missionID });
    merged = await tryMergeOnce(towerID, missionID);
    if (merged.error && merged.text.includes("review")) {
      await runOne(towerID, "TowerMission", { missionID, action: "review" });
      await waitReviewClean(directory, missionID);
      merged = await tryMergeOnce(towerID, missionID);
    }
  }
  assert(merged.status !== "error" && !merged.error, `TowerMerge ${missionID} failed: ${merged.text.slice(0, 500)}`);
  const mission = await readMission(directory, missionID);
  assert(mission?.status === "merged", `mission ${missionID} status after merge is ${mission?.status}`);
  return { merged: merged.data, mission };
}

async function main() {
  assert(Date.now() < deadline, "invalid timeout budget");
  root = await mkdtemp(join(tmpdir(), "tower mock e2e "));
  const repo = join(root, "repo with spaces");
  const profile = join(root, "profile");
  await mkdir(join(profile, "config", "opencode"), { recursive: true });
  await mkdir(repo, { recursive: true });
  await git(repo, ["init", "-b", "main"]);
  await git(repo, ["config", "user.email", "tower@example.invalid"]);
  await git(repo, ["config", "user.name", "Tower Mock E2E"]);
  await git(repo, ["config", "core.autocrlf", "true"]);
  await writeFile(join(repo, "README.md"), "# Mock E2E\r\n", "utf8");
  await writeFile(join(repo, ".gitignore"), ".tower/\r\n", "utf8");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src", ".gitkeep"), "", "utf8");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "fixture init"]);

  await startMockProvider();
  port = await freePort();
  const pluginEntry = {
    package: projectRoot.replaceAll("\\", "/"),
    options: { ticketGraph: false, autoSpawn: true },
  };
  const modelEntry = (name) => ({
    name,
    limit: { context: 100_000, output: 8192 },
    capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true },
  });
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: `${providerID}/${defaultModelID}`,
    plugins: [pluginEntry],
    providers: {
      [providerID]: {
        name: "Local Mock Provider",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: mockBaseURL, apiKey: "mock-key" },
        models: {
          [defaultModelID]: modelEntry("Mock Model"),
          [overrideModelID]: modelEntry("Mock Model 2"),
        },
      },
    },
    permission: { shell: "allow", edit: "allow" },
  };
  await writeJSON(join(profile, "config", "opencode", "opencode.json"), config);
  evidence.profileIsolation = {
    root,
    repo,
    profile,
    database: join(profile, "opencode.db"),
    port,
    pluginOptions: pluginEntry.options,
  };

  await spawnOpenCodeServer(port, profile);
  const towerSession = await api("POST", "/api/session", {
    location: { directory: repo },
    agent: "general",
    model: { providerID, id: defaultModelID },
    title: "Tower mock E2E controller",
  });
  const towerID = towerSession.data.id;
  evidence.towerSessionID = towerID;
  await towerCommand(towerID, "on");
  await waitFor("Tower mode on", async () => (await readJSON(join(repo, ".tower", "comms", "state.json")))?.mode === "on");

  await waitFor("mock models in catalog", async () => {
    const models = await api("GET", "/api/model");
    const list = models?.data ?? [];
    return list.some((item) => item.providerID === providerID && item.id === overrideModelID && item.enabled !== false);
  });

  const planned = await runOne(towerID, "TowerPlan", {
    missions: [
      { id: "alpha", title: "Alpha mock feature", scope: ["src/alpha.ts"], tasks: ["write alpha"] },
      { id: "beta", title: "Beta mock feature", scope: ["src/beta.ts"], tasks: ["write beta"] },
      { id: "gamma", title: "Gamma mock feature", scope: ["src/gamma.ts"], deps: ["alpha", "beta"], tasks: ["write gamma"] },
    ],
  });
  assert(planned.data, "TowerPlan returned data");

  const spawnAlpha = await runOne(towerID, "TowerSpawn", {
    missionID: "alpha",
    model: { providerID, id: overrideModelID },
  });
  assert(spawnAlpha.data?.sessionID, "TowerSpawn alpha returned sessionID");
  evidence.alphaWorkerSessionID = spawnAlpha.data.sessionID;

  const frontierResult = await runOne(towerID, "TowerSpawnFrontier", {});
  const frontierData = frontierResult.data;
  assert(frontierData.spawned.some((entry) => entry.missionID === "beta"), `frontier spawned beta in normal mode: ${JSON.stringify(frontierData)}`);
  assert(frontierData.blocked.some((entry) => entry.missionID === "gamma" && entry.reason === "deps-unmerged"), "frontier blocks gamma on deps in normal mode");
  noteCheck("TowerSpawn model override + TowerSpawnFrontier decoupled from ticketGraph", {
    alphaModel: (await readMission(repo, "alpha"))?.model,
    frontierSpawned: frontierData.spawned.map((entry) => entry.missionID),
    frontierBlocked: frontierData.blocked,
  });

  // Kill and restart the real server mid-flight using the same profile and OPENCODE_DB.
  await killServer();
  await spawnOpenCodeServer(port, profile);
  const persistedAlpha = await readMission(repo, "alpha");
  assert(persistedAlpha?.model?.id === overrideModelID, `mission.model persisted across restart: ${JSON.stringify(persistedAlpha?.model)}`);
  const stateAfterRestart = await readJSON(join(repo, ".tower", "comms", "state.json"));
  assert(stateAfterRestart?.mode === "on" && stateAfterRestart?.ownerSessionID === towerID, "state.json mode and owner survive restart");
  noteCheck("server kill/restart persistence", { alphaModel: persistedAlpha.model, ownerSessionID: stateAfterRestart.ownerSessionID });

  for (const missionID of ["alpha", "beta"]) {
    const mission = await readMission(repo, missionID);
    if (mission.status !== "completed") {
      const workerActive = await sessionActive(mission.owner).catch(() => false);
      if (!workerActive) {
        await runOne(towerID, "TowerMission", { missionID, action: "resume" });
      }
    }
    await waitMissionCompleted(repo, missionID);
  }
  const usedModelsForAlpha = evidence.mockRequests.filter((entry) => entry.model === overrideModelID);
  assert(usedModelsForAlpha.length > 0, "worker requests actually used overrideModel ID");
  noteCheck("2 parallel build missions completed (cross-location TowerComplete)", {
    alphaUsedOverrideRequests: usedModelsForAlpha.length,
  });

  const dryRun = await runOne(towerID, "TowerMerge", { missionID: "alpha", dryRun: true });
  assert(dryRun.data?.ready === false && Array.isArray(dryRun.data.blocks) && dryRun.data.blocks[0]?.reason, "dryRun before review reports ready=false with block reason");
  assert((await readMission(repo, "alpha"))?.status === "completed", "dryRun did not change mission status");

  await runOne(
    towerID,
    "TowerSpawn",
    { missionID: "gamma", model: { providerID, id: "no-such-model" } },
    "model-unavailable",
  );
  assert((await readMission(repo, "gamma"))?.status === "planned", "model-unavailable left gamma planned");
  assert(!(await git(repo, ["branch", "--list", "*gamma*"])), "model-unavailable created no branch");
  noteCheck("TowerMerge dryRun gate precheck + TowerSpawn model-unavailable precheck", {
    dryRunBlock: dryRun.data.blocks[0].reason,
  });

  const alphaMerged = await reviewAndMerge(repo, towerID, "alpha");
  assert(Array.isArray(alphaMerged.merged?.newlyReady), "TowerMerge result exposes newlyReady array");
  assert(!alphaMerged.merged.newlyReady.some((entry) => entry.id === "gamma"), "gamma still blocked until beta merges");
  const betaMerged = await reviewAndMerge(repo, towerID, "beta");
  assert(betaMerged.merged?.newlyReady?.some((entry) => entry.id === "gamma"), "advanceAfterMerge reports gamma newlyReady in normal mode");
  assert(betaMerged.merged?.spawned?.length === 0, "autoSpawn does not spawn in normal mode even when configured true");
  assert((await readMission(repo, "gamma"))?.status === "planned", "gamma stays planned without auto-spawn in normal mode");
  noteCheck("review -> TowerMerge -> advanceAfterMerge reports newlyReady without auto-spawn in normal mode", {
    alphaMergeNewlyReady: alphaMerged.merged?.newlyReady,
    betaMergeNewlyReady: betaMerged.merged?.newlyReady,
  });

  const frontierGamma = await runOne(towerID, "TowerSpawnFrontier", {});
  assert(frontierGamma.data?.spawned?.some((entry) => entry.missionID === "gamma"), "frontier spawns gamma once deps merged");
  await waitMissionCompleted(repo, "gamma");
  await reviewAndMerge(repo, towerID, "gamma");

  for (const file of ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"]) {
    assert(existsSync(join(repo, file)), `${file} exists in main checkout after merges`);
  }
  const statusLog = await git(repo, ["status", "--short"]);
  assert(statusLog === "", `main checkout clean after merges: ${statusLog}`);
  const mergeCount = Number(await git(repo, ["rev-list", "--merges", "--count", "HEAD"]));
  assert(mergeCount === 3, `expected 3 --no-ff merge commits on base main, got ${mergeCount}`);
  const branchTips = await git(repo, ["branch", "--merged", "main"]);
  for (const branch of ["feat/alpha-mock-feature", "feat/beta-mock-feature"]) {
    assert(branchTips.includes(branch), `${branch} merged into main history`);
  }
  noteCheck("base history has 3 merge commits and merged mission branches", { mergeCount });
  const remainingWorkerWorktrees = (await Promise.all(["alpha", "beta", "gamma"].map(async (id) => (await readMission(repo, id))?.worktree))).filter(Boolean);
  for (const worktreeDir of remainingWorkerWorktrees) {
    assert(!existsSync(join(worktreeDir, ".tower", "comms")), `no separate .tower/comms inside worktree ${worktreeDir}`);
  }

  const teardown = await runOne(towerID, "TowerTeardown", {});
  await waitFor("all worktrees removed after teardown", async () => {
    const worktreeList = await git(repo, ["worktree", "list"]);
    return worktreeList.split("\n").filter(Boolean).length === 1;
  }, 30_000);
  noteCheck("TowerTeardown removes worktrees", { result: teardown.data });
  await towerCommand(towerID, "status");
  await waitFor("tower status command output", async () => {
    const inbox = await api("GET", `/api/session/${towerID}/inbox`);
    return (inbox?.data ?? []).some((item) => item.type === "synthetic" && String(item.payload?.text ?? "").startsWith("Tower: on"));
  });

  evidence.status = "passed";
}

try {
  await main();
} catch (error) {
  evidence.status = "failed";
  evidence.errors.push({ error: error.stack ?? String(error) });
  console.error(`MOCK E2E FAIL: ${error.stack ?? error}`);
  console.error(redact(serverLog).slice(-4000));
  process.exitCode = 1;
} finally {
  evidence.finishedAt = new Date().toISOString();
  await killServer().catch(() => undefined);
  if (mockServer) await new Promise((done) => mockServer.close(done)).catch(() => undefined);
  if (root) {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch((error) => {
      console.error(`temp cleanup warning: ${error.message}`);
    });
  }
  await mkdir(evidenceDir, { recursive: true }).catch(() => undefined);
  await writeFile(
    join(evidenceDir, "evidence.json"),
    redact(JSON.stringify(evidence, null, 2)) + "\n",
    "utf8",
  ).catch(() => undefined);
  console.log(`Mock E2E ${evidence.status}; evidence at ${join(evidenceDir, "evidence.json")}`);
}
