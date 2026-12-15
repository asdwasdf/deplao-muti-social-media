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
