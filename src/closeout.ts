import { relative } from "node:path";
import type { Mission } from "./mission";
import type { ReviewFinding } from "./findings";
import { normalizeRepoPath } from "./scope";
import { isForeignTowerStateError } from "./foreign-state";
import {
  sameReviewBinding,
  type FinalReviewRecord,
  type ReviewBinding,
  type TowerStore,
} from "./store";

export interface TicketCloseInput {
  ticketID: string;
  missionID: string;
  target: string;
  integrationTip: string;
  idempotencyKey: string;
  source?: string;
}

export interface TicketCloseAdapter {
  close(input: TicketCloseInput): Promise<void>;
}

export interface FinalReport extends ReviewBinding {
  status: FinalReviewRecord["status"];
  summary?: string;
  findings: ReviewFinding[];
  merged: string[];
  abandoned: string[];
  tickets: Array<{ missionID: string; ticketID?: string; status: "closed" | "retained" }>;
}

export interface FinalizeResult {
  finalReview: FinalReviewRecord;
  report: FinalReport;
}

type CloseResult<T> =
  | { ok: true; message: string; data: T }
  | { ok: false; reason: string; message: string };

function fail(reason: string, message: string): { ok: false; reason: string; message: string } {
  return { ok: false, reason, message };
}

export interface CloseoutOptions {
  store: TowerStore;
  closeTicket: TicketCloseAdapter;
  now(): string;
}

function hasTicket(mission: Mission): boolean {
  return Boolean(mission.ticketID || mission.ticketSource || mission.source);
}

export function createCloseout(options: CloseoutOptions) {
  const { store, closeTicket, now } = options;

  function finalReport(review: FinalReviewRecord): FinalReport {
    return {
      target: review.target,
      targetTip: review.targetTip,
      integrationTip: review.integrationTip,
      status: review.status,
      ...(review.summary !== undefined ? { summary: review.summary } : {}),
      findings: review.findings,
      merged: [],
      abandoned: [],
      tickets: [],
    };
  }

  async function finalizeData(review: FinalReviewRecord): Promise<FinalizeResult> {
    const report = finalReport(review);
    const closed = new Set(review.closedTickets);
    for (const mission of (await store.listMissions()) as Mission[]) {
      if (mission.status === "merged") report.merged.push(mission.id);
      if (mission.status === "abandoned") report.abandoned.push(mission.id);
      const ticketID = hasTicket(mission) ? (mission.ticketID ?? mission.id) : undefined;
      report.tickets.push({
        missionID: mission.id,
        ...(ticketID !== undefined ? { ticketID } : {}),
        status: closed.has(mission.id) ? "closed" : "retained",
      });
    }
    return { finalReview: review, report };
  }

  function closedTicketPaths(missions: Mission[], closedTickets: string[]): Set<string> {
    const closed = new Set(closedTickets);
    const paths = new Set<string>();
    for (const mission of missions) {
      if (!closed.has(mission.id) || !mission.ticketSource) continue;
      const path = normalizeRepoPath(relative(store.canonical, mission.ticketSource));
      if (path && path !== ".." && !path.startsWith("../")) paths.add(path);
    }
    return paths;
  }

  async function closeFinalTickets(review: FinalReviewRecord): Promise<CloseResult<FinalReviewRecord>> {
    if (review.status !== "clean") return fail("final-review-not-clean", "Only a clean final review can close tickets.");
    const initialState = await store.readState();
    const initialReview = initialState?.finalReview;
    if (!initialReview || !sameReviewBinding(initialReview, review)) {
      return fail("final-review-changed", "The final review changed while tickets were being closed.");
    }
    if (initialReview.ticketsClosed) {
      return { ok: true, message: "Final tickets are already closed.", data: initialReview };
    }
    const missions = ((await store.listMissions()) as Mission[]).filter(
      (mission) => mission.status === "merged" && hasTicket(mission),
    );
    for (const mission of missions) {
      const currentState = await store.readState();
      const currentReview = currentState?.finalReview;
      if (!currentReview || !sameReviewBinding(currentReview, review)) {
        return fail("final-review-changed", "The final review changed while tickets were being closed.");
      }
      if (currentReview.ticketsClosed) return { ok: true, message: "Final tickets are already closed.", data: currentReview };
      if (currentReview.closedTickets.includes(mission.id)) continue;
      const ticketID = mission.ticketID ?? mission.id;
      const idempotencyKey = `${review.target}:${review.integrationTip}:${mission.id}`;
      try {
        await store.transaction(
          async (tx) => {
            const latest = tx.state.finalReview;
            if (!latest || !sameReviewBinding(latest, review)) {
              throw new Error("final-review-changed: The final review changed while tickets were being closed.");
            }
            if (latest.ticketsClosed || latest.closedTickets.includes(mission.id)) return;
            const current = (await tx.readMission(mission.id)) as Mission | undefined;
            if (!current) return;
            await closeTicket.close({
              ticketID,
              missionID: mission.id,
              target: review.target,
              integrationTip: review.integrationTip,
              idempotencyKey,
              source: current.ticketSource,
            });
            await tx.writeMission({
              ...current,
              ticketStatus: "closed",
              ticketClosedAt: now(),
              ticketCloseIdempotencyKey: idempotencyKey,
              updatedAt: now(),
            });
            latest.closedTickets = Array.from(new Set([...latest.closedTickets, mission.id])).sort();
          },
          { type: "ticket-closed", missionID: mission.id, ticketID, target: review.target, integrationTip: review.integrationTip },
        );
      } catch (error) {
        if (isForeignTowerStateError(error)) return fail("foreign-state", error.message);
        return fail("ticket-close-failed", error instanceof Error ? error.message : String(error));
      }
    }
    const completed = await store.transaction(
      async (tx) => {
        const latest = tx.state.finalReview;
        if (!latest || !sameReviewBinding(latest, review)) {
          throw new Error("final-review-changed: The final review changed while tickets were being closed.");
        }
        latest.closedTickets = Array.from(new Set([...latest.closedTickets, ...missions.map((mission) => mission.id)])).sort();
        latest.ticketsClosed = true;
        return latest;
      },
      { type: "final-tickets-closed", target: review.target, integrationTip: review.integrationTip },
    );
    return { ok: true, message: `Closed ${completed.closedTickets.length} local ticket(s).`, data: completed };
  }

  return { finalizeData, closeFinalTickets, closedTicketPaths };
}
