import {
  isStaleClaim, looksLikeJsonBlocks, planClaim, shouldClaim, shouldFinishSpread, shuffleIds, spreadDailyCap, startOfLocalDay,
  SPREAD_CHILD_STOP_AFTER_FAILURES,
} from '../shared/crm/spread/spreadRules';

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
    const ok = { childActive: true, childHasOpen: false, dailyAttempts: 19, dailyLimit: 20, connected: true };
    expect(shouldClaim(ok)).toBe(true);
    expect(shouldClaim({ ...ok, dailyAttempts: 20 })).toBe(false);
    expect(shouldClaim({ ...ok, dailyAttempts: 25 })).toBe(false);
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

  it('maps the stored daily limit to a claim cap', () => {
    expect(spreadDailyCap(20)).toBe(20);
    expect(spreadDailyCap(0)).toBe(Number.POSITIVE_INFINITY);
    expect(spreadDailyCap(undefined)).toBe(Number.POSITIVE_INFINITY);
    expect(spreadDailyCap('15')).toBe(15);
  });

  it('computes the start of the local day', () => {
    const now = new Date(2026, 11, 18, 15, 42, 7, 123).getTime();
    expect(startOfLocalDay(now)).toBe(new Date(2026, 11, 18, 0, 0, 0, 0).getTime());
    expect(startOfLocalDay(startOfLocalDay(now))).toBe(startOfLocalDay(now));
  });

  it('auto-stops spread children after a few failures', () => {
    expect(SPREAD_CHILD_STOP_AFTER_FAILURES).toBe(5);
  });

  it('detects JSON multi-block templates', () => {
    expect(looksLikeJsonBlocks('[{"type":"text","content":"a"}]')).toBe(true);
    expect(looksLikeJsonBlocks('  {"blocks":[]} ')).toBe(true);
    expect(looksLikeJsonBlocks('Chào {name}')).toBe(false);
    expect(looksLikeJsonBlocks('{name} ơi, chào bạn')).toBe(false);
    expect(looksLikeJsonBlocks('[Khuyến mãi] giảm 50%')).toBe(false);
    expect(looksLikeJsonBlocks('')).toBe(false);
    expect(looksLikeJsonBlocks(null)).toBe(false);
  });
});
