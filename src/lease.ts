const holders = new Set<string>();
let tail: Promise<void> = Promise.resolve();

export async function withGitLease<T>(sessionID: string, run: () => Promise<T>): Promise<T> {
  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  holders.add(sessionID);
  try {
    return await run();
  } finally {
    holders.delete(sessionID);
    release();
  }
}

export function gitLeaseActive(sessionID?: string): boolean {
  if (sessionID !== undefined) return holders.has(sessionID);
  return holders.size > 0;
}
