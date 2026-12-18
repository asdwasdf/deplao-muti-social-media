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

/**
 * Consecutive failed strangers after which a spread child auto-stops (and hands its claims back to the pool). A restricted
 * sender otherwise fails every claim and burns the shared list.
 */
export const SPREAD_CHILD_STOP_AFTER_FAILURES = 5;

/**
 * `dailyAttempts` = today's finished send attempts (sent + failed) of the account across ALL its spread children, so a
 * blocked sender cannot burn more of the list per day than a healthy one.
 */
export type ClaimInput = { childActive: boolean; childHasOpen: boolean; dailyAttempts: number; dailyLimit: number; connected: boolean };

export function shouldClaim(i: ClaimInput): boolean {
  return i.childActive && !i.childHasOpen && i.dailyAttempts < i.dailyLimit && i.connected;
}

/** Stored daily_send_limit → claim cap; 0 / unset means "no limit", as for ordinary campaigns. */
export function spreadDailyCap(limit: unknown): number {
  const n = Number(limit) || 0;
  return n > 0 ? n : Number.POSITIVE_INFINITY;
}

/** Midnight (machine time) of the day containing `now`. */
export function startOfLocalDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * True for text that looks like the JSON multi-block content of ordinary campaigns (several messages / random pick). A spread
 * sends one plain message to everybody: content variation is out of scope by design.
 */
export function looksLikeJsonBlocks(text: unknown): boolean {
  const t = String(text ?? '').trim();
  if (!t || (t[0] !== '[' && t[0] !== '{')) return false;
  try { JSON.parse(t); return true; } catch { return false; }
}

export function planClaim(resolvedUid: string | null | undefined):
  { status: 'claimed'; uid: string } | { status: 'skipped'; error: 'không đổi được uid' } {
  return resolvedUid
    ? { status: 'claimed', uid: resolvedUid }
    : { status: 'skipped', error: 'không đổi được uid' };
}
