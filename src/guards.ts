import type { TowerRole } from "./roles";

export function isForbiddenWorkerGitCommand(command: string): boolean {
  return command
    .split(/[;&|\n]/)
    .some((segment) => /\bgit\b[^\n]*?\s(?:merge|rebase)\b(?!-)/i.test(segment));
}

export function isConflictResolutionCommand(command: string, base: string): boolean {
  // Match each git merge/rebase invocation; a command may chain several.
  const segments = command.match(/\bgit\b[^\n;&|]*?\b(?:merge|rebase)\b(?!-)[^\n;&|]*/gi) ?? [];
  if (segments.length === 0) return false;
  return segments.every((segment) => {
    if (/(?:^|\s)--(?:continue|abort|skip|quit)\b/i.test(segment)) return true;
    const args = segment
      .replace(/^.*?\b(?:merge|rebase)\b/i, "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const positional = args.filter((arg) => !arg.startsWith("-"));
    return positional.length === 1 && positional[0] === base;
  });
}

export type ManualGitRefusal = "worker-merge" | "manual-git";

export function manualGitRefusal(input: {
  mode: "on" | "off";
  role?: TowerRole;
  lease: boolean;
  conflictResolution?: boolean;
}): ManualGitRefusal | null {
  if (input.mode !== "on") return null;
  if (input.role === "worker") return input.conflictResolution ? null : "worker-merge";
  if (input.role === "reviewer") return "worker-merge";
  if (!input.lease) return "manual-git";
  return null;
}
