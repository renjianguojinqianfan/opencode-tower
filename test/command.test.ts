import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTowerCommand } from "../src/command";
import { createTowerMode, type GitPort, type ModeResult, type TowerMode, type TowerStatus } from "../src/mode";
import { TowerStore } from "../src/store";
import { ForeignTowerStateError } from "../src/foreign-state";

function status(): TowerStatus {
  return {
    mode: "off",
    base: null,
    ownerSessionID: null,
    ownerActive: false,
    currentBranch: "main",
    missions: [],
    roster: {},
    commsDir: "/tmp/.tower/comms",
  };
}

function fakeMode(
  calls: Array<[string, unknown]>,
  result: ModeResult = { ok: true, message: "ok" },
  statusOverride: Partial<TowerStatus> = {},
): TowerMode {
  return {
    async enable(input) {
      calls.push(["enable", input]);
      return result;
    },
    async disable(input) {
      calls.push(["disable", input]);
      return result;
    },
    async teardown(input) {
      calls.push(["teardown", input]);
      return result;
    },
    async status() {
      calls.push(["status", undefined]);
      return { ...status(), ...statusOverride };
    },
  };
}

describe("/tower command", () => {
  for (const command of ["on", "status", "off", "teardown"]) {
    test(`${command} formats a typed foreign state refusal`, async () => {
      const refusal = () => {
        throw new ForeignTowerStateError("Kimi Code Tower state");
      };
      const mode: TowerMode = {
        enable: refusal,
        disable: async () => ({ ok: false, reason: "foreign-state", message: "Kimi Code Tower state" }),
        teardown: async () => ({ ok: false, reason: "foreign-state", message: "Kimi Code Tower state" }),
        status: refusal,
      };
      expect(await runTowerCommand(mode, "ses_owner", command)).toBe("Tower refused (foreign-state): Kimi Code Tower state");
    });
  }

  test("real mode formats on failures and status refusals for foreign state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tower-command-foreign-"));
    try {
      const store = new TowerStore(dir);
      await mkdir(store.paths.comms, { recursive: true });
      const content = JSON.stringify({ mode: "branch", roster: { agents: [] }, missions: [{ id: "M1" }] });
      await writeFile(store.paths.state, content, "utf8");
      const git: GitPort = {
        currentBranch: async () => "main",
        branchExists: async () => true,
        branchTip: async () => "tip",
        head: async () => "tip",
        isClean: async () => true,
        isAncestor: async () => true,
        hasCommitsSince: async () => true,
        changedFiles: async () => [],
        dirtyFiles: async () => [],
        switchNewBranch: async () => undefined,
        isRegisteredWorktree: async () => true,
        mergeNoFf: async () => undefined,
        abortMerge: async () => undefined,
        rebase: async () => undefined,
        abortRebase: async () => undefined,
      };
      const mode = createTowerMode({ store, git, isSessionActive: async () => false });

      for (const command of ["on", "status"]) {
        const text = await runTowerCommand(mode, "ses_owner", command);
        expect(text.startsWith("Tower refused (foreign-state): ")).toBe(true);
        expect(text).toContain("Foreign Tower state at .tower/comms");
        expect(text).toContain("state.json looks like Kimi Code Tower");
        expect(text).toContain('mode="branch"');
        expect(text).toContain("roster.agents");
        expect(text).toContain("missions[]");
        expect(text).toContain("Move .tower/comms (and .tower/worktrees if present) away or continue in Kimi Code Tower.");
      }
      expect(await readFile(store.paths.state, "utf8")).toBe(content);
      expect(await readdir(store.paths.comms)).toEqual(["state.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rethrows unrelated errors", async () => {
    const mode = fakeMode([]);
    const boom = new Error("boom");
    mode.status = async () => { throw boom; };
    await expect(runTowerCommand(mode, "ses_owner", "status")).rejects.toBe(boom);
  });

  test("on enables on the current branch", async () => {
    const calls: Array<[string, unknown]> = [];
    const text = await runTowerCommand(fakeMode(calls), "ses_owner", "on");

    expect(calls).toEqual([["enable", { sessionID: "ses_owner" }]]);
    expect(text).toContain("Tower: ok");
  });

  test("a bare argument enables on that base", async () => {
    const calls: Array<[string, unknown]> = [];
    await runTowerCommand(fakeMode(calls), "ses_owner", "release/1.0");

    expect(calls).toEqual([["enable", { sessionID: "ses_owner", base: "release/1.0" }]]);
  });

  test("on <base> enables on the named base and rejects extra arguments", async () => {
    const calls: Array<[string, unknown]> = [];
    const text = await runTowerCommand(fakeMode(calls), "ses_owner", "on release/1.0");
    expect(text).toContain("Tower: ok");
    expect(calls).toEqual([["enable", { sessionID: "ses_owner", base: "release/1.0" }]]);

    const usage = await runTowerCommand(fakeMode(calls), "ses_owner", "on release/1.0 extra");
    expect(usage).toContain("Usage:");
    expect(usage).toContain("/tower on <base>");
    expect(calls).toHaveLength(1);

    const help = await runTowerCommand(fakeMode(calls), "ses_owner", "help");
    expect(help).toContain("/tower on <base>");
  });

  test("off and teardown dispatch to the mode", async () => {
    const calls: Array<[string, unknown]> = [];
    await runTowerCommand(fakeMode(calls), "ses_owner", "off");
    await runTowerCommand(fakeMode(calls), "ses_owner", "teardown");

    expect(calls).toEqual([
      ["disable", { sessionID: "ses_owner" }],
      ["teardown", { sessionID: "ses_owner" }],
    ]);
  });

  test("status prints a human summary and a stable JSON block", async () => {
    const calls: Array<[string, unknown]> = [];
    const text = await runTowerCommand(fakeMode(calls), "ses_owner", "status");

    expect(text.split("\n")[0]).toBe("Tower: off | base: none | owner: none");
    expect(text).toContain("```json");
    expect(text).toContain('"currentBranch": "main"');
    expect(text).not.toContain("warning:");

    const active = await runTowerCommand(
      fakeMode(calls, { ok: true, message: "ok" }, { mode: "on", base: "main", ownerSessionID: "ses_a", ownerActive: true }),
      "ses_a",
      "status",
    );
    expect(active.split("\n")[0]).toBe("Tower: on | base: main | owner: ses_a");
  });

  test("status shows an inbox line only when unread messages exist", async () => {
    const calls: Array<[string, unknown]> = [];
    const withUnread = await runTowerCommand(
      fakeMode(calls, { ok: true, message: "ok" }, { inboxUnread: 2 }),
      "ses_owner",
      "status",
    );
    expect(withUnread).toContain("inbox: 2 unread");
    expect(withUnread.indexOf("inbox: 2 unread")).toBeLessThan(withUnread.indexOf("```json"));
    expect(withUnread).toContain('"inboxUnread": 2');
    const noUnread = await runTowerCommand(fakeMode(calls), "ses_owner", "status");
    expect(noUnread).not.toContain("inbox:");
  });

  test("status shows the runtime warning line before the JSON block", async () => {
    const calls: Array<[string, unknown]> = [];
    const warning = "OpenCode 2.7.0 is outside the tested 2.6.x range (tested with 2.6.3); Tower may misbehave.";
    const text = await runTowerCommand(
      fakeMode(calls, { ok: true, message: "ok" }, { runtimeWarning: warning }),
      "ses_owner",
      "status",
    );

    expect(text).toContain(`warning: ${warning}`);
    expect(text.indexOf(`warning: ${warning}`)).toBeLessThan(text.indexOf("```json"));
    expect(text).toContain(`"runtimeWarning": "${warning}"`);
  });

  test("status shows death warning lines before the JSON block", async () => {
    const calls: Array<[string, unknown]> = [];
    const warning = "worker ses_worker (mission m1) died at 2026-01-01T00:00:00.000Z [failed]: boom";
    const text = await runTowerCommand(
      fakeMode(calls, { ok: true, message: "ok" }, { deathWarnings: [warning] }),
      "ses_owner",
      "status",
    );

    expect(text).toContain(`death warning: ${warning}`);
    expect(text.indexOf("death warning:")).toBeLessThan(text.indexOf("```json"));
    expect(text).toContain(`"deathWarnings": [`);
  });

  test("refusals keep the structured reason", async () => {
    const calls: Array<[string, unknown]> = [];
    const text = await runTowerCommand(
      fakeMode(calls, { ok: false, reason: "owner-busy", message: "owned by ses_a" }),
      "ses_b",
      "on",
    );

    expect(text).toContain("owner-busy");
    expect(text).toContain("owned by ses_a");
  });
});
