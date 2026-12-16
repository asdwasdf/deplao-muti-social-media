import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import Logger from '../../src/utils/Logger';
import { serviceDataPaths } from '../../src/fbservice/core/paths';
import { loadOrCreateCredentials, Crypt, ControlCredentials } from './credentials';
import { FbServiceClient, FbServiceChannel } from './FbServiceClient';
import { decideOnVersion } from './versionPolicy';

export type FbServiceStatus = {
  state: 'starting' | 'running' | 'stopped' | 'unresponsive';
  version?: string;
  restartPending?: boolean;
  error?: string;
};

interface ClientLike {
  call<T = any>(method: string, params?: any, timeoutMs?: number): Promise<T>;
  subscribe(onEvent: (channel: FbServiceChannel, payload: any) => void): () => void;
  close(): void;
}

export interface ManagerDeps {
  dataDir: string;
  appVersion: string;
  entryPath: string;
  execPath: string;
  browserExecutablePath: string;
  spawn: (cmd: string, args: string[], opts: any) => any;
  isPidAlive: (pid: number) => boolean;
  kill: (pid: number) => void;
  crypt: Crypt;
  clientFactory: (baseUrl: string, token: string) => ClientLike;
  now: () => number;
  /** Test knobs; production defaults below. */
  pollIntervalMs?: number;
  startTimeoutMs?: number;
  healthTimeoutMs?: number;
  killWaitMs?: number;
}

interface Lock { pid: number; port: number; version?: string; startedAt?: number }
interface Health { version: string; pid: number; startedAt: number; runningJobs: number }

const STOP_BOUND_MS = 10_000;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export class FbServiceManager extends EventEmitter {
  private static instance: FbServiceManager | null = null;

  static getInstance(): FbServiceManager {
    if (!FbServiceManager.instance) FbServiceManager.instance = new FbServiceManager(productionDeps());
    return FbServiceManager.instance;
  }

  private _status: FbServiceStatus = { state: 'stopped' };
  private _client: ClientLike | null = null;
  private _pid: number | null = null;
  private unsub: (() => void) | null = null;
  private inflight: Promise<ClientLike> | null = null;
  private creds: ControlCredentials | null = null;
  private idleChecking = false;

  constructor(private deps: ManagerDeps) {
    super();
  }

  status(): FbServiceStatus { return { ...this._status }; }
  client(): FbServiceClient | null { return (this._client as unknown as FbServiceClient) ?? null; }

  /** Concurrent callers share one in-flight start (the service's own single-instance check is not atomic). */
  ensureRunning(): Promise<FbServiceClient> {
    if (this.inflight) return this.inflight as Promise<FbServiceClient>;
    if (this._client && this._pid && this.deps.isPidAlive(this._pid)) return Promise.resolve(this._client as unknown as FbServiceClient);
    return this.run(() => this.start(true)) as Promise<FbServiceClient>;
  }

  async restart(): Promise<void> {
    if (this.inflight) { try { await this.inflight; } catch { /* restarting anyway */ } }
    await this.run(async () => {
      this.setStatus({ ...this._status, restartPending: false });
      await this.stopCurrent();
      return this.start(false);
    });
  }

  /** Bounded: never blocks an update install for longer than STOP_BOUND_MS. */
  async stop(): Promise<void> {
    if (this.inflight) { try { await this.inflight; } catch { /* stopping anyway */ } }
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>(r => { timer = setTimeout(r, STOP_BOUND_MS); });
    try {
      await Promise.race([this.stopCurrent().catch(e => Logger.warn(`[FbService] stop failed: ${e?.message || e}`)), bound]);
    } finally {
      clearTimeout(timer);
    }
    this.setStatus({ state: 'stopped' });
  }

  // ─── internals ───────────────────────────────────────────────────────────

  private run(fn: () => Promise<ClientLike>): Promise<ClientLike> {
    const p = fn().finally(() => { if (this.inflight === p) this.inflight = null; });
    this.inflight = p;
    return p;
  }

  private setStatus(s: FbServiceStatus) {
    this._status = s;
    this.emit('status', this.status());
  }

  private credentials(): ControlCredentials {
    if (!this.creds) this.creds = loadOrCreateCredentials(this.deps.dataDir, this.deps.crypt);
    return this.creds;
  }

  private readLock(): Lock | null {
    try {
      const o = JSON.parse(fs.readFileSync(serviceDataPaths(this.deps.dataDir).lock, 'utf8'));
      if (typeof o?.pid === 'number' && typeof o?.port === 'number') return o;
    } catch { /* absent or half-written */ }
    return null;
  }

  private makeClient(lock: Lock): ClientLike {
    return this.deps.clientFactory(`http://127.0.0.1:${lock.port}`, this.credentials().token);
  }

  private async start(allowVersionRestart: boolean): Promise<ClientLike> {
    this.setStatus({ state: 'starting' });
    try {
      this.credentials();
      const lock = this.readLock();
      if (lock && this.deps.isPidAlive(lock.pid)) {
        this._pid = lock.pid;
        const client = this.makeClient(lock);
        let health: Health;
        try {
          health = await client.call<Health>('service.health', {}, this.deps.healthTimeoutMs ?? 3000);
        } catch (e: any) {
          client.close();
          throw Object.assign(new Error(`FB Service (pid ${lock.pid}) is not responding`), { unresponsive: true });
        }
        return await this.adopt(client, lock, health, allowVersionRestart);
      }
      return await this.spawnAndAttach(allowVersionRestart);
    } catch (e: any) {
      if (e?.unresponsive) this.setStatus({ state: 'unresponsive', error: e.message });
      else this.setStatus({ state: 'stopped', error: e?.message || String(e) });
      throw e;
    }
  }

  private async adopt(client: ClientLike, lock: Lock, health: Health, allowVersionRestart: boolean): Promise<ClientLike> {
    if (allowVersionRestart) {
      const decision = decideOnVersion(this.deps.appVersion, health.version, health.runningJobs);
      if (decision === 'restart-now') {
        Logger.info(`[FbService] version ${health.version} is older than ${this.deps.appVersion}, restarting`);
        this._client = client;
        this._pid = lock.pid;
        await this.stopCurrent();
        return this.spawnAndAttach(false, lock.pid);
      }
      this.attach(client, lock, health, decision === 'restart-when-idle');
      return client;
    }
    this.attach(client, lock, health, false);
    return client;
  }

  private attach(client: ClientLike, lock: Lock, health: Health, restartPending: boolean) {
    this.unsub?.();
    this._client = client;
    this._pid = lock.pid;
    this.unsub = client.subscribe((channel, payload) => {
      this.emit('event', channel, payload);
      if (channel === 'autoComment' && this._status.restartPending) void this.restartIfIdle();
    });
    this.setStatus({ state: 'running', version: health.version, restartPending: restartPending || undefined });
  }

  private async restartIfIdle() {
    if (this.idleChecking || !this._client) return;
    this.idleChecking = true;
    try {
      const h = await this._client.call<Health>('service.health', {}, this.deps.healthTimeoutMs ?? 3000);
      if (h.runningJobs === 0 && this._status.restartPending) await this.restart();
    } catch (e: any) {
      Logger.warn(`[FbService] idle restart check failed: ${e?.message || e}`);
    } finally {
      this.idleChecking = false;
    }
  }

  private async spawnAndAttach(allowVersionRestart: boolean, avoidPid?: number): Promise<ClientLike> {
    const { dataDir, appVersion, browserExecutablePath } = this.deps;
    fs.mkdirSync(dataDir, { recursive: true });
    const creds = this.credentials();
    const child = this.deps.spawn(this.deps.execPath, [this.deps.entryPath], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    let exitCode: number | null = null;
    child.on?.('exit', (code: number | null) => { exitCode = code ?? -1; });
    child.on?.('error', (err: any) => { Logger.error(`[FbService] spawn error: ${err?.message || err}`); exitCode = -1; });
    child.stdin.write(JSON.stringify({
      dataDir, key: creds.key.toString('base64'), token: creds.token, version: appVersion, browserExecutablePath,
    }) + '\n');
    child.stdin.end();
    child.unref?.();

    const deadline = this.deps.now() + (this.deps.startTimeoutMs ?? 15_000);
    const poll = this.deps.pollIntervalMs ?? 200;
    // Exit code 3 = another healthy instance already runs: keep polling and attach to it.
    while (this.deps.now() < deadline) {
      if (exitCode !== null && exitCode !== 3) throw new Error(`FB Service exited during startup (code ${exitCode})`);
      const lock = this.readLock();
      if (lock && lock.pid !== avoidPid && this.deps.isPidAlive(lock.pid)) {
        const client = this.makeClient(lock);
        try {
          const health = await client.call<Health>('service.health', {}, this.deps.healthTimeoutMs ?? 3000);
          return await this.adopt(client, lock, health, allowVersionRestart);
        } catch (e: any) {
          client.close();
          if (e?.unresponsive) throw e;
        }
      }
      await sleep(poll);
    }
    throw new Error('FB Service did not become healthy in time');
  }

  /** Graceful `service.stop`, then kill if it is still alive; always drops the local client. */
  private async stopCurrent(): Promise<void> {
    const lock = this.readLock();
    const pid = this._pid ?? lock?.pid ?? null;
    let client = this._client;
    if (!client && lock && this.deps.isPidAlive(lock.pid)) client = this.makeClient(lock);
    this.unsub?.();
    this.unsub = null;
    if (pid !== null && this.deps.isPidAlive(pid)) {
      if (client) { try { await client.call('service.stop', {}, 3000); } catch { /* fall through to kill */ } }
      if (!(await this.waitDead(pid))) {
        this.deps.kill(pid);
        await this.waitDead(pid);
      }
    }
    client?.close();
    this._client = null;
    this._pid = null;
  }

  private async waitDead(pid: number): Promise<boolean> {
    const deadline = this.deps.now() + (this.deps.killWaitMs ?? 3000);
    while (this.deps.isPidAlive(pid)) {
      if (this.deps.now() >= deadline) return false;
      await sleep(Math.min(50, this.deps.pollIntervalMs ?? 50));
    }
    return true;
  }
}

/** Real deps. Electron is required lazily so tests never load it. */
function productionDeps(): ManagerDeps {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { app, safeStorage } = require('electron');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { resolvePlaywrightBrowserPath } = require('../../src/services/facebook/FacebookUtils');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { spawn } = require('child_process');
  return {
    dataDir: path.join(app.getPath('userData'), 'fb-service'),
    appVersion: app.getVersion(),
    // dist-electron/electron/fbservice -> dist-electron/src/fbservice/main.js
    entryPath: path.join(__dirname, '../../src/fbservice/main.js'),
    execPath: process.execPath,
    browserExecutablePath: resolvePlaywrightBrowserPath(),
    spawn,
    isPidAlive: (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; } },
    kill: (pid: number) => { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } },
    crypt: {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (s: string) => safeStorage.encryptString(s),
      decrypt: (b: Buffer) => safeStorage.decryptString(b),
    },
    clientFactory: (baseUrl: string, token: string) => new FbServiceClient(baseUrl, token),
    now: () => Date.now(),
  };
}
