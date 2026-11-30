import picomatch from "picomatch";

export function normalizeRepoPath(path: string): string {
  return path.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

export function normalizeScope(scope: string[]): string[] {
  return scope.map(normalizeRepoPath);
}

export function scopeToGlob(entry: string): string {
  const normalized = normalizeRepoPath(entry);
  return normalized.endsWith("/") ? `${normalized}**` : normalized;
}

export function matchesScope(path: string, entry: string): boolean {
  return picomatch.isMatch(normalizeRepoPath(path), scopeToGlob(entry), { dot: true });
}

export function isInScope(path: string, scope: string[]): boolean {
  return scope.some((entry) => matchesScope(path, entry));
}

export function validateScope(scope: string[]): string | undefined {
  if (scope.length === 0) return "scope is empty";
  for (const entry of scope) {
    if (!entry || entry.startsWith("/") || /^[A-Za-z]:/.test(entry) || entry.includes("..")) {
      return `invalid scope path: ${entry}`;
    }
  }
  return undefined;
}
