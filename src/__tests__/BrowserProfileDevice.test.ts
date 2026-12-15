import fs from 'fs';
import os from 'os';
import path from 'path';
import { accountProfileDir, loginTempDir, profilesRoot } from '../services/facebook/browserProfile/profilePaths';
import { deviceHeaders, hostPlatform, pickDevice, readDevice, readOrCreateDevice } from '../services/facebook/browserProfile/device';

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
  const tmpDir = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-')), 'p');

  test('the device OS is the real machine OS, so UA and navigator.platform agree', () => {
    expect(hostPlatform('linux')).toBe('Linux');
    expect(hostPlatform('win32')).toBe('Windows');
    expect(hostPlatform('darwin')).toBe('macOS');
    const linux = pickDevice(151, [], () => 0, 'Linux');
    expect(linux.userAgent).toBe('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36');
    expect(linux.platform).toBe('Linux');
    expect(pickDevice(151, [], () => 0, 'Windows').userAgent).toContain('Windows NT 10.0; Win64; x64');
    expect(pickDevice(151, [], () => 0, 'macOS').userAgent).toContain('Macintosh; Intel Mac OS X 10_15_7');
  });

  test('accounts on the same proxy get different screens when possible', () => {
    const first = pickDevice(151, [], () => 0, 'Linux');
    for (const r of [0, 0.5, 0.99]) {
      expect(pickDevice(151, [first], () => r, 'Linux').viewport).not.toEqual(first.viewport);
    }
  });

  test('device is kept across opens', () => {
    const dir = tmpDir();
    const first = readOrCreateDevice(dir, 151, [], 'Linux');
    expect(fs.existsSync(path.join(dir, 'deplao-device.json'))).toBe(true);
    expect(readOrCreateDevice(dir, 151, [], 'Linux')).toEqual(first);
  });

  test('a Chromium update refreshes the UA version but keeps the screen', () => {
    const dir = tmpDir();
    const first = readOrCreateDevice(dir, 151, [], 'Linux');
    const later = readOrCreateDevice(dir, 152, [], 'Linux');
    expect(later.userAgent).toContain('Chrome/152.0.0.0');
    expect(later.viewport).toEqual(first.viewport);
    expect(readDevice(dir)!.userAgent).toContain('Chrome/152.0.0.0');
  });

  test('a profile created with another OS than the machine is re-picked for this machine', () => {
    const dir = tmpDir();
    readOrCreateDevice(dir, 151, [], 'Windows');
    const fixed = readOrCreateDevice(dir, 151, [], 'Linux');
    expect(fixed.platform).toBe('Linux');
    expect(fixed.userAgent).toContain('X11; Linux x86_64');
  });

  test('client hints are left to Chromium so headers match navigator.userAgentData', () => {
    const h = deviceHeaders(pickDevice(151, [], () => 0, 'Linux'));
    expect(h).toEqual({ 'accept-language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7' });
  });
});
