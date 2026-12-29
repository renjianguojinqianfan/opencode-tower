import { Rpc } from "@opencode/plugin/rpc";

export type { TowerAgentCard, TowerAgentsSnapshot } from "../gui/types";

const cardProperties = {
  sessionID: { type: "string" },
  missionID: { type: ["string", "null"] },
  role: { type: "string", enum: ["worker", "reviewer"] },
  round: { type: ["number", "null"] },
  title: { type: "string" },
  modelId: { type: ["string", "null"] },
  providerId: { type: ["string", "null"] },
  variant: { type: ["string", "null"] },
  state: { type: "string", enum: ["run", "done", "fail", "stopped"] },
  statusNote: { type: "string" },
  startedAt: { type: "number" },
  endedAt: { type: ["number", "null"] },
  order: { type: "number" },
};

export const TowerRpc = Rpc.define({
  id: "tower",
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          canonical: { type: "string" },
          commsDir: { type: "string" },
          mode: { type: "string", enum: ["on", "off"] },
          generatedAt: { type: "number" },
          agents: {
            type: "array",
            items: {
              type: "object",
              properties: cardProperties,
              required: Object.keys(cardProperties),
              additionalProperties: false,
            },
          },
        },
        required: ["canonical", "commsDir", "mode", "generatedAt", "agents"],
        additionalProperties: false,
      },
      errors: {
        snapshot_failed: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
          additionalProperties: false,
        },
      },
    },
  },
  events: {},
});
