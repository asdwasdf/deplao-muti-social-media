import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import Logger from '../../src/utils/Logger';
import { serviceDataPaths } from '../../src/fbservice/core/paths';
import { loadOrCreateCredentials, Crypt, ControlCredentials } from './credentials';
import { FbServiceClient, FbServiceChannel } from './FbServiceClient';
import { decideOnVersion } from './versionPolicy';
import { isFbServiceProcess } from './processIdentity';

export type FbServiceStatus = {
  state: 'starting' | 'running' | 'stopped' | 'unresponsive';
  version?: string;
  restartPending?: boolean;
  error?: string;
};

interface ClientLike {
  call<T = any>(method: string, params?: any, timeoutMs?: number): Promise<T>;
  subscribe(onEvent: (channel: FbServiceChannel, payload: any) => void): () => void;
  /** Event-stream connection changes (disconnect / connect_error → false, connect → true). */
  onConnectionChange?(cb: (connected: boolean) => void): () => void;
  close(): void;
}

/** Shown in the FB Service screen (status.error) and returned by the IPC layer. */
export const FB_SERVICE_NOT_RESPONDING_MESSAGE = 'FB Service không phản hồi';
/** Restart found a hung service it may not kill (not proven to be FB Service, or it survived SIGKILL). */
export const FB_SERVICE_HUNG_MESSAGE = 'FB Service không phản hồi. Hãy thoát Deplao hoặc khởi động lại máy rồi thử lại.';

export interface ManagerDeps {
  dataDir: string;
  appVersion: string;
  entryPath: string;
  execPath: string;
  /**
   * Looked up at each spawn, never at construction: a missing browser (throws) then fails only that start, with its reason
   * in the status. Resolving it in getInstance() threw inside main's IPC registration and left every later handler unregistered.
   */
  resolveBrowserPath: () => string;
  spawn: (cmd: string, args: string[], opts: any) => any;
  isPidAlive: (pid: number) => boolean;
  /**
   * `force`: SIGKILL on POSIX. On Windows both are TerminateProcess. Only ever called for a verified PID, or (restart only)
   * for a hung PID whose command line proves it is the FB Service.
   */
  kill: (pid: number, force?: boolean) => void;
  /** Command-line identity of a PID: true = Deplao FB Service, false = something else, null = cannot tell. Absent = null. */
  isFbServiceProcess?: (pid: number) => Promise<boolean | null>;
  crypt: Crypt;
  clientFactory: (baseUrl: string, token: string) => ClientLike;
  now: () => number;
  /** Test knobs; production defaults below. */
  pollIntervalMs?: number;
  startTimeoutMs?: number;
  healthTimeoutMs?: number;
  /** Wait for the graceful stop before falling back to kill (default 8000). */
  killWaitMs?: number;
  /** Wait for the process to die after each kill step (default 1500; SIGTERM, then SIGKILL). */
  postKillWaitMs?: number;
  /** Health check of an attached service (default 30000); a socket disconnect also triggers one. */
  monitorIntervalMs?: number;
  /** Fallback poll while a restart is pending (default 30000). */
  idlePollMs?: number;
  /** Upper bound of stop() (default 15000, above the stopCurrent worst case). */
  stopBoundMs?: number;
}

interface Lock { pid: number; port: number; version?: string; startedAt?: number }
interface Health { version: string; pid: number; startedAt: number; runningJobs: number }

/** Above the stopCurrent worst case: service.stop 3 s + graceful 8 s + SIGTERM 1.5 s + SIGKILL 1.5 s. */
const STOP_BOUND_MS = 15_000;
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
  private tail: Promise<unknown> = Promise.resolve();
  private startP: Promise<ClientLike> | null = null;
  private restartP: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private creds: ControlCredentials | null = null;
  private idleChecking = false;
  /** PIDs proven to be our service in this session: a successful authenticated `service.health` reported them, or we spawned them. Nothing else is ever killed. */
  private verified = new Set<number>();
  private monitorTimer: NodeJS.Timeout | null = null;
  private unwatchConn: (() => void) | null = null;
  private monitorChecking = false;

  constructor(private deps: ManagerDeps) {
    super();
  }

  status(): FbServiceStatus { return { ...this._status }; }
  client(): FbServiceClient | null { return (this._client as unknown as FbServiceClient) ?? null; }

  /** Concurrent callers share one in-flight start (the service's own single-instance check is not atomic). */
  ensureRunning(): Promise<FbServiceClient> {
    if (this.startP) return this.startP as Promise<FbServiceClient>;
    if (!this.restartP && this._status.state === 'running' && this._client && this._pid && this.deps.isPidAlive(this._pid)) {
      return Promise.resolve(this._client as unknown as FbServiceClient);
    }
    const p: Promise<ClientLike> = this.enqueue(() => this.start(true)).finally(() => { if (this.startP === p) this.startP = null; });
    this.startP = p;
    return p as Promise<FbServiceClient>;
  }

  /** Concurrent restarts coalesce into one stop + one spawn. */
  restart(): Promise<void> {
    if (this.restartP) return this.restartP;
    const p: Promise<void> = this.enqueue(async () => {
      this.setStatus({ ...this._status, restartPending: false });
      await this.stopCurrent();
      await this.start(false, true);
    }).finally(() => { if (this.restartP === p) this.restartP = null; });
    this.restartP = p;
    return p;
  }

  /** Bounded: never blocks an update install for longer than the bound. */
  async stop(): Promise<void> {
    const bound = this.deps.stopBoundMs ?? STOP_BOUND_MS;
    let timer: NodeJS.Timeout | undefined;
    let boundWon = false;
    const timeout = new Promise<void>(r => { timer = setTimeout(() => { boundWon = true; r(); }, bound); });
    const work = this.enqueue(() => this.stopCurrent()).catch(e => Logger.warn(`[FbService] stop failed: ${e?.message || e}`));
    try {
      await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (boundWon) Logger.warn(`[FbService] stop did not finish within ${bound}ms; continuing (service may still be running)`);
    this.setStatus({ state: 'stopped' });
  }

  // ─── internals ───────────────────────────────────────────────────────────

  /** Every start/restart/stop runs through this single chain, one at a time, in call order. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.tail.catch(() => undefined).then(fn);
    this.tail = p;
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

  /**
   * `takeOver` (explicit restart only): a live lock PID that cannot be verified (hung or rejecting our token) still holds
   * the service's OS instance lock, so a new service could not start beside it. It is force-killed only when its command
   * line proves it is the FB Service; otherwise nothing is killed or spawned and the status stays unresponsive.
   */
  private async start(allowVersionRestart: boolean, takeOver = false): Promise<ClientLike> {
    this.setStatus({ state: 'starting' });
    try {
      this.credentials();
      const lock = this.readLock();
      if (lock && !this.deps.isPidAlive(lock.pid)) this.forget(lock.pid);
      if (lock && this.deps.isPidAlive(lock.pid)) {
        const client = this.makeClient(lock);
        let health: Health;
        try {
          health = await client.call<Health>('service.health', {}, this.deps.healthTimeoutMs ?? 3000);
        } catch (e: any) {
          client.close();
          const kind = e?.kind;
          if (kind === 'unreachable') {
            // Nothing listens on the lock's port: a stale service.json whose PID was reused (Windows keeps it across power-offs)
            Logger.warn(`[FbService] service.json pid ${lock.pid} does not answer on its port; treating the lock as stale`);
            return await this.spawnAndAttach(allowVersionRestart, lock.pid);
          }
          Logger.warn(`[FbService] health check of pid ${lock.pid} failed (${kind || 'error'}): ${e?.message || e}`);
          if (takeOver && !this.verified.has(lock.pid)) return await this.replaceUnverified(lock.pid, allowVersionRestart);
          const msg = kind === 'unauthorized'
            ? 'Một tiến trình khác đang giữ FB Service và từ chối kết nối của Deplao. Hãy thử Khởi động lại.'
            : FB_SERVICE_NOT_RESPONDING_MESSAGE;
          throw Object.assign(new Error(msg), { unresponsive: true });
        }
        return await this.adopt(client, this.verify(lock, health), health, allowVersionRestart);
      }
      return await this.spawnAndAttach(allowVersionRestart);
    } catch (e: any) {
      if (e?.unresponsive) this.setStatus({ state: 'unresponsive', error: e.message });
      else this.setStatus({ state: 'stopped', error: e?.message || String(e) });
      throw e;
    }
  }

  /** Restart over a live, unverified, unanswering lock PID: kill it only if it is provably the FB Service. */
  private async replaceUnverified(pid: number, allowVersionRestart: boolean): Promise<ClientLike> {
    let identity: boolean | null = null;
    try { identity = this.deps.isFbServiceProcess ? await this.deps.isFbServiceProcess(pid) : null; } catch { identity = null; }
    if (identity !== true) {
      Logger.warn(`[FbService] pid ${pid} does not answer and is not proven to be FB Service (${identity === false ? 'other process' : 'unknown'}); leaving it alone`);
      throw Object.assign(new Error(FB_SERVICE_HUNG_MESSAGE), { unresponsive: true });
    }
    Logger.warn(`[FbService] pid ${pid} is FB Service but does not answer; killing it before restarting`);
    this.deps.kill(pid, true);
    if (!(await this.waitDead(pid, (this.deps.postKillWaitMs ?? 1500) * 2))) {
      Logger.warn(`[FbService] pid ${pid} is STILL ALIVE after kill; not starting another service`);
      throw Object.assign(new Error(FB_SERVICE_HUNG_MESSAGE), { unresponsive: true });
    }
    return this.spawnAndAttach(allowVersionRestart, pid);
  }

  /** A PID seen dead may be reused by any process: it is no longer ours to kill. */
  private forget(pid: number | null | undefined) {
    if (typeof pid === 'number') this.verified.delete(pid);
  }

  /** Records the PID that an authenticated health reported; the lock is trusted only through it. */
  private verify(lock: Lock, health: Health): Lock {
    const pid = typeof health?.pid === 'number' ? health.pid : lock.pid;
    if (pid !== lock.pid) Logger.warn(`[FbService] service.json says pid ${lock.pid} but the service reports pid ${pid}`);
    this.verified.add(pid);
    return { ...lock, pid };
  }

  private async adopt(client: ClientLike, lock: Lock, health: Health, allowVersionRestart: boolean): Promise<ClientLike> {
    if (allowVersionRestart) {
      const decision = decideOnVersion(this.deps.appVersion, health.version, health.runningJobs);
      if (decision === 'restart-now') {
        Logger.info(`[FbService] service version ${health.version} differs from app version ${this.deps.appVersion}, restarting`);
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
    this.stopMonitor();
    // The replaced client's socket would otherwise keep reconnecting forever
    if (this._client && this._client !== client) this._client.close();
    this._client = client;
    this._pid = lock.pid;
    this.unsub = client.subscribe((channel, payload) => {
      this.emit('event', channel, payload);
      if (channel === 'autoComment' && this._status.restartPending) void this.restartIfIdle();
    });
    this.setStatus({ state: 'running', version: health.version, restartPending: restartPending || undefined });
    this.stopIdlePoll();
    if (restartPending) this.startIdlePoll();
    this.startMonitor(client);
  }

  /** Keeps the status honest after attach: a dead service shows "stopped", a hung one "unresponsive". */
  private startMonitor(client: ClientLike) {
    this.unwatchConn = client.onConnectionChange?.((connected) => { if (!connected) void this.checkAttached(client); }) ?? null;
    this.monitorTimer = setInterval(() => { void this.checkAttached(client); }, this.deps.monitorIntervalMs ?? 30_000);
    this.monitorTimer.unref?.();
  }

  private stopMonitor() {
    this.unwatchConn?.();
    this.unwatchConn = null;
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    this.monitorTimer = null;
  }

  private async checkAttached(client: ClientLike) {
    if (this.monitorChecking || this._client !== client) return;
    this.monitorChecking = true;
    try {
      let ok = false;
      try {
        await client.call<Health>('service.health', {}, this.deps.healthTimeoutMs ?? 3000);
        ok = true;
      } catch { /* decided below */ }
      // A start/restart/stop replaced or dropped the client meanwhile: not ours to judge any more
      if (this._client !== client || this._status.state === 'starting') return;
      if (ok) {
        if (this._status.state === 'unresponsive') this.setStatus({ ...this._status, state: 'running', error: undefined });
        return;
      }
      const pid = this._pid;
      if (pid === null || !this.deps.isPidAlive(pid)) {
        Logger.warn(`[FbService] attached service (pid ${pid}) is gone`);
        this.forget(pid);
        this.stopMonitor();
        this.unsub?.();
        this.unsub = null;
        this.stopIdlePoll();
        client.close();
        this._client = null;
        this._pid = null;
        this.setStatus({ state: 'stopped', error: 'FB Service đã dừng bất thường' });
      } else if (this._status.state !== 'unresponsive') {
        Logger.warn(`[FbService] attached service (pid ${pid}) does not answer health`);
        this.setStatus({ ...this._status, state: 'unresponsive', error: FB_SERVICE_NOT_RESPONDING_MESSAGE });
      }
    } finally {
      this.monitorChecking = false;
    }
  }

  /** Fallback for a missed final 'autoComment' event: poll health while a restart is pending. */
  private startIdlePoll() {
    this.idleTimer = setInterval(() => { void this.restartIfIdle(); }, this.deps.idlePollMs ?? 30_000);
    this.idleTimer.unref?.();
  }

  private stopIdlePoll() {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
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
    const { dataDir, appVersion } = this.deps;
    const browserExecutablePath = this.deps.resolveBrowserPath();
    fs.mkdirSync(dataDir, { recursive: true });
    const creds = this.credentials();
    const child = this.deps.spawn(this.deps.execPath, [this.deps.entryPath], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    const childPid: number | undefined = typeof child.pid === 'number' ? child.pid : undefined;
    if (childPid !== undefined) this.verified.add(childPid);
    let exitCode: number | null = null;
    child.on?.('exit', (code: number | null) => { exitCode = code ?? -1; this.forget(childPid); });
    child.on?.('error', (err: any) => { Logger.error(`[FbService] spawn error: ${err?.message || err}`); exitCode = -1; });
    // EPIPE when the child dies immediately must not crash the main process; the loop below fails the start cleanly.
    child.stdin.on?.('error', (err: any) => {
      Logger.error(`[FbService] stdin error: ${err?.message || err}`);
      if (exitCode === null) exitCode = -1; // a real 'exit' event (e.g. code 3) overwrites this
    });
    child.stdin.write(JSON.stringify({
      dataDir, key: creds.key.toString('base64'), token: creds.token, version: appVersion, browserExecutablePath,
    }) + '\n');
    child.stdin.end();
    child.unref?.();

    const deadline = this.deps.now() + (this.deps.startTimeoutMs ?? 15_000);
    const poll = this.deps.pollIntervalMs ?? 200;
    // Exit code 3 = another instance holds the service's instance lock: keep polling and attach to it once it answers,
    // even if it is the PID we meant to avoid (it recovered, or was still starting).
    while (this.deps.now() < deadline) {
      if (exitCode !== null && exitCode !== 3) throw new Error(`FB Service exited during startup (code ${exitCode})`);
      const lock = this.readLock();
      if (lock && (lock.pid !== avoidPid || exitCode === 3) && this.deps.isPidAlive(lock.pid)) {
        const client = this.makeClient(lock);
        try {
          const health = await client.call<Health>('service.health', {}, this.deps.healthTimeoutMs ?? 3000);
          return await this.adopt(client, this.verify(lock, health), health, allowVersionRestart);
        } catch (e: any) {
          client.close();
          if (e?.unresponsive) throw e;
        }
      }
      await sleep(poll);
    }
    // Someone holds the instance lock but never answered: a hung instance, never a reason to spawn again
    if (exitCode === 3) throw Object.assign(new Error(FB_SERVICE_NOT_RESPONDING_MESSAGE), { unresponsive: true });
    throw new Error('FB Service did not become healthy in time');
  }

  /**
   * Graceful `service.stop`, then SIGTERM, then SIGKILL if it is still alive; always drops the local client.
   * Only a verified PID is waited for and killed: an unverified lock PID only gets the (token-guarded) `service.stop`.
   */
  private async stopCurrent(): Promise<void> {
    const lock = this.readLock();
    const candidate = this._pid ?? lock?.pid ?? null;
    const pid = candidate !== null && this.verified.has(candidate) ? candidate : null;
    let client = this._client;
    if (!client && lock && this.deps.isPidAlive(lock.pid)) client = this.makeClient(lock);
    this.stopMonitor();
    this.unsub?.();
    this.unsub = null;
    this.stopIdlePoll();
    if (pid !== null && this.deps.isPidAlive(pid)) {
      if (client) { try { await client.call('service.stop', {}, 3000); } catch { /* fall through to kill */ } }
      if (!(await this.waitDead(pid, this.deps.killWaitMs ?? 8000))) {
        const step = this.deps.postKillWaitMs ?? 1500;
        Logger.warn(`[FbService] pid ${pid} did not stop gracefully, terminating`);
        this.deps.kill(pid, false);
        if (!(await this.waitDead(pid, step))) {
          Logger.warn(`[FbService] pid ${pid} still alive after SIGTERM, killing`);
          this.deps.kill(pid, true);
          const dead = await this.waitDead(pid, step);
          Logger.warn(`[FbService] pid ${pid} ${dead ? 'is dead' : 'is STILL ALIVE'} after kill`);
        }
      }
    } else if (client && candidate !== null && this.deps.isPidAlive(candidate)) {
      // Unverified: ask politely (only our service accepts the token), never kill
      try { await client.call('service.stop', {}, 3000); } catch { /* not ours or hung: leave it */ }
    }
    client?.close();
    this._client = null;
    this._pid = null;
  }

  private async waitDead(pid: number, ms: number): Promise<boolean> {
    const deadline = this.deps.now() + ms;
    while (this.deps.isPidAlive(pid)) {
      if (this.deps.now() >= deadline) return false;
      await sleep(Math.min(50, this.deps.pollIntervalMs ?? 50));
    }
    this.forget(pid);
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
    resolveBrowserPath: () => resolvePlaywrightBrowserPath(),
    spawn,
    isPidAlive: (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; } },
    kill: (pid: number, force?: boolean) => { try { process.kill(pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { /* already gone */ } },
    // Packaged: dist-electron/src/fbservice/main.js; dev (ts-node): src/fbservice/main.ts
    isFbServiceProcess: (pid: number) => isFbServiceProcess(pid, { execPath: process.execPath, entryMarker: 'fbservice/main' }),
    crypt: {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (s: string) => safeStorage.encryptString(s),
      decrypt: (b: Buffer) => safeStorage.decryptString(b),
    },
    clientFactory: (baseUrl: string, token: string) => new FbServiceClient(baseUrl, token),
    now: () => Date.now(),
  };
}
