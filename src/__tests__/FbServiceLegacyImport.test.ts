jest.mock('../utils/Logger', () => ({ __esModule: true, default: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} } }));

import * as fs from 'fs';
import { EventEmitter } from 'events';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import { openServiceDatabase, type SqlStore } from '../fbservice/db/ServiceDatabase';
import { nodeSqliteDriver } from '../fbservice/db/sqliteDriver';
import { importLegacyAutoComment } from '../fbservice/app/legacyImport';
import { collectLegacyBundle, runLegacyImportOnce } from '../../electron/fbservice/legacyBundle';
import { createLegacyImportRunner, type RuntimeWorkspace } from '../../electron/fbservice/legacyImportRunner';
import { AUTO_COMMENT_CONFIGS_SCHEMA, AUTO_COMMENT_JOBS_SCHEMA, AUTO_COMMENT_LOGS_SCHEMA } from '../services/facebook/autoCommentSchema';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

/** A Deplao-like workspace DB (legacy DDL, FK to fb_accounts left out). */
function deplaoDb(): SqlStore & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec(AUTO_COMMENT_CONFIGS_SCHEMA);
  raw.exec(AUTO_COMMENT_LOGS_SCHEMA);
  raw.exec(AUTO_COMMENT_JOBS_SCHEMA.replace(/,\s*FOREIGN KEY \(account_id\)[^\n]*/, ''));
  raw.exec('ALTER TABLE fb_auto_comment_logs ADD COLUMN job_id TEXT');
  raw.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  return {
    raw,
    run: (sql, p = []) => { raw.prepare(sql).run(...p); },
    query: (sql, p = []) => raw.prepare(sql).all(...p) as any[],
    queryOne: (sql, p = []) => (raw.prepare(sql).get(...p) ?? undefined) as any,
    getSetting: (k) => (raw.prepare('SELECT value FROM settings WHERE key=?').get(k) as any)?.value ?? null,
    setSetting: (k, v) => { raw.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(k, v); },
  };
}

let tmp: string;
let imageDir: string;
let imagesDir: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-import-'));
  imageDir = path.join(tmp, 'media', 'auto-comment-images');
  imagesDir = path.join(tmp, 'service-images');
  fs.mkdirSync(imageDir, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function seed(db: ReturnType<typeof deplaoDb>) {
  const img = path.join(imageDir, 'a.png');
  fs.writeFileSync(img, PNG);
  const cfg = (id: string, att: string) => db.run(
    `INSERT INTO fb_auto_comment_configs (id, workspace_id, account_id, comments, group_ids, enabled, created_at, updated_at, comment_attachments)
     VALUES (?, 'w', 'acc1', '["hi","yo"]', '["123"]', 1, 1, 2, ?)`, [id, att]);
  cfg('c1', JSON.stringify([{ file_path: img }, null]));
  cfg('c2', '[]');
  db.run(`INSERT INTO fb_auto_comment_logs (id, config_id, group_id, post_id, executed_at, job_id) VALUES ('l1','c1','123','p1',5,'j1')`);
  db.run(`INSERT INTO fb_auto_comment_jobs (id, config_id, account_id, status, scheduled_at) VALUES ('j1','c1','acc1','running',3)`);
  return img;
}

describe('importLegacyAutoComment', () => {
  it('imports flows disabled, unassigned, with images copied and logs/jobs', async () => {
    const src = deplaoDb();
    seed(src);
    const svc = openServiceDatabase(':memory:', nodeSqliteDriver);
    const res = await importLegacyAutoComment(svc, imagesDir, collectLegacyBundle(src, 'ws1', imageDir));
    expect(res).toEqual({ configs: 2, logs: 1, jobs: 1 });
    const rows = svc.query<any>('SELECT * FROM fb_auto_comment_configs ORDER BY id');
    expect(rows.map(r => [r.id, r.account_id, r.enabled, r.imported_from_workspace])).toEqual([['c1', '', 0, 'ws1'], ['c2', '', 0, 'ws1']]);
    const att = JSON.parse(rows[0].comment_attachments);
    expect(path.dirname(att[0].file_path)).toBe(imagesDir);
    expect(fs.existsSync(att[0].file_path)).toBe(true);
    expect(att[1]).toBeNull();
    expect(svc.queryOne<any>('SELECT account_id, status FROM fb_auto_comment_jobs')).toEqual({ account_id: '', status: 'cancelled' });
    expect(svc.queryOne<any>('SELECT job_id FROM fb_auto_comment_logs')?.job_id).toBe('j1');
  });

  it('drops attachments that are not valid images', async () => {
    const src = deplaoDb();
    const bad = path.join(imageDir, 'bad.png');
    fs.writeFileSync(bad, 'not an image at all');
    src.run(`INSERT INTO fb_auto_comment_configs (id, account_id, comments, created_at, updated_at, comment_attachments) VALUES ('c1','a','["x"]',1,2,?)`, [JSON.stringify([{ file_path: bad }])]);
    const svc = openServiceDatabase(':memory:', nodeSqliteDriver);
    await importLegacyAutoComment(svc, imagesDir, collectLegacyBundle(src, 'ws1', imageDir));
    expect(JSON.parse(svc.queryOne<any>('SELECT comment_attachments FROM fb_auto_comment_configs')!.comment_attachments)).toEqual([null]);
  });

  it('is idempotent', async () => {
    const src = deplaoDb();
    seed(src);
    const svc = openServiceDatabase(':memory:', nodeSqliteDriver);
    const bundle = collectLegacyBundle(src, 'ws1', imageDir);
    await importLegacyAutoComment(svc, imagesDir, bundle);
    const again = await importLegacyAutoComment(svc, imagesDir, bundle);
    expect(again).toEqual({ configs: 0, logs: 0, jobs: 0 });
    expect(svc.queryOne<any>('SELECT COUNT(*) n FROM fb_auto_comment_configs')!.n).toBe(2);
    expect(svc.queryOne<any>('SELECT COUNT(*) n FROM fb_auto_comment_logs')!.n).toBe(1);
    expect(fs.readdirSync(imagesDir)).toHaveLength(1);
  });
});

describe('importLegacyAutoComment robustness', () => {
  it('replaces a truncated copy left by an interrupted import', async () => {
    const src = deplaoDb();
    const img = seed(src);
    const svc = openServiceDatabase(':memory:', nodeSqliteDriver);
    const bundle = collectLegacyBundle(src, 'ws1', imageDir);
    await importLegacyAutoComment(svc, imagesDir, bundle);
    const dest = JSON.parse(svc.queryOne<any>("SELECT comment_attachments FROM fb_auto_comment_configs WHERE id='c1'")!.comment_attachments)[0].file_path;
    fs.writeFileSync(dest, PNG.subarray(0, 4)); // truncated
    await importLegacyAutoComment(svc, imagesDir, bundle);
    expect(fs.readFileSync(dest).equals(fs.readFileSync(img))).toBe(true);
    expect(fs.readdirSync(imagesDir).filter(f => f.endsWith('.tmp'))).toEqual([]);
  });

  it('copies a valid image from outside any managed dir and drops a non-image (current trust boundary)', async () => {
    const svc = openServiceDatabase(':memory:', nodeSqliteDriver);
    const good = path.join(tmp, 'elsewhere.png'); fs.writeFileSync(good, PNG);
    const bad = path.join(tmp, 'secret.txt'); fs.writeFileSync(bad, 'secret');
    const att = (p: string) => ({ file_path: p });
    const cfg: any = { id: 'c1', workspace_id: '', account_id: '', comments: ['a', 'b'], group_ids: [], created_at: 1, updated_at: 1, enabled: true, comment_attachments: [att(good), att(bad)] };
    await importLegacyAutoComment(svc, imagesDir, { workspaceId: 'w', configs: [cfg], logs: [], jobs: [], images: [{ originalPath: good }, { originalPath: bad }] });
    const a = JSON.parse(svc.queryOne<any>('SELECT comment_attachments FROM fb_auto_comment_configs')!.comment_attachments);
    expect(path.dirname(a[0].file_path)).toBe(imagesDir);
    expect(a[1]).toBeNull();
  });
});

describe('collectLegacyBundle', () => {
  it('never changes Deplao rows', () => {
    const src = deplaoDb();
    seed(src);
    const snap = () => createHash('sha1').update(JSON.stringify(['configs', 'logs', 'jobs'].map(t => src.query(`SELECT * FROM fb_auto_comment_${t} ORDER BY id`)))).digest('hex');
    const before = snap();
    const b = collectLegacyBundle(src, 'ws1', imageDir);
    expect(b.configs).toHaveLength(2);
    expect(b.images).toHaveLength(1);
    expect(snap()).toBe(before);
    expect(src.getSetting('fbservice_autocomment_imported')).toBeNull();
  });
});

describe('runLegacyImportOnce', () => {
  it('sets the flag only after success and retries after a failure', async () => {
    const src = deplaoDb();
    seed(src);
    const call = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({});
    await expect(runLegacyImportOnce(src, 'ws1', imageDir, { call })).rejects.toThrow('down');
    expect(src.getSetting('fbservice_autocomment_imported')).toBeNull();
    expect(await runLegacyImportOnce(src, 'ws1', imageDir, { call })).toBe('done');
    expect(src.getSetting('fbservice_autocomment_imported')).toBe('1');
    expect(call.mock.calls[1][0]).toBe('legacy.importAutoComment');
  });

  it('skips when flagged or when there are no flows', async () => {
    const src = deplaoDb();
    const call = jest.fn().mockResolvedValue({});
    expect(await runLegacyImportOnce(src, 'ws1', imageDir, { call })).toBe('skipped');
    seed(src);
    src.setSetting('fbservice_autocomment_imported', '1');
    expect(await runLegacyImportOnce(src, 'ws1', imageDir, { call })).toBe('skipped');
    expect(call).not.toHaveBeenCalled();
  });

  it('imports each workspace once', async () => {
    const a = deplaoDb(); const b = deplaoDb();
    seed(a); seed(b);
    const call = jest.fn().mockResolvedValue({});
    expect(await runLegacyImportOnce(a, 'wsA', imageDir, { call })).toBe('done');
    expect(await runLegacyImportOnce(b, 'wsB', imageDir, { call })).toBe('done');
    expect(await runLegacyImportOnce(a, 'wsA', imageDir, { call })).toBe('skipped');
    expect(call.mock.calls.map(c => c[1].workspaceId)).toEqual(['wsA', 'wsA', 'wsA', 'wsB', 'wsB', 'wsB']);
  });
});

describe('runLegacyImportOnce chunking and partial failure', () => {
  function manyLogs(db: ReturnType<typeof deplaoDb>, n: number) {
    seed(db);
    for (let i = 0; i < n; i++) db.run(`INSERT INTO fb_auto_comment_logs (id, config_id, group_id, post_id, executed_at) VALUES (?, 'c1', 'g', 'p', 1)`, ['m' + i]);
  }
  const serviceClient = (svc: SqlStore, failAt?: number) => {
    let n = 0;
    return { call: jest.fn(async (_m: string, b: any) => {
      if (failAt !== undefined && ++n === failAt) throw new Error('boom');
      return importLegacyAutoComment(svc, imagesDir, b);
    }) };
  };

  it('splits more than 500 logs into several calls and imports all', async () => {
    const src = deplaoDb(); manyLogs(src, 1200);
    const svc = openServiceDatabase(':memory:', nodeSqliteDriver);
    const client = serviceClient(svc);
    expect(await runLegacyImportOnce(src, 'ws1', imageDir, client)).toBe('done');
    expect(client.call.mock.calls.length).toBeGreaterThan(2);
    expect(svc.queryOne<any>('SELECT COUNT(*) n FROM fb_auto_comment_logs')!.n).toBe(1201);
  });

  it('keeps the flag unset when a later chunk fails, then completes on retry without duplicates', async () => {
    const src = deplaoDb(); manyLogs(src, 1200);
    const svc = openServiceDatabase(':memory:', nodeSqliteDriver);
    await expect(runLegacyImportOnce(src, 'ws1', imageDir, serviceClient(svc, 3))).rejects.toThrow('boom');
    expect(src.getSetting('fbservice_autocomment_imported')).toBeNull();
    expect(await runLegacyImportOnce(src, 'ws1', imageDir, serviceClient(svc))).toBe('done');
    expect(src.getSetting('fbservice_autocomment_imported')).toBe('1');
    expect(svc.queryOne<any>('SELECT COUNT(*) n FROM fb_auto_comment_logs')!.n).toBe(1201);
    expect(svc.queryOne<any>('SELECT COUNT(*) n FROM fb_auto_comment_configs')!.n).toBe(2);
  });
});

describe('legacy import runner (workspace switch / stopped service)', () => {
  const FLAG = 'fbservice_autocomment_imported';

  function fakeManager(state: string) {
    const m: any = new EventEmitter();
    m.state = state;
    m.ensureRunning = jest.fn(async () => { throw new Error('the runner must never start the service'); });
    m.status = () => ({ state: m.state });
    m.call = jest.fn(async () => ({}));
    m.client = jest.fn(() => ({ call: m.call }));
    m.setState = (s: string) => { m.state = s; m.emit('status', { state: s }); };
    return m;
  }

  /** Like DatabaseService.getInstance(): always the DB of the workspace running right now. */
  function workspaces() {
    const dbs: Record<string, ReturnType<typeof deplaoDb>> = { A: deplaoDb(), B: deplaoDb() };
    seed(dbs.A); seed(dbs.B);
    const w = { active: 'A' };
    const follow = {
      run: (q: string, p?: any[]) => dbs[w.active].run(q, p),
      query: (q: string, p?: any[]) => dbs[w.active].query(q, p),
      queryOne: (q: string, p?: any[]) => dbs[w.active].queryOne(q, p),
      getSetting: (k: string) => dbs[w.active].getSetting(k),
      setSetting: (k: string, v: string) => dbs[w.active].setSetting(k, v),
    } as SqlStore;
    const runtime = (): RuntimeWorkspace => ({ id: w.active, db: follow, dbPath: `/ws/${w.active}.db`, imageDir });
    const isCurrent = (id: string, dbPath: string) => w.active === id && `/ws/${w.active}.db` === dbPath;
    return { dbs, w, runtime, isCurrent };
  }

  it('a stopped service is never started by a workspace switch; the import waits until it runs again', async () => {
    const { dbs, runtime, isCurrent } = workspaces();
    const manager = fakeManager('stopped');
    const trigger = createLegacyImportRunner({ manager, runtime, isCurrent });
    await trigger();
    expect(manager.ensureRunning).not.toHaveBeenCalled();
    expect(manager.call).not.toHaveBeenCalled();
    expect(dbs.A.getSetting(FLAG)).toBeNull();
    manager.setState('running'); // the user starts it again
    await new Promise((r) => setTimeout(r, 50)); // the deferred import runs by itself
    expect(manager.call).toHaveBeenCalled();
    expect(dbs.A.getSetting(FLAG)).toBe('1');
    expect(manager.ensureRunning).not.toHaveBeenCalled();
  });

  it('checks the flag before anything else', async () => {
    const { dbs, runtime, isCurrent } = workspaces();
    dbs.A.setSetting(FLAG, '1');
    const manager = fakeManager('running');
    await createLegacyImportRunner({ manager, runtime, isCurrent })();
    expect(manager.client).not.toHaveBeenCalled();
    expect(manager.call).not.toHaveBeenCalled();
  });

  it('a workspace switch during the import never flags the other workspace', async () => {
    const { dbs, w, runtime, isCurrent } = workspaces();
    const manager = fakeManager('running');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    manager.call.mockImplementationOnce(async () => { await gate; return {}; });
    const trigger = createLegacyImportRunner({ manager, runtime, isCurrent });
    const run = trigger();
    await new Promise((r) => setTimeout(r, 10));
    w.active = 'B'; // switched while A's RPC is awaited
    release();
    await run;
    expect(dbs.B.getSetting(FLAG)).toBeNull();
    expect(dbs.A.getSetting(FLAG)).toBeNull();
    // Back on A: imported (idempotent on the service side) and flagged in A only
    w.active = 'A';
    await trigger();
    expect(dbs.A.getSetting(FLAG)).toBe('1');
    expect(dbs.B.getSetting(FLAG)).toBeNull();
  });
});
