import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import { openServiceDatabase, type SqlStore } from '../fbservice/db/ServiceDatabase';
import { nodeSqliteDriver } from '../fbservice/db/sqliteDriver';
import { importLegacyAutoComment } from '../fbservice/app/legacyImport';
import { collectLegacyBundle, runLegacyImportOnce } from '../../electron/fbservice/legacyBundle';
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
