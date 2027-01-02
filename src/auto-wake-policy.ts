import { wakeBackoffDelayMs } from "./backoff";
import type { TowerAutoWakeState } from "./store";

export const MAX_AUTO_WAKES = 8;
export const AUTO_WAKE_COOLDOWN_MS = 300_000;
export const RECONCILE_ALERT_CAP = 200;

export type AutoWakeDecision =
  | { kind: "backoff"; message: string }
  | { kind: "mark-paused"; consecutive: number; message: string }
  | { kind: "paused"; message: string }
  | { kind: "wake"; retryAfterCooldown: boolean };

export interface GapKeyLike {
  key: string;
  reason: string;
  missionID?: string;
  sessionID?: string;
}

export function hasWakeBackoffState(autoWake?: TowerAutoWakeState): boolean {
  return Boolean(autoWake) && !(
    autoWake!.consecutive === undefined &&
    autoWake!.pausedAt === undefined &&
    autoWake!.backoffUntil === undefined &&
    autoWake!.backoffKind === undefined &&
    autoWake!.backoffFailures === undefined
  );
}

export function clearWakeBackoffFields(wake: TowerAutoWakeState): void {
  delete wake.consecutive;
  delete wake.pausedAt;
  delete wake.backoffUntil;
  delete wake.backoffKind;
  delete wake.backoffFailures;
}

export function decideAutoWake(input: {
  autoWake?: TowerAutoWakeState;
  nowMs: number;
  nowTimestamp: string;
}): AutoWakeDecision {
  const { autoWake, nowMs } = input;
  const backoffUntil = autoWake?.backoffUntil;
  const backoffUntilMs = typeof backoffUntil === "string" ? Date.parse(backoffUntil) : NaN;
  if (Number.isFinite(backoffUntilMs) && nowMs < backoffUntilMs) {
    return { kind: "backoff", message: `Auto-wake is in backoff until ${backoffUntil}.` };
  }

  const consecutive = autoWake?.consecutive ?? 0;
  if (consecutive >= MAX_AUTO_WAKES) {
    const pausedAtMs = typeof autoWake?.pausedAt === "string" ? Date.parse(autoWake.pausedAt) : NaN;
    if (!Number.isFinite(pausedAtMs)) {
      return {
        kind: "mark-paused",
        consecutive,
        message: `Auto-wake paused after ${consecutive} wake(s) without progress.`,
      };
    }
    if (nowMs - pausedAtMs < AUTO_WAKE_COOLDOWN_MS) {
      return {
        kind: "paused",
        message: `Auto-wake paused until ${new Date(pausedAtMs + AUTO_WAKE_COOLDOWN_MS).toISOString()}.`,
      };
    }
    return { kind: "wake", retryAfterCooldown: true };
  }
  return { kind: "wake", retryAfterCooldown: false };
}

export function applyAutoWakePaused(
  currentAutoWake: TowerAutoWakeState | undefined,
  timestamp: string,
  fallbackConsecutive: number,
  pausedEvent: Record<string, unknown>,
): TowerAutoWakeState {
  const prev = currentAutoWake ?? {};
  const latestConsecutive = prev.consecutive ?? fallbackConsecutive;
  const next = {
    ...prev,
    consecutive: latestConsecutive,
    pausedAt: prev.pausedAt ?? timestamp,
  };
  pausedEvent.consecutive = latestConsecutive;
  return next;
}

export function applyAutoWakeSent(
  currentAutoWake: TowerAutoWakeState | undefined,
  timestamp: string,
  retryAfterCooldown: boolean,
  wakeEvent: Record<string, unknown>,
): TowerAutoWakeState {
  const latest = currentAutoWake ?? {};
  const nextConsecutive = retryAfterCooldown ? MAX_AUTO_WAKES : (latest.consecutive ?? 0) + 1;
  const next: TowerAutoWakeState = {
    ...latest,
    consecutive: nextConsecutive,
    lastWakeAt: timestamp,
  };
  delete next.pausedAt;
  delete next.backoffUntil;
  delete next.backoffKind;
  delete next.backoffFailures;
  wakeEvent.consecutive = nextConsecutive;
  return next;
}

export function computeNextWakeBackoff(
  currentAutoWake: TowerAutoWakeState | undefined,
  kind: Parameters<typeof wakeBackoffDelayMs>[0],
  currentMs: number,
  retryAfterMs: number | undefined,
  event: Record<string, unknown>,
): TowerAutoWakeState {
  const failures = (currentAutoWake?.backoffFailures ?? 0) + 1;
  const delayMs = wakeBackoffDelayMs(kind, failures, retryAfterMs);
  const backoffUntil = new Date(currentMs + delayMs).toISOString();
  event.failures = failures;
  event.delayMs = delayMs;
  event.backoffUntil = backoffUntil;
  return {
    ...(currentAutoWake ?? {}),
    backoffKind: kind,
    backoffFailures: failures,
    backoffUntil,
  };
}

function gapFingerprint(gap: GapKeyLike): string {
  return `${gap.reason}:${gap.missionID ?? ""}:${gap.sessionID ?? ""}`;
}

export function pruneGapTracking(
  pendingGaps: Map<string, string>,
  alertedGaps: Set<string>,
  currentKeys: ReadonlySet<string>,
): void {
  for (const key of Array.from(pendingGaps.keys())) {
    if (!currentKeys.has(key)) pendingGaps.delete(key);
  }
  for (const key of Array.from(alertedGaps)) {
    if (!currentKeys.has(key)) alertedGaps.delete(key);
  }
}

export function confirmPendingGaps<T extends GapKeyLike>(
  pendingGaps: Map<string, string>,
  alertedGaps: Set<string>,
  gaps: T[],
): T[] {
  const confirmed: T[] = [];
  for (const gap of gaps) {
    if (alertedGaps.has(gap.key)) continue;
    const fingerprint = gapFingerprint(gap);
    if (pendingGaps.get(gap.key) === fingerprint) {
      confirmed.push(gap);
    } else {
      pendingGaps.set(gap.key, fingerprint);
    }
  }
  return confirmed;
}

export function markGapsAlerted(
  pendingGaps: Map<string, string>,
  alertedGaps: Set<string>,
  confirmed: ReadonlyArray<GapKeyLike>,
  cap = RECONCILE_ALERT_CAP,
): void {
  for (const gap of confirmed) {
    pendingGaps.delete(gap.key);
    alertedGaps.add(gap.key);
    while (alertedGaps.size > cap) {
      const oldest = alertedGaps.values().next().value;
      if (oldest === undefined) break;
      alertedGaps.delete(oldest);
    }
  }
}

export function dropPendingGaps(pendingGaps: Map<string, string>, gaps: ReadonlyArray<GapKeyLike>): void {
  for (const gap of gaps) pendingGaps.delete(gap.key);
}
