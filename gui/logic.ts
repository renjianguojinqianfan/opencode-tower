import type { AgentCardState, TowerAgentCard, TowerAgentsSnapshot } from "./types";

export interface RpcResponseLike {
  ok: boolean;
  status: number;
  json?: unknown;
  text: string;
  error?: string;
}

export type SnapshotParseResult =
  | { ok: true; snapshot: TowerAgentsSnapshot }
  | { ok: false; message: string; errorType: string | null };

export interface SerialState {
  serials: Record<string, number>;
  nextSerial: number;
}

export type FetchSource = "boot" | "manual" | "event" | "poll" | "reconnect";

export interface FetchViewState {
  phase: "idle" | "loading" | "ok" | "error";
  snapshot: TowerAgentsSnapshot | null;
  errorMessage: string;
  errorType: string | null;
  lastSuccessAt: number | null;
  latestSeq: number;
  appliedSeq: number;
  inFlight: boolean;
}

export interface PanelDirectoryInput {
  activeDir: string;
  canonicalDir: string;
  fetchState: FetchViewState;
  bootStarted: boolean;
  directory: string;
  active: boolean;
}

export interface PanelDirectoryUpdate {
  activeDir: string;
  canonicalDir: string;
  fetchState: FetchViewState;
  bootStarted: boolean;
  resetSnapshot: boolean;
  shouldStartBoot: boolean;
  shouldFetch: boolean;
}

export function applyPanelDirectory(input: PanelDirectoryInput): PanelDirectoryUpdate {
  const unchanged: PanelDirectoryUpdate = {
    activeDir: input.activeDir,
    canonicalDir: input.canonicalDir,
    fetchState: input.fetchState,
    bootStarted: input.bootStarted,
    resetSnapshot: false,
    shouldStartBoot: false,
    shouldFetch: false,
  };
  if (!input.directory || input.directory === input.activeDir) return unchanged;
  if (input.activeDir && !input.active) return unchanged;

  if (!input.activeDir) {
    const shouldStartBoot = !input.bootStarted;
    return {
      ...unchanged,
      activeDir: input.directory,
      bootStarted: input.bootStarted || shouldStartBoot,
      shouldStartBoot,
      shouldFetch: shouldStartBoot,
    };
  }

  return {
    ...unchanged,
    activeDir: input.directory,
    canonicalDir: "",
    fetchState: {
      ...initialFetchState(),
      latestSeq: input.fetchState.latestSeq + 1,
    },
    resetSnapshot: true,
    shouldFetch: true,
  };
}

const STATE_VIEW = {
  run: { label: "运行中", glyph: "●", token: "status-info" },
  done: { label: "完成", glyph: "✓", token: "status-success" },
  fail: { label: "失败", glyph: "✕", token: "status-danger" },
  stopped: { label: "已停止", glyph: "■", token: "text-weak" },
} as const;

export function stateView(state: AgentCardState): { label: string; glyph: string; token: "status-info" | "status-success" | "status-danger" | "text-weak" } {
  return STATE_VIEW[state];
}

export function pad2(value: number): string {
  return String(Math.max(0, Math.floor(value))).padStart(2, "0");
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 秒";
  const total = Math.floor(ms / 1000);
  if (total < 60) return `${total} 秒`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分`;
  }
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return `${h} 小时 ${m} 分`;
}

export function formatElapsed(card: { state: AgentCardState; startedAt: number; endedAt: number | null }, now: number): string {
  const end = card.state === "run" ? now : (card.endedAt ?? card.startedAt);
  return formatDuration(end - card.startedAt);
}

export function variantLabel(variant: string | null): string | null {
  if (!variant) return null;
  const trimmed = variant.trim();
  if (!trimmed || trimmed === "default" || trimmed === "off" || trimmed === "on") return null;
  if (trimmed.toLowerCase() === "xhigh") return "XHigh";
  return trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function modelLine(card: { modelId: string | null; variant: string | null }, displayName?: string | null): string {
  const base = displayName && displayName.trim() ? displayName.trim() : card.modelId ?? "";
  if (!base) return "";
  const eff = variantLabel(card.variant);
  return eff ? `${base} · ${eff}` : base;
}

export function sortCards(cards: TowerAgentCard[]): TowerAgentCard[] {
  return cards.slice().sort((a, b) => {
    const ar = a.state === "run" ? 0 : 1;
    const br = b.state === "run" ? 0 : 1;
    if (ar !== br) return ar - br;
    if (ar === 0 && a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
    return a.order - b.order;
  });
}

export function initialSerialState(): SerialState {
  return { serials: {}, nextSerial: 1 };
}

export function resetSerialsForProjectSwitch(current: SerialState, resetSnapshot: boolean): SerialState {
  return resetSnapshot ? initialSerialState() : current;
}

export function assignSerials(cards: TowerAgentCard[], current: SerialState): SerialState {
  const serials = { ...current.serials };
  let nextSerial = current.nextSerial;
  const byOrder = cards.slice().sort((a, b) => a.order - b.order);
  for (const card of byOrder) {
    if (!Object.prototype.hasOwnProperty.call(serials, card.sessionID)) {
      serials[card.sessionID] = nextSerial++;
    }
  }
  return { serials, nextSerial };
}

export function headerMeta(cards: TowerAgentCard[]): string {
  const running = cards.filter((c) => c.state === "run").length;
  const done = cards.filter((c) => c.state === "done").length;
  return `${running} 运行中 · ${done} 已完成`;
}

export function gridColumns(width: number): number {
  if (!Number.isFinite(width) || width < 440) return 1;
  return width >= 680 ? 3 : 2;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isFiniteNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

export function isTowerAgentCard(value: unknown): value is TowerAgentCard {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.sessionID === "string" &&
    isNullableString(value.missionID) &&
    (value.role === "worker" || value.role === "reviewer") &&
    (value.round === null || isFiniteNumber(value.round)) &&
    typeof value.title === "string" &&
    isNullableString(value.modelId) &&
    isNullableString(value.providerId) &&
    isNullableString(value.variant) &&
    (value.state === "run" || value.state === "done" || value.state === "fail" || value.state === "stopped") &&
    typeof value.statusNote === "string" &&
    isFiniteNumber(value.startedAt) &&
    (value.endedAt === null || isFiniteNumber(value.endedAt)) &&
    isFiniteNumber(value.order)
  );
}

export function isTowerAgentsSnapshot(value: unknown): value is TowerAgentsSnapshot {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.canonical === "string" &&
    typeof value.commsDir === "string" &&
    (value.mode === "on" || value.mode === "off") &&
    isFiniteNumber(value.generatedAt) &&
    Array.isArray(value.agents) &&
    value.agents.every(isTowerAgentCard)
  );
}

export function parseSnapshotResponse(res: RpcResponseLike): SnapshotParseResult {
  if (!res || res.ok !== true) {
    const body = isPlainObject(res?.json) ? res.json : {};
    const message =
      (typeof body.message === "string" && body.message) ||
      (res && typeof res.error === "string" && res.error) ||
      (res && res.text) ||
      `HTTP ${res ? res.status : 0}`;
    const errorType = typeof body.type === "string" ? body.type : null;
    return { ok: false, message, errorType };
  }
  if (!isPlainObject(res.json) || !Object.prototype.hasOwnProperty.call(res.json, "output")) {
    return { ok: false, message: "响应缺少 output 字段包装", errorType: "invalid_envelope" };
  }
  if (!isTowerAgentsSnapshot(res.json.output)) {
    return { ok: false, message: "快照 DTO 字段不符合契约", errorType: "invalid_shape" };
  }
  return { ok: true, snapshot: res.json.output };
}

export function initialFetchState(): FetchViewState {
  return {
    phase: "idle",
    snapshot: null,
    errorMessage: "",
    errorType: null,
    lastSuccessAt: null,
    latestSeq: 0,
    appliedSeq: 0,
    inFlight: false,
  };
}

export function beginFetch(state: FetchViewState, source: FetchSource): { state: FetchViewState; seq: number | null } {
  if (source !== "manual" && state.inFlight) return { state, seq: null };
  const seq = state.latestSeq + 1;
  return { state: { ...state, phase: "loading", latestSeq: seq, inFlight: true }, seq };
}

export function completeFetch(state: FetchViewState, seq: number, result: SnapshotParseResult, now: number): { state: FetchViewState; applied: boolean } {
  if (seq !== state.latestSeq || seq < state.appliedSeq) return { state, applied: false };
  if (result.ok) {
    return {
      applied: true,
      state: {
        ...state,
        phase: "ok",
        snapshot: result.snapshot,
        errorMessage: "",
        errorType: null,
        lastSuccessAt: now,
        appliedSeq: seq,
        inFlight: false,
      },
    };
  }
  return {
    applied: true,
    state: {
      ...state,
      phase: "error",
      errorMessage: result.message,
      errorType: result.errorType,
      appliedSeq: seq,
      inFlight: false,
    },
  };
}

export function formatClock(epochMs: number | null): string {
  if (epochMs === null) return "从未成功刷新";
  const d = new Date(epochMs);
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  const s = String(d.getSeconds()).padStart(2, "0");
  return `${h}:${m}:${s}`;
}
