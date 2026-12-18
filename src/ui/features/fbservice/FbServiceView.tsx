/**
 * FB Service: the background service behind Deplao's Facebook interaction tools.
 *
 * Shared shell (header, ServiceStatusBar, banners, underline tabs) around four tabs:
 *  - Tổng quan: counts, recent jobs, service and worker state
 *  - Nick seeding: SeedingAccountsPanel
 *  - Proxy: ProxyPanel
 *  - Auto comment: AutoCommentView (flows run by the service with seeding accounts)
 *
 * The service is local and global (not per workspace), so this feature calls `ipc` directly (no DataAccessor).
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Badge, Button, Card, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui';
import { AlertIcon, InfoIcon } from '@/components/common/icons';
import ipc from '@/lib/ipc';
import AutoCommentView from '../autocomment/AutoCommentView';
import ProxyPanel from './ProxyPanel';
import SeedingAccountsPanel from './SeedingAccountsPanel';
import ServiceStatusBar, { StatusDot } from './ServiceStatusBar';
import { useFbServiceStore } from './fbServiceStore';
import {
  batchTotals, flowName, flowsNeedingAccount, jobBadge, statusBadge, toneVariant, type JobStatus,
} from './fbServiceHelpers';

type TabId = 'overview' | 'seeding' | 'proxy' | 'autocomment';

interface RecentJob {
  id: string;
  config_id: string;
  account_id: string;
  status: JobStatus;
  scheduled_at: number;
  started_at?: number | null;
  ended_at?: number | null;
  comments_posted: number;
  error?: string;
}

interface WorkerStatus { enabled: boolean; runningCount: number; pendingCount: number; globalConcurrency: number; lastError: string }

const pad = (n: number) => String(n).padStart(2, '0');
function clock(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function StatCard({ label, value, sub }: { label: string; value: React.ReactNode; sub: React.ReactNode }) {
  return (
    <Card className="p-4">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">{value}</p>
      <p className="mt-1 text-xs text-muted-foreground">{sub}</p>
    </Card>
  );
}

function OverviewPanel() {
  const status = useFbServiceStore((s) => s.status);
  const accounts = useFbServiceStore((s) => s.accounts);
  const proxies = useFbServiceStore((s) => s.proxies);
  const flows = useFbServiceStore((s) => s.flows);
  const quotas = useFbServiceStore((s) => s.quotas);
  const jobTick = useFbServiceStore((s) => s.jobTick);
  const running = status.state === 'running';
  const [jobs, setJobs] = useState<RecentJob[] | null>(null);
  const [worker, setWorker] = useState<WorkerStatus | null>(null);

  useEffect(() => {
    if (!running) return;
    let alive = true;
    const load = async () => {
      try {
        const [j, w] = await Promise.all([ipc.autoComment.getJobs({ limit: 10 }), ipc.autoComment.getWorkerStatus()]);
        if (!alive) return;
        if (j?.success) setJobs(j.jobs || []);
        if (w?.success && w.status) setWorker(w.status);
      } catch { /* keep the last values */ }
    };
    // Job events come in bursts: wait a moment, then reload once.
    const t = setTimeout(load, jobTick === 0 ? 0 : 800);
    return () => { alive = false; clearTimeout(t); };
  }, [running, jobTick]);

  const healthy = accounts.filter((a) => a.health === 'verified').length;
  const inUse = new Set(accounts.map((a) => a.proxyId).filter((id) => id != null)).size;
  const enabled = flows.filter((f) => f.enabled).length;
  const totals = batchTotals(quotas);
  const accountName = new Map(accounts.map((a) => [a.id, a.name || a.facebookId]));
  const badge = statusBadge(status);

  return (
    <div className="mx-auto flex max-w-[75rem] flex-col gap-6">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard
          label="Nick seeding"
          value={accounts.length}
          sub={<><span className="text-success">{healthy} khỏe</span>{accounts.length - healthy > 0 && <> · <span className="text-warning">{accounts.length - healthy} cần xử lý</span></>}</>}
        />
        <StatCard label="Proxy" value={proxies.length} sub={`${inUse} đang được nick dùng`} />
        <StatCard label="Flow auto comment" value={flows.length} sub={<span className="text-primary">{enabled} đang bật</span>} />
        <StatCard
          label="Comment đợt này"
          value={totals.used}
          sub={accounts.length === 0 ? 'Chưa có nick seeding' : `giới hạn ${totals.limit}`}
        />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="overflow-hidden">
          <h2 className="border-b border-border px-4 py-3 text-sm font-semibold text-foreground">Hoạt động gần đây</h2>
          {!running ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">FB Service chưa chạy.</p>
          ) : jobs === null ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">Đang tải…</p>
          ) : jobs.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">Chưa có job auto comment nào.</p>
          ) : (
            <ul className="divide-y divide-border">
              {jobs.map((j) => {
                const b = jobBadge(j.status);
                const nick = accountName.get(j.account_id);
                return (
                  <li key={j.id} className="flex items-center gap-3 px-4 py-2.5">
                    <span className="shrink-0 text-xs tabular-nums text-subtle-foreground">{clock(j.started_at || j.scheduled_at)}</span>
                    <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={j.error || undefined}>
                      {flowName(flows, j.config_id)}
                      {nick && <span className="text-muted-foreground"> · {nick}</span>}
                      {j.status === 'success' && <span className="text-muted-foreground"> · {j.comments_posted} comment</span>}
                      {j.status === 'failed' && j.error && <span className="text-destructive"> · {j.error}</span>}
                    </span>
                    <Badge size="sm" variant={j.status === 'running' ? 'info' : toneVariant(b.tone)}>{b.label}</Badge>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <Card className="overflow-hidden">
          <h2 className="border-b border-border px-4 py-3 text-sm font-semibold text-foreground">Dịch vụ</h2>
          <dl className="divide-y divide-border text-sm">
            <div className="flex items-center justify-between gap-3 px-4 py-2.5">
              <dt className="text-muted-foreground">Trạng thái</dt>
              <dd className="flex items-center gap-2"><StatusDot tone={badge.tone} /><span className="text-foreground">{badge.label}</span></dd>
            </div>
            <div className="flex items-center justify-between gap-3 px-4 py-2.5">
              <dt className="text-muted-foreground">Phiên bản</dt>
              <dd className="tabular-nums text-foreground">{status.version ? `v${status.version}` : '—'}</dd>
            </div>
            <div className="flex items-center justify-between gap-3 px-4 py-2.5">
              <dt className="text-muted-foreground">Worker</dt>
              <dd className="text-right text-foreground">
                {!running || !worker
                  ? '—'
                  : !worker.enabled
                    ? 'Đã dừng'
                    : `${worker.runningCount}/${worker.globalConcurrency} job đang chạy · ${worker.pendingCount} đang chờ`}
              </dd>
            </div>
            {running && worker?.lastError && (
              <div className="flex items-start justify-between gap-3 px-4 py-2.5">
                <dt className="text-muted-foreground">Lỗi gần nhất</dt>
                <dd className="text-right text-destructive">{worker.lastError}</dd>
              </div>
            )}
            {status.error && (
              <div className="flex items-start justify-between gap-3 px-4 py-2.5">
                <dt className="text-muted-foreground">Lỗi dịch vụ</dt>
                <dd className="text-right text-destructive">{status.error}</dd>
              </div>
            )}
          </dl>
        </Card>
      </div>
    </div>
  );
}

export default function FbServiceView() {
  const status = useFbServiceStore((s) => s.status);
  const accounts = useFbServiceStore((s) => s.accounts);
  const proxies = useFbServiceStore((s) => s.proxies);
  const flows = useFbServiceStore((s) => s.flows);
  const loaded = useFbServiceStore((s) => s.loaded);
  const [tab, setTab] = useState<TabId>('overview');
  const [restarting, setRestarting] = useState(false);

  useEffect(() => {
    const { connect, refresh } = useFbServiceStore.getState();
    const off = connect();
    void refresh();
    return off;
  }, []);

  // Until the accounts are known, only flows without any account count (an unknown id may just not be loaded yet).
  const needNick = useMemo(
    () => flowsNeedingAccount(flows, loaded && status.state === 'running' ? accounts : undefined).length,
    [flows, accounts, loaded, status.state],
  );

  const restartNow = async () => {
    setRestarting(true);
    try { await useFbServiceStore.getState().restart(); } finally { setRestarting(false); }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <div className="shrink-0 px-6 pb-4 pt-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold leading-tight">FB Service</h1>
            <p className="mt-1 text-sm text-muted-foreground">Dịch vụ chạy nền cho công cụ tương tác Facebook</p>
          </div>
          <ServiceStatusBar />
        </div>

        {status.state === 'running' && status.restartPending && (
          <div className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-info/30 bg-info/5 px-4 py-3" role="status">
            <div className="flex items-center gap-3">
              <InfoIcon className="size-4 shrink-0 text-info" />
              <span className="text-sm text-info">FB Service sẽ khởi động lại để cập nhật khi hết job đang chạy.</span>
            </div>
            <Button size="sm" variant="secondary" loading={restarting} onClick={() => void restartNow()}>Khởi động lại ngay</Button>
          </div>
        )}

        {(status.state === 'stopped' || status.state === 'unresponsive') && (
          <div className="mt-4 flex items-center gap-3 rounded-lg border border-border bg-muted px-4 py-3" role="status">
            <InfoIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-sm text-muted-foreground">
              {status.state === 'stopped'
                ? 'FB Service đã dừng: auto comment không chạy cho đến khi khởi động lại.'
                : 'FB Service không phản hồi. Thử khởi động lại.'}
            </span>
          </div>
        )}

        {needNick > 0 && (
          <div className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning/5 px-4 py-3" role="status">
            <div className="flex items-center gap-3">
              <AlertIcon className="size-4 shrink-0 text-warning" />
              <span className="text-sm font-medium text-warning">{needNick} flow cần chọn nick seeding</span>
            </div>
            {tab !== 'autocomment' && (
              <Button size="sm" variant="ghost" className="bg-warning/15 text-warning hover:bg-warning/25 hover:text-warning" onClick={() => setTab('autocomment')}>
                Xem flow
              </Button>
            )}
          </div>
        )}
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as TabId)} className="flex min-h-0 flex-1 flex-col">
        <TabsList className="shrink-0 px-6">
          <TabsTrigger value="overview">Tổng quan</TabsTrigger>
          <TabsTrigger value="seeding" count={accounts.length}>Nick seeding</TabsTrigger>
          <TabsTrigger value="proxy" count={proxies.length}>Proxy</TabsTrigger>
          <TabsTrigger value="autocomment" count={flows.length}>Auto comment</TabsTrigger>
        </TabsList>
        <div className="min-h-0 flex-1 overflow-y-auto p-6">
          <TabsContent value="overview"><OverviewPanel /></TabsContent>
          <TabsContent value="seeding"><SeedingAccountsPanel /></TabsContent>
          <TabsContent value="proxy"><ProxyPanel /></TabsContent>
          <TabsContent value="autocomment"><AutoCommentView /></TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
