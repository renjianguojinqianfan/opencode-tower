import { Plugin } from "@opencode/plugin";
import { resolve } from "node:path";
import { runTowerCommand } from "./command";
import { createGitPort } from "./git";
import {
  detectDestructiveCommand,
  isConflictResolutionCommand,
  isForbiddenWorkerGitCommand,
  isMainCheckoutDirectory,
  manualGitRefusal,
} from "./guards";
import { gitLeaseActive } from "./lease";
import { createWorkItemImporter } from "./importer";
import { isSessionRunning } from "./liveness";
import {
  createMissionService,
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
import { ALL_TOWER_TOOLS, allowedTools } from "./roles";
import { TowerStore } from "./store";
import { registerTowerTools } from "./tools";
import { formatTranscript } from "./transcript";
import { opencodeVersionWarning } from "./version";

export function parseSessionModelOption(name: string, value: unknown): SessionModel | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    console.warn(`[tower] Ignoring invalid ${name} option: expected an object with non-empty providerID and id.`);
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.providerID !== "string" ||
    record.providerID.trim() === "" ||
    typeof record.id !== "string" ||
    record.id.trim() === "" ||
    (record.variant !== undefined && typeof record.variant !== "string")
  ) {
    console.warn(
      `[tower] Ignoring invalid ${name} option: providerID and id must be non-empty strings and variant must be a string when present.`,
    );
    return undefined;
  }
  return record.variant !== undefined
    ? { providerID: record.providerID, id: record.id, variant: record.variant }
    : { providerID: record.providerID, id: record.id };
}

export default Plugin.define({
  id: "tower",
  async setup(ctx) {
    const canonical = ctx.location.project.canonical;
    const projectID = ctx.location.project.id;
    const loadedAt = Date.now();
    const store = new TowerStore(canonical);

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
      reviewerTimeoutMs:
        typeof ctx.options.reviewerTimeoutMs === "number" ? ctx.options.reviewerTimeoutMs : undefined,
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

    await registerTowerTools(ctx, { mission, store });

    const sameDirectory = (left: string, right: string): boolean => {
      const a = resolve(left);
      const b = resolve(right);
      return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    };
    const reconcileEnabled = ctx.options.reconcile !== false;
    const configuredInterval =
      typeof ctx.options.reconcileIntervalMs === "number" && Number.isFinite(ctx.options.reconcileIntervalMs)
        ? ctx.options.reconcileIntervalMs
        : 60_000;
    const reconcileIntervalMs = Math.max(1_000, configuredInterval);
    let reconcileTimer: ReturnType<typeof setInterval> | undefined;
    if (reconcileEnabled && sameDirectory(ctx.location.directory, canonical)) {
      reconcileTimer = setInterval(() => {
        void mission.reconcile().catch((error: unknown) => {
          console.warn(
            `[tower] reconcile scan failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }, reconcileIntervalMs);
      reconcileTimer.unref?.();
    }

    async function recordLifecycle(
      sessionID: string,
      state: "idle" | "failed" | "interrupted",
      detail?: string,
    ): Promise<void> {
      await mission.lifecycle({ sessionID, state, ...(detail ? { detail } : {}) }).catch(() => undefined);
    }

    try {
      await ctx.session.hook("experimental.idle", async (event) => {
        await recordLifecycle(event.sessionID, "idle");
      });
    } catch (error) {
      console.warn(`[tower] idle hook unavailable; using execution events: ${String(error)}`);
    }

    let listening = true;
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe()) {
          if (!listening) return;
          if (event.type === "session.idle") {
            await recordLifecycle(event.data.sessionID, "idle");
          } else if (event.type === "session.execution.failed") {
            await recordLifecycle(event.data.sessionID, "failed", event.data.error.message);
            const state = await store.readState().catch(() => undefined);
            if (state?.ownerSessionID === event.data.sessionID && state.autoWake?.lastWakeAt) {
              await mission
                .noteWakeFailure(event.data.error.message, event.data.error.retryAfterMs)
                .catch(() => undefined);
            }
          } else if (event.type === "session.execution.interrupted") {
            await recordLifecycle(event.data.sessionID, "interrupted", event.data.reason);
          }
        }
      } catch {
        // Liveness inspection remains the fallback when event streaming is unavailable.
      }
    })();

    await ctx.session.hook("context", async (event) => {
      const state = await store.readState();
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

      for (const name of ALL_TOWER_TOOLS) {
        if (!allowed.has(name)) delete event.tools[name];
      }
      if (role === "worker" || role === "reviewer") {
        delete event.tools.subagent;
        delete event.tools.question;
      }

      if (role === "tower") {
        event.system.push({
          type: "text",
          text: "You are the Tower controller. Plan, spawn, and review missions; do not write mission code yourself.",
        });
      }
      if (role === "worker" && entry?.mission) {
        const current = (await store.readMission(entry.mission)) as Mission | undefined;
        if (current) {
          event.system.push({ type: "text", text: `Tower worker briefing:\n${workerBrief(current)}` });
        }
      }
      if (role === "reviewer" && entry?.mission) {
        const current = (await store.readMission(entry.mission)) as Mission | undefined;
        const review = await store.readReview(entry.mission);
        if (current && review) {
          event.system.push({
            type: "text",
            text: `Tower reviewer briefing:\n${reviewerBrief(current, review, current.base)}`,
          });
        }
      }
      if (isFinalReviewer && finalReview && state?.base) {
        const missions = await store.listMissions();
        const acceptance = missions.flatMap((mission) =>
          Array.isArray(mission.acceptance) ? mission.acceptance.filter((entry): entry is string => typeof entry === "string") : [],
        );
        event.system.push({
          type: "text",
          text: `Tower final reviewer briefing:\n${finalReviewerBrief(finalReview, state.base, acceptance)}`,
        });
      }
    });

    await ctx.tool.hook("execute.before", async (event) => {
      if (event.tool !== "shell") return;
      const state = await store.readState();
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
      const mainCheckout = directory !== undefined && isMainCheckoutDirectory(directory, canonical);
      const destructive = detectDestructiveCommand(command, { mainCheckout });
      if (destructive === "tower-rm") {
        throw new Error("Tower refused (tower-rm): do not delete .tower protocol data.");
      }
      if (destructive === "git-reset-hard") {
        throw new Error("Tower refused (git-reset-hard): git reset --hard is blocked in the main checkout while Tower is on.");
      }
      if (destructive === "git-clean") {
        throw new Error("Tower refused (git-clean): git clean -f -x is blocked in the main checkout while Tower is on.");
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
        lease: gitLeaseActive(),
        conflictResolution,
      });
      if (refusal === "worker-merge") {
        throw new Error("Tower refused (worker-merge): workers and reviewers cannot merge or rebase.");
      }
      if (refusal === "manual-git") {
        throw new Error("Tower refused (manual-git): use TowerMerge or TowerRebase; manual git merge/rebase is blocked.");
      }
    });

    await ctx.command.transform((editor) => {
      editor.add({
        name: "tower",
        description: "Tower mode: on, off, status, teardown",
        execute: async ({ sessionID, prompt }) => {
          const text = await runTowerCommand(mode, sessionID, prompt.text);
          await ctx.session.synthetic({ sessionID, text, resume: false });
        },
      });
    });
    return () => {
      listening = false;
      if (reconcileTimer !== undefined) {
        clearInterval(reconcileTimer);
        reconcileTimer = undefined;
      }
    };
  },
});
