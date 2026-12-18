import React, { useCallback, useEffect, useState } from 'react';
import ipc from '@/lib/ipc';
import { cn } from '@/lib/cn';
import { Badge, Button, EmptyState } from '@/components/ui';
import { CampaignIcon, PlusIcon } from '@/components/common/icons';
import type { AudienceList, SpreadCampaign } from '../../../../models/spread';
import { tr } from '../../../../shared/i18n';
import AudienceListsPanel from './AudienceListsPanel';
import SpreadCreateModal from './SpreadCreateModal';
import SpreadDetail from './SpreadDetail';

/** CRM "Chiến dịch rải" tab: spread campaigns on the left; detail or the audience lists on the right. */
export default function SpreadTab() {
  const [spreads, setSpreads] = useState<SpreadCampaign[]>([]);
  const [lists, setLists] = useState<AudienceList[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [view, setView] = useState<'campaigns' | 'lists'>('campaigns');
  const [showCreate, setShowCreate] = useState(false);

  const load = useCallback(async () => {
    const [a, l] = await Promise.all([ipc.crm?.spread?.getAll?.(), ipc.crm?.spread?.getLists?.()]);
    if (a?.success) setSpreads(a.data || []);
    if (l?.success) setLists(l.data || []);
  }, []);

  useEffect(() => { void load(); }, [load, view]);

  const statusOf = (s: SpreadCampaign) =>
    s.status === 'active' ? { label: tr('Đang chạy'), v: 'success' as const }
      : s.status === 'paused' ? { label: tr('Tạm dừng'), v: 'warning' as const }
      : { label: tr('Hoàn thành'), v: 'primary' as const };

  return (
    <>
      <div className="flex w-80 flex-shrink-0 flex-col overflow-hidden border-r border-border bg-card">
        <div className="flex items-center justify-between gap-2 px-4 pb-3 pt-4">
          <h2 className="text-sm font-semibold text-foreground">{tr('Chiến dịch rải')}</h2>
          <Button size="sm" leftIcon={<PlusIcon className="h-4 w-4" />} disabled={lists.length === 0}
            title={lists.length === 0 ? tr('Tạo danh sách người nhận trước') : undefined}
            onClick={() => setShowCreate(true)}>{tr('Tạo chiến dịch rải')}</Button>
        </div>
        <div className="px-4 pb-3">
          <Button variant={view === 'lists' ? 'secondary' : 'outline'} size="sm" className="w-full"
            onClick={() => setView(v => v === 'lists' ? 'campaigns' : 'lists')}>{tr('Danh sách người nhận')} ({lists.length})</Button>
        </div>
        <div className="flex-1 space-y-2 overflow-y-auto bg-background p-3">
          {spreads.length === 0 && (
            <EmptyState compact icon={<CampaignIcon className="h-6 w-6" />} title={tr('Chưa có chiến dịch rải nào')} />
          )}
          {spreads.map(s => {
            const st = statusOf(s);
            const active = view === 'campaigns' && activeId === s.id;
            return (
              <div key={s.id} role="button" tabIndex={0}
                onClick={() => { setActiveId(s.id); setView('campaigns'); }}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActiveId(s.id); setView('campaigns'); } }}
                className={cn('cursor-pointer rounded-xl border p-3 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
                  active ? 'border-primary/40 bg-selected shadow-card' : 'border-border bg-card shadow-card hover:border-border-strong')}>
                <p className="truncate text-13 font-medium text-foreground">{s.name}</p>
                <div className="mt-1"><Badge size="sm" variant={st.v} dot>{st.label}</Badge></div>
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex flex-1 flex-col overflow-hidden">
        {view === 'lists' ? <AudienceListsPanel onChanged={load} />
          : activeId ? <SpreadDetail spreadId={activeId} onChanged={load} />
          : <EmptyState className="h-full" icon={<CampaignIcon className="h-6 w-6" />} title={tr('Chọn chiến dịch rải để xem chi tiết')} />}
      </div>
      {showCreate && (
        <SpreadCreateModal lists={lists} onClose={() => setShowCreate(false)}
          onCreated={id => { setActiveId(id); setView('campaigns'); void load(); }} />
      )}
    </>
  );
}
