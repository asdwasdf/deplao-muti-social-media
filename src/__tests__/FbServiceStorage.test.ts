import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { serviceDataPaths } from '../fbservice/core/paths';
import { createSecretBox } from '../fbservice/core/SecretBox';
import { openServiceDatabase } from '../fbservice/db/ServiceDatabase';
import { nodeSqliteDriver } from '../fbservice/db/sqliteDriver';

describe('serviceDataPaths', () => {
  it('derives every location from the root', () => {
    const p = serviceDataPaths('/data/fb-service');
    expect(p).toEqual({
      root: '/data/fb-service',
      db: path.join('/data/fb-service', 'fb-service.db'),
      profiles: path.join('/data/fb-service', 'browser-profiles'),
      images: path.join('/data/fb-service', 'auto-comment-images'),
      posts: path.join('/data/fb-service', 'group-posts'),
      lock: path.join('/data/fb-service', 'service.json'),
      log: path.join('/data/fb-service', 'fb-service.log'),
    });
  });
});

describe('SecretBox', () => {
  const box = createSecretBox(randomBytes(32));

  it('round-trips unicode text', () => {
    const text = 'c_user=100; xs=Xin chào 🌏; datr=ß';
    const sealed = box.seal(text);
    expect(sealed.startsWith('v1:')).toBe(true);
    expect(sealed.split(':')).toHaveLength(4);
    expect(box.open(sealed)).toBe(text);
  });

  it('uses a fresh IV each time', () => {
    expect(box.seal('a')).not.toBe(box.seal('a'));
  });

  it('returns null for tampered or malformed input', () => {
    const parts = box.seal('secret').split(':');
    const ct = parts[3];
    parts[3] = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1);
    expect(box.open(parts.join(':'))).toBeNull();
    expect(box.open('garbage')).toBeNull();
    expect(box.open('v2:a:b:c')).toBeNull();
    expect(box.open('')).toBeNull();
  });

  it('rejects a key that is not 32 bytes', () => {
    expect(() => createSecretBox(Buffer.alloc(16))).toThrow();
  });
});

describe('openServiceDatabase', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbsvc-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('opens twice, creates the schema and uses WAL', () => {
    const file = path.join(dir, 'fb-service.db');
    openServiceDatabase(file, nodeSqliteDriver).close();
    const db = openServiceDatabase(file, nodeSqliteDriver);
    const cols = (t: string) => db.query<any>(`PRAGMA table_info(${t})`).map(c => c.name);
    expect(cols('seeding_accounts')).toEqual(expect.arrayContaining(['facebook_id', 'cookie_sealed', 'health', 'proxy_id']));
    expect(cols('proxies')).toEqual(expect.arrayContaining(['password_sealed', 'host']));
    expect(cols('fb_auto_comment_configs')).toContain('imported_from_workspace');
    expect(cols('fb_auto_comment_logs')).toContain('config_id');
    expect(cols('fb_auto_comment_jobs')).toContain('config_id');
    expect(cols('fb_auto_comment_usage')).toContain('comment_count');
    expect(db.queryOne<any>('PRAGMA journal_mode')?.journal_mode).toBe('wal');
    db.close();
  });

  it('stores and reads settings', () => {
    const db = openServiceDatabase(path.join(dir, 'a.db'), nodeSqliteDriver);
    expect(db.getSetting('missing')).toBeNull();
    db.setSetting('k', 'v');
    expect(db.getSetting('k')).toBe('v');
    db.setSetting('k', 'v2');
    expect(db.getSetting('k')).toBe('v2');
    db.close();
  });

  it('run/query/queryOne work with params', () => {
    const db = openServiceDatabase(path.join(dir, 'b.db'), nodeSqliteDriver);
    db.run('INSERT INTO proxies (name, created_at, updated_at) VALUES (?, ?, ?)', ['p1', 1, 1]);
    expect(db.query<any>('SELECT name FROM proxies')).toEqual([{ name: 'p1' }]);
    expect(db.queryOne<any>('SELECT name FROM proxies WHERE id = ?', [999])).toBeUndefined();
    db.close();
  });
});
