import { initSession as defaultInitSession } from '../../services/facebook/FacebookSession';
import type { FBSessionData } from '../../services/facebook/FacebookTypes';
import { createProxyAgent as defaultMakeAgent } from '../../utils/connection/ProxyHelper';
import type { AccountRepo, AccountHealth } from './AccountRepo';
import type { ProxyRepo } from './ProxyRepo';

export interface SeedingSession {
  accountId: string;
  facebookId: string;
  cookie: string;
  dataFB: FBSessionData;
  httpsAgent: any;
  proxyId: number | null;
}

export class SessionError extends Error {
  constructor(message: string, public health: 'cookie_missing' | 'expired') {
    super(message);
    this.name = 'SessionError';
  }
}

export interface SessionProvider {
  get(accountId: string): Promise<SeedingSession>;
  check(accountId: string): Promise<{ state: AccountHealth; reason?: string }>;
  invalidate(accountId: string): void;
}

export function createSessionProvider(deps: {
  accounts: AccountRepo;
  proxies: ProxyRepo;
  initSession?: typeof defaultInitSession;
  makeAgent?: typeof defaultMakeAgent;
  now?: () => number;
}): SessionProvider {
  const initSession = deps.initSession ?? defaultInitSession;
  const makeAgent = deps.makeAgent ?? defaultMakeAgent;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, SeedingSession>();

  async function build(accountId: string): Promise<SeedingSession> {
    const acc = deps.accounts.get(accountId);
    if (!acc) throw new SessionError('Không tìm thấy nick seeding', 'cookie_missing');
    const cookie = deps.accounts.getCookie(accountId);
    if (!cookie) throw new SessionError('Nick chưa có cookie', 'cookie_missing');
    const proxy = acc.proxyId != null ? deps.proxies.get(acc.proxyId) : null;
    const httpsAgent = proxy ? makeAgent(proxy) : undefined;
    // Never fall back to this machine's own IP for an account that is meant to use a proxy.
    if (acc.proxyId != null && !httpsAgent) throw new SessionError('Không dùng được proxy của nick, kiểm tra lại proxy', 'expired');
    try {
      const dataFB = await initSession(cookie, httpsAgent);
      return { accountId, facebookId: acc.facebookId, cookie, dataFB, httpsAgent, proxyId: acc.proxyId };
    } catch (e: any) {
      throw new SessionError(e?.message || 'Cookie hết hạn', 'expired');
    }
  }

  return {
    async get(accountId) {
      const hit = cache.get(accountId);
      if (hit) return hit;
      try {
        const s = await build(accountId);
        cache.set(accountId, s);
        return s;
      } catch (e) {
        if (e instanceof SessionError) deps.accounts.setHealth(accountId, e.health, e.message, now());
        throw e;
      }
    },
    async check(accountId) {
      cache.delete(accountId);
      try {
        const s = await build(accountId);
        cache.set(accountId, s);
        deps.accounts.setHealth(accountId, 'verified', undefined, now());
        return { state: 'verified' };
      } catch (e: any) {
        const health: AccountHealth = e instanceof SessionError ? e.health : 'expired';
        deps.accounts.setHealth(accountId, health, e.message, now());
        return { state: health, reason: e.message };
      }
    },
    invalidate(accountId) {
      cache.delete(accountId);
    },
  };
}
