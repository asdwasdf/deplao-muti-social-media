import { toLocalMediaUrl } from '@/lib/media/localMedia';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ipc, { type SpreadDetailDto } from '@/lib/ipc';
import { useAccountStore } from '@/store/accounts/accountStore';
import { useAppStore } from '@/store/app/appStore';
import { showConfirm } from '@/components/common/ConfirmDialog';
import { Badge, Button, DropdownMenu, DropdownMenuItem, Select } from '@/components/ui';
import { PauseIcon, PlayIcon, PlusIcon } from '@/components/common/icons';
import { CampaignProgressBar } from '@/components/crm/campaigns/CampaignParts';
import type { SpreadTarget } from '../../../../models/spread';
import { tr } from '../../../../shared/i18n';
import { trx } from '@/lib/i18n/trx';
import { supportsSpread } from './spreadAccounts';
import SpreadEditMessageModal from './SpreadEditMessageModal';
import SpreadEditSettingsModal from './SpreadEditSettingsModal';

type StatusFilter = 'all' | 'pending' | 'sent' | 'failed' | 'skipped' | 'opted_out';

const isOptedOutRow = (t: SpreadTarget) =>
  t.status === 'opted_out' || (t.status === 'skipped' && /từ chối|opt-?out/i.test(t.error || ''));

const PAGE = 100;

export default function SpreadDetail({ spreadId, onChanged }: { spreadId: number; onChanged: () => void }) {
  const accounts = useAccountStore(s => s.accounts);
  const showNotification = useAppStore(s => s.showNotification);
  const [detail, setDetail] = useState<SpreadDetailDto | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [senderFilter, setSenderFilter] = useState('all');
  const [visible, setVisible] = useState(PAGE);
  const [editingMessage, setEditingMessage] = useState(false);
  const [editingSettings, setEditingSettings] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    const res = await ipc.crm?.spread?.getDetail?.({ id: spreadId });
    if (res?.success && res.data) setDetail(res.data);
  }, [spreadId]);

  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { void load(); }, 600);
  }, [load]);

  useEffect(() => { setDetail(null); setStatusFilter('all'); setSenderFilter('all'); setVisible(PAGE); void load(); }, [spreadId, load]);
  useEffect(() => { setVisible(PAGE); }, [statusFilter, senderFilter]);

  // Children are ordinary campaigns, so their queue events drive the refresh.
  useEffect(() => {
    const offUpdate = ipc.on?.('crm:queueUpdate', schedule);
    const offProgress = ipc.on?.('crm:campaignProgress', schedule);
    const offDone = ipc.on?.('crm:campaignDone', schedule);
    window.addEventListener('ui:campaignChanged', schedule);
    return () => {
      offUpdate?.(); offProgress?.(); offDone?.();
      window.removeEventListener('ui:campaignChanged', schedule);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [schedule]);

  const accountOf = (id: string) => accounts.find(a => a.zalo_id === id);
  const accountName = (id: string) => accountOf(id)?.full_name || id;

  const counts = detail?.counts || {};
  const total = Object.values(counts).reduce((a, b) => a + (b || 0), 0);
  const sent = counts.sent || 0;
  const failed = counts.failed || 0;
  const skipped = counts.skipped || 0;
  const optedOut = counts.opted_out || 0;

  const filtered = useMemo(() => {
    let rows = detail?.targets || [];
    if (statusFilter === 'opted_out') rows = rows.filter(isOptedOutRow);
    else if (statusFilter === 'pending') rows = rows.filter(t => t.status === 'pending' || t.status === 'claimed');
    else if (statusFilter !== 'all') rows = rows.filter(t => t.status === statusFilter && !isOptedOutRow(t));
    if (senderFilter !== 'all') rows = rows.filter(t => t.claimed_by === senderFilter);
    return rows;
  }, [detail, statusFilter, senderFilter]);

  if (!detail) return <div className="p-5 text-xs text-muted-foreground">{tr('Đang tải...')}</div>;
  const { campaign } = detail;

  const setStatus = async (status: 'active' | 'paused') => {
    const res = await ipc.crm?.spread?.setStatus?.({ id: spreadId, status });
    if (!res?.success) showNotification(res?.error || tr('Không đổi được trạng thái'), 'error');
    await load(); onChanged();
  };

  const removeSender = async (zaloId: string) => {
    const ok = await showConfirm({
      title: tr('Gỡ tài khoản?'),
      message: tr('"{{name}}" sẽ không gửi tiếp cho chiến dịch này.', { name: accountName(zaloId) }),
      confirmText: tr('Gỡ'),
    });
    if (!ok) return;
    const res = await ipc.crm?.spread?.removeSender?.({ id: spreadId, zaloId });
    if (!res?.success) showNotification(res?.error || tr('Không gỡ được tài khoản'), 'error');
    await load();
  };

  const addSender = async (zaloId: string) => {
    const res = await ipc.crm?.spread?.addSender?.({ id: spreadId, zaloId });
    if (!res?.success) showNotification(res?.error || tr('Không thêm được tài khoản'), 'error');
    await load();
  };

  const removeOptOut = async (t: SpreadTarget) => {
    const res = await ipc.crm?.spread?.removeOptOut?.({ globalId: t.global_id });
    if (!res?.success) showNotification(res?.error || tr('Không bỏ được khỏi danh sách từ chối'), 'error');
    await load();
  };

  const senderStatus = (s: SpreadDetailDto['senders'][number]) => {
    if (s.autoStopReason) return { text: tr('Tự dừng: {{reason}}', { reason: s.autoStopReason }), cls: 'text-destructive' };
    if (accountOf(s.zaloId)?.isConnected === false) return { text: tr('Mất kết nối'), cls: 'text-destructive' };
    if (s.status === 'active' && s.dailyLimit > 0 && s.sentToday >= s.dailyLimit) return { text: tr('Hết lượt hôm nay'), cls: 'text-warning' };
    if (s.status === 'active') return { text: tr('Đang chạy'), cls: 'text-success' };
    if (s.status === 'paused') return { text: tr('Tạm dừng'), cls: 'text-warning' };
    if (isRemoved(s)) return { text: tr('Đã gỡ'), cls: 'text-muted-foreground' };
    return { text: tr('Hoàn thành'), cls: 'text-primary' };
  };

  // A 'done' child while the spread still runs = a sender that was removed ("Gỡ"); it can be added back
  const isRemoved = (s: SpreadDetailDto['senders'][number]) => s.status === 'done' && campaign.status !== 'done';
  const taken = new Set(detail.senders.filter(s => !isRemoved(s)).map(s => s.zaloId));
  const addable = accounts.filter(a => supportsSpread(a) && !taken.has(a.zalo_id));

  const FILTERS: Array<[StatusFilter, string]> = [
    ['all', tr('Tất cả')], ['pending', tr('Chờ gửi')], ['sent', tr('Đã gửi')],
    ['failed', tr('Lỗi')], ['skipped', tr('Bỏ qua')], ['opted_out', tr('Đã từ chối')],
  ];
  const targetStatusLabel = (t: SpreadTarget) =>
    isOptedOutRow(t) ? tr('Đã từ chối') : ({ pending: tr('Chờ gửi'), claimed: tr('Đang gửi'), sent: tr('Đã gửi'), failed: tr('Lỗi'), skipped: tr('Bỏ qua') } as Record<string, string>)[t.status] || t.status;

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-background">
      <div className="flex-shrink-0 border-b border-border bg-card px-5 py-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 truncate text-base font-semibold text-foreground">{campaign.name}</h3>
          <Badge size="sm" variant={campaign.status === 'active' ? 'success' : campaign.status === 'paused' ? 'warning' : 'primary'} dot>
            {campaign.status === 'active' ? tr('Đang chạy') : campaign.status === 'paused' ? tr('Tạm dừng') : tr('Hoàn thành')}
          </Badge>
          <div className="flex-1" />
          {campaign.status !== 'done' && (
            <>
              <Button variant="outline" size="sm" onClick={() => setEditingSettings(true)}>{tr('Sửa giới hạn')}</Button>
              <Button variant="outline" size="sm" onClick={() => setEditingMessage(true)}>{tr('Sửa tin nhắn')}</Button>
            </>
          )}
          {campaign.status === 'active' && (
            <Button variant="secondary" size="sm" leftIcon={<PauseIcon className="h-4 w-4" />} onClick={() => setStatus('paused')}>{tr('Tạm dừng')}</Button>
          )}
          {campaign.status === 'paused' && (
            <Button size="sm" leftIcon={<PlayIcon className="h-4 w-4" />} onClick={() => setStatus('active')}>{tr('Chạy tiếp')}</Button>
          )}
        </div>
        <div className="mt-3 flex items-center gap-3">
          <CampaignProgressBar total={total} sent={sent} failed={failed} className="h-1.5 flex-1" />
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{sent}/{total}</span>
        </div>
        <p className="mt-1.5 text-11 text-muted-foreground tabular-nums">
          {trx('Bỏ qua {{skipped}} · Lỗi {{failed}} · Đã từ chối {{optedOut}}', { skipped, failed, optedOut })}
        </p>
        <div className="mt-3 rounded-lg border border-border bg-background px-3 py-2">
          <p className="mb-1 text-11 font-medium text-muted-foreground">{tr('Tin nhắn đang gửi')}</p>
          {(campaign.images?.length ?? 0) > 0 && (
            <div className="mb-1.5 flex flex-wrap gap-1">
              {campaign.images.map((p, i) => (
                <img key={`${p}-${i}`} src={toLocalMediaUrl(p)} alt="" className="h-10 w-10 rounded border border-input object-cover"
                  onError={e => { (e.target as HTMLImageElement).style.opacity = '0.3'; }} />
              ))}
            </div>
          )}
          <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs text-foreground">{campaign.template_message}</p>
          {campaign.opt_out_enabled && campaign.opt_out_line && (
            <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">{campaign.opt_out_line}</p>
          )}
        </div>
      </div>

      <div className="flex-shrink-0 p-5">
        <div className="mb-2 flex items-center justify-between">
          <h4 className="text-xs font-semibold text-foreground">{tr('Tài khoản gửi')}</h4>
          {addable.length > 0 ? (
            <DropdownMenu align="end" trigger={<Button variant="outline" size="sm" leftIcon={<PlusIcon className="h-4 w-4" />}>{tr('Thêm acc')}</Button>}>
              {addable.map(a => <DropdownMenuItem key={a.zalo_id} onSelect={() => addSender(a.zalo_id)}>{a.full_name || a.zalo_id}</DropdownMenuItem>)}
            </DropdownMenu>
          ) : (
            <Button variant="outline" size="sm" disabled leftIcon={<PlusIcon className="h-4 w-4" />}
              title={tr('Mọi tài khoản Zalo đã có trong chiến dịch')}>{tr('Thêm acc')}</Button>
          )}
        </div>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
          {detail.senders.map(s => {
            const st = senderStatus(s);
            return (
              <div key={s.zaloId} className="rounded-xl border border-border bg-card p-3 shadow-card">
                <p className="truncate text-13 font-medium text-foreground">{accountName(s.zaloId)}</p>
                <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">{trx('Hôm nay {{sent}}/{{limit}}', { sent: s.sentToday, limit: s.dailyLimit })}</p>
                <div className="mt-1 flex items-center justify-between">
                  <span className={`text-11 font-medium ${st.cls}`}>{st.text}</span>
                  {campaign.status === 'done' ? null : isRemoved(s)
                    ? <Button variant="ghost" size="sm" onClick={() => addSender(s.zaloId)}>{tr('Thêm lại')}</Button>
                    : <Button variant="ghost" size="sm" onClick={() => removeSender(s.zaloId)}>{tr('Gỡ')}</Button>}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex-1 px-5 pb-5">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h4 className="text-xs font-semibold text-foreground">{tr('Người nhận')}</h4>
          <div className="flex-1" />
          <Select value={statusFilter} aria-label={tr('Lọc theo trạng thái')} onChange={e => setStatusFilter(e.target.value as StatusFilter)} wrapperClassName="w-36" className="h-8 text-13">
            {FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </Select>
          <Select value={senderFilter} aria-label={tr('Lọc theo tài khoản')} onChange={e => setSenderFilter(e.target.value)} wrapperClassName="w-44" className="h-8 text-13">
            <option value="all">{tr('Tất cả tài khoản')}</option>
            {detail.senders.map(s => <option key={s.zaloId} value={s.zaloId}>{accountName(s.zaloId)}</option>)}
          </Select>
        </div>
        <div className="rounded-xl border border-border bg-card shadow-card">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-border text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{tr('Tên')}</th>
                <th className="px-3 py-2 font-medium">{tr('Trạng thái')}</th>
                <th className="px-3 py-2 font-medium">{tr('Tài khoản gửi')}</th>
                <th className="px-3 py-2 font-medium">{tr('Ghi chú')}</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {filtered.slice(0, visible).map(t => (
                <tr key={t.id}>
                  <td className="px-3 py-2 text-foreground">{t.display_name || t.global_id}</td>
                  <td className="px-3 py-2">{targetStatusLabel(t)}</td>
                  <td className="px-3 py-2">{t.claimed_by ? accountName(t.claimed_by) : ''}</td>
                  <td className="px-3 py-2 text-muted-foreground">{t.error}</td>
                  <td className="px-3 py-2 text-right">
                    {t.status === 'opted_out' && (
                      <Button variant="ghost" size="sm" onClick={() => removeOptOut(t)}>{tr('Bỏ khỏi danh sách từ chối')}</Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {filtered.length === 0 && <p className="px-3 py-6 text-center text-xs text-muted-foreground">{tr('Không có người nhận')}</p>}
          {filtered.length > visible && (
            <div className="flex justify-center border-t border-border/60 py-3">
              <Button variant="ghost" size="sm" onClick={() => setVisible(v => v + PAGE)}>{tr('Xem thêm')}</Button>
            </div>
          )}
        </div>
      </div>
      {editingMessage && (
        <SpreadEditMessageModal campaign={campaign} onClose={() => setEditingMessage(false)} onSaved={() => void load()} />
      )}
      {editingSettings && (
        <SpreadEditSettingsModal campaign={campaign} onClose={() => setEditingSettings(false)} onSaved={() => void load()} />
      )}
    </div>
  );
}
