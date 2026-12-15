import fs from 'fs';
import path from 'path';

/** The "device" one account's profile shows Facebook. Chosen once per profile, then fixed. */
export interface BrowserDevice {
  userAgent: string;
  platform: 'Windows' | 'macOS';
  secChUaPlatform: string;
  secChUa: string;
  viewport: { width: number; height: number };
}

export const DEVICE_FILE = 'deplao-device.json';

const OS_TOKEN: Record<BrowserDevice['platform'], string> = {
  Windows: 'Windows NT 10.0; Win64; x64',
  macOS: 'Macintosh; Intel Mac OS X 10_15_7',
};

const VIEWPORTS: Record<BrowserDevice['platform'], Array<[number, number]>> = {
  Windows: [[1280, 800], [1366, 768], [1440, 900], [1536, 864], [1920, 1080]],
  macOS: [[1280, 800], [1440, 900], [1920, 1080]],
};

function makeDevice(platform: BrowserDevice['platform'], [width, height]: [number, number], major: number): BrowserDevice {
  return {
    // The Chrome major must equal the real engine's, otherwise the UA contradicts the browser
    userAgent: `Mozilla/5.0 (${OS_TOKEN[platform]}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    platform,
    secChUaPlatform: `"${platform}"`,
    secChUa: `"Chromium";v="${major}", "Not=A?Brand";v="24", "Google Chrome";v="${major}"`,
    viewport: { width, height },
  };
}

const sameDevice = (a: BrowserDevice, b: BrowserDevice) =>
  a.platform === b.platform && a.viewport.width === b.viewport.width && a.viewport.height === b.viewport.height;

/** Picks a device, avoiding those of other accounts behind the same proxy when the pool allows it. */
export function pickDevice(chromeMajor: number, avoid: BrowserDevice[], rand: () => number = Math.random): BrowserDevice {
  const all = (Object.keys(VIEWPORTS) as BrowserDevice['platform'][])
    .flatMap((p) => VIEWPORTS[p].map((v) => makeDevice(p, v, chromeMajor)));
  const free = all.filter((d) => !avoid.some((a) => sameDevice(a, d)));
  const pool = free.length ? free : all;
  return pool[Math.min(pool.length - 1, Math.floor(rand() * pool.length))];
}

export function readDevice(profileDir: string): BrowserDevice | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(profileDir, DEVICE_FILE), 'utf8'));
  } catch {
    return null;
  }
}

/** The profile's device, created on first use and never re-rolled afterwards. */
export function readOrCreateDevice(profileDir: string, chromeMajor: number, avoid: BrowserDevice[]): BrowserDevice {
  const existing = readDevice(profileDir);
  if (existing) return existing;
  const device = pickDevice(chromeMajor, avoid);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, DEVICE_FILE), JSON.stringify(device, null, 2));
  return device;
}

export function deviceHeaders(d: BrowserDevice): Record<string, string> {
  return {
    'sec-ch-ua': d.secChUa,
    'sec-ch-ua-platform': d.secChUaPlatform,
    'sec-ch-ua-mobile': '?0',
    'accept-language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
  };
}
