import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { parseBootstrap, type Bootstrap } from './core/bootstrap';
import { serviceDataPaths, type ServiceDataPaths } from './core/paths';
import { createSecretBox } from './core/SecretBox';

export const EXIT_ALREADY_RUNNING = 3;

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

/** Appends everything the process prints (including Logger output) to the service log. */
function teeToLog(file: string): void {
  const stream = fs.createWriteStream(file, { flags: 'a' });
  for (const s of [process.stdout, process.stderr]) {
    const orig = s.write.bind(s) as (...a: any[]) => boolean;
    (s as any).write = (chunk: any, ...rest: any[]) => {
      try { stream.write(chunk); } catch { /* logging must never break the service */ }
      return orig(chunk, ...rest);
    };
  }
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

/** Runs the service until stopped; resolves to an exit code only for the "already running" case. */
export async function runService(bootstrap: Bootstrap): Promise<number | void> {
  const paths: ServiceDataPaths = serviceDataPaths(bootstrap.dataDir);
  fs.mkdirSync(paths.root, { recursive: true });
  teeToLog(paths.log);

  const existing = readLock(paths.lock);
  if (existing && existing.pid !== process.pid && pidAlive(existing.pid) && await healthAnswers(existing.port, bootstrap.token)) {
    console.error(`[FbService] already running (pid ${existing.pid})`);
    return EXIT_ALREADY_RUNNING;
  }

  const { createServiceApp } = await import('./app/ServiceApp');
  const { createApiServer } = await import('./http/ApiServer');

  let stopping = false;
  let api: ReturnType<typeof createApiServer> | null = null;
  const shutdown = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[FbService] stopping (${reason})`);
    try { await api?.close(); } catch { /* ignore */ }
    try { await app.stop(); } catch (e) { console.error('[FbService] stop error', e); }
    try { fs.rmSync(paths.lock, { force: true }); } catch { /* ignore */ }
    process.exit(0);
  };

  const app = createServiceApp({
    paths,
    box: createSecretBox(Buffer.from(bootstrap.key, 'base64')),
    version: bootstrap.version,
    browserExecutablePath: bootstrap.browserExecutablePath,
    onStopRequested: () => { void shutdown('service.stop'); },
  });
  api = createApiServer(app, { token: bootstrap.token });

  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('uncaughtException', (e) => console.error('[FbService] uncaughtException', e));
  process.on('unhandledRejection', (e) => console.error('[FbService] unhandledRejection', e));

  await app.start();
  const port = await api.listen();
  const info: LockInfo = { pid: process.pid, port, version: bootstrap.version, startedAt: Date.now() };
  const tmp = path.join(paths.root, `service.json.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
  fs.renameSync(tmp, paths.lock);
  console.log(`[FbService] listening on 127.0.0.1:${port} (pid ${process.pid})`);
}

if (require.main === module) {
  readFirstLine()
    .then((line) => runService(parseBootstrap(line)))
    .then((code) => { if (typeof code === 'number') process.exit(code); })
    .catch((e) => {
      console.error(`[FbService] failed to start: ${e?.message || e}`);
      process.exit(1);
    });
}
