import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { parseBootstrap } from '../fbservice/core/bootstrap';

const ROOT = path.resolve(__dirname, '..', '..');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron');

function bootstrapLine(dataDir: string, token: string, key = randomBytes(32).toString('base64')) {
  return JSON.stringify({ dataDir, key, token, version: '9.9.9-test', browserExecutablePath: '/nonexistent/chrome' });
}

describe('parseBootstrap', () => {
  const good = { dataDir: '/tmp/x', key: randomBytes(32).toString('base64'), token: 't', version: '1', browserExecutablePath: '/c' };
  it('accepts a valid line', () => {
    expect(parseBootstrap(JSON.stringify(good)).token).toBe('t');
  });
  it('rejects a 16-byte key', () => {
    expect(() => parseBootstrap(JSON.stringify({ ...good, key: randomBytes(16).toString('base64') }))).toThrow();
  });
  it('rejects a missing token', () => {
    const { token, ...rest } = good;
    expect(() => parseBootstrap(JSON.stringify(rest))).toThrow();
  });
  it('rejects invalid json', () => {
    expect(() => parseBootstrap('not json')).toThrow();
  });
});

describe('FB Service process', () => {
  jest.setTimeout(60000);
  const children: ChildProcess[] = [];
  const dirs: string[] = [];

  function start(dataDir: string, token: string, key?: string) {
    const child = spawn(ELECTRON, ['-r', 'ts-node/register/transpile-only', 'src/fbservice/main.ts'], {
      cwd: ROOT,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);
    let out = '';
    child.stdout!.on('data', (d) => { out += d; });
    child.stderr!.on('data', (d) => { out += d; });
    child.stdin!.end(bootstrapLine(dataDir, token, key) + '\n');
    const exited = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    return { child, exited, output: () => out };
  }

  async function waitFor<T>(fn: () => T | undefined | false, ms = 40000): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('timeout');
  }

  async function call(port: number, token: string, method: string) {
    const res = await fetch(`http://127.0.0.1:${port}/v1/call/${method}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}',
    });
    return res.json() as Promise<any>;
  }

  const readInfo = (dir: string) => () => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'service.json'), 'utf8')); } catch { return undefined; }
  };

  afterEach(() => {
    for (const c of children.splice(0)) if (c.exitCode === null) c.kill('SIGKILL');
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('starts, answers health, rejects a second instance, and stops gracefully', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbsvc-'));
    dirs.push(dir);
    const token = randomBytes(16).toString('hex');
    const key = randomBytes(32).toString('base64');
    const first = start(dir, token, key);
    const info = await waitFor(readInfo(dir));
    expect(info.version).toBe('9.9.9-test');
    expect(info.pid).toBe(first.child.pid);
    expect(JSON.stringify(info)).not.toContain(token);
    expect(() => process.kill(info.pid, 0)).not.toThrow();
    expect((fs.statSync(path.join(dir, 'service.json')).mode & 0o777)).toBe(0o600);

    const health = await call(info.port, token, 'service.health');
    expect(health.ok).toBe(true);
    expect(health.result.version).toBe('9.9.9-test');

    const second = start(dir, token, key);
    expect(await second.exited).toBe(3);
    expect((await call(info.port, token, 'service.health')).ok).toBe(true);

    expect((await call(info.port, token, 'service.stop')).ok).toBe(true);
    expect(await first.exited).toBe(0);
    expect(fs.existsSync(path.join(dir, 'service.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'fb-service.log'))).toBe(true);
  });

  it('exits with code 1 on a bad bootstrap line', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbsvc-'));
    dirs.push(dir);
    const child = spawn(ELECTRON, ['-r', 'ts-node/register/transpile-only', 'src/fbservice/main.ts'], {
      cwd: ROOT, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'ignore', 'ignore'],
    });
    children.push(child);
    child.stdin!.end('{"dataDir":"x"}\n');
    const code = await new Promise((r) => child.on('exit', r));
    expect(code).toBe(1);
  });

  it('takes over a stale service.json and exits cleanly on SIGTERM', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbsvc-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'service.json'), JSON.stringify({ pid: 999999, port: 1, version: 'old', startedAt: 1 }));
    const token = randomBytes(16).toString('hex');
    const p = start(dir, token);
    const info = await waitFor(() => { const i = readInfo(dir)(); return i && i.pid === p.child.pid ? i : undefined; });
    expect(info.version).toBe('9.9.9-test');
    p.child.kill('SIGTERM');
    expect(await p.exited).toBe(0);
    expect(fs.existsSync(path.join(dir, 'service.json'))).toBe(false);
  });
});

describe('runService startup failure', () => {
  it('stops the app and rejects when app.start throws', async () => {
    const { runService } = require('../fbservice/main');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbsvc-'));
    const stop = jest.fn(async () => {});
    const fake = () => ({ methods: {}, events: new (require('events').EventEmitter)(), start: async () => { throw new Error('boom'); }, stop, runningJobs: () => 0 });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(runService(
        { dataDir: dir, key: randomBytes(32).toString('base64'), token: 't', version: '1', browserExecutablePath: '/c' },
        { createServiceApp: fake as any },
      )).rejects.toThrow('boom');
      expect(stop).toHaveBeenCalled();
      expect(fs.existsSync(path.join(dir, 'service.json'))).toBe(false);
    } finally {
      spy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ServiceApp.stop job recovery', () => {
  it('leaves no job running or pending', async () => {
    const { createServiceApp } = require('../fbservice/app/ServiceApp');
    const { createSecretBox } = require('../fbservice/core/SecretBox');
    const { nodeSqliteDriver } = require('../fbservice/db/sqliteDriver');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbsvc-'));
    const paths = require('../fbservice/core/paths').serviceDataPaths(dir);
    const fakeBrowser: any = { closeAll: async () => {}, close: async () => {} };
    const app = createServiceApp({
      paths, box: createSecretBox(randomBytes(32)), version: '1', browserExecutablePath: '/c',
      deps: { driver: nodeSqliteDriver, browser: fakeBrowser, loginService: { start: async () => ({ sessionId: 's' }), cancel: async () => {} } },
    });
    await app.start();
    const side = nodeSqliteDriver.open(paths.db);
    side.exec('PRAGMA foreign_keys = OFF');
    for (const [id, st] of [['j1', 'running'], ['j2', 'pending']]) {
      side.prepare(`INSERT INTO fb_auto_comment_jobs (id, config_id, account_id, status, scheduled_at) VALUES (?, 'c', 'a', ?, 1)`).run(id, st);
    }
    await app.stop();
    const rows = side.prepare('SELECT status FROM fb_auto_comment_jobs ORDER BY id').all() as any[];
    side.close();
    fs.rmSync(dir, { recursive: true, force: true });
    expect(rows.map((r) => r.status)).toEqual(['failed', 'failed']);
  });
});
