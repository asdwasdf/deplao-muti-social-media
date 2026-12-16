/**
 * Daily + per-batch comment limits for one Facebook account (Auto Comment screen).
 * Shows today's and the current batch's usage, a timeline of the day's batches,
 * and lets the user edit the three limits.
 */
import React, { useCallback, useEffect, useState } from 'react';
import ipc, { type AutoCommentLimitsDto } from '@/lib/ipc';
import { batchSegments, formatHHMM, limitStatus, type AutoCommentQuotaView, type LimitTone } from './limitView';

const TONE: Record<LimitTone, { pill: string; dot: string; bar: string }> = {
  ok: { pill: 'bg-emerald-50 text-emerald-700 ring-emerald-200', dot: 'bg-emerald-500', bar: 'bg-[#2563EB]' },
  wait: { pill: 'bg-amber-50 text-amber-700 ring-amber-200', dot: 'bg-amber-500', bar: 'bg-amber-500' },
  done: { pill: 'bg-rose-50 text-rose-700 ring-rose-200', dot: 'bg-rose-500', bar: 'bg-rose-500' },
  paused: { pill: 'bg-slate-100 text-slate-600 ring-slate-200', dot: 'bg-slate-400', bar: 'bg-slate-400' },
};

function Meter({ label, sub, used, limit, barCls }: { label: string; sub?: string; used: number; limit: number; barCls: string }) {
  const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 100;
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 mb-1.5">
        <div className="text-xs font-medium text-[#64748B] truncate">
          {label}{sub && <span className="ml-1 text-[#94A3B8] font-normal">{sub}</span>}
        </div>
        <div className="text-sm tabular-nums text-[#0F172A]">
          <span className="font-semibold">{used}</span>
          <span className="text-[#94A3B8]">/{limit}</span>
        </div>
      </div>
      <div className="h-2 rounded-full bg-[#F1F5F9] overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={limit} aria-valuenow={used} aria-label={label}>
        <div className={`h-full rounded-full transition-[width] duration-500 ${barCls}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function NumberField({ label, hint, value, min, max, onChange }: {
  label: string; hint: string; value: string; min: number; max?: number; onChange: (v: string) => void;
}) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-[#334155] mb-1">{label}</span>
      <input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-10 w-full px-3 rounded-lg border border-[#E2E8F0] bg-white text-sm tabular-nums text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
      />
      <span className="block text-[11px] text-[#94A3B8] mt-1">{hint}</span>
    </label>
  );
}

export default function CommentLimitCard({ accountId, refreshSignal, onQuota, onLimitsSaved }: {
  accountId: string;
  refreshSignal?: unknown;
  /** Latest quota, so flow cards can check their schedule against the limits. */
  onQuota?: (quota: AutoCommentQuotaView | null) => void;
  /** Called after the user saves new limits, so flows can be re-planned against them. */
  onLimitsSaved?: (limits: AutoCommentLimitsDto) => void | Promise<void>;
}) {
  const [quota, setQuota] = useState<AutoCommentQuotaView | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ dailyLimit: '', batchLimit: '', batchHours: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!accountId) return;
    try {
      const r = await ipc.autoComment.getQuota({ accountId });
      if (r?.success && r.quota) setQuota(r.quota);
    } catch { /* keep last known quota */ }
  }, [accountId]);

  useEffect(() => {
    setQuota(null);
    setEditing(false);
    setError(null);
    refresh();
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => { refresh(); }, [refreshSignal, refresh]);

  useEffect(() => { onQuota?.(quota); }, [quota, onQuota]);

  const startEdit = () => {
    if (!quota) return;
    setDraft({
      dailyLimit: String(quota.limits.dailyLimit),
      batchLimit: String(quota.limits.batchLimit),
      batchHours: String(quota.limits.batchHours),
    });
    setError(null);
    setEditing(true);
  };

  const save = async () => {
    const limits: Partial<AutoCommentLimitsDto> = {
      dailyLimit: Number(draft.dailyLimit),
      batchLimit: Number(draft.batchLimit),
      batchHours: Number(draft.batchHours),
    };
    if (Object.values(draft).some((v) => v.trim() === '')) {
      setError('Nhập đủ 3 ô');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const r = await ipc.autoComment.setLimits({ accountId, limits });
      if (!r?.success) {
        setError(r?.error || 'Không lưu được giới hạn');
        return;
      }
      setEditing(false);
      await refresh();
      if (r.limits) await onLimitsSaved?.(r.limits);
    } catch (err: any) {
      setError(err?.message || 'Không lưu được giới hạn');
    } finally {
      setSaving(false);
    }
  };

  if (!accountId) return null;

  if (!quota) {
    return (
      <div className="mb-6 bg-white rounded-xl border border-[#E2E8F0] p-5 animate-pulse">
        <div className="h-4 w-40 rounded bg-[#F1F5F9] mb-4" />
        <div className="grid grid-cols-2 gap-6"><div className="h-8 rounded bg-[#F1F5F9]" /><div className="h-8 rounded bg-[#F1F5F9]" /></div>
      </div>
    );
  }

  const status = limitStatus(quota);
  const tone = TONE[status.tone];
  const now = Date.now();
  const segments = batchSegments(now, quota.limits.batchHours);
  const batchLabel = `${formatHHMM(quota.batchStart)}–${formatHHMM(quota.batchEnd, quota.batchStart)}`;
  const nowPct = ((now - new Date(new Date(now).setHours(0, 0, 0, 0)).getTime()) / 86_400_000) * 100;

  return (
    <section className="mb-6 bg-white rounded-xl border border-[#E2E8F0] p-5" aria-label="Giới hạn comment">
      <header className="flex items-center gap-3 flex-wrap mb-4">
        <h2 className="text-base font-semibold text-[#0F172A]">Giới hạn comment</h2>
        <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ring-1 ${tone.pill}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${tone.dot}`} />
          {status.text}
        </span>
        {!editing && (
          <button
            onClick={startEdit}
            className="ml-auto h-8 px-3 rounded-lg border border-[#E2E8F0] text-[#334155] text-xs font-medium hover:bg-[#F8FAFC] transition-colors"
          >
            Chỉnh giới hạn
          </button>
        )}
      </header>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4">
        <Meter label="Hôm nay" used={quota.dayUsed} limit={quota.limits.dailyLimit} barCls={quota.dayRemaining === 0 ? TONE.done.bar : TONE.ok.bar} />
        <Meter label="Đợt này" sub={batchLabel} used={quota.batchUsed} limit={quota.limits.batchLimit} barCls={quota.batchRemaining === 0 ? TONE.wait.bar : TONE.ok.bar} />
      </div>

      {/* Day timeline: one block per batch, current batch highlighted, "now" marker. */}
      <div className="mt-5">
        <div className="relative flex h-7 rounded-lg overflow-hidden ring-1 ring-[#E2E8F0]">
          {segments.map((s) => (
            <div
              key={s.label}
              style={{ width: `${s.widthPct}%` }}
              className={`flex items-center justify-center text-[11px] tabular-nums border-r border-white last:border-r-0 ${
                s.state === 'current'
                  ? 'bg-[#DBEAFE] text-[#1D4ED8] font-semibold'
                  : s.state === 'past'
                    ? 'bg-[#F8FAFC] text-[#CBD5E1]'
                    : 'bg-[#F1F5F9] text-[#64748B]'
              }`}
            >
              <span className="truncate px-1">{s.label}</span>
            </div>
          ))}
          {/* "Now" marker: notches on the top and bottom edges so it never covers the batch label. */}
          <div className="absolute top-0 w-0.5 h-1.5 bg-[#2563EB] rounded-b" style={{ left: `${nowPct}%` }} aria-hidden />
          <div className="absolute bottom-0 w-0.5 h-1.5 bg-[#2563EB] rounded-t" style={{ left: `${nowPct}%` }} aria-hidden />
        </div>
        <p className="text-xs text-[#64748B] mt-2">
          Mỗi đợt tối đa {quota.limits.batchLimit} comment, cứ {quota.limits.batchHours} tiếng một đợt từ 00:00; đợt chưa dùng hết không cộng dồn.
        </p>
      </div>

      {editing && (
        <div className="mt-5 pt-5 border-t border-[#F1F5F9]">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <NumberField label="Giới hạn ngày" hint="0 = tạm dừng tài khoản" value={draft.dailyLimit} min={0}
              onChange={(v) => setDraft((d) => ({ ...d, dailyLimit: v }))} />
            <NumberField label="Tối đa mỗi đợt" hint="comment trong một đợt" value={draft.batchLimit} min={0}
              onChange={(v) => setDraft((d) => ({ ...d, batchLimit: v }))} />
            <NumberField label="Độ dài mỗi đợt (giờ)" hint="1 – 24 tiếng" value={draft.batchHours} min={1} max={24}
              onChange={(v) => setDraft((d) => ({ ...d, batchHours: v }))} />
          </div>
          {error && <p className="mt-3 text-xs text-rose-600" role="alert">{error}</p>}
          <div className="mt-4 flex justify-end gap-2">
            <button
              onClick={() => { setEditing(false); setError(null); }}
              className="h-9 px-4 rounded-lg text-sm font-medium text-[#64748B] hover:bg-[#F8FAFC]"
            >
              Huỷ
            </button>
            <button
              onClick={save}
              disabled={saving}
              className="h-9 px-4 rounded-lg bg-[#2563EB] text-white text-sm font-medium hover:bg-[#1D4ED8] transition-colors disabled:opacity-60"
            >
              {saving ? 'Đang lưu…' : 'Lưu giới hạn'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
