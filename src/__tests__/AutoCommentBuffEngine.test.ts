jest.mock('axios');
const comment = jest.fn();
jest.mock('../services/facebook/autoCommentBrowser', () => ({
  withBrowserCommenter: jest.fn(async (_b: any, _a: string, fn: any) => fn({ comment })),
}));
const render = jest.fn();
jest.mock('../services/facebook/BrowserDebugService', () => ({
  ...jest.requireActual('../services/facebook/BrowserDebugService'),
  renderGroupFeed: (...args: any[]) => render(...args),
}));

import * as os from 'os';
import axios from 'axios';
import { openServiceDatabase } from '../fbservice/db/ServiceDatabase';
import { nodeSqliteDriver } from '../fbservice/db/sqliteDriver';
import { configureAccountDevice } from '../services/facebook/accountDevice';
import { FacebookAutoCommentService } from '../services/facebook/FacebookAutoCommentService';

const G = '548721893889172';
const U = '100012345678901';
const HOUR = 3600_000;

const story = (id: string, ageH: number, author = U, group = G) => ({
  post_id: id, actors: [{ id: author }],
  creation_time: Math.floor((Date.now() - ageH * HOUR) / 1000),
  url: `https://www.facebook.com/groups/${group}/posts/${id}/`,
});
const feed = (...stories: any[]) => ({
  success: true, url: 'https://www.facebook.com/x',
  html: `<script type="application/json">${JSON.stringify(stories)}</script>`,
});

let service: FacebookAutoCommentService;
function make(config: any = {}) {
  const db = openServiceDatabase(':memory:', nodeSqliteDriver);
  const session = { accountId: 'acc', facebookId: '1', cookie: 'c_user=1; xs=x', dataFB: {} as any, httpsAgent: undefined, proxyId: null };
  service = new FacebookAutoCommentService({
    db, browser: {} as any,
    sessions: { get: async () => session, check: async () => ({ state: 'verified' as const }), invalidate: () => {} } as any,
    imageDir: () => os.tmpdir(), postsDir: () => os.tmpdir(), emit: () => {},
  });
  jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);
  const id = service.saveConfig({
    account_id: 'acc', comments: [], group_ids: [G], target_user: U,
    max_posts_per_run: 5, schedule_minutes: 30, enabled: false, ...config,
  });
  return { db, id, run: () => service.runConfig(service.getConfig(id)!) };
}

beforeAll(() => configureAccountDevice({ profilesRoot: () => os.tmpdir() }));
beforeEach(() => {
  comment.mockReset().mockResolvedValue({ success: true, commentId: 'c', like: 'liked' });
  render.mockReset();
  (axios.get as jest.Mock).mockResolvedValue({ status: 200, data: '' });
  (axios.post as jest.Mock).mockRejectedValue(new Error('no graphql in tests'));
});
afterEach(() => service.stop());

test('likes and comments once on each of the 5 newest posts of the last 24 h', async () => {
  render.mockResolvedValue(feed(...[1, 2, 3, 4, 5, 6].map((n) => story(`10${n}`, n)), story('200', 30), story('300', 1, '42')));
  const r = await make().run();
  expect(r).toMatchObject({ success: true, commentsPosted: 5, postsTargeted: 5, errors: [] });
  expect(comment.mock.calls.map(([c]) => c.postUrl.match(/(\d+)\/$/)![1])).toEqual(['101', '102', '103', '104', '105']);
  expect(comment.mock.calls.every(([c]) => c.like === true && c.text.length > 0)).toBe(true);
  expect(render.mock.calls[0][2]).toBe(`https://www.facebook.com/groups/${G}/user/${U}/`);
});

test('the next run comments on the same post again with another phrase', async () => {
  render.mockResolvedValue(feed(story('101', 1)));
  const { run } = make();
  for (let i = 0; i < 4; i++) expect((await run()).commentsPosted).toBe(1);
  expect(new Set(comment.mock.calls.map(([c]) => c.text)).size).toBe(4);
});

test('the batch limit neither stops a buff flow nor is used up by it; 0 pauses the account', async () => {
  render.mockResolvedValue(feed(story('101', 1), story('102', 2), story('103', 3)));
  const { run } = make();
  service.setLimits('acc', { batchHours: 24, batchLimit: 2 });
  for (let i = 0; i < 3; i++) expect(await run()).toMatchObject({ success: true, commentsPosted: 3 });
  expect(service.getQuota('acc').batchUsed).toBe(0);
  service.setLimits('acc', { batchHours: 24, batchLimit: 0 });
  expect(await run()).toMatchObject({ success: false, commentsPosted: 0, errors: [expect.stringContaining('tạm dừng')] });
});

test('the worker schedules a buff flow even when the batch limit is used up', async () => {
  const { db, id } = make({ enabled: true });
  db.run(`INSERT INTO seeding_accounts (id, facebook_id, health, created_at) VALUES ('acc', '1', 'verified', 0)`);
  jest.spyOn(service, 'getQuota').mockReturnValue({ remaining: 0 } as any);
  const enqueue = jest.spyOn(service, 'enqueueJob').mockResolvedValue('j');
  await (service as any).enqueueDueJobs();
  expect(enqueue).toHaveBeenCalledWith(id, 'scheduled');
});

test('no recent post is a success with a note; unreadable markup is a failure', async () => {
  const { run } = make();
  render.mockResolvedValue(feed(story('200', 30)));
  expect(await run()).toMatchObject({ success: true, commentsPosted: 0, note: expect.stringContaining('Chưa có bài để buff') });
  render.mockResolvedValue({ success: true, url: 'x', html: `<a href="/groups/${G}/posts/101/">x</a>` });
  expect(await run()).toMatchObject({ success: false, errors: [expect.stringContaining('không đọc được người đăng')] });
  expect(comment).not.toHaveBeenCalled();
});

test('one failed post does not stop the others, and is passed over after 3 failures', async () => {
  render.mockResolvedValue(feed(story('101', 1), story('102', 2)));
  comment.mockImplementation(async ({ postUrl }: any) => postUrl.includes('/101/') ? { success: false, error: 'tắt bình luận' } : { success: true });
  const { run } = make();
  for (let i = 0; i < 3; i++) expect(await run()).toMatchObject({ success: false, commentsPosted: 1 });
  expect(await run()).toMatchObject({ success: true, commentsPosted: 1, postsTargeted: 1 });
});

test('the age limit is the flow\'s own setting and survives a save', async () => {
  render.mockResolvedValue(feed(story('101', 70), story('102', 110)));
  const { run, id } = make({ target_max_age_days: 4 });
  expect(service.getConfig(id)!.target_max_age_days).toBe(4);
  expect(await run()).toMatchObject({ success: true, commentsPosted: 1 });
});

test('the person\'s name is learned on a run and dropped when the target changes', async () => {
  const s = { ...story('101', 1), actors: [{ id: U, name: 'Trang Phạm' }] };
  render.mockResolvedValue(feed(s));
  const { run, id } = make();
  await run();
  expect(service.getConfig(id)!.target_name).toBe('Trang Phạm');
  service.saveConfig({ ...service.getConfig(id)!, schedule_minutes: 60 });
  expect(service.getConfig(id)!.target_name).toBe('Trang Phạm');
  service.saveConfig({ ...service.getConfig(id)!, target_user: '100099999999999' });
  expect(service.getConfig(id)!.target_name).toBe('');
});

test('a failed like keeps the comment and is shown in the log', async () => {
  render.mockResolvedValue(feed(story('101', 1)));
  comment.mockResolvedValue({ success: true, like: 'failed' });
  expect((await make().run()).logs[0]).toMatchObject({ status: 'success', error: expect.stringContaining('không like được') });
});

test('a profile name is resolved once and saved as the UID', async () => {
  render.mockImplementation(async (_b, _a, url) => url.includes('/groups/')
    ? feed(story('101', 1))
    : { success: true, url, html: `{"userVanity":"nguyen.van.a","userID":"${U}"}` });
  const { run, id } = make({ target_user: 'https://www.facebook.com/nguyen.van.a' });
  expect(service.getConfig(id)!.target_user).toBe('nguyen.van.a');
  expect((await run()).commentsPosted).toBe(1);
  expect(service.getConfig(id)!.target_user).toBe(U);
});

test('an unreadable target link is refused on save', () => {
  make();
  expect(() => service.saveConfig({ account_id: 'acc', group_ids: [G], target_user: 'https://www.facebook.com/share/abc/' })).toThrow('không hợp lệ');
});

test('editing a flow keeps its logs and jobs', async () => {
  render.mockResolvedValue(feed(story('101', 1)));
  const { run, id, db } = make();
  await run();
  db.run(`INSERT INTO fb_auto_comment_jobs (id, config_id, account_id, scheduled_at) VALUES ('j1', ?, 'acc', 1)`, [id]);
  service.saveConfig({ ...service.getConfig(id)!, schedule_minutes: 45 });
  expect(service.getConfig(id)!.schedule_minutes).toBe(45);
  expect(service.getLogs(id)).toHaveLength(1);
  expect(service.getJobs({ configId: id })).toHaveLength(1);
});

test('a 30-minute flow runs every 30 minutes, not every other tick', async () => {
  jest.useFakeTimers();
  try {
    const { db, id } = make({ enabled: true });
    db.run(`INSERT INTO seeding_accounts (id, facebook_id, health, created_at) VALUES ('acc', '1', 'verified', 0)`);
    let n = 0;
    const enqueue = jest.spyOn(service, 'enqueueJob').mockImplementation(async () => {
      const at = Date.now();
      db.run(`INSERT INTO fb_auto_comment_jobs (id, config_id, account_id, status, scheduled_at, ended_at) VALUES (?, ?, 'acc', 'success', ?, ?)`, [`j${++n}`, id, at, at + 30_000]);
      return `j${n}`;
    });
    await jest.advanceTimersByTimeAsync(61_000);
    expect(enqueue).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(64 * 60_000);
    expect(enqueue).toHaveBeenCalledTimes(3);
  } finally { jest.useRealTimers(); }
});

describe('two flows buffing the same person', () => {
  const G2 = '352410827176554';
  const base = { account_id: 'acc', comments: [], group_ids: [G], target_user: U, max_posts_per_run: 5, schedule_minutes: 30, enabled: true };

  test('same account, person and group is refused, on create and on enable', () => {
    make({ enabled: true });
    expect(() => service.saveConfig({ ...base, group_ids: [G2, G] })).toThrow(`group ${G} ở Flow 1`);
    const off = service.saveConfig({ ...base, enabled: false });
    expect(() => service.saveConfig({ ...service.getConfig(off)!, enabled: true })).toThrow('Flow 1');
  });

  test('another group, person or account is fine, and so is editing the flow itself', () => {
    const { id } = make({ enabled: true });
    service.saveConfig({ ...base, group_ids: [G2] });
    service.saveConfig({ ...base, target_user: '100099999999999' });
    service.saveConfig({ ...base, account_id: 'acc2' });
    service.saveConfig({ ...base, target_user: '', comments: ['hi'] });
    service.saveConfig({ ...service.getConfig(id)!, schedule_minutes: 60 });
    expect(service.getConfigs()).toHaveLength(5);
  });

  test('a clash hidden by a profile name is caught when the newer flow runs', async () => {
    render.mockImplementation(async (_b, _a, url) => url.includes('/groups/')
      ? feed(story('101', 1))
      : { success: true, url, html: `{"userVanity":"nguyen.van.a","userID":"${U}"}` });
    const { run } = make({ enabled: true, created_at: 1 });
    const second = service.saveConfig({ ...base, target_user: 'nguyen.van.a', created_at: 2 });
    expect(await service.runConfig(service.getConfig(second)!)).toMatchObject({ success: false, commentsPosted: 0, errors: [expect.stringContaining('Flow 1')] });
    expect((await run()).commentsPosted).toBe(1);
  });
});
