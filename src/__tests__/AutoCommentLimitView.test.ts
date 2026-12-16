import { autoSchedule, batchSegments, flowQuotaFit, formatHHMM, limitStatus } from '../ui/features/autocomment/limitView';

const at = (h: number, m = 0) => new Date(2026, 11, 15, h, m).getTime();
const quota = (over: Partial<any> = {}) => ({
  limits: { batchHours: 5, batchLimit: 20 },
  batchUsed: 0, batchRemaining: 20,
  batchStart: at(10), batchEnd: at(15), remaining: 20,
  ...over,
});

describe('formatHHMM', () => {
  it('zero-pads local hours and minutes', () => {
    expect(formatHHMM(at(5, 7))).toBe('05:07');
  });

  it('shows the end of day as 24:00', () => {
    expect(formatHHMM(new Date(2026, 11, 16).getTime(), at(20))).toBe('24:00');
  });
});

describe('batchSegments', () => {
  it('splits the day into fixed batches and marks the current one', () => {
    const segs = batchSegments(at(11), 5);
    expect(segs.map((s) => s.label)).toEqual(['00:00–05:00', '05:00–10:00', '10:00–15:00', '15:00–20:00', '20:00–24:00']);
    expect(segs.map((s) => s.state)).toEqual(['past', 'past', 'current', 'future', 'future']);
  });

  it('gives the shorter last batch a proportionally smaller width', () => {
    const segs = batchSegments(at(1), 5);
    expect(segs[0].widthPct).toBeCloseTo((5 / 24) * 100);
    expect(segs[4].widthPct).toBeCloseTo((4 / 24) * 100);
  });
});

describe('limitStatus', () => {
  it('is active while quota remains', () => {
    expect(limitStatus(quota({ remaining: 12 }))).toEqual({ tone: 'ok', text: 'Còn 12 comment trong đợt này' });
  });

  it('is paused when the batch limit is 0', () => {
    expect(limitStatus(quota({ limits: { batchHours: 5, batchLimit: 0 }, batchRemaining: 0, remaining: 0 })))
      .toEqual({ tone: 'paused', text: 'Đang tạm dừng (mỗi đợt = 0)' });
  });

  it('waits for the next batch when the batch is used up', () => {
    expect(limitStatus(quota({ batchUsed: 20, batchRemaining: 0, remaining: 0 })))
      .toEqual({ tone: 'wait', text: 'Hết đợt này, chạy tiếp lúc 15:00' });
  });
});

describe('flowQuotaFit', () => {
  const limits = { batchHours: 5, batchLimit: 20 };

  it('flags the batch limit when hourly runs of 10 posts exceed 20 per batch', () => {
    expect(flowQuotaFit(limits, { schedule_minutes: 60, max_posts_per_run: 10 }))
      .toEqual({ runsPerBatch: 5, perRun: 10, perBatch: 50, binding: 'batch' });
  });

  it('multiplies by comments per post', () => {
    expect(flowQuotaFit(limits, { schedule_minutes: 300, max_posts_per_run: 5, comment_count_per_post: 2 }).perRun).toBe(10);
  });

  it('fits when one run per batch stays under the limit', () => {
    expect(flowQuotaFit(limits, { schedule_minutes: 300, max_posts_per_run: 10 }).binding).toBeNull();
  });
});

describe('autoSchedule', () => {
  it('spreads 20 comments per 5h batch as 4 posts every hour', () => {
    expect(autoSchedule({ batchHours: 5, batchLimit: 20 })).toEqual({ max_posts_per_run: 4, schedule_minutes: 60 });
  });

  it('uses the full batch limit at 1 comment per post', () => {
    const plan = autoSchedule({ batchHours: 5, batchLimit: 20 });
    const fit = flowQuotaFit({ batchHours: 5, batchLimit: 20 }, plan);
    expect(fit.perBatch).toBe(20);
  });

  it('counts comments per post against the batch', () => {
    expect(autoSchedule({ batchHours: 5, batchLimit: 20 }, 2)).toEqual({ max_posts_per_run: 2, schedule_minutes: 60 });
  });

  it('runs fewer times when the batch has fewer posts than hours', () => {
    expect(autoSchedule({ batchHours: 6, batchLimit: 3 })).toEqual({ max_posts_per_run: 1, schedule_minutes: 120 });
  });

  it('always fits the limits it was built from', () => {
    const cases: Array<[number, number, number]> = [[20, 5, 1], [20, 5, 3], [7, 4, 1], [50, 2, 2], [1, 24, 1], [20, 3, 2]];
    for (const [batchLimit, batchHours, cpp] of cases) {
      const limits = { batchHours, batchLimit };
      const fit = flowQuotaFit(limits, { ...autoSchedule(limits, cpp), comment_count_per_post: cpp });
      expect(fit.binding).toBeNull();
    }
  });
});
