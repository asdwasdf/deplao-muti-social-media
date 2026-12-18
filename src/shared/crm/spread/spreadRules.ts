/** Pure rules for multi-account spread campaigns. No Electron, DB or Node imports. */

export type SpreadTargetStatus = 'pending' | 'claimed' | 'sent' | 'failed' | 'skipped' | 'opted_out';

const DAY_MS = 24 * 3600 * 1000;

/** Fisher-Yates shuffle; returns a new array. */
export function shuffleIds<T>(items: T[], rand: () => number = Math.random): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(rand() * (i + 1)));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function shouldFinishSpread(counts: Record<SpreadTargetStatus, number>): boolean {
  return (counts.pending || 0) + (counts.claimed || 0) === 0;
}

export function isStaleClaim(claimedAt: number, now: number, hasOpenChildContact: boolean): boolean {
  return !hasOpenChildContact && now - claimedAt > DAY_MS;
}

export type ClaimInput = { childActive: boolean; childHasOpen: boolean; dailySent: number; dailyLimit: number; connected: boolean };

export function shouldClaim(i: ClaimInput): boolean {
  return i.childActive && !i.childHasOpen && i.dailySent < i.dailyLimit && i.connected;
}

export function planClaim(resolvedUid: string | null | undefined):
  { status: 'claimed'; uid: string } | { status: 'skipped'; error: 'không đổi được uid' } {
  return resolvedUid
    ? { status: 'claimed', uid: resolvedUid }
    : { status: 'skipped', error: 'không đổi được uid' };
}
