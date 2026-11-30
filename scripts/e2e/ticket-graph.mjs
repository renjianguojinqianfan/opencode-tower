import { execFile, spawn } from "node:child_process";
import { createServer } from "node:net";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const projectRoot = resolve(
  process.env.TOWER_PROJECT ?? fileURLToPath(new URL("../..", import.meta.url)),
);
const evidenceDir = process.env.TOWER_EVIDENCE_DIR ?? join(projectRoot, ".spike", "ticket-graph-e2e");
const model = process.env.TOWER_MODEL ?? "opencode-go/deepseek-v4.1-flash";
const timeoutMs = Number(process.env.TOWER_E2E_TIMEOUT_MS ?? 900_000);
const budgetUSD = Number(process.env.TOWER_E2E_BUDGET_USD ?? 2);
const bunBin =
  process.env.BUN_EXE ??
  (process.platform === "win32"
    ? join(process.env.APPDATA ?? "", "npm", "node_modules", "bun", "bin", "bun.exe")
    : "bun");
const markdownOnly = process.argv.includes("--markdown-only");
const primaryOnly = process.argv.includes("--primary-only");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const startedAt = new Date().toISOString();
const evidence = {
  startedAt,
  model,
  projectRoot,
  bunExecutable: bunBin,
  profileIsolation: {},
  primary: { status: "not-run", phases: [], tools: [] },
  markdown: { status: "not-run", phases: [], tools: [] },
  errors: [],
};
const knownSessions = new Set();
let server;
let serverLog = "";
let serverPassword = "";
let baseURL = "";
let auth = "";
let activeRun = evidence.primary;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function api(method, path, body, options = {}) {
  const response = await fetch(`${baseURL}${path}`, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: options.signal ?? AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${path} -> ${response.status}: ${text}`);
  }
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

async function waitFor(label, check, limit = timeoutMs) {
  const deadline = Date.now() + limit;
  let lastError;
  while (Date.now() < deadline) {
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

async function waitActive(sessionID) {
  return waitFor(`${sessionID} active`, async () => {
    const result = await api("GET", "/api/session/active");
    return result.data?.[sessionID] ? true : undefined;
  }, 30_000);
}

async function waitIdle(sessionID) {
  let inactiveSince = 0;
  return waitFor(`${sessionID} idle`, async () => {
    const result = await api("GET", "/api/session/active");
    if (result.data?.[sessionID]) {
      inactiveSince = 0;
      return undefined;
    }
    inactiveSince ||= Date.now();
    return Date.now() - inactiveSince >= 1200 ? true : undefined;
  }, timeoutMs + 30_000);
}

async function prompt(sessionID, text) {
  knownSessions.add(sessionID);
  await api("POST", `/api/session/${sessionID}/prompt`, { text });
  await waitActive(sessionID);
  await waitIdle(sessionID);
}

async function sessionMessages(sessionID) {
  const result = await api("GET", `/api/session/${sessionID}/context`);
  return result.data ?? result ?? [];
}

function partsOf(message) {
  return message.parts ?? message.content ?? [];
}

function toolOutput(part) {
  return JSON.stringify(part.state?.content ?? part.state?.output ?? part.output ?? "");
}

async function latestTool(sessionID, name) {
  const messages = await sessionMessages(sessionID);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].type === "user") break;
    for (const part of [...partsOf(messages[index])].reverse()) {
      if (part.type === "tool" && (!name || part.name === name || part.tool === name)) {
        return {
          name: part.name ?? part.tool ?? "unknown",
          status: part.state?.status ?? "unknown",
          output: toolOutput(part),
          error: part.state?.error?.message ?? "",
        };
      }
    }
  }
  return null;
}

async function invokeTool(sessionID, name, input, extra = "") {
  const instruction = [
    `Call the ${name} tool now with exactly this JSON:`,
    JSON.stringify(input),
    extra,
    "Do not edit files or call another Tower tool. After it returns, reply DONE.",
  ].filter(Boolean).join("\n");
  await prompt(sessionID, instruction);
  const tool = (await latestTool(sessionID, name)) ?? (await latestTool(sessionID));
  assert(tool, `no tool result recorded for ${name}`);
  assert(tool.status !== "error" && !tool.error, `${name} failed: ${tool.error}\n${tool.output}`);
  activeRun.tools.push({ name, input, result: tool, at: new Date().toISOString() });
  return tool;
}

async function towerCommand(sessionID, text) {
  await api("POST", `/api/session/${sessionID}/command`, { name: "tower", text });
  const inbox = await api("GET", `/api/session/${sessionID}/inbox`);
  return (inbox.data ?? [])
    .filter((item) => item.type === "synthetic")
    .at(-1)?.payload?.text ?? "";
}

async function freePort() {
  const listener = createServer();
  await new Promise((done, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", done);
  });
  const port = listener.address().port;
  await new Promise((done) => listener.close(done));
  return port;
}

async function startServer() {
  const profile = await mkdtemp(join(tmpdir(), "tower ticket graph profile "));
  const port = await freePort();
  baseURL = `http://127.0.0.1:${port}`;
  const configHome = join(profile, "config");
  const dataHome = join(profile, "data");
  const cacheHome = join(profile, "cache");
  const stateHome = join(profile, "state");
  const configDir = join(configHome, "opencode");
  await mkdir(configDir, { recursive: true });
  await mkdir(dataHome, { recursive: true });
  await mkdir(cacheHome, { recursive: true });
  await mkdir(stateHome, { recursive: true });
  const pluginEntry = {
    package: projectRoot.replaceAll("\\", "/"),
    options: {
      ticketGraph: true,
      autoSpawn: true,
      workItemImporter: true,
    },
  };
  const config = {
    $schema: "https://opencode.ai/config.json",
    model,
    plugins: [pluginEntry],
    agents: { explore: { disabled: true } },
    providers: {
      "opencode-go": {
        name: "OpenCode Go",
        env: ["OPENCODE_API_KEY"],
        models: {
          "deepseek-v4.1-flash": {
            name: "DeepSeek V4.1 Flash",
            limit: { context: 1_000_000, output: 384_000 },
            capabilities: {
              tools: true,
              input: ["text", "image"],
              output: ["text"],
              temperature: true,
            },
          },
        },
      },
    },
  };
  const configPath = join(configDir, "opencode.json");
  await writeJSON(configPath, config);
  const database = join(profile, "opencode.db");
  const logPath = join(profile, "server.log");
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: dataHome,
    XDG_CACHE_HOME: cacheHome,
    XDG_STATE_HOME: stateHome,
    OPENCODE_DB: database,
  };
  evidence.profileIsolation = {
    directory: profile,
    configHome,
    dataHome,
    cacheHome,
    stateHome,
    database,
    port,
    pluginOptions: pluginEntry.options,
  };
  const opencodeExecutable =
    process.env.OPENCODE_EXE ??
    (process.platform === "win32"
      ? join(process.env.APPDATA ?? "", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe")
      : "opencode");
  evidence.profileIsolation.opencodeExecutable = opencodeExecutable;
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
  await waitFor("isolated server password and health", async () => {
    if (server.exitCode !== null) {
      throw new Error(`server exited ${server.exitCode}\n${redactedServerLog()}`);
    }
    const match = serverLog.match(/server password[:\s]+([^\s]+)/i);
    if (match) serverPassword = match[1];
    if (!serverPassword) return undefined;
    auth = `Basic ${Buffer.from(`opencode:${serverPassword}`).toString("base64")}`;
    const health = await api("GET", "/api/info", undefined, { signal: AbortSignal.timeout(5_000) });
    return health ? true : undefined;
  }, 60_000);
  await writeFile(logPath, redactedServerLog(), "utf8");
  console.log(`[server] isolated profile ${profile}`);
  console.log(`[server] ${baseURL} ready`);
}

async function createRepository(label) {
  const directory = await mkdtemp(join(tmpdir(), `tower ${label} repo `));
  await git(directory, ["init", "-b", "main"]);
  await git(directory, ["config", "user.email", "tower@example.invalid"]);
  await git(directory, ["config", "user.name", "Tower E2E"]);
  await git(directory, ["config", "core.autocrlf", "true"]);
  await writeFile(join(directory, "README.md"), "# Tower ticket graph fixture\r\n", "utf8");
  await writeFile(join(directory, ".gitignore"), ".tower/\r\n", "utf8");
  await writeFile(
    join(directory, "package.json"),
    `${JSON.stringify({ name: `tower-${label}-fixture`, private: true, type: "module" }, null, 2)}\r\n`,
    "utf8",
  );
  await mkdir(join(directory, "src"), { recursive: true });
  await mkdir(join(directory, "test"), { recursive: true });
  await writeFile(join(directory, "src", ".gitkeep"), "", "utf8");
  await writeFile(join(directory, "test", ".gitkeep"), "", "utf8");
  await git(directory, ["add", "."]);
  await git(directory, ["commit", "-m", "fixture"]);
  await git(directory, ["branch", "ticket-base"]);
  return directory;
}

function primaryItems() {
  return [
    {
      id: "alpha",
      title: "Alpha feature",
      deps: [],
      acceptance: ["src/alpha.ts exports alpha() returning alpha", "test/alpha.test.ts passes"],
      scope: ["src/alpha.ts", "test/alpha.test.ts"],
      context: "Create a small TypeScript module and Bun test. Do not edit any other file.",
    },
    {
      id: "beta",
      title: "Beta feature",
      deps: [],
      acceptance: ["src/beta.ts exports beta() returning beta", "test/beta.test.ts passes"],
      scope: ["src/beta.ts", "test/beta.test.ts"],
      context: "Create a small TypeScript module and Bun test. Do not edit any other file.",
    },
    {
      id: "gamma",
      title: "Gamma feature",
      deps: ["alpha"],
      acceptance: ["src/gamma.ts imports alpha and exports gamma() returning alpha:gamma", "test/gamma.test.ts passes"],
      scope: ["src/gamma.ts", "test/gamma.test.ts"],
      context: "Alpha is already merged into main. Create a small TypeScript module and Bun test only in your scope.",
    },
    {
      id: "delta",
      title: "Delta feature",
      deps: ["beta"],
      acceptance: ["src/delta.ts imports beta and exports delta() returning beta:delta", "test/delta.test.ts passes"],
      scope: ["src/delta.ts", "test/delta.test.ts"],
      context: "Beta is already merged into main. Create a small TypeScript module and Bun test only in your scope.",
    },
  ];
}

function markdownFixture(items) {
  return [
    "# Work items",
    "",
    ...items.flatMap((item) => [
      `## ${item.id}: ${item.title}`,
      `Deps: ${item.deps.length ? item.deps.join(", ") : "none"}`,
      `Scope: ${item.scope.join(", ")}`,
      `Context: ${item.context ?? ""}`,
      "Acceptance:",
      ...item.acceptance.map((entry) => `- ${entry}`),
      "",
    ]),
  ].join("\r\n");
}

async function missionPath(directory, id) {
  return join(directory, ".tower", "comms", "missions", `${id}.json`);
}

async function reviewPath(directory, id) {
  return join(directory, ".tower", "comms", "reviews", `${id}.json`);
}

async function readMission(directory, id) {
  return readJSON(await missionPath(directory, id));
}

async function readReview(directory, id) {
  return readJSON(await reviewPath(directory, id));
}

async function readState(directory) {
  return readJSON(join(directory, ".tower", "comms", "state.json"));
}

async function phase(name, run) {
  console.log(`\n=== ${activeRun === evidence.primary ? "primary" : "markdown"}: ${name} ===`);
  const started = Date.now();
  const result = await run();
  activeRun.phases.push({ name, result, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started });
  await writeEvidence();
  console.log(`=== ${name} done ===`);
}

async function createController(directory, title) {
  const session = await api("POST", "/api/session", {
    location: { directory },
    agent: "general",
    title,
  });
  const sessionID = session.data.id;
  knownSessions.add(sessionID);
  const output = await towerCommand(sessionID, "on");
  assert(output.includes("Tower: on"), `missing /tower on output: ${output}`);
  await prompt(
    sessionID,
    "E2E driver rule: ignore Tower synthetic notifications. Never call a Tower tool unless the immediately preceding user message explicitly names that tool. Never merge, rebase, edit files, or spawn agents yourself. Reply OK.",
  );
  return sessionID;
}

async function planItems(towerID, directory, items, source) {
  await phase("preview", async () => {
    const input = source
      ? { source, format: "markdown" }
      : { items };
    const tool = await invokeTool(towerID, "TowerPlanItems", input);
    assert(tool.output.includes("no state was written"), `preview wrote state or failed:\n${tool.output}`);
    const missionsDir = join(directory, ".tower", "comms", "missions");
    const files = await readdir(missionsDir).catch(() => []);
    assert(files.length === 0, `preview created mission files: ${files.join(", ")}`);
    return { preview: tool.output };
  });
  await phase("apply", async () => {
    const input = source
      ? { source, format: "markdown", apply: true }
      : { items, apply: true };
    const tool = await invokeTool(towerID, "TowerPlanItems", input);
    for (const item of items) {
      const mission = await waitFor(`mission ${item.id}`, async () => readMission(directory, item.id));
      assert(JSON.stringify(mission.deps) === JSON.stringify(item.deps), `${item.id} deps were not persisted`);
      assert(mission.ticketStatus === "open", `${item.id} did not start as an open ticket`);
      assert(JSON.stringify(mission.acceptance) === JSON.stringify(item.acceptance), `${item.id} acceptance was not persisted`);
    }
    return { applied: items.map((item) => item.id), output: tool.output };
  });
}

async function spawnFrontier(towerID, directory, readyIDs, blockedIDs) {
  const tool = await invokeTool(towerID, "TowerSpawnFrontier", {});
  await waitFor(`frontier workers ${readyIDs.join(",")}`, async () => {
    const missions = await Promise.all(readyIDs.map((id) => readMission(directory, id)));
    return missions.every((mission) => mission?.owner) ? missions : undefined;
  });
  for (const id of blockedIDs) {
    const mission = await readMission(directory, id);
    assert(mission?.status === "planned" && !mission.owner, `${id} should remain planned and blocked`);
  }
  const combined = `${tool.output}\n${JSON.stringify(activeRun.phases.at(-1)?.result ?? {})}`;
  if (blockedIDs.length) {
    assert(combined.includes("blocked"), `frontier result did not report blocked:\n${tool.output}`);
    for (const id of blockedIDs) assert(combined.includes(id), `frontier blocked result omitted ${id}`);
  }
  return tool.output;
}

async function waitCompleted(directory, ids) {
  await waitFor(`completed ${ids.join(",")}`, async () => {
    const missions = await Promise.all(ids.map((id) => readMission(directory, id)));
    return missions.every((mission) => mission?.status === "completed" && mission.completionTip)
      ? missions
      : undefined;
  });
}

async function requestReview(towerID, directory, id) {
  await invokeTool(towerID, "TowerMission", { missionID: id, action: "review" });
  const review = await waitFor(`clean review ${id}`, async () => {
    const current = await readReview(directory, id);
    return current?.status === "clean" ? current : undefined;
  });
  const mission = await readMission(directory, id);
  assert(review.tip === mission.completionTip, `${id} review is not bound to completion tip`);
  assert(review.reviewerSessionID, `${id} has no independent reviewer session`);
  return review;
}

async function merge(towerID, directory, id) {
  let tool = await invokeTool(towerID, "TowerMerge", { missionID: id });
  if (tool.output.includes("Tower refused (stale-base)")) {
    const rebased = await invokeTool(towerID, "TowerRebase", { missionID: id });
    assert(!rebased.output.includes("Tower refused"), `${id} rebase refused: ${rebased.output}`);
    await requestReview(towerID, directory, id);
    tool = await invokeTool(towerID, "TowerMerge", { missionID: id });
  }
  assert(!tool.output.includes("Tower refused"), `${id} merge refused: ${tool.output}`);
  const mission = await waitFor(`merged ${id}`, async () => {
    const current = await readMission(directory, id);
    return current?.status === "merged" ? current : undefined;
  });
  assert(mission.mergedTip, `${id} merged without mergedTip`);
  return { mission, output: tool.output };
}

async function waitWorker(towerID, directory, id) {
  const mission = await waitFor(`auto-spawned ${id}`, async () => {
    const current = await readMission(directory, id);
    return current?.status === "active" && current.owner ? current : undefined;
  });
  return mission;
}

async function finalize(towerID, directory) {
  const tool = await invokeTool(towerID, "TowerFinalize", { target: "ticket-base" });
  assert(!tool.output.includes("Tower refused"), `TowerFinalize refused: ${tool.output}`);
  const finalReview = await waitFor("clean final review and closed tickets", async () => {
    const state = await readState(directory);
    return state?.finalReview?.status === "clean" && state.finalReview.ticketsClosed
      ? state.finalReview
      : undefined;
  });
  const missions = (await readdir(join(directory, ".tower", "comms", "missions"))).sort();
  for (const file of missions) {
    const mission = await readJSON(join(directory, ".tower", "comms", "missions", file));
    assert(mission.ticketStatus === "closed", `${mission.id} ticket was not closed`);
    assert(mission.ticketCloseIdempotencyKey, `${mission.id} has no close idempotency key`);
  }
  assert(finalReview.closedTickets.length === missions.length, "finalReview did not close every mission ticket");
  assert(finalReview.reviewerSessionID, "final review has no reviewer session");
  const reviewer = await api("GET", `/api/session/${finalReview.reviewerSessionID}`).catch(() => undefined);
  assert(reviewer?.data, "final reviewer session does not exist");
  return finalReview;
}

async function snapshot(directory) {
  const state = await readState(directory);
  const files = (await readdir(join(directory, ".tower", "comms", "missions"))).sort();
  const missions = {};
  const reviews = {};
  for (const file of files) {
    const mission = await readJSON(join(directory, ".tower", "comms", "missions", file));
    missions[mission.id] = {
      status: mission.status,
      deps: mission.deps,
      branch: mission.branch,
      owner: mission.owner,
      worktree: mission.worktree,
      completionTip: mission.completionTip,
      mergedTip: mission.mergedTip,
      reviewRound: mission.reviewRound,
      ticketStatus: mission.ticketStatus,
      ticketClosedAt: mission.ticketClosedAt,
      ticketCloseIdempotencyKey: mission.ticketCloseIdempotencyKey,
    };
    const review = await readReview(directory, mission.id);
    if (review) {
      reviews[mission.id] = {
        status: review.status,
        tip: review.tip,
        reviewerSessionID: review.reviewerSessionID,
        worktree: review.worktree,
        findings: review.findings,
      };
    }
  }
  return {
    state,
    missions,
    reviews,
    branches: (await git(directory, ["branch", "--format=%(refname:short)"])).split(/\r?\n/).sort(),
    worktrees: await git(directory, ["worktree", "list", "--porcelain"]),
    log: await git(directory, ["log", "--oneline", "--decorate", "--all", "-20"]),
  };
}

async function runScenario(label, items, source) {
  activeRun = label === "primary" ? evidence.primary : evidence.markdown;
  activeRun.status = "running";
  activeRun.items = items;
  const directory = await createRepository(label);
  activeRun.repository = directory;
  let towerID;
  try {
    if (source) {
      const sourcePath = join(directory, source);
      await mkdir(dirname(sourcePath), { recursive: true });
      await writeFile(sourcePath, markdownFixture(items), "utf8");
      await git(directory, ["add", source]);
      await git(directory, ["commit", "-m", "add markdown work items"]);
    }
    towerID = await createController(directory, `Tower ticket graph ${label}`);
    activeRun.controllerSessionID = towerID;
    await planItems(towerID, directory, items, source);

    if (label === "primary") {
      await phase("blocked frontier before merge", async () => {
        const output = await spawnFrontier(towerID, directory, ["alpha", "beta"], ["gamma", "delta"]);
        const blockedSnapshot = await snapshot(directory);
        assert(blockedSnapshot.missions.gamma.status === "planned", "gamma left planned state");
        assert(blockedSnapshot.missions.delta.status === "planned", "delta left planned state");
        assert(JSON.stringify(blockedSnapshot.missions.gamma.deps) === '["alpha"]', "gamma dep was not retained");
        assert(JSON.stringify(blockedSnapshot.missions.delta.deps) === '["beta"]', "delta dep was not retained");
        const before = {
          alpha: blockedSnapshot.missions.alpha.owner,
          beta: blockedSnapshot.missions.beta.owner,
        };
        const repeated = await invokeTool(towerID, "TowerSpawnFrontier", {});
        const after = await snapshot(directory);
        assert(after.missions.alpha.owner === before.alpha, "repeated frontier duplicated alpha worker");
        assert(after.missions.beta.owner === before.beta, "repeated frontier duplicated beta worker");
        assert(repeated.output.includes("blocked"), "repeated frontier did not report blocked missions");
        return { first: output, repeated: repeated.output, blocked: ["gamma", "delta"] };
      });
    } else {
      await phase("frontier", async () => {
        const output = await spawnFrontier(towerID, directory, items.map((item) => item.id), []);
        return { output };
      });
    }

    const firstWave = items.filter((item) => item.deps.length === 0).map((item) => item.id);
    await phase("first wave completion and review", async () => {
      await waitCompleted(directory, firstWave);
      const reviews = {};
      for (const id of firstWave) reviews[id] = await requestReview(towerID, directory, id);
      return reviews;
    });

    if (label === "primary") {
      await phase("merge alpha and auto-advance gamma", async () => {
        const result = await merge(towerID, directory, "alpha");
        const gamma = await waitWorker(towerID, directory, "gamma");
        const delta = await readMission(directory, "delta");
        assert(delta.status === "planned" && !delta.owner, "delta spawned before beta merged");
        return { merged: result.mission, gamma, deltaStatus: delta.status, output: result.output };
      });
      await phase("merge beta and auto-advance delta", async () => {
        const result = await merge(towerID, directory, "beta");
        const delta = await waitWorker(towerID, directory, "delta");
        return { merged: result.mission, delta, output: result.output };
      });
    } else {
      for (const id of firstWave) await phase(`merge ${id}`, () => merge(towerID, directory, id));
    }

    const secondWave = items.filter((item) => item.deps.length > 0).map((item) => item.id);
    if (secondWave.length) {
      await phase("second wave completion review and merge", async () => {
        await waitCompleted(directory, secondWave);
        const reviews = {};
        for (const id of secondWave) reviews[id] = await requestReview(towerID, directory, id);
        const merged = {};
        for (const id of secondWave) merged[id] = await merge(towerID, directory, id);
        return { reviews, merged };
      });
    }

    await phase("integration checks", async () => {
      const result = await exec(bunBin, ["test"], { cwd: directory, windowsHide: true });
      const output = `${result.stdout}\n${result.stderr}`;
      assert(/\b\d+ pass\b/.test(output) && /\b0 fail\b/.test(output), `fixture tests did not pass:\n${output}`);
      return { stdout: result.stdout, stderr: result.stderr };
    });

    await phase("finalize", async () => finalize(towerID, directory));
    const beforeTeardown = await snapshot(directory);
    const workerIDs = items.map((item) => beforeTeardown.missions[item.id].owner);
    const reviewerIDs = items.map((item) => beforeTeardown.reviews[item.id].reviewerSessionID);
    assert(new Set(workerIDs).size === items.length, "duplicate worker sessions");
    assert(new Set(reviewerIDs).size === items.length, "duplicate mission reviewer sessions");
    assert(!reviewerIDs.includes(beforeTeardown.state.finalReview.reviewerSessionID), "final reviewer reused a mission reviewer");
    assert(new Set([...workerIDs, ...reviewerIDs]).size === items.length * 2, "worker/reviewer session overlap");
    for (const id of items.map((item) => item.id)) {
      assert(beforeTeardown.missions[id].status === "merged", `${id} is not merged`);
      assert(beforeTeardown.reviews[id].status === "clean", `${id} review is not clean`);
    }
    activeRun.beforeTeardown = beforeTeardown;

    await phase("teardown and duplicate audit", async () => {
      const output = await towerCommand(towerID, "teardown");
      const after = await waitFor("zero registered worktrees", async () => {
        const current = await snapshot(directory);
        const count = (current.worktrees.match(/^worktree /gm) ?? []).length;
        return count === 1 ? current : undefined;
      });
      const final = await snapshot(directory);
      assert((final.worktrees.match(/^worktree /gm) ?? []).length === 1, "teardown left worktrees");
      assert(final.branches.length === items.length + 2, `unexpected branch count: ${final.branches.join(", ")}`);
      assert(final.state.finalReview.status === "clean", "final review changed during teardown");
      assert(final.state.finalReview.ticketsClosed, "tickets reopened during teardown");
      return { output, worktrees: after.worktrees, branches: final.branches, log: final.log };
    });
    activeRun.status = "passed";
    activeRun.finishedAt = new Date().toISOString();
    activeRun.final = await snapshot(directory);
    console.log(`[${label}] PASS: ${items.length} missions merged, final review clean, tickets closed, worktrees removed`);
  } catch (error) {
    activeRun.status = "failed";
    activeRun.error = error instanceof Error ? error.stack ?? error.message : String(error);
    evidence.errors.push({ scenario: label, error: activeRun.error });
    activeRun.failureSnapshot = await snapshot(directory).catch(() => undefined);
    throw error;
  } finally {
    await writeEvidence();
    if (towerID) await api("DELETE", `/api/session/${towerID}`).catch(() => undefined);
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch((error) => {
      evidence.errors.push({ scenario: label, cleanup: error.message });
    });
  }
}

async function totalCost() {
  let sum = 0;
  for (const sessionID of knownSessions) {
    const session = await api("GET", `/api/session/${sessionID}`).catch(() => undefined);
    sum += session?.data?.cost ?? 0;
  }
  return sum;
}

async function checkBudget(phaseName) {
  const cost = await totalCost();
  evidence.cost = { phase: phaseName, totalUSD: cost, budgetUSD, at: new Date().toISOString() };
  console.log(`[cost] ${phaseName}: $${cost.toFixed(4)} / $${budgetUSD.toFixed(2)}`);
  assert(cost <= budgetUSD, `E2E budget exceeded: ${cost} > ${budgetUSD}`);
}

function redactedServerLog() {
  return serverLog.replace(/server password[:\s]+([^\s]+)/gi, "server password [REDACTED]");
}

async function writeEvidence() {
  evidence.finishedAt = new Date().toISOString();
  const logTail = redactedServerLog().slice(-20_000);
  evidence.server = { baseURL, passwordRecorded: false, logTail };
  await writeJSON(join(evidenceDir, "evidence.json"), evidence);
  await writeFile(join(evidenceDir, "server.log"), redactedServerLog(), "utf8").catch(() => undefined);
}

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const exited = new Promise((done) => server.once("exit", done));
  server.kill("SIGTERM");
  await Promise.race([exited, sleep(5_000)]);
  if (server.exitCode === null) server.kill("SIGKILL");
  await writeEvidence();
}

await mkdir(evidenceDir, { recursive: true });
let exitCode = 0;
try {
  assert(process.env.OPENCODE_API_KEY, "OPENCODE_API_KEY is required for the isolated model-driven E2E");
  await startServer();
  const items = primaryItems();
  if (!markdownOnly) {
    await runScenario("primary", items);
    await checkBudget("primary");
  }
  if (!primaryOnly) {
    const markdownItems = [
      {
        id: "docs",
        title: "Markdown imported feature",
        deps: [],
        acceptance: ["src/imported.ts exports imported() returning imported", "test/imported.test.ts passes"],
        scope: ["src/imported.ts", "test/imported.test.ts"],
        context: "Create a small TypeScript module and Bun test only in your scope.",
      },
    ];
    await runScenario("markdown", markdownItems, "docs/work-items.md");
    await checkBudget("markdown");
  }
  evidence.status = "passed";
  console.log("\nE2E PASS: primary ticket graph and optional markdown importer");
} catch (error) {
  exitCode = 1;
  evidence.status = "failed";
  evidence.errors.push({ error: error instanceof Error ? error.stack ?? error.message : String(error) });
  console.error(`\nE2E FAIL: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await writeEvidence().catch((error) => console.error(`evidence write failed: ${error.message}`));
  await stopServer().catch((error) => console.error(`server stop failed: ${error.message}`));
  console.log(`Evidence: ${join(evidenceDir, "evidence.json")}`);
}
process.exitCode = exitCode;
