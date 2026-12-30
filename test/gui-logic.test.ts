import { describe, expect, test } from "bun:test";
import type { TowerAgentCard, TowerAgentsSnapshot } from "../gui/types";
import {
  applyPanelDirectory,
  assignSerials,
  beginFetch,
  completeFetch,
  formatClock,
  formatDuration,
  formatElapsed,
  gridColumns,
  headerMeta,
  initialFetchState,
  initialSerialState,
  modelLine,
  parseSnapshotResponse,
  resetSerialsForProjectSwitch,
  sortCards,
  variantLabel,
  type RpcResponseLike,
} from "../gui/logic";

function card(partial: Partial<TowerAgentCard> & Pick<TowerAgentCard, "sessionID" | "state" | "order">): TowerAgentCard {
  return {
    missionID: "M1",
    role: "worker",
    round: null,
    title: partial.sessionID,
    modelId: "k3.2-flash",
    providerId: "kimi",
    variant: "high",
    statusNote: "",
    startedAt: 10_000,
    endedAt: partial.state === "run" ? null : 20_000,
    ...partial,
  };
}

function snapshot(agents: TowerAgentCard[]): TowerAgentsSnapshot {
  return { canonical: "E:\\repo", commsDir: "E:\\repo\\.tower\\comms", mode: "on", generatedAt: 123, agents };
}

describe("gui logic formatting", () => {
  test("formatDuration and formatElapsed handle seconds, minutes and hours", () => {
    expect(formatDuration(0)).toBe("0 秒");
    expect(formatDuration(18_999)).toBe("18 秒");
    expect(formatDuration(60_000)).toBe("1 分");
    expect(formatDuration(68_000)).toBe("1 分 8 秒");
    expect(formatDuration(3_660_000)).toBe("1 小时 1 分");
    expect(formatDuration(-50)).toBe("0 秒");
    expect(formatElapsed(card({ sessionID: "r", state: "run", startedAt: 1000, order: 0 }), 19_000)).toBe("18 秒");
    expect(formatElapsed(card({ sessionID: "d", state: "done", startedAt: 1000, endedAt: 19_000, order: 0 }), 999_000)).toBe("18 秒");
  });

  test("variantLabel and modelLine format effort suffix cleanly", () => {
    expect(variantLabel("high")).toBe("High");
    expect(variantLabel("low")).toBe("Low");
    expect(variantLabel("xhigh")).toBe("XHigh");
    expect(variantLabel("high-reasoning")).toBe("High Reasoning");
    expect(variantLabel("default")).toBeNull();
    expect(variantLabel("off")).toBeNull();
    expect(variantLabel(null)).toBeNull();

    expect(modelLine({ modelId: "k3.2-flash", variant: "high" }, "K3.2 Flash")).toBe("K3.2 Flash · High");
    expect(modelLine({ modelId: "plain-model", variant: null })).toBe("plain-model");
    expect(modelLine({ modelId: null, variant: "high" })).toBe("");
  });

  test("sortCards puts running first by startedAt, keeps stable order for others", () => {
    const input = [
      card({ sessionID: "done1", state: "done", order: 1 }),
      card({ sessionID: "runLater", state: "run", startedAt: 5000, order: 2 }),
      card({ sessionID: "done0", state: "done", order: 0 }),
      card({ sessionID: "runEarly", state: "run", startedAt: 2000, order: 3 }),
    ];
    expect(sortCards(input).map((c) => c.sessionID)).toEqual(["runEarly", "runLater", "done0", "done1"]);
    expect(input[0]?.sessionID).toBe("done1");
  });

  test("assignSerials is stable and assigns new serials in spawn order", () => {
    const s1 = assignSerials(
      [card({ sessionID: "b", state: "done", order: 1 }), card({ sessionID: "a", state: "done", order: 0 })],
      initialSerialState(),
    );
    expect(s1.serials.a).toBe(1);
    expect(s1.serials.b).toBe(2);

    const s2 = assignSerials(
      [card({ sessionID: "new", state: "run", order: 2 }), card({ sessionID: "b", state: "done", order: 1 }), card({ sessionID: "a", state: "done", order: 0 })],
      s1,
    );
    expect(s2.serials).toEqual({ a: 1, b: 2, new: 3 });
    expect(s1.nextSerial).toBe(3); // previous state not mutated
  });

  test("headerMeta shows running and completed counts separately", () => {
    expect(headerMeta([])).toBe("0 运行中 · 0 已完成");
    expect(
      headerMeta([
        card({ sessionID: "1", state: "run", order: 0 }),
        card({ sessionID: "2", state: "run", order: 1 }),
        card({ sessionID: "3", state: "done", order: 2 }),
        card({ sessionID: "4", state: "fail", order: 3 }),
      ]),
    ).toBe("2 运行中 · 1 已完成");
  });

  test("gridColumns maps widths to 1, 2, 3 columns", () => {
    expect(gridColumns(320)).toBe(1);
    expect(gridColumns(439)).toBe(1);
    expect(gridColumns(440)).toBe(2);
    expect(gridColumns(679)).toBe(2);
    expect(gridColumns(680)).toBe(3);
  });

  test("formatClock is timezone-local HH:MM:SS", () => {
    const ms = new Date(2026, 5, 1, 9, 5, 3).getTime();
    expect(formatClock(ms)).toBe("09:05:03");
    expect(formatClock(null)).toBe("从未成功刷新");
  });
});

describe("panel directory initialization", () => {
  test("waits for a non-empty panel directory before starting boot", () => {
    const state = initialFetchState();
    const waiting = applyPanelDirectory({
      activeDir: "",
      canonicalDir: "",
      fetchState: state,
      bootStarted: false,
      directory: "",
      active: true,
    });
    expect(waiting).toMatchObject({ activeDir: "", bootStarted: false, shouldStartBoot: false, shouldFetch: false });
    expect(waiting.fetchState).toBe(state);
  });

  test("starts the first boot with the panel directory", () => {
    const ready = applyPanelDirectory({
      activeDir: "",
      canonicalDir: "",
      fetchState: initialFetchState(),
      bootStarted: false,
      directory: "E:\\repo-a",
      active: true,
    });
    expect(ready).toMatchObject({
      activeDir: "E:\\repo-a",
      bootStarted: true,
      shouldStartBoot: true,
      shouldFetch: true,
    });
  });

  test("switching active projects clears the old snapshot and makes in-flight responses stale", () => {
    const snapA = snapshot([card({ sessionID: "a", state: "done", order: 0 })]);
    let state = initialFetchState();
    const loadedA = beginFetch(state, "boot");
    state = completeFetch(loadedA.state, loadedA.seq!, { ok: true, snapshot: snapA }, 1000).state;
    const oldRequest = beginFetch(state, "manual");
    state = oldRequest.state;

    const switched = applyPanelDirectory({
      activeDir: "E:\\repo-a",
      canonicalDir: snapA.canonical,
      fetchState: state,
      bootStarted: true,
      directory: "E:\\repo-b",
      active: true,
    });
    expect(switched).toMatchObject({
      activeDir: "E:\\repo-b",
      canonicalDir: "",
      resetSnapshot: true,
      shouldStartBoot: false,
      shouldFetch: true,
    });
    expect(switched.fetchState.snapshot).toBeNull();
    expect(switched.fetchState.latestSeq).toBe(state.latestSeq + 1);
    expect(switched.fetchState.inFlight).toBe(false);

    const newRequest = beginFetch(switched.fetchState, "event");
    expect(newRequest.seq).toBe(state.latestSeq + 2);
    const stale = completeFetch(newRequest.state, oldRequest.seq!, { ok: true, snapshot: snapA }, 2000);
    expect(stale.applied).toBe(false);
    expect(stale.state.snapshot).toBeNull();
  });

  test("project switches reset serials so new sessions restart at 1 without old session IDs", () => {
    const current = assignSerials([
      card({ sessionID: "a1", state: "done", order: 0 }),
      card({ sessionID: "a2", state: "done", order: 1 }),
    ], initialSerialState());
    const switched = applyPanelDirectory({
      activeDir: "E:\\repo-a",
      canonicalDir: "E:\\repo-a",
      fetchState: initialFetchState(),
      bootStarted: true,
      directory: "E:\\repo-b",
      active: true,
    });
    expect(switched.resetSnapshot).toBe(true);

    const reset = resetSerialsForProjectSwitch(current, switched.resetSnapshot);
    expect(reset).toEqual({ serials: {}, nextSerial: 1 });
    expect(reset.serials).not.toBe(current.serials);
    expect(reset.serials.a1).toBeUndefined();
    expect(reset.serials.a2).toBeUndefined();
    expect(assignSerials([card({ sessionID: "b1", state: "done", order: 0 })], reset).serials).toEqual({ b1: 1 });
    expect(current).toEqual({ serials: { a1: 1, a2: 2 }, nextSerial: 3 });
  });

  test("unchanged panel state preserves serials without mutating them", () => {
    const current = assignSerials([card({ sessionID: "a1", state: "done", order: 0 })], initialSerialState());
    const unchanged = applyPanelDirectory({
      activeDir: "E:\\repo-a",
      canonicalDir: "E:\\repo-a",
      fetchState: initialFetchState(),
      bootStarted: true,
      directory: "E:\\repo-a",
      active: true,
    });
    expect(unchanged.resetSnapshot).toBe(false);

    const preserved = resetSerialsForProjectSwitch(current, unchanged.resetSnapshot);
    expect(preserved).toBe(current);
    expect(preserved).toEqual({ serials: { a1: 1 }, nextSerial: 2 });
    expect(current).toEqual({ serials: { a1: 1 }, nextSerial: 2 });
  });

  test("an inactive background tab cannot overwrite the active directory", () => {
    const state = initialFetchState();
    const unchanged = applyPanelDirectory({
      activeDir: "E:\\repo-a",
      canonicalDir: "E:\\repo-a",
      fetchState: state,
      bootStarted: true,
      directory: "E:\\repo-b",
      active: false,
    });
    expect(unchanged).toMatchObject({ activeDir: "E:\\repo-a", canonicalDir: "E:\\repo-a", shouldFetch: false });
    expect(unchanged.fetchState).toBe(state);
  });
});

describe("parseSnapshotResponse and fetch state machine", () => {
  test("unwraps res.json.output and rejects unwrapped DTO", () => {
    const snap = snapshot([card({ sessionID: "a", state: "done", order: 0 })]);
    const ok = parseSnapshotResponse({ ok: true, status: 200, json: { output: snap }, text: JSON.stringify({ output: snap }) });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.snapshot.agents).toHaveLength(1);

    const unwrapped = parseSnapshotResponse({ ok: true, status: 200, json: snap, text: JSON.stringify(snap) });
    expect(unwrapped.ok).toBe(false);
  });

  test("handles HTTP errors, rpc error bodies and transport failures", () => {
    const e1 = parseSnapshotResponse({ ok: false, status: 400, json: { type: "snapshot_failed", message: "读取失败: bad json" }, text: "{}", error: "读取失败: bad json" });
    expect(e1).toEqual({ ok: false, message: "读取失败: bad json", errorType: "snapshot_failed" });

    const unavailable = parseSnapshotResponse({
      ok: false,
      status: 400,
      json: { type: "rpc.unavailable", message: "RPC is unavailable: tower" },
      text: "{}",
    });
    expect(unavailable).toEqual({ ok: false, message: "RPC is unavailable: tower", errorType: "rpc.unavailable" });

    const e2 = parseSnapshotResponse({ ok: false, status: 0, text: "", error: "request timed out" });
    expect(e2.ok).toBe(false);
    if (!e2.ok) expect(e2.message).toBe("request timed out");

    const malformed = parseSnapshotResponse({ ok: true, status: 200, json: { output: { canonical: 1 } }, text: "" });
    expect(malformed.ok).toBe(false);
  });

  test("manual refresh supersedes in-flight work, stale results dropped, errors keep last snapshot", () => {
    let s = initialFetchState();
    const b1 = beginFetch(s, "poll");
    s = b1.state;
    expect(s.phase).toBe("loading");
    expect(b1.seq).toBe(1);

    // Non-manual event/poll skips while in flight.
    expect(beginFetch(s, "event").seq).toBeNull();

    // Manual supersede starts seq 2 even while in flight.
    const b2 = beginFetch(s, "manual");
    s = b2.state;
    expect(b2.seq).toBe(2);

    const snap = snapshot([card({ sessionID: "a", state: "done", order: 0 })]);
    // Seq 1 arriving after seq 2 was issued is stale.
    const stale = completeFetch(s, 1, { ok: true, snapshot: snap }, 1000);
    expect(stale.applied).toBe(false);
    s = stale.state;

    const ok2 = completeFetch(s, 2, { ok: true, snapshot: snap }, 2000);
    expect(ok2.applied).toBe(true);
    expect(ok2.state.phase).toBe("ok");
    expect(ok2.state.inFlight).toBe(false);
    s = ok2.state;

    // Failing manual refresh keeps previous snapshot.
    const b3 = beginFetch(s, "manual");
    s = b3.state;
    const err = completeFetch(s, 3, { ok: false, message: "bad", errorType: "snapshot_failed" }, 3000);
    expect(err.state.phase).toBe("error");
    expect(err.state.snapshot).toBe(snap);
    expect(err.state.errorMessage).toBe("bad");
  });

  test("RpcResponseLike compatibility shape", () => {
    const r: RpcResponseLike = { ok: false, status: 500, text: "boom" };
    const p = parseSnapshotResponse(r);
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.message).toBe("boom");
  });
});
