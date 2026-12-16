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
import { deviceHeaders, readDevice, readOrCreateDevice, recordClientHints, type BrowserDevice } from './browserProfile/device';
import { promoteLoginProfile, removeDirQuiet } from './browserProfile/profileStore';
import Logger from '../../utils/Logger';

export interface BrowserContextLike {
  newPage(): Promise<any>;
  pages(): any[];
  addCookies(cookies: any[]): Promise<void>;
  close(): Promise<void>;
  on(event: 'close', fn: () => void): any;
  on(event: 'request', fn: (req: any) => void): any;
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

export function launchOptions(
  device: BrowserDevice,
  proxy: LoginProxyOption | undefined,
  headless: boolean,
  executablePath: string,
  profileDir: string,
): Record<string, any> {
  return {
    executablePath,
    headless,
    // Keep the disk cache inside the profile: on Linux Chromium otherwise writes it under ~/.cache, where it is never
    // moved with the profile nor deleted with it
    args: [...BROWSER_ARGS, `--disk-cache-dir=${path.join(profileDir, 'DiskCache')}`],
    userAgent: device.userAgent,
    viewport: device.viewport,
    locale: 'vi-VN',
    timezoneId: 'Asia/Ho_Chi_Minh',
    extraHTTPHeaders: {
      ...deviceHeaders(device),
      // Headless Chromium adds "HeadlessChrome" to its brands: send what the visible browser recorded instead
      ...(headless && device.secChUa ? { 'sec-ch-ua': device.secChUa } : {}),
    },
    ...(proxy ? { proxy } : {}),
  };
}

/**
 * Visible browsers only: remember the sec-ch-ua Chromium really sends to Facebook, so the messaging client and headless
 * runs can send the same one.
 */
export function recordClientHintsFrom(context: BrowserContextLike, profileDir: string): void {
  let last = '';
  context.on('request', (req: any) => {
    try {
      if (!/^https:\/\/([a-z0-9-]+\.)*facebook\.com\//i.test(req.url())) return;
      const value = req.headers()['sec-ch-ua'];
      if (!value || value === last || /HeadlessChrome/i.test(value)) return;
      last = value;
      recordClientHints(profileDir, value);
    } catch { /* never break browsing over this */ }
  });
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

export const proxyKeyOf = (p: LoginProxyOption | undefined) => (p ? `${p.server}|${p.username ?? ''}` : 'direct');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class AccountBrowserService {
  private static instance: AccountBrowserService | null = null;
  private records = new Map<string, BrowserRecord>();
  /** Per-account chain: launch, close and profile swap of one account never overlap (one Chromium per profile dir). */
  private locks = new Map<string, Promise<unknown>>();

  constructor(private deps: AccountBrowserDeps) {}

  static getInstance(): AccountBrowserService {
    if (!AccountBrowserService.instance) AccountBrowserService.instance = new AccountBrowserService(productionDeps());
    return AccountBrowserService.instance;
  }

  static createForTest(deps: AccountBrowserDeps): AccountBrowserService {
    return createAccountBrowserService(deps);
  }

  private exclusive<T>(facebookId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(facebookId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    this.locks.set(facebookId, tail);
    void tail.then(() => { if (this.locks.get(facebookId) === tail) this.locks.delete(facebookId); });
    return run;
  }

  /** Opens the account's browser in a window (or focuses it, with a new tab at startUrl). */
  async open(accountId: string, opts: { startUrl?: string } = {}): Promise<OpenResult> {
    try {
      const acc = this.deps.resolveAccount(accountId);
      if (!acc) return { success: false, error: `Không tìm thấy tài khoản Facebook ${accountId}` };
      const proxy = this.resolveProxy(acc.proxyId);

      const deadline = Date.now() + (this.deps.busyWaitMs ?? 60_000);
      for (;;) {
        const result = await this.exclusive(acc.facebookId, async (): Promise<OpenResult | 'busy'> => {
          const rec = this.records.get(acc.facebookId);
          if (rec?.headless) return 'busy';
          if (rec && rec.proxyKey === proxyKeyOf(proxy)) {
            const page = await rec.context.newPage();
            if (opts.startUrl) await page.goto(opts.startUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
            await page.bringToFront?.().catch?.(() => {});
            return { success: true, alreadyOpen: true, url: opts.startUrl };
          }
          // Proxy changed in Settings while the window was open: never keep browsing on the old IP
          if (rec) await this.closeLocked(acc.facebookId);
          const fresh = await this.launchLocked(acc, proxy, false);
          const page = fresh.context.pages()[0] ?? (await fresh.context.newPage());
          const url = opts.startUrl || 'https://www.facebook.com/';
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch((err: any) => {
            Logger.warn(`[AccountBrowserService] goto ${url} failed: ${err?.message}`);
          });
          return { success: true, url };
        });
        if (result !== 'busy') return result;
        // A headless automation run holds the profile: wait for it to finish
        if (Date.now() >= deadline) return { success: false, error: BUSY_ERROR };
        await sleep(Math.min(500, Math.max(10, deadline - Date.now())));
      }
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) };
    }
  }

  /** Runs fn on a page of the account's profile: a tab of the open window, or a headless launch closed afterwards. */
  async withPage<T>(accountId: string, fn: (page: any) => Promise<T>): Promise<T> {
    const acc = this.deps.resolveAccount(accountId);
    if (!acc) throw new Error(`Không tìm thấy tài khoản Facebook ${accountId}`);
    const proxy = this.resolveProxy(acc.proxyId);
    const { page, launched } = await this.exclusive(acc.facebookId, async () => {
      const open = this.records.get(acc.facebookId);
      if (open?.headless) throw new Error(BUSY_ERROR);
      if (open && open.proxyKey !== proxyKeyOf(proxy)) {
        throw new Error('Trình duyệt của tài khoản đang mở với proxy cũ. Đóng cửa sổ rồi thử lại để chạy qua proxy mới.');
      }
      if (open) return { page: await open.context.newPage(), launched: null as BrowserRecord | null };
      const rec = await this.launchLocked(acc, proxy, true);
      return { page: rec.context.pages()[0] ?? (await rec.context.newPage()), launched: rec };
    });
    try {
      return await fn(page);
    } finally {
      if (launched) {
        await this.exclusive(acc.facebookId, async () => {
          if (this.records.get(acc.facebookId) === launched) await this.closeLocked(acc.facebookId);
        });
      } else {
        await page.close().catch(() => {});
      }
    }
  }

  async close(accountId?: string): Promise<void> {
    if (!accountId) return this.closeAll();
    const facebookId = this.deps.resolveAccount(accountId)?.facebookId ?? accountId;
    await this.exclusive(facebookId, () => this.closeLocked(facebookId));
  }

  /** Closes every account browser, including ones still launching. */
  async closeAll(): Promise<void> {
    const ids = new Set([...this.records.keys(), ...this.locks.keys()]);
    await Promise.all([...ids].map((id) => this.exclusive(id, () => this.closeLocked(id))));
  }

  /**
   * Makes a finished browser login's profile the account's profile (re-login replaces the old one). Waits for and closes
   * the account's own browser first. If the swap keeps failing (files still locked), the old profile stays but is marked
   * so the new saved cookie is seeded into it on the next open. Returns whether the login profile was adopted.
   */
  adoptLoginProfile(facebookId: string, tempDir: string, opts: { retries?: number; delayMs?: number } = {}): Promise<boolean> {
    return this.exclusive(facebookId, async () => {
      await this.closeLocked(facebookId);
      const accountDir = accountProfileDir(this.deps.profilesRoot(), facebookId);
      const retries = opts.retries ?? 5;
      for (let attempt = 1; ; attempt++) {
        try {
          promoteLoginProfile(tempDir, accountDir);
          return true;
        } catch (err: any) {
          if (attempt >= retries) {
            Logger.warn(`[AccountBrowserService] Could not adopt login profile for ${facebookId}: ${err?.message}`);
            this.invalidateSession(facebookId);
            return false;
          }
          await sleep((opts.delayMs ?? 400) * attempt);
        }
      }
    });
  }

  /**
   * A finished browser login whose window the user keeps open: it becomes the account's browser right away (open() adds
   * tabs to it), and its profile replaces the account's profile once the user closes the window.
   */
  attachLoginWindow(facebookId: string, context: BrowserContextLike, tempDir: string, proxyKey: string): Promise<void> {
    return this.exclusive(facebookId, async () => {
      await this.closeLocked(facebookId);
      const rec: BrowserRecord = { context, headless: false, proxyKey };
      context.on('close', () => {
        if (this.records.get(facebookId) === rec) this.records.delete(facebookId);
        void this.adoptLoginProfile(facebookId, tempDir).then((ok) => {
          if (!ok) removeDirQuiet(tempDir);
        });
      });
      this.records.set(facebookId, rec);
    });
  }

  /** The saved cookie changed (new login): seed it into the profile on the next launch. */
  invalidateSession(facebookId: string): void {
    try {
      fs.rmSync(path.join(accountProfileDir(this.deps.profilesRoot(), facebookId), SESSION_MARKER), { force: true });
    } catch { /* no profile yet */ }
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

  /** Caller holds the account's lock. */
  private async closeLocked(facebookId: string): Promise<void> {
    const rec = this.records.get(facebookId);
    if (!rec) return;
    this.records.delete(facebookId);
    await rec.context.close().catch(() => {});
  }

  /** Caller holds the account's lock. */
  private async launchLocked(
    acc: { facebookId: string; internalId: string; proxyId: number | null },
    proxy: LoginProxyOption | undefined,
    headless: boolean,
  ): Promise<BrowserRecord> {
    const dir = accountProfileDir(this.deps.profilesRoot(), acc.facebookId);
    const marker = path.join(dir, SESSION_MARKER);
    const needsSeed = !fs.existsSync(marker);
    const device = readOrCreateDevice(dir, await this.deps.chromeMajor(), this.devicesSharingProxy(acc));
    Logger.log(`[AccountBrowserService] Launching profile ${acc.facebookId} (headless=${headless}, proxy=${proxy ? 'yes' : 'no'})`);
    const context = await this.deps.launch(dir, launchOptions(device, proxy, headless, this.deps.executablePath?.() ?? '', dir));
    const rec: BrowserRecord = { context, headless, proxyKey: proxyKeyOf(proxy) };
    if (!headless) recordClientHintsFrom(context, dir);
    try {
      if (needsSeed) {
        // Accounts added before profiles existed, or whose saved cookie changed: carry the saved session over once
        const cookie = this.deps.getCookie(acc.internalId);
        if (cookie) await context.addCookies(parseCookieString(cookie));
        fs.writeFileSync(marker, String(Date.now()));
      }
    } catch (err) {
      // Never leave a Chromium running (and the profile locked) that nothing tracks
      await context.close().catch(() => {});
      throw err;
    }
    context.on('close', () => {
      if (this.records.get(acc.facebookId) === rec) this.records.delete(acc.facebookId);
    });
    this.records.set(acc.facebookId, rec);
    return rec;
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

/** Builds a browser service from explicit dependencies (the FB service uses its own profiles root and proxies). */
export function createAccountBrowserService(deps: AccountBrowserDeps): AccountBrowserService {
  return new AccountBrowserService(deps);
}

export default AccountBrowserService;
