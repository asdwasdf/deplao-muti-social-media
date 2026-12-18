/** "Proxy" tab: FB Service proxies (add, edit, test, remove) and the "Nhập proxy từ Deplao" drawer. */
import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Badge, Button, Checkbox, Dialog, DialogBody, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  EmptyState, FormField, Input, Select, Tooltip, useOverlayMotion,
} from '@/components/ui';
import { foldSearchText } from '@/components/ui/select';
import { CloseIcon, DownloadIcon, EditIcon, GlobeIcon, PlusIcon, SearchIcon, TrashIcon } from '@/components/common/icons';
import ipc, { type ServiceProxyDto } from '@/lib/ipc';
import { useAppStore } from '@/store/app/appStore';
import { useFbServiceStore, useServiceRunning, type ProxyInput } from './fbServiceStore';
import { STOPPED_HINT, isSameProxy, proxyTestBadge, toneVariant, validateProxyForm } from './fbServiceHelpers';

const TYPES: ServiceProxyDto['type'][] = ['http', 'https', 'socks4', 'socks5'];

interface FormState { name: string; type: ServiceProxyDto['type']; host: string; port: string; username: string; password: string }
const EMPTY_FORM: FormState = { name: '', type: 'http', host: '', port: '', username: '', password: '' };

function ProxyFormDialog({ editing, open, onOpenChange }: {
  editing: ServiceProxyDto | null;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const { createProxy, updateProxy } = useFbServiceStore.getState();
  const running = useServiceRunning();
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [errors, setErrors] = useState<{ host?: string; port?: string }>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setErrors({});
    setForm(editing
      ? { name: editing.name, type: editing.type, host: editing.host, port: String(editing.port), username: editing.username, password: '' }
      : EMPTY_FORM);
  }, [open, editing]);

  const patch = (p: Partial<FormState>) => setForm((f) => ({ ...f, ...p }));

  const save = async () => {
    const errs = validateProxyForm(form);
    setErrors(errs);
    if (errs.host || errs.port || !running) return;
    const input: ProxyInput = {
      name: form.name.trim(),
      type: form.type,
      host: form.host.trim(),
      port: Number(form.port),
      username: form.username.trim(),
    };
    // Edit: an empty password keeps the stored one.
    if (form.password || !editing) input.password = form.password;
    setSaving(true);
    try {
      const ok = editing ? await updateProxy(editing.id, input) : await createProxy(input);
      if (ok) onOpenChange(false);
    } finally { setSaving(false); }
  };

  const dirty = !editing && (form.host.trim() !== '' || form.name.trim() !== '');
  return (
    <Dialog open={open} onOpenChange={onOpenChange} size="md" dirty={dirty}>
      <DialogHeader>
        <div>
          <DialogTitle>{editing ? 'Sửa proxy' : 'Thêm proxy'}</DialogTitle>
          <DialogDescription>Proxy dùng cho nick seeding của FB Service.</DialogDescription>
        </div>
        <DialogClose />
      </DialogHeader>
      <DialogBody>
        <form className="flex flex-col gap-[1.375rem]" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <FormField label="Tên" htmlFor="fbs-proxy-name" hint="Tên gợi nhớ, ví dụ SG-01.">
            <Input id="fbs-proxy-name" value={form.name} onChange={(e) => patch({ name: e.target.value })} autoFocus />
          </FormField>
          <div className="grid grid-cols-[8rem_1fr_7rem] gap-3">
            <FormField label="Loại" htmlFor="fbs-proxy-type">
              <Select id="fbs-proxy-type" value={form.type} onChange={(e) => patch({ type: e.target.value as FormState['type'] })}>
                {TYPES.map((t) => <option key={t} value={t}>{t.toUpperCase()}</option>)}
              </Select>
            </FormField>
            <FormField label="Địa chỉ" htmlFor="fbs-proxy-host" required error={errors.host}>
              <Input id="fbs-proxy-host" value={form.host} placeholder="103.45.67.89" onChange={(e) => patch({ host: e.target.value })} />
            </FormField>
            <FormField label="Cổng" htmlFor="fbs-proxy-port" required error={errors.port}>
              <Input id="fbs-proxy-port" inputMode="numeric" value={form.port} placeholder="8080" onChange={(e) => patch({ port: e.target.value })} />
            </FormField>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <FormField label="Tên đăng nhập" htmlFor="fbs-proxy-user">
              <Input id="fbs-proxy-user" autoComplete="off" value={form.username} onChange={(e) => patch({ username: e.target.value })} />
            </FormField>
            <FormField
              label="Mật khẩu"
              htmlFor="fbs-proxy-pass"
              hint={editing?.hasPassword ? 'Để trống để giữ mật khẩu cũ.' : undefined}
            >
              <Input id="fbs-proxy-pass" type="password" autoComplete="new-password" value={form.password} onChange={(e) => patch({ password: e.target.value })} />
            </FormField>
          </div>
          <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
        </form>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={() => onOpenChange(false)}>Hủy</Button>
        <Button loading={saving} disabled={!running} title={!running ? STOPPED_HINT : undefined} onClick={() => void save()}>{editing ? 'Lưu' : 'Thêm proxy'}</Button>
      </DialogFooter>
    </Dialog>
  );
}

function ImportDrawer({ onClose }: { onClose: () => void }) {
  const motionRef = useOverlayMotion('drawer-right');
  const proxies = useFbServiceStore((s) => s.proxies);
  const importFromDeplao = useFbServiceStore((s) => s.importFromDeplao);
  const running = useServiceRunning();
  const [list, setList] = useState<ServiceProxyDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    ipc.fbService?.proxies.listDeplao()
      .then((r) => {
        if (!alive) return;
        if (r?.success) setList(r.data || []);
        else setLoadError(r?.error || 'Không tải được proxy của Deplao');
      })
      .catch((err: any) => { if (alive) setLoadError(err?.message || String(err)); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const present = (p: ServiceProxyDto) => proxies.some((s) => isSameProxy(s, p));
  const selectable = (list || []).filter((p) => !present(p));
  const allPicked = selectable.length > 0 && selectable.every((p) => picked.has(p.id));

  const toggle = (id: number, on: boolean) => setPicked((cur) => {
    const next = new Set(cur);
    if (on) next.add(id); else next.delete(id);
    return next;
  });

  const submit = async () => {
    setBusy(true);
    try {
      const r = await importFromDeplao([...picked]);
      if (r) {
        useAppStore.getState().showNotification(
          r.skipped > 0 ? `Đã nhập ${r.imported} proxy, bỏ qua ${r.skipped}` : `Đã nhập ${r.imported} proxy`,
          'success',
        );
        onClose();
      }
    } finally { setBusy(false); }
  };

  return createPortal(
    <div ref={motionRef} className="fixed inset-0 z-[9999] flex justify-end bg-black/60" data-overlay-backdrop onClick={onClose}>
      <aside
        data-overlay-panel
        role="dialog"
        aria-modal="true"
        aria-labelledby="fbs-import-title"
        className="flex h-full w-full max-w-[26rem] flex-col border-l border-border bg-popover text-foreground shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 id="fbs-import-title" className="text-sm font-semibold">Nhập proxy từ Deplao</h2>
          <Button size="icon-sm" variant="ghost" aria-label="Đóng" onClick={onClose}><CloseIcon className="size-4" /></Button>
        </div>
        <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
          <Checkbox
            checked={allPicked}
            indeterminate={!allPicked && picked.size > 0}
            disabled={selectable.length === 0}
            onCheckedChange={(on) => setPicked(on ? new Set(selectable.map((p) => p.id)) : new Set())}
            label="Chọn tất cả"
          />
          <span className="text-xs text-muted-foreground tabular-nums">Đã chọn {picked.size}/{list?.length ?? 0}</span>
        </div>
        <div className="flex-1 space-y-2 overflow-y-auto p-3">
          {loadError && <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{loadError}</p>}
          {!loadError && list === null && <p className="px-1 py-6 text-center text-sm text-muted-foreground">Đang tải…</p>}
          {list && list.length === 0 && (
            <EmptyState compact title="Deplao chưa có proxy" description="Thêm proxy trong Cài đặt của Deplao, hoặc thêm thẳng ở đây." />
          )}
          {list?.map((p) => {
            const has = present(p);
            return (
              <div
                key={p.id}
                className={`flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 ${has ? 'opacity-60' : ''}`}
              >
                <Checkbox
                  checked={has || picked.has(p.id)}
                  disabled={has}
                  onCheckedChange={(on) => toggle(p.id, on)}
                  aria-label={p.name || `${p.host}:${p.port}`}
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{p.name || `${p.host}:${p.port}`}</p>
                  <p className="truncate font-mono text-xs text-muted-foreground">{p.type}://{p.host}:{p.port}</p>
                </div>
                {has && <Badge size="sm">Đã có</Badge>}
              </div>
            );
          })}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          <Button variant="secondary" onClick={onClose}>Hủy</Button>
          <Button loading={busy} disabled={!running || picked.size === 0} title={!running ? STOPPED_HINT : undefined} onClick={() => void submit()}>
            {picked.size > 0 ? `Nhập ${picked.size} proxy` : 'Nhập proxy'}
          </Button>
        </div>
      </aside>
    </div>,
    document.body,
  );
}

export default function ProxyPanel() {
  const proxies = useFbServiceStore((s) => s.proxies);
  const accounts = useFbServiceStore((s) => s.accounts);
  const tests = useFbServiceStore((s) => s.proxyTests);
  const running = useServiceRunning();
  const stoppedTitle = !running ? STOPPED_HINT : undefined;
  const { testProxy, removeProxy } = useFbServiceStore.getState();

  const [query, setQuery] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ServiceProxyDto | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [testing, setTesting] = useState<Set<number>>(new Set());
  const [confirmRemove, setConfirmRemove] = useState<ServiceProxyDto | null>(null);

  const usage = useMemo(() => {
    const m = new Map<number, number>();
    for (const a of accounts) if (a.proxyId != null) m.set(a.proxyId, (m.get(a.proxyId) || 0) + 1);
    return m;
  }, [accounts]);

  const visible = useMemo(() => {
    const q = foldSearchText(query.trim());
    return q ? proxies.filter((p) => foldSearchText(`${p.name} ${p.host}:${p.port} ${p.username}`).includes(q)) : proxies;
  }, [proxies, query]);

  const runTest = async (id: number) => {
    setTesting((s) => new Set(s).add(id));
    try { await testProxy(id); } finally {
      setTesting((s) => { const n = new Set(s); n.delete(id); return n; });
    }
  };

  // The service refuses to remove a proxy that a seeding account uses.
  const removeBlockedBy = confirmRemove ? usage.get(confirmRemove.id) || 0 : 0;

  const openForm = (p: ServiceProxyDto | null) => { setEditing(p); setFormOpen(true); };

  return (
    <div className="mx-auto max-w-[75rem]">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Input
          controlSize="sm"
          className="w-64"
          leftIcon={<SearchIcon className="size-4" />}
          placeholder="Tìm proxy…"
          aria-label="Tìm proxy"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" leftIcon={<DownloadIcon className="size-4" />} disabled={!running} title={stoppedTitle} onClick={() => setImportOpen(true)}>
            Nhập từ Deplao…
          </Button>
          <Button size="sm" leftIcon={<PlusIcon className="size-4" />} disabled={!running} title={stoppedTitle} onClick={() => openForm(null)}>
            Thêm proxy
          </Button>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
        {proxies.length === 0 ? (
          <EmptyState
            icon={<GlobeIcon className="size-6" />}
            title="Chưa có proxy"
            description="Thêm proxy hoặc nhập từ danh sách proxy của Deplao."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-border bg-muted/50">
                  {['Tên', 'Địa chỉ', 'Đăng nhập', 'Trạng thái', 'Đang dùng'].map((h) => (
                    <th key={h} className="h-10 whitespace-nowrap px-4 text-xs font-medium text-muted-foreground">{h}</th>
                  ))}
                  <th className="h-10 px-4 text-right text-xs font-medium text-muted-foreground">Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((p) => {
                  const tb = proxyTestBadge(tests[p.id]);
                  const n = usage.get(p.id) || 0;
                  return (
                    <tr key={p.id} className="border-b border-border last:border-b-0 hover:bg-muted/40">
                      <td className="px-4 py-3 text-sm font-medium text-foreground">{p.name || '—'}</td>
                      <td className="px-4 py-3 font-mono text-13 text-muted-foreground">
                        <span className="text-subtle-foreground">{p.type}://</span>{p.host}:{p.port}
                      </td>
                      <td className="px-4 py-3 text-sm text-foreground">{p.username || '—'}</td>
                      <td className="px-4 py-3">
                        <Badge size="sm" dot={tb.tone !== 'gray'} variant={toneVariant(tb.tone)} title={tb.title}>{tb.label}</Badge>
                      </td>
                      <td className="px-4 py-3 text-sm text-foreground tabular-nums">{n} nick</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-1">
                          <Button size="sm" variant="ghost" loading={testing.has(p.id)} disabled={!running} title={stoppedTitle} onClick={() => void runTest(p.id)}>Kiểm tra</Button>
                          <Tooltip content={running ? 'Sửa' : STOPPED_HINT}>
                            <Button size="icon-sm" variant="ghost" aria-label={`Sửa ${p.name || p.host}`} disabled={!running} onClick={() => openForm(p)}>
                              <EditIcon className="size-4" />
                            </Button>
                          </Tooltip>
                          <Tooltip content={running ? 'Xóa' : STOPPED_HINT}>
                            <Button size="icon-sm" variant="ghost" aria-label={`Xóa ${p.name || p.host}`} disabled={!running}
                              className="text-muted-foreground hover:text-destructive" onClick={() => setConfirmRemove(p)}>
                              <TrashIcon className="size-4" />
                            </Button>
                          </Tooltip>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {visible.length === 0 && (
                  <tr><td colSpan={6} className="px-4 py-8 text-center text-sm text-muted-foreground">Không có proxy khớp từ khóa.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ProxyFormDialog editing={editing} open={formOpen} onOpenChange={setFormOpen} />
      {importOpen && <ImportDrawer onClose={() => setImportOpen(false)} />}

      <Dialog open={confirmRemove !== null} onOpenChange={(v) => { if (!v) setConfirmRemove(null); }} size="sm">
        <DialogHeader>
          <div>
            <DialogTitle>Xóa proxy {confirmRemove?.name || confirmRemove?.host}?</DialogTitle>
            <DialogDescription>
              {removeBlockedBy > 0
                ? `${removeBlockedBy} nick đang dùng proxy này. Đổi proxy của các nick đó ở tab Nick seeding trước khi xóa.`
                : 'Proxy bị xóa khỏi FB Service.'}
            </DialogDescription>
          </div>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setConfirmRemove(null)}>Hủy</Button>
          <Button
            variant="destructive"
            disabled={!running || removeBlockedBy > 0}
            title={stoppedTitle}
            onClick={() => {
              const p = confirmRemove;
              setConfirmRemove(null);
              if (p) void removeProxy(p.id);
            }}
          >
            Xóa
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
