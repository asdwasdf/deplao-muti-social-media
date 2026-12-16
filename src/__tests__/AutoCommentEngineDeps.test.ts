// Loading any of these from the engine means it still reaches Deplao/Electron: fail loudly.
jest.mock('../services/database/DatabaseService', () => { throw new Error('DatabaseService must not be loaded'); });
jest.mock('../services/facebook/FacebookService', () => { throw new Error('FacebookService must not be loaded'); });
jest.mock('../services/secure/SecureSettingsService', () => { throw new Error('SecureSettingsService must not be loaded'); });
jest.mock('../utils/app/WorkspaceManager', () => { throw new Error('WorkspaceManager must not be loaded'); });
jest.mock('electron', () => { throw new Error('electron must not be loaded'); });
jest.mock('axios');
jest.mock('../services/facebook/autoCommentBrowser', () => ({
  withBrowserCommenter: jest.fn(async (_browser: any, _accountId: string, fn: any) =>
    fn({ comment: async () => ({ success: true, commentId: 'c1' }) })),
}));

import * as os from 'os';
import axios from 'axios';
import { openServiceDatabase } from '../fbservice/db/ServiceDatabase';
import { nodeSqliteDriver } from '../fbservice/db/sqliteDriver';
import { SessionError, type SeedingSession, type SessionProvider } from '../fbservice/accounts/SessionProvider';
import { configureAccountDevice } from '../services/facebook/accountDevice';
import { withBrowserCommenter } from '../services/facebook/autoCommentBrowser';
import {
  FacebookAutoCommentService,
  type AutoCommentDeps,
  type AutoCommentEvent,
} from '../services/facebook/FacebookAutoCommentService';

const GROUP = '548721893889172';
const feedHtml = [1104335322337295, 1104335322337296, 1104335322337297]
  .map((id) => `<a href="/groups/${GROUP}/permalink/${id}/">p</a>`)
  .join('\n');

function session(accountId: string): SeedingSession {
  return {
    accountId,
    facebookId: `fb-${accountId}`,
    cookie: `c_user=${accountId}; xs=x`,
    dataFB: { lsd: '' } as any,
    httpsAgent: undefined,
    proxyId: null,
  };
}

function setup(
  getSession: (accountId: string) => Promise<SeedingSession> = async (id) => session(id),
  emit?: (e: AutoCommentEvent) => void,
) {
  const db = openServiceDatabase(':memory:', nodeSqliteDriver);
  const events: AutoCommentEvent[] = [];
  const sessions: SessionProvider & { calls: string[] } = {
    calls: [],
    get: jest.fn(async (id: string) => { sessions.calls.push(`get:${id}`); return getSession(id); }),
    check: jest.fn(async () => ({ state: 'verified' as const })),
    invalidate: jest.fn((id: string) => { sessions.calls.push(`invalidate:${id}`); }),
  };
  const browser = { withPage: jest.fn(async () => { throw new Error('no browser in tests'); }) } as any;
  const deps: AutoCommentDeps = {
    db,
    sessions,
    browser,
    imageDir: () => os.tmpdir(),
    postsDir: () => os.tmpdir(),
    emit: emit ?? ((e) => events.push(e)),
  };
  const service = new FacebookAutoCommentService(deps);
  jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);
  return { db, events, sessions, browser, service };
}

const flow = (o: any = {}) => ({
  account_id: 'acc-a',
  comments: ['Xin chào'],
  group_ids: [GROUP],
  max_posts_per_run: 1,
  schedule_minutes: 1,
  enabled: true,
  ...o,
});

async function waitTerminal(service: FacebookAutoCommentService, jobId: string) {
  for (let i = 0; i < 200; i++) {
    const j = service.getJob(jobId);
    if (j && ['success', 'failed', 'cancelled'].includes(j.status)) return j;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`job ${jobId} did not finish`);
}

beforeAll(() => configureAccountDevice({ profilesRoot: () => os.tmpdir() }));
beforeEach(() => {
  (axios.get as jest.Mock).mockResolvedValue({ status: 200, data: feedHtml });
  (axios.post as jest.Mock).mockRejectedValue(new Error('no graphql in tests'));
});

let current: FacebookAutoCommentService | null = null;
afterEach(() => { current?.stop(); current = null; jest.useRealTimers(); });

test('a flow without an account is never enqueued by a worker tick', async () => {
  const { service, db } = setup();
  current = service;
  db.run(
    `INSERT INTO fb_auto_comment_configs (id, workspace_id, account_id, comments, group_ids, max_posts_per_run,
       schedule_minutes, enabled, created_at, updated_at) VALUES ('cfg-x', '', '', '["hi"]', ?, 1, 1, 1, 0, 0)`,
    [JSON.stringify([GROUP])],
  );
  await (service as any).enqueueDueJobs();
  expect(service.getJobs()).toEqual([]);
});

test('a flow whose account has no cookie is skipped by the worker', async () => {
  const { service, db } = setup();
  current = service;
  db.run(
    `INSERT INTO seeding_accounts (id, facebook_id, health, created_at) VALUES ('acc-a', '100', 'cookie_missing', 0)`,
  );
  db.run(
    `INSERT INTO fb_auto_comment_configs (id, workspace_id, account_id, comments, group_ids, max_posts_per_run,
       schedule_minutes, enabled, created_at, updated_at) VALUES ('cfg-y', '', 'acc-a', '["hi"]', ?, 1, 1, 1, 0, 0)`,
    [JSON.stringify([GROUP])],
  );
  await (service as any).enqueueDueJobs();
  expect(service.getJobs()).toEqual([]);
});

test('a flow whose seeding account no longer exists is skipped; a verified one is enqueued', async () => {
  const { service, db } = setup();
  current = service;
  db.run(`INSERT INTO seeding_accounts (id, facebook_id, health, created_at) VALUES ('acc-ok', '200', 'verified', 0)`);
  for (const [id, acc] of [['cfg-gone', 'acc-gone'], ['cfg-ok', 'acc-ok']]) {
    db.run(
      `INSERT INTO fb_auto_comment_configs (id, workspace_id, account_id, comments, group_ids, max_posts_per_run,
         schedule_minutes, enabled, created_at, updated_at) VALUES (?, '', ?, '["hi"]', ?, 1, 1, 1, 0, 0)`,
      [id, acc, JSON.stringify([GROUP])],
    );
  }
  jest.spyOn(service, 'enqueueJob').mockResolvedValue('job');
  await (service as any).enqueueDueJobs();
  expect((service.enqueueJob as jest.Mock).mock.calls).toEqual([['cfg-ok', 'scheduled']]);
});

test('a throwing emit never wedges a job or the account queue', async () => {
  const { service } = setup(undefined, () => { throw new Error('listener down'); });
  current = service;
  const id = service.saveConfig(flow());
  service.stop();
  const first = await service.runJobNow(id);
  expect((await waitTerminal(service, first.jobId)).status).toBe('success');
  const second = await service.runJobNow(id);
  expect((await waitTerminal(service, second.jobId)).status).toBe('success');
  expect(service.getWorkerStatus().runningCount).toBe(0);
});

test('an expired session fails only that account\'s job and reports its health', async () => {
  const { service, events } = setup(async (id) => {
    if (id === 'acc-a') throw new SessionError('boom', 'expired');
    return session(id);
  });
  current = service;
  const a = service.saveConfig(flow({ account_id: 'acc-a' }));
  const b = service.saveConfig(flow({ account_id: 'acc-b' }));
  service.stop();

  const [ja, jb] = await Promise.all([service.runJobNow(a), service.runJobNow(b)]);
  const [doneA, doneB] = await Promise.all([waitTerminal(service, ja.jobId), waitTerminal(service, jb.jobId)]);

  expect(doneA.status).toBe('failed');
  expect(doneA.error).toContain('hết hạn');
  expect(events).toContainEqual(expect.objectContaining({ type: 'account-health', accountId: 'acc-a', state: 'expired' }));
  expect(doneB.status).toBe('success');
  expect(doneB.comments_posted).toBe(1);
});

test('getConfigs lists disabled flows too, while the worker only sees enabled ones', () => {
  const { service } = setup();
  current = service;
  const on = service.saveConfig(flow());
  const off = service.saveConfig(flow({ enabled: false }));
  service.stop();
  expect(service.getConfigs().map((c) => c.id).sort()).toEqual([on, off].sort());
  expect((service as any).getAllEnabledConfigs().map((c: any) => c.id)).toEqual([on]);
});

test('saveConfig round-trips and a successful run emits pending → running → success', async () => {
  const { service, events, sessions, browser } = setup();
  current = service;
  const id = service.saveConfig(flow());
  service.stop();
  expect(service.getConfigs().map((c) => c.id)).toEqual([id]);

  const { jobId } = await service.runJobNow(id);
  const done = await waitTerminal(service, jobId);
  expect(done.status).toBe('success');

  const statuses = events
    .filter((e): e is Extract<AutoCommentEvent, { type: 'job' }> => e.type === 'job' && e.job.id === jobId)
    .map((e) => e.job.status);
  expect(statuses).toEqual(['pending', 'running', 'success']);
  // Each job starts from a freshly verified session, and comments go through the injected browser.
  expect(sessions.calls.slice(0, 2)).toEqual(['invalidate:acc-a', 'get:acc-a']);
  expect((withBrowserCommenter as jest.Mock).mock.lastCall[0]).toBe(browser);
  expect(service.getJobLogs(jobId)).toHaveLength(1);
});

test('worker start/stop are reported as events', () => {
  const { service, events } = setup();
  service.start();
  service.stop();
  expect(events.filter((e) => e.type === 'worker')).toEqual([
    { type: 'worker', running: true },
    { type: 'worker', running: false },
  ]);
});

test('getQuota counts only usage inside the current batch window, not earlier today', () => {
  const { service, db } = setup();
  const now = new Date(2026, 11, 15, 12, 0).getTime(); // batch 10:00-15:00
  const at = (h: number, m = 0) => new Date(2026, 11, 15, h, m).getTime();
  service.setLimits('acc-a', { batchHours: 5, batchLimit: 2 });
  const add = (count: number, ts: number) => db.run(
    'INSERT INTO fb_auto_comment_usage (account_id, comment_count, posted_at) VALUES (?, ?, ?)', ['acc-a', count, ts]);
  add(5, at(8));
  expect(service.getQuota('acc-a', now)).toMatchObject({ batchUsed: 0, remaining: 2 });
  add(1, at(10, 30));
  add(1, at(11));
  const q = service.getQuota('acc-a', now);
  expect(q.remaining).toBe(0);
  expect(q.batchUsed).toBe(2);
  expect(q).not.toHaveProperty('dayUsed');
});

test('shutdown cancels running and queued jobs, waits for them, and refuses new ones (nothing posts after stop)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { service } = setup(async (id) => { await gate; return session(id); });
  current = service;
  (withBrowserCommenter as jest.Mock).mockClear();
  (axios.get as jest.Mock).mockClear();
  const a = service.saveConfig(flow());
  const b = service.saveConfig(flow()); // same account: queued behind the first job
  const { jobId: ja } = await service.runJobNow(a);
  const { jobId: jb } = await service.runJobNow(b);
  await new Promise((r) => setTimeout(r, 20));
  expect(service.getJob(ja)!.status).toBe('running');
  expect(service.getJob(jb)!.status).toBe('pending');

  const done = service.shutdown(2000);
  release(); // the running job's session arrives only after the stop
  await done;
  expect(service.getJob(ja)!.status).toBe('cancelled');
  expect(service.getJob(jb)!.status).toBe('cancelled');
  expect(withBrowserCommenter).not.toHaveBeenCalled();
  expect(axios.get).not.toHaveBeenCalled();
  await expect(service.runJobNow(a)).rejects.toThrow();
  service.start();
  expect(service.getWorkerStatus().enabled).toBe(false);
});
