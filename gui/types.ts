export type AgentCardState = "run" | "done" | "fail" | "stopped";

export interface TowerAgentCard {
  sessionID: string;
  missionID: string | null;
  role: "worker" | "reviewer";
  round: number | null;
  title: string;
  modelId: string | null;
  providerId: string | null;
  variant: string | null;
  state: AgentCardState;
  statusNote: string;
  startedAt: number;
  endedAt: number | null;
  order: number;
}

export interface TowerAgentsSnapshot {
  canonical: string;
  commsDir: string;
  mode: "on" | "off";
  generatedAt: number;
  agents: TowerAgentCard[];
}
