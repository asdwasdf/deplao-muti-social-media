/**
 * FacebookUtils.ts
 * Ported from Python _core/_utils.py
 * Helper functions shared by all Facebook services
 */

import { FBSessionData } from './FacebookTypes';
import Logger from '../../utils/Logger';
import { tr } from '../../shared/i18n';
import { fbDeviceHeaders } from './accountDevice';

// ─── Base Conversion ──────────────────────────────────────────────────────────

function digitToChar(digit: number): string {
  if (digit < 10) return String(digit);
  return String.fromCharCode('a'.charCodeAt(0) + digit - 10);
}

export function strBase(number: number, base: number): string {
  if (number < 0) return '-' + strBase(-number, base);
  const d = Math.floor(number / base);
  const m = number % base;
  if (d > 0) return strBase(d, base) + digitToChar(m);
  return digitToChar(m);
}

// ─── Cookie Helpers ───────────────────────────────────────────────────────────

/**
 * Parse a cookie string into an object
 * "c_user=123; xs=abc; ..." → { c_user: "123", xs: "abc" }
 */
export function parseCookieString(cookieString: string): Record<string, string> {
  const result: Record<string, string> = {};
  const cookies = cookieString.split(';');
  for (const cookie of cookies) {
    const eqIdx = cookie.indexOf('=');
    if (eqIdx > 0) {
      const key = cookie.slice(0, eqIdx).trim();
      const value = cookie.slice(eqIdx + 1).trim();
      result[key] = value;
    }
  }
  return result;
}

/**
 * Get c_user (Facebook ID) from the cookie string
 */
export function getFacebookIDFromCookie(cookie: string): string | null {
  const parsed = parseCookieString(cookie);
  return parsed['c_user'] || null;
}

// ─── Random / ID Generation ───────────────────────────────────────────────────

let _reqCounter = 0;

export function getNextReqId(): string {
  _reqCounter += 1;
  return strBase(_reqCounter, 36);
}

export function generateSessionId(): number {
  return Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
}

export function generateClientId(): string {
  const gen = (length: number) => {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    return Array.from({ length }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  };
  return `${gen(8)}-${gen(4)}-${gen(4)}-${gen(4)}-${gen(12)}`;
}

export function randStr(length: number): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from({ length }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

/**
 * Generate a threading ID (offline_threading_id / message_id)
 * Ported from Python gen_threading_id()
 */
export function genThreadingId(): string {
  const timeBinary = (Date.now()).toString(2);
  const randomBinary = (Math.floor(Math.random() * 4294967295)).toString(2).padStart(22, '0').slice(-22);
  return String(parseInt(timeBinary + randomBinary, 2));
}

// ─── Request Helpers ──────────────────────────────────────────────────────────

/**
 * Build standard HTTP headers cho Facebook requests
 */
export function buildHeaders(cookie: string, contentLength?: number, host: string = 'www.facebook.com'): Record<string, string> {
  const headers: Record<string, string> = {
    'Host': host,
    'Connection': 'keep-alive',
    ...fbDeviceHeaders(cookie),
    'Accept': '*/*',
    'Origin': `https://${host}`,
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    'Referer': `https://${host}`,
    'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
    'Cookie': cookie,
  };
  if (contentLength !== undefined) {
    headers['Content-Length'] = String(contentLength);
  }
  return headers;
}

/**
 * Build the standard form data from FBSessionData
 * Ported from Python formAll() in _utils.py
 */
export function buildFormData(
  dataFB: FBSessionData,
  opts?: {
    friendlyName?: string;
    docId?: string | number;
    requireGraphql?: boolean;
  }
): Record<string, string> {
  const reqId = getNextReqId();
  const form: Record<string, string> = {
    'fb_dtsg': dataFB.fb_dtsg,
    'jazoest': dataFB.jazoest,
    '__a': '1',
    '__user': dataFB.FacebookID,
    '__req': reqId,
    '__rev': dataFB.clientRevision,
    'av': dataFB.FacebookID,
    // Modern GraphQL defaults (best-effort, empty = OK)
    '__aaid': '0',
    'dpr': '1',
    '__ccg': 'EXCELLENT',
  };

  if (opts?.requireGraphql !== false) {
    form['fb_api_caller_class'] = 'RelayModern';
    form['fb_api_req_friendly_name'] = opts?.friendlyName || '';
    form['server_timestamps'] = 'true';
    form['doc_id'] = String(opts?.docId || '');
    // __s: prefer serverNonce (modern), fallback sessionID
    form['__s'] = dataFB.serverNonce || dataFB.sessionID || '';
  }

  return form;
}

/**
 * Build complete GraphQL request (form body + headers) cho modern FB.
 * Pattern dựa trên FacebookScanService.graphQLRequest (line 1026).
 *
 * Critical: header `x-fb-lsd` PHẢI gửi (kể cả rỗng) — thiếu = 1357054.
 */
export interface GraphQLRequestOpts {
  friendlyName: string;
  docId: string | number;
  variables: Record<string, any>;
  /** Default '/webgraphql/mutation/', group feed dùng '/webgraphql/query/' */
  endpoint?: string;
}

export function buildGraphQLRequest(
  dataFB: FBSessionData,
  cookie: string,
  opts: GraphQLRequestOpts,
): { url: string; body: string; headers: Record<string, string> } {
  const form = buildFormData(dataFB, {
    friendlyName: opts.friendlyName,
    docId: opts.docId,
    requireGraphql: true,
  });
  form['variables'] = jsonMinimal(opts.variables);

  const endpoint = opts.endpoint || '/webgraphql/mutation/';
  const url = `https://www.facebook.com${endpoint}`;

  // buildPostConfig với extraHeaders (Cookie có trong buildHeaders rồi)
  const { data: body, headers } = buildPostConfig(url, form, cookie, 'www.facebook.com', undefined, {
    'x-fb-lsd': dataFB.lsd || '',
    'x-fb-friendly-name': opts.friendlyName,
  });

  return { url, body, headers };
}

/**
 * Minimal JSON stringify (no extra spaces)
 */
export function jsonMinimal(data: any): string {
  return JSON.stringify(data);
}

/**
 * Extract data from an HTML string using a pair of delimiters
 * Ported from Python dataSplit()
 */
export function dataSplit(html: string, before: string, after: string): string {
  const startIdx = html.indexOf(before);
  if (startIdx === -1) throw new Error(`dataSplit: "${before}" not found`);
  const valueStart = startIdx + before.length;
  const endIdx = html.indexOf(after, valueStart);
  if (endIdx === -1) throw new Error(`dataSplit: closing "${after}" not found`);
  return html.slice(valueStart, endIdx);
}

/**
 * Parse the "for (;;);" prefix from Facebook JSON responses
 */
export function parseFBResponse(text: string): any {
  const cleaned = text.replace(/^for\s*\(;;\);/, '').trim();
  return JSON.parse(cleaned);
}

/**
 * Build the axios config for a POST request to Facebook
 */
export function buildPostConfig(
  url: string,
  formData: Record<string, string>,
  cookie: string,
  host: string = 'www.facebook.com',
  httpsAgent?: any,
  extraHeaders?: Record<string, string>,
) {
  const body = new URLSearchParams(formData).toString();
  return {
    url,
    data: body,
    headers: {
      ...buildHeaders(cookie, body.length, host),
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(extraHeaders || {}),
    },
    timeout: 30000,
    ...(httpsAgent ? { httpsAgent } : {}),
  };
}

/**
 * Build the axios config for a GET request to Facebook
 */
export function buildGetConfig(url: string, cookie: string, host: string = 'www.facebook.com', httpsAgent?: any) {
  return {
    url,
    headers: buildHeaders(cookie, undefined, host),
    timeout: 30000,
    ...(httpsAgent ? { httpsAgent } : {}),
  };
}

/**
 * Sleep helper
 */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Random rate-limit delay to avoid being flagged as spam by FB
 * 300-800ms
 */
export function rateLimitDelay(): Promise<void> {
  const ms = 300 + Math.floor(Math.random() * 500);
  return sleep(ms);
}

// ─── E2EE / JID Helpers ──────────────────────────────────────────────────────

/** Default E2EE Messenger server suffix */
const E2EE_MESSENGER_SERVER = 'msgr';

/** Cookies recommended by the E2EE bridge for pairing. Only c_user + xs are truly required. */
export const E2EE_REQUIRED_COOKIES = ['c_user', 'xs'];
export const E2EE_OPTIONAL_COOKIES = ['datr', 'fr', 'sb'];

/**
 * Normalize a target into a full JID for E2EE.
 * Supported: fbid:123 / facebook:123 / 12345678 / 12345678@msgr
 * Ported from Python normalize_chat_jid()
 */
export function normalizeChatJid(
  target: string | number,
  defaultServer: string = E2EE_MESSENGER_SERVER,
): string {
  let targetStr = String(target ?? '').trim();
  if (!targetStr) {
    throw new Error('Thiếu chat_jid hoặc Facebook user ID để gửi E2EE.');
  }

  // Strip "fbid:" / "facebook:" prefix
  const lower = targetStr.toLowerCase();
  if (lower.startsWith('fbid:') || lower.startsWith('facebook:')) {
    targetStr = targetStr.split(':')[1]?.trim() ?? targetStr;
  }

  // Already a full JID
  if (targetStr.includes('@')) return targetStr;

  // Must be numeric Facebook ID
  if (!/^\d+$/.test(targetStr)) {
    throw new Error(
      `chat_jid phải là JID đầy đủ (\`<id>@msgr\`) hoặc Facebook numeric ID. ` +
      `Giá trị nhận được: ${JSON.stringify(targetStr)}`,
    );
  }

  const server = (defaultServer || E2EE_MESSENGER_SERVER).trim().replace(/^@/, '');
  return `${targetStr}@${server}`;
}

/**
 * Create a JID from a Facebook user ID
 * Ported from Python chat_jid_from_user_id()
 */
export function chatJidFromUserId(userId: string | number): string {
  return normalizeChatJid(userId);
}

/**
 * Parse a cookie string → extract the cookies needed by the E2EE bridge.
 * Only c_user + xs are strictly required. The other cookies (datr, fr, sb) are optional.
 * wd and presence are ephemeral/JS-set, so they are never in the saved cookie.
 */
export function parseE2EECookies(cookieString: string): Record<string, string> {
  const all = parseCookieString(cookieString);
  const required = new Set(E2EE_REQUIRED_COOKIES); // ['c_user', 'xs']
  const optional = new Set(E2EE_OPTIONAL_COOKIES);  // ['datr', 'fr', 'sb']
  const allE2EE = new Set([...required, ...optional]);
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(all)) {
    if (allE2EE.has(k)) result[k] = v;
  }

  // Check only the 2 required cookies
  const missing = E2EE_REQUIRED_COOKIES.filter(k => !result[k]);
  if (missing.length > 0) {
    throw new Error(
      tr('Thiếu cookie bắt buộc cho E2EE bridge: {{v1}}. Đảm bảo cookie chứa: c_user và xs', { v1: missing.join(', ') }),
    );
  }

  // Log missing optional cookies (does not throw)
  const optionalMissing = E2EE_OPTIONAL_COOKIES.filter(k => !result[k]);
  if (optionalMissing.length > 0) {
    Logger.warn(`[parseE2EECookies] Thiếu cookies optional: ${optionalMissing.join(', ')} - bridge có thể limited`);
  }

  return result;
}

/**
 * Resolve đường dẫn đến Playwright Chromium binary dùng cho browser-based login.
 * Thứ tự: PLAYWRIGHT_BROWSERS_PATH env → process.resourcesPath → dev paths → error
 */
export function resolvePlaywrightBrowserPath(): string {
  const path = require('path');
  const fs = require('fs');
  const isWindows = process.platform === 'win32';
  const exeName = isWindows ? 'chrome.exe' : 'chrome';

  // 1. Explicit env override
  if (process.env.PLAYWRIGHT_CHROMIUM_PATH && fs.existsSync(process.env.PLAYWRIGHT_CHROMIUM_PATH)) {
    return process.env.PLAYWRIGHT_CHROMIUM_PATH;
  }

  // 2. Bundled with Electron app (production)
  const rp = (process as any).resourcesPath;
  if (rp) {
    const candidates = [
      path.join(rp, 'playwright-browsers', 'chrome-win64', exeName),
      path.join(rp, 'playwright-browsers', 'chrome-win', exeName),
      path.join(rp, 'playwright-browsers', 'chromium', exeName),
      path.join(rp, 'playwright-browsers', `chromium-${exeName}`),
    ];
    // Also scan subdirs for nested layout
    const root = path.join(rp, 'playwright-browsers');
    if (fs.existsSync(root)) {
      try {
        const entries = fs.readdirSync(root, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            candidates.push(path.join(root, entry.name, 'chrome-win64', exeName));
            candidates.push(path.join(root, entry.name, 'chrome-win', exeName));
            candidates.push(path.join(root, entry.name, 'chrome-linux', exeName));
            candidates.push(path.join(root, entry.name, exeName));
          }
        }
      } catch { /* ignore */ }
    }
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }

  // 3. Development paths
  const devCandidates = [
    path.resolve(process.cwd(), 'playwright-browsers', 'chrome-win64', exeName),
    path.resolve(process.cwd(), 'playwright-browsers', 'chrome-win', exeName),
    path.resolve(process.cwd(), 'playwright-browsers', 'chromium', exeName),
    // Linux layouts that `npm run install:playwright` copies here: this copy survives an emptied ~/.cache
    path.resolve(process.cwd(), 'playwright-browsers', 'chrome-linux64', exeName),
    path.resolve(process.cwd(), 'playwright-browsers', 'chrome-linux', exeName),
  ];
  const cacheRoot = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'ms-playwright')
    : path.join(require('os').homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');
  try {
    if (fs.existsSync(cacheRoot)) {
      const entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith('chromium-')) {
          devCandidates.push(path.join(cacheRoot, entry.name, 'chrome-win64', exeName));
          devCandidates.push(path.join(cacheRoot, entry.name, 'chrome-win', exeName));
          devCandidates.push(path.join(cacheRoot, entry.name, 'chrome-linux', exeName));
          devCandidates.push(path.join(cacheRoot, entry.name, 'chrome-linux64', exeName));
          devCandidates.push(path.join(cacheRoot, entry.name, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'));
          devCandidates.push(path.join(cacheRoot, entry.name, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'));
        }
      }
    }
  } catch { /* ignore */ }
  for (const c of devCandidates) {
    if (fs.existsSync(c)) return c;
  }

  throw new Error(
    `Không tìm thấy Playwright Chromium (${exeName}). ` +
    `Chạy 'npm run install:playwright' để tải browser, hoặc đặt biến môi trường PLAYWRIGHT_CHROMIUM_PATH.`
  );
}

/**
 * Find a Go binary in src/bridge-e2ee/build/ (same place as the E2EE bridge).
 * Order: the `envVar` environment variable → process.resourcesPath → build/ in dev.
 */
function findBridgeBinary(baseName: string, envVar: string): string | null {
  // 1. Environment variable override
  const override = process.env[envVar];
  if (override) {
    return override;
  }

  // 2. Bundled with Electron app (production)
  const path = require('path');
  const fs = require('fs');
  const binaryName = process.platform === 'win32' ? `${baseName}.exe` : baseName;

  if ((process as any).resourcesPath) {
    const rp = (process as any).resourcesPath;
    // 2a. Direct file in resources/
    const bundled = path.join(rp, binaryName);
    if (fs.existsSync(bundled)) {
      return bundled;
    }
    // 2b. Fallback: search subdirectories (electron-builder may nest extraResources)
    try {
      const entries = fs.readdirSync(rp, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const nested = path.join(rp, entry.name, binaryName);
          if (fs.existsSync(nested)) {
            return nested;
          }
        }
      }
    } catch { /* ignore readdir errors */ }
  }

  // 3. Development: look for it in build/ relative to project root
  // __dirname is in src/services/facebook (raw TS) or dist-electron/src/services/facebook (compiled)
  // Bridge is now at src/bridge-e2ee/build/
  const candidates = [
    // Electron dev starts from project root, independent of compiled __dirname layout.
    path.resolve(process.cwd(), 'src', 'bridge-e2ee', 'build', binaryName),
    // raw TS: src/services/facebook → src/bridge-e2ee/build/
    path.join(__dirname, '..', '..', 'bridge-e2ee', 'build', binaryName),
    // compiled: dist-electron/src/services/facebook → src/bridge-e2ee/build/
    path.join(__dirname, '..', '..', '..', '..', 'src', 'bridge-e2ee', 'build', binaryName),
    // fallback: old locations (pre-move)
    path.join(__dirname, '..', '..', '..', 'bridge-e2ee', 'build', binaryName),
    path.join(__dirname, '..', '..', '..', '..', 'bridge-e2ee', 'build', binaryName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Resolve the path to the Go bridge binary.
 * Order: FBCHAT_E2EE_BIN env → process.resourcesPath → error
 */
export function resolveE2EEBinaryPath(): string {
  const found = findBridgeBinary('fbchat-bridge-e2ee', 'FBCHAT_E2EE_BIN');
  if (found) return found;
  const binaryName = process.platform === 'win32' ? 'fbchat-bridge-e2ee.exe' : 'fbchat-bridge-e2ee';
  throw new Error(
    `Không tìm thấy E2EE bridge binary (${binaryName}). ` +
    `Chạy 'npm run build:bridge-e2ee' hoặc đặt biến môi trường FBCHAT_E2EE_BIN. ` +
    `Xem docs: src/bridge-e2ee/README.md`,
  );
}

/**
 * Resolve the path to the Facebook login program (fbchat-login-bridge, built
 * from src/bridge-e2ee/login at the same time as the E2EE bridge).
 * Order: FBCHAT_LOGIN_BIN env → process.resourcesPath → build/ in dev
 */
export function resolveNativeLoginBinaryPath(): string {
  const found = findBridgeBinary('fbchat-login-bridge', 'FBCHAT_LOGIN_BIN');
  if (found) return found;
  const binaryName = process.platform === 'win32' ? 'fbchat-login-bridge.exe' : 'fbchat-login-bridge';
  throw new Error(
    tr('Thiếu trình đăng nhập Facebook ({{binaryName}}). Bản cài đặt cần được cập nhật; khi phát triển, chạy lại "npm run dev" hoặc "npm run build:bridge-e2ee" để build.', { binaryName }),
  );
}

