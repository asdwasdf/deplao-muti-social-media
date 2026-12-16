import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { parseBootstrap, type Bootstrap } from './core/bootstrap';
import { serviceDataPaths, type ServiceDataPaths } from './core/paths';
import { createSecretBox } from './core/SecretBox';
import { acquireInstanceLock, type InstanceLock } from './core/instanceLock';
import { betterSqliteDriver, type SqliteDriver } from './db/sqliteDriver';

export const EXIT_ALREADY_RUNNING = 3;
/** Whole graceful shutdown, kept under Deplao's 8 s window before it escalates. */
const SHUTDOWN_BOUND_MS = 7000;

interface LockInfo { pid: number; port: number; version: string; startedAt: number }

function readLock(file: string): LockInfo | null {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof o?.pid === 'number' && typeof o?.port === 'number' ? o : null;
  } catch { return null; }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

function healthAnswers(port: number, token: string, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/v1/call/service.health', method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-length': 2 }, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => { try { resolve(JSON.parse(body).ok === true); } catch { resolve(false); } });
      },
    );
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end('{}');
  });
}

/**
 * Service diagnostics. Deliberately not console.*: production builds run scripts/strip-console.js over
 * dist-electron, which would silently drop these lines from fb-service.log. Written via process.stdout so
 * teeToLog() captures them.
 */
function slog(...args: any[]): void {
  const text = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? (a.stack || a.message) : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');
  try { process.stdout.write(text + '\n'); } catch { /* ignore */ }
}

/** Appends everything the process prints (including Logger output) to the service log. */
function teeToLog(file: string): { close(): Promise<void> } {
  const stream = fs.createWriteStream(file, { flags: 'a' });
  stream.on('error', () => { /* logging must never break the service */ });
  const originals: Array<[NodeJS.WriteStream, any]> = [];
  for (const s of [process.stdout, process.stderr]) {
    const orig = s.write;
    originals.push([s, orig]);
    (s as any).write = (chunk: any, ...rest: any[]) => {
      try { stream.write(chunk); } catch { /* ignore */ }
      return (orig as any).call(s, chunk, ...rest);
    };
  }
  return {
    close() {
      for (const [s, orig] of originals) (s as any).write = orig;
      return new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1000);
        stream.end(() => { clearTimeout(t); resolve(); });
      });
    },
  };
}

function readFirstLine(): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (c: Buffer) => {
      buf += c.toString('utf8');
      const i = buf.indexOf('\n');
      if (i >= 0) done(buf.slice(0, i));
    };
    const onEnd = () => (buf.trim() ? done(buf) : reject(new Error('bootstrap: stdin closed before a line arrived')));
    const done = (line: string) => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.pause();
      resolve(line.trim());
    };
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
  });
}

export interface RunServiceOverrides {
  /** Test seam: replaces createServiceApp. */
  createServiceApp?: typeof import('./app/ServiceApp').createServiceApp;
  /** Test seam: SQLite driver for the single-instance lock (plain Jest cannot load better-sqlite3). */
  lockDriver?: SqliteDriver;
}

/** Runs the service until stopped; resolves to an exit code only for the "already running" case. Rejects (after cleanup) if startup fails. */
export async function runService(bootstrap: Bootstrap, overrides: RunServiceOverrides = {}): Promise<number | void> {
  const paths: ServiceDataPaths = serviceDataPaths(bootstrap.dataDir);
  fs.mkdirSync(paths.root, { recursive: true });
  const log = teeToLog(paths.log);

  // The OS lock is the authority: without it this process never opens the main DB, starts the worker or writes service.json.
  // A hung or token-rejecting instance still holds it, so a second service can never start beside it.
  let instanceLock: InstanceLock | null;
  try {
    instanceLock = acquireInstanceLock(paths.instanceLock, overrides.lockDriver ?? betterSqliteDriver);
  } catch (err) {
    slog(`[FbService] cannot take the instance lock: ${(err as any)?.message || err}`);
    await log.close();
    throw err;
  }
  if (!instanceLock) {
    slog('[FbService] already running (instance lock held by another process)');
    await log.close();
    return EXIT_ALREADY_RUNNING;
  }
  // Extra fast path: a healthy service from a build without the OS lock
  const existing = readLock(paths.lock);
  if (existing && existing.pid !== process.pid && pidAlive(existing.pid) && await healthAnswers(existing.port, bootstrap.token)) {
    slog(`[FbService] already running (pid ${existing.pid})`);
    instanceLock.release();
    await log.close();
    return EXIT_ALREADY_RUNNING;
  }
  const heldLock = instanceLock;

  const { createServiceApp } = await import('./app/ServiceApp');
  const { createApiServer } = await import('./http/ApiServer');

  let stopping = false;
  let exited = false;
  let app: ReturnType<typeof createServiceApp> | null = null;
  let api: ReturnType<typeof createApiServer> | null = null;
  // Only our own lock: a service that already took over (stale-lock path) keeps its file
  const removeOwnLock = () => {
    try { if (readLock(paths.lock)?.pid === process.pid) fs.rmSync(paths.lock, { force: true }); } catch { /* ignore */ }
  };
  const exitNow = (code: number) => {
    if (exited) return;
    exited = true;
    heldLock.release(); // the OS would drop it at exit anyway; explicit for in-process callers
    process.exit(code);
  };
  // A second signal while already stopping means "now": Deplao escalates when the graceful stop takes too long
  const onSignal = (reason: string) => {
    if (stopping) {
      slog(`[FbService] ${reason} while stopping, exiting now`);
      removeOwnLock();
      exitNow(0);
      return;
    }
    void shutdown(reason);
  };
  const sigTerm = () => onSignal('SIGTERM');
  const sigInt = () => onSignal('SIGINT');
  const onUncaught = (e: unknown) => slog('[FbService] uncaughtException', e);
  const onRejection = (e: unknown) => slog('[FbService] unhandledRejection', e);
  const shutdown = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    slog(`[FbService] stopping (${reason})`);
    // Worker first (stops scheduling and cancels jobs synchronously at its start), server close alongside it:
    // a long in-flight RPC must never keep the worker alive. Both are bounded, the whole shutdown too.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([
        (async () => { try { await app?.stop(); } catch (e) { slog('[FbService] stop error', e); } })(),
        (async () => { try { await api?.close(); } catch { /* ignore */ } })(),
      ]),
      new Promise<void>((r) => { timer = setTimeout(() => { slog('[FbService] shutdown bound reached'); r(); }, SHUTDOWN_BOUND_MS); }),
    ]);
    if (timer) clearTimeout(timer);
    // Last thing before exit, so a startup still in flight cannot recreate it (it checks `stopping`)
    removeOwnLock();
    await log.close();
    exitNow(0);
  };

  process.on('SIGTERM', sigTerm);
  process.on('SIGINT', sigInt);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);

  try {
    app = (overrides.createServiceApp ?? createServiceApp)({
      paths,
      box: createSecretBox(Buffer.from(bootstrap.key, 'base64')),
      version: bootstrap.version,
      browserExecutablePath: bootstrap.browserExecutablePath,
      onStopRequested: () => { void shutdown('service.stop'); },
    });
    api = createApiServer(app, { token: bootstrap.token });
    await app.start();
    const port = await api.listen();
    if (stopping) return; // a signal arrived during startup; shutdown owns the exit and the lock
    const info: LockInfo = { pid: process.pid, port, version: bootstrap.version, startedAt: Date.now() };
    const tmp = path.join(paths.root, `service.json.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
    fs.renameSync(tmp, paths.lock);
    slog(`[FbService] listening on 127.0.0.1:${port} (pid ${process.pid})`);
  } catch (err) {
    stopping = true;
    slog(`[FbService] startup failed: ${(err as any)?.message || err}`);
    try { await api?.close(); } catch { /* ignore */ }
    try { await app?.stop(); } catch { /* ignore */ }
    process.off('SIGTERM', sigTerm);
    process.off('SIGINT', sigInt);
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onRejection);
    heldLock.release();
    await log.close();
    throw err;
  }
}

if (require.main === module) {
  readFirstLine()
    .then((line) => runService(parseBootstrap(line)))
    .then((code) => { if (typeof code === 'number') process.exit(code); })
    .catch((e) => {
      slog(`[FbService] failed to start: ${e?.message || e}`);
      process.exit(1);
    });
}
