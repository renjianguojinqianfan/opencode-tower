import { describe, expect, test } from "bun:test";
import {
  buildAgentCards,
  collectAgentsSnapshot,
  type AgentSessionInfo,
  type AgentStorePort,
} from "../src/agent-cards";
import type { MissionFile, ReviewFile, RosterEntry, TowerState } from "../src/store";
import { isTowerAgentsSnapshot } from "../gui/logic";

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

  test("running vs done vs fail vs stopped mapping never treats idle/pause as done", () => {
    const mk = (sid: string, entry: Partial<RosterEntry>, info: Partial<AgentSessionInfo> | null) => ({
      roster: { [sid]: rosterEntry({ role: "worker", ...entry }) },
      mission: [{ id: "M1", title: "任务", status: "active", branch: "feat/x" }],
      info: info === null ? null : session(info),
    });
    const cases: Array<[string, ReturnType<typeof mk>, string]> = [
      ["running", mk("s1", { status: "active" }, session({ outcome: undefined, time: { created: NOW - 50_000, updated: NOW - 1000, busy: NOW - 18_000 } })), "run"],
      ["done-outcome", mk("s2", { status: "released" }, session({ outcome: "succeeded" })), "done"],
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
