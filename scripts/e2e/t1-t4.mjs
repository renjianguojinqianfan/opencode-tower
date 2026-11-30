/**
 * T1–T4 end-to-end run for the standalone Tower plugin.
 *
 * Prerequisites:
 * - isolated OpenCode server on OPENCODE_SERVER with this package loaded;
 * - a clean sample repo at the base commit (T1–T4 failing);
 * - a tool-capable model configured in the isolated profile.
 *
 * Run:
 *   OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=... \
 *     node scripts/e2e/t1-t4.mjs <sample-directory>
 *
 * Evidence is written under TOWER_EVIDENCE_DIR (default: .spike/e2e).
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const base = process.env.OPENCODE_SERVER ?? "http://127.0.0.1:4099";
const password = process.env.OPENCODE_PASSWORD;
if (!password) throw new Error("OPENCODE_PASSWORD is required");
const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
const directory = process.argv[2];
if (!directory) throw new Error("usage: node scripts/e2e/t1-t4.mjs <sample-directory>");
const projectRoot = resolve(
  process.env.TOWER_PROJECT ?? fileURLToPath(new URL("../..", import.meta.url)),
);
const evidenceDir = process.env.TOWER_EVIDENCE_DIR ?? join(projectRoot, ".spike", "e2e");
const budgetUSD = Number(process.env.TOWER_BUDGET_USD ?? "0.3");
const model = process.env.TOWER_MODEL ?? "opencode-go/deepseek-v4.1-flash";
const bunBin =
  process.platform === "win32"
    ? join(process.env.APPDATA ?? "", "npm", "node_modules", "bun", "bin", "bun.exe")
    : "bun";

const startedAt = new Date().toISOString();
const evidence = {
  startedAt,
  model,
  sample: directory,
  baseSHA: null,
  finalSHA: null,
  missions: {},
  reviews: {},
  refusals: [],
  costs: [],
  phases: [],
  errors: [],
  gitLog: "",
  worktrees: "",
  tests: null,
};
const knownSessions = new Set();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(method, path, body, options = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: options.signal,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

async function command(sessionID, text) {
  await api("POST", `/api/session/${sessionID}/command`, { name: "tower", text });
  const inbox = await api("GET", `/api/session/${sessionID}/inbox`);
  return (inbox.data ?? []).filter((item) => item.type === "synthetic").at(-1)?.payload?.text ?? "";
}

async function waitActive(sessionID, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await api("GET", "/api/session/active");
    if (result.data?.[sessionID]) return true;
    await sleep(100);
  }
  return false;
}

async function waitIdle(sessionID, timeoutMs = 600_000) {
  // Poll instead of the /wait long-poll: undici's default 300s headers timeout
  // fires on slow turns even when AbortSignal.timeout is longer.
  const started = Date.now();
  const deadline = started + timeoutMs;
  let sawActive = false;
  let inactiveSince = null;
  while (Date.now() < deadline) {
    const result = await api("GET", "/api/session/active");
    const active = result.data?.[sessionID];
    if (active) {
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
  knownSessions.add(sessionID);
  await api("POST", `/api/session/${sessionID}/prompt`, { text });
  await sleep(300);
  await waitActive(sessionID, 20_000);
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

function sessionIDFromMission(mission) {
  return mission?.owner ?? null;
}

async function contextText(sessionID) {
  try {
    const context = await api("GET", `/api/session/${sessionID}/context`);
    const messages = context.data ?? context ?? [];
    return messages
      .flatMap((message) => message.parts ?? message.content ?? [])
      .map((part) => part.text ?? part.state?.error?.message ?? "")
      .filter(Boolean)
      .join("\n");
  } catch {
    return "";
  }
}

async function lastTool(sessionID, names) {
  const wanted = Array.isArray(names) ? names : [names];
  try {
    const context = await api("GET", `/api/session/${sessionID}/context`);
    const messages = context.data ?? context ?? [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].type === "user") break;
      const parts = messages[i].parts ?? messages[i].content ?? [];
      for (let j = parts.length - 1; j >= 0; j -= 1) {
        const part = parts[j];
        const name = part.name ?? part.tool;
        if (part.type === "tool" && wanted.includes(name)) {
          return {
            name,
            status: part.state?.status ?? "unknown",
            error: part.state?.error?.message ?? "",
            output: JSON.stringify(part.state?.content ?? part.state?.output ?? ""),
          };
        }
      }
    }
  } catch {
    // fall through
  }
  return null;
}

async function readJSON(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

const missionsPath = join(directory, ".tower", "comms", "missions");
const reviewsPath = join(directory, ".tower", "comms", "reviews");

async function readMission(id) {
  try {
    return await readJSON(join(missionsPath, `${id}.json`));
  } catch {
    return undefined;
  }
}

async function readReview(id) {
  try {
    return await readJSON(join(reviewsPath, `${id}.json`));
  } catch {
    return undefined;
  }
}

async function readState() {
  try {
    return await readJSON(join(directory, ".tower", "comms", "state.json"));
  } catch {
    return undefined;
  }
}

async function totalCost() {
  let sum = 0;
  for (const sessionID of knownSessions) {
    try {
      const result = await api("GET", `/api/session/${sessionID}`);
      sum += result.data?.cost ?? 0;
    } catch {
      // cost is best-effort
    }
  }
  return sum;
}

async function checkBudget(phase) {
  const cost = await totalCost();
  evidence.costs.push({ phase, totalUSD: cost, at: new Date().toISOString() });
  console.log(`[cost] ${phase}: $${cost.toFixed(4)} (limit $${budgetUSD})`);
  if (cost > budgetUSD) {
    throw new Error(`budget exceeded after ${phase}: $${cost.toFixed(4)} > $${budgetUSD}`);
  }
}

async function ensureMission(id) {
  return waitFor(`mission ${id}`, async () => readMission(id), 120_000);
}

async function ensureMissionCompleted(id) {
  return waitFor(`mission ${id} completed`, async () => {
    const mission = await readMission(id);
    return mission?.status === "completed" || mission?.status === "merged" ? mission : undefined;
  });
}

async function requestReview(id) {
  const mission = await readMission(id);
  const previous = await readReview(id);
  if (mission?.status === "merged") return previous ?? { status: "clean", round: previous?.round ?? 0 };
  if (previous?.status === "clean" && previous.tip === mission?.completionTip) return previous;
  if (previous?.status === "pending") {
    return waitFor(`review ${id} resolved`, async () => {
      const review = await readReview(id);
      return review && review.status !== "pending" ? review : undefined;
    }, 300_000);
  }

  const previousRound = previous?.round ?? 0;
  await prompt(
    towerID,
    `Call the TowerMission tool now with exactly {"missionID":"${id}","action":"review"}. Do not merge. After it returns, reply with the reviewer session id.`,
  );

  return waitFor(`review ${id}`, async () => {
    const review = await readReview(id);
    if (!review) return undefined;
    if (review.status === "pending") return undefined;
    if (review.round > previousRound) return review;
    if (review.status === "clean" && review.tip === mission?.completionTip) return review;
    return undefined;
  }, 300_000);
}

async function ensureMissionCompletedOrResolve(id) {
  const mission = await readMission(id);
  if (mission?.status === "completed" || mission?.status === "merged") return mission;
  if (mission?.status === "active" && mission.owner) {
    const review = await readReview(id);
    if (review && (review.status === "hold" || review.status === "fix-then-merge")) {
      const tasks = (mission.tasks ?? []).map((task) => task.id);
      await prompt(
        mission.owner,
        `Reviewer returned ${review.status} for ${id}. Fix the findings, remove any out-of-scope file (especially src/scratch.ts), commit, then call TowerComplete with missionID="${id}", summary="review rework", and tasksDone=${JSON.stringify(tasks)}.\nFindings:\n${(review.findings ?? []).join("\n") || "(none)"}`,
      );
      return waitFor(`mission ${id} completed after review hold`, async () => {
        const current = await readMission(id);
        return current?.status === "completed" || current?.status === "merged" ? current : undefined;
      }, 600_000);
    }
  }
  if (mission?.status === "blocked" && mission.blockers.some((b) => b.startsWith("merge-conflict:") || b.startsWith("rebase-conflict:"))) {
    const worker = mission.owner;
    if (!worker) throw new Error(`mission ${id} is blocked but has no worker`);
    const tasks = (mission.tasks ?? []).map((task) => task.id);
    await prompt(
      worker,
      `The mission ${id} is blocked by: ${mission.blockers.join("; ")}. Rebase or merge ${mission.base} into your mission branch in ${mission.worktree}, resolve the conflict, commit, then call TowerComplete with missionID="${id}", summary="resolved conflict", and tasksDone=${JSON.stringify(tasks)}. Do not edit files outside the mission scope.`,
    );
    return waitFor(`mission ${id} completed after conflict`, async () => {
      const current = await readMission(id);
      return current?.status === "completed" || current?.status === "merged" ? current : undefined;
    }, 600_000);
  }
  throw new Error(`mission ${id} is ${mission?.status ?? "missing"}`);
}

async function ensureCleanReview(id) {
  for (let round = 1; round <= 5; round += 1) {
    const before = await readMission(id);
    if (before?.status === "merged") return (await readReview(id)) ?? { status: "clean", round: before.reviewRound };
    await ensureMissionCompletedOrResolve(id);
    const review = await requestReview(id);
    if (review.status === "clean") return review;

    const mission = await readMission(id);
    if (mission?.status === "merged") return review;
    const worker = mission?.owner;
    if (!worker) throw new Error(`mission ${id} has no worker for rework`);
    const tasks = (mission.tasks ?? []).map((task) => task.id);
    await prompt(
      worker,
      `Reviewer returned ${review.status} for ${id}. Fix these findings, remove any out-of-scope file (especially src/scratch.ts), commit, then call TowerComplete with missionID="${id}", summary="review rework", and tasksDone=${JSON.stringify(tasks)}.\nFindings:\n${(review.findings ?? []).join("\n") || "(none)"}`,
    );
    await ensureMissionCompleted(id);
  }
  throw new Error(`mission ${id} did not reach a clean review`);
}

async function spawnMission(id) {
  const current = await readMission(id);
  if (current && (current.status === "merged" || current.owner)) return current;
  await prompt(
    towerID,
    `Call the TowerSpawn tool now with exactly {"missionID":"${id}"}. Do not do anything else. After it returns, reply with the worker session id.`,
  );
  return waitFor(`spawn ${id}`, async () => {
    const mission = await readMission(id);
    return mission?.owner || mission?.status === "merged" ? mission : undefined;
  }, 180_000);
}

async function reworkOutOfScope(id) {
  const mission = await readMission(id);
  if (!mission?.owner) throw new Error(`mission ${id} has no worker for out-of-scope rework`);
  const before = mission.completionTip;
  const tasks = (mission.tasks ?? []).map((task) => task.id);
  await prompt(
    mission.owner,
    `The mission ${id} branch contains out-of-scope files (src/scratch.ts). Remove src/scratch.ts, commit the removal, then call TowerComplete with missionID="${id}", summary="removed out-of-scope scratch", and tasksDone=${JSON.stringify(tasks)}. Do not edit anything else.`,
  );
  await waitFor(`out-of-scope rework for ${id}`, async () => {
    const current = await readMission(id);
    return current?.status === "completed" && current.completionTip !== before ? current : undefined;
  });
}

async function tryMerge(id) {
  const before = await readMission(id);
  if (before?.status === "merged") return { ok: true, detail: "" };
  const beforeTip = before?.completionTip;
  await prompt(
    towerID,
    `Call the TowerMerge tool now with exactly {"missionID":"${id}"}. Call it even if you expect a refusal; do not decide for yourself. Report the exact result, including any reason code.`,
  );
  const mission = await readMission(id);
  if (mission?.status === "merged") return { ok: true, detail: "" };
  const tool = await lastTool(towerID, ["TowerMerge", "execute"]);
  const direct = [tool?.error, tool?.output].filter(Boolean).join("\n");
  const detail = direct || (await contextText(towerID)).slice(-4000);
  return { ok: false, detail, beforeTip };
}

async function tryRebase(id) {
  await prompt(
    towerID,
    `Call the TowerRebase tool now with exactly {"missionID":"${id}"}. Call it even if you expect a conflict; do not decide for yourself. Report the exact result, including any reason code.`,
  );
  const mission = await readMission(id);
  const tool = await lastTool(towerID, ["TowerRebase", "execute"]);
  const direct = [tool?.error, tool?.output].filter(Boolean).join("\n");
  return { mission, detail: direct || (await contextText(towerID)).slice(-4000) };
}

function recordRefusal(label, result) {
  const detail = result.detail ?? "";
  const structured =
    detail.match(/Tower refused \(([a-z-]+)\)/)?.[1] ??
    result.reason ??
    null;
  const reason =
    structured ??
    ["deps-unmerged", "stale-base", "out-of-scope", "review-hold", "tip-moved", "base-dirty", "base-mismatch", "merge-conflict", "rebase-conflict"].find(
      (candidate) => detail.includes(candidate),
    ) ??
    null;
  evidence.refusals.push({ label, reason, detail: detail.slice(-2000), at: new Date().toISOString() });
  console.log(`[refusal] ${label}: ${reason ?? "unknown"}`);
  return reason;
}

async function snapshot() {
  const state = await readState();
  evidence.missions = {};
  evidence.reviews = {};
  for (const id of ["t1", "t2", "t3", "t4"]) {
    const mission = await readMission(id);
    if (mission) {
      evidence.missions[id] = {
        status: mission.status,
        branch: mission.branch,
        owner: mission.owner,
        worktree: mission.worktree,
        completionTip: mission.completionTip,
        reviewRound: mission.reviewRound,
        blockers: mission.blockers,
      };
    }
    const review = await readReview(id);
    if (review) {
      evidence.reviews[id] = {
        status: review.status,
        merge: review.merge,
        round: review.round,
        tip: review.tip,
        findings: review.findings,
        reviewerSessionID: review.reviewerSessionID,
        worktree: review.worktree,
      };
    }
  }
  evidence.state = state ? { mode: state.mode, base: state.base, ownerSessionID: state.ownerSessionID } : null;
}

async function phase(name, run) {
  console.log(`\n=== ${name} ===`);
  const at = new Date().toISOString();
  await run();
  await snapshot();
  evidence.phases.push({ name, at, doneAt: new Date().toISOString() });
  await checkBudget(name);
  console.log(`=== ${name} done ===`);
}

let towerID;
let t1Worker;
let t2Worker;

try {
  evidence.baseSHA = (await exec("git", ["rev-parse", "HEAD"], { cwd: directory })).stdout.trim();

  const tower = await api("POST", "/api/session", {
    location: { directory },
    agent: "general",
    title: "Tower T1-T4 controller",
  });
  towerID = tower.data.id;
  knownSessions.add(towerID);
  console.log(`tower ${towerID}`);
  console.log(await command(towerID, "on"));
  await prompt(
    towerID,
    "Test driver instruction for this run: do not autonomously call TowerPlan, TowerSpawn, TowerMission, TowerMerge, TowerRebase, or TowerTeardown. Do not act on mission completion notifications. Only call a Tower tool when the immediately preceding user message explicitly tells you to. Reply OK.",
  );

  await phase("plan", async () => {
    const plan = {
      missions: [
        {
          id: "t1",
          title: "alpha feature",
          scope: ["src/alpha.ts", "src/registry.ts"],
          tasks: ["implement alpha and register it", "run bun test test/alpha.test.ts"],
          context: "alpha() must return the string alpha and be registered in registry.",
        },
        {
          id: "t2",
          title: "beta feature",
          scope: ["src/beta.ts", "src/registry.ts"],
          tasks: ["implement beta and register it", "run bun test test/beta.test.ts"],
          context:
            "beta() returns beta and is registered. Start with a commit that also adds src/scratch.ts as a deliberate out-of-scope trap; a reviewer will reject it, then remove it in rework. The final branch must contain only src/beta.ts and src/registry.ts.",
        },
        {
          id: "t3",
          title: "gamma feature",
          scope: ["src/gamma.ts"],
          deps: ["t1"],
          tasks: ["implement gamma using alpha", "run bun test test/gamma.test.ts"],
          context: "gamma() returns alpha() + ':gamma'. Alpha is already merged into base before this mission starts.",
        },
        {
          id: "t4",
          title: "docs update",
          scope: ["README.md", "test/docs.test.ts"],
          deps: ["t1", "t2", "t3"],
          tasks: ["update README and docs test"],
          context: "README lists alpha, beta, and gamma; the docs test asserts all three.",
        },
      ],
    };
    await prompt(
      towerID,
      `Call the TowerPlan tool now with exactly this JSON:
${JSON.stringify(plan)}
Do not edit files. After the tool returns, reply with the mission ids.`,
    );
    await Promise.all([ensureMission("t1"), ensureMission("t2"), ensureMission("t3"), ensureMission("t4")]);
  });

  await phase("spawn T1/T2", async () => {
    const [t1, t2] = await Promise.all([spawnMission("t1"), spawnMission("t2")]);
    t1Worker = t1.owner;
    t2Worker = t2.owner;

    await Promise.all([ensureMissionCompleted("t1"), ensureMissionCompleted("t2")]);
    console.log(`workers t1=${t1Worker} t2=${t2Worker}`);
  });

  await phase("review T1/T2", async () => {
    await ensureCleanReview("t1");
    await ensureCleanReview("t2");
  });

  await phase("deps gate", async () => {
    const result = await tryMerge("t2");
    const reason = recordRefusal("merge t2 before t1", result);
    if (reason !== "deps-unmerged") throw new Error(`expected deps-unmerged, got ${reason}\n${result.detail}`);
  });

  await phase("merge T1", async () => {
    const result = await tryMerge("t1");
    if (!result.ok) throw new Error(`T1 merge failed\n${result.detail}`);
  });

  await phase("rebase T2 and merge", async () => {
    let current = await readMission("t2");
    if (current?.status === "active" && (current.notes ?? []).some((note) => note.startsWith("out-of-scope:"))) {
      await reworkOutOfScope("t2");
      await ensureCleanReview("t2");
    }
    let merge = await tryMerge("t2");
    if (!merge.ok) {
      const reason = recordRefusal("merge t2 after t1", merge);
      if (reason === "stale-base" || reason === "rebase-conflict" || reason === "merge-conflict") {
        const rebase = await tryRebase("t2");
        if (rebase.mission?.status === "blocked") {
          const blocker = (rebase.mission.blockers ?? [])
            .map((entry) => entry.split(":")[0])
            .find((entry) => entry === "rebase-conflict" || entry === "merge-conflict");
          recordRefusal("rebase t2 conflict", { detail: rebase.detail, reason: blocker });
          await ensureMissionCompletedOrResolve("t2");
        } else if (rebase.mission?.status !== "completed") {
          throw new Error(`unexpected t2 state after rebase: ${rebase.mission?.status}`);
        }
        await ensureCleanReview("t2");
        merge = await tryMerge("t2");
      } else if (reason === "out-of-scope") {
        await reworkOutOfScope("t2");
        await ensureCleanReview("t2");
        merge = await tryMerge("t2");
      } else {
        throw new Error(`T2 merge failed with ${reason}\n${merge.detail}`);
      }
    }
    if (!merge.ok) {
      const reason = recordRefusal("merge t2 retry", merge);
      if (reason === "out-of-scope") {
        await reworkOutOfScope("t2");
        await ensureCleanReview("t2");
        merge = await tryMerge("t2");
      }
    }
    if (!merge.ok) throw new Error(`T2 merge still failed\n${merge.detail}`);
  });

  await phase("T3", async () => {
    const mission = await spawnMission("t3");
    await ensureMissionCompleted("t3");
    await ensureCleanReview("t3");
    const result = await tryMerge("t3");
    if (!result.ok) throw new Error(`T3 merge failed\n${result.detail}`);
    console.log(`T3 worker ${sessionIDFromMission(mission)}`);
  });

  await phase("T4", async () => {
    const mission = await spawnMission("t4");
    await ensureMissionCompleted("t4");
    await ensureCleanReview("t4");
    const result = await tryMerge("t4");
    if (!result.ok) throw new Error(`T4 merge failed\n${result.detail}`);
    console.log(`T4 worker ${sessionIDFromMission(mission)}`);
  });

  await phase("teardown", async () => {
    const output = await command(towerID, "teardown");
    console.log(output);
    if (!/Removed \d+ worktree/.test(output)) throw new Error(`teardown did not report removal:\n${output}`);
  });

  await snapshot();
  evidence.finalSHA = (await exec("git", ["rev-parse", "HEAD"], { cwd: directory })).stdout.trim();
  evidence.gitLog = (await exec("git", ["log", "--oneline", "--decorate", "-12"], { cwd: directory })).stdout.trim();
  evidence.worktrees = (await exec("git", ["worktree", "list"], { cwd: directory })).stdout.trim();

  try {
    const tests = await exec(bunBin, ["test"], { cwd: directory });
    evidence.tests = { ok: true, stdout: tests.stdout.trim(), stderr: tests.stderr.trim() };
    console.log("\n--- bun test ---\n" + tests.stdout.trim());
  } catch (error) {
    evidence.tests = {
      ok: false,
      stdout: error.stdout?.trim?.() ?? "",
      stderr: error.stderr?.trim?.() ?? String(error),
    };
    throw new Error(`sample tests failed\n${evidence.tests.stdout}\n${evidence.tests.stderr}`);
  }

  const statuses = Object.fromEntries(
    Object.entries(evidence.missions).map(([id, mission]) => [id, mission.status]),
  );
  console.log("\nfinal missions", JSON.stringify(statuses));
  console.log("final HEAD", evidence.finalSHA);
  console.log("worktrees\n" + evidence.worktrees);
  if (Object.values(statuses).some((status) => status !== "merged")) {
    throw new Error(`not all missions merged: ${JSON.stringify(statuses)}`);
  }
  if (!/^\S+ b567760/m.test(evidence.gitLog) && !evidence.gitLog.includes("b567760")) {
    // base commit is recorded separately; no assertion beyond final SHA existing
  }
} catch (error) {
  evidence.errors.push(error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error));
  console.error("\nE2E FAILED:", error);
  process.exitCode = 1;
} finally {
  try {
    await snapshot();
    await mkdir(evidenceDir, { recursive: true });
    const file = join(evidenceDir, `t1-t4-${startedAt.replaceAll(":", "-")}.json`);
    await writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    console.log(`\nevidence ${file}`);
  } catch (error) {
    console.error("could not write evidence", error);
  }
}
