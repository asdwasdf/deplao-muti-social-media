import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AccountBrowserService, launchOptions, type AccountBrowserDeps } from '../services/facebook/AccountBrowserService';
import { pickDevice } from '../services/facebook/browserProfile/device';

class FakeContext extends EventEmitter {
  closed = false;
  pagesList: any[] = [];
  addCookies = jest.fn(async () => {});
  newPage = jest.fn(async () => {
    const page = { goto: jest.fn(async () => {}), bringToFront: jest.fn(async () => {}), close: jest.fn(async () => {}), url: () => 'https://www.facebook.com/', isClosed: () => false };
    this.pagesList.push(page);
    return page;
  });
  pages() { return this.pagesList; }
  close = jest.fn(async () => { this.closed = true; this.emit('close'); });
}

function setup(over: Partial<AccountBrowserDeps> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-'));
  const contexts: FakeContext[] = [];
  const proxies: Record<number, any> = {
    1: { id: 1, name: 'P1', type: 'http', host: 'h1', port: 1 },
    2: { id: 2, name: 'P2', type: 'http', host: 'h2', port: 2 },
    4: { id: 4, name: 'Old', type: 'socks4', host: 'h4', port: 4 },
  };
  const account = { facebookId: '111', internalId: 'uuid-1', proxyId: 1 as number | null };
  const launch = jest.fn(async (_dir: string, _opts: any) => {
    const c = new FakeContext();
    contexts.push(c);
    return c as any;
  });
  const deps: AccountBrowserDeps = {
    launch,
    profilesRoot: () => root,
    resolveAccount: () => ({ ...account }),
    accountsOnProxy: () => [],
    getProxyById: (id) => proxies[id] ?? null,
    getCookie: () => 'c_user=111; xs=abc',
    chromeMajor: async () => 140,
    busyWaitMs: 50,
    ...over,
  };
  return { svc: AccountBrowserService.createForTest(deps), launch, contexts, account, root };
}

describe('AccountBrowserService.open', () => {
  test('a second open reuses the running browser', async () => {
    const { svc, launch } = setup();
    expect((await svc.open('111')).success).toBe(true);
    const again = await svc.open('111');
    expect(again).toMatchObject({ success: true, alreadyOpen: true });
    expect(launch).toHaveBeenCalledTimes(1);
  });

  test('two opens at the same time launch one browser', async () => {
    const { svc, launch } = setup();
    await Promise.all([svc.open('111'), svc.open('111')]);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  test('an unusable proxy refuses to launch instead of using the real IP', async () => {
    const { svc, launch, account } = setup();
    account.proxyId = 4;
    const r = await svc.open('111');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/SOCKS4/);
    expect(launch).not.toHaveBeenCalled();
  });

  test('closing the window lets the next open relaunch', async () => {
    const { svc, launch, contexts } = setup();
    await svc.open('111');
    contexts[0].emit('close');
    await svc.open('111');
    expect(launch).toHaveBeenCalledTimes(2);
  });

  test('a changed proxy relaunches through the new proxy', async () => {
    const { svc, launch, contexts, account } = setup();
    await svc.open('111');
    account.proxyId = 2;
    await svc.open('111');
    expect(contexts[0].close).toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launch.mock.calls[1][1].proxy.server).toBe('http://h2:2');
  });

  test('stored cookie is seeded only when the profile is created', async () => {
    const { svc, contexts, root } = setup();
    await svc.open('111');
    expect(contexts[0].addCookies).toHaveBeenCalledTimes(1);
    expect((contexts[0].addCookies.mock.calls[0] as any)[0]).toHaveLength(2);
    expect(fs.existsSync(path.join(root, '111', 'deplao-device.json'))).toBe(true);
    await svc.close('111');
    await svc.open('111');
    expect(contexts[1].addCookies).not.toHaveBeenCalled();
  });

  test('a failed first launch still seeds the cookie on the next one', async () => {
    const { svc, launch, contexts } = setup();
    launch.mockRejectedValueOnce(new Error('spawn failed'));
    expect((await svc.open('111')).success).toBe(false);
    await svc.open('111');
    expect(contexts[0].addCookies).toHaveBeenCalledTimes(1);
  });

  test('an account without cookie still opens an empty profile', async () => {
    const { svc, contexts } = setup({ getCookie: () => null });
    expect((await svc.open('111')).success).toBe(true);
    expect(contexts[0].addCookies).not.toHaveBeenCalled();
  });

  test('launches headed with the device of the profile', async () => {
    const { svc, launch } = setup();
    await svc.open('111');
    const opts = launch.mock.calls[0][1];
    expect(opts.headless).toBe(false);
    expect(opts.userAgent).toContain('Chrome/140.0.0.0');
  });
});

describe('AccountBrowserService.withPage', () => {
  test('runs headless and closes when nothing is open', async () => {
    const { svc, launch, contexts } = setup();
    expect(await svc.withPage('111', async () => 7)).toBe(7);
    expect(launch.mock.calls[0][1].headless).toBe(true);
    expect(contexts[0].close).toHaveBeenCalled();
  });

  test('uses a tab of the open browser and leaves it open', async () => {
    const { svc, launch, contexts } = setup();
    await svc.open('111');
    await svc.withPage('111', async () => 1);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).not.toHaveBeenCalled();
  });

  test('open while a headless run holds the profile times out with a clear error', async () => {
    const { svc } = setup();
    let release!: () => void;
    const run = svc.withPage('111', () => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setTimeout(r, 10));
    const r = await svc.open('111');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/tác vụ tự động/);
    release();
    await run;
  });

  test('open waits for a headless run to finish, then opens headed', async () => {
    const { svc, launch } = setup({ busyWaitMs: 2000 });
    let release!: () => void;
    const run = svc.withPage('111', () => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setTimeout(r, 10));
    const opening = svc.open('111');
    setTimeout(() => release(), 50);
    await run;
    expect((await opening).success).toBe(true);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launch.mock.calls[1][1].headless).toBe(false);
  });
});

describe('launchOptions', () => {
  test('locale, timezone and platform header', () => {
    const d = pickDevice(140, [], () => 0.99);
    const o: any = launchOptions(d, { server: 'http://h:1' }, true, '/chrome', '/r/111');
    expect(o.locale).toBe('vi-VN');
    expect(o.timezoneId).toBe('Asia/Ho_Chi_Minh');
    expect(o.extraHTTPHeaders['sec-ch-ua-platform']).toBeUndefined();
    // Chromium's disk cache stays inside the profile, so it moves and is deleted with it (Linux puts it in ~/.cache otherwise)
    expect(o.args).toContain(`--disk-cache-dir=${path.join('/r/111', 'DiskCache')}`);
    expect(o.proxy).toEqual({ server: 'http://h:1' });
    expect(o.executablePath).toBe('/chrome');
  });
});

describe('review fixes', () => {
  const deferred = () => {
    let resolve!: () => void;
    const p = new Promise<void>((r) => { resolve = r; });
    return { p, resolve };
  };

  test('re-login waits for a pending launch, closes it, then swaps the profile', async () => {
    const { svc, launch, contexts, root } = setup();
    const gate = deferred();
    const real = launch.getMockImplementation()!;
    launch.mockImplementationOnce(async (d, o) => { await gate.p; return real(d, o); });
    const opening = svc.open('111');
    await new Promise((r) => setTimeout(r, 10));
    const temp = path.join(root, '_login-x');
    fs.mkdirSync(temp, { recursive: true });
    fs.writeFileSync(path.join(temp, 'Cookies'), 'new');
    const adopting = svc.adoptLoginProfile('111', temp);
    gate.resolve();
    await opening;
    await adopting;
    expect(contexts[0].close).toHaveBeenCalled();
    expect(svc.listOpen()).toEqual([]);
    expect(fs.readFileSync(path.join(root, '111', 'Cookies'), 'utf8')).toBe('new');
  });

  test('a re-login whose swap keeps failing reseeds the new cookie in the old profile', async () => {
    const { svc, contexts, root } = setup();
    await svc.open('111');
    await svc.close('111');
    const temp = path.join(root, '_login-x');
    fs.mkdirSync(temp, { recursive: true });
    const real = fs.renameSync;
    jest.spyOn(fs, 'renameSync').mockImplementation((a: any, b: any) => {
      if (String(a) === temp) throw new Error('EBUSY');
      return real(a, b);
    });
    expect(await svc.adoptLoginProfile('111', temp, { retries: 2, delayMs: 1 })).toBe(false);
    jest.restoreAllMocks();
    expect(fs.existsSync(path.join(root, '111', 'deplao-session'))).toBe(false);
    await svc.open('111');
    expect(contexts[1].addCookies).toHaveBeenCalledTimes(1);
  });

  test('a saved cookie that changed is seeded into the existing profile', async () => {
    const { svc, contexts } = setup();
    await svc.open('111');
    await svc.close('111');
    svc.invalidateSession('111');
    await svc.open('111');
    expect(contexts[1].addCookies).toHaveBeenCalledTimes(1);
  });

  test('automation refuses a window that is still on the old proxy', async () => {
    const { svc, account } = setup();
    await svc.open('111');
    account.proxyId = 2;
    const fn = jest.fn(async () => 1);
    await expect(svc.withPage('111', fn)).rejects.toThrow(/proxy/i);
    expect(fn).not.toHaveBeenCalled();
  });

  test('a failure after launch closes the browser instead of leaving it running', async () => {
    const { svc, launch, contexts } = setup();
    const real = launch.getMockImplementation()!;
    launch.mockImplementationOnce(async (d, o) => {
      const c: any = await real(d, o);
      c.addCookies.mockRejectedValueOnce(new Error('bad cookie'));
      return c;
    });
    const r = await svc.open('111');
    expect(r.success).toBe(false);
    expect(contexts[0].close).toHaveBeenCalled();
    expect(svc.listOpen()).toEqual([]);
  });

  test('closeAll also closes a browser that was still launching', async () => {
    const { svc, launch, contexts } = setup();
    const gate = deferred();
    const real = launch.getMockImplementation()!;
    launch.mockImplementationOnce(async (d, o) => { await gate.p; return real(d, o); });
    const opening = svc.open('111');
    await new Promise((r) => setTimeout(r, 10));
    const closing = svc.closeAll();
    gate.resolve();
    await Promise.all([opening, closing]);
    expect(contexts[0].close).toHaveBeenCalled();
    expect(svc.listOpen()).toEqual([]);
  });
});

describe('login window kept open', () => {
  test('the login window becomes the account browser and its profile is adopted when the user closes it', async () => {
    const { svc, launch, root } = setup();
    const temp = path.join(root, '_login-k');
    fs.mkdirSync(temp, { recursive: true });
    fs.writeFileSync(path.join(temp, 'Cookies'), 'new');
    const win = new FakeContext();
    await svc.attachLoginWindow('111', win as any, temp, 'http://h1:1|');
    const r = await svc.open('111');
    expect(r).toMatchObject({ success: true, alreadyOpen: true });
    expect(launch).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, '111'))).toBe(false);
    win.emit('close');
    await new Promise((res) => setTimeout(res, 20));
    expect(svc.listOpen()).toEqual([]);
    expect(fs.readFileSync(path.join(root, '111', 'Cookies'), 'utf8')).toBe('new');
    expect(fs.existsSync(temp)).toBe(false);
  });

  test('closing the account browsers on quit still adopts the login profile', async () => {
    const { svc, root } = setup();
    const temp = path.join(root, '_login-q');
    fs.mkdirSync(temp, { recursive: true });
    const win = new FakeContext();
    await svc.attachLoginWindow('111', win as any, temp, 'http://h1:1|');
    await svc.closeAll();
    await new Promise((res) => setTimeout(res, 20));
    expect(win.close).toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, '111'))).toBe(true);
  });
});

describe('client hints', () => {
  const req = (url: string, secChUa: string) => ({ url: () => url, headers: () => ({ 'sec-ch-ua': secChUa }) });

  test('the visible browser records the sec-ch-ua it really sends to Facebook', async () => {
    const { svc, contexts, root } = setup();
    await svc.open('111');
    contexts[0].emit('request', req('https://www.facebook.com/ajax/x', '"Not)A;Brand";v="99", "Chromium";v="151"'));
    expect(JSON.parse(fs.readFileSync(path.join(root, '111', 'deplao-device.json'), 'utf8')).secChUa)
      .toBe('"Not)A;Brand";v="99", "Chromium";v="151"');
  });

  test('headless runs never record (Chromium adds HeadlessChrome) and reuse the recorded value', async () => {
    const { svc, launch, contexts, root } = setup();
    await svc.open('111');
    contexts[0].emit('request', req('https://www.facebook.com/', '"Not)A;Brand";v="99", "Chromium";v="140"'));
    await svc.close('111');
    await svc.withPage('111', async () => {
      contexts[1].emit('request', req('https://www.facebook.com/', '"Chromium";v="140", "HeadlessChrome";v="140"'));
    });
    expect(launch.mock.calls[1][1].extraHTTPHeaders['sec-ch-ua']).toBe('"Not)A;Brand";v="99", "Chromium";v="140"');
    expect(JSON.parse(fs.readFileSync(path.join(root, '111', 'deplao-device.json'), 'utf8')).secChUa)
      .toBe('"Not)A;Brand";v="99", "Chromium";v="140"');
  });
});
