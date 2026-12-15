/**
 * AccountBrowserService.ts
 * One persistent Chromium profile per Facebook account (browser-profiles/<facebook_id>/), always launched through the
 * account's current proxy and with the profile's own device (UA, platform, viewport). Manual browsing and automation
 * share the same running instance: a profile dir may be used by only one Chromium process at a time.
 */

import fs from 'fs';
import path from 'path';
import { resolveLoginProxy, type LoginProxyOption } from './browserLoginProxy';
import { accountProfileDir, SESSION_MARKER } from './browserProfile/profilePaths';
import { deviceHeaders, readDevice, readOrCreateDevice, type BrowserDevice } from './browserProfile/device';
import Logger from '../../utils/Logger';

export interface BrowserContextLike {
  newPage(): Promise<any>;
  pages(): any[];
  addCookies(cookies: any[]): Promise<void>;
  close(): Promise<void>;
  on(event: 'close', fn: () => void): any;
}

export interface AccountBrowserDeps {
  launch(dir: string, opts: Record<string, any>): Promise<BrowserContextLike>;
  profilesRoot(): string;
  resolveAccount(accountId: string): { facebookId: string; internalId: string; proxyId: number | null } | null;
  /** Facebook ids of the Facebook accounts using this proxy. */
  accountsOnProxy(proxyId: number): string[];
  getProxyById(id: number): any | null;
  getCookie(internalId: string): string | null;
  chromeMajor(): Promise<number>;
  busyWaitMs?: number;
  executablePath?(): string;
}

export interface OpenResult {
  success: boolean;
  alreadyOpen?: boolean;
  url?: string;
  error?: string;
}

interface BrowserRecord {
  context: BrowserContextLike;
  headless: boolean;
  proxyKey: string;
}

const BROWSER_ARGS = [
  '--no-sandbox',
  '--disable-blink-features=AutomationControlled',
  '--disk-cache-size=104857600', // 100 MB cache per profile
];

export const BUSY_ERROR = 'Trình duyệt của tài khoản đang được tác vụ tự động sử dụng, thử lại sau.';

export function launchOptions(device: BrowserDevice, proxy: LoginProxyOption | undefined, headless: boolean, executablePath: string): Record<string, any> {
  return {
    executablePath,
    headless,
    args: BROWSER_ARGS,
    userAgent: device.userAgent,
    viewport: device.viewport,
    locale: 'vi-VN',
    timezoneId: 'Asia/Ho_Chi_Minh',
    extraHTTPHeaders: deviceHeaders(device),
    ...(proxy ? { proxy } : {}),
  };
}

/** "a=1; b=2" → Playwright cookies on .facebook.com. */
export function parseCookieString(cookieString: string): any[] {
  return cookieString.split(';').map((s) => s.trim()).filter(Boolean).flatMap((pair) => {
    const idx = pair.indexOf('=');
    if (idx <= 0) return [];
    let value = pair.slice(idx + 1);
    try { value = decodeURIComponent(value); } catch { /* keep raw */ }
    return [{ name: pair.slice(0, idx), value, domain: '.facebook.com', path: '/', secure: true, httpOnly: false, sameSite: 'None' as const }];
  });
}

const proxyKeyOf = (p: LoginProxyOption | undefined) => (p ? `${p.server}|${p.username ?? ''}` : 'direct');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class AccountBrowserService {
  private static instance: AccountBrowserService | null = null;
  private records = new Map<string, BrowserRecord>();
  private launching = new Map<string, Promise<BrowserRecord>>();

  private constructor(private deps: AccountBrowserDeps) {}

  static getInstance(): AccountBrowserService {
    if (!AccountBrowserService.instance) AccountBrowserService.instance = new AccountBrowserService(productionDeps());
    return AccountBrowserService.instance;
  }

  static createForTest(deps: AccountBrowserDeps): AccountBrowserService {
    return new AccountBrowserService(deps);
  }

  /** Opens the account's browser in a window (or focuses it, with a new tab at startUrl). */
  async open(accountId: string, opts: { startUrl?: string } = {}): Promise<OpenResult> {
    try {
      const acc = this.deps.resolveAccount(accountId);
      if (!acc) return { success: false, error: `Không tìm thấy tài khoản Facebook ${accountId}` };
      const proxy = this.resolveProxy(acc.proxyId);

      const deadline = Date.now() + (this.deps.busyWaitMs ?? 60_000);
      for (;;) {
        const pending = this.launching.get(acc.facebookId);
        if (pending) { await pending.catch(() => {}); continue; }
        const rec = this.records.get(acc.facebookId);
        if (!rec) break;
        if (rec.headless) {
          // A headless automation run holds the profile: wait for it to finish
          if (Date.now() >= deadline) return { success: false, error: BUSY_ERROR };
          await sleep(Math.min(500, Math.max(10, deadline - Date.now())));
          continue;
        }
        if (rec.proxyKey !== proxyKeyOf(proxy)) {
          // Proxy changed in Settings while the window was open: never keep browsing on the old IP
          await this.close(acc.facebookId);
          break;
        }
        const page = await rec.context.newPage();
        if (opts.startUrl) await page.goto(opts.startUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await page.bringToFront?.().catch?.(() => {});
        return { success: true, alreadyOpen: true, url: opts.startUrl };
      }

      const rec = await this.launchRecord(acc, proxy, false);
      const page = rec.context.pages()[0] ?? (await rec.context.newPage());
      const url = opts.startUrl || 'https://www.facebook.com/';
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch((err: any) => {
        Logger.warn(`[AccountBrowserService] goto ${url} failed: ${err?.message}`);
      });
      return { success: true, url };
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) };
    }
  }

  /** Runs fn on a page of the account's profile: a tab of the open window, or a headless launch closed afterwards. */
  async withPage<T>(accountId: string, fn: (page: any) => Promise<T>): Promise<T> {
    const acc = this.deps.resolveAccount(accountId);
    if (!acc) throw new Error(`Không tìm thấy tài khoản Facebook ${accountId}`);
    const pending = this.launching.get(acc.facebookId);
    if (pending) await pending.catch(() => {});
    const open = this.records.get(acc.facebookId);
    if (open && !open.headless) {
      const page = await open.context.newPage();
      try { return await fn(page); } finally { await page.close().catch(() => {}); }
    }
    if (open) throw new Error(BUSY_ERROR);
    const rec = await this.launchRecord(acc, this.resolveProxy(acc.proxyId), true);
    try {
      const page = rec.context.pages()[0] ?? (await rec.context.newPage());
      return await fn(page);
    } finally {
      await this.close(acc.facebookId);
    }
  }

  async close(accountId?: string): Promise<void> {
    if (!accountId) return this.closeAll();
    const facebookId = this.deps.resolveAccount(accountId)?.facebookId ?? accountId;
    const rec = this.records.get(facebookId);
    if (!rec) return;
    this.records.delete(facebookId);
    await rec.context.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    const all = [...this.records.values()];
    this.records.clear();
    await Promise.all(all.map((r) => r.context.close().catch(() => {})));
  }

  listOpen(): string[] {
    return [...this.records.keys()];
  }

  isOpen(facebookId: string): boolean {
    return this.records.has(facebookId);
  }

  private resolveProxy(proxyId: number | null): LoginProxyOption | undefined {
    return resolveLoginProxy(proxyId, (id) => this.deps.getProxyById(id));
  }

  private launchRecord(
    acc: { facebookId: string; internalId: string; proxyId: number | null },
    proxy: LoginProxyOption | undefined,
    headless: boolean,
  ): Promise<BrowserRecord> {
    const p = (async () => {
      const dir = accountProfileDir(this.deps.profilesRoot(), acc.facebookId);
      const marker = path.join(dir, SESSION_MARKER);
      const needsSeed = !fs.existsSync(marker);
      const device = readOrCreateDevice(dir, await this.deps.chromeMajor(), this.devicesSharingProxy(acc));
      Logger.log(`[AccountBrowserService] Launching profile ${acc.facebookId} (headless=${headless}, proxy=${proxy ? 'yes' : 'no'})`);
      const context = await this.deps.launch(dir, launchOptions(device, proxy, headless, this.deps.executablePath?.() ?? ''));
      const rec: BrowserRecord = { context, headless, proxyKey: proxyKeyOf(proxy) };
      context.on('close', () => {
        if (this.records.get(acc.facebookId) === rec) this.records.delete(acc.facebookId);
      });
      if (needsSeed) {
        // Accounts added before profiles existed (or by cookie/password): carry the saved session over once
        const cookie = this.deps.getCookie(acc.internalId);
        if (cookie) await context.addCookies(parseCookieString(cookie));
        fs.writeFileSync(marker, String(Date.now()));
      }
      this.records.set(acc.facebookId, rec);
      return rec;
    })();
    this.launching.set(acc.facebookId, p);
    return p.finally(() => this.launching.delete(acc.facebookId));
  }

  private devicesSharingProxy(acc: { facebookId: string; proxyId: number | null }): BrowserDevice[] {
    if (acc.proxyId == null) return [];
    const root = this.deps.profilesRoot();
    return this.deps.accountsOnProxy(acc.proxyId)
      .filter((id) => id !== acc.facebookId && /^\d+$/.test(id))
      .map((id) => readDevice(accountProfileDir(root, id)))
      .filter((d): d is BrowserDevice => !!d);
  }
}

function productionDeps(): AccountBrowserDeps {
  // Required lazily: these pull in Electron / the DB, which unit tests do not load
  const { resolvePlaywrightBrowserPath } = require('./FacebookUtils');
  const { secureGet } = require('../secure/SecureSettingsService');
  const { getChromiumMajor } = require('./browserProfile/chromiumVersion');
  const { profilesRoot } = require('./browserProfile/profilePaths');
  const db = () => require('../database/DatabaseService').default.getInstance();
  return {
    launch: async (dir, opts) => {
      const playwright = await import('playwright');
      return playwright.chromium.launchPersistentContext(dir, opts) as any;
    },
    profilesRoot: () => {
      const wm = require('../../utils/app/WorkspaceManager').default.getInstance();
      return profilesRoot(wm.resolveMediaPath(wm.getRuntimeWorkspace()));
    },
    resolveAccount: (accountId) => {
      const acc = /^\d+$/.test(accountId)
        ? db().getFBAccountByFacebookId(accountId) ?? db().getFBAccount(accountId)
        : db().getFBAccount(accountId);
      if (!acc?.facebook_id) return null;
      const row = db().queryOne('SELECT proxy_id FROM accounts WHERE zalo_id = ?', [acc.facebook_id]);
      return { facebookId: String(acc.facebook_id), internalId: String(acc.id), proxyId: row?.proxy_id ?? null };
    },
    accountsOnProxy: (proxyId) =>
      db().query("SELECT zalo_id FROM accounts WHERE proxy_id = ? AND channel = 'facebook'", [proxyId]).map((r: any) => String(r.zalo_id)),
    getProxyById: (id) => db().getProxyById(id),
    getCookie: (internalId) => secureGet(`fb_cookie_${internalId}`),
    chromeMajor: () => getChromiumMajor(),
    executablePath: () => resolvePlaywrightBrowserPath(),
  };
}

export default AccountBrowserService;
