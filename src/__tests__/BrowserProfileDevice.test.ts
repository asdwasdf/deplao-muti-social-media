import fs from 'fs';
import os from 'os';
import path from 'path';
import { accountProfileDir, loginTempDir, profilesRoot } from '../services/facebook/browserProfile/profilePaths';
import { deviceHeaders, pickDevice, readOrCreateDevice, type BrowserDevice } from '../services/facebook/browserProfile/device';

describe('profile paths', () => {
  test('profiles live next to the workspace media folder', () => {
    expect(profilesRoot(path.join('/d', 'workspace-2', 'media'))).toBe(path.join('/d', 'workspace-2', 'browser-profiles'));
  });

  test('account dir is the numeric facebook id under the root', () => {
    expect(accountProfileDir('/r', '100012345')).toBe(path.join('/r', '100012345'));
  });

  test('non-numeric ids are refused so a path cannot escape the root', () => {
    expect(() => accountProfileDir('/r', 'abc')).toThrow();
    expect(() => accountProfileDir('/r', '../x')).toThrow();
  });

  test('login temp dir is prefixed', () => {
    expect(loginTempDir('/r', 's1')).toBe(path.join('/r', '_login-s1'));
  });
});

describe('device', () => {
  test('UA and client hints carry the engine major version and platform', () => {
    const d = pickDevice(140, [], () => 0);
    expect(d.userAgent).toContain('Chrome/140.0.0.0');
    expect(d.secChUa).toContain('v="140"');
    expect(d.secChUaPlatform).toBe(`"${d.platform}"`);
    expect(d.userAgent).toContain(d.platform === 'Windows' ? 'Windows NT 10.0' : 'Mac OS X');
  });

  test('avoids devices already used by accounts on the same proxy', () => {
    const all: BrowserDevice[] = [];
    for (let i = 0; i < 50; i++) {
      const d = pickDevice(140, [], () => i / 50);
      if (!all.some((a) => a.platform === d.platform && a.viewport.width === d.viewport.width && a.viewport.height === d.viewport.height)) all.push(d);
    }
    const left = all.pop()!;
    for (const r of [0, 0.3, 0.6, 0.99]) {
      const d = pickDevice(140, all, () => r);
      expect([d.platform, d.viewport]).toEqual([left.platform, left.viewport]);
    }
  });

  test('device is written once and never re-rolled', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-')), 'p');
    const first = readOrCreateDevice(dir, 140, []);
    expect(fs.existsSync(path.join(dir, 'deplao-device.json'))).toBe(true);
    expect(readOrCreateDevice(dir, 150, [])).toEqual(first);
  });

  test('headers follow the device platform', () => {
    const mac = pickDevice(140, [], () => 0.99);
    const h = deviceHeaders({ ...mac, platform: 'macOS', secChUaPlatform: '"macOS"' });
    expect(h['sec-ch-ua-platform']).toBe('"macOS"');
    expect(h['sec-ch-ua-mobile']).toBe('?0');
  });
});
