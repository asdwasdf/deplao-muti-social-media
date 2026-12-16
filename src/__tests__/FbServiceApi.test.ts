import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { io as ioClient } from 'socket.io-client';
import { createSecretBox } from '../fbservice/core/SecretBox';
import { serviceDataPaths } from '../fbservice/core/paths';
import { nodeSqliteDriver } from '../fbservice/db/sqliteDriver';
import { createServiceApp, type ServiceApp } from '../fbservice/app/ServiceApp';
import { createApiServer } from '../fbservice/http/ApiServer';

const TOKEN = 'tok-123';
let tmp: string;
let app: ServiceApp;
let server: ReturnType<typeof createApiServer>;
let port: number;
let loginHandlers: Array<(ev: any) => void> = [];
const stopRequested = jest.fn();

const fakeLogin = {
  start: jest.fn(async (_p: any, onEvent: (ev: any) => void) => { loginHandlers.push(onEvent); return { sessionId: 'sess-1' }; }),
  cancel: jest.fn(async () => {}),
};
const fakeBrowser: any = {
  open: jest.fn(async () => ({ success: true })),
  close: jest.fn(async () => {}),
  closeAll: jest.fn(async () => {}),
  withPage: jest.fn(async () => { throw new Error('no browser in tests'); }),
};

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fbsvc-'));
  loginHandlers = [];
  stopRequested.mockClear();
  fakeBrowser.close.mockClear();
  app = createServiceApp({
    paths: serviceDataPaths(tmp),
    box: createSecretBox(randomBytes(32)),
    version: '9.9.9-test',
    browserExecutablePath: '/nonexistent/chrome',
    onStopRequested: stopRequested,
    deps: {
      driver: nodeSqliteDriver,
      dbFile: ':memory:',
      browser: fakeBrowser,
      loginService: fakeLogin as any,
      fetchProfile: async () => ({ name: 'Fetched Name', avatarUrl: 'http://a/b.png' }),
    },
  });
  await app.start();
  server = createApiServer(app, { token: TOKEN });
  port = await server.listen();
});

afterEach(async () => {
  await server.close();
  await app.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const call = (method: string, body: any = {}, token: string | null = TOKEN) =>
  fetch(`http://127.0.0.1:${port}/v1/call/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

describe('ApiServer', () => {
  it('rejects a missing or wrong token with 401', async () => {
    expect((await call('service.health', {}, null)).status).toBe(401);
    expect((await call('service.health', {}, 'nope')).status).toBe(401);
  });

  it('refuses a socket.io connection with a wrong token and accepts the right one', async () => {
    const bad = ioClient(`http://127.0.0.1:${port}`, { auth: { token: 'wrong' }, reconnection: false, transports: ['websocket'] });
    await new Promise<void>((resolve, reject) => {
      bad.on('connect_error', () => resolve());
      bad.on('connect', () => reject(new Error('connected with a bad token')));
    });
    bad.close();
    const good = ioClient(`http://127.0.0.1:${port}`, { auth: { token: TOKEN }, reconnection: false, transports: ['websocket'] });
    await new Promise<void>((resolve, reject) => { good.on('connect', () => resolve()); good.on('connect_error', reject); });
    good.close();
  });

  it('binds to 127.0.0.1 only', async () => {
    const res = await call('service.health');
    expect(res.status).toBe(200);
    expect(res.url).toContain('127.0.0.1');
  });

  it('service.health reports version, pid and no running jobs', async () => {
    const body: any = await (await call('service.health')).json();
    expect(body.ok).toBe(true);
    expect(body.result).toMatchObject({ version: '9.9.9-test', runningJobs: 0, pid: process.pid });
    expect(typeof body.result.startedAt).toBe('number');
  });

  it('proxies.create then proxies.list returns the public form without the password', async () => {
    await call('proxies.create', { name: 'p', type: 'http', host: 'h', port: 80, username: 'u', password: 'secret' });
    const body: any = await (await call('proxies.list')).json();
    expect(body.result).toHaveLength(1);
    expect(body.result[0].password).toBeUndefined();
    expect(body.result[0]).toMatchObject({ host: 'h', hasPassword: true });
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('autoComment.saveConfig then getConfigs round-trips, including disabled flows', async () => {
    const saved: any = await (await call('autoComment.saveConfig', {
      account_id: '', comments: ['hi'], group_ids: ['548721893889172'], max_posts_per_run: 1, schedule_minutes: 5, enabled: false,
    })).json();
    expect(saved.ok).toBe(true);
    const list: any = await (await call('autoComment.getConfigs')).json();
    expect(list.result.map((c: any) => c.id)).toEqual([saved.result]);
  });

  it('unknown method is 404, a throwing method is 200 with ok:false', async () => {
    const res = await call('nope.nothing');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'unknown method' });
    const thrown = await call('accounts.setProxy', { id: 'missing', proxyId: null });
    expect(thrown.status).toBe(200);
    const body: any = await thrown.json();
    expect(body.ok).toBe(false);
    expect(typeof body.error).toBe('string');
  });

  it('service.stop replies first, then asks the host to stop', async () => {
    const res = await call('service.stop');
    expect(await res.json()).toEqual({ ok: true, result: { ok: true } });
    await new Promise((r) => setTimeout(r, 100));
    expect(stopRequested).toHaveBeenCalledTimes(1);
  });
});

describe('accounts flow', () => {
  it('a successful login saves the account, invalidates its session and emits login events', async () => {
    const events: any[] = [];
    app.events.on('login', (e) => events.push(e));
    const started: any = await (await call('accounts.startLogin', { proxyId: null })).json();
    expect(started.result).toEqual({ attemptId: 'sess-1' });
    loginHandlers[0]({ kind: 'opening' });
    loginHandlers[0]({ kind: 'success', facebookId: '100', name: 'N', cookie: 'c_user=100; xs=SECRET' });
    await new Promise((r) => setTimeout(r, 50));
    expect(events.map((e) => e.event.kind)).toEqual(['opening', 'success']);
    expect(JSON.stringify(events)).not.toContain('SECRET');
    const list: any = await (await call('accounts.list')).json();
    expect(list.result).toHaveLength(1);
    expect(list.result[0]).toMatchObject({ facebookId: '100', name: 'Fetched Name' });
    expect(JSON.stringify(list)).not.toContain('SECRET');
  });

  it('removing an account closes its browser; cancelLogin reaches the login service', async () => {
    loginHandlers = [];
    await call('accounts.startLogin', {});
    loginHandlers[0]({ kind: 'success', facebookId: '200', name: 'N', cookie: 'c_user=200; xs=x' });
    await new Promise((r) => setTimeout(r, 50));
    const id = ((await (await call('accounts.list')).json()) as any).result[0].id;
    await call('accounts.cancelLogin', { attemptId: 'sess-1' });
    expect(fakeLogin.cancel).toHaveBeenCalledWith('sess-1');
    await call('accounts.remove', { id });
    expect(fakeBrowser.close).toHaveBeenCalledWith(id);
    expect(((await (await call('accounts.list')).json()) as any).result).toEqual([]);
  });
});

describe('forwarded events', () => {
  it('forwards app.events to authenticated socket clients', async () => {
    const client = ioClient(`http://127.0.0.1:${port}`, { auth: { token: TOKEN }, reconnection: false, transports: ['websocket'] });
    await new Promise<void>((resolve, reject) => { client.on('connect', () => resolve()); client.on('connect_error', reject); });
    const got = new Promise<any>((resolve) => client.on('status', resolve));
    app.events.emit('status', { type: 'ping' });
    expect(await got).toEqual({ type: 'ping' });
    client.close();
  });
});
