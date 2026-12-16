/** Display helpers for the Auto Comment limit card (pure, no React). */
import type { AutoCommentLimitsDto } from '@/lib/ipc';

export interface AutoCommentQuotaView {
  limits: AutoCommentLimitsDto;
  dayUsed: number;
  dayRemaining: number;
  batchUsed: number;
  batchRemaining: number;
  batchStart: number;
  batchEnd: number;
  remaining: number;
}

const pad = (n: number) => String(n).padStart(2, '0');

function startOfDay(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Local HH:MM. With `ref`, a timestamp at the midnight after `ref`'s day reads as 24:00. */
export function formatHHMM(ts: number, ref?: number): string {
  if (ref !== undefined && ts > ref && startOfDay(ts) === ts && ts - startOfDay(ref) <= 24 * 3600_000 + 3600_000) {
    return '24:00';
  }
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface BatchSegment {
  label: string;
  state: 'past' | 'current' | 'future';
  widthPct: number;
}

export function batchSegments(now: number, batchHours: number): BatchSegment[] {
  const hour = new Date(now).getHours();
  const segs: BatchSegment[] = [];
  for (let h = 0; h < 24; h += batchHours) {
    const end = Math.min(h + batchHours, 24);
    segs.push({
      label: `${pad(h)}:00–${pad(end)}:00`,
      state: hour >= end ? 'past' : hour >= h ? 'current' : 'future',
      widthPct: ((end - h) / 24) * 100,
    });
  }
  return segs;
}

export type LimitTone = 'ok' | 'wait' | 'done' | 'paused';

export function limitStatus(q: AutoCommentQuotaView): { tone: LimitTone; text: string } {
  if (q.limits.dailyLimit === 0) return { tone: 'paused', text: 'Đang tạm dừng (giới hạn ngày = 0)' };
  if (q.limits.batchLimit === 0) return { tone: 'paused', text: 'Đang tạm dừng (mỗi đợt = 0)' };
  if (q.remaining > 0) return { tone: 'ok', text: `Còn ${q.remaining} comment trong đợt này` };
  if (q.dayRemaining <= 0) {
    return { tone: 'done', text: `Đã đủ ${q.limits.dailyLimit} comment hôm nay, chạy tiếp từ 00:00 mai` };
  }
  return { tone: 'wait', text: `Hết đợt này, chạy tiếp lúc ${formatHHMM(q.batchEnd, q.batchStart)}` };
}

/**
 * How many comments one flow wants per batch / per day versus the account's limits.
 * `binding` names the limit the flow will hit first, or null when it fits.
 */
export function flowQuotaFit(
  limits: AutoCommentLimitsDto,
  flow: { schedule_minutes: number; max_posts_per_run: number; comment_count_per_post?: number },
): { runsPerBatch: number; perRun: number; perBatch: number; perDay: number; binding: 'batch' | 'day' | null } {
  const every = Math.max(1, flow.schedule_minutes || 1);
  const perRun = Math.max(0, flow.max_posts_per_run || 0) * Math.max(1, flow.comment_count_per_post || 1);
  const runsPerBatch = Math.max(1, Math.ceil((limits.batchHours * 60) / every));
  const perBatch = runsPerBatch * perRun;
  const perDay = Math.ceil(1440 / every) * perRun;
  const binding = perBatch > limits.batchLimit ? 'batch' : perDay > limits.dailyLimit ? 'day' : null;
  return { runsPerBatch, perRun, perBatch, perDay, binding };
}

/**
 * Schedule that uses a batch's quota (and its share of the daily quota), spread evenly:
 * at most one run per hour, each run commenting on an equal share of the batch's posts.
 */
export function autoSchedule(
  limits: AutoCommentLimitsDto,
  commentsPerPost = 1,
): { max_posts_per_run: number; schedule_minutes: number } {
  // The day's quota is shared evenly by its batches, so a small daily limit is not used up by morning.
  const batchesPerDay = Math.ceil(24 / Math.max(1, limits.batchHours));
  const budget = Math.min(limits.batchLimit, Math.floor(limits.dailyLimit / batchesPerDay));
  const postsPerBatch = Math.max(1, Math.floor(budget / Math.max(1, commentsPerPost)));
  const perRun = Math.ceil(postsPerBatch / Math.max(1, Math.min(postsPerBatch, limits.batchHours)));
  const runs = Math.max(1, Math.floor(postsPerBatch / perRun));
  return {
    max_posts_per_run: perRun,
    schedule_minutes: Math.max(10, Math.ceil((limits.batchHours * 60) / runs)),
  };
}
