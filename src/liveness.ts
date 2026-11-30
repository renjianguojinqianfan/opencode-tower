export interface SessionTimes {
  busy?: number;
  idle?: number;
}

/**
 * `busy` survives a killed run, so `busy > idle` alone cannot distinguish a
 * live turn from a dead one. Only a turn that started after this plugin
 * instance loaded can still be live in this server process.
 */
export function isSessionRunning(time: SessionTimes | undefined, loadedAt: number): boolean {
  const busy = time?.busy ?? 0;
  const idle = time?.idle ?? 0;
  return busy > idle && busy >= loadedAt;
}
