import * as http from 'http';
import { timingSafeEqual } from 'crypto';
import { Server as SocketServer } from 'socket.io';
import type { ServiceApp } from '../app/ServiceApp';

const BODY_LIMIT = 2 * 1024 * 1024;
const FORWARDED_EVENTS = ['autoComment', 'login', 'status'] as const;

function tokenMatches(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearer(req: http.IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7) : undefined;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > BODY_LIMIT) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Token-guarded RPC (POST /v1/call/:method) plus Socket.IO event stream, bound to 127.0.0.1 only. */
/** In-flight requests get this long after close() before their connections are cut. */
const CLOSE_GRACE_MS = 1000;

export function createApiServer(app: ServiceApp, opts: { token: string }): { listen(): Promise<number>; close(graceMs?: number): Promise<void> } {
  const server = http.createServer(async (req, res) => {
    try {
      if (!tokenMatches(bearer(req), opts.token)) return send(res, 401, { ok: false, error: 'unauthorized' });
      const m = req.method === 'POST' ? /^\/v1\/call\/([^/?]+)/.exec(req.url || '') : null;
      const name = m ? decodeURIComponent(m[1]) : '';
      const fn = name && Object.prototype.hasOwnProperty.call(app.methods, name) ? app.methods[name] : undefined;
      if (!fn) return send(res, 404, { ok: false, error: 'unknown method' });

      let params: any = {};
      const raw = await readBody(req);
      if (raw.trim()) {
        try { params = JSON.parse(raw); } catch { return send(res, 400, { ok: false, error: 'invalid json' }); }
      }
      try {
        send(res, 200, { ok: true, result: await fn(params) });
      } catch (err: any) {
        send(res, 200, { ok: false, error: err?.message || String(err) });
      }
    } catch (err: any) {
      if (!res.headersSent) send(res, err?.status || 500, { ok: false, error: err?.message || 'error' });
    }
  });

  const io = new SocketServer(server, { serveClient: false });
  io.use((socket, next) => {
    if (tokenMatches(socket.handshake.auth?.token, opts.token)) next();
    else next(new Error('unauthorized'));
  });
  const listeners = FORWARDED_EVENTS.map((name) => {
    const fn = (payload: unknown) => { io.emit(name, payload); };
    app.events.on(name, fn);
    return [name, fn] as const;
  });

  return {
    listen() {
      return new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve((server.address() as import('net').AddressInfo).port);
        });
      });
    },
    /** Bounded: stops listening at once, then cuts connections still busy (a long RPC such as runNow) after `graceMs`. */
    async close(graceMs = CLOSE_GRACE_MS) {
      for (const [name, fn] of listeners) app.events.off(name, fn);
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        io.close(() => resolve()); // also closes the http server, which waits for open connections
        server.closeIdleConnections?.();
        timer = setTimeout(() => server.closeAllConnections?.(), graceMs);
      });
      if (timer) clearTimeout(timer);
    },
  };
}
