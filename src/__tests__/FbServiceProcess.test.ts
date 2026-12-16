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
