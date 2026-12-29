import type { TowerAgentCard, TowerAgentsSnapshot } from "../gui/types";
import type { MissionFile, ReviewFile, RosterEntry, TowerState } from "./store";

export interface AgentStorePort {
  readonly canonical: string;
  readonly paths: { readonly comms: string };
  readState(): Promise<TowerState | undefined>;
  listMissions(): Promise<MissionFile[]>;
  readReview(id: string): Promise<ReviewFile | undefined>;
  listReviewHistory(missionID: string): Promise<ReviewFile[]>;
}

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

    const round = review?.round ?? parseReviewRound(info?.title);
    let title: string;
    if (role === "worker") {
      title = workerTitle(missionID, mission, info?.title);
    } else {
      const prefix = isFinalReview || !missionID
        ? "final review"
        : `${missionID} review${round ? ` r${round}` : ""}`;
      const target = isFinalReview && finalReview?.target
        ? finalReview.target
        : (mission?.branch?.trim() || (review?.tip ? review.tip.slice(0, 8) : ""));
      title = target ? `${prefix}: ${target}` : prefix;
    }

    const rawModelId = info?.model?.id?.trim();
    const rawProviderId = info?.model?.providerID?.trim();

    const created = finiteOr(info?.time.created);
    const busy = finiteOr(info?.time.busy);
    const idle = finiteOr(info?.time.idle);
    const updated = finiteOr(info?.time.updated);
    const requestedMs = parseIsoMs(review?.requestedAt) ?? parseIsoMs(finalReview?.requestedAt);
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
        (isFinalReview && finalReview && finalReview.status !== "pending" && (finalReview.reviewedAt || entry.status === "released"))
      ) {
        state = "done";
        statusNote = role === "reviewer" ? `评审已完成（${(review ?? finalReview)?.status}）` : "已完成";
      } else if (
        info.outcome === "succeeded" ||
        (role === "worker" && mission && (mission.status === "completed" || mission.status === "merged") && entry.status === "released")
      ) {
        state = "done";
        statusNote = "任务已完成交付";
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

  const missionIDs = Array.from(new Set([...state.missions, ...missionFiles.map((m) => m.id)]));
  const reviewByKey = new Map<string, AgentReviewInfo>();
  for (const id of missionIDs) {
    const history = await store.listReviewHistory(id);
    for (const r of history) {
      reviewByKey.set(`${r.missionID}#${r.round}`, toAgentReview(r));
    }
    const current = await store.readReview(id);
    if (current) reviewByKey.set(`${current.missionID}#${current.round}`, toAgentReview(current));
  }

  const sessionIDs = Object.entries(state.roster)
    .filter(([, entry]) => entry.role === "worker" || entry.role === "reviewer")
    .map(([sessionID]) => sessionID);
  const sessionEntries = await Promise.all(
    sessionIDs.map(async (sessionID) => {
      try {
        return [sessionID, await getSession(sessionID)] as const;
      } catch {
        return [sessionID, null] as const;
      }
    }),
  );
  const sessions: Record<string, AgentSessionInfo | null> = {};
  for (const [sessionID, info] of sessionEntries) sessions[sessionID] = info;

  const agents = buildAgentCards({
    roster: state.roster,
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
