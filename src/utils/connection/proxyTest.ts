import * as net from 'net';
import * as https from 'https';
import type { ProxyConfig } from '../../models';
import { createProxyAgent } from './ProxyHelper';
import { tr } from '../../shared/i18n';

/**
 * Test the Internet connection through a proxy and say what went wrong in words the user can act on.
 *
 * Two steps, so the reason is clear:
 *  1. open a TCP connection to host:port — fails when the proxy is dead, expired, on the wrong port, or only
 *     lets whitelisted IPs in (many providers drop such packets, so it shows as a timeout);
 *  2. send a HEAD request through the proxy — catches a wrong username/password (407), a refused client (403),
 *     a proxy that cannot reach the site (502/503/504) and a wrong proxy type (HTTP saved as SOCKS or back).
 *
 * https-proxy-agent hands a failed CONNECT back as an ordinary response with the proxy's status code, so the
 * proxy's own answer is read from the 'proxyConnect' event: without it a 407 looked like a working proxy.
 */

export type ProxyTestStage = 'connect' | 'request';

export interface ProxyTestResult {
    ok: boolean;
    ms?: number;
    status?: number;
    error?: string;
    /** Short machine-readable reason: PROXY_AUTH, PROXY_FORBIDDEN, CONNECT_TIMEOUT, ECONNREFUSED, WRONG_TYPE… */
    code?: string;
}

export interface ProxyTestOptions {
    urls?: string[];
    timeoutMs?: number;
    /** Agent factory; tests pass one that loads proxy-agent outside Jest's module loader. */
    createAgent?: (proxy: ProxyConfig) => any;
}

const DEFAULT_URLS = ['https://www.google.com/', 'https://httpbin.org/get'];
const DEFAULT_TIMEOUT_MS = 10_000;

/** Codes that come from the proxy itself: another URL would give the same answer. */
const FINAL_CODES = new Set(['PROXY_AUTH', 'PROXY_FORBIDDEN', 'WRONG_TYPE', 'NO_RESPONSE']);

function probeTcp(host: string, port: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port });
        const timer = setTimeout(() => {
            socket.destroy();
            reject(Object.assign(new Error('connect timeout'), { code: 'CONNECT_TIMEOUT' }));
        }, timeoutMs);
        socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(); });
        socket.once('error', (err) => { clearTimeout(timer); socket.destroy(); reject(err); });
    });
}

function headThroughProxy(url: string, agent: any, timeoutMs: number): Promise<{ status: number; ms: number }> {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        let settled = false;
        let proxyStatus: number | undefined;
        const finish = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };

        const req = https.request(url, { method: 'HEAD', agent }, (res) => {
            res.resume();
            // A failed CONNECT is replayed as a response carrying the proxy's status; target sites never send 407.
            const fromProxy = (proxyStatus !== undefined && proxyStatus !== 200) || res.statusCode === 407;
            if (fromProxy) {
                const status = proxyStatus ?? res.statusCode ?? 0;
                finish(() => reject(Object.assign(new Error(`proxy answered HTTP ${status}`), { code: 'PROXY_STATUS', status })));
            } else {
                finish(() => resolve({ status: res.statusCode || 0, ms: Date.now() - start }));
            }
        });
        req.on('proxyConnect', (connect: { statusCode?: number }) => { proxyStatus = connect?.statusCode; });
        req.on('error', (err) => finish(() => reject(err)));
        const timer = setTimeout(() => {
            finish(() => reject(Object.assign(new Error('no response'), { code: 'NO_RESPONSE' })));
            req.destroy();
        }, timeoutMs);
        req.end();
    });
}

/** Turn a low-level error into { code, message } the user can act on. The raw detail is kept in the message. */
export function describeProxyError(
    err: any,
    proxy: ProxyConfig,
    stage: ProxyTestStage,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
): { code: string; message: string } {
    const addr = `${proxy.host}:${proxy.port}`;
    const seconds = Math.round(timeoutMs / 1000);
    const rawCode: string = err?.code || '';
    let detail: string = String(err?.message || rawCode || err || '');
    if (proxy.password) detail = detail.split(proxy.password).join('***');

    const status: number | undefined = err?.status;
    if (rawCode === 'PROXY_STATUS' && status) {
        if (status === 407) {
            return { code: 'PROXY_AUTH', message: tr('Proxy báo sai tài khoản hoặc mật khẩu (HTTP 407). Kiểm tra lại username/password.') };
        }
        if (status === 403) {
            return { code: 'PROXY_FORBIDDEN', message: tr('Proxy từ chối truy cập (HTTP 403): thường do IP máy này chưa có trong whitelist của nhà cung cấp, hoặc proxy đã hết hạn.') };
        }
        if (status === 502 || status === 503 || status === 504) {
            return { code: 'PROXY_UPSTREAM', message: tr('Kết nối được proxy nhưng proxy không tới được trang đích (HTTP {{status}}).', { status }) };
        }
        return { code: 'PROXY_STATUS', message: tr('Proxy trả lỗi HTTP {{status}}.', { status }) };
    }

    switch (rawCode) {
        case 'CONNECT_TIMEOUT':
        case 'ETIMEDOUT':
            if (stage === 'connect') {
                return { code: 'CONNECT_TIMEOUT', message: tr('Không kết nối được tới proxy {{addr}} sau {{seconds}}s. Proxy có thể đã hết hạn hoặc bị tắt, sai host/port, hoặc nhà cung cấp chưa whitelist IP máy này.', { addr, seconds }) };
            }
            break;
        case 'ECONNREFUSED':
            return { code: 'ECONNREFUSED', message: tr('Proxy {{addr}} từ chối kết nối: cổng đóng hoặc proxy không chạy. Kiểm tra lại port.', { addr }) };
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
            // After the TCP probe the proxy host is known good: here it is the target site that did not resolve.
            if (stage === 'request') {
                return { code: 'TARGET_DNS', message: tr('Không phân giải được tên miền trang đích ({{detail}}).', { detail }) };
            }
            return { code: rawCode, message: tr('Không tìm thấy host proxy {{host}} (lỗi DNS). Kiểm tra lại host.', { host: proxy.host }) };
        case 'EHOSTUNREACH':
        case 'ENETUNREACH':
            return { code: rawCode, message: tr('Không có đường mạng tới proxy {{addr}} ({{rawCode}}).', { addr, rawCode }) };
        case 'NO_RESPONSE':
            return { code: 'NO_RESPONSE', message: tr('Đã kết nối tới proxy nhưng proxy không trả lời sau {{seconds}}s: có thể chọn sai loại proxy (HTTP/SOCKS) hoặc proxy bị treo.', { seconds }) };
    }

    if (/authentication failed|auth.*(fail|reject)/i.test(detail)) {
        return { code: 'PROXY_AUTH', message: tr('Proxy SOCKS báo sai tài khoản hoặc mật khẩu ({{detail}}).', { detail }) };
    }
    if (/proxy rejected connection/i.test(detail)) {
        return { code: 'PROXY_UPSTREAM', message: tr('Proxy SOCKS từ chối kết nối tới trang đích ({{detail}}).', { detail }) };
    }
    if (/invalid socks|socks\d?.*(handshake|response)|wrong version number|ERR_SSL|EPROTO|parse error|HPE_/i.test(`${rawCode} ${detail}`)) {
        return { code: 'WRONG_TYPE', message: tr('Proxy trả lời không đúng giao thức {{type}}: có thể đã chọn sai loại proxy (HTTP/HTTPS/SOCKS4/SOCKS5). Chi tiết: {{detail}}', { type: proxy.type.toUpperCase(), detail }) };
    }
    if (rawCode === 'ECONNRESET' || /socket hang up|socket closed/i.test(detail)) {
        return { code: 'PROXY_RESET', message: tr('Proxy ngắt kết nối giữa chừng ({{detail}}): có thể sai loại proxy hoặc sai tài khoản/mật khẩu.', { detail }) };
    }
    return { code: rawCode || 'UNKNOWN', message: tr('Lỗi proxy: {{detail}}', { detail: detail || tr('không rõ') }) };
}

export async function testProxyConnection(proxy: ProxyConfig, opts: ProxyTestOptions = {}): Promise<ProxyTestResult> {
    const urls = opts.urls?.length ? opts.urls : DEFAULT_URLS;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    try {
        await probeTcp(proxy.host, proxy.port, timeoutMs);
    } catch (err) {
        const { code, message } = describeProxyError(err, proxy, 'connect', timeoutMs);
        return { ok: false, code, error: message };
    }

    const agent = (opts.createAgent ?? createProxyAgent)(proxy);
    if (!agent) return { ok: false, code: 'AGENT', error: tr('Không thể tạo proxy agent') };

    let last: { code: string; message: string } | undefined;
    try {
        for (const url of urls) {
            try {
                const r = await headThroughProxy(url, agent, timeoutMs);
                return { ok: true, ms: r.ms, status: r.status };
            } catch (err) {
                last = describeProxyError(err, proxy, 'request', timeoutMs);
                if (FINAL_CODES.has(last.code)) break;
            }
        }
    } finally {
        agent.destroy?.();
    }
    return { ok: false, code: last?.code || 'UNKNOWN', error: last?.message || tr('Proxy không phản hồi') };
}
