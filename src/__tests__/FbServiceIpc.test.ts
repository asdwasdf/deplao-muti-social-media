import { registerAutoCommentServiceIpc, registerFbServiceIpc } from '../../electron/fbservice/fbServiceIpc';
import { FbServiceError } from '../../electron/fbservice/FbServiceClient';

function setup(callImpl?: (m: string, p: any) => any, ensureFails: boolean | 'unresponsive' = false) {
  const handlers = new Map<string, (...a: any[]) => any>();
  const ipcMain = { handle: (c: string, h: any) => handlers.set(c, h) };
  const calls: Array<[string, any]> = [];
  const client = { call: jest.fn(async (m: string, p?: any) => { calls.push([m, p]); return callImpl ? callImpl(m, p) : {}; }) };
  const listeners: Record<string, Function> = {};
  const manager: any = {
    ensureRunning: async () => {
      if (ensureFails === 'unresponsive') throw Object.assign(new Error('x'), { unresponsive: true });
      if (ensureFails) throw new Error('spawn failed');
      return client;
    },
    status: () => ({ state: 'running' }), stop: async () => {}, restart: async () => {},
    on: (e: string, cb: Function) => { listeners[e] = cb; },
  };
  const sent: any[] = [];
  const rows = [
    { id: 1, name: 'a', type: 'http', host: 'h1', port: 1, username: 'u', password: 'p1' },
    { id: 2, name: 'b', type: 'socks5', host: 'h2', port: 2, username: 'v', password: 'secret' },
  ];
  registerFbServiceIpc({
    ipcMain, manager, send: (c, p) => sent.push([c, p]),
    facebookRows: {
      list: () => [{ facebookId: '100', name: 'A', avatarUrl: '', hasSession: true, cookie: 'c_user=100; xs=topsecret' } as any],
      getLogin: (facebookId) => {
        if (facebookId !== '100') throw new Error('Không tìm thấy tài khoản Facebook trong Deplao');
        return { facebookId, name: 'A', avatarUrl: '', cookie: 'c_user=100; xs=topsecret', proxy: rows[1], device: null };
      },
    },
    proxyRows: { list: () => rows, getById: (id) => rows.find(r => r.id === id) ?? null },
  });
  registerAutoCommentServiceIpc(ipcMain, { manager, pickImage: async () => '/tmp/x.png' });
  return { handlers, client, calls, listeners, sent };
}

test('fb:autoComment:getConfigs calls the service and keeps the { success, configs } shape', async () => {
  const { handlers, client } = setup(() => [{ id: 'c1' }]);
  expect(await handlers.get('fb:autoComment:getConfigs')!({})).toEqual({ success: true, configs: [{ id: 'c1' }] });
  expect(client.call).toHaveBeenCalledWith('autoComment.getConfigs', undefined);
});

test('importFromDeplao sends the full row (with password); listDeplao omits passwords', async () => {
  const { handlers, calls } = setup(() => ({ imported: 1, skipped: 0 }));
  const listed = await handlers.get('fbService:proxies:listDeplao')!({});
  expect(JSON.stringify(listed)).not.toContain('secret');
  expect(listed.data.every((p: any) => !('password' in p))).toBe(true);
  await handlers.get('fbService:proxies:importFromDeplao')!({}, { ids: [2] });
  expect(calls).toEqual([['proxies.import', { proxies: [{ name: 'b', type: 'socks5', host: 'h2', port: 2, username: 'v', password: 'secret' }] }]]);
});

test('unreachable service resolves { success:false, error } (never throws)', async () => {
  const down = setup(undefined, true);
  expect(await down.handlers.get('fb:autoComment:getConfigs')!({})).toEqual({ success: false, configs: [], error: 'FB Service chưa chạy' });
  expect(await down.handlers.get('fbService:accounts:list')!({})).toEqual({ success: false, error: 'FB Service chưa chạy' });
  const unreachable = setup(() => { throw new FbServiceError('unreachable', 'x'); });
  expect(await unreachable.handlers.get('fb:autoComment:getStatus')!({})).toEqual({ success: false, error: 'FB Service chưa chạy' });
  const remote = setup(() => { throw new FbServiceError('remote', 'Không tìm thấy proxy'); });
  expect(await remote.handlers.get('fbService:proxies:test')!({}, { id: 9 })).toEqual({ success: false, error: 'Không tìm thấy proxy' });
});

test('selectTemplateImage imports through the service and returns attachment + preview', async () => {
  const { handlers, calls } = setup((m) => (m === 'autoComment.importTemplateImage' ? { filePath: '/img/1.png' } : 'data:image/png;base64,AA'));
  expect(await handlers.get('fb:autoComment:selectTemplateImage')!({})).toEqual({
    success: true, attachment: { file_path: '/img/1.png', preview_url: 'data:image/png;base64,AA' },
  });
  expect(calls[0]).toEqual(['autoComment.importTemplateImage', { sourcePath: '/tmp/x.png' }]);
});

test('manager events and status are forwarded as fbService:event', () => {
  const { listeners, sent } = setup();
  listeners.event('autoComment', { a: 1 });
  listeners.status({ state: 'stopped' });
  expect(sent).toEqual([
    ['fbService:event', { channel: 'autoComment', payload: { a: 1 } }],
    ['fbService:event', { channel: 'status', payload: { state: 'stopped' } }],
  ]);
});

test('long-running calls get long timeouts (runNow 35 min, fetchGroupPosts 5 min)', async () => {
  const { handlers, client } = setup(() => ({ success: true }));
  await handlers.get('fb:autoComment:runNow')!({}, { configId: 'c' });
  await handlers.get('fb:autoComment:fetchGroupPosts')!({}, { accountId: 'a', groupId: 'g', limit: 5 });
  expect(client.call).toHaveBeenCalledWith('autoComment.runNow', { configId: 'c' }, 35 * 60_000);
  expect(client.call).toHaveBeenCalledWith('autoComment.fetchGroupPosts', { accountId: 'a', groupId: 'g', limit: 5 }, 5 * 60_000);
});

test('resolveGroup returns the numeric id, or the reason it was not found', async () => {
  const { handlers, client } = setup(() => ({ groupId: '750' }));
  expect(await handlers.get('fb:autoComment:resolveGroup')!({}, { accountId: 'a', group: 'ten.nhom' })).toEqual({ success: true, groupId: '750' });
  expect(client.call).toHaveBeenCalledWith('autoComment.resolveGroup', { accountId: 'a', group: 'ten.nhom' }, 5 * 60_000);
  const failed = setup(() => { throw new FbServiceError('remote', 'Không tìm được ID'); });
  expect(await failed.handlers.get('fb:autoComment:resolveGroup')!({}, {})).toEqual({ success: false, error: 'Không tìm được ID' });
});

test('a hung service answers in Vietnamese, never with the raw timeout text', async () => {
  const slow = setup(() => { throw new FbServiceError('timeout', 'FB Service accounts.list timed out after 30000ms'); });
  expect(await slow.handlers.get('fbService:accounts:list')!({})).toEqual({ success: false, error: 'FB Service không phản hồi' });
  const hung = setup(undefined, 'unresponsive');
  expect(await hung.handlers.get('fb:autoComment:getConfigs')!({})).toEqual({ success: false, configs: [], error: 'FB Service không phản hồi' });
});

test('copying a Deplao Facebook account sends its session and proxy to the service, never to the renderer', async () => {
  const { handlers, calls } = setup(() => ({ id: 's1', state: 'verified' }));
  expect(await handlers.get('fbService:accounts:listDeplao')!({})).toEqual({ success: true, data: [{ facebookId: '100', name: 'A', avatarUrl: '', hasSession: true }] });
  const r = await handlers.get('fbService:accounts:importFromDeplao')!({}, { facebookId: '100' });
  expect(r).toEqual({ success: true, data: { id: 's1', state: 'verified' } });
  expect(calls).toEqual([['accounts.importLogin', {
    facebookId: '100', name: 'A', avatarUrl: '', cookie: 'c_user=100; xs=topsecret', device: null,
    proxy: { name: 'b', type: 'socks5', host: 'h2', port: 2, username: 'v', password: 'secret' },
  }]]);
  expect(await handlers.get('fbService:accounts:importFromDeplao')!({}, { facebookId: '9' })).toEqual({ success: false, error: 'Không tìm thấy tài khoản Facebook trong Deplao' });
});
