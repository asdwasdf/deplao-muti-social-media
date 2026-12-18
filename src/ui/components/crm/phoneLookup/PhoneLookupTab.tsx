import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ipc from '@/lib/ipc';
import { cn } from '@/lib/cn';
import { useAccountStore } from '@/store/accounts/accountStore';
import { useAppStore } from '@/store/app/appStore';
import { Badge, Button, Checkbox, EmptyState, Input, NumberInput } from '@/components/ui';
import { PlusIcon, SearchIcon } from '@/components/common/icons';
import { CHANNEL } from '@/lib/channels/channelHelper';
import { readPhoneSheet, jobExportRows, downloadXlsx } from '@/lib/crm/zaloPhoneLookupFile';
import {
  DEFAULT_DAILY_CAP, MIN_DELAY_SEC, type PhoneLookupAccountState, type PhoneLookupJobSummary,
} from '../../../../shared/crm/phoneLookupRules';
import { tr } from '../../../../shared/i18n';

interface PickedFile {
  fileName: string;
  headers: string[];
  rows: unknown[][];
  phoneCol: number;
  phoneCount: number;
}

const STATUS = {
  active: { label: () => tr('Đang chạy'), v: 'success' as const },
  paused: { label: () => tr('Tạm dừng'), v: 'warning' as const },
  done: { label: () => tr('Hoàn thành'), v: 'primary' as const },
};

/**
 * CRM "Tra SĐT" tab: numbers from an Excel file looked up little by little, in the background, on several Zalo accounts
 * (each at most one number every few minutes and N a day). Results go into the CRM of the account that found each person
 * and can be exported back to Excel next to the original columns.
 */
export default function PhoneLookupTab() {
  const allAccounts = useAccountStore(s => s.accounts);
  const zaloAccounts = useMemo(() => allAccounts.filter(a => a.channel === CHANNEL.ZALO), [allAccounts]);
  const accountName = useCallback(
    (id: string) => { const a = allAccounts.find(x => x.zalo_id === id); return a?.full_name || a?.display_name || id; },
    [allAccounts],
  );
  const showNotification = useAppStore(s => s.showNotification);

  const [jobs, setJobs] = useState<PhoneLookupJobSummary[]>([]);
  const [states, setStates] = useState<Record<string, PhoneLookupAccountState>>({});
  const [showCreate, setShowCreate] = useState(false);

  // ── Create form ──────────────────────────────────────────────────────────
  const [file, setFile] = useState<PickedFile | null>(null);
  const [name, setName] = useState('');
  const [accountIds, setAccountIds] = useState<string[]>([]);
  const [dailyCap, setDailyCap] = useState(String(DEFAULT_DAILY_CAP));
  const [delaySec, setDelaySec] = useState(String(MIN_DELAY_SEC));
  const [creating, setCreating] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);

  const load = useCallback(async () => {
    const res = await ipc.crm?.phoneLookup?.list?.();
    if (res?.success) setJobs(res.data || []);
    const ids = zaloAccounts.map(a => a.zalo_id);
    if (ids.length) {
      const st = await ipc.crm?.phoneLookup?.accountStates?.({ zaloIds: ids });
      if (st?.success) setStates(Object.fromEntries((st.data || []).map(s => [s.zaloId, s])));
    }
  }, [zaloAccounts]);

  useEffect(() => { void load(); }, [load]);

  // Progress pushed by the runner (throttled), plus a slow refresh for the per-account counters
  useEffect(() => {
    let pending: ReturnType<typeof setTimeout> | null = null;
    const off = ipc.crm?.phoneLookup?.onChanged?.(() => {
      if (pending) return;
      pending = setTimeout(() => { pending = null; void load(); }, 1000);
    });
    const timer = setInterval(() => { void load(); }, 30_000);
    return () => { off?.(); clearInterval(timer); if (pending) clearTimeout(pending); };
  }, [load]);

  const openCreate = () => {
    setFile(null);
    setName('');
    setAccountIds(zaloAccounts.filter(a => a.isConnected !== false).map(a => a.zalo_id));
    setShowCreate(true);
  };

  const pickFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      const XLSX = await import('xlsx');
      const sheet = readPhoneSheet(XLSX, await f.arrayBuffer());
      setFile({ fileName: f.name, headers: sheet.headers, rows: sheet.rows as unknown[][], phoneCol: sheet.phoneCol, phoneCount: sheet.phones.length });
      if (!name) setName(f.name.replace(/\.[^.]+$/, ''));
    } catch (err: any) {
      showNotification(tr('Không đọc được file: {{v1}}', { v1: err?.message || tr('Không rõ') }), 'error');
    }
  };

  const cap = Math.max(1, Number(dailyCap) || DEFAULT_DAILY_CAP);
  const delay = Math.max(MIN_DELAY_SEC, Number(delaySec) || MIN_DELAY_SEC);
  const estimateDays = file && accountIds.length ? Math.ceil(file.phoneCount / (accountIds.length * cap)) : 0;

  const create = async () => {
    if (!file || accountIds.length === 0) return;
    setCreating(true);
    try {
      const res = await ipc.crm?.phoneLookup?.create?.({
        name, accountIds, dailyCap: cap, delaySec: delay, headers: file.headers, phoneCol: file.phoneCol, rows: file.rows,
      });
      if (!res?.success) { showNotification(res?.error || tr('Không tạo được job'), 'error'); return; }
      showNotification(tr('Đã bắt đầu tra {{count}} số trong nền', { count: file.phoneCount }), 'success');
      setShowCreate(false);
      void load();
    } finally {
      setCreating(false);
    }
  };

  const act = async (fn: () => Promise<{ success: boolean; error?: string } | undefined> | undefined) => {
    const res = await fn();
    if (res && !res.success) showNotification(res.error || tr('Lỗi'), 'error');
    void load();
  };

  const exportJob = async (job: PhoneLookupJobSummary) => {
    const res = await ipc.crm?.phoneLookup?.export?.({ id: job.id });
    if (!res?.success || !res.data) { showNotification(res?.error || tr('Không xuất được'), 'error'); return; }
    const XLSX = await import('xlsx');
    const safe = job.name.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'tra_cuu';
    downloadXlsx(XLSX, jobExportRows(res.data, accountName), tr('Tra cứu Zalo'), `${safe}_${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const accountLine = (id: string, jobCap: number) => {
    const s = states[id];
    const used = s?.usedToday ?? 0;
    const benched = s && s.benchedUntil > Date.now();
    return (
      <span key={id} className={cn('inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-11',
        !s?.connected || benched || used >= jobCap ? 'border-red-500/30 text-red-400' : 'border-border text-muted-foreground')}>
        {accountName(id)} · {!s?.connected ? tr('mất kết nối')
          : benched ? tr('lỗi liên tục, nghỉ tới mai')
          : used >= jobCap ? tr('hết lượt hôm nay ({{used}}/{{cap}})', { used, cap: jobCap })
          : `${used}/${jobCap}`}
      </span>
    );
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">{tr('Tra SĐT chạy nền')}</h2>
          <p className="text-xs text-muted-foreground">
            {tr('Chia số cho nhiều tài khoản Zalo, mỗi tài khoản tra dần tối đa ~30 số/giờ và theo giới hạn mỗi ngày. Mỗi khách được lưu vào CRM của tài khoản đã tìm ra (UID Zalo khác nhau giữa các tài khoản).')}
          </p>
        </div>
        <Button size="sm" leftIcon={<PlusIcon className="h-4 w-4" />} onClick={openCreate} disabled={zaloAccounts.length === 0}>
          {tr('Tạo job tra SĐT')}
        </Button>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto bg-background p-5">
        {showCreate && (
          <div className="space-y-3 rounded-xl border border-primary/40 bg-card p-4 shadow-card">
            <div className="flex items-center gap-2">
              <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={pickFile} />
              <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>{tr('Chọn file Excel / CSV')}</Button>
              {file && (
                <span className="truncate text-xs text-muted-foreground">
                  {tr('{{file}}: {{rows}} dòng, {{phones}} SĐT (cột "{{col}}")', {
                    file: file.fileName, rows: file.rows.length, phones: file.phoneCount, col: file.headers[file.phoneCol],
                  })}
                </span>
              )}
            </div>
            <div>
              <label className="mb-1 block text-xs text-muted-foreground">{tr('Tên job')}</label>
              <Input value={name} onChange={e => setName(e.target.value)} placeholder={tr('VD: Khách hội chợ tháng 12')} />
            </div>
            <div>
              <label className="mb-1 block text-xs text-muted-foreground">{tr('Tài khoản Zalo dùng để tra')}</label>
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-xl border border-border p-2">
                {zaloAccounts.map(a => (
                  <div key={a.zalo_id} className="flex items-center justify-between gap-2">
                    <Checkbox
                      checked={accountIds.includes(a.zalo_id)}
                      onCheckedChange={on => setAccountIds(prev => on ? [...prev, a.zalo_id] : prev.filter(x => x !== a.zalo_id))}
                      label={a.full_name || a.display_name || a.zalo_id}
                      disabled={a.isConnected === false}
                      description={a.isConnected === false ? tr('Mất kết nối') : undefined}
                    />
                    <span className="text-11 text-muted-foreground">{tr('Hôm nay đã tra {{v1}}', { v1: states[a.zalo_id]?.usedToday ?? 0 })}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs text-muted-foreground">{tr('Tối đa mỗi tài khoản / ngày')}</label>
                <NumberInput value={dailyCap} onChange={setDailyCap} maxDigits={4} />
              </div>
              <div>
                <label className="mb-1 block text-xs text-muted-foreground">{tr('Cách nhau ít nhất (giây, tối thiểu {{v1}})', { v1: MIN_DELAY_SEC })}</label>
                <NumberInput value={delaySec} onChange={setDelaySec} maxDigits={5} />
              </div>
            </div>
            {file && accountIds.length > 0 && (
              <p className="text-xs text-muted-foreground">
                {tr('{{phones}} số ÷ {{accounts}} tài khoản × {{cap}} số/ngày ≈ {{days}} ngày. Số đã có trong CRM không tốn lượt.', {
                  phones: file.phoneCount, accounts: accountIds.length, cap, days: estimateDays,
                })}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setShowCreate(false)} disabled={creating}>{tr('Hủy')}</Button>
              <Button size="sm" onClick={create} disabled={creating || !file || file.phoneCount === 0 || accountIds.length === 0}>
                {creating ? tr('Đang tạo...') : tr('Bắt đầu tra')}
              </Button>
            </div>
          </div>
        )}

        {jobs.length === 0 && !showCreate && (
          <EmptyState icon={<SearchIcon className="h-6 w-6" />} title={tr('Chưa có job tra SĐT nào')}
            description={tr('Tải file Excel số điện thoại lên, app sẽ tra dần trên các tài khoản Zalo bạn chọn và cho xuất kết quả ra Excel.')} />
        )}

        {jobs.map(job => {
          const c = job.counts;
          const total = c.pending + c.found + c.saved + c.not_found + c.error;
          const done = total - c.pending;
          const st = STATUS[job.status];
          return (
            <div key={job.id} className="space-y-2 rounded-xl border border-border bg-card p-4 shadow-card">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-13 font-medium text-foreground">{job.name}</p>
                  <p className="text-11 text-muted-foreground">
                    {tr('{{rows}} dòng · {{cap}} số/tài khoản/ngày · cách nhau ≥{{delay}} giây', { rows: job.rows, cap: job.dailyCap, delay: job.delaySec })}
                  </p>
                </div>
                <Badge size="sm" variant={st.v} dot>{st.label()}</Badge>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full bg-green-500 transition-[width] duration-200" style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>{tr('Đã tra {{done}}/{{total}}', { done, total })}</span>
                <span className="text-green-400">{tr('Tìm thấy {{v1}}', { v1: c.found })}</span>
                <span>{tr('Có sẵn CRM {{v1}}', { v1: c.saved })}</span>
                <span>{tr('Không có Zalo / ẩn {{v1}}', { v1: c.not_found })}</span>
                {c.error > 0 && <span className="text-red-400">{tr('Lỗi {{v1}}', { v1: c.error })}</span>}
                {c.invalid > 0 && <span>{tr('SĐT không hợp lệ {{v1}}', { v1: c.invalid })}</span>}
              </div>
              {job.status === 'active' && (
                <div className="flex flex-wrap gap-1.5">{job.accountIds.map(id => accountLine(id, job.dailyCap))}</div>
              )}
              <div className="flex flex-wrap gap-2 pt-1">
                {job.status === 'active' && (
                  <Button variant="secondary" size="sm" onClick={() => act(() => ipc.crm?.phoneLookup?.update?.({ id: job.id, status: 'paused' }))}>{tr('Tạm dừng')}</Button>
                )}
                {job.status === 'paused' && (
                  <Button variant="secondary" size="sm" onClick={() => act(() => ipc.crm?.phoneLookup?.update?.({ id: job.id, status: 'active' }))}>{tr('Tiếp tục')}</Button>
                )}
                <Button variant="secondary" size="sm" onClick={() => exportJob(job)}>{tr('Xuất Excel')}</Button>
                {c.error > 0 && (
                  <Button variant="secondary" size="sm" onClick={() => act(() => ipc.crm?.phoneLookup?.retryErrors?.({ id: job.id }))}>{tr('Tra lại số lỗi')}</Button>
                )}
                {confirmDelete === job.id ? (
                  <>
                    <Button variant="destructive" size="sm" onClick={() => { setConfirmDelete(null); void act(() => ipc.crm?.phoneLookup?.delete?.({ id: job.id })); }}>
                      {tr('Xoá job (khách đã lưu vào CRM vẫn giữ)')}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(null)}>{tr('Không')}</Button>
                  </>
                ) : (
                  <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(job.id)}>{tr('Xoá')}</Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
