import fs from 'fs';
import os from 'os';
import path from 'path';
import { createAccountDeviceResolver, facebookIdFromCookie } from '../services/facebook/accountDevice';
import { readOrCreateDevice, recordClientHints, readDevice } from '../services/facebook/browserProfile/device';

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'acd-'));

describe('facebookIdFromCookie', () => {
  test('reads c_user', () => {
    expect(facebookIdFromCookie('datr=x; c_user=61595042962429; xs=1%3Aab')).toBe('61595042962429');
    expect(facebookIdFromCookie('c_user=123')).toBe('123');
    expect(facebookIdFromCookie('xs=1')).toBeNull();
  });
});

describe('account device resolver', () => {
  test('the messaging client uses the UA and client hints of the account browser profile', () => {
    const root = tmpRoot();
    const dev = readOrCreateDevice(path.join(root, '111'), 151, [], 'Linux');
    recordClientHints(path.join(root, '111'), '"Not)A;Brand";v="99", "Chromium";v="151"');
    const r = createAccountDeviceResolver({ profilesRoot: () => root, chromeMajor: () => 151, platform: 'Linux' });
    const h = r.headersFor('c_user=111; xs=2');
    expect(h['user-agent']).toBe(dev.userAgent);
    expect(h['sec-ch-ua']).toBe('"Not)A;Brand";v="99", "Chromium";v="151"');
    expect(h['sec-ch-ua-platform']).toBe('"Linux"');
    expect(h['sec-ch-ua-mobile']).toBe('?0');
  });

  test('an account without a profile gets its device created, so the browser opens as the same machine later', () => {
    const root = tmpRoot();
    const r = createAccountDeviceResolver({ profilesRoot: () => root, chromeMajor: () => 151, platform: 'Linux' });
    const ua = r.userAgentFor('c_user=222; xs=2');
    expect(readDevice(path.join(root, '222'))!.userAgent).toBe(ua);
    expect(ua).toContain('X11; Linux x86_64');
  });

  test('before the engine version is known, nothing is written and a host-OS UA is used', () => {
    const root = tmpRoot();
    const r = createAccountDeviceResolver({ profilesRoot: () => root, chromeMajor: () => null, platform: 'Linux' });
    expect(r.userAgentFor('c_user=333')).toContain('X11; Linux x86_64');
    expect(fs.existsSync(path.join(root, '333'))).toBe(false);
  });

  test('no sec-ch-ua is invented when the real one was never recorded', () => {
    const root = tmpRoot();
    const r = createAccountDeviceResolver({ profilesRoot: () => root, chromeMajor: () => 151, platform: 'Linux' });
    expect(r.headersFor('c_user=444')['sec-ch-ua']).toBeUndefined();
  });

  test('cookies without c_user fall back to a host-OS UA', () => {
    const r = createAccountDeviceResolver({ profilesRoot: () => tmpRoot(), chromeMajor: () => 151, platform: 'Linux' });
    expect(r.userAgentFor('datr=1')).toContain('Chrome/151.0.0.0');
  });
});

describe('recorded client hints', () => {
  test('kept while the engine version stays, dropped when it changes', () => {
    const dir = path.join(tmpRoot(), '555');
    readOrCreateDevice(dir, 151, [], 'Linux');
    recordClientHints(dir, '"Chromium";v="151"');
    expect(readOrCreateDevice(dir, 151, [], 'Linux').secChUa).toBe('"Chromium";v="151"');
    expect(readOrCreateDevice(dir, 152, [], 'Linux').secChUa).toBeUndefined();
  });
});

describe('configureAccountDevice', () => {
  test('replaces the default resolver deps so the device lives under the configured root', () => {
    const { configureAccountDevice, fbUserAgent } = require('../services/facebook/accountDevice');
    const root = tmpRoot();
    const profilesRoot = jest.fn(() => root);
    configureAccountDevice({ profilesRoot, chromeMajor: () => 151 });
    const ua = fbUserAgent('c_user=333; xs=1');
    expect(profilesRoot).toHaveBeenCalled();
    expect(readDevice(path.join(root, '333'))!.userAgent).toBe(ua);
  });
});
