/**
 * Auto Comment quota: per Facebook account, a daily limit and a per-batch limit.
 * Batches are fixed windows of `batchHours` starting at local midnight; unused
 * batch quota does not carry over. Pure functions only (tested in isolation).
 */

export interface AutoCommentLimits {
  dailyLimit: number;
  batchHours: number;
  batchLimit: number;
}

export const DEFAULT_AUTO_COMMENT_LIMITS: AutoCommentLimits = { dailyLimit: 100, batchHours: 5, batchLimit: 20 };

export interface AutoCommentQuota {
  limits: AutoCommentLimits;
  dayUsed: number;
  dayRemaining: number;
  batchUsed: number;
  batchRemaining: number;
  batchStart: number;
  batchEnd: number;
  /** min(dayRemaining, batchRemaining): comments that may still be posted now. */
  remaining: number;
}

type LogRow = { comments: string | string[] | null };

const INVALID = 'Giới hạn không hợp lệ';

export function limitsSettingKey(accountId: string): string {
  return `fb_auto_comment_limits_${accountId}`;
}

function asLimit(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
}

function asHours(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 24 ? v : null;
}

/** Stored settings → limits. Each missing/invalid field falls back to its default on its own. */
export function parseLimits(raw: string | null | undefined): AutoCommentLimits {
  let obj: any = {};
  try { obj = raw ? JSON.parse(raw) : {}; } catch { obj = {}; }
  if (!obj || typeof obj !== 'object') obj = {};
  const d = DEFAULT_AUTO_COMMENT_LIMITS;
  return {
    dailyLimit: asLimit(obj.dailyLimit) ?? d.dailyLimit,
    batchHours: asHours(obj.batchHours) ?? d.batchHours,
    batchLimit: asLimit(obj.batchLimit) ?? d.batchLimit,
  };
}

/** User input → limits to store. Throws on any provided invalid field; missing fields take defaults. */
export function validateLimits(input: Partial<AutoCommentLimits>): AutoCommentLimits {
  const d = DEFAULT_AUTO_COMMENT_LIMITS;
  const pick = (key: keyof AutoCommentLimits, check: (v: unknown) => number | null): number => {
    if (input[key] === undefined) return d[key];
    const v = check(input[key]);
    if (v === null) throw new Error(INVALID);
    return v;
  };
  return {
    dailyLimit: pick('dailyLimit', asLimit),
    batchHours: pick('batchHours', asHours),
    batchLimit: pick('batchLimit', asLimit),
  };
}

export function startOfLocalDay(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function batchWindow(now: number, batchHours: number): { start: number; end: number } {
  const dayStart = startOfLocalDay(now);
  const d = new Date(dayStart);
  const nextDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  const hour = new Date(now).getHours();
  const startHour = Math.floor(hour / batchHours) * batchHours;
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), startHour).getTime();
  const end = Math.min(new Date(d.getFullYear(), d.getMonth(), d.getDate(), startHour + batchHours).getTime(), nextDay);
  return { start, end };
}

export function sumPostedComments(rows: LogRow[]): number {
  let total = 0;
  for (const row of rows) {
    let list: unknown = row.comments;
    if (typeof list === 'string') {
      try { list = JSON.parse(list); } catch { list = null; }
    }
    if (Array.isArray(list)) total += list.length;
  }
  return total;
}

export function buildQuota(
  limits: AutoCommentLimits,
  dayRows: LogRow[],
  batchRows: LogRow[],
  window: { start: number; end: number },
): AutoCommentQuota {
  return buildQuotaFromCounts(limits, sumPostedComments(dayRows), sumPostedComments(batchRows), window);
}

/** Comments posted on each post by a flow: configured count capped by non-empty templates, at least 1. */
export function commentsPerPost(config: { comments: string[]; comment_count_per_post?: number | null }): number {
  const available = (config.comments || []).filter((text) => typeof text === 'string' && text.trim().length > 0).length;
  const configured = config.comment_count_per_post;
  const wanted = Number.isFinite(configured) && (configured ?? 0) > 0 ? Math.floor(configured as number) : available;
  return Math.max(1, Math.min(available, wanted));
}

export function buildQuotaFromCounts(
  limits: AutoCommentLimits,
  dayUsed: number,
  batchUsed: number,
  window: { start: number; end: number },
): AutoCommentQuota {
  const dayRemaining = Math.max(0, limits.dailyLimit - dayUsed);
  const batchRemaining = Math.max(0, limits.batchLimit - batchUsed);
  return {
    limits,
    dayUsed,
    dayRemaining,
    batchUsed,
    batchRemaining,
    batchStart: window.start,
    batchEnd: window.end,
    remaining: Math.min(dayRemaining, batchRemaining),
  };
}

export function fitsQuota(q: AutoCommentQuota, needed: number): boolean {
  return needed <= q.remaining;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function quotaBlockMessage(q: AutoCommentQuota): string {
  if (q.dayRemaining <= q.batchRemaining) {
    return `Đã đạt giới hạn ngày (${q.dayUsed}/${q.limits.dailyLimit})`;
  }
  return `Đã đạt giới hạn đợt (${q.batchUsed}/${q.limits.batchLimit}), đợt sau lúc ${hhmm(q.batchEnd)}`;
}
