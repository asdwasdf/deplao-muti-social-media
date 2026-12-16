export type VersionDecision = 'ok' | 'restart-now' | 'restart-when-idle';

function parts(v: string): number[] {
  return String(v).split(/[.+-]/).map(p => parseInt(p, 10)).map(n => (Number.isFinite(n) ? n : 0));
}

/** -1 when a < b, 0 when equal, 1 when a > b (numeric, segment by segment). */
export function compareVersions(a: string, b: string): number {
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * A service older than the app is replaced: immediately when idle, otherwise after its running jobs finish.
 * A service that is the same or newer than the app is left alone.
 */
export function decideOnVersion(appVersion: string, serviceVersion: string, runningJobs: number): VersionDecision {
  if (compareVersions(serviceVersion, appVersion) >= 0) return 'ok';
  return runningJobs > 0 ? 'restart-when-idle' : 'restart-now';
}
