import { posix, win32 } from "node:path";
import type { TowerRole } from "./roles";

export class TowerRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TowerRefusal";
  }
}

export function isTowerRefusal(error: unknown): error is TowerRefusal {
  return error instanceof TowerRefusal;
}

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

export type DestructiveCommandKind = "tower-rm" | "git-reset-hard" | "git-clean";

function isWindowsAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

function normalizeComparablePath(input: string, platform: NodeJS.Platform): string {
  if (platform !== "win32" && isWindowsAbsolutePath(input)) {
    return win32.resolve(input).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
  const path = platform === "win32" ? win32 : posix;
  const resolvedPath = path.resolve(input).replace(/\\/g, "/").replace(/\/+$/, "");
  const caseInsensitive = platform === "win32" || /^[A-Za-z]:\//.test(resolvedPath);
  return caseInsensitive ? resolvedPath.toLowerCase() : resolvedPath;
}

export function isMainCheckoutDirectory(
  directory: string,
  canonical: string,
  platform: NodeJS.Platform,
): boolean {
  const dir = normalizeComparablePath(directory, platform);
  const root = normalizeComparablePath(canonical, platform);
  if (dir === root) return true;
  if (!dir.startsWith(`${root}/`)) return false;
  if (dir === `${root}/.tower/worktrees` || dir.startsWith(`${root}/.tower/worktrees/`)) return false;
  return true;
}

function resolveCommandPath(
  current: string | undefined,
  target: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (target.startsWith("/") || isWindowsAbsolutePath(target)) return target;
  if (current === undefined) return undefined;
  if (platform !== "win32" && isWindowsAbsolutePath(current)) {
    return win32.resolve(current, target);
  }
  const path = platform === "win32" ? win32 : posix;
  return path.resolve(current, target);
}

function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (const ch of command) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) tokens.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote) return null;
  if (started) tokens.push(current);
  return tokens;
}

function commandTokenIndex(tokens: string[]): number {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    if (token === "command" || token === "sudo" || token === "env") {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

function tokenBasename(token: string): string {
  const base = token.replace(/\\/g, "/").split("/").at(-1) ?? token;
  return base.toLowerCase().replace(/\.exe$/, "");
}

function isTowerRmCommand(tokens: string[]): boolean {
  const index = commandTokenIndex(tokens);
  const command = tokens[index];
  if (!command || tokenBasename(command) !== "rm") return false;
  return tokens.slice(index + 1).some((arg) => {
    if (arg.startsWith("-")) return false;
    return arg
      .replace(/\\/g, "/")
      .split("/")
      .some((component) => component.toLowerCase() === ".tower");
  });
}

interface GitInvocation {
  subcommand: string;
  args: string[];
  targetDirectory?: string;
}

function gitInvocation(
  tokens: string[],
  currentDirectory: string | undefined,
  platform: NodeJS.Platform,
): GitInvocation | null {
  const index = commandTokenIndex(tokens);
  const command = tokens[index];
  if (!command || tokenBasename(command) !== "git") return null;
  let cursor = index + 1;
  let workingDirectory = currentDirectory;
  let workTree: string | undefined;
  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    if (token === "-C") {
      const value = tokens[cursor + 1];
      if (value !== undefined) workingDirectory = resolveCommandPath(workingDirectory, value, platform);
      cursor += 2;
      continue;
    }
    if (token.startsWith("-C") && token.length > 2) {
      workingDirectory = resolveCommandPath(workingDirectory, token.slice(2), platform);
      cursor += 1;
      continue;
    }
    if (token === "--work-tree") {
      const value = tokens[cursor + 1];
      if (value !== undefined) workTree = resolveCommandPath(workingDirectory, value, platform);
      cursor += 2;
      continue;
    }
    if (token.startsWith("--work-tree=")) {
      workTree = resolveCommandPath(workingDirectory, token.slice("--work-tree=".length), platform);
      cursor += 1;
      continue;
    }
    if (token === "-c" || token === "--git-dir" || token === "--namespace") {
      cursor += 2;
      continue;
    }
    if (token.startsWith("--git-dir=") || token.startsWith("--namespace=")) {
      cursor += 1;
      continue;
    }
    if (token.startsWith("-")) {
      cursor += 1;
      continue;
    }
    return {
      subcommand: token.toLowerCase(),
      args: tokens.slice(cursor + 1),
      targetDirectory: workTree ?? workingDirectory,
    };
  }
  return null;
}

function isGitCleanForceWithIncludes(args: string[]): boolean {
  let force = false;
  let includes = false;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-e" || arg === "--exclude") {
      // Consume the exclude pattern so its letters are not parsed as flags.
      index += 1;
      continue;
    }
    if ((arg.startsWith("-e") && arg.length > 2) || arg.startsWith("--exclude=")) continue;
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--dry-run" || arg === "--interactive") {
      dryRun = true;
      continue;
    }
    if (!arg.startsWith("-") || arg.startsWith("--")) continue;
    const flags = arg.slice(1);
    if (flags.includes("n")) dryRun = true;
    if (flags.includes("f")) force = true;
    if (flags.includes("x") || flags.includes("X")) includes = true;
  }
  return force && includes && !dryRun;
}

const SHELL_COMMANDS = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "ash"]);
const MAX_COMMAND_DEPTH = 8;

function nestedShellScript(tokens: string[], commandIndex: number, base: string): string | null | undefined {
  const rest = tokens.slice(commandIndex + 1);
  if (SHELL_COMMANDS.has(base)) {
    for (let index = 0; index < rest.length; index += 1) {
      const token = rest[index]!;
      if (token === "--") break;
      if (/^-[A-Za-z]+$/.test(token) && token.slice(1).includes("c")) {
        return rest[index + 1] ?? null;
      }
    }
    return null;
  }
  if (base === "eval") return rest.length > 0 ? rest.join(" ") : null;
  if (base === "cmd") {
    for (let index = 0; index < rest.length; index += 1) {
      if (/^\/[cCkK]$/.test(rest[index]!)) return rest.slice(index + 1).join(" ") || null;
    }
    return null;
  }
  if (base === "powershell" || base === "pwsh") {
    for (let index = 0; index < rest.length; index += 1) {
      const token = rest[index]!.toLowerCase();
      if (token === "-command" || token === "-c") return rest.slice(index + 1).join(" ") || null;
    }
    return null;
  }
  return undefined;
}

function mentionsTowerPath(command: string): boolean {
  return /(?:^|[\s"'`=/\\(){}$])\.tower(?=$|[\s"'`/\\;,|&)\]}])/i.test(command);
}

function rawDestructiveCommand(command: string): DestructiveCommandKind | null {
  if (/\brm\b/i.test(command) && mentionsTowerPath(command)) return "tower-rm";
  if (/\bgit\b[^\n]*\breset\b[^\n]*--hard\b/i.test(command)) return "git-reset-hard";
  if (/\bgit\b[^\n]*\bclean\b/i.test(command)) return "git-clean";
  return null;
}

function resolveCdTarget(tokens: string[], commandIndex: number): string | undefined {
  let index = commandIndex + 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === "--") {
      index += 1;
      break;
    }
    if (/^\/[dD]$/.test(token) || /^-[LPe@n]+$/.test(token)) {
      index += 1;
      continue;
    }
    break;
  }
  return tokens[index];
}

interface DestructiveCommandOptions {
  sessionDirectory?: string;
  canonical: string;
  platform: NodeJS.Platform;
}

function detectDestructiveCommandInternal(
  command: string,
  options: DestructiveCommandOptions,
  initialDirectory: string | undefined,
  sessionKnown: boolean,
  depth: number,
): DestructiveCommandKind | null {
  if (depth > MAX_COMMAND_DEPTH) return rawDestructiveCommand(command);
  let currentDirectory = initialDirectory;

  for (const segment of splitCommandSegments(command)) {
    const tokens = tokenizeSegment(segment);
    if (tokens === null) {
      const fallback = rawDestructiveCommand(segment);
      if (fallback) return fallback;
      continue;
    }
    if (tokens.length === 0) continue;
    if (isTowerRmCommand(tokens)) return "tower-rm";

    const commandIndex = commandTokenIndex(tokens);
    const executable = tokens[commandIndex];
    if (!executable) continue;
    const base = tokenBasename(executable);
    if (base === "cd" || base === "pushd") {
      const target = resolveCdTarget(tokens, commandIndex);
      currentDirectory =
        target === undefined || target === "-"
          ? undefined
          : resolveCommandPath(currentDirectory, target, options.platform);
      continue;
    }
    const nested = nestedShellScript(tokens, commandIndex, base);
    if (nested !== undefined) {
      if (nested !== null) {
        const result = detectDestructiveCommandInternal(
          nested,
          options,
          currentDirectory,
          sessionKnown,
          depth + 1,
        );
        if (result) return result;
      }
      continue;
    }
    if (!sessionKnown) continue;

    const invocation = gitInvocation(tokens, currentDirectory, options.platform);
    if (!invocation) {
      if (base === "git") {
        const fallback = rawDestructiveCommand(segment);
        if (fallback) return fallback;
      }
      continue;
    }
    const targetDirectory = invocation.targetDirectory;
    if (
      targetDirectory === undefined ||
      !isMainCheckoutDirectory(targetDirectory, options.canonical, options.platform)
    ) {
      continue;
    }
    if (invocation.subcommand === "reset" && invocation.args.includes("--hard")) return "git-reset-hard";
    if (invocation.subcommand === "clean" && isGitCleanForceWithIncludes(invocation.args)) return "git-clean";
  }
  return null;
}

export function detectDestructiveCommand(
  command: string,
  options: DestructiveCommandOptions,
): DestructiveCommandKind | null {
  return detectDestructiveCommandInternal(
    command,
    options,
    options.sessionDirectory,
    options.sessionDirectory !== undefined,
    0,
  );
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

const SHELL_REFUSAL_MESSAGES: Record<DestructiveCommandKind | ManualGitRefusal, string> = {
  "tower-rm": "Tower refused (tower-rm): do not delete .tower protocol data.",
  "git-reset-hard":
    "Tower refused (git-reset-hard): git reset --hard is blocked in the main checkout while Tower is on.",
  "git-clean": "Tower refused (git-clean): git clean -f -x is blocked in the main checkout while Tower is on.",
  "worker-merge": "Tower refused (worker-merge): workers and reviewers cannot merge or rebase.",
  "manual-git":
    "Tower refused (manual-git): use TowerMerge or TowerRebase; manual git merge/rebase is blocked.",
};

export function evaluateShellRefusal(input: {
  command: string;
  mode: "on" | "off";
  role?: TowerRole;
  lease: boolean;
  canonical: string;
  sessionDirectory?: string;
  platform: NodeJS.Platform;
  workerConflictBase?: string;
}): TowerRefusal | null {
  if (input.mode !== "on") return null;

  const destructive = detectDestructiveCommand(input.command, {
    ...(input.sessionDirectory !== undefined ? { sessionDirectory: input.sessionDirectory } : {}),
    canonical: input.canonical,
    platform: input.platform,
  });
  if (destructive) return new TowerRefusal(SHELL_REFUSAL_MESSAGES[destructive]);

  if (!isForbiddenWorkerGitCommand(input.command)) return null;

  const conflictResolution =
    input.workerConflictBase !== undefined &&
    isConflictResolutionCommand(input.command, input.workerConflictBase);
  const refusal = manualGitRefusal({
    mode: input.mode,
    role: input.role,
    lease: input.lease,
    conflictResolution,
  });
  return refusal ? new TowerRefusal(SHELL_REFUSAL_MESSAGES[refusal]) : null;
}
