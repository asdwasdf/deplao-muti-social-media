import { FbServiceError } from './FbServiceClient';
import { FbServiceManager, FB_SERVICE_NOT_RESPONDING_MESSAGE } from './FbServiceManager';

/** runNow waits for the job (service polls up to 30 min); fetchGroupPosts opens a browser and scrapes. */
export const RUN_NOW_TIMEOUT_MS = 35 * 60_000;
export const FETCH_GROUP_POSTS_TIMEOUT_MS = 5 * 60_000;
export const FB_SERVICE_DOWN_MESSAGE = 'FB Service chưa chạy';

interface IpcMainLike { handle(channel: string, listener: (event: any, ...args: any[]) => any): void }
interface ClientLike { call<T = any>(method: string, params?: any, timeoutMs?: number): Promise<T> }
interface ManagerLike {
  ensureRunning(): Promise<ClientLike>;
  status(): any;
  stop(): Promise<void>;
  restart(): Promise<void>;
  on(event: string, cb: (...args: any[]) => void): any;
}
export interface DeplaoProxyRows {
  list(): any[];
  getById(id: number): any | null;
}
export interface FbServiceIpcDeps {
  ipcMain: IpcMainLike;
  manager?: ManagerLike;
  proxyRows?: DeplaoProxyRows;
  /** Pushes to the renderer window (no-op when there is none). */
  send?: (channel: string, payload: any) => void;
}

function failure(err: any, extra: Record<string, any> = {}) {
  if (err instanceof FbServiceError && err.kind === 'timeout') return { success: false, ...extra, error: FB_SERVICE_NOT_RESPONDING_MESSAGE };
  const down = !(err instanceof FbServiceError) || err.kind === 'unreachable';
  return { success: false, ...extra, error: down ? FB_SERVICE_DOWN_MESSAGE : (err?.message || String(err)) };
}

/** Runs one RPC against the service (starting it if needed) and adapts the result; any failure becomes `{ success:false, error }`. */
async function viaService(
  manager: ManagerLike, method: string, params: any, map: (r: any) => any, extra: Record<string, any> = {},
  timeoutMs?: number,
) {
  let client: ClientLike;
  try {
    client = await manager.ensureRunning();
  } catch (err: any) {
    return { success: false, ...extra, error: err?.unresponsive ? FB_SERVICE_NOT_RESPONDING_MESSAGE : FB_SERVICE_DOWN_MESSAGE };
  }
  try {
    return map(await (timeoutMs === undefined ? client.call(method, params) : client.call(method, params, timeoutMs)));
  } catch (err: any) {
    return failure(err, extra);
  }
}

/**
 * fb:autoComment:* channels (kept from the in-process era; the renderer response shapes are unchanged), now served by
 * the FB Service. The file dialog of selectTemplateImage stays in main (`pickImage` returns the chosen path or null).
 */
export function registerAutoCommentServiceIpc(
  ipcMain: IpcMainLike,
  opts: { manager?: ManagerLike; pickImage: (event: any) => Promise<string | null> },
): void {
  const m = () => opts.manager ?? FbServiceManager.getInstance();
  const ok = (r: any) => ({ success: true, ...(r && typeof r === 'object' ? r : {}) });

  ipcMain.handle('fb:autoComment:selectTemplateImage', async (event) => {
    let sourcePath: string | null;
    try {
      sourcePath = await opts.pickImage(event);
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) };
    }
    if (!sourcePath) return { success: false, canceled: true };
    return importWithPreview(m(), sourcePath);
  });
  ipcMain.handle('fb:autoComment:getTemplateImagePreview', (_e, p: { filePath: string }) =>
    viaService(m(), 'autoComment.getTemplateImagePreview', { filePath: p?.filePath }, (url) => ({ success: true, preview_url: url })));
  ipcMain.handle('fb:autoComment:getConfigs', () =>
    viaService(m(), 'autoComment.getConfigs', undefined, (configs) => ({ success: true, configs }), { configs: [] }));
  ipcMain.handle('fb:autoComment:getConfig', (_e, p: { id: string }) =>
    viaService(m(), 'autoComment.getConfig', p, (config) => ({ success: true, config })));
  ipcMain.handle('fb:autoComment:saveConfig', (_e, p: any) =>
    viaService(m(), 'autoComment.saveConfig', p, (id) => ({ success: true, id })));
  ipcMain.handle('fb:autoComment:deleteConfig', (_e, p: { id: string }) =>
    viaService(m(), 'autoComment.deleteConfig', p, () => ({ success: true })));
  ipcMain.handle('fb:autoComment:getLogs', (_e, p: { configId: string; limit?: number }) =>
    viaService(m(), 'autoComment.getLogs', p, (logs) => ({ success: true, logs }), { logs: [] }));
  ipcMain.handle('fb:autoComment:runNow', (_e, p: { configId: string }) =>
    viaService(m(), 'autoComment.runNow', p, (result) =>
      result?.success === false
        ? { ...result, success: false, error: result.errors?.[0] || 'Auto comment chạy thất bại' }
        : { success: true, ...result }, {}, RUN_NOW_TIMEOUT_MS));
  ipcMain.handle('fb:autoComment:runJob', (_e, p: { configId: string }) =>
    viaService(m(), 'autoComment.runJobNow', p, (r) => ({ success: true, jobId: r?.jobId })));
  ipcMain.handle('fb:autoComment:cancelJob', (_e, p: { jobId: string }) =>
    viaService(m(), 'autoComment.cancelJob', p, (r) => r));
  ipcMain.handle('fb:autoComment:stopFlow', (_e, p: { configId: string }) =>
    viaService(m(), 'autoComment.stopFlow', p, (r) => ({ success: true, ...r })));
  ipcMain.handle('fb:autoComment:getJobs', (_e, p: any) =>
    viaService(m(), 'autoComment.getJobs', p || {}, (jobs) => ({ success: true, jobs }), { jobs: [] }));
  ipcMain.handle('fb:autoComment:getJobLogs', (_e, p: { jobId: string; limit?: number }) =>
    viaService(m(), 'autoComment.getJobLogs', p, (logs) => ({ success: true, logs }), { logs: [] }));
  ipcMain.handle('fb:autoComment:getQuota', (_e, p: { accountId: string }) =>
    viaService(m(), 'autoComment.getQuota', p, (quota) => ({ success: true, quota })));
  ipcMain.handle('fb:autoComment:setLimits', (_e, p: { accountId: string; limits: any }) =>
    viaService(m(), 'autoComment.setLimits', p, (limits) => ({ success: true, limits })));
  ipcMain.handle('fb:autoComment:getWorkerStatus', () =>
    viaService(m(), 'autoComment.getWorkerStatus', undefined, (status) => ({ success: true, status })));
  ipcMain.handle('fb:autoComment:checkAccountSession', (_e, p: { accountId: string }) =>
    viaService(m(), 'autoComment.checkAccountSession', p, (r) => ({ success: true, ...r }), { state: 'unknown' }));
  ipcMain.handle('fb:autoComment:fetchGroupPosts', (_e, p: any) =>
    viaService(m(), 'autoComment.fetchGroupPosts', p, ok, {}, FETCH_GROUP_POSTS_TIMEOUT_MS));
  ipcMain.handle('fb:autoComment:startWorker', () =>
    viaService(m(), 'autoComment.startWorker', undefined, () => ({ success: true })));
  ipcMain.handle('fb:autoComment:getStatus', () =>
    viaService(m(), 'autoComment.getStatus', undefined, (status) => ({ success: true, status })));
  ipcMain.handle('fb:autoComment:stopWorker', () =>
    viaService(m(), 'autoComment.stopWorker', undefined, () => ({ success: true })));
}

async function importWithPreview(manager: ManagerLike, sourcePath: string) {
  const imported = await viaService(manager, 'autoComment.importTemplateImage', { sourcePath }, (r) => r);
  if (imported.success === false) return imported;
  const filePath: string = imported.filePath;
  return viaService(manager, 'autoComment.getTemplateImagePreview', { filePath }, (preview) => ({
    success: true, attachment: { file_path: filePath, preview_url: preview },
  }));
}

/** Deplao's proxies of the active workspace, without passwords. */
function defaultProxyRows(): DeplaoProxyRows {
  const DatabaseService = require('../../src/services/database/DatabaseService').default;
  return {
    list: () => DatabaseService.getInstance().getProxies(),
    getById: (id) => DatabaseService.getInstance().getProxyById(id),
  };
}

export function registerFbServiceIpc(deps: FbServiceIpcDeps): void {
  const { ipcMain } = deps;
  const manager: ManagerLike = deps.manager ?? FbServiceManager.getInstance();
  const rows = () => deps.proxyRows ?? defaultProxyRows();
  const data = (r: any) => ({ success: true, data: r });

  ipcMain.handle('fbService:getStatus', async () => ({ success: true, data: manager.status() }));
  ipcMain.handle('fbService:stop', async () => {
    try { await manager.stop(); return { success: true }; } catch (err: any) { return { success: false, error: err?.message || String(err) }; }
  });
  ipcMain.handle('fbService:restart', async () => {
    try { await manager.restart(); return { success: true }; } catch (err: any) { return { success: false, error: err?.message || String(err) }; }
  });

  ipcMain.handle('fbService:accounts:list', () => viaService(manager, 'accounts.list', undefined, data));
  ipcMain.handle('fbService:accounts:startLogin', (_e, p: any) => viaService(manager, 'accounts.startLogin', p || {}, data));
  ipcMain.handle('fbService:accounts:cancelLogin', (_e, p: any) => viaService(manager, 'accounts.cancelLogin', p, data));
  ipcMain.handle('fbService:accounts:setProxy', (_e, p: any) => viaService(manager, 'accounts.setProxy', p, data));
  ipcMain.handle('fbService:accounts:check', (_e, p: any) => viaService(manager, 'accounts.check', p, data));
  ipcMain.handle('fbService:accounts:remove', (_e, p: any) => viaService(manager, 'accounts.remove', p, data));
  ipcMain.handle('fbService:accounts:openBrowser', (_e, p: any) => viaService(manager, 'accounts.openBrowser', p, data));
  ipcMain.handle('fbService:accounts:closeBrowser', (_e, p: any) => viaService(manager, 'accounts.closeBrowser', p, data));

  ipcMain.handle('fbService:proxies:list', () => viaService(manager, 'proxies.list', undefined, data));
  ipcMain.handle('fbService:proxies:create', (_e, p: any) => viaService(manager, 'proxies.create', p, data));
  ipcMain.handle('fbService:proxies:update', (_e, p: any) => viaService(manager, 'proxies.update', p, data));
  ipcMain.handle('fbService:proxies:remove', (_e, p: any) => viaService(manager, 'proxies.remove', p, data));
  ipcMain.handle('fbService:proxies:test', (_e, p: any) => viaService(manager, 'proxies.test', p, data));
  ipcMain.handle('fbService:proxies:import', (_e, p: { proxies: any[] }) => viaService(manager, 'proxies.import', p, data));

  ipcMain.handle('fbService:proxies:listDeplao', async () => {
    try {
      const list = rows().list().map(({ password, ...rest }: any) => ({ ...rest, hasPassword: !!password }));
      return { success: true, data: list };
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) };
    }
  });
  ipcMain.handle('fbService:proxies:importFromDeplao', async (_e, p: { ids: number[] }) => {
    let list: any[];
    try {
      list = (p?.ids ?? []).map((id) => rows().getById(id)).filter(Boolean).map((r: any) => ({
        name: r.name ?? '', type: r.type, host: r.host, port: r.port, username: r.username ?? '', password: r.password ?? '',
      }));
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) };
    }
    return viaService(manager, 'proxies.import', { proxies: list }, data);
  });

  // Push events and status changes to the renderer
  const send = deps.send ?? (() => {});
  manager.on('event', (channel: string, payload: any) => send('fbService:event', { channel, payload }));
  manager.on('status', (status: any) => send('fbService:event', { channel: 'status', payload: status }));
}
