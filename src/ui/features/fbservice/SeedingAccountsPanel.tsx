/** "Nick seeding" tab: FB Service seeding accounts with health, proxy, per-nick comment limit and browser controls. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge, Button, Dialog, DialogBody, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  EmptyState, FormField, Input, SegmentedControl, Select, Tooltip,
} from '@/components/ui';
import { Popover } from '@/components/ui/popover';
import { DownloadIcon, PlusIcon, SearchIcon, TrashIcon, UsersIcon } from '@/components/common/icons';
import ipc, { type DeplaoFacebookAccountDto, type SeedingAccountDto, type ServiceProxyDto } from '@/lib/ipc';
import { foldSearchText } from '@/components/ui/select';
import type { AutoCommentQuotaView } from '../autocomment/limitView';
import { useFbServiceStore, useServiceRunning } from './fbServiceStore';
import {
  STOPPED_HINT, formatAgo, healthBadge, initials, loginStageText, parseLimitInput, proxyLabel, toneVariant,
} from './fbServiceHelpers';

type Filter = 'all' | 'healthy' | 'attention';

export function NickAvatar({ account, className }: { account: Pick<SeedingAccountDto, 'name' | 'avatarUrl'>; className?: string }) {
  const [failed, setFailed] = useState(false);
  const cls = `inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/15 text-11 font-medium text-primary ${className || 'size-8'}`;
  if (account.avatarUrl && !failed) {
    return <img src={account.avatarUrl} alt="" className={cls} onError={() => setFailed(true)} referrerPolicy="no-referrer" />;
  }
  return <span className={cls} aria-hidden="true">{initials(account.name)}</span>;
}

function ProxyPicker({ value, proxies, onChange, ariaLabel, disabled, title }: {
  disabled?: boolean;
  title?: string;
  value: number | null;
  proxies: ServiceProxyDto[];
  onChange: (id: number | null) => void;
  ariaLabel: string;
}) {
  return (
    <Select
      controlSize="sm"
      aria-label={ariaLabel}
      disabled={disabled}
      title={title}
      value={value == null ? '' : String(value)}
      onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
      wrapperClassName="w-52 min-w-0"
    >
      <option value="">Không dùng proxy</option>
      {proxies.map((p) => <option key={p.id} value={String(p.id)}>{proxyLabel(p)}</option>)}
    </Select>
  );
}

/** "Giới hạn" cell: `20 comment / 5 tiếng` + `Đợt này 12/20`; click opens the one-sentence editor. */
function LimitCell({ accountId, quota }: { accountId: string; quota: AutoCommentQuotaView | undefined }) {
  const setLimits = useFbServiceStore((s) => s.setLimits);
  const running = useServiceRunning();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState('');
  const [hours, setHours] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const toggle = () => {
    if (!open && quota) {
      setLimit(String(quota.limits.batchLimit));
      setHours(String(quota.limits.batchHours));
      setError(null);
    }
    setOpen((v) => !v);
  };

  const save = async () => {
    const parsed = parseLimitInput(limit, hours);
    if ('error' in parsed) { setError(parsed.error); return; }
    setSaving(true);
    try {
      if (await setLimits(accountId, parsed.limits)) setOpen(false);
    } finally { setSaving(false); }
  };

  if (!quota) return <span className="text-sm text-subtle-foreground">—</span>;
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={toggle}
        disabled={!running}
        title={!running ? STOPPED_HINT : undefined}
        className="flex flex-col items-start rounded-lg px-2 py-1 text-left hover:bg-muted disabled:pointer-events-none disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span className="text-sm text-foreground tabular-nums">{quota.limits.batchLimit} comment / {quota.limits.batchHours} tiếng</span>
        <span className="text-xs text-muted-foreground tabular-nums">Đợt này {quota.batchUsed}/{quota.limits.batchLimit}</span>
      </button>
      <Popover open={open} onOpenChange={setOpen} anchorRef={anchorRef} className="p-3" role="dialog" aria-label="Giới hạn comment">
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => { e.preventDefault(); void save(); }}
        >
          <div className="flex items-center gap-2 text-sm text-foreground">
            <Input
              controlSize="sm"
              className="w-16 text-center tabular-nums"
              inputMode="numeric"
              aria-label="Số comment mỗi đợt"
              value={limit}
              invalid={!!error}
              onChange={(e) => setLimit(e.target.value)}
              autoFocus
            />
            <span>comment mỗi</span>
            <Input
              controlSize="sm"
              className="w-14 text-center tabular-nums"
              inputMode="numeric"
              aria-label="Số tiếng mỗi đợt"
              value={hours}
              invalid={!!error}
              onChange={(e) => setHours(e.target.value)}
            />
            <span>tiếng</span>
            <Button type="submit" size="sm" loading={saving} disabled={!running} title={!running ? STOPPED_HINT : undefined}>Lưu</Button>
          </div>
          {error && <p className="text-13 text-destructive">{error}</p>}
        </form>
      </Popover>
    </>
  );
}

function AddNickDialog({ open, onOpenChange, proxies }: { open: boolean; onOpenChange: (v: boolean) => void; proxies: ServiceProxyDto[] }) {
  const startLogin = useFbServiceStore((s) => s.startLogin);
  const running = useServiceRunning();
  const [proxyId, setProxyId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try { if (await startLogin(proxyId)) onOpenChange(false); } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange} size="sm">
      <DialogHeader>
        <div>
          <DialogTitle>Thêm nick seeding</DialogTitle>
          <DialogDescription>FB Service mở một cửa sổ đăng nhập Facebook. Đăng nhập xong, nick được lưu tự động.</DialogDescription>
        </div>
        <DialogClose />
      </DialogHeader>
      <DialogBody>
        <FormField label="Proxy cho nick này" htmlFor="fbs-login-proxy">
          <Select
            id="fbs-login-proxy"
            value={proxyId == null ? '' : String(proxyId)}
            onChange={(e) => setProxyId(e.target.value === '' ? null : Number(e.target.value))}
          >
            <option value="">Không dùng proxy</option>
            {proxies.map((p) => <option key={p.id} value={String(p.id)}>{proxyLabel(p)}</option>)}
          </Select>
        </FormField>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={() => onOpenChange(false)}>Hủy</Button>
        <Button loading={busy} disabled={!running} title={!running ? STOPPED_HINT : undefined} onClick={submit}>Mở cửa sổ đăng nhập</Button>
      </DialogFooter>
    </Dialog>
  );
}

/** Pick one of Deplao's Facebook messaging accounts and copy its session into the seeding pool. */
function ImportNickDialog({ onClose }: { onClose: () => void }) {
  const accounts = useFbServiceStore((s) => s.accounts);
  const importAccount = useFbServiceStore((s) => s.importAccountFromDeplao);
  const running = useServiceRunning();
  const [list, setList] = useState<DeplaoFacebookAccountDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.resolve(ipc.fbService?.accounts.listDeplao())
      .then((r) => {
        if (!alive) return;
        if (r?.success) setList(r.data || []);
        else setLoadError(r?.error || 'Không tải được tài khoản của Deplao');
      })
      .catch((err: any) => { if (alive) setLoadError(err?.message || String(err)); });
    return () => { alive = false; };
  }, []);

  const pick = async (facebookId: string) => {
    setBusy(facebookId);
    try { if (await importAccount(facebookId)) onClose(); } finally { setBusy(null); }
  };

  return (
    <Dialog open onOpenChange={(v) => { if (!v && !busy) onClose(); }} size="sm">
      <DialogHeader>
        <div>
          <DialogTitle>Lấy nick từ Deplao</DialogTitle>
          <DialogDescription>Dùng lại phiên đăng nhập và proxy có sẵn, không phải đăng nhập lại.</DialogDescription>
        </div>
        <DialogClose />
      </DialogHeader>
      <DialogBody>
        <div className="space-y-2">
          <p className="rounded-lg bg-warning/10 px-3 py-2 text-13 text-warning">
            Nếu nick bị Facebook khóa vì comment nhiều, tài khoản nhắn tin này trong Deplao cũng mất theo.
          </p>
          {loadError && <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{loadError}</p>}
          {!loadError && list === null && <p className="py-6 text-center text-sm text-muted-foreground">Đang tải…</p>}
          {list?.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">Deplao chưa có tài khoản Facebook nào.</p>}
          {list?.map((a) => {
            const has = accounts.some((s) => s.facebookId === a.facebookId);
            return (
              <div key={a.facebookId} className="flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5">
                <NickAvatar account={a} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{a.name || a.facebookId}</p>
                  <p className="text-xs text-subtle-foreground tabular-nums">{a.hasSession ? a.facebookId : 'Cần đăng nhập lại trong Deplao'}</p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={busy === a.facebookId}
                  disabled={!running || !a.hasSession || busy !== null}
                  title={!running ? STOPPED_HINT : undefined}
                  onClick={() => void pick(a.facebookId)}
                >
                  {has ? 'Đồng bộ lại' : 'Thêm'}
                </Button>
              </div>
            );
          })}
        </div>
      </DialogBody>
    </Dialog>
  );
}

export default function SeedingAccountsPanel() {
  const accounts = useFbServiceStore((s) => s.accounts);
  const proxies = useFbServiceStore((s) => s.proxies);
  const quotas = useFbServiceStore((s) => s.quotas);
  const openBrowsers = useFbServiceStore((s) => s.openBrowsers);
  const login = useFbServiceStore((s) => s.login);
  const running = useServiceRunning();
  const stoppedTitle = !running ? STOPPED_HINT : undefined;
  const { cancelLogin, setAccountProxy, checkAccount, removeAccount, openBrowser, closeBrowser } = useFbServiceStore.getState();

  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [confirmRemove, setConfirmRemove] = useState<SeedingAccountDto | null>(null);
  const now = Date.now();

  const visible = useMemo(() => {
    const q = foldSearchText(query.trim());
    return accounts.filter((a) => {
      if (filter === 'healthy' && a.health !== 'verified') return false;
      if (filter === 'attention' && a.health === 'verified') return false;
      return !q || foldSearchText(`${a.name} ${a.facebookId}`).includes(q);
    });
  }, [accounts, query, filter]);

  const counts = useMemo(() => ({
    verified: accounts.filter((a) => a.health === 'verified').length,
    expired: accounts.filter((a) => a.health === 'expired').length,
    missing: accounts.filter((a) => a.health === 'cookie_missing').length,
    unknown: accounts.filter((a) => a.health === 'unknown').length,
  }), [accounts]);

  const withBusy = async (id: string, kind: string, fn: () => Promise<unknown>) => {
    setBusy((b) => ({ ...b, [id]: kind }));
    try { await fn(); } finally { setBusy(({ [id]: _, ...rest }) => rest); }
  };

  return (
    <div className="mx-auto max-w-[75rem]">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <Input
            controlSize="sm"
            className="w-64"
            leftIcon={<SearchIcon className="size-4" />}
            placeholder="Tìm nick…"
            aria-label="Tìm nick"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <SegmentedControl<Filter>
            size="sm"
            aria-label="Lọc theo tình trạng"
            value={filter}
            onValueChange={setFilter}
            items={[
              { value: 'all', label: 'Tất cả' },
              { value: 'healthy', label: 'Khỏe' },
              { value: 'attention', label: 'Cần xử lý' },
            ]}
          />
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<DownloadIcon className="size-4" />}
            disabled={!running || login !== null}
            title={stoppedTitle}
            onClick={() => setImportOpen(true)}
          >
            Lấy nick từ Deplao
          </Button>
          <Button
            size="sm"
            leftIcon={<PlusIcon className="size-4" />}
            disabled={!running || login !== null}
            title={stoppedTitle}
            onClick={() => setAddOpen(true)}
          >
            Thêm nick
          </Button>
        </div>
      </div>

      {login && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-info/30 bg-info/10 px-4 py-3" role="status">
          <span className="text-sm text-info">{loginStageText(login.stage)}</span>
          <Button size="sm" variant="secondary" onClick={() => void cancelLogin()}>Hủy</Button>
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
        {accounts.length === 0 ? (
          <EmptyState
            icon={<UsersIcon className="size-6" />}
            title="Chưa có nick seeding"
            description="Đăng nhập nick mới, hoặc lấy một tài khoản Facebook đã có trong Deplao."
            action={<Button size="sm" disabled={!running || login !== null} onClick={() => setAddOpen(true)}>Thêm nick</Button>}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-border bg-muted/50">
                  {['Nick', 'Tình trạng', 'Proxy', 'Giới hạn', 'Kiểm tra lần cuối', 'Trình duyệt'].map((h) => (
                    <th key={h} className="h-10 whitespace-nowrap px-4 text-xs font-medium text-muted-foreground">{h}</th>
                  ))}
                  <th className="h-10 px-4 text-right text-xs font-medium text-muted-foreground">Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((a) => {
                  const hb = healthBadge(a.health);
                  const open = !!openBrowsers[a.id];
                  const rowBusy = busy[a.id];
                  return (
                    <tr key={a.id} className="border-b border-border last:border-b-0 hover:bg-muted/40">
                      <td className="px-4 py-2.5">
                        <div className="flex min-w-0 items-center gap-3">
                          <NickAvatar account={a} />
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-foreground">{a.name || a.facebookId}</p>
                            <p className="text-xs text-subtle-foreground tabular-nums">{a.facebookId}</p>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge size="sm" dot={a.health !== 'unknown'} variant={toneVariant(hb.tone)} title={a.healthReason}>{hb.label}</Badge>
                      </td>
                      <td className="px-4 py-2.5">
                        <ProxyPicker
                          value={a.proxyId}
                          proxies={proxies}
                          ariaLabel={`Proxy của ${a.name}`}
                          disabled={!running || !!rowBusy}
                          title={stoppedTitle}
                          onChange={(id) => void withBusy(a.id, 'proxy', () => setAccountProxy(a.id, id))}
                        />
                      </td>
                      <td className="px-2 py-1.5">
                        <LimitCell accountId={a.id} quota={quotas[a.id]} />
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-sm text-muted-foreground">{formatAgo(a.checkedAt, now)}</td>
                      <td className="px-4 py-2.5">
                        {open && <Badge size="sm" variant="info">Đang mở</Badge>}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center justify-end gap-1">
                          <Button size="sm" variant="ghost" loading={rowBusy === 'check'} disabled={!running || !!rowBusy} title={stoppedTitle}
                            onClick={() => void withBusy(a.id, 'check', () => checkAccount(a.id))}>
                            Kiểm tra
                          </Button>
                          <Button size="sm" variant="ghost" loading={rowBusy === 'browser'} disabled={!running || !!rowBusy} title={stoppedTitle}
                            onClick={() => void withBusy(a.id, 'browser', () => (open ? closeBrowser(a.id) : openBrowser(a.id)))}>
                            {open ? 'Đóng trình duyệt' : 'Mở trình duyệt'}
                          </Button>
                          <Tooltip content={running ? 'Xóa nick' : STOPPED_HINT}>
                            <Button size="icon-sm" variant="ghost" aria-label={`Xóa ${a.name}`} disabled={!running || !!rowBusy}
                              className="text-muted-foreground hover:text-destructive"
                              onClick={() => setConfirmRemove(a)}>
                              <TrashIcon className="size-4" />
                            </Button>
                          </Tooltip>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {visible.length === 0 && (
                  <tr><td colSpan={7} className="px-4 py-8 text-center text-sm text-muted-foreground">Không có nick khớp bộ lọc.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}
        {accounts.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
            <span>{accounts.length} nick</span>
            <span aria-hidden="true">·</span><span className="text-success">{counts.verified} khỏe</span>
            {counts.expired > 0 && <><span aria-hidden="true">·</span><span className="text-destructive">{counts.expired} hết hạn</span></>}
            {counts.missing > 0 && <><span aria-hidden="true">·</span><span className="text-warning">{counts.missing} chưa đăng nhập</span></>}
            {counts.unknown > 0 && <><span aria-hidden="true">·</span><span>{counts.unknown} chưa kiểm tra</span></>}
          </div>
        )}
      </div>

      {importOpen && <ImportNickDialog onClose={() => setImportOpen(false)} />}
      <AddNickDialog open={addOpen} onOpenChange={setAddOpen} proxies={proxies} />

      <Dialog open={confirmRemove !== null} onOpenChange={(v) => { if (!v) setConfirmRemove(null); }} size="sm">
        <DialogHeader>
          <div>
            <DialogTitle>Xóa nick {confirmRemove?.name}?</DialogTitle>
            <DialogDescription>Phiên đăng nhập của nick bị xóa khỏi FB Service. Flow đang dùng nick này phải chọn nick khác.</DialogDescription>
          </div>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setConfirmRemove(null)}>Hủy</Button>
          <Button
            variant="destructive"
            disabled={!running}
            title={stoppedTitle}
            onClick={() => {
              const a = confirmRemove;
              setConfirmRemove(null);
              if (a) void withBusy(a.id, 'remove', () => removeAccount(a.id));
            }}
          >
            Xóa
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
