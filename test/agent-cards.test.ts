import { describe, expect, test } from "bun:test";
import {
  buildAgentCards,
  collectAgentsSnapshot,
  MAX_TRACKED_AGENT_CARDS,
  runSnapshotHandler,
  SESSION_GET_CONCURRENCY,
  type AgentSessionInfo,
  type AgentStorePort,
} from "../src/agent-cards";
import type { MissionFile, ReviewFile, RosterEntry, TowerState } from "../src/store";
import { isTowerAgentsSnapshot } from "../gui/logic";
import { ForeignTowerStateError } from "../src/foreign-state";

const NOW = 1_800_000_000_000;

function rosterEntry(partial: Partial<RosterEntry> & Pick<RosterEntry, "role">): RosterEntry {
  return { status: "active", mission: "M1", ...partial };
}

function session(partial: Partial<AgentSessionInfo> = {}): AgentSessionInfo {
  return {
    title: "Tower M1: 搭建导出接口",
    model: { id: "k3.2-flash", providerID: "kimi", variant: "high" },
    outcome: "succeeded",
    time: { created: NOW - 60_000, updated: NOW - 10_000, busy: NOW - 30_000, idle: NOW - 10_000 },
    ...partial,
  };
}

describe("buildAgentCards", () => {
  test("maps compact titles, model fields and filters owner role out", () => {
    const roster: Record<string, RosterEntry> = {
      ses_owner: { role: "tower", mission: null, status: "active" },
      w1: rosterEntry({ role: "worker", mission: "M1" }),
      rev1: rosterEntry({ role: "reviewer", mission: "M1", status: "released" }),
      finalRev: rosterEntry({ role: "reviewer", mission: null, status: "released" }),
    };
    const cards = buildAgentCards({
      roster,
      missions: [{ id: "M1", title: "搭建导出接口", status: "completed", branch: "feat/export-csv" }],
      reviews: [{ round: 1, status: "clean", reviewerSessionID: "rev1", completedAt: new Date(NOW - 8_000).toISOString(), tip: "abcdef123456" }],
      finalReview: { reviewerSessionID: "finalRev", target: "main", status: "clean", reviewedAt: new Date(NOW - 5000).toISOString() },
      sessions: {
        w1: session(),
        rev1: session({ title: "Tower review M1 r1", model: { id: "k3.2-flash", providerID: "kimi", variant: "low" } }),
        finalRev: session({ title: "Tower final review main", model: undefined }),
      },
      now: NOW,
    });

    expect(cards.map((c) => c.sessionID)).toEqual(["w1", "rev1", "finalRev"]);
    expect(cards[0]?.title).toBe("M1 · 搭建导出接口");
    expect(cards[0]?.modelId).toBe("k3.2-flash");
    expect(cards[0]?.providerId).toBe("kimi");
    expect(cards[0]?.variant).toBe("high");

    expect(cards[1]?.title).toBe("M1 review r1: feat/export-csv");
    expect(cards[1]?.round).toBe(1);
    expect(cards[1]?.variant).toBe("low");

    expect(cards[2]?.title).toBe("final review: main");
    expect(cards[2]?.missionID).toBeNull();
    expect(cards[2]?.modelId).toBeNull();
    expect(cards[2]?.variant).toBeNull();
  });

  test("historical final reviewers keep their own target and do not inherit the latest final review", () => {
    const cards = buildAgentCards({
      roster: {
        ses_final_old: rosterEntry({ role: "reviewer", mission: null, status: "released" }),
        ses_final_new: rosterEntry({ role: "reviewer", mission: null, status: "released" }),
      },
      missions: [],
      reviews: [],
      finalReview: {
        reviewerSessionID: "ses_final_new",
        target: "branch-b",
        status: "clean",
        reviewedAt: new Date(NOW - 1000).toISOString(),
      },
      sessions: {
        ses_final_old: session({ title: "Tower final review branch-a", outcome: undefined }),
        ses_final_new: session({ title: "Tower final review branch-b", outcome: "succeeded" }),
      },
      now: NOW,
    });
    expect(cards[0]).toMatchObject({ sessionID: "ses_final_old", title: "final review: branch-a", state: "stopped" });
    expect(cards[1]).toMatchObject({ sessionID: "ses_final_new", title: "final review: branch-b", state: "done" });
  });

  test("running vs done vs fail vs stopped mapping never treats idle/pause as done", () => {
    const mk = (sid: string, entry: Partial<RosterEntry>, info: Partial<AgentSessionInfo> | null) => ({
      roster: { [sid]: rosterEntry({ role: "worker", ...entry }) },
      mission: [{ id: "M1", title: "任务", status: "active", branch: "feat/x" }],
      info: info === null ? null : session(info),
    });
    const cases: Array<[string, ReturnType<typeof mk>, string]> = [
      ["running", mk("s1", { status: "active" }, session({ outcome: undefined, time: { created: NOW - 50_000, updated: NOW - 1000, busy: NOW - 18_000 } })), "run"],
      ["done-outcome", mk("s2", { status: "released" }, session({ outcome: "succeeded" })), "done"],
      ["active-outcome-without-delivery", mk("s2b", { status: "active" }, session({ outcome: "succeeded" })), "stopped"],
      ["idle-without-complete", mk("s3", { status: "released", lifecycle: "idle-without-complete" }, session({ outcome: "succeeded" })), "stopped"],
      ["idle-without-review", mk("s4", { role: "reviewer", status: "released", lifecycle: "idle-without-review" }, session({ outcome: "succeeded" })), "stopped"],
      ["paused", mk("s5", { status: "released", lifecycle: "paused" }, session({ outcome: undefined })), "stopped"],
      ["failed-outcome", mk("s6", { status: "released" }, session({ outcome: "failed" })), "fail"],
      ["unexpected-death", mk("s7", { status: "released", diedAt: new Date(NOW - 5000).toISOString(), deathStatus: "error", deathReason: "stream aborted" }, session({ outcome: undefined })), "fail"],
      ["expected-interrupt", mk("s8", { status: "released", expectedInterrupt: "pause" }, session({ outcome: "interrupted" })), "stopped"],
      ["session-missing", mk("s9", { status: "active" }, null), "stopped"],
    ];

    for (const [label, c, expected] of cases) {
      const [card] = buildAgentCards({
        roster: c.roster,
        missions: c.mission,
        reviews: [],
        sessions: c.info === null ? {} : { [Object.keys(c.roster)[0]!]: c.info },
        now: NOW,
      });
      expect(`${label}:${card?.state}`).toBe(`${label}:${expected}`);
      if (label === "session-missing") expect(card?.statusNote).toContain("会话查询失败");
      if (label === "active-outcome-without-delivery") expect(card?.statusNote).toContain("尚未交付");
    }
  });

  test("worker completion requires a terminal mission or released success", () => {
    for (const status of ["completed", "merged"] as const) {
      const [card] = buildAgentCards({
        roster: { w: rosterEntry({ role: "worker", status: "active" }) },
        missions: [{ id: "M1", title: "任务", status, branch: "feat/x" }],
        reviews: [],
        sessions: { w: session({ outcome: "succeeded" }) },
        now: NOW,
      });
      expect(card?.state).toBe("done");
    }
  });

  test("duration start uses latest busy time when valid and falls back to created", () => {
    const [busyCard] = buildAgentCards({
      roster: { w: rosterEntry({ role: "worker", status: "released" }) },
      missions: [],
      reviews: [],
      sessions: { w: session({ time: { created: NOW - 100_000, busy: NOW - 18_000, idle: NOW - 8_000 } }) },
      now: NOW,
    });
    expect(busyCard?.startedAt).toBe(NOW - 18_000);
    expect(busyCard?.endedAt).toBe(NOW - 8_000);

    const [staleBusyCard] = buildAgentCards({
      roster: { w: rosterEntry({ role: "worker", status: "released" }) },
      missions: [],
      reviews: [],
      sessions: { w: session({ time: { created: NOW - 100_000, busy: NOW - 120_000, idle: NOW - 8_000 } }) },
      now: NOW,
    });
    expect(staleBusyCard?.startedAt).toBe(NOW - 100_000);
  });
});

describe("collectAgentsSnapshot", () => {
  function fakeStore(state: TowerState | undefined): AgentStorePort {
    const missions: MissionFile[] = [
      { id: "M1", status: "active", title: "搭建导出接口", branch: "feat/export-csv" },
    ];
    const history: ReviewFile[] = [
      {
        missionID: "M1",
        round: 1,
        status: "clean",
        merge: "merge",
        findings: [],
        reviewerSessionID: "rev_r1",
        tip: "111122223333",
        requestedAt: new Date(NOW - 100_000).toISOString(),
        completedAt: new Date(NOW - 80_000).toISOString(),
      },
    ];
    const current: ReviewFile = {
      missionID: "M1",
      round: 2,
      status: "pending",
      merge: null,
      findings: [],
      reviewerSessionID: "rev_r2",
      tip: "444455556666",
      requestedAt: new Date(NOW - 30_000).toISOString(),
    };
    return {
      canonical: "E:\\repo",
      paths: { comms: "E:\\repo\\.tower\\comms" },
      async readState() {
        return state;
      },
      async listMissions() {
        return missions;
      },
      async readReview(id: string) {
        return id === "M1" ? current : undefined;
      },
      async listReviewHistory(id: string) {
        return id === "M1" ? history : [];
      },
    };
  }

  test("bounds roster history, prioritizes active cards and limits session concurrency", async () => {
    const roster: Record<string, RosterEntry> = {
      rev_old: { role: "reviewer", mission: "M_old", status: "released" },
    };
    for (let i = 0; i < 79; i++) roster[`hist_${i}`] = { role: "worker", mission: `M_hist_${i}`, status: "released" };
    roster.rev_active = { role: "reviewer", mission: "M_active", status: "active" };
    roster.w_active_1 = { role: "worker", mission: "M_active_1", status: "active" };
    roster.w_active_2 = { role: "worker", mission: "M_active_2", status: "active" };
    const state: TowerState = {
      version: 1,
      base: "main",
      ownerSessionID: "owner",
      mode: "on",
      missions: [],
      roster,
      reviews: {},
    };
    const historyCalls: string[] = [];
    const reviewCalls: string[] = [];
    let missionListCalls = 0;
    const store: AgentStorePort = {
      ...fakeStore(state),
      async listMissions() {
        missionListCalls++;
        return [];
      },
      async listReviewHistory(id) {
        historyCalls.push(id);
        return [];
      },
      async readReview(id) {
        reviewCalls.push(id);
        return undefined;
      },
    };
    let inFlight = 0;
    let maxInFlight = 0;
    const sessionCalls: string[] = [];
    const snap = await collectAgentsSnapshot(store, async (sessionID) => {
      sessionCalls.push(sessionID);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
      return session({ outcome: undefined });
    }, NOW);

    expect(snap.agents).toHaveLength(MAX_TRACKED_AGENT_CARDS);
    const ids = new Set(snap.agents.map((card) => card.sessionID));
    expect(ids.has("rev_active")).toBe(true);
    expect(ids.has("w_active_1")).toBe(true);
    expect(ids.has("w_active_2")).toBe(true);
    expect(ids.has("hist_78")).toBe(true);
    expect(ids.has("hist_22")).toBe(true);
    expect(ids.has("hist_21")).toBe(false);
    expect(ids.has("rev_old")).toBe(false);
    expect(sessionCalls).toHaveLength(MAX_TRACKED_AGENT_CARDS);
    expect(maxInFlight).toBeLessThanOrEqual(SESSION_GET_CONCURRENCY);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(historyCalls).toEqual(["M_active"]);
    expect(reviewCalls).toEqual(["M_active"]);
    expect(missionListCalls).toBe(1);
  });

  test("keeps the first MAX_TRACKED_AGENT_CARDS active sessions in roster order", async () => {
    const sessionIDs = Array.from({ length: 65 }, (_, i) => `active_${i}`);
    const roster: Record<string, RosterEntry> = Object.fromEntries(
      sessionIDs.map((sessionID) => [sessionID, { role: "worker", mission: "M1", status: "active" }]),
    );
    const state: TowerState = {
      version: 1,
      base: "main",
      ownerSessionID: "owner",
      mode: "on",
      missions: ["M1"],
      roster,
      reviews: {},
    };
    const sessionCalls: string[] = [];
    const snap = await collectAgentsSnapshot(fakeStore(state), async (sessionID) => {
      sessionCalls.push(sessionID);
      return session({ outcome: undefined, time: { created: NOW - 50_000, busy: NOW - 18_000 } });
    }, NOW);

    const expectedIDs = sessionIDs.slice(0, MAX_TRACKED_AGENT_CARDS);
    expect(snap.agents).toHaveLength(MAX_TRACKED_AGENT_CARDS);
    expect(snap.agents.map((card) => card.sessionID)).toEqual(expectedIDs);
    expect(sessionCalls).toHaveLength(MAX_TRACKED_AGENT_CARDS);
    expect(sessionCalls).toEqual(expectedIDs);
  });

  test("snapshot handler wrapper returns structured failures and normal snapshots", async () => {
    const failingStore: AgentStorePort = {
      ...fakeStore(undefined),
      async readState() {
        throw new Error("boom");
      },
    };
    const failed = await runSnapshotHandler(failingStore, async () => session(), {
      error: (type, message, data) => ({ type, message, data }),
    });
    expect(failed).toMatchObject({
      type: "snapshot_failed",
      data: { reason: "boom" },
    });
    if (!("canonical" in failed)) expect(failed.message).toContain("boom");

    const snap = await runSnapshotHandler(fakeStore(undefined), async () => session(), {
      error: (type, message, data) => ({ type, message, data }),
    });
    expect(isTowerAgentsSnapshot(snap)).toBe(true);
  });

  test("propagates readState failures so the snapshot handler can return snapshot_failed", async () => {
    const store = fakeStore(undefined);
    const failingStore: AgentStorePort = {
      ...store,
      async readState() {
        throw new Error("store unavailable");
      },
    };
    await expect(collectAgentsSnapshot(failingStore, async () => session(), NOW)).rejects.toThrow("store unavailable");
  });

  test("maps foreign state to the stable snapshot failure reason", async () => {
    const store = fakeStore(undefined);
    const failingStore: AgentStorePort = {
      ...store,
      async readState() {
        throw new ForeignTowerStateError("Kimi Code Tower state");
      },
    };
    const failed = await runSnapshotHandler(failingStore, async () => session(), {
      error: (type, message, data) => ({ type, message, data }),
    });
    expect(failed).toMatchObject({ type: "snapshot_failed", data: { reason: "foreign-state" } });
    if (!("canonical" in failed)) expect(failed.message).toContain("Kimi Code Tower state");
  });

  test("keeps the full foreign refusal remedy while truncating generic failures", async () => {
    const remedy = "Move .tower/comms (and .tower/worktrees if present) away or continue in Kimi Code Tower.";
    const store = fakeStore(undefined);
    const foreignStore: AgentStorePort = {
      ...store,
      async readState() {
        throw new ForeignTowerStateError(`${"evidence ".repeat(40)}${remedy}`);
      },
    };
    const foreign = await runSnapshotHandler(foreignStore, async () => session(), {
      error: (type, message, data) => ({ type, message, data }),
    });
    expect(foreign).toMatchObject({ type: "snapshot_failed", data: { reason: "foreign-state" } });
    if (!("canonical" in foreign)) expect(foreign.message).toContain(remedy);

    const genericStore: AgentStorePort = {
      ...store,
      async readState() {
        throw new Error("x".repeat(400));
      },
    };
    const generic = await runSnapshotHandler(genericStore, async () => session(), {
      error: (type, message, data) => ({ type, message, data }),
    });
    expect(generic).toMatchObject({ type: "snapshot_failed" });
    if (!("canonical" in generic)) expect(generic.message.length).toBe("读取 Tower 子 Agent 失败: ".length + 240);
  });

  test("returns empty mode-off snapshot when state.json is absent", async () => {
    const snap = await collectAgentsSnapshot(fakeStore(undefined), async () => {
      throw new Error("should not query sessions");
    }, NOW);
    expect(snap).toEqual({ canonical: "E:\\repo", commsDir: "E:\\repo\\.tower\\comms", mode: "off", generatedAt: NOW, agents: [] });
    expect(isTowerAgentsSnapshot(snap)).toBe(true);
  });

  test("merges review history and current round, tolerates deleted sessions, returns pure JSON", async () => {
    const roster: Record<string, RosterEntry> = {
      rev_r1: { role: "reviewer", mission: "M1", status: "released" },
      rev_r2: { role: "reviewer", mission: "M1", status: "active" },
      w_gone: { role: "worker", mission: "M1", status: "released" },
    };
    const state: TowerState = {
      version: 1,
      base: "main",
      ownerSessionID: "owner",
      mode: "on",
      missions: ["M1"],
      roster,
      reviews: {},
    };
    const snap = await collectAgentsSnapshot(
      fakeStore(state),
      async (sid) => {
        if (sid === "w_gone") throw new Error("session not found");
        return session({
          title: sid === "rev_r2" ? "Tower review M1 r2" : "Tower review M1 r1",
          outcome: sid === "rev_r2" ? undefined : "succeeded",
          time: { created: NOW - 40_000, busy: NOW - 20_000, updated: NOW - 20_000 },
        });
      },
      NOW,
    );

    expect(snap.mode).toBe("on");
    expect(snap.canonical).toBe("E:\\repo");
    const r1 = snap.agents.find((c) => c.sessionID === "rev_r1");
    const r2 = snap.agents.find((c) => c.sessionID === "rev_r2");
    const gone = snap.agents.find((c) => c.sessionID === "w_gone");
    expect(r1?.round).toBe(1);
    expect(r1?.title).toBe("M1 review r1: feat/export-csv");
    expect(r1?.state).toBe("done");
    expect(r2?.round).toBe(2);
    expect(r2?.state).toBe("run");
    expect(gone?.state).toBe("stopped");
    expect(gone?.statusNote).toContain("会话查询失败");
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
    expect(isTowerAgentsSnapshot(snap)).toBe(true);
  });
});
