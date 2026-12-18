import { isStaleClaim, planClaim, shouldClaim, shouldFinishSpread, shuffleIds } from '../shared/crm/spread/spreadRules';

describe('spread rules', () => {
  const zero = { pending: 0, claimed: 0, sent: 0, failed: 0, skipped: 0, opted_out: 0 };
  const H = 3600_000;

  it('finishes when nothing pending or claimed', () => {
    expect(shouldFinishSpread({ ...zero, sent: 5 })).toBe(true);
    expect(shouldFinishSpread({ ...zero, sent: 5, pending: 1 })).toBe(false);
    expect(shouldFinishSpread({ ...zero, claimed: 1 })).toBe(false);
    // last open target closed without a send (skipped claim / opt-out) still finishes the spread
    expect(shouldFinishSpread({ ...zero, sent: 1, skipped: 1 })).toBe(true);
    expect(shouldFinishSpread({ ...zero, sent: 1, opted_out: 2 })).toBe(true);
  });

  it('detects stale claims', () => {
    expect(isStaleClaim(0, 25 * H, false)).toBe(true);
    expect(isStaleClaim(0, 25 * H, true)).toBe(false);
    expect(isStaleClaim(0, 23 * H, false)).toBe(false);
  });

  it('decides whether a child may claim', () => {
    const ok = { childActive: true, childHasOpen: false, dailySent: 19, dailyLimit: 20, connected: true };
    expect(shouldClaim(ok)).toBe(true);
    expect(shouldClaim({ ...ok, dailySent: 20 })).toBe(false);
    expect(shouldClaim({ ...ok, childHasOpen: true })).toBe(false);
    expect(shouldClaim({ ...ok, connected: false })).toBe(false);
    expect(shouldClaim({ ...ok, childActive: false })).toBe(false);
  });

  it('plans a claim', () => {
    expect(planClaim('123')).toEqual({ status: 'claimed', uid: '123' });
    expect(planClaim('')).toEqual({ status: 'skipped', error: 'không đổi được uid' });
    expect(planClaim(undefined)).toEqual({ status: 'skipped', error: 'không đổi được uid' });
    expect(planClaim(null)).toEqual({ status: 'skipped', error: 'không đổi được uid' });
  });

  it('shuffles without mutating', () => {
    const src = [1, 2, 3, 4, 5];
    const out = shuffleIds(src, () => 0);
    expect(src).toEqual([1, 2, 3, 4, 5]);
    expect([...out].sort()).toEqual([1, 2, 3, 4, 5]);
  });
});
