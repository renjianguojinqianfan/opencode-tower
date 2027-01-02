import type { GitPort } from "./git";
import type { FinalReviewRecord, MissionFile, RosterEntry, TowerState } from "./store";
import { TowerStore } from "./store";
import { missionFrontier, missionGraphState, nextFrontierWave, towerGraphCounts, type GraphMission } from "./graph";
import { activeRosterEntry, isRosterDeathWarning, releaseRosterEntry } from "./roster-lifecycle";
import { isForeignTowerStateError } from "./foreign-state";

export type { GitPort } from "./git";

export type ModeFailure =
  | "base-not-local"
  | "owner-busy"
  | "worker-live"
  | "mission-open"
  | "not-owner"
  | "mode-off"
  | "mode-on"
  | "teardown-unavailable"
  | "foreign-state";

export type ModeResult =
  | { ok: true; message: string }
  // Teardown forwards MissionService reason codes verbatim; mode's own
  // refusals use ModeFailure.
  | { ok: false; reason: string; message: string };

export interface MissionSummary {
  id: string;
  ticketID?: string;
  title?: string;
  status: string;
  deps?: string[];
  ready?: boolean;
  blocked?: string[];
  reason?: string | null;
  wave?: number;
  review?: string;
}

export interface TowerStatus {
  mode: "on" | "off";
  base: string | null;
  ownerSessionID: string | null;
  ownerActive: boolean;
  currentBranch: string | null;
  missions: MissionSummary[];
  frontier?: string[];
  nextWave?: number | null;
  counts?: { ready: number; active: number; blocked: number; merged: number };
  finalReview?: FinalReviewRecord | null;
  inboxUnread?: number;
  roster: Record<string, RosterEntry>;
  recoveredAt?: string;
  runtimeWarning?: string;
  deathWarnings?: string[];
  commsDir: string;
}

export interface TowerMode {
  enable(input: { sessionID: string; base?: string }): Promise<ModeResult>;
  disable(input: { sessionID: string }): Promise<ModeResult>;
  teardown(input: { sessionID: string }): Promise<ModeResult>;
  status(): Promise<TowerStatus>;
}

export interface TowerModeOptions {
  store: TowerStore;
  git: GitPort;
  isSessionActive(sessionID: string): Promise<boolean>;
  teardown?(): Promise<ModeResult>;
  versionWarning?: string;
}

function fail(reason: ModeFailure, message: string): ModeResult {
  return { ok: false, reason, message };
}

function ownerOf(state: TowerState): string | null {
  return state.ownerSessionID ?? null;
}

export function createTowerMode(options: TowerModeOptions): TowerMode {
  const { store, git, isSessionActive } = options;

  async function activeSafely(sessionID: string): Promise<boolean> {
    try {
      return await isSessionActive(sessionID);
    } catch {
      // A failed liveness check must not hand the workspace to a second owner.
      return true;
    }
  }

  async function foreignSafe(run: () => Promise<ModeResult>): Promise<ModeResult> {
    try {
      return await run();
    } catch (error) {
      if (isForeignTowerStateError(error)) return fail("foreign-state", error.message);
      throw error;
    }
  }

  async function requireOwner(sessionID: string): Promise<ModeResult | undefined> {
    const state = await store.readState();
    if (!state || state.mode !== "on") return fail("mode-off", "Tower is off.");
    if (ownerOf(state) !== sessionID) {
      return fail("not-owner", `Tower is owned by ${ownerOf(state) ?? "another session"}.`);
    }
    return undefined;
  }

  return {
    async enable(input) {
      return foreignSafe(async () => {
        const current = await store.readState();
        const explicitBase = input.base?.trim() || null;
        if (explicitBase && current?.mode === "on") {
          return fail("mode-on", "Tower is already on; /tower <base> only enables while Tower is off.");
        }

        const requestedBase =
          explicitBase ?? (current?.mode === "on" && current.base ? current.base : await git.currentBranch());
        if (!requestedBase) {
          return fail("base-not-local", "The main checkout is detached; switch to a local branch first.");
        }
        if (!(await git.branchExists(requestedBase))) {
          return fail("base-not-local", `"${requestedBase}" is not a local branch.`);
        }

        if (
          current?.mode === "on" &&
          current.ownerSessionID &&
          current.ownerSessionID !== input.sessionID &&
          (await activeSafely(current.ownerSessionID))
        ) {
          return fail("owner-busy", `Tower is already owned by active session ${current.ownerSessionID}.`);
        }

        const previousOwner = current?.ownerSessionID ?? null;
        await store.updateState(
          (state) => {
            if (state.ownerSessionID && state.ownerSessionID !== input.sessionID) {
              const old = state.roster[state.ownerSessionID];
              if (old) state.roster[state.ownerSessionID] = releaseRosterEntry(old);
            }
            state.mode = "on";
            state.base = requestedBase;
            state.ownerSessionID = input.sessionID;
            state.roster[input.sessionID] = activeRosterEntry("tower", null);
          },
          {
            type: "mode-on",
            sessionID: input.sessionID,
            base: requestedBase,
            previousOwnerID: previousOwner,
          },
        );

        if (previousOwner && previousOwner !== input.sessionID) {
          return { ok: true, message: `took over from ${previousOwner} on base ${requestedBase}.` };
        }
        return { ok: true, message: `on; base ${requestedBase}.` };
      });
    },

    async disable(input) {
      return foreignSafe(async () => {
        const missingOwner = await requireOwner(input.sessionID);
        if (missingOwner) return missingOwner;

        const state = (await store.readState())!;
        const liveWorkers: string[] = [];
        for (const [sessionID, entry] of Object.entries(state.roster)) {
          if (entry.role !== "worker" || entry.status !== "active") continue;
          if (await activeSafely(sessionID)) liveWorkers.push(sessionID);
        }
        if (liveWorkers.length > 0) {
          return fail("worker-live", `Workers are still active: ${liveWorkers.join(", ")}.`);
        }

        const missions = await store.listMissions();
        const open = missions.filter((mission) => !store.isTerminalMission(mission.status));
        if (open.length > 0) {
          return fail(
            "mission-open",
            `Non-terminal missions remain: ${open.map((mission) => `${mission.id} (${mission.status})`).join(", ")}.`,
          );
        }

        const missionIDs = missions.map((mission) => mission.id);
        await store.updateState(
          (next) => {
            next.mode = "off";
            next.ownerSessionID = null;
            next.missions = Array.from(new Set([...next.missions, ...missionIDs])).sort();
            const owner = next.roster[input.sessionID];
            if (owner) next.roster[input.sessionID] = releaseRosterEntry(owner);
          },
          { type: "mode-off", sessionID: input.sessionID },
        );
        return { ok: true, message: "off; branches and .tower/comms were retained." };
      });
    },

    async teardown(input) {
      return foreignSafe(async () => {
        const missingOwner = await requireOwner(input.sessionID);
        if (missingOwner) return missingOwner;
        if (!options.teardown) {
          return fail("teardown-unavailable", "Worktree teardown is not wired to the mission service.");
        }

        const result = await options.teardown().catch((error) => {
          if (isForeignTowerStateError(error)) throw error;
          return {
            ok: false as const,
            reason: "teardown-failed",
            message: error instanceof Error ? error.message : String(error),
          };
        });
        if (result.ok) {
          await store.appendLog({ type: "teardown", sessionID: input.sessionID });
        }
        return result;
      });
    },

    async status() {
      const state = await store.readState();
      const missions: MissionFile[] = await store.listMissions();
      const reviews = await Promise.all(missions.map((mission) => store.readReview(mission.id)));
      const inboxUnread = (await store.listInbox()).filter((message) => !message.read).length;
      const graphMissions: GraphMission[] = missions.map((mission, index) => ({
        id: mission.id,
        status: mission.status,
        deps: Array.isArray(mission.deps) ? mission.deps as string[] : [],
        scope: Array.isArray(mission.scope) ? mission.scope as string[] : [],
        review: reviews[index]?.status ?? "none",
      }));
      const graphByID = new Map(graphMissions.map((mission) => [mission.id, mission]));
      const ownerSessionID = state?.ownerSessionID ?? null;
      const missionStatusByID = new Map(missions.map((mission) => [mission.id, mission.status]));
      const deathWarnings = Object.entries(state?.roster ?? {})
        .filter(([, entry]) =>
          isRosterDeathWarning(
            entry,
            (missionID) => missionStatusByID.get(missionID),
            (status) => store.isTerminalMission(status),
          ),
        )
        .slice(0, 10)
        .map(
          ([sessionID, entry]) =>
            `${entry.role} ${sessionID} (mission ${entry.mission ?? "none"}) died at ${entry.diedAt} [${entry.deathStatus ?? "unknown"}]: ${entry.deathReason ?? "(no detail)"}`,
        );
      return {
        mode: state?.mode ?? "off",
        base: state?.base ?? null,
        ownerSessionID,
        ownerActive: ownerSessionID ? await activeSafely(ownerSessionID) : false,
        currentBranch: await git.currentBranch(),
        frontier: missionFrontier(graphMissions),
        nextWave: nextFrontierWave(graphMissions),
        counts: towerGraphCounts(graphMissions),
        finalReview: state?.finalReview ?? null,
        missions: missions.map((mission, index) => {
          const graph = missionGraphState(graphByID.get(mission.id)!, graphMissions);
          return {
            id: mission.id,
            ticketID: typeof mission.ticketID === "string" ? mission.ticketID : mission.id,
            title: mission.title,
            status: mission.status,
            deps: Array.isArray(mission.deps) ? mission.deps as string[] : [],
            ready: graph.ready,
            blocked: graph.blocked,
            reason: graph.reason,
            wave: graph.wave,
            review: reviews[index]?.status ?? "none",
          };
        }),
        roster: state?.roster ?? {},
        recoveredAt: state?.recoveredAt,
        ...(inboxUnread > 0 ? { inboxUnread } : {}),
        ...(deathWarnings.length > 0 ? { deathWarnings } : {}),
        ...(options.versionWarning ? { runtimeWarning: options.versionWarning } : {}),
        commsDir: store.paths.comms,
      };
    },
  };
}
