import type { ModeResult, TowerMode, TowerStatus } from "./mode";
import { foreignRefusalMessage, isForeignTowerStateError } from "./foreign-state";

const USAGE = [
  "Usage:",
  "  /tower on          enable Tower on the current local branch",
  "  /tower on <base>   enable Tower on a named local branch",
  "  /tower <base>      enable Tower on a named local branch",
  "  /tower off         leave Tower mode (refused while work is open)",
  "  /tower status      show mode, owner, missions, and roster",
  "  /tower teardown    clean up without leaving Tower mode",
].join("\n");

function formatResult(result: ModeResult): string {
  if (!result.ok) return `Tower refused (${result.reason}): ${result.message}`;
  return `Tower: ${result.message}`;
}

function formatStatus(status: TowerStatus): string {
  const missions = status.missions.length
    ? status.missions.map((mission) => `${mission.id}:${mission.status}`).join(", ")
    : "none";
  const lines = [
    `Tower: ${status.mode} | base: ${status.base ?? "none"} | owner: ${status.ownerSessionID ?? "none"}`,
    `branch: ${status.currentBranch ?? "detached"}`,
    `missions: ${missions}`,
    `comms: ${status.commsDir}`,
  ];
  if (status.recoveredAt) lines.push(`recovered: ${status.recoveredAt}`);
  if (status.inboxUnread && status.inboxUnread > 0) lines.push(`inbox: ${status.inboxUnread} unread`);
  if (status.runtimeWarning) lines.push(`warning: ${status.runtimeWarning}`);
  for (const warning of status.deathWarnings ?? []) lines.push(`death warning: ${warning}`);
  lines.push("", "```json", JSON.stringify(status, null, 2), "```");
  return lines.join("\n");
}

export async function runTowerCommand(mode: TowerMode, sessionID: string, raw: string): Promise<string> {
  try {
    const args = raw.trim().split(/\s+/).filter(Boolean);
    const command = args[0] ?? "status";

    if (command === "help") return USAGE;
    if (command === "status" && args.length === 1) return formatStatus(await mode.status());

    if (command === "on") {
      if (args.length > 2) return USAGE;
      return formatResult(await mode.enable({ sessionID, ...(args[1] ? { base: args[1] } : {}) }));
    }
    if (command === "off") {
      if (args.length > 1) return USAGE;
      return formatResult(await mode.disable({ sessionID }));
    }
    if (command === "teardown") {
      if (args.length > 1) return USAGE;
      return formatResult(await mode.teardown({ sessionID }));
    }

    if (args.length === 1) {
      return formatResult(await mode.enable({ sessionID, base: command }));
    }
    return USAGE;
  } catch (error) {
    if (isForeignTowerStateError(error)) return foreignRefusalMessage(error);
    throw error;
  }
}
