import React, { useCallback, useEffect, useMemo, useState } from 'react';
import ipc from '@/lib/ipc';
import DataAccessor from '@/lib/data/DataAccessor';
import { useAccountStore } from '@/store/accounts/accountStore';
import { buildGroupRows, countMembersByGroup, type GroupListRow } from '@/lib/crm/loadFailure';
import { showConfirm } from '@/components/common/ConfirmDialog';
import { useAppStore } from '@/store/app/appStore';
import { Button, Checkbox, EmptyState, FormField, Input, MultiSelect, Select } from '@/components/ui';
import { UsersIcon } from '@/components/common/icons';
import type { AudienceList, AudienceMember } from '../../../../models/spread';
import { tr } from '../../../../shared/i18n';
import { trx } from '@/lib/i18n/trx';
import { supportsSpread } from './spreadAccounts';

/** "Danh sách người nhận": build a reusable list from the groups of one Zalo account, re-scan, view, delete. */
/** `onChanged`: the lists were created / rescanned / deleted, so the parent (list count, "Tạo chiến dịch rải") reloads. */
export default function AudienceListsPanel({ onChanged }: { onChanged?: () => void } = {}) {
  const accounts = useAccountStore(s => s.accounts);
  const showNotification = useAppStore(s => s.showNotification);
  const zaloAccounts = useMemo(() => accounts.filter(supportsSpread), [accounts]);

  const [lists, setLists] = useState<AudienceList[]>([]);
  const [sourceId, setSourceId] = useState('');
  const [groups, setGroups] = useState<GroupListRow[]>([]);
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [excludeAdmins, setExcludeAdmins] = useState(true);
  const [building, setBuilding] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [viewList, setViewList] = useState<AudienceList | null>(null);
  const [members, setMembers] = useState<AudienceMember[]>([]);

  const loadLists = useCallback(async () => {
    const res = await ipc.crm?.spread?.getLists?.();
    if (res?.success) setLists(res.data || []);
  }, []);

  useEffect(() => { void loadLists(); }, [loadLists]);
  useEffect(() => { if (!sourceId && zaloAccounts[0]) setSourceId(zaloAccounts[0].zalo_id); }, [zaloAccounts, sourceId]);

  // Groups of the chosen account (same sources as the CRM groups tab); all selected by default.
  useEffect(() => {
    if (!sourceId) return;
    let alive = true;
    (async () => {
      try {
        const conv = await DataAccessor.getConversations(sourceId, 999, 0);
        const all = await DataAccessor.getAllGroupMembers(sourceId);
        if (!alive) return;
        const rows = buildGroupRows(conv?.items, countMembersByGroup(all?.rows));
        setGroups(rows);
        setGroupIds(rows.map(g => g.contact_id));
      } catch { if (alive) { setGroups([]); setGroupIds([]); } }
    })();
    return () => { alive = false; };
  }, [sourceId]);

  useEffect(() => {
    const off = ipc.crm?.spread?.onBuildProgress?.(p => setProgress(p));
    return () => { off?.(); };
  }, []);

  const run = async (params: { sourceZaloId: string; groupIds: string[]; name: string; excludeAdmins: boolean; listId?: number }) => {
    setBuilding(true);
    setProgress({ done: 0, total: params.groupIds.length });
    try {
      const res = await ipc.crm?.spread?.buildList?.(params);
      if (res?.success && res.data) {
        showNotification(tr('Đã lưu danh sách: {{added}} người nhận', { added: res.data.total }), 'success');
        setName('');
        await loadLists();
    onChanged?.();
      } else {
        showNotification(res?.error || tr('Không tạo được danh sách'), 'error');
      }
    } finally {
      setBuilding(false);
      setProgress(null);
    }
  };

  const rescan = (l: AudienceList) => run({ sourceZaloId: l.source_zalo_id, groupIds: l.source_group_ids, name: l.name, excludeAdmins, listId: l.id });

  const remove = async (l: AudienceList) => {
    const ok = await showConfirm({
      title: tr('Xóa danh sách?'),
      message: tr('"{{name}}" sẽ bị xóa. Các chiến dịch rải đã tạo không bị ảnh hưởng.', { name: l.name }),
      variant: 'danger',
      confirmText: tr('Xóa'),
    });
    if (!ok) return;
    const res = await ipc.crm?.spread?.deleteList?.({ listId: l.id });
    if (!res?.success) showNotification(res?.error || tr('Không xóa được danh sách'), 'error');
    if (viewList?.id === l.id) setViewList(null);
    await loadLists();
    onChanged?.();
  };

  const view = async (l: AudienceList) => {
    setViewList(l);
    setMembers([]);
    const res = await ipc.crm?.spread?.getListMembers?.({ listId: l.id });
    if (res?.success) setMembers(res.data || []);
  };

  const accountName = (id: string) => accounts.find(a => a.zalo_id === id)?.full_name || id;
  // Suggested name from what is chosen: "<group or N nhóm> · <account> · dd/mm" — used when the field is left empty.
  const suggestedName = (() => {
    if (!sourceId || groupIds.length === 0) return '';
    const groupPart = groupIds.length === groups.length && groups.length > 1
      ? tr('Tất cả nhóm')
      : groupIds.length === 1
        ? (groups.find(g => g.contact_id === groupIds[0])?.display_name || groupIds[0])
        : tr('{{count}} nhóm', { count: groupIds.length });
    const d = new Date();
    const date = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
    return `${groupPart} · ${accountName(sourceId)} · ${date}`;
  })();
  const listName = name.trim() || suggestedName;
  const canBuild = !!sourceId && groupIds.length > 0 && !!listName && !building;
  const pct = progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto bg-background p-5">
      <div className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
        <h3 className="text-sm font-semibold text-foreground">{tr('Tạo danh sách người nhận')}</h3>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <FormField label={tr('Tài khoản nguồn')}>
            <Select value={sourceId} onChange={e => setSourceId(e.target.value)} placeholder={tr('Chọn tài khoản...')}>
              {zaloAccounts.map(a => <option key={a.zalo_id} value={a.zalo_id}>{a.full_name || a.zalo_id}</option>)}
            </Select>
          </FormField>
          <FormField label={tr('Tên danh sách')}>
            <Input value={name} onChange={e => setName(e.target.value)} placeholder={suggestedName || tr('Đặt tên để dễ nhận ra, ví dụ: Nhóm Shopee')} />
          </FormField>
        </div>
        <FormField label={tr('Nhóm')}>
          <MultiSelect
            items={groups.map(g => ({ value: g.contact_id, label: g.display_name || g.contact_id, meta: trx('{{count}} thành viên', { count: g.memberCount }) }))}
            value={groupIds}
            onChange={setGroupIds}
            placeholder={tr('Chọn nhóm...')}
            allLabel={tr('Tất cả nhóm')}
          />
        </FormField>
        {building && progress && (
          <div className="space-y-1">
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
            </div>
            <p className="text-11 tabular-nums text-muted-foreground">{progress.done}/{progress.total}</p>
          </div>
        )}
        <div className="flex items-center justify-between gap-3">
          <Checkbox checked={excludeAdmins} onCheckedChange={setExcludeAdmins} label={tr('Bỏ admin/chủ nhóm')} />
          <Button size="sm" loading={building} disabled={!canBuild}
            onClick={() => run({ sourceZaloId: sourceId, groupIds, name: listName, excludeAdmins })}>
            {tr('Tạo danh sách')}
          </Button>
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card shadow-card">
        {lists.length === 0 ? (
          <EmptyState compact icon={<UsersIcon className="h-6 w-6" />} title={tr('Chưa có danh sách người nhận')} />
        ) : (
          <table className="w-full text-left text-xs">
            <thead className="border-b border-border text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{tr('Tên')}</th>
                <th className="px-3 py-2 font-medium">{tr('Số người')}</th>
                <th className="px-3 py-2 font-medium">{tr('Tài khoản nguồn')}</th>
                <th className="px-3 py-2 font-medium">{tr('Ngày')}</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {lists.map(l => (
                <tr key={l.id}>
                  <td className="px-3 py-2 text-foreground">{l.name}</td>
                  <td className="px-3 py-2 tabular-nums">{l.member_count}</td>
                  <td className="px-3 py-2">{accountName(l.source_zalo_id)}</td>
                  <td className="px-3 py-2 tabular-nums">{new Date(l.updated_at || l.created_at).toLocaleDateString()}</td>
                  <td className="px-3 py-2">
                    <div className="flex justify-end gap-1">
                      <Button variant="ghost" size="sm" onClick={() => view(l)}>{tr('Xem')}</Button>
                      <Button variant="ghost" size="sm" disabled={building} onClick={() => rescan(l)}>{tr('Quét lại')}</Button>
                      <Button variant="ghost" size="sm" onClick={() => remove(l)}>{tr('Xóa')}</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {viewList && (
        <div className="rounded-xl border border-border bg-card p-4 shadow-card">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-foreground">{viewList.name} · {members.length}</h3>
            <Button variant="ghost" size="sm" onClick={() => setViewList(null)}>{tr('Đóng')}</Button>
          </div>
          <ul className="max-h-72 divide-y divide-border/60 overflow-y-auto text-xs">
            {members.slice(0, 500).map(m => <li key={m.global_id} className="py-1.5 text-foreground">{m.display_name || m.global_id}</li>)}
          </ul>
          {members.length > 500 && <p className="mt-2 text-11 text-muted-foreground">{trx('Hiển thị 500/{{total}} người', { total: members.length })}</p>}
        </div>
      )}
    </div>
  );
}
