import * as net from 'net';
import * as path from 'path';
import { testProxyConnection, describeProxyError } from '../utils/connection/proxyTest';
import type { ProxyConfig } from '../models';

jest.mock('../utils/Logger', () => ({ __esModule: true, default: { log: jest.fn(), error: jest.fn(), warn: jest.fn() } }));

const proxyAt = (port: number, extra: Partial<ProxyConfig> = {}): ProxyConfig => ({
    id: 0, name: 't', type: 'http', host: '127.0.0.1', port, username: 'u', password: 'p', ...extra,
});

/** A fake HTTP proxy: answers every CONNECT with the given raw reply (or never, when reply is null). */
function fakeProxy(reply: string | null): Promise<{ port: number; close: () => void }> {
    return new Promise((resolve) => {
        const sockets: net.Socket[] = [];
        const server = net.createServer((s) => {
            sockets.push(s);
            s.on('error', () => {});
            s.once('data', () => { if (reply !== null) s.end(reply); });
        });
        server.listen(0, '127.0.0.1', () => {
            const port = (server.address() as net.AddressInfo).port;
            resolve({ port, close: () => { sockets.forEach((s) => s.destroy()); server.close(); } });
        });
    });
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
    const { port, close } = await fakeProxy(null);
    close();
    return port;
}

// An IP, so no DNS lookup happens (a socks5:// proxy resolves the target on this machine).
const URLS = ['https://127.0.0.1/'];

// proxy-agent 8 / https-proxy-agent 9 / socks-proxy-agent 10 are ESM-only: Electron (Node 24) requires them
// natively, Jest's loader cannot. Use the CommonJS releases of the same agents (shipped with @puppeteer/browsers),
// which hand a failed CONNECT back the same way.
const nested = path.resolve(__dirname, '../../node_modules/@puppeteer/browsers');
const { HttpsProxyAgent } = require(require.resolve('https-proxy-agent', { paths: [nested] }));
const { SocksProxyAgent } = require(require.resolve('socks-proxy-agent', { paths: [nested] }));
const createAgent = (p: ProxyConfig) => {
    const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password || '')}@` : '';
    const url = `${p.type}://${auth}${p.host}:${p.port}`;
    return p.type.startsWith('socks') ? new SocksProxyAgent(url) : new HttpsProxyAgent(url);
};

describe('testProxyConnection', () => {
    test('407 from the proxy is a failure about the username/password, not a success', async () => {
        const p = await fakeProxy('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
        try {
            const r = await testProxyConnection(proxyAt(p.port), { urls: URLS, createAgent, timeoutMs: 3000 });
            expect(r.ok).toBe(false);
            expect(r.code).toBe('PROXY_AUTH');
            expect(r.error).toMatch(/407/);
        } finally { p.close(); }
    });

    test('403 from the proxy says the proxy refused (IP whitelist)', async () => {
        const p = await fakeProxy('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
        try {
            const r = await testProxyConnection(proxyAt(p.port), { urls: URLS, createAgent, timeoutMs: 3000 });
            expect(r.ok).toBe(false);
            expect(r.code).toBe('PROXY_FORBIDDEN');
        } finally { p.close(); }
    });

    test('a closed port is reported as connection refused', async () => {
        const port = await closedPort();
        const r = await testProxyConnection(proxyAt(port), { urls: URLS, createAgent, timeoutMs: 3000 });
        expect(r.ok).toBe(false);
        expect(r.code).toBe('ECONNREFUSED');
        expect(r.error).toContain(`127.0.0.1:${port}`);
    });

    test('a proxy that accepts TCP but never answers times out after connecting', async () => {
        const p = await fakeProxy(null);
        try {
            const r = await testProxyConnection(proxyAt(p.port), { urls: URLS, createAgent, timeoutMs: 500 });
            expect(r.ok).toBe(false);
            expect(r.code).toBe('NO_RESPONSE');
        } finally { p.close(); }
    });

    test('an HTTP proxy saved as SOCKS5 is reported as the wrong proxy type', async () => {
        const p = await fakeProxy('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
        try {
            const r = await testProxyConnection(proxyAt(p.port, { type: 'socks5' }), { urls: URLS, createAgent, timeoutMs: 3000 });
            expect(r.ok).toBe(false);
            expect(r.code).toBe('WRONG_TYPE');
        } finally { p.close(); }
    });
});

describe('describeProxyError', () => {
    const proxy = proxyAt(8080, { host: '1.2.3.4' });

    test('TCP connect timeout points at expiry, host/port and the IP whitelist', () => {
        const d = describeProxyError({ code: 'CONNECT_TIMEOUT' }, proxy, 'connect');
        expect(d.code).toBe('CONNECT_TIMEOUT');
        expect(d.message).toContain('1.2.3.4:8080');
        expect(d.message).toMatch(/whitelist/i);
    });

    test('DNS failure names the host', () => {
        expect(describeProxyError({ code: 'ENOTFOUND' }, proxy, 'connect').message).toContain('1.2.3.4');
    });

    test('DNS failure after the proxy answered is about the target site, not the proxy', () => {
        expect(describeProxyError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND x.test' }, proxy, 'request').code).toBe('TARGET_DNS');
    });

    test('SOCKS authentication failure is a username/password error', () => {
        expect(describeProxyError(new Error('Socks5 Authentication failed'), proxy, 'request').code).toBe('PROXY_AUTH');
    });

    test('unknown errors keep the raw message', () => {
        const d = describeProxyError(Object.assign(new Error('weird thing'), { code: 'EWEIRD' }), proxy, 'request');
        expect(d.message).toContain('weird thing');
        expect(d.code).toBe('EWEIRD');
    });
});
