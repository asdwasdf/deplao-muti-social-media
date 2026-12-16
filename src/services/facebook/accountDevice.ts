/**
 * accountDevice.ts
 * The messaging client (HTTP/MQTT) presents itself as the same machine as the account's browser profile: same UA,
 * same OS in the client hints, and the sec-ch-ua that browser really sent. The account is found from c_user in the cookie
 * every request already carries.
 */

import path from 'path';
import {
  hostPlatform,
  readDevice,
  readOrCreateDevice,
  userAgentFor,
  type BrowserDevice,
  type DevicePlatform,
} from './browserProfile/device';

const FALLBACK_MAJOR = 140;
const CACHE_MS = 30_000;

export function facebookIdFromCookie(cookie: string | null | undefined): string | null {
  const m = /(?:^|;\s*)c_user=(\d+)/.exec(String(cookie || ''));
  return m ? m[1] : null;
}

export interface AccountDeviceDeps {
  profilesRoot(): string;
  /** Major of the bundled Chromium, or null while it is not known yet. */
  chromeMajor(): number | null;
  platform?: DevicePlatform;
}

export function createAccountDeviceResolver(deps: AccountDeviceDeps) {
  const platform = deps.platform ?? hostPlatform();
  const cache = new Map<string, { device: BrowserDevice; at: number }>();

  const transient = (): BrowserDevice => ({
    userAgent: userAgentFor(platform, deps.chromeMajor() ?? FALLBACK_MAJOR),
    platform,
    viewport: { width: 1920, height: 1080 },
  });

  function deviceFor(cookie: string | null | undefined): BrowserDevice {
    const facebookId = facebookIdFromCookie(cookie);
    if (!facebookId) return transient();
    const hit = cache.get(facebookId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.device;
    let device: BrowserDevice | null = null;
    try {
      const dir = path.join(deps.profilesRoot(), facebookId);
      const major = deps.chromeMajor();
      // Engine known: create/refresh the profile's device so the browser later opens as this same machine
      device = major ? readOrCreateDevice(dir, major, [], platform) : readDevice(dir);
      if (device && device.platform !== platform) device = null;
    } catch { /* fall back below */ }
    const result = device ?? transient();
    cache.set(facebookId, { device: result, at: Date.now() });
    return result;
  }

  return {
    deviceFor,
    userAgentFor: (cookie: string | null | undefined) => deviceFor(cookie).userAgent,
    /** UA + client hints; sec-ch-ua only when the real value was recorded (never invented). */
    headersFor(cookie: string | null | undefined): Record<string, string> {
      const d = deviceFor(cookie);
      return {
        'user-agent': d.userAgent,
        ...(d.secChUa ? { 'sec-ch-ua': d.secChUa } : {}),
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': `"${d.platform}"`,
      };
    },
    clearCache: () => cache.clear(),
  };
}

let defaultResolver: ReturnType<typeof createAccountDeviceResolver> | null = null;

/**
 * Replaces the default resolver's dependencies. Used by hosts without Electron/WorkspaceManager (the FB Service);
 * Deplao never calls it and keeps the lazy default below.
 */
export function configureAccountDevice(opts: { profilesRoot: () => string; chromeMajor?: () => number | null }): void {
  defaultResolver = createAccountDeviceResolver({
    profilesRoot: opts.profilesRoot,
    chromeMajor: opts.chromeMajor ?? (() => null),
  });
}

function resolver() {
  if (!defaultResolver) {
    defaultResolver = createAccountDeviceResolver({
      profilesRoot: () => {
        const { profilesRoot } = require('./browserProfile/profilePaths');
        const wm = require('../../utils/app/WorkspaceManager').default.getInstance();
        return profilesRoot(wm.resolveMediaPath(wm.getRuntimeWorkspace()));
      },
      chromeMajor: () => require('./browserProfile/chromiumVersion').knownChromiumMajor(),
    });
  }
  return defaultResolver;
}

/** UA of the account whose cookie this is (same machine as its browser profile). */
export function fbUserAgent(cookie: string | null | undefined): string {
  return resolver().userAgentFor(cookie);
}

/** UA + sec-ch-ua* of the account whose cookie this is. */
export function fbDeviceHeaders(cookie: string | null | undefined): Record<string, string> {
  return resolver().headersFor(cookie);
}
