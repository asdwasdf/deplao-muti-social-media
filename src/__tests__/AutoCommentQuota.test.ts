import {
  DEFAULT_AUTO_COMMENT_LIMITS,
  batchWindow,
  buildQuota,
  buildQuotaFromCounts,
  fitsQuota,
  limitsSettingKey,
  parseLimits,
  quotaBlockMessage,
  startOfLocalDay,
  sumPostedComments,
  validateLimits,
} from '../services/facebook/autoCommentQuota';

const HOUR = 60 * 60 * 1000;
const day = new Date(2026, 11, 15).getTime();
const at = (h: number, m = 0) => new Date(2026, 11, 15, h, m).getTime();
const rows = (n: number) => [{ comments: JSON.stringify(Array.from({ length: n }, (_, i) => `c${i}`)) }];


describe('limits settings', () => {
  it('uses a per-account settings key', () => {
    expect(limitsSettingKey('acc-1')).toBe('fb_auto_comment_limits_acc-1');
  });

  it('defaults to 20 per 5-hour batch', () => {
    expect(DEFAULT_AUTO_COMMENT_LIMITS).toEqual({ batchHours: 5, batchLimit: 20 });
    expect(parseLimits(null)).toEqual(DEFAULT_AUTO_COMMENT_LIMITS);
    expect(parseLimits('not json')).toEqual(DEFAULT_AUTO_COMMENT_LIMITS);
  });

  it('falls back per field when a stored field is missing or invalid', () => {
    expect(parseLimits('{"batchLimit":10}')).toEqual({ batchHours: 5, batchLimit: 10 });
    expect(parseLimits('{"batchHours":0,"batchLimit":-1}')).toEqual(DEFAULT_AUTO_COMMENT_LIMITS);
    expect(parseLimits('{"batchHours":30}').batchHours).toBe(5);
  });

  it('keeps 0 as a valid "paused" limit and floors fractions', () => {
    expect(parseLimits('{"batchLimit":0}').batchLimit).toBe(0);
    expect(parseLimits('{"batchLimit":7.9}').batchLimit).toBe(7);
  });

  it('rejects invalid limits on save', () => {
    expect(() => validateLimits({ batchHours: 25 })).toThrow('Giới hạn không hợp lệ');
    expect(() => validateLimits({ batchLimit: -1 })).toThrow('Giới hạn không hợp lệ');
    expect(() => validateLimits({ batchLimit: Number.NaN })).toThrow('Giới hạn không hợp lệ');
    expect(validateLimits({ batchHours: 5, batchLimit: 20 })).toEqual({ batchHours: 5, batchLimit: 20 });
    expect(validateLimits({ batchLimit: 12 })).toEqual({ batchHours: 5, batchLimit: 12 });
  });

  it('ignores a stored dailyLimit from before the daily limit was dropped', () => {
    expect(parseLimits('{"dailyLimit":3,"batchHours":2,"batchLimit":7}')).toEqual({ batchHours: 2, batchLimit: 7 });
  });

  it('ignores and does not store dailyLimit from an old renderer', () => {
    const v = validateLimits({ dailyLimit: 5, batchLimit: 9 } as any);
    expect(v).toEqual({ batchHours: 5, batchLimit: 9 });
    expect('dailyLimit' in v).toBe(false);
  });
});

describe('time windows', () => {
  it('starts the day at local midnight', () => {
    expect(startOfLocalDay(at(23, 59))).toBe(day);
    expect(new Date(2026, 11, 14, 23, 59).getTime()).toBeLessThan(startOfLocalDay(at(0, 1)));
  });

  it('splits the day into fixed batches from midnight', () => {
    expect(batchWindow(at(4, 59), 5)).toEqual({ start: day, end: day + 5 * HOUR });
    expect(batchWindow(at(5, 0), 5).start).toBe(day + 5 * HOUR);
  });

  it('caps the last batch at the next midnight', () => {
    expect(batchWindow(at(21), 5)).toEqual({ start: day + 20 * HOUR, end: day + 24 * HOUR });
  });
});

describe('usage and quota', () => {
  it('counts posted comments from JSON text or arrays, ignoring bad rows', () => {
    expect(sumPostedComments([{ comments: '["a","b"]' }, { comments: ['c'] }, { comments: 'bad' }, { comments: null }])).toBe(3);
  });

  it('remaining equals the batch remainder', () => {
    const q = buildQuota({ batchHours: 5, batchLimit: 20 }, rows(5), { start: at(10), end: at(15) });
    expect(q).toMatchObject({ batchUsed: 5, batchRemaining: 15, remaining: 15 });
    expect(q).not.toHaveProperty('dayUsed');
    expect(q).not.toHaveProperty('dayRemaining');
  });

  it('reports zero usage for an account with no logs', () => {
    const q = buildQuota(DEFAULT_AUTO_COMMENT_LIMITS, [], { start: day, end: at(5) });
    expect(q).toMatchObject({ batchUsed: 0, remaining: 20 });
  });

  it('blocks everything when the batch limit is 0', () => {
    const q = buildQuota({ batchHours: 5, batchLimit: 0 }, [], { start: day, end: at(5) });
    expect(q.remaining).toBe(0);
    expect(quotaBlockMessage(q)).toBe('Đã đạt giới hạn đợt (0/0), đợt sau lúc 05:00');
  });

  it('does not attempt a post needing more comments than remain', () => {
    const q = buildQuota(DEFAULT_AUTO_COMMENT_LIMITS, rows(19), { start: day, end: at(5) });
    expect(fitsQuota(q, 1)).toBe(true);
    expect(fitsQuota(q, 2)).toBe(false);
  });

  it('explains a batch cap with the next batch time', () => {
    const q = buildQuota(DEFAULT_AUTO_COMMENT_LIMITS, rows(20), { start: day, end: at(5) });
    expect(quotaBlockMessage(q)).toBe('Đã đạt giới hạn đợt (20/20), đợt sau lúc 05:00');
  });

  it('counts from plain numbers too', () => {
    const q = buildQuotaFromCounts(DEFAULT_AUTO_COMMENT_LIMITS, 20, { start: at(20), end: day + 24 * HOUR });
    expect(q.remaining).toBe(0);
    expect(quotaBlockMessage(q)).toContain('giới hạn đợt (20/20)');
    expect(quotaBlockMessage(q)).toContain('00:00');
  });
});
