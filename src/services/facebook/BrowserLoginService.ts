/**
 * BrowserLoginService.ts
 * Singleton quản lý Playwright Chromium instances cho FB login bằng browser thật.
 * 1 attempt = 1 BrowserContext, FIFO queue.
 */

import { EventEmitter } from 'events';
import { randomUUID as uuid } from 'crypto';
import fs from 'fs';
import path from 'path';
import { resolveLoginProxy } from './browserLoginProxy';
import AccountBrowserService, { launchOptions, proxyKeyOf, recordClientHintsFrom } from './AccountBrowserService';
import { loginTempDir, SESSION_MARKER } from './browserProfile/profilePaths';
import { readOrCreateDevice } from './browserProfile/device';
import { removeDirQuiet } from './browserProfile/profileStore';
import { isLoginComplete, isVerificationUrl } from './browserLoginState';
import Logger from '../../utils/Logger';

// Lazy require Playwright để không crash app khi chưa cài browser
type PlaywrightModule = typeof import('playwright');
let _playwright: PlaywrightModule | null = null;
async function getPlaywright(): Promise<PlaywrightModule> {
  if (_playwright) return _playwright;
  try {
    _playwright = await import('playwright');
    return _playwright;
  } catch (err: any) {
    throw new Error(`Không thể load Playwright: ${err.message}. Chạy 'npm run install:playwright' để cài.`);
  }
}

export type BrowserLoginEvent =
  | { kind: 'opening' }
  | { kind: 'navigating' }
  | { kind: 'waitingUser' }
  | { kind: 'captchaDetected' }
  | { kind: 'twofaRequired' }
  | { kind: 'verifying' }
  | { kind: 'success'; facebookId: string; name: string; cookie: string }
  | { kind: 'error'; message: string }
  | { kind: 'cancelled' };

export interface BrowserLoginParams {
  proxyId?: number | null;
  headless?: boolean;
}

export interface BrowserLoginStartResult {
  sessionId: string;
}

type QueueItem = {
  sessionId: string;
  params: BrowserLoginParams;
  onEvent: (ev: BrowserLoginEvent) => void;
  resolveStart: (res: BrowserLoginStartResult) => void;
};

type ActiveAttempt = {
  sessionId: string;
  context: import('playwright').BrowserContext | null;
  /** Login profile dir; deleted on cancel/error, moved to the account's profile on success. */
  tempDir: string | null;
  /** Set once cancel/TTL/finish disposed the attempt; a launch still in flight closes itself when it sees it. */
  disposed: boolean;
  pollTimer: ReturnType<typeof setInterval> | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  proxyId: number | null;
  headless: boolean;
  onEvent: (ev: BrowserLoginEvent) => void;
  done: boolean;
};

const BROWSER_LOGIN_TTL_MS = 15 * 60 * 1000;
const POLL_INTERVAL_MS = 1500;
const NAV_TIMEOUT_MS = 60_000;
const MOBILE_LOGIN_URL = 'https://m.facebook.com/login/';

export interface BrowserLoginDeps {
  getProxyById(id: number): any | null;
  browser: AccountBrowserService;
  profilesRoot(): string;
  executablePath(): string;
  chromeMajor(): Promise<number>;
}

/** Deplao's wiring. Required lazily: it pulls in Electron / the DB, which unit tests and the FB service do not load. */
function deplaoLoginDeps(): BrowserLoginDeps {
  const { resolvePlaywrightBrowserPath } = require('./FacebookUtils');
  const { getChromiumMajor } = require('./browserProfile/chromiumVersion');
  return {
    getProxyById: (id) => require('../database/DatabaseService').default.getInstance().getProxyById(id),
    browser: AccountBrowserService.getInstance(),
    profilesRoot: currentProfilesRoot,
    executablePath: () => resolvePlaywrightBrowserPath(),
    chromeMajor: () => getChromiumMajor(),
  };
}

export class BrowserLoginService {
  private static instance: BrowserLoginService | null = null;
  private emitter = new EventEmitter();
  private queue: QueueItem[] = [];
  private active: ActiveAttempt | null = null;
  private currentProxyUrl: string | null = null;
  private startingPromise: Promise<void> | null = null;

  static getInstance(): BrowserLoginService {
    if (!BrowserLoginService.instance) {
      BrowserLoginService.instance = new BrowserLoginService(deplaoLoginDeps());
    }
    return BrowserLoginService.instance;
  }

  constructor(private deps: BrowserLoginDeps) {}

  /** Renderer gọi. Trả sessionId ngay; attempt chạy tuần tự qua queue. */
  async start(
    params: BrowserLoginParams,
    onEvent: (ev: BrowserLoginEvent) => void
  ): Promise<BrowserLoginStartResult> {
    const sessionId = uuid();
    return new Promise<BrowserLoginStartResult>((resolveStart) => {
      const item: QueueItem = { sessionId, params, onEvent, resolveStart };
      this.queue.push(item);
      this.emitter.emit('queued', { sessionId });
      this.pump();
      resolveStart({ sessionId });
    });
  }

  async cancel(sessionId: string): Promise<void> {
    // Xóa khỏi queue nếu đang chờ
    const idx = this.queue.findIndex(q => q.sessionId === sessionId);
    if (idx >= 0) {
      const [item] = this.queue.splice(idx, 1);
      item.onEvent({ kind: 'cancelled' });
      return;
    }
    // Nếu đang active → dispose
    if (this.active?.sessionId === sessionId) {
      this.active.onEvent({ kind: 'cancelled' });
      await this.disposeAttempt(this.active);
      this.pump();
    }
  }

  private async pump(): Promise<void> {
    if (this.active || this.startingPromise) return;
    const next = this.queue.shift();
    if (!next) return;

    const attempt: ActiveAttempt = {
      sessionId: next.sessionId,
      context: null,
      tempDir: null,
      disposed: false,
      pollTimer: null,
      expiryTimer: null,
      proxyId: next.params.proxyId ?? null,
      headless: !!next.params.headless,
      onEvent: next.onEvent,
      done: false,
    };
    this.active = attempt;

    // TTL
    attempt.expiryTimer = setTimeout(() => {
      if (!attempt.done) {
        attempt.onEvent({ kind: 'error', message: 'Phiên đăng nhập hết hạn (15 phút). Vui lòng thử lại.' });
        this.disposeAttempt(attempt).then(() => this.pump());
      }
    }, BROWSER_LOGIN_TTL_MS);

    this.startingPromise = this.runAttempt(attempt);
    try {
      await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  private async runAttempt(attempt: ActiveAttempt): Promise<void> {
    try {
      attempt.onEvent({ kind: 'opening' });
      const playwright = await getPlaywright();
      const browserPath = this.deps.executablePath();
      Logger.log(`[BrowserLoginService] Launching Chromium: ${browserPath}`);

      // Resolve proxy (throws rather than silently using the real IP)
      const proxyOpt = resolveLoginProxy(attempt.proxyId, (id) => this.deps.getProxyById(id));
      if (proxyOpt) this.currentProxyUrl = proxyOpt.server;

      // Log in on a fresh persistent profile that becomes the account's browser profile after success
      const root = this.deps.profilesRoot();
      const tempDir = loginTempDir(root, attempt.sessionId);
      attempt.tempDir = tempDir;
      const device = readOrCreateDevice(tempDir, await this.deps.chromeMajor(), []);
      const context = await playwright.chromium.launchPersistentContext(
        tempDir,
        launchOptions(device, proxyOpt, attempt.headless, browserPath, tempDir),
      );
      attempt.context = context;
      if (!attempt.headless) recordClientHintsFrom(context as any, tempDir);
      if (attempt.disposed) {
        // Cancelled (or expired) while Chromium was starting: do not leave an untracked login window open
        await context.close().catch(() => {});
        return;
      }

      const page = context.pages()[0] ?? (await context.newPage());
      attempt.onEvent({ kind: 'navigating' });

      // Anti-bot: xoá navigator.webdriver
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });

      try {
        await page.goto(MOBILE_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      } catch (err: any) {
        throw new Error(`Không tải được trang login Facebook: ${err.message}`);
      }

      attempt.onEvent({ kind: 'waitingUser' });

      // Poll cookies cho tới khi có c_user + xs
      const success = await this.pollForLogin(attempt, page);
      if (!success) {
        // cancelled hoặc timeout đã gửi event
        return;
      }

      attempt.onEvent({ kind: 'verifying' });
      const cookies = await context.cookies();
      const fbCookies = cookies.filter(c => /\.facebook\.com$/.test(c.domain));
      const cookieMap: Record<string, string> = {};
      for (const c of fbCookies) {
        if (c.name && c.value) cookieMap[c.name] = c.value;
      }
      if (!cookieMap.c_user || !cookieMap.xs) {
        throw new Error('Cookie thiếu c_user hoặc xs. Có thể tài khoản bị checkpoint.');
      }
      const cookieString = Object.entries(cookieMap).map(([n, v]) => `${n}=${v}`).join('; ');

      if (attempt.headless) {
        await this.keepLoginProfile(attempt, cookieMap.c_user);
      } else {
        await this.handOverLoginWindow(attempt, cookieMap.c_user, proxyKeyOf(proxyOpt));
      }

      attempt.done = true;
      attempt.onEvent({
        kind: 'success',
        facebookId: cookieMap.c_user,
        name: cookieMap.c_user,
        cookie: cookieString,
      });
    } catch (err: any) {
      Logger.warn(`[BrowserLoginService] Attempt error: ${err.message}`);
      if (!attempt.done) {
        attempt.done = true;
        attempt.onEvent({ kind: 'error', message: err.message || String(err) });
      }
    } finally {
      await this.disposeAttempt(attempt);
      // Login profile not adopted (cancel, error, failed swap): remove it, also when it was recreated after a cancel
      if (attempt.tempDir) removeDirQuiet(attempt.tempDir);
      this.pump();
    }
  }

  private async pollForLogin(attempt: ActiveAttempt, page: import('playwright').Page): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const tick = async () => {
        if (attempt.done) {
          resolve(false);
          return;
        }
        try {
          const cookies = await attempt.context!.cookies();
          const cUser = cookies.find(c => c.name === 'c_user');
          const xs = cookies.find(c => c.name === 'xs');
          const hasUser = cUser?.value?.length > 0;
          const hasXs = xs?.value?.length > 0;
          Logger.log(`[BrowserLoginService] Poll cookies: c_user=${!!cUser?.value} (${cUser?.value?.substring(0,8)}...), xs=${!!xs?.value}, url=${page.url().substring(0,60)}`);
          // Facebook sets c_user/xs before checkpoint / 2FA is finished: keep the window open until every tab has left
          // those pages, or the user is cut off mid-verification
          const urls = attempt.context!.pages().map((p: any) => p.url()).filter((u: string) => /facebook\.com/.test(u));
          if (!urls.length) urls.push(page.url());
          if (urls.some(isVerificationUrl)) attempt.onEvent({ kind: 'twofaRequired' });
          if (urls.every((u: string) => isLoginComplete(u, hasUser, hasXs))) {
            if (attempt.pollTimer) {
              clearInterval(attempt.pollTimer);
              attempt.pollTimer = null;
            }
            clearInterval(checkDone);
            resolve(true);
            return;
          }
        } catch (err: any) { Logger.warn(`[BrowserLoginService] Poll error: ${err.message}`); }
      };
      attempt.pollTimer = setInterval(tick, POLL_INTERVAL_MS);
      // Stop polling khi dispose
      const origDone = attempt.done;
      const checkDone = setInterval(() => {
        if (attempt.done !== origDone || !this.active || this.active.sessionId !== attempt.sessionId) {
          if (attempt.pollTimer) clearInterval(attempt.pollTimer);
          clearInterval(checkDone);
          resolve(false);
        }
      }, 500);
    });
  }

  /**
   * Turns the login profile into the account's profile. A failure here does not fail the login: the cookie is valid;
   * the old profile (if any) is kept and gets the new cookie seeded on its next open.
   */
  private async keepLoginProfile(attempt: ActiveAttempt, facebookId: string): Promise<void> {
    const tempDir = attempt.tempDir;
    if (!tempDir) return;
    try {
      fs.writeFileSync(path.join(tempDir, SESSION_MARKER), String(Date.now()));
      if (attempt.context) await attempt.context.close().catch(() => {});
      attempt.context = null;
      if (await this.deps.browser.adoptLoginProfile(facebookId, tempDir)) attempt.tempDir = null;
    } catch (err: any) {
      Logger.warn(`[BrowserLoginService] Could not keep the login profile: ${err.message}`);
    }
  }

  /**
   * Visible login: leave the window open for the user (they close it themselves). It becomes the account's browser,
   * and its profile becomes the account's profile when it is closed.
   */
  private async handOverLoginWindow(attempt: ActiveAttempt, facebookId: string, proxyKey: string): Promise<void> {
    const { tempDir, context } = attempt;
    if (!tempDir || !context) return;
    try {
      fs.writeFileSync(path.join(tempDir, SESSION_MARKER), String(Date.now()));
      await this.deps.browser.attachLoginWindow(facebookId, context as any, tempDir, proxyKey);
      // Ownership moved: disposing this attempt must neither close the window nor delete its profile
      attempt.context = null;
      attempt.tempDir = null;
    } catch (err: any) {
      Logger.warn(`[BrowserLoginService] Could not keep the login window open: ${err.message}`);
      await this.keepLoginProfile(attempt, facebookId);
    }
  }

  private async disposeAttempt(a: ActiveAttempt | null): Promise<void> {
    if (!a) return;
    if (this.active === a) this.active = null;
    if (a.disposed) return;
    a.disposed = true;
    if (a.pollTimer) clearInterval(a.pollTimer);
    if (a.expiryTimer) clearTimeout(a.expiryTimer);
    try { if (a.context) await a.context.close().catch(() => {}); } catch {}
    a.context = null;
    if (a.tempDir) removeDirQuiet(a.tempDir);
    this.currentProxyUrl = null;
  }

  get activeSessionId(): string | null {
    return this.active?.sessionId ?? null;
  }

  get queueLength(): number {
    return this.queue.length;
  }
}

function currentProfilesRoot(): string {
  const { profilesRoot } = require('./browserProfile/profilePaths');
  const wm = require('../../utils/app/WorkspaceManager').default.getInstance();
  return profilesRoot(wm.resolveMediaPath(wm.getRuntimeWorkspace()));
}

/** Deletes login profiles of logins interrupted by an app exit. Call once at startup. */
export function cleanupAbandonedLoginProfiles(): number {
  const { cleanupLoginTempDirs } = require('./browserProfile/profileStore');
  return cleanupLoginTempDirs(currentProfilesRoot());
}

export default BrowserLoginService;
