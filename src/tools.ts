import type { Plugin } from "@opencode/plugin";
import type { Finding, ReviewFinding } from "./findings";
import { normalizeSessionModel, type MissionService, type ServiceResult, type SessionModel } from "./mission";
import type { WorkItem } from "./work-item";
import type { WorkItemScopeMap } from "./importer";
import { withGitLease } from "./lease";
import type { TowerStore } from "./store";
import { foreignRefusalMessage, isForeignTowerStateError, type ForeignTowerStateError } from "./foreign-state";

type Context = Plugin.Context;

function toResult(result: ServiceResult): { content: string } {
  if (!result.ok) {
    throw new Error(`Tower refused (${result.reason}): ${result.message}`);
  }
  const data =
    result.data === undefined
      ? ""
      : `\n\n\`\`\`json\n${JSON.stringify(result.data, null, 2)}\n\`\`\``;
  return { content: `${result.message}${data}` };
}

function foreignRefusal(error: ForeignTowerStateError): Error {
  return new Error(foreignRefusalMessage(error));
}

export async function requireTowerOwner(store: TowerStore, sessionID: string): Promise<void> {
  try {
    const state = await store.readState();
    if (!state || state.mode !== "on") {
      throw new Error("Tower refused (mode-off): Tower is off.");
    }
    if (state.ownerSessionID !== sessionID) {
      throw new Error(
        `Tower refused (not-owner): Tower is owned by ${state.ownerSessionID ?? "another session"}.`,
      );
    }
  } catch (error) {
    if (isForeignTowerStateError(error)) throw foreignRefusal(error);
    throw error;
  }
}

async function ownerModel(ctx: Context, sessionID: string): Promise<SessionModel | undefined> {
  const session = await ctx.session.get({ sessionID });
  if (!session.model) return undefined;
  return {
    providerID: session.model.providerID,
    id: session.model.id,
    ...(session.model.variant !== undefined ? { variant: session.model.variant } : {}),
  };
}

const SESSION_MODEL_INPUT = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    id: { type: "string" },
    variant: { type: "string" },
  },
  required: ["providerID", "id"],
  additionalProperties: false,
} as const;

async function precheckSpawnModel(ctx: Context, model: SessionModel): Promise<ServiceResult> {
  let data: Awaited<ReturnType<Context["model"]["list"]>>["data"];
  try {
    ({ data } = await ctx.model.list());
  } catch (error) {
    console.warn(
      `[tower] Model catalog lookup failed; allowing explicit model ${model.providerID}/${model.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { ok: true, message: "Model catalog lookup unavailable; proceeding." };
  }
  const entry = data.find(
    (item) => item.providerID === model.providerID && (item.id === model.id || item.modelID === model.id),
  );
  if (!entry || entry.enabled === false) {
    return {
      ok: false,
      reason: "model-unavailable",
      message: `Model ${model.providerID}/${model.id} is not available or is disabled.`,
    };
  }
  if (model.variant && !entry.variants.some((variant) => variant.id === model.variant)) {
    return {
      ok: false,
      reason: "model-unavailable",
      message: `Model ${model.providerID}/${model.id} does not have variant ${model.variant}.`,
    };
  }
  return { ok: true, message: "Model is available." };
}

const MISSION_INPUT = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    kind: { type: "string", enum: ["build", "survey", "artifact"] },
    scope: { type: "array", items: { type: "string" } },
    deps: { type: "array", items: { type: "string" } },
    tasks: {
      type: "array",
      items: {
        anyOf: [
          { type: "string" },
          {
            type: "object",
            properties: { id: { type: "string" }, text: { type: "string" } },
            required: ["id", "text"],
            additionalProperties: false,
          },
        ],
      },
    },
    context: { type: "string" },
  },
  required: ["id", "title", "scope"],
  additionalProperties: false,
} as const;

const WORK_ITEM_INPUT = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    kind: { type: "string", enum: ["build", "survey", "artifact"] },
    deps: { type: "array", items: { type: "string" } },
    acceptance: { type: "array", items: { type: "string" } },
    scope: { type: "array", items: { type: "string" } },
    context: { type: "string" },
  },
  required: ["id", "title", "acceptance", "scope"],
  additionalProperties: false,
} as const;

const FINDING_INPUT = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["bug", "improve", "vuln", "idea"] },
    title: { type: "string" },
    severity: { type: "string" },
    summary: { type: "string" },
    location: { type: "string" },
    details: { type: "string" },
    suggestedFix: { type: "string" },
  },
  required: ["type", "title"],
  additionalProperties: false,
} as const;

const FINDINGS_INPUT = {
  type: "array",
  items: {
    oneOf: [{ type: "string" }, FINDING_INPUT],
  },
} as const;

const TOWER_FINDING_INPUT = {
  ...FINDING_INPUT,
  required: ["type", "title", "details"],
} as const;

export async function registerTowerTools(
  ctx: Context,
  deps: { mission: MissionService; store: TowerStore },
): Promise<void> {
  const { mission, store } = deps;

  await ctx.tool.transform((editor) => {
    const add = (spec: Parameters<typeof editor.add>[0]) => editor.add({
      ...spec,
      execute: async (input, context) => {
        try {
          return await spec.execute(input, context);
        } catch (error) {
          if (isForeignTowerStateError(error)) throw foreignRefusal(error);
          throw error;
        }
      },
    });

    add({
      name: "TowerPlan",
      description:
        "Tower controller only. Create build, survey, or artifact missions with scope, tasks, and deps. Survey missions are read-only and merge as a noop. Artifact missions deliver committed keyArtifacts accepted as a whole tip before merging. Overlapping scopes get an automatic merge dep.",
      input: {
        type: "object",
        properties: {
          missions: { type: "array", items: MISSION_INPUT },
        },
        required: ["missions"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        await requireTowerOwner(store, context.sessionID);
        return toResult(await mission.plan(input as { missions: never[] }));
      },
    });

    add({
      name: "TowerPlanItems",
      description:
        "Tower controller only. Validate neutral WorkItem values and preview missions, or explicitly apply them in ticket-graph mode. No skill is required.",
      input: {
        type: "object",
        properties: {
          items: { type: "array", items: WORK_ITEM_INPUT },
          source: { type: "string" },
          format: { type: "string", enum: ["json", "markdown"] },
          pattern: { type: "string" },
          scopeMap: {
            type: "object",
            additionalProperties: { type: "array", items: { type: "string" } },
          },
          apply: { type: "boolean" },
        },
        additionalProperties: false,
      },
      execute: async (input, context) => {
        await requireTowerOwner(store, context.sessionID);
        const planInput = input as {
          items?: WorkItem[];
          source?: string;
          format?: "json" | "markdown";
          pattern?: string;
          scopeMap?: WorkItemScopeMap;
          apply?: boolean;
        };
        if (planInput.items && planInput.source) {
          throw new Error("Tower refused (ambiguous-input): provide either items or source, not both.");
        }
        return toResult(
          planInput.source || !planInput.items
            ? await mission.importItems(planInput)
            : await mission.planItems({ items: planInput.items!, ...(planInput.apply ? { apply: true } : {}) }),
        );
      },
    });

    add({
      name: "TowerSpawn",
      description:
        "Tower controller only. Create a mission branch and worktree and start a worker session in it. Optional model overrides workerModel for this new session and is saved on the mission for later spawns.",
      input: {
        type: "object",
        properties: { missionID: { type: "string" }, model: SESSION_MODEL_INPUT },
        required: ["missionID"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        await requireTowerOwner(store, context.sessionID);
        const parsed = input as { missionID: string; model?: unknown };
        let overrideModel: SessionModel | undefined;
        if (parsed.model !== undefined) {
          overrideModel = normalizeSessionModel(parsed.model);
          if (!overrideModel) {
            return toResult({
              ok: false,
              reason: "invalid-input",
              message: "model must be an object with non-empty string providerID and id and optional string variant.",
            });
          }
          const precheck = await precheckSpawnModel(ctx, overrideModel);
          if (!precheck.ok) return toResult(precheck);
        }
        return toResult(
          await mission.spawn({
            missionID: parsed.missionID,
            model: await ownerModel(ctx, context.sessionID),
            ...(overrideModel ? { overrideModel } : {}),
          }),
        );
      },
    });

    add({
      name: "TowerSpawnFrontier",
      description:
        "Tower controller only. Start every planned mission with satisfied deps and no active scope conflict in any mode; report ready, spawned, skipped, and blocked missions.",
      input: { type: "object", properties: {}, additionalProperties: false },
      execute: async (_input, context) => {
        await requireTowerOwner(store, context.sessionID);
        return toResult(
          await mission.spawnFrontier({ model: await ownerModel(ctx, context.sessionID) }),
        );
      },
    });

    add({
      name: "TowerMission",
      description:
        "Tower controller only. Inspect, review, accept an artifact tip, steer, pause, resume, abandon, retry a timed-out review, read the worker transcript, or read/acknowledge inbox messages for a mission.",
      input: {
        type: "object",
        properties: {
          missionID: { type: "string" },
          action: {
            type: "string",
            enum: [
              "status",
              "review",
              "steer",
              "resume",
              "abandon",
              "pause",
              "retry-review",
              "transcript",
              "inbox",
              "inbox-ack",
              "accept",
            ],
          },
          text: { type: "string" },
          messageID: { type: "string" },
          acceptanceTip: { type: "string" },
          summary: { type: "string" },
        },
        additionalProperties: false,
      },
      execute: async (input, context) => {
        await requireTowerOwner(store, context.sessionID);
        return toResult(
          await mission.mission({
            ...(input as {
              missionID?: string;
              action?:
                | "status"
                | "review"
                | "steer"
                | "resume"
                | "abandon"
                | "pause"
                | "retry-review"
                | "transcript"
                | "inbox"
                | "inbox-ack"
                | "accept";
              text?: string;
              messageID?: string;
              acceptanceTip?: string;
              summary?: string;
            }),
            model: await ownerModel(ctx, context.sessionID),
          }),
        );
      },
    });

    add({
      name: "TowerMerge",
      description:
        "Tower controller only. Merge a completed, clean-reviewed build mission into the base with --no-ff after all gates pass; artifact missions merge after tip-bound acceptance without a required review; survey missions merge as a noop without review or git merge. Pass dryRun: true for a read-only pre-merge gate check that returns { ready, blocks: [{ reason, message }] } (first blocking gate, stable reason codes; merge conflicts not predicted) without merging, taking the git write lease, or throwing on gate refusal.",
      input: {
        type: "object",
        properties: { missionID: { type: "string" }, dryRun: { type: "boolean" } },
        required: ["missionID"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        await requireTowerOwner(store, context.sessionID);
        const args = input as { missionID: string; dryRun?: boolean };
        if (args.dryRun) {
          return toResult(await mission.merge({ missionID: args.missionID, dryRun: true }));
        }
        return toResult(
          await withGitLease(context.sessionID, async () =>
            mission.merge({ missionID: args.missionID, model: await ownerModel(ctx, context.sessionID) }),
          ),
        );
      },
    });

    add({
      name: "TowerRebase",
      description:
        "Tower controller only. Rebase a completed build or artifact mission branch onto the base when it is stale. A conflict aborts the rebase and blocks the mission; a conflict-free rebase records a review waiver for build missions, while artifact missions clear acceptance so the new tip must be accepted again. Survey missions are refused.",
      input: {
        type: "object",
        properties: { missionID: { type: "string" } },
        required: ["missionID"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        await requireTowerOwner(store, context.sessionID);
        return toResult(
          await withGitLease(context.sessionID, () => mission.rebase(input as { missionID: string })),
        );
      },
    });

    add({
      name: "TowerFinalize",
      description:
        "Tower controller only. Available in any Tower mode once every mission is merged or abandoned. Start or resume an idempotent read-only final review of the integrated target, close local tickets for ticket-backed missions after a clean verdict, and report merged/abandoned missions, findings, and ticket status.",
      input: {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        await requireTowerOwner(store, context.sessionID);
        const model = await ownerModel(ctx, context.sessionID);
        return toResult(
          await withGitLease(context.sessionID, () => mission.finalize({ ...(input as { target: string }), model })),
        );
      },
    });

    add({
      name: "TowerStatus",
      description: "Tower controller only. Show mode, missions, branches, worktrees, deps, final review, and roster. No model call.",
      input: { type: "object", properties: {}, additionalProperties: false },
      execute: async (_input, context) => {
        await requireTowerOwner(store, context.sessionID);
        return toResult(await mission.status());
      },
    });

    add({
      name: "TowerTeardown",
      description:
        "Tower controller only. Remove mission/review worktrees. Dirty worktrees need force; live workers/reviewers are never force-removed; branches and .tower/comms stay, and Tower mode stays on.",
      input: {
        type: "object",
        properties: {
          missionID: { type: "string" },
          force: { type: "boolean" },
          dryRun: { type: "boolean" },
        },
        additionalProperties: false,
      },
      execute: async (input, context) => {
        await requireTowerOwner(store, context.sessionID);
        return toResult(
          await mission.teardown(
            input as { missionID?: string; force?: boolean; dryRun?: boolean },
          ),
        );
      },
    });

    add({
      name: "TowerComplete",
      description:
        "Worker only. Report a clean, committed worktree (or zero-diff survey branch) and mark every task done. Artifact missions must also pass keyArtifacts: repository-relative paths inside scope, in the branch diff, and present as blobs at the tip. Tower is woken automatically.",
      input: {
        type: "object",
        properties: {
          missionID: { type: "string" },
          summary: { type: "string" },
          tasksDone: { type: "array", items: { type: "string" } },
          keyArtifacts: { type: "array", items: { type: "string" } },
        },
        required: ["missionID", "summary", "tasksDone"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        return toResult(
          await mission.complete({
            sessionID: context.sessionID,
            ...(input as {
              missionID: string;
              summary: string;
              tasksDone: string[];
              keyArtifacts?: string[];
            }),
          }),
        );
      },
    });

    add({
      name: "TowerReview",
      description:
        "Reviewer only. Bind a verdict to the exact mission tip. Only clean + merge approves; hold and fix-then-merge send the mission back.",
      input: {
        type: "object",
        properties: {
          missionID: { type: "string" },
          status: { type: "string", enum: ["clean", "hold", "fix-then-merge"] },
          summary: { type: "string" },
          findings: FINDINGS_INPUT,
        },
        required: ["missionID", "status"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        return toResult(
          await mission.review({
            sessionID: context.sessionID,
            ...(input as {
              missionID: string;
              status: "clean" | "hold" | "fix-then-merge";
              summary?: string;
              findings?: ReviewFinding[];
            }),
          }),
        );
      },
    });

    add({
      name: "TowerFinalReview",
      description:
        "Pending final reviewer only. Bind a clean or hold verdict to the exact integrated target and record findings. Tower closes local tickets for ticket-backed missions only after clean; other missions stay retained.",
      input: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["clean", "hold"] },
          summary: { type: "string" },
          findings: FINDINGS_INPUT,
        },
        required: ["status"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        return toResult(
          await withGitLease(context.sessionID, () =>
            mission.submitFinalReview({
              sessionID: context.sessionID,
              ...(input as { status: "clean" | "hold"; summary?: string; findings?: ReviewFinding[] }),
            }),
          ),
        );
      },
    });

    add({
      name: "TowerSend",
      description:
        "Roster tower/worker/reviewer only. Send an inbox message to the Tower controller; the controller reads it with TowerMission action \"inbox\".",
      input: {
        type: "object",
        properties: {
          subject: { type: "string" },
          body: { type: "string" },
        },
        required: ["subject", "body"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        return toResult(
          await mission.sendMessage({
            sessionID: context.sessionID,
            ...(input as { subject: string; body: string }),
          }),
        );
      },
    });

    add({
      name: "TowerFinding",
      description:
        "Roster tower/worker/reviewer only. Record a structured finding under .tower/comms/findings without sending an inbox message or notifying the controller.",
      input: TOWER_FINDING_INPUT,
      execute: async (input, context) => {
        return toResult(
          await mission.recordFinding({
            sessionID: context.sessionID,
            finding: input as Finding,
          }),
        );
      },
    });
  });
}
