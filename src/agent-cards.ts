import type { TowerAgentCard, TowerAgentsSnapshot } from "../gui/types";
import type { MissionFile, ReviewFile, RosterEntry, TowerState } from "./store";
import { isForeignTowerStateError } from "./foreign-state";

export interface AgentStorePort {
  readonly canonical: string;
  readonly paths: { readonly comms: string };
  readState(): Promise<TowerState | undefined>;
  listMissions(): Promise<MissionFile[]>;
  readReview(id: string): Promise<ReviewFile | undefined>;
  listReviewHistory(missionID: string): Promise<ReviewFile[]>;
}

export const MAX_TRACKED_AGENT_CARDS = 60;
export const SESSION_GET_CONCURRENCY = 8;

export interface AgentSessionInfo {
  title?: string;
  model?: { id?: string; providerID?: string; variant?: string };
  outcome?: string;
  time: { created?: number; updated?: number; busy?: number; idle?: number };
}

export interface AgentMissionInfo {
  id: string;
  title?: string;
  status?: string;
  branch?: string;
}

export interface AgentReviewInfo {
  round: number;
  status: string;
  reviewerSessionID: string | null;
  requestedAt?: string;
  completedAt?: string;
  tip?: string;
}

export interface FinalReviewAgentInfo {
  reviewerSessionID: string | null;
  target: string;
  status: string;
  requestedAt?: string;
  reviewedAt?: string;
}

export interface BuildAgentCardsInput {
  roster: Record<string, RosterEntry>;
  missions: AgentMissionInfo[];
  reviews: AgentReviewInfo[];
  finalReview?: FinalReviewAgentInfo | null;
  sessions: Record<string, AgentSessionInfo | null>;
  now: number;
}

function parseIsoMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function finiteOr(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeVariant(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "default" || trimmed === "off" || trimmed === "on") return null;
  return trimmed;
}

function parseReviewRound(sessionTitle: string | undefined): number | null {
  if (!sessionTitle) return null;
  const match = /\br(\d+)\s*$/.exec(sessionTitle);
  return match && match[1] ? Number(match[1]) : null;
}

function historicalFinalReviewTarget(sessionTitle: string | undefined): string {
  const prefix = "Tower final review ";
  return sessionTitle?.startsWith(prefix) ? sessionTitle.slice(prefix.length).trim() : "";
}

function workerTitle(missionID: string | null, mission: AgentMissionInfo | undefined, sessionTitle: string | undefined): string {
  const missionTitle = mission?.title?.trim();
  let fallback = "";
  if (!missionTitle && sessionTitle) {
    const prefix = missionID ? `Tower ${missionID}: ` : "Tower ";
    fallback = sessionTitle.startsWith(prefix) ? sessionTitle.slice(prefix.length).trim() : sessionTitle;
  }
  const label = missionTitle || fallback || missionID || "worker";
  return missionID && label !== missionID ? `${missionID} · ${label}` : label;
}

export function buildAgentCards(input: BuildAgentCardsInput): TowerAgentCard[] {
  const missionById = new Map(input.missions.map((m) => [m.id, m]));
  const reviewBySession = new Map<string, AgentReviewInfo>();
  for (const review of input.reviews) {
    const sid = review.reviewerSessionID;
    if (!sid) continue;
    const prev = reviewBySession.get(sid);
    if (!prev || review.round >= prev.round) reviewBySession.set(sid, review);
  }
  const finalReview = input.finalReview ?? null;
  const cards: TowerAgentCard[] = [];
  let order = 0;

  for (const [sessionID, entry] of Object.entries(input.roster)) {
    if (entry.role !== "worker" && entry.role !== "reviewer") continue;
    const role = entry.role;
    const missionID = typeof entry.mission === "string" && entry.mission.trim() ? entry.mission : null;
    const mission = missionID ? missionById.get(missionID) : undefined;
    const info = input.sessions[sessionID] ?? null;
    const review = role === "reviewer" ? reviewBySession.get(sessionID) : undefined;
    const isFinalReview = role === "reviewer" && !review && !missionID;
    const matchedFinalReview = isFinalReview && finalReview?.reviewerSessionID === sessionID ? finalReview : null;

    const round = review?.round ?? parseReviewRound(info?.title);
    let title: string;
    if (role === "worker") {
      title = workerTitle(missionID, mission, info?.title);
    } else {
      const prefix = isFinalReview || !missionID
        ? "final review"
        : `${missionID} review${round ? ` r${round}` : ""}`;
      const target = matchedFinalReview?.target ||
        (isFinalReview ? historicalFinalReviewTarget(info?.title) : "") ||
        mission?.branch?.trim() ||
        (review?.tip ? review.tip.slice(0, 8) : "");
      title = target ? `${prefix}: ${target}` : prefix;
    }

    const rawModelId = info?.model?.id?.trim();
    const rawProviderId = info?.model?.providerID?.trim();

    const created = finiteOr(info?.time.created);
    const busy = finiteOr(info?.time.busy);
    const idle = finiteOr(info?.time.idle);
    const updated = finiteOr(info?.time.updated);
    const requestedMs = parseIsoMs(review?.requestedAt) ?? parseIsoMs(matchedFinalReview?.requestedAt);
    const baseFallback = created ?? requestedMs ?? parseIsoMs(entry.lifecycleAt) ?? parseIsoMs(entry.diedAt) ?? input.now;

    const isRunning = entry.status === "active" && info !== null && busy !== undefined && (idle === undefined || busy > idle);

    let state: TowerAgentCard["state"];
    let statusNote: string;
    let startedAt: number;
    let endedAt: number | null;

    if (isRunning && busy !== undefined) {
      state = "run";
      startedAt = created !== undefined && busy >= created ? busy : baseFallback;
      endedAt = null;
      statusNote = "正在执行当前 turn（roster active 且 time.busy > time.idle）";
    } else {
      const end = idle ?? updated ?? parseIsoMs(review?.completedAt) ?? parseIsoMs(entry.diedAt) ?? parseIsoMs(entry.lifecycleAt) ?? baseFallback;
      startedAt = busy !== undefined && busy >= baseFallback && busy <= end ? busy : baseFallback;
      endedAt = Math.max(startedAt, end);

      if (info?.outcome === "failed" || entry.lifecycle === "execution-failed") {
        state = "fail";
        statusNote = entry.deathReason || entry.lifecycleDetail || "最近一次执行失败（outcome=failed）";
      } else if (entry.diedAt && !entry.expectedInterrupt) {
        state = "fail";
        statusNote = `异常终止（${entry.deathStatus ?? "unknown"}）${entry.deathReason ? `: ${entry.deathReason}` : ""}`;
      } else if (
        entry.lifecycle === "idle-without-complete" ||
        entry.lifecycle === "idle-without-review" ||
        entry.lifecycle === "execution-interrupted" ||
        entry.lifecycle === "paused" ||
        entry.lifecycle === "mission-abandoned"
      ) {
        state = "stopped";
        const labels: Record<string, string> = {
          "idle-without-complete": "空闲但未调用 TowerComplete 交付",
          "idle-without-review": "空闲但未提交评审",
          "execution-interrupted": "执行被中断",
          paused: "已暂停",
          "mission-abandoned": "mission 已放弃",
        };
        statusNote = labels[entry.lifecycle] ?? entry.lifecycle;
      } else if (info === null) {
        state = "stopped";
        statusNote = "会话查询失败或已删除，保守显示为未在运行";
      } else if (info.outcome === "interrupted" || entry.expectedInterrupt) {
        state = "stopped";
        statusNote = "执行被主动中断或接管";
      } else if (
        (role === "reviewer" && review && review.status !== "pending" && (review.completedAt || entry.status === "released")) ||
        (matchedFinalReview && matchedFinalReview.status !== "pending" && (matchedFinalReview.reviewedAt || entry.status === "released"))
      ) {
        state = "done";
        statusNote = role === "reviewer" ? `评审已完成（${(review ?? matchedFinalReview)?.status}）` : "已完成";
      } else if (
        (role === "worker" && mission && (mission.status === "completed" || mission.status === "merged")) ||
        (entry.status === "released" && info.outcome === "succeeded")
      ) {
        state = "done";
        statusNote = "任务已完成交付";
      } else if (role === "worker" && entry.status === "active" && info.outcome === "succeeded") {
        state = "stopped";
        statusNote = "上一轮执行正常结束，但尚未交付（未 TowerComplete）";
      } else if (entry.status === "released") {
        state = "stopped";
        statusNote = "已从 roster 释放（无明确完成标记）";
      } else {
        state = "stopped";
        statusNote = "当前未在运行";
      }
    }

    cards.push({
      sessionID,
      missionID,
      role,
      round,
      title,
      modelId: rawModelId || null,
      providerId: rawProviderId || null,
      variant: normalizeVariant(info?.model?.variant),
      state,
      statusNote,
      startedAt,
      endedAt,
      order: order++,
    });
  }

  return cards;
}

export async function collectAgentsSnapshot(
  store: AgentStorePort,
  getSession: (sessionID: string) => Promise<AgentSessionInfo>,
  now: number = Date.now(),
): Promise<TowerAgentsSnapshot> {
  const commsDir = store.paths.comms;
  const state = await store.readState();
  if (!state) {
    return { canonical: store.canonical, commsDir, mode: "off", generatedAt: now, agents: [] };
  }

  const missionFiles = await store.listMissions();
  const missions: AgentMissionInfo[] = missionFiles.map((m) => ({
    id: m.id,
    title: typeof m.title === "string" ? m.title : undefined,
    status: typeof m.status === "string" ? m.status : undefined,
    branch: typeof m.branch === "string" ? m.branch : undefined,
  }));

  const rosterEntries = Object.entries(state.roster)
    .filter(([, entry]) => entry.role === "worker" || entry.role === "reviewer");
  const selectedEntries = rosterEntries
    .filter(([, entry]) => entry.status === "active")
    // Active 超过上限时按 roster 顺序保留前 N 个；默认 maxRunning = 4，实际不会触达该上限。
    .slice(0, MAX_TRACKED_AGENT_CARDS);
  const selectedSessionIDs = new Set(selectedEntries.map(([sessionID]) => sessionID));
  for (let i = rosterEntries.length - 1; i >= 0 && selectedEntries.length < MAX_TRACKED_AGENT_CARDS; i--) {
    const candidate = rosterEntries[i];
    if (!candidate || candidate[1].status === "active" || selectedSessionIDs.has(candidate[0])) continue;
    selectedEntries.push(candidate);
    selectedSessionIDs.add(candidate[0]);
  }
  const roster = Object.fromEntries(selectedEntries);

  const reviewMissionIDs = Array.from(new Set(
    selectedEntries
      .filter(([, entry]) => entry.role === "reviewer" && typeof entry.mission === "string" && entry.mission.trim())
      .map(([, entry]) => entry.mission as string),
  ));
  const reviewByKey = new Map<string, AgentReviewInfo>();
  for (const id of reviewMissionIDs) {
    const history = await store.listReviewHistory(id);
    for (const r of history) {
      reviewByKey.set(`${r.missionID}#${r.round}`, toAgentReview(r));
    }
    const current = await store.readReview(id);
    if (current) reviewByKey.set(`${current.missionID}#${current.round}`, toAgentReview(current));
  }

  const sessionIDs = selectedEntries.map(([sessionID]) => sessionID);
  const sessions: Record<string, AgentSessionInfo | null> = {};
  for (let i = 0; i < sessionIDs.length; i += SESSION_GET_CONCURRENCY) {
    const batch = sessionIDs.slice(i, i + SESSION_GET_CONCURRENCY);
    const sessionEntries = await Promise.all(
      batch.map(async (sessionID) => {
        try {
          return [sessionID, await getSession(sessionID)] as const;
        } catch {
          return [sessionID, null] as const;
        }
      }),
    );
    for (const [sessionID, info] of sessionEntries) sessions[sessionID] = info;
  }

  const agents = buildAgentCards({
    roster,
    missions,
    reviews: Array.from(reviewByKey.values()),
    finalReview: state.finalReview ?? null,
    sessions,
    now,
  });

  return {
    canonical: store.canonical,
    commsDir,
    mode: state.mode === "on" ? "on" : "off",
    generatedAt: now,
    agents,
  };
}

export async function runSnapshotHandler<ErrorResult>(
  store: AgentStorePort,
  getSession: (sessionID: string) => Promise<AgentSessionInfo>,
  context: { error: (type: "snapshot_failed", message: string, data: { reason: string }) => ErrorResult },
): Promise<TowerAgentsSnapshot | ErrorResult> {
  try {
    return await collectAgentsSnapshot(store, getSession, Date.now());
  } catch (cause) {
    const foreign = isForeignTowerStateError(cause);
    const message = cause instanceof Error ? cause.message : String(cause);
    const reason = foreign ? cause.reason : message;
    const detail = foreign ? message : message.slice(0, 240);
    return context.error("snapshot_failed", `读取 Tower 子 Agent 失败: ${detail}`, { reason });
  }
}

function toAgentReview(r: ReviewFile): AgentReviewInfo {
  return {
    round: r.round,
    status: r.status,
    reviewerSessionID: r.reviewerSessionID,
    requestedAt: r.requestedAt,
    completedAt: r.completedAt,
    tip: r.tip,
  };
}
