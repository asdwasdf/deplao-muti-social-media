const initSession = jest.fn();
jest.mock('../services/facebook/FacebookSession', () => ({
  ...jest.requireActual('../services/facebook/FacebookSession'),
  initSession: (...args: any[]) => initSession(...args),
}));
// proxy-agent is ESM only, which Jest cannot load.
const makeAgent = jest.fn();
jest.mock('../utils/connection/ProxyHelper', () => ({ createProxyAgent: (p: any) => makeAgent(p) }));

import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createSecretBox } from '../fbservice/core/SecretBox';
import { serviceDataPaths } from '../fbservice/core/paths';
import { nodeSqliteDriver } from '../fbservice/db/sqliteDriver';
import { createServiceApp, type ServiceApp } from '../fbservice/app/ServiceApp';
import { hostPlatform, readDevice, userAgentFor } from '../services/facebook/browserProfile/device';

let tmp: string;
let app: ServiceApp;
const browser: any = { close: jest.fn(async () => {}), closeAll: jest.fn(async () => {}), invalidateSession: jest.fn() };
const device = { userAgent: userAgentFor(hostPlatform(), 140), platform: hostPlatform(), viewport: { width: 1440, height: 900 } };
const proxy = { name: 'p', type: 'http', host: 'h', port: 8080, username: 'u', password: 'secret' };
const login = { facebookId: '100', name: 'A', avatarUrl: '', cookie: 'c_user=100; xs=SECRET', proxy, device };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fbsvc-'));
  jest.clearAllMocks();
  initSession.mockResolvedValue({});
  makeAgent.mockImplementation((p) => ({ via: p.host }));
  app = createServiceApp({
    paths: serviceDataPaths(tmp), box: createSecretBox(randomBytes(32)), version: 't', browserExecutablePath: '',
    deps: { driver: nodeSqliteDriver, dbFile: ':memory:', browser, loginService: {} as any, chromeMajor: async () => 140 },
  });
});
afterEach(async () => { await app.stop(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('a copied account keeps its proxy and device and is checked', async () => {
  const r = await app.methods['accounts.importLogin'](login);
  expect(r).toMatchObject({ state: 'verified' });
  const [acc] = await app.methods['accounts.list']({});
  const [p] = await app.methods['proxies.list']({});
  expect(acc).toMatchObject({ id: r.id, facebookId: '100', name: 'A', proxyId: p.id, health: 'verified' });
  expect(initSession).toHaveBeenCalledWith(login.cookie, { via: 'h' });
  expect(readDevice(path.join(serviceDataPaths(tmp).profiles, '100'))).toEqual(device);
});

test('copying again refreshes the same account and reuses the proxy', async () => {
  const a = await app.methods['accounts.importLogin'](login);
  const b = await app.methods['accounts.importLogin']({ ...login, cookie: 'c_user=100; xs=NEW' });
  expect(b.id).toBe(a.id);
  expect(await app.methods['accounts.list']({})).toHaveLength(1);
  expect(await app.methods['proxies.list']({})).toHaveLength(1);
  expect(browser.close).toHaveBeenCalledWith(a.id);
  expect(browser.invalidateSession).toHaveBeenLastCalledWith('100');
  expect(initSession).toHaveBeenLastCalledWith('c_user=100; xs=NEW', expect.anything());
});

test('an expired session is kept but reported; another account\'s cookie is refused', async () => {
  initSession.mockRejectedValue(new Error('Cookie hết hạn'));
  expect(await app.methods['accounts.importLogin'](login)).toMatchObject({ state: 'expired', reason: 'Cookie hết hạn' });
  await expect(app.methods['accounts.importLogin']({ ...login, facebookId: '200' })).rejects.toThrow('không hợp lệ');
});

test('without a working proxy agent Facebook is not contacted at all', async () => {
  makeAgent.mockReturnValue(undefined);
  expect(await app.methods['accounts.importLogin'](login)).toMatchObject({ state: 'expired', reason: expect.stringContaining('proxy') });
  expect(initSession).not.toHaveBeenCalled();
});
