let depth = 0;

export async function withGitLease<T>(run: () => Promise<T>): Promise<T> {
  depth += 1;
  try {
    return await run();
  } finally {
    depth -= 1;
  }
}

export function gitLeaseActive(): boolean {
  return depth > 0;
}
