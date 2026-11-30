/**
 * Local-load smoke test for a running OpenCode server.
 *
 * The server must have this package in its plugin list and must be started
 * with an isolated profile. Example (Git Bash):
 *
 *   XDG_CONFIG_HOME=$PWD/.spike/local-load/profile/config \
 *   XDG_DATA_HOME=$PWD/.spike/local-load/profile/data \
 *   OPENCODE_DB=$PWD/.spike/local-load/profile/opencode.db \
 *     opencode serve --hostname 127.0.0.1 --port 4099
 *
 * Then, in another shell:
 *
 *   OPENCODE_SERVER=http://127.0.0.1:4099 \
 *   OPENCODE_PASSWORD=<printed password> \
 *     bun run test:local-load
 *
 * The test only exercises LLM-free paths: /tower on, /tower status, and
 * /tower teardown.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const server = process.env.OPENCODE_SERVER ?? "http://127.0.0.1:4099";
const password = process.env.OPENCODE_PASSWORD;
if (!password) {
  throw new Error("OPENCODE_PASSWORD is required (copy it from the isolated server output)");
}
const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

async function api(method, path, body) {
  const response = await fetch(`${server}${path}`, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

async function git(cwd, args) {
  await exec("git", args, { cwd, windowsHide: true });
}

const directory = await mkdtemp(join(tmpdir(), "tower-local-load-"));
let sessionID;
try {
  await git(directory, ["init", "-q"]);
  await writeFile(join(directory, "README.md"), "# Tower local load\n");
  await git(directory, ["add", "README.md"]);
  await git(directory, [
    "-c",
    "user.email=tower@example.invalid",
    "-c",
    "user.name=Tower",
    "commit",
    "-qm",
    "local-load: init",
  ]);
  const { stdout } = await exec("git", ["symbolic-ref", "--short", "HEAD"], {
    cwd: directory,
    windowsHide: true,
  });
  const branch = stdout.trim();

  const created = await api("POST", "/api/session", {
    location: { directory },
    agent: "general",
    title: "tower local load",
  });
  sessionID = created.data.id;

  await api("POST", `/api/session/${sessionID}/command`, { name: "tower", text: "on" });
  await api("POST", `/api/session/${sessionID}/command`, { name: "tower", text: "status" });
  await api("POST", `/api/session/${sessionID}/command`, { name: "tower", text: "teardown" });

  const inbox = await api("GET", `/api/session/${sessionID}/inbox`);
  const texts = (inbox.data ?? [])
    .filter((item) => item.type === "synthetic")
    .map((item) => item.payload?.text ?? "");
  const joined = texts.join("\n");
  if (!joined.includes("Tower: on")) throw new Error(`missing /tower on output:\n${joined}`);
  if (!joined.includes("base: ")) throw new Error(`missing /tower status base:\n${joined}`);
  if (!joined.includes("Removed 0 worktree")) throw new Error(`missing /tower teardown cleanup:\n${joined}`);

  const state = JSON.parse(
    await readFile(join(directory, ".tower", "comms", "state.json"), "utf8"),
  );
  if (state.mode !== "on") throw new Error(`state.mode is ${state.mode}`);
  if (state.ownerSessionID !== sessionID) throw new Error("state owner does not match the session");
  if (state.base !== branch) throw new Error(`state.base ${state.base} != ${branch}`);

  console.log(`OK: /tower on + /tower status on ${branch} (${sessionID})`);
  console.log(`OK: ${join(directory, ".tower", "comms", "state.json")}`);
} finally {
  if (sessionID) {
    await api("DELETE", `/api/session/${sessionID}`).catch(() => undefined);
  }
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
    () => undefined,
  );
}
