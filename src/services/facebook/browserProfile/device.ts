import fs from 'fs';
import path from 'path';

export type DevicePlatform = 'Windows' | 'macOS' | 'Linux';

/**
 * The "device" one account's profile shows Facebook. The OS is always the machine's real OS: Chromium reports it in
 * navigator.platform and in its client hints anyway, so a UA claiming another OS would contradict them. What differs
 * per account is the screen size; the Chrome version follows the bundled engine.
 */
export interface BrowserDevice {
  userAgent: string;
  platform: DevicePlatform;
  viewport: { width: number; height: number };
  /** sec-ch-ua exactly as the account's visible browser sent it (Chromium's brand list changes with every version). */
  secChUa?: string;
}

export const DEVICE_FILE = 'deplao-device.json';

const OS_TOKEN: Record<DevicePlatform, string> = {
  Windows: 'Windows NT 10.0; Win64; x64',
  macOS: 'Macintosh; Intel Mac OS X 10_15_7',
  Linux: 'X11; Linux x86_64',
};

const VIEWPORTS: Record<DevicePlatform, Array<[number, number]>> = {
  Windows: [[1280, 800], [1366, 768], [1440, 900], [1536, 864], [1920, 1080]],
  macOS: [[1280, 800], [1440, 900], [1920, 1080]],
  Linux: [[1280, 800], [1366, 768], [1440, 900], [1600, 900], [1920, 1080]],
};

export function hostPlatform(nodePlatform: string = process.platform): DevicePlatform {
  if (nodePlatform === 'win32') return 'Windows';
  if (nodePlatform === 'darwin') return 'macOS';
  return 'Linux';
}

export function userAgentFor(platform: DevicePlatform, major: number): string {
  return `Mozilla/5.0 (${OS_TOKEN[platform]}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

const sameScreen = (a: BrowserDevice, b: BrowserDevice) =>
  a.platform === b.platform && a.viewport.width === b.viewport.width && a.viewport.height === b.viewport.height;

/** Picks a device for this machine's OS, avoiding the screens of other accounts behind the same proxy when possible. */
export function pickDevice(
  chromeMajor: number,
  avoid: BrowserDevice[],
  rand: () => number = Math.random,
  platform: DevicePlatform = hostPlatform(),
): BrowserDevice {
  const all = VIEWPORTS[platform].map(([width, height]) => ({ userAgent: userAgentFor(platform, chromeMajor), platform, viewport: { width, height } }));
  const free = all.filter((d) => !avoid.some((a) => sameScreen(a, d)));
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

function writeDevice(profileDir: string, device: BrowserDevice): void {
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, DEVICE_FILE), JSON.stringify(device, null, 2));
}

/**
 * The profile's device. Created on first use; afterwards the screen stays the same, the UA follows the engine's
 * version, and a device made for another OS (older versions faked Windows everywhere) is re-picked for this machine.
 */
export function readOrCreateDevice(
  profileDir: string,
  chromeMajor: number,
  avoid: BrowserDevice[],
  platform: DevicePlatform = hostPlatform(),
): BrowserDevice {
  const existing = readDevice(profileDir);
  if (existing && existing.platform === platform && existing.viewport) {
    const userAgent = userAgentFor(platform, chromeMajor);
    const sameEngine = existing.userAgent === userAgent;
    const current: BrowserDevice = {
      userAgent,
      platform,
      viewport: existing.viewport,
      // Recorded hints belong to one Chromium version: drop them when the engine changed
      ...(sameEngine && existing.secChUa ? { secChUa: existing.secChUa } : {}),
    };
    if (JSON.stringify(existing) !== JSON.stringify(current)) writeDevice(profileDir, current);
    return current;
  }
  const device = pickDevice(chromeMajor, avoid, Math.random, platform);
  writeDevice(profileDir, device);
  return device;
}

/** Gives a profile that has no device yet the one the account already uses elsewhere on this machine. */
export function adoptDevice(profileDir: string, device: BrowserDevice, platform: DevicePlatform = hostPlatform()): void {
  if (readDevice(profileDir) || device?.platform !== platform || !device.viewport?.width || !device.viewport?.height) return;
  writeDevice(profileDir, device);
}

/** Saves the sec-ch-ua the account's visible browser really sent, for the messaging client and headless runs. */
export function recordClientHints(profileDir: string, secChUa: string): void {
  const existing = readDevice(profileDir);
  if (!existing || existing.secChUa === secChUa) return;
  writeDevice(profileDir, { ...existing, secChUa });
}

/** Only the language: client hints (sec-ch-ua*) are left to Chromium so they match navigator.userAgentData. */
export function deviceHeaders(_d: BrowserDevice): Record<string, string> {
  return { 'accept-language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7' };
}
