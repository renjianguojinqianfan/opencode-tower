import { resolve, win32 } from "node:path";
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

export type DestructiveCommandKind = "tower-rm" | "git-reset-hard" | "git-clean";

function isWindowsAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

function normalizeComparablePath(input: string): string {
  if (process.platform !== "win32" && isWindowsAbsolutePath(input)) {
    return win32.resolve(input).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
  const resolvedPath = resolve(input).replace(/\\/g, "/").replace(/\/+$/, "");
  const caseInsensitive = process.platform === "win32" || /^[A-Za-z]:\//.test(resolvedPath);
  return caseInsensitive ? resolvedPath.toLowerCase() : resolvedPath;
}

export function isMainCheckoutDirectory(directory: string, canonical: string): boolean {
  const dir = normalizeComparablePath(directory);
  const root = normalizeComparablePath(canonical);
  if (dir === root) return true;
  if (!dir.startsWith(`${root}/`)) return false;
  if (dir === `${root}/.tower/worktrees` || dir.startsWith(`${root}/.tower/worktrees/`)) return false;
  return true;
}

function resolveCommandPath(current: string | undefined, target: string): string | undefined {
  if (target.startsWith("/") || isWindowsAbsolutePath(target)) return target;
  if (current === undefined) return undefined;
  if (process.platform !== "win32" && isWindowsAbsolutePath(current)) {
    return win32.resolve(current, target);
  }
  return resolve(current, target);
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

function tokenizeSegment(segment: string): string[] {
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

function gitInvocation(tokens: string[], currentDirectory: string | undefined): GitInvocation | null {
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
      if (value !== undefined) workingDirectory = resolveCommandPath(workingDirectory, value);
      cursor += 2;
      continue;
    }
    if (token.startsWith("-C") && token.length > 2) {
      workingDirectory = resolveCommandPath(workingDirectory, token.slice(2));
      cursor += 1;
      continue;
    }
    if (token === "--work-tree") {
      const value = tokens[cursor + 1];
      if (value !== undefined) workTree = resolveCommandPath(workingDirectory, value);
      cursor += 2;
      continue;
    }
    if (token.startsWith("--work-tree=")) {
      workTree = resolveCommandPath(workingDirectory, token.slice("--work-tree=".length));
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

function isGitResetHardArgs(args: string[]): boolean {
  return args.includes("--hard");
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

export function detectDestructiveCommand(
  command: string,
  options: { sessionDirectory?: string; canonical: string },
): DestructiveCommandKind | null {
  const sessionKnown = options.sessionDirectory !== undefined;
  let currentDirectory = options.sessionDirectory;

  for (const segment of splitCommandSegments(command)) {
    const tokens = tokenizeSegment(segment);
    if (tokens.length === 0) continue;
    if (isTowerRmCommand(tokens)) return "tower-rm";

    const commandIndex = commandTokenIndex(tokens);
    const command = tokens[commandIndex];
    if (!command) continue;
    const base = tokenBasename(command);
    if (base === "cd" || base === "pushd") {
      let target = tokens[commandIndex + 1];
      if (target === "--") target = tokens[commandIndex + 2];
      currentDirectory =
        target === undefined || target === "-"
          ? undefined
          : resolveCommandPath(currentDirectory, target);
      continue;
    }
    if (!sessionKnown) continue;

    const invocation = gitInvocation(tokens, currentDirectory);
    if (!invocation) continue;
    const targetDirectory = invocation.targetDirectory;
    if (targetDirectory === undefined || !isMainCheckoutDirectory(targetDirectory, options.canonical)) {
      continue;
    }
    if (invocation.subcommand === "reset" && isGitResetHardArgs(invocation.args)) return "git-reset-hard";
    if (invocation.subcommand === "clean" && isGitCleanForceWithIncludes(invocation.args)) return "git-clean";
  }
  return null;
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
