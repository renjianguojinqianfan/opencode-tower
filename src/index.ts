import { Plugin } from "@opencode/plugin";
import { resolve } from "node:path";
import { runSnapshotHandler } from "./agent-cards";
import { runTowerCommand } from "./command";
import { createGitPort } from "./git";
import {
  detectDestructiveCommand,
  isConflictResolutionCommand,
  isTowerRefusal,
  isForbiddenWorkerGitCommand,
  manualGitRefusal,
  TowerRefusal,
  type DestructiveCommandKind,
} from "./guards";
import { gitLeaseActive } from "./lease";
import { createWorkItemImporter } from "./importer";
import { isSessionRunning } from "./liveness";
import {
  createMissionService,
  finalAcceptance,
  normalizeSessionModel,
  finalReviewerBrief,
  needsWorkerConflictResolution,
  reviewerBrief,
  workerBrief,
  type Mission,
  type SessionInspection,
  type SessionModel,
  type SessionPort,
  type WorktreePort,
} from "./mission";
import { createTowerMode } from "./mode";
import { isForeignTowerStateError } from "./foreign-state";
import { TowerRpc } from "./rpc";
import { ALL_TOWER_TOOLS, allowedTools } from "./roles";
import { TowerStore, type TowerState } from "./store";
import { registerTowerTools } from "./tools";
import { formatTranscript } from "./transcript";
import { opencodeVersionWarning } from "./version";

export function parseSessionModelOption(name: string, value: unknown): SessionModel | undefined {
  if (value === undefined) return undefined;
  const model = normalizeSessionModel(value);
  if (!model) {
    console.warn(
      `[tower] Ignoring invalid ${name} option: expected an object with non-empty string providerID and id and optional string variant.`,
    );
    return undefined;
  }
  return model;
}

export function isCanonicalLocation(directory: string, canonical: string): boolean {
  const a = resolve(directory);
  const b = resolve(canonical);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function parseReviewerTimeoutMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  console.warn("[tower] Ignoring invalid reviewerTimeoutMs option: expected a positive finite number.");
  return undefined;
}

export function parseReconcileOptions(options: Record<string, unknown>): {
  enabled: boolean;
  intervalMs: number;
} {
  const enabled = options.reconcile !== false;
  const configured =
    typeof options.reconcileIntervalMs === "number" && Number.isFinite(options.reconcileIntervalMs)
      ? options.reconcileIntervalMs
      : 60_000;
  return { enabled, intervalMs: Math.max(1_000, configured) };
}

type IntervalHandle = { unref?: () => void };

export interface ReconcileTimerOptions {
  enabled: boolean;
  intervalMs: number;
  directory: string;
  canonical: string;
  reconcile: () => Promise<unknown>;
  setIntervalFn?: (callback: () => void, ms: number) => IntervalHandle;
  clearIntervalFn?: (handle: IntervalHandle) => void;
  onError?: (error: unknown) => void;
}

export function startReconcileTimer(options: ReconcileTimerOptions): () => void {
  if (!options.enabled || !isCanonicalLocation(options.directory, options.canonical)) {
    return () => undefined;
  }
  const schedule =
    options.setIntervalFn ?? ((callback: () => void, ms: number): IntervalHandle => setInterval(callback, ms));
  const clear =
    options.clearIntervalFn ??
    ((handle: IntervalHandle): void => {
      clearInterval(handle as ReturnType<typeof setInterval>);
    });
  const onError =
    options.onError ??
    ((error: unknown) => {
      console.warn(
        `[tower] reconcile scan failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  const handle = schedule(() => {
    void options.reconcile().catch((error: unknown) => {
      onError(error);
    });
  }, options.intervalMs);
  handle.unref?.();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clear(handle);
  };
}

export interface OwnerWakeFailureEvent {
  sessionID: string;
  message: string;
  retryAfterMs?: number;
}

const DESTRUCTIVE_REFUSALS: Record<DestructiveCommandKind, string> = {
  "tower-rm": "Tower refused (tower-rm): do not delete .tower protocol data.",
  "git-reset-hard":
    "Tower refused (git-reset-hard): git reset --hard is blocked in the main checkout while Tower is on.",
  "git-clean": "Tower refused (git-clean): git clean -f -x is blocked in the main checkout while Tower is on.",
};

export interface OwnerWakeFailureDeps {
  readState: () => Promise<TowerState | undefined>;
  noteWakeFailure: (message: string, retryAfterMs?: number) => Promise<void>;
  warn?: (message: string) => void;
}

export async function handleOwnerWakeFailure(
  event: OwnerWakeFailureEvent,
  deps: OwnerWakeFailureDeps,
): Promise<boolean> {
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  try {
    const state = await deps.readState();
    if (!state || state.ownerSessionID !== event.sessionID || !state.autoWake?.lastWakeAt) return false;
    await deps.noteWakeFailure(event.message, event.retryAfterMs);
    return true;
  } catch (error) {
    warn(`[tower] auto-wake failure bookkeeping failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export default Plugin.define({
  id: "tower",
  async setup(ctx) {
    const canonical = ctx.location.project.canonical;
    const projectID = ctx.location.project.id;
    const loadedAt = Date.now();
    const store = new TowerStore(canonical);
    const readStateSafely = () => store.readState().catch((error: unknown) => {
      if (!isForeignTowerStateError(error)) {
        console.warn(`[tower] state read failed; skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
      return undefined;
    });

    const versionWarning = opencodeVersionWarning(ctx.app.version);
    console.log(`[tower] loaded for ${ctx.location.directory} (OpenCode ${ctx.app.version})`);
    if (versionWarning) console.warn(`[tower] ${versionWarning}`);

    async function inspectSession(sessionID: string): Promise<SessionInspection> {
      try {
        const info = await ctx.session.get({ sessionID });
        return { running: isSessionRunning(info.time, loadedAt) };
      } catch {
        // Unknown liveness must never be treated as dead.
        return { running: true };
      }
    }

    const git = createGitPort(canonical);
    const worktree: WorktreePort = {
      async create({ name, ref }) {
        const created = await ctx.worktree.create({ projectID, name, branch: ref });
        return { directory: created.directory };
      },
      async refresh() {
        await ctx.worktree.refresh({ projectID });
      },
      async list() {
        const inventory = await ctx.worktree.list({ projectID });
        return inventory.map((entry) => ({ directory: entry.directory }));
      },
      async remove({ directory, force }) {
        await ctx.worktree.remove({ projectID, directory, force });
      },
    };

    const sessions: SessionPort = {
      async create(input) {
        const created = await ctx.session.create({
          agent: input.agent,
          model: input.model,
          location: { directory: input.directory },
          title: input.title,
          permissions: input.permissions as never,
        });
        return created.id;
      },
      async prompt({ sessionID, text, delivery }) {
        await ctx.session.prompt({ sessionID, text, ...(delivery ? { delivery } : {}) });
      },
      async interrupt(sessionID) {
        // The explicit resume prompt owns the next turn; don't auto-resume here.
        await ctx.session.interrupt({ sessionID, resume: false });
      },
      inspect: inspectSession,
      async transcript(sessionID) {
        const messages = await ctx.session.context({ sessionID });
        return formatTranscript(messages);
      },
    };

    async function notifyTower(text: string): Promise<void> {
      const state = await store.readState();
      const owner = state?.ownerSessionID;
      if (!owner) return;
      await ctx.session.synthetic({ sessionID: owner, text, resume: true });
    }

    const workerModel = parseSessionModelOption("workerModel", ctx.options.workerModel);
    const reviewerModel = parseSessionModelOption("reviewerModel", ctx.options.reviewerModel);
    let maxRunning = 4;
    if (ctx.options.maxRunning !== undefined) {
      if (
        typeof ctx.options.maxRunning === "number" &&
        Number.isInteger(ctx.options.maxRunning) &&
        ctx.options.maxRunning > 0
      ) {
        maxRunning = ctx.options.maxRunning;
      } else {
        console.warn("[tower] Ignoring invalid maxRunning option: expected a positive integer.");
      }
    }
    const reviewerTimeoutMs = parseReviewerTimeoutMs(ctx.options.reviewerTimeoutMs);

    const mission = createMissionService({
      store,
      git,
      worktree,
      sessions,
      notifyTower,
      agent: "general",
      ...(workerModel ? { workerModel } : {}),
      ...(reviewerModel ? { reviewerModel } : {}),
      ticketGraph: ctx.options.ticketGraph === true,
      autoSpawn: ctx.options.autoSpawn === true,
      ...(typeof ctx.options.spawnRequiresDeps === "boolean"
        ? { spawnRequiresDeps: ctx.options.spawnRequiresDeps }
        : {}),
      ...(reviewerTimeoutMs !== undefined ? { reviewerTimeoutMs } : {}),
      maxRunning,
      ...(ctx.options.workItemImporter === true
        ? { importWorkItems: createWorkItemImporter(canonical) }
        : {}),
      workItemSource: typeof ctx.options.workItemSource === "string" ? ctx.options.workItemSource : undefined,
      workItemPattern: typeof ctx.options.workItemPattern === "string" ? ctx.options.workItemPattern : undefined,
    });

    const mode = createTowerMode({
      store,
      git,
      isSessionActive: async (sessionID) => (await inspectSession(sessionID)).running,
      teardown: async () => {
        const result = await mission.teardown({});
        return result.ok
          ? { ok: true, message: result.message }
          : { ok: false, reason: result.reason, message: result.message };
      },
      ...(versionWarning ? { versionWarning } : {}),
    });

    // Read-only desktop board RPC. Only reads canonical comms and session info; no write RPC is exposed.
    const rpcRegistration = await ctx.rpc.register(TowerRpc, {
      snapshot: async (_input, context) =>
        runSnapshotHandler(store, (sessionID) => ctx.session.get({ sessionID }), context),
    });

    await registerTowerTools(ctx, { mission, store });

    async function recordLifecycle(
      sessionID: string,
      state: "idle" | "failed" | "interrupted",
      detail?: string,
    ): Promise<void> {
      await mission.lifecycle({ sessionID, state, ...(detail ? { detail } : {}) }).catch(() => undefined);
    }

    async function safeHook(name: string, run: () => Promise<void>): Promise<void> {
      try {
        await run();
      } catch (error) {
        if (isTowerRefusal(error)) throw error;
        console.warn(`[tower] ${name} hook failed; skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    try {
      await ctx.session.hook("experimental.idle", async (event) => {
        await safeHook("experimental.idle", async () => {
          await recordLifecycle(event.sessionID, "idle");
        });
      });
    } catch (error) {
      console.warn(`[tower] idle hook unavailable; using execution events: ${String(error)}`);
    }

    let listening = true;
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe()) {
          if (!listening) return;
          try {
            if (event.type === "session.idle") {
              await recordLifecycle(event.data.sessionID, "idle");
            } else if (event.type === "session.execution.failed") {
              await recordLifecycle(event.data.sessionID, "failed", event.data.error.message);
              await handleOwnerWakeFailure(
                {
                  sessionID: event.data.sessionID,
                  message: event.data.error.message,
                  ...(event.data.error.retryAfterMs !== undefined
                    ? { retryAfterMs: event.data.error.retryAfterMs }
                    : {}),
                },
                {
                  readState: () => store.readState(),
                  noteWakeFailure: (message, retryAfterMs) => mission.noteWakeFailure(message, retryAfterMs),
                },
              );
            } else if (event.type === "session.execution.interrupted") {
              await recordLifecycle(event.data.sessionID, "interrupted", event.data.reason);
            } else if (event.type === "session.execution.succeeded") {
              await mission.ownerSucceeded(event.data.sessionID).catch(() => false);
            }
          } catch (error) {
            console.warn(`[tower] event handling failed; skipped: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } catch (error) {
        if (listening) {
          console.warn(
            `[tower] event stream unavailable; using lifecycle fallback: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        // Liveness inspection remains the fallback when event streaming is unavailable.
      }
    })();

    await ctx.session.hook("context", async (event) => {
      await safeHook("context", async () => {
        const state = await store.readState().catch((error: unknown) => {
          if (isForeignTowerStateError(error)) return undefined;
          throw error;
        });
        const entry = state && state.mode === "on" ? state.roster[event.sessionID] : undefined;
        const role = entry?.role ?? null;
        const finalReview = state?.finalReview;
        const isFinalReviewer = Boolean(
          role === "reviewer" &&
            entry?.mission === null &&
            entry.status === "active" &&
            finalReview?.status === "pending" &&
            finalReview.reviewerSessionID === event.sessionID,
        );
        const allowed = allowedTools(role, { finalReviewer: isFinalReviewer });
        const system: Array<{ type: "text"; text: string }> = [];

        if (role === "tower") {
          system.push({
            type: "text",
            text: "You are the Tower controller. Plan, spawn, and review missions; do not write mission code yourself.",
          });
        }
        if (role === "worker" && entry?.mission) {
          const current = (await store.readMission(entry.mission)) as Mission | undefined;
          if (current) system.push({ type: "text", text: `Tower worker briefing:\n${workerBrief(current)}` });
        }
        if (role === "reviewer" && entry?.mission) {
          const current = (await store.readMission(entry.mission)) as Mission | undefined;
          const review = await store.readReview(entry.mission);
          if (current && review) {
            const history = await store.listReviewHistory(current.id).catch(() => []);
            system.push({
              type: "text",
              text: `Tower reviewer briefing:\n${reviewerBrief(current, review, current.base, history)}`,
            });
          }
        }
        if (isFinalReviewer && finalReview && state?.base) {
          const missions = (await store.listMissions()) as Mission[];
          system.push({
            type: "text",
            text: `Tower final reviewer briefing:\n${finalReviewerBrief(finalReview, state.base, finalAcceptance(missions))}`,
          });
        }

        for (const name of ALL_TOWER_TOOLS) {
          if (!allowed.has(name)) delete event.tools[name];
        }
        if (role === "worker" || role === "reviewer") {
          delete event.tools.subagent;
          delete event.tools.question;
        }
        event.system.push(...system);
      });
    });

    await ctx.tool.hook("execute.before", async (event) => {
      await safeHook("execute.before", async () => {
        if (event.tool !== "shell") return;
        const state = await readStateSafely();
        if (!state || state.mode !== "on") return;
        const entry = state.roster[event.sessionID];
        const role = entry?.role;
        const command = (event.input as { command?: string } | undefined)?.command ?? "";

        let directory: string | undefined;
        try {
          const info = await ctx.session.get({ sessionID: event.sessionID });
          const candidate = info?.location?.directory;
          if (typeof candidate === "string" && candidate.length > 0) directory = candidate;
        } catch {
          directory = undefined;
        }
        // Unknown session directory is treated conservatively: only .tower deletion is
        // blocked so a worktree worker is never refused by mistake.
        const destructive = detectDestructiveCommand(command, {
          ...(directory !== undefined ? { sessionDirectory: directory } : {}),
          canonical: store.canonical,
        });
        if (destructive) {
          throw new TowerRefusal(DESTRUCTIVE_REFUSALS[destructive]);
        }

        if (!isForbiddenWorkerGitCommand(command)) return;

        let conflictResolution = false;
        if (role === "worker" && entry?.mission) {
          const mission = (await store.readMission(entry.mission)) as Mission | undefined;
          conflictResolution = Boolean(
            mission &&
              needsWorkerConflictResolution(mission) &&
              isConflictResolutionCommand(command, mission.base),
          );
        }

        const refusal = manualGitRefusal({
          mode: state.mode,
          role,
          lease: gitLeaseActive(event.sessionID),
          conflictResolution,
        });
        if (refusal === "worker-merge") {
          throw new TowerRefusal("Tower refused (worker-merge): workers and reviewers cannot merge or rebase.");
        }
        if (refusal === "manual-git") {
          throw new TowerRefusal("Tower refused (manual-git): use TowerMerge or TowerRebase; manual git merge/rebase is blocked.");
        }
      });
    });

    await ctx.command.transform((editor) => {
      editor.add({
        name: "tower",
        description: "Tower mode: on [base], off, status, teardown",
        execute: async ({ sessionID, prompt }) => {
          const text = await runTowerCommand(mode, sessionID, prompt.text);
          await ctx.session.synthetic({ sessionID, text, resume: false });
        },
      });
    });

    const stopReconcile = startReconcileTimer({
      ...parseReconcileOptions(ctx.options as Record<string, unknown>),
      directory: ctx.location.directory,
      canonical,
      reconcile: () => mission.reconcile(),
    });
    return async () => {
      listening = false;
      stopReconcile();
      await rpcRegistration.dispose();
    };
  },
});
