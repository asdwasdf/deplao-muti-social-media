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
  let forceKills: number[];
  let ignoresTerm: Set<number>;
  let closed: number[]; // pids whose client was closed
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
      resolveBrowserPath: () => '/x/chrome',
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
      kill: (pid: number, force?: boolean) => {
        if (force) forceKills.push(pid); else killCalls.push(pid);
        if (force || !ignoresTerm.has(pid)) alive.delete(pid);
      },
      crypt: { available: () => false, encrypt: (s: string) => Buffer.from(s), decrypt: (b: Buffer) => b.toString() },
      clientFactory: (baseUrl: string) => {
        const pid = Number(baseUrl.split(':').pop()) - 4000;
        return {
          call: async (method: string) => {
            const h = healthBy.get(pid);
            if (h === 'refused') throw new FbServiceError('unreachable', 'ECONNREFUSED');
            if (h === '401') throw new FbServiceError('unauthorized', 'FB Service rejected the token');
            if (method === 'service.stop' && h !== 'hang') { alive.delete(pid); return { ok: true }; }
            if (!alive.has(pid) || h === 'hang' || !h) { await new Promise(r => setTimeout(r, 60)); throw new FbServiceError('timeout', 'hang'); }
            return h;
          },
          subscribe: () => () => {},
          close: () => { closed.push(pid); },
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
    forceKills = [];
    ignoresTerm = new Set();
    closed = [];
    healthBy = new Map();
    spawnExitCode = null;
    stdinFails = false;
  });

  it('a missing browser fails the start with its reason instead of throwing at construction', async () => {
    const m = new FbServiceManager(makeDeps({
      resolveBrowserPath: () => { throw new Error('Không tìm thấy Playwright Chromium (chrome).'); },
    }));
    expect(m.status().state).toBe('stopped');
    await expect(m.ensureRunning()).rejects.toThrow('Playwright Chromium');
    expect(spawnCalls).toBe(0);
    expect(m.status()).toEqual({ state: 'stopped', error: expect.stringContaining('Playwright Chromium') });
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

  const R13_MSG = 'FB Service không phản hồi. Hãy thoát Deplao hoặc khởi động lại máy rồi thử lại.';

  it('marks a live but unanswering service unresponsive; restart over the unverified pid kills and spawns nothing when its identity is unknown', async () => {
    writeLock(888);
    alive.add(888);
    healthBy.set(888, 'hang');
    const identityCalls: number[] = [];
    const m = new FbServiceManager(makeDeps({ isFbServiceProcess: async (pid: number) => { identityCalls.push(pid); return null; } }));
    await expect(m.ensureRunning()).rejects.toMatchObject({ message: 'FB Service không phản hồi' });
    expect(m.status().state).toBe('unresponsive');
    expect(spawnCalls).toBe(0);
    await expect(m.restart()).rejects.toMatchObject({ message: R13_MSG });
    expect(identityCalls).toEqual([888]);
    expect(killCalls).toEqual([]);
    expect(forceKills).toEqual([]);
    expect(alive.has(888)).toBe(true);
    expect(spawnCalls).toBe(0);
    expect(m.status()).toMatchObject({ state: 'unresponsive', error: R13_MSG });
  });

  it('restart over a hung unverified pid whose command line is not FB Service: no kill, no spawn', async () => {
    writeLock(888);
    alive.add(888);
    healthBy.set(888, 'hang');
    const m = new FbServiceManager(makeDeps({ isFbServiceProcess: async () => false }));
    await expect(m.restart()).rejects.toMatchObject({ message: R13_MSG });
    expect(killCalls).toEqual([]);
    expect(forceKills).toEqual([]);
    expect(spawnCalls).toBe(0);
    expect(m.status()).toMatchObject({ state: 'unresponsive', error: R13_MSG });
  });

  it('restart without an identity checker never kills an unverified pid', async () => {
    writeLock(888);
    alive.add(888);
    healthBy.set(888, 'hang');
    const m = new FbServiceManager(makeDeps());
    await expect(m.restart()).rejects.toMatchObject({ message: R13_MSG });
    expect(forceKills).toEqual([]);
    expect(spawnCalls).toBe(0);
  });

  it('restart over a hung unverified pid proven to be FB Service: SIGKILLs it, waits for death, then spawns', async () => {
    writeLock(888);
    alive.add(888);
    healthBy.set(888, 'hang');
    const order: string[] = [];
    const base = makeDeps();
    const m = new FbServiceManager(makeDeps({
      isFbServiceProcess: async (pid: number) => { order.push(`identity:${pid}`); return true; },
      kill: (pid: number, force?: boolean) => { order.push(`kill:${pid}:${force ? 'force' : 'term'}`); base.kill(pid, force); },
      spawn: ((...a: any[]) => { order.push(`spawn:alive888=${alive.has(888)}`); return (base.spawn as any)(...a); }) as any,
    }));
    await m.restart();
    expect(order).toEqual(['identity:888', 'kill:888:force', 'spawn:alive888=false']);
    expect(spawnCalls).toBe(1);
    expect(m.status().state).toBe('running');
  });

  it('restart: a proven FB Service pid that survives SIGKILL is left unresponsive, nothing spawned', async () => {
    writeLock(888);
    alive.add(888);
    healthBy.set(888, 'hang');
    const m = new FbServiceManager(makeDeps({
      isFbServiceProcess: async () => true,
      kill: (pid: number, force?: boolean) => { if (force) forceKills.push(pid); else killCalls.push(pid); }, // never dies
    }));
    await expect(m.restart()).rejects.toMatchObject({ message: R13_MSG });
    expect(forceKills).toEqual([888]);
    expect(spawnCalls).toBe(0);
    expect(m.status()).toMatchObject({ state: 'unresponsive', error: R13_MSG });
  });

  it('a stale lock whose live (reused) pid refuses connections: spawns, never kills it', async () => {
    writeLock(888);
    alive.add(888); // some unrelated process got the pid
    healthBy.set(888, 'refused');
    const m = new FbServiceManager(makeDeps());
    await m.ensureRunning();
    expect(spawnCalls).toBe(1);
    expect(m.status().state).toBe('running');
    await m.restart();
    await m.stop();
    expect(killCalls).not.toContain(888);
    expect(forceKills).not.toContain(888);
    expect(alive.has(888)).toBe(true);
  });

  it('a lock pid that rejects the token (401) is unresponsive, not spawned over and not killed; restart follows its identity', async () => {
    writeLock(888);
    alive.add(888);
    healthBy.set(888, '401');
    let identity: boolean | null = null;
    const m = new FbServiceManager(makeDeps({ isFbServiceProcess: async () => identity }));
    await expect(m.ensureRunning()).rejects.toBeTruthy();
    expect(m.status().state).toBe('unresponsive');
    expect(m.status().error).toMatch(/từ chối/);
    expect(spawnCalls).toBe(0);
    await expect(m.restart()).rejects.toMatchObject({ message: R13_MSG });
    expect(killCalls).toEqual([]);
    expect(forceKills).toEqual([]);
    expect(spawnCalls).toBe(0);
    identity = true;
    await m.restart();
    expect(forceKills).toEqual([888]);
    expect(spawnCalls).toBe(1);
    expect(m.status().state).toBe('running');
  });

  it('a verified pid that died is forgotten: a reused pid in a later stale lock is never killed', async () => {
    writeLock(777);
    alive.add(777);
    healthBy.set(777, { version: '2.0.0', pid: 777, startedAt: 1, runningJobs: 0 });
    const m = new FbServiceManager(makeDeps({ monitorIntervalMs: 20 }));
    await m.ensureRunning();
    alive.delete(777); // our service died; the monitor sees it dead
    await new Promise(r => setTimeout(r, 150));
    expect(m.status().state).toBe('stopped');
    // An unrelated process now has pid 777 and the stale service.json still names it
    alive.add(777);
    healthBy.set(777, 'hang');
    await m.stop();
    expect(killCalls).not.toContain(777);
    expect(forceKills).not.toContain(777);
    expect(alive.has(777)).toBe(true);
  });

  it('a spawned child that exits is forgotten (exit event)', async () => {
    spawnExitCode = 3; // child 1000 exits at once; nothing healthy appears
    const m = new FbServiceManager(makeDeps());
    await expect(m.ensureRunning()).rejects.toBeTruthy();
    writeLock(1000); // a later unrelated process reuses the child's pid
    alive.add(1000);
    healthBy.set(1000, 'hang');
    await m.stop();
    expect(killCalls).not.toContain(1000);
    expect(forceKills).not.toContain(1000);
  });

  it('child exit 3 after a stale-lock spawn: attaches to the avoided pid once it answers health', async () => {
    writeLock(888);
    alive.add(888);
    healthBy.set(888, 'refused'); // looks stale: spawn while avoiding 888
    spawnExitCode = 3; // ... but 888 was our service still starting; it holds the instance lock
    setTimeout(() => healthBy.set(888, { version: '2.0.0', pid: 888, startedAt: 1, runningJobs: 0 }), 40);
    const m = new FbServiceManager(makeDeps());
    await m.ensureRunning();
    expect(spawnCalls).toBe(1);
    expect(m.status().state).toBe('running');
    expect(killCalls).toEqual([]);
  });

  it('child exit 3 with nothing healthy holding the lock: unresponsive, not stopped, no respawn', async () => {
    writeLock(888);
    alive.add(888);
    healthBy.set(888, 'refused');
    spawnExitCode = 3;
    const m = new FbServiceManager(makeDeps());
    await expect(m.ensureRunning()).rejects.toMatchObject({ message: 'FB Service không phản hồi' });
    expect(m.status()).toMatchObject({ state: 'unresponsive', error: 'FB Service không phản hồi' });
    expect(spawnCalls).toBe(1);
  });

  it('stop escalates SIGTERM -> SIGKILL for a verified service that hangs and ignores SIGTERM', async () => {
    writeLock(777);
    alive.add(777);
    healthBy.set(777, { version: '2.0.0', pid: 777, startedAt: 1, runningJobs: 0 });
    const m = new FbServiceManager(makeDeps());
    await m.ensureRunning();
    healthBy.set(777, 'hang');
    ignoresTerm.add(777);
    await m.stop();
    expect(killCalls).toEqual([777]);
    expect(forceKills).toEqual([777]);
    expect(alive.has(777)).toBe(false);
    expect(m.status().state).toBe('stopped');
  });

  it('monitor: a hung service turns unresponsive, recovers to running, and a dead one shows stopped', async () => {
    writeLock(777);
    alive.add(777);
    const healthy = { version: '2.0.0', pid: 777, startedAt: 1, runningJobs: 0 };
    healthBy.set(777, healthy);
    const m = new FbServiceManager(makeDeps({ monitorIntervalMs: 20 }));
    await m.ensureRunning();
    expect(m.status().state).toBe('running');
    healthBy.set(777, 'hang');
    await new Promise(r => setTimeout(r, 150));
    expect(m.status().state).toBe('unresponsive');
    expect(m.status().error).toBe('FB Service không phản hồi');
    healthBy.set(777, healthy);
    await new Promise(r => setTimeout(r, 150));
    expect(m.status().state).toBe('running');
    alive.delete(777);
    await new Promise(r => setTimeout(r, 150));
    expect(m.status().state).toBe('stopped');
    expect(closed).toContain(777);
    await m.stop();
  });

  it('monitor: a socket disconnect triggers an immediate health check', async () => {
    writeLock(777);
    alive.add(777);
    healthBy.set(777, { version: '2.0.0', pid: 777, startedAt: 1, runningJobs: 0 });
    let conn: ((c: boolean) => void) | null = null;
    const m = new FbServiceManager(makeDeps({
      monitorIntervalMs: 60_000,
      clientFactory: ((baseUrl: string) => ({
        ...(makeDeps().clientFactory(baseUrl, 't') as any),
        onConnectionChange: (cb: any) => { conn = cb; return () => { conn = null; }; },
      })) as any,
    }));
    await m.ensureRunning();
    alive.delete(777); // crashed
    conn!(false);
    await new Promise(r => setTimeout(r, 100));
    expect(m.status().state).toBe('stopped');
  });

  it('re-attaching closes the previous client', async () => {
    writeLock(777);
    alive.add(777);
    const healthy = { version: '2.0.0', pid: 777, startedAt: 1, runningJobs: 0 };
    healthBy.set(777, healthy);
    const m = new FbServiceManager(makeDeps({ monitorIntervalMs: 20 }));
    const first = await m.ensureRunning();
    healthBy.set(777, 'hang');
    await new Promise(r => setTimeout(r, 150));
    expect(m.status().state).toBe('unresponsive');
    healthBy.set(777, healthy);
    // While unresponsive, ensureRunning re-checks instead of handing out the stale client
    const second = await m.ensureRunning();
    expect(second).not.toBe(first);
    expect(closed).toContain(777);
    await m.stop();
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
