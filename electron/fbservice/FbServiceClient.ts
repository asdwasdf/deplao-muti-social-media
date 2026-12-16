import { io, Socket } from 'socket.io-client';

export type FbServiceErrorKind = 'unreachable' | 'unauthorized' | 'timeout' | 'remote';
export type FbServiceChannel = 'autoComment' | 'login' | 'status';

export class FbServiceError extends Error {
  constructor(public kind: FbServiceErrorKind, message: string) {
    super(message);
    this.name = 'FbServiceError';
  }
}

const CHANNELS: FbServiceChannel[] = ['autoComment', 'login', 'status'];

/** Main-process client of the FB Service. The token never leaves this class (and never reaches the renderer). */
export class FbServiceClient {
  private socket: Socket | null = null;
  private listeners = new Set<(channel: FbServiceChannel, payload: any) => void>();
  private connListeners = new Set<(connected: boolean) => void>();

  constructor(private baseUrl: string, private token: string) {}

  async call<T = any>(method: string, params?: any, timeoutMs = 30_000): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/v1/call/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
        body: JSON.stringify(params ?? {}),
        signal: ctrl.signal,
      });
    } catch (e: any) {
      if (ctrl.signal.aborted) throw new FbServiceError('timeout', `FB Service ${method} timed out after ${timeoutMs}ms`);
      throw new FbServiceError('unreachable', `FB Service unreachable: ${e?.cause?.code || e?.message || e}`);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401) throw new FbServiceError('unauthorized', 'FB Service rejected the token');
    let body: any;
    try { body = await res.json(); } catch { throw new FbServiceError('remote', `FB Service bad response (${res.status})`); }
    if (!body?.ok) throw new FbServiceError('remote', String(body?.error ?? `FB Service error (${res.status})`));
    return body.result as T;
  }

  subscribe(onEvent: (channel: FbServiceChannel, payload: any) => void): () => void {
    this.listeners.add(onEvent);
    if (!this.socket) {
      const socket = io(this.baseUrl, { auth: { token: this.token }, transports: ['websocket'], reconnection: true });
      for (const ch of CHANNELS) socket.on(ch, (payload: any) => this.listeners.forEach(l => { try { l(ch, payload); } catch { /* listener errors never break the socket */ } }));
      const conn = (connected: boolean) => () => this.connListeners.forEach(l => { try { l(connected); } catch { /* ignore */ } });
      socket.on('connect', conn(true));
      socket.on('disconnect', conn(false));
      socket.on('connect_error', conn(false));
      this.socket = socket;
    }
    return () => { this.listeners.delete(onEvent); };
  }

  /** Connection changes of the event stream (only once subscribe() has opened it). */
  onConnectionChange(cb: (connected: boolean) => void): () => void {
    this.connListeners.add(cb);
    return () => { this.connListeners.delete(cb); };
  }

  close(): void {
    this.listeners.clear();
    this.connListeners.clear();
    this.socket?.close();
    this.socket = null;
  }
}
