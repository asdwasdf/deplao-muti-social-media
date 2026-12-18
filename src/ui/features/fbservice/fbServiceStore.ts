/**
 * FB Service state for the renderer: service status, seeding accounts, proxies, auto-comment flows and per-nick quotas.
 *
 * FB Service is local-only and global (not per workspace), so this store calls `ipc` directly instead of DataAccessor.
 * Every `ipc.fbService.*` call resolves to `{ success, data?, error? }`; `ipc.autoComment.*` keeps its legacy shapes.
 *
 * Calls that reach the service go through Deplao's `ensureRunning`, which starts a stopped service. Reloads are therefore
 * skipped unless the status is `running`, so pressing "Dừng" is not undone by the next refresh.
 */
import { create } from 'zustand';
import ipc, {
  type AutoCommentLimitsDto,
  type FbServiceEventDto,
  type FbServiceStatusDto,
  type SeedingAccountDto,
  type ServiceProxyDto,
} from '@/lib/ipc';
import { useAppStore } from '@/store/app/appStore';
import type { AutoCommentQuotaView } from '../autocomment/limitView';
import { loadSeedingAccounts } from '../autocomment/loadAccounts';
import { STOPPED_HINT, canAct, eventRefreshTargets, type AutoCommentConfig, type ProxyTestResult } from './fbServiceHelpers';

export interface LoginAttempt {
  attemptId: string | null;
  stage: string;
}

export type ProxyInput = Omit<ServiceProxyDto, 'id' | 'hasPassword'> & { password?: string };

interface FbServiceState {
  status: FbServiceStatusDto;
  accounts: SeedingAccountDto[];
  proxies: ServiceProxyDto[];
  flows: AutoCommentConfig[];
  quotas: Record<string, AutoCommentQuotaView>;
  /** Accounts whose browser this session opened (the service has no list-open-browsers call). */
  openBrowsers: Record<string, true>;
  /** Proxy test results of this session only (not persisted). */
  proxyTests: Record<number, ProxyTestResult>;
  login: LoginAttempt | null;
  loaded: boolean;
  /** Bumped on every auto-comment job event, so views showing jobs can reload them. */
  jobTick: number;

  refresh: () => Promise<void>;
  refreshStatus: () => Promise<void>;
  refreshAccounts: () => Promise<void>;
  refreshProxies: () => Promise<void>;
  refreshFlows: () => Promise<void>;
  refreshQuotas: () => Promise<void>;
  /** Subscribes to `fbService:event`; returns the unsubscribe function. */
  connect: () => () => void;

  stop: () => Promise<boolean>;
  restart: () => Promise<boolean>;
  startLogin: (proxyId: number | null) => Promise<boolean>;
  cancelLogin: () => Promise<void>;
  setAccountProxy: (id: string, proxyId: number | null) => Promise<boolean>;
  checkAccount: (id: string) => Promise<boolean>;
  removeAccount: (id: string) => Promise<boolean>;
  /** Copies a Deplao messaging account's session into the seeding pool (again = refresh it). */
  importAccountFromDeplao: (facebookId: string) => Promise<boolean>;
  openBrowser: (id: string) => Promise<boolean>;
  closeBrowser: (id: string) => Promise<boolean>;
  setLimits: (accountId: string, limits: AutoCommentLimitsDto) => Promise<boolean>;
  createProxy: (input: ProxyInput) => Promise<boolean>;
  updateProxy: (id: number, patch: Partial<ProxyInput>) => Promise<boolean>;
  removeProxy: (id: number) => Promise<boolean>;
  testProxy: (id: number) => Promise<void>;
  importFromDeplao: (ids: number[]) => Promise<{ imported: number; skipped: number } | null>;
  saveFlow: (config: AutoCommentConfig) => Promise<boolean>;
}

type Envelope<T> = { success: boolean; data?: T; error?: string } | undefined;

function notify(message: string, type: 'success' | 'error' | 'info' | 'warning' = 'error') {
  useAppStore.getState().showNotification(message, type);
}

/** Unwraps an `fbService` envelope; shows the error and returns undefined on failure. */
async function call<T>(p: Promise<Envelope<T>> | undefined, fallbackError: string): Promise<{ ok: true; data: T } | { ok: false }> {
  try {
    const r = await p;
    if (r?.success) return { ok: true, data: r.data as T };
    notify(r?.error || fallbackError);
  } catch (err: any) {
    notify(err?.message || fallbackError);
  }
  return { ok: false };
}

const isRunning = canAct;

/** True (and says so) when the service is not running: the action would start a stopped service. */
function blocked(): boolean {
  if (canAct(useFbServiceStore.getState().status)) return false;
  notify(STOPPED_HINT, 'warning');
  return true;
}

/** One switch for every action control in the FB Service screens. */
export const useServiceRunning = () => useFbServiceStore((s) => canAct(s.status));

export const useFbServiceStore = create<FbServiceState>((set, get) => ({
  status: { state: 'starting' },
  accounts: [],
  proxies: [],
  flows: [],
  quotas: {},
  openBrowsers: {},
  proxyTests: {},
  login: null,
  loaded: false,
  jobTick: 0,

  refresh: async () => {
    await get().refreshStatus();
    if (!isRunning(get().status)) { set({ loaded: true }); return; }
    await Promise.all([get().refreshAccounts(), get().refreshProxies(), get().refreshFlows()]);
    set({ loaded: true });
  },

  refreshStatus: async () => {
    // A preload without the FB Service API (old main/preload build) would otherwise leave "Đang khởi động" forever.
    if (!ipc.fbService) { applyStatus({ state: 'stopped', error: 'Bản Deplao này chưa có FB Service' }); return; }
    try {
      const r = await ipc.fbService?.getStatus();
      if (r?.success && r.data) applyStatus(r.data);
    } catch { /* keep the last known status */ }
  },

  refreshAccounts: async () => {
    if (!isRunning(get().status) || !ipc.fbService) return;
    const { accounts } = await loadSeedingAccounts(ipc);
    if (accounts) {
      set({ accounts });
      await get().refreshQuotas();
    }
  },

  refreshProxies: async () => {
    if (!isRunning(get().status)) return;
    try {
      const r = await ipc.fbService?.proxies.list();
      if (r?.success && r.data) set({ proxies: r.data });
    } catch { /* keep the last list */ }
  },

  refreshFlows: async () => {
    if (!isRunning(get().status)) return;
    try {
      const r = await ipc.autoComment?.getConfigs();
      if (r?.success) set({ flows: r.configs || [] });
    } catch { /* keep the last list */ }
    await get().refreshQuotas();
  },

  refreshQuotas: async () => {
    if (!isRunning(get().status)) return;
    const next: Record<string, AutoCommentQuotaView> = {};
    await Promise.all(get().accounts.map(async (a) => {
      try {
        const r = await ipc.autoComment?.getQuota({ accountId: a.id });
        if (r?.success && r.quota) next[a.id] = r.quota;
      } catch { /* skip this account */ }
    }));
    set({ quotas: next });
  },

  connect: () => {
    let quotaTimer: ReturnType<typeof setTimeout> | null = null;
    const off = ipc.fbService?.onEvent((e: FbServiceEventDto) => {
      // A manager status: applyStatus reloads everything when the service comes (back) up.
      if (e.channel === 'status' && typeof e.payload?.state === 'string') { applyStatus(e.payload); return; }
      if (e.channel === 'login') applyLogin(e.payload);
      if (e.channel === 'autoComment' && e.payload?.type === 'job') set((s) => ({ jobTick: s.jobTick + 1 }));
      const targets = eventRefreshTargets(e);
      if (targets.includes('accounts')) void get().refreshAccounts();
      if (targets.includes('proxies')) void get().refreshProxies();
      if (targets.includes('flows')) void get().refreshFlows();
      if (targets.includes('quotas') && !quotaTimer) {
        // Job events come in bursts; one quota reload per second is enough.
        quotaTimer = setTimeout(() => { quotaTimer = null; void get().refreshQuotas(); }, 1000);
      }
    });
    return () => { off?.(); if (quotaTimer) clearTimeout(quotaTimer); };
  },

  stop: async () => {
    const r = await call(ipc.fbService?.stop(), 'Không dừng được FB Service');
    await get().refreshStatus();
    return r.ok;
  },

  restart: async () => {
    set({ status: { ...get().status, state: 'starting' } });
    const r = await call(ipc.fbService?.restart(), 'Không khởi động lại được FB Service');
    await get().refresh();
    return r.ok;
  },

  startLogin: async (proxyId) => {
    if (blocked()) return false;
    set({ login: { attemptId: null, stage: 'opening' } });
    const r = await call(ipc.fbService?.accounts.startLogin({ proxyId }), 'Không mở được cửa sổ đăng nhập');
    if (!r.ok) { set({ login: null }); return false; }
    // Events can arrive before the id; keep the stage they set.
    set((s) => ({ login: s.login ? { ...s.login, attemptId: r.data.attemptId } : null }));
    return true;
  },

  cancelLogin: async () => {
    const attemptId = get().login?.attemptId;
    set({ login: null });
    // The login window died with the service; calling it would start the service again.
    if (attemptId && isRunning(get().status)) await call(ipc.fbService?.accounts.cancelLogin({ attemptId }), 'Không hủy được đăng nhập');
  },

  setAccountProxy: async (id, proxyId) => {
    if (blocked()) return false;
    const r = await call(ipc.fbService?.accounts.setProxy({ id, proxyId }), 'Không đổi được proxy');
    await get().refreshAccounts();
    return r.ok;
  },

  checkAccount: async (id) => {
    if (blocked()) return false;
    const r = await call(ipc.fbService?.accounts.check({ id }), 'Không kiểm tra được nick');
    await get().refreshAccounts();
    return r.ok;
  },

  removeAccount: async (id) => {
    if (blocked()) return false;
    const r = await call(ipc.fbService?.accounts.remove({ id }), 'Không xóa được nick');
    if (r.ok) set((s) => { const { [id]: _, ...rest } = s.openBrowsers; return { openBrowsers: rest }; });
    await Promise.all([get().refreshAccounts(), get().refreshFlows()]);
    return r.ok;
  },

  importAccountFromDeplao: async (facebookId) => {
    if (blocked()) return false;
    const r = await call(ipc.fbService?.accounts.importFromDeplao({ facebookId }), 'Không lấy được nick từ Deplao');
    await Promise.all([get().refreshAccounts(), get().refreshProxies()]);
    if (!r.ok) return false;
    if (r.data.state === 'verified') notify('Đã thêm nick seeding từ Deplao', 'success');
    else notify(`Đã thêm nick nhưng phiên đăng nhập có vấn đề: ${r.data.reason || 'hãy đăng nhập lại trong Deplao'}`, 'warning');
    return true;
  },

  openBrowser: async (id) => {
    if (blocked()) return false;
    const r = await call(ipc.fbService?.accounts.openBrowser({ id }), 'Không mở được trình duyệt');
    if (r.ok) set((s) => ({ openBrowsers: { ...s.openBrowsers, [id]: true } }));
    return r.ok;
  },

  closeBrowser: async (id) => {
    if (blocked()) return false;
    const r = await call(ipc.fbService?.accounts.closeBrowser({ id }), 'Không đóng được trình duyệt');
    if (r.ok) set((s) => { const { [id]: _, ...rest } = s.openBrowsers; return { openBrowsers: rest }; });
    return r.ok;
  },

  setLimits: async (accountId, limits) => {
    if (blocked()) return false;
    try {
      const r = await ipc.autoComment.setLimits({ accountId, limits });
      if (!r?.success) { notify(r?.error || 'Không lưu được giới hạn'); return false; }
    } catch (err: any) {
      notify(err?.message || 'Không lưu được giới hạn');
      return false;
    }
    await get().refreshQuotas();
    return true;
  },

  createProxy: async (input) => {
    if (blocked()) return false;
    const r = await call(ipc.fbService?.proxies.create(input), 'Không thêm được proxy');
    await get().refreshProxies();
    return r.ok;
  },

  updateProxy: async (id, patch) => {
    if (blocked()) return false;
    const r = await call(ipc.fbService?.proxies.update({ id, patch }), 'Không lưu được proxy');
    if (r.ok) set((s) => { const { [id]: _, ...rest } = s.proxyTests; return { proxyTests: rest }; });
    await get().refreshProxies();
    return r.ok;
  },

  removeProxy: async (id) => {
    if (blocked()) return false;
    const r = await call(ipc.fbService?.proxies.remove({ id }), 'Không xóa được proxy');
    await Promise.all([get().refreshProxies(), get().refreshAccounts()]);
    return r.ok;
  },

  testProxy: async (id) => {
    if (blocked()) return;
    try {
      const r = await ipc.fbService?.proxies.test({ id });
      const result: ProxyTestResult = r?.success && r.data
        ? { ok: !!r.data.ok, ms: r.data.ms, error: r.data.error }
        : { ok: false, error: r?.error || 'Không kiểm tra được proxy' };
      set((s) => ({ proxyTests: { ...s.proxyTests, [id]: result } }));
    } catch (err: any) {
      set((s) => ({ proxyTests: { ...s.proxyTests, [id]: { ok: false, error: err?.message || String(err) } } }));
    }
  },

  importFromDeplao: async (ids) => {
    if (blocked()) return null;
    const r = await call(ipc.fbService?.proxies.importFromDeplao({ ids }), 'Không nhập được proxy');
    await get().refreshProxies();
    return r.ok ? r.data : null;
  },

  saveFlow: async (config) => {
    if (blocked()) return false;
    try {
      const r = await ipc.autoComment.saveConfig(config);
      if (!r?.success) { notify(r?.error || 'Không lưu được flow'); return false; }
    } catch (err: any) {
      notify(err?.message || 'Không lưu được flow');
      return false;
    }
    await get().refreshFlows();
    return true;
  },
}));

function applyStatus(status: FbServiceStatusDto) {
  const prev = useFbServiceStore.getState().status;
  // Browsers die with the service: forget them when it is no longer running.
  // A pending login window dies with it too.
  const stopped = !canAct(status);
  useFbServiceStore.setState({ status, ...(stopped ? { openBrowsers: {}, login: null } : {}) });
  if (prev.state !== 'running' && status.state === 'running') void useFbServiceStore.getState().refresh();
}

function applyLogin(payload: { attemptId?: string; event?: { kind: string; message?: string; name?: string } }) {
  const { login } = useFbServiceStore.getState();
  if (!login || !payload?.event) return;
  // Before startLogin resolves the id is unknown; take the first attempt's events.
  if (login.attemptId && payload.attemptId && payload.attemptId !== login.attemptId) return;
  const ev = payload.event;
  if (ev.kind === 'success') {
    useFbServiceStore.setState({ login: null });
    notify(`Đã thêm nick ${ev.name || ''}`.trim(), 'success');
  } else if (ev.kind === 'error') {
    useFbServiceStore.setState({ login: null });
    notify(ev.message || 'Đăng nhập thất bại');
  } else if (ev.kind === 'cancelled') {
    useFbServiceStore.setState({ login: null });
  } else {
    useFbServiceStore.setState({ login: { attemptId: login.attemptId ?? payload.attemptId ?? null, stage: ev.kind } });
  }
}
