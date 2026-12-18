import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import type { ServiceDataPaths } from '../core/paths';
import type { SecretBox } from '../core/SecretBox';
import { openServiceDatabase } from '../db/ServiceDatabase';
import type { SqliteDriver } from '../db/sqliteDriver';
import { AccountRepo } from '../accounts/AccountRepo';
import { ProxyRepo } from '../accounts/ProxyRepo';
import { createSessionProvider } from '../accounts/SessionProvider';
import { configureAccountDevice, facebookIdFromCookie } from '../../services/facebook/accountDevice';
import { createAccountBrowserService, type AccountBrowserService } from '../../services/facebook/AccountBrowserService';
import { BrowserLoginService, type BrowserLoginEvent } from '../../services/facebook/BrowserLoginService';
import { toRendererLoginEvent } from '../../services/facebook/browserLoginSave';
import { FacebookAutoCommentService, recoverInterruptedAutoCommentJobs, type AutoCommentEvent } from '../../services/facebook/FacebookAutoCommentService';
import { importLegacyAutoComment } from './legacyImport';
import { importTemplateImage, resolveTemplateImage } from '../../services/facebook/autoCommentFiles';
import { fetchBasicProfileFromHome, fetchFBHomepage } from '../../services/facebook/FacebookSession';
import { getChromiumMajor, knownChromiumMajor } from '../../services/facebook/browserProfile/chromiumVersion';
import { adoptDevice, type BrowserDevice } from '../../services/facebook/browserProfile/device';
import { accountProfileDir } from '../../services/facebook/browserProfile/profilePaths';
import { cleanupLoginTempDirs } from '../../services/facebook/browserProfile/profileStore';
import { createProxyAgent } from '../../utils/connection/ProxyHelper';
import { describeProxyError, testProxyConnection } from '../../utils/connection/proxyTest';

export interface ServiceApp {
  methods: Record<string, (params: any) => Promise<any>>;
  /** Events: 'autoComment' (AutoCommentEvent), 'login' ({ attemptId, event }), 'status' ({ type, ... }). */
  events: EventEmitter;
  start(): Promise<void>;
  stop(): Promise<void>;
  runningJobs(): number;
}

export interface ServiceAppDeps {
  /** SQLite driver (tests pass node:sqlite). */
  driver?: SqliteDriver;
  /** Database file; defaults to paths.db (tests pass ':memory:'). */
  dbFile?: string;
  /** Replaces the Playwright-backed account browser. */
  browser?: AccountBrowserService;
  /** Replaces the Playwright-backed login service. */
  loginService?: Pick<BrowserLoginService, 'start' | 'cancel'>;
  /** Name + avatar of a freshly logged-in account. */
  fetchProfile?: (cookie: string, httpsAgent?: any) => Promise<{ name: string; avatarUrl: string }>;
  chromeMajor?: () => Promise<number>;
}

export interface ServiceAppOptions {
  paths: ServiceDataPaths;
  box: SecretBox;
  version: string;
  browserExecutablePath: string;
  /** Called after `service.stop` has replied; the host process exits from here. */
  onStopRequested?: () => void;
  deps?: ServiceAppDeps;
}

/** ServiceApp.stop budget (stays inside Deplao's 8 s graceful stop window together with the server close). */
const STOP_JOBS_WAIT_MS = 4000;
const STOP_BROWSERS_WAIT_MS = 2000;

function withTimeout(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p.then(() => undefined), new Promise<void>((r) => { timer = setTimeout(r, ms); })])
    .finally(() => { if (timer) clearTimeout(timer); });
}

const IMAGE_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
};

async function defaultFetchProfile(cookie: string, httpsAgent?: any): Promise<{ name: string; avatarUrl: string }> {
  return fetchBasicProfileFromHome(await fetchFBHomepage(cookie, httpsAgent));
}

export function createServiceApp(opts: ServiceAppOptions): ServiceApp {
  const { paths, box } = opts;
  const deps = opts.deps ?? {};
  const events = new EventEmitter();
  const startedAt = Date.now();

  // Must precede anything that builds a FacebookSession: keeps device lookup off Electron/WorkspaceManager.
  configureAccountDevice({ profilesRoot: () => paths.profiles, chromeMajor: knownChromiumMajor });

  for (const dir of [paths.root, paths.profiles, paths.images, paths.posts]) fs.mkdirSync(dir, { recursive: true });

  const db = openServiceDatabase(deps.dbFile ?? paths.db, deps.driver);
  const accounts = new AccountRepo(db, box);
  const proxies = new ProxyRepo(db, box, accounts);
  const sessions = createSessionProvider({ accounts, proxies });
  const chromeMajor = deps.chromeMajor ?? (() => getChromiumMajor());

  const browser: AccountBrowserService = deps.browser ?? createAccountBrowserService({
    profilesRoot: () => paths.profiles,
    resolveAccount: (accountId) => {
      const acc = accounts.get(accountId) ?? accounts.getByFacebookId(accountId);
      return acc ? { facebookId: acc.facebookId, internalId: acc.id, proxyId: acc.proxyId } : null;
    },
    accountsOnProxy: (proxyId) => accounts.accountsOnProxy(proxyId),
    getProxyById: (id) => proxies.get(id),
    getCookie: (internalId) => accounts.getCookie(internalId),
    chromeMajor,
    executablePath: () => opts.browserExecutablePath,
    launch: async (dir, launchOpts) => {
      const { chromium } = await import('playwright');
      return (await chromium.launchPersistentContext(dir, launchOpts)) as any;
    },
  });

  const loginService = deps.loginService ?? new BrowserLoginService({
    getProxyById: (id) => proxies.get(id),
    browser,
    profilesRoot: () => paths.profiles,
    executablePath: () => opts.browserExecutablePath,
    chromeMajor,
  });
  const fetchProfile = deps.fetchProfile ?? defaultFetchProfile;

  const autoComment = new FacebookAutoCommentService({
    db,
    sessions,
    browser,
    imageDir: () => paths.images,
    postsDir: () => paths.posts,
    emit: (e: AutoCommentEvent) => {
      events.emit('autoComment', e);
      if (e.type === 'account-health') events.emit('status', { type: 'account-health', accountId: e.accountId, state: e.state, reason: e.reason });
    },
  });

  const accountsChanged = () => events.emit('status', { type: 'accounts-changed' });
  const proxiesChanged = () => events.emit('status', { type: 'proxies-changed' });

  async function saveBrowserLogin(ev: Extract<BrowserLoginEvent, { kind: 'success' }>, proxyId: number | null) {
    let name = ev.name || ev.facebookId;
    let avatarUrl = '';
    try {
      const proxy = proxyId != null ? proxies.get(proxyId) : null;
      const profile = await fetchProfile(ev.cookie, proxy ? createProxyAgent(proxy) : undefined);
      if (profile.name) name = profile.name;
      if (profile.avatarUrl) avatarUrl = profile.avatarUrl;
    } catch { /* keep what the login gave */ }
    const acc = accounts.saveLogin({ facebookId: ev.facebookId, name, avatarUrl, cookie: ev.cookie, proxyId });
    sessions.invalidate(acc.id);
    accountsChanged();
    return { success: true, facebookId: acc.facebookId, name: acc.name };
  }

  const methods: ServiceApp['methods'] = {
    'service.health': async () => ({ version: opts.version, pid: process.pid, startedAt, runningJobs: app.runningJobs() }),
    'service.stop': async () => {
      setTimeout(() => opts.onStopRequested?.(), 10);
      return { ok: true };
    },

    'accounts.list': async () => accounts.list(),
    'accounts.startLogin': async ({ proxyId }: { proxyId?: number | null } = {}) => {
      const pid = proxyId ?? null;
      let resolveId!: (id: string) => void;
      const idReady = new Promise<string>((r) => { resolveId = r; });
      const { sessionId } = await loginService.start({ proxyId: pid }, (ev) => {
        void (async () => {
          const attemptId = await idReady;
          const event = await toRendererLoginEvent(ev, (_cookie) =>
            ev.kind === 'success' ? saveBrowserLogin(ev, pid) : Promise.resolve({ success: false }));
          events.emit('login', { attemptId, event });
        })();
      });
      resolveId(sessionId);
      return { attemptId: sessionId };
    },
    // "Lấy nick từ Deplao": a copy of a messaging account's saved session. The same proxy and device come along, so
    // Facebook keeps seeing one machine. Importing again refreshes the session.
    'accounts.importLogin': async (p: {
      facebookId: string; name?: string; avatarUrl?: string; cookie: string; proxy?: any; device?: BrowserDevice | null;
    }) => {
      const facebookId = String(p?.facebookId || '');
      const cookie = String(p?.cookie || '');
      if (!/^\d+$/.test(facebookId) || facebookIdFromCookie(cookie) !== facebookId) throw new Error('Phiên đăng nhập của nick không hợp lệ, hãy đăng nhập lại trong Deplao');
      let proxyId: number | null = null;
      if (p.proxy) {
        proxies.importMany([p.proxy]);
        const same = proxies.list().find((x) => x.type === p.proxy.type && x.host === p.proxy.host
          && Number(x.port) === Number(p.proxy.port) && (x.username ?? '') === (p.proxy.username ?? ''));
        if (!same) throw new Error('Không nhập được proxy của nick');
        proxyId = same.id;
        proxiesChanged();
      }
      const known = accounts.getByFacebookId(facebookId);
      if (known) await browser.close(known.id);
      if (p.device) adoptDevice(accountProfileDir(paths.profiles, facebookId), p.device);
      // The browser profile must take the new session, not keep an old one.
      browser.invalidateSession(facebookId);
      const acc = accounts.saveLogin({ facebookId, name: p.name || facebookId, avatarUrl: p.avatarUrl || '', cookie, proxyId });
      const checked = await sessions.check(acc.id);
      accountsChanged();
      return { id: acc.id, ...checked };
    },
    'accounts.cancelLogin': async ({ attemptId }: { attemptId: string }) => {
      await loginService.cancel(attemptId);
      return { ok: true };
    },
    'accounts.setProxy': async ({ id, proxyId }: { id: string; proxyId: number | null }) => {
      if (!accounts.get(id)) throw new Error('Không tìm thấy nick seeding');
      if (proxyId != null && !proxies.get(proxyId)) throw new Error('Không tìm thấy proxy');
      accounts.setProxy(id, proxyId ?? null);
      sessions.invalidate(id);
      accountsChanged();
      return { ok: true };
    },
    'accounts.check': async ({ id }: { id: string }) => {
      const result = await sessions.check(id);
      accountsChanged();
      return result;
    },
    'accounts.remove': async ({ id }: { id: string }) => {
      await browser.close(id).catch(() => {});
      accounts.remove(id);
      sessions.invalidate(id);
      accountsChanged();
      return { ok: true };
    },
    'accounts.openBrowser': async ({ id }: { id: string }) => browser.open(id),
    'accounts.closeBrowser': async ({ id }: { id: string }) => {
      await browser.close(id);
      return { ok: true };
    },

    'proxies.list': async () => proxies.listPublic(),
    'proxies.create': async (p: any) => {
      const { password, ...pub } = proxies.create(p);
      proxiesChanged();
      return { ...pub, hasPassword: !!password };
    },
    'proxies.update': async ({ id, patch }: { id: number; patch: any }) => {
      const updated = proxies.update(id, patch ?? {});
      if (!updated) throw new Error('Không tìm thấy proxy');
      // A changed proxy must apply to the next session of every account on it
      for (const a of accounts.list()) if (a.proxyId === id) sessions.invalidate(a.id);
      const { password, ...pub } = updated;
      proxiesChanged();
      return { ...pub, hasPassword: !!password };
    },
    'proxies.remove': async ({ id }: { id: number }) => {
      proxies.remove(id);
      proxiesChanged();
      return { ok: true };
    },
    'proxies.test': async ({ id }: { id: number }) => {
      const proxy = proxies.get(id);
      if (!proxy) throw new Error('Không tìm thấy proxy');
      try {
        return await testProxyConnection(proxy);
      } catch (err) {
        const { code, message } = describeProxyError(err, proxy, 'request');
        return { ok: false, code, error: message };
      }
    },
    'proxies.import': async ({ proxies: list }: { proxies: any[] }) => {
      const result = proxies.importMany(Array.isArray(list) ? list : []);
      proxiesChanged();
      return result;
    },

    'legacy.importAutoComment': async (b: any) => importLegacyAutoComment(db, paths.images, b),
    'autoComment.getConfigs': async () => autoComment.getConfigs(),
    'autoComment.getConfig': async ({ id }: { id: string }) => autoComment.getConfig(id),
    'autoComment.saveConfig': async (config: any) => autoComment.saveConfig(config ?? {}),
    'autoComment.deleteConfig': async ({ id }: { id: string }) => { autoComment.deleteConfig(id); return { ok: true }; },
    'autoComment.getLogs': async ({ configId, limit }: { configId: string; limit?: number }) => autoComment.getLogs(configId, limit),
    'autoComment.runNow': async ({ configId }: { configId: string }) => autoComment.runNow(configId),
    'autoComment.runJobNow': async ({ configId }: { configId: string }) => autoComment.runJobNow(configId),
    'autoComment.cancelJob': async ({ jobId }: { jobId: string }) => autoComment.cancelJob(jobId),
    'autoComment.stopFlow': async ({ configId }: { configId: string }) => autoComment.stopFlow(configId),
    'autoComment.getJobs': async (p: any) => autoComment.getJobs(p ?? {}),
    'autoComment.getJob': async ({ id }: { id: string }) => autoComment.getJob(id),
    'autoComment.getJobLogs': async ({ jobId }: { jobId: string }) => autoComment.getJobLogs(jobId),
    'autoComment.getLimits': async ({ accountId }: { accountId: string }) => autoComment.getLimits(String(accountId || '')),
    'autoComment.setLimits': async ({ accountId, limits }: { accountId: string; limits: any }) => autoComment.setLimits(String(accountId || ''), limits ?? {}),
    'autoComment.getQuota': async ({ accountId }: { accountId: string }) => autoComment.getQuota(String(accountId || '')),
    'autoComment.getStatus': async () => autoComment.getStatus(),
    'autoComment.getWorkerStatus': async () => autoComment.getWorkerStatus(),
    'autoComment.startWorker': async () => { autoComment.start(); return { ok: true }; },
    'autoComment.stopWorker': async () => { autoComment.stop(); return { ok: true }; },
    'autoComment.checkAccountSession': async ({ accountId }: { accountId: string }) => autoComment.checkAccountSession(accountId),
    'autoComment.resolveGroup': async (p: any) => autoComment.resolveGroup(String(p?.accountId || ''), p?.group),
    'autoComment.fetchGroupPostsForVerification': async (p: any) =>
      autoComment.fetchGroupPostsForVerification(p.accountId, p.groupId, p.limit, p.feedType),
    'autoComment.fetchGroupPosts': async (p: any) => autoComment.fetchGroupPosts(p.accountId, p.groupId, p.limit, p.feedType),
    'autoComment.importTemplateImage': async ({ sourcePath }: { sourcePath: string }) => ({
      filePath: await importTemplateImage(sourcePath, paths.images),
    }),
    'autoComment.getTemplateImagePreview': async ({ filePath }: { filePath: string }) => {
      const abs = path.isAbsolute(filePath) ? filePath : path.join(paths.images, filePath);
      const checked = await resolveTemplateImage(abs, paths.images);
      const mime = IMAGE_MIME[path.extname(checked).toLowerCase()] || 'application/octet-stream';
      return `data:${mime};base64,${(await fs.promises.readFile(checked)).toString('base64')}`;
    },
  };

  const app: ServiceApp = {
    methods,
    events,
    async start() {
      cleanupLoginTempDirs(paths.profiles);
      autoComment.start();
    },
    async stop() {
      // Worker first and bounded: in-flight jobs are cancelled and get a short wait, so nothing posts after a stop
      await autoComment.shutdown(STOP_JOBS_WAIT_MS).catch(() => {});
      await withTimeout(browser.closeAll().catch(() => {}), STOP_BROWSERS_WAIT_MS);
      // Nothing is running any more: leave no job 'running'/'pending' behind
      try { recoverInterruptedAutoCommentJobs(db); } catch { /* db already closed */ }
      try { db.close(); } catch { /* already closed */ }
    },
    // Queued jobs count too: a restart-when-idle must not fail jobs that are waiting for their account
    runningJobs: () => { const w = autoComment.getWorkerStatus(); return w.runningCount + w.pendingCount; },
  };
  return app;
}
