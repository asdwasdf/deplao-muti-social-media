import { randomBytes } from 'crypto';
import { createSecretBox } from '../fbservice/core/SecretBox';
import { openServiceDatabase } from '../fbservice/db/ServiceDatabase';
import { nodeSqliteDriver } from '../fbservice/db/sqliteDriver';
import { AccountRepo } from '../fbservice/accounts/AccountRepo';
import { ProxyRepo } from '../fbservice/accounts/ProxyRepo';
import { createSessionProvider } from '../fbservice/accounts/SessionProvider';

function setup() {
  const db = openServiceDatabase(':memory:', nodeSqliteDriver);
  const box = createSecretBox(randomBytes(32));
  const accounts = new AccountRepo(db, box);
  const proxies = new ProxyRepo(db, box, accounts);
  return { db, box, accounts, proxies };
}
const login = (o: any = {}) => ({ facebookId: '100', name: 'A', avatarUrl: 'u', cookie: 'c_user=100; xs=SECRET', proxyId: null, ...o });

describe('AccountRepo', () => {
  it('seals the cookie, returns it via getCookie, and keeps the id on re-login', () => {
    const { db, accounts } = setup();
    const a = accounts.saveLogin(login());
    const raw = db.queryOne<{ cookie_sealed: string }>('SELECT cookie_sealed FROM seeding_accounts WHERE id = ?', [a.id])!;
    expect(raw.cookie_sealed).not.toContain('SECRET');
    expect(accounts.getCookie(a.id)).toBe('c_user=100; xs=SECRET');
    expect((a as any).cookie).toBeUndefined();
    const b = accounts.saveLogin(login({ name: 'B' }));
    expect(b.id).toBe(a.id);
    expect(b.name).toBe('B');
    expect(accounts.list()).toHaveLength(1);
    expect(accounts.getByFacebookId('100')!.id).toBe(a.id);
  });

  it('tracks health, proxies and removal', () => {
    const { accounts } = setup();
    const a = accounts.saveLogin(login({ proxyId: 3 }));
    expect(accounts.accountsOnProxy(3)).toEqual(['100']);
    accounts.setProxy(a.id, null);
    expect(accounts.accountsOnProxy(3)).toEqual([]);
    accounts.setHealth(a.id, 'expired', 'why');
    expect(accounts.get(a.id)).toMatchObject({ health: 'expired', healthReason: 'why' });
    accounts.remove(a.id);
    expect(accounts.get(a.id)).toBeNull();
    expect(accounts.getCookie(a.id)).toBeNull();
  });
});

describe('ProxyRepo', () => {
  const p = (host: string) => ({ name: host, type: 'http' as const, host, port: 80, username: 'u', password: 'pw' });

  it('encrypts the password, hides it in listPublic, and refuses removal while in use', () => {
    const { db, accounts, proxies } = setup();
    const x = proxies.create(p('a'));
    expect(proxies.get(x.id)!.password).toBe('pw');
    // 'pw' can occur by chance in base64 ciphertext (~1%): assert the sealed format instead of a substring
    const sealed = db.queryOne<any>('SELECT password_sealed FROM proxies WHERE id = ?', [x.id])!.password_sealed;
    expect(sealed).not.toBe('pw');
    expect(sealed).toMatch(/^v1:/);
    const pub: any = proxies.listPublic()[0];
    expect(pub.password).toBeUndefined();
    expect(pub.hasPassword).toBe(true);
    proxies.update(x.id, { name: 'renamed' });
    expect(proxies.get(x.id)!.name).toBe('renamed');
    accounts.saveLogin(login({ proxyId: x.id }));
    expect(() => proxies.remove(x.id)).toThrow('Proxy đang được nick seeding sử dụng');
  });

  it('importMany skips duplicates including within the batch', () => {
    const { proxies } = setup();
    proxies.create(p('B'));
    expect(proxies.importMany([p('A'), p('A'), p('B')])).toEqual({ imported: 1, skipped: 2 });
    expect(proxies.list()).toHaveLength(2);
  });
});

describe('SessionProvider', () => {
  function provider(initSession: any) {
    const s = setup();
    const makeAgent = jest.fn((px: any) => ({ agentFor: px.host }));
    const sp = createSessionProvider({ accounts: s.accounts, proxies: s.proxies, initSession, makeAgent: makeAgent as any, now: () => 42 });
    return { ...s, sp, makeAgent };
  }

  it('missing cookie -> cookie_missing and stored', async () => {
    const init = jest.fn();
    const { accounts, sp } = provider(init);
    const a = accounts.saveLogin(login({ cookie: '' }));
    expect(await sp.check(a.id)).toMatchObject({ state: 'cookie_missing' });
    expect(accounts.get(a.id)!.health).toBe('cookie_missing');
    await expect(sp.get(a.id)).rejects.toMatchObject({ health: 'cookie_missing' });
    expect(init).not.toHaveBeenCalled();
  });

  it('failing init -> expired with reason', async () => {
    const { accounts, sp } = provider(jest.fn().mockRejectedValue(new Error('boom')));
    const a = accounts.saveLogin(login());
    const r = await sp.check(a.id);
    expect(r.state).toBe('expired');
    expect(r.reason).toContain('boom');
    expect(accounts.get(a.id)).toMatchObject({ health: 'expired', checkedAt: 42 });
    await expect(sp.get(a.id)).rejects.toMatchObject({ health: 'expired' });
  });

  it('caches sessions until invalidated and passes the proxy agent', async () => {
    const init = jest.fn().mockResolvedValue({ fb_dtsg: 'x' });
    const { accounts, proxies, sp, makeAgent } = provider(init);
    const px = proxies.create({ name: 'p', type: 'http', host: 'h', port: 1 });
    const a = accounts.saveLogin(login({ proxyId: px.id }));
    const s1 = await sp.get(a.id);
    await sp.get(a.id);
    expect(init).toHaveBeenCalledTimes(1);
    expect(makeAgent).toHaveBeenCalledWith(expect.objectContaining({ host: 'h' }));
    expect(init).toHaveBeenCalledWith('c_user=100; xs=SECRET', { agentFor: 'h' });
    expect(s1).toMatchObject({ accountId: a.id, facebookId: '100', proxyId: px.id });
    expect(await sp.check(a.id)).toEqual({ state: 'verified' });
    expect(accounts.get(a.id)!.health).toBe('verified');
    sp.invalidate(a.id);
    await sp.get(a.id);
    expect(init).toHaveBeenCalledTimes(3);
  });

  it('uses no agent without a proxy', async () => {
    const init = jest.fn().mockResolvedValue({});
    const { accounts, sp, makeAgent } = provider(init);
    const a = accounts.saveLogin(login());
    await sp.check(a.id);
    expect(makeAgent).not.toHaveBeenCalled();
    expect(init.mock.calls[0][1]).toBeUndefined();
  });
});
