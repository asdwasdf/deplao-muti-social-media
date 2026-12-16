import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { EventEmitter } from 'events';

jest.mock('../utils/Logger', () => ({ __esModule: true, default: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} } }));

import { decideOnVersion } from '../../electron/fbservice/versionPolicy';
import { loadOrCreateCredentials } from '../../electron/fbservice/credentials';
import { FbServiceManager, ManagerDeps } from '../../electron/fbservice/FbServiceManager';
import { FbServiceClient, FbServiceError } from '../../electron/fbservice/FbServiceClient';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fbsvc-mgr-'));

describe('decideOnVersion', () => {
  it('ok / restart-now / restart-when-idle', () => {
    expect(decideOnVersion('1.2.0', '1.2.0', 3)).toBe('ok');
    expect(decideOnVersion('1.3.0', '1.2.0', 0)).toBe('restart-now');
    expect(decideOnVersion('1.3.0', '1.2.0', 2)).toBe('restart-when-idle');
    expect(decideOnVersion('1.2.0', '1.3.0', 2)).toBe('restart-when-idle');
    expect(decideOnVersion('1.2.0', '1.3.0', 0)).toBe('restart-now');
  });
});

describe('loadOrCreateCredentials', () => {
  const fakeCrypt = (available: boolean) => ({
    available: () => available,
    encrypt: (s: string) => Buffer.from('enc:' + Buffer.from(s).toString('base64')),
    decrypt: (b: Buffer) => Buffer.from(b.toString().slice(4), 'base64').toString(),
  });
  it('round-trips with encryption', () => {
    const d = tmp();
    const a = loadOrCreateCredentials(d, fakeCrypt(true));
    const b = loadOrCreateCredentials(d, fakeCrypt(true));
    expect(a.key.length).toBe(32);
    expect(b.key.equals(a.key)).toBe(true);
    expect(b.token).toBe(a.token);
    expect(fs.readFileSync(path.join(d, 'control.bin'), 'utf8')).not.toContain(a.token);
  });
  it('round-trips as plaintext when unavailable', () => {
    const d = tmp();
    const a = loadOrCreateCredentials(d, fakeCrypt(false));
    const b = loadOrCreateCredentials(d, fakeCrypt(false));
    expect(b.token).toBe(a.token);
    expect(b.key.equals(a.key)).toBe(true);
  });
});

describe('FbServiceManager', () => {
  let dir: string;
  let alive: Set<number>;
  let nextPid: number;
  let spawnCalls: number;
  let killCalls: number[];
  let healthBy: Map<number, any>; // pid -> health result, or 'hang'
  let spawnExitCode: number | null;
  let stdinFails: boolean;

  function writeLock(pid: number, version = '2.0.0') {
    fs.writeFileSync(path.join(dir, 'service.json'), JSON.stringify({ pid, port: 4000 + pid, version, startedAt: 1 }));
  }

  function makeDeps(over: Partial<ManagerDeps> = {}): ManagerDeps {
    return {
      dataDir: dir,
      appVersion: '2.0.0',
      entryPath: '/x/main.js',
      execPath: '/x/electron',
      browserExecutablePath: '/x/chrome',
      pollIntervalMs: 5,
      startTimeoutMs: 400,
      healthTimeoutMs: 40,
      killWaitMs: 40,
      postKillWaitMs: 40,
      idlePollMs: 30,
      spawn: ((_cmd: string, _args: string[], _opts: any) => {
        spawnCalls++;
        const pid = nextPid++;
        const child: any = new EventEmitter();
        child.pid = pid;
        child.stdin = Object.assign(new EventEmitter(), { written: '', write(s: string) { this.written += s; }, end() {} });
        if (stdinFails) setTimeout(() => child.stdin.emit('error', new Error('EPIPE')), 5);
        child.unref = () => {};
        if (stdinFails) {
          // child died immediately: no lock, no exit event beyond the EPIPE
        } else if (spawnExitCode !== null) {
          setTimeout(() => child.emit('exit', spawnExitCode), 10);
        } else {
          setTimeout(() => { alive.add(pid); healthBy.set(pid, { version: '2.0.0', pid, startedAt: 1, runningJobs: 0 }); writeLock(pid); }, 20);
        }
        return child;
      }) as any,
      isPidAlive: (pid: number) => alive.has(pid),
      kill: (pid: number) => { killCalls.push(pid); alive.delete(pid); },
      crypt: { available: () => false, encrypt: (s: string) => Buffer.from(s), decrypt: (b: Buffer) => b.toString() },
      clientFactory: (baseUrl: string) => {
        const pid = Number(baseUrl.split(':').pop()) - 4000;
        return {
          call: async (method: string) => {
            const h = healthBy.get(pid);
            if (method === 'service.stop' && h !== 'hang') { alive.delete(pid); return { ok: true }; }
            if (!alive.has(pid) || h === 'hang' || !h) { await new Promise(r => setTimeout(r, 60)); throw new FbServiceError('timeout', 'hang'); }
            return h;
          },
          subscribe: () => () => {},
          close: () => {},
        } as any;
      },
      now: () => Date.now(),
      ...over,
    };
  }

  beforeEach(() => {
    dir = tmp();
    alive = new Set();
    nextPid = 1000;
    spawnCalls = 0;
    killCalls = [];
    healthBy = new Map();
    spawnExitCode = null;
    stdinFails = false;
  });

  it('spawns once when service.json has a dead pid', async () => {
    writeLock(555);
    const m = new FbServiceManager(makeDeps());
    await m.ensureRunning();
    expect(spawnCalls).toBe(1);
    expect(m.status().state).toBe('running');
  });

  it('attaches (no spawn) to a live service that answers health', async () => {
    writeLock(777);
    alive.add(777);
    healthBy.set(777, { version: '2.0.0', pid: 777, startedAt: 1, runningJobs: 0 });
    const m = new FbServiceManager(makeDeps());
    await m.ensureRunning();
    expect(spawnCalls).toBe(0);
    expect(m.status().state).toBe('running');
  });

  it('shares one spawn between concurrent ensureRunning calls', async () => {
    const m = new FbServiceManager(makeDeps());
    const [a, b] = await Promise.all([m.ensureRunning(), m.ensureRunning()]);
    expect(spawnCalls).toBe(1);
    expect(a).toBe(b);
  });

  it('attaches to the running instance when the spawned child exits with code 3', async () => {
    spawnExitCode = 3;
    // The "other" instance appears shortly after our child loses the race.
    setTimeout(() => { alive.add(900); healthBy.set(900, { version: '2.0.0', pid: 900, startedAt: 1, runningJobs: 0 }); writeLock(900); }, 30);
    const m = new FbServiceManager(makeDeps());
    await m.ensureRunning();
    expect(spawnCalls).toBe(1);
    expect(m.status().state).toBe('running');
  });

  it('marks a live but unanswering service unresponsive; restart kills then spawns', async () => {
    writeLock(888);
    alive.add(888);
    healthBy.set(888, 'hang');
    const m = new FbServiceManager(makeDeps());
    await expect(m.ensureRunning()).rejects.toBeTruthy();
    expect(m.status().state).toBe('unresponsive');
    expect(spawnCalls).toBe(0);
    await m.restart();
    expect(killCalls).toContain(888);
    expect(spawnCalls).toBe(1);
    expect(m.status().state).toBe('running');
  });

  it('restart-when-idle: restarts once runningJobs reaches 0', async () => {
    writeLock(777, '1.0.0');
    alive.add(777);
    healthBy.set(777, { version: '1.0.0', pid: 777, startedAt: 1, runningJobs: 2 });
    const events = new EventEmitter();
    const m = new FbServiceManager(makeDeps({
      clientFactory: ((baseUrl: string) => {
        const inner = makeDeps().clientFactory(baseUrl, 't') as any;
        return { ...inner, subscribe: (fn: any) => { events.on('e', fn); return () => events.off('e', fn); } };
      }) as any,
    }));
    await m.ensureRunning();
    expect(m.status().restartPending).toBe(true);
    expect(spawnCalls).toBe(0);
    healthBy.set(777, { version: '1.0.0', pid: 777, startedAt: 1, runningJobs: 0 });
    events.emit('e', 'autoComment', { type: 'job-finished' });
    await new Promise(r => setTimeout(r, 300));
    expect(spawnCalls).toBe(1);
    expect(m.status().restartPending).toBeFalsy();
  });

  it('has no workspace dependency (source-level)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../electron/fbservice/FbServiceManager.ts'), 'utf8');
    expect(src).not.toMatch(/WorkspaceManager|workspace/i);
  });

  it('two concurrent restart() calls produce one stop and one spawn', async () => {
    const m = new FbServiceManager(makeDeps());
    await m.ensureRunning();
    expect(spawnCalls).toBe(1);
    await Promise.all([m.restart(), m.restart()]);
    expect(spawnCalls).toBe(2);
    expect(killCalls).toEqual([]); // graceful stop, no kill, exactly one stop
    expect(m.status().state).toBe('running');
  });

  it('polls health as a fallback and restarts when idle even without events', async () => {
    writeLock(777, '1.0.0');
    alive.add(777);
    healthBy.set(777, { version: '1.0.0', pid: 777, startedAt: 1, runningJobs: 1 });
    const m = new FbServiceManager(makeDeps());
    await m.ensureRunning();
    expect(m.status().restartPending).toBe(true);
    await new Promise(r => setTimeout(r, 80));
    expect(spawnCalls).toBe(0); // still busy
    healthBy.set(777, { version: '1.0.0', pid: 777, startedAt: 1, runningJobs: 0 });
    await new Promise(r => setTimeout(r, 300));
    expect(spawnCalls).toBe(1);
    expect(m.status().restartPending).toBeFalsy();
  });

  it('fails the start cleanly on a stdin EPIPE', async () => {
    stdinFails = true;
    const m = new FbServiceManager(makeDeps());
    await expect(m.ensureRunning()).rejects.toThrow(/exited during startup/);
    expect(m.status().state).toBe('stopped');
  });

  it('stop() asks the service to stop and reports stopped', async () => {
    const m = new FbServiceManager(makeDeps());
    await m.ensureRunning();
    await m.stop();
    expect(m.status().state).toBe('stopped');
  });
});

describe('FbServiceClient', () => {
  it('maps responses and errors', async () => {
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer good') { res.statusCode = 401; return res.end('{}'); }
      res.setHeader('content-type', 'application/json');
      if (req.url!.endsWith('/boom')) return res.end(JSON.stringify({ ok: false, error: 'bad' }));
      if (req.url!.endsWith('/slow')) return;
      res.end(JSON.stringify({ ok: true, result: { hi: 1 } }));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as any).port;
    const url = `http://127.0.0.1:${port}`;
    try {
      await expect(new FbServiceClient(url, 'good').call('x')).resolves.toEqual({ hi: 1 });
      await expect(new FbServiceClient(url, 'bad').call('x')).rejects.toMatchObject({ kind: 'unauthorized' });
      await expect(new FbServiceClient(url, 'good').call('boom')).rejects.toMatchObject({ kind: 'remote', message: 'bad' });
      await expect(new FbServiceClient(url, 'good').call('slow', {}, 50)).rejects.toMatchObject({ kind: 'timeout' });
    } finally {
      (server as any).closeAllConnections?.();
      server.close();
    }
    await expect(new FbServiceClient(url, 'good').call('x')).rejects.toMatchObject({ kind: 'unreachable' });
  });
});
