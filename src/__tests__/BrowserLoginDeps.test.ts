import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'login-deps-'));
const launchDirs: string[] = [];

jest.mock('playwright', () => ({
  chromium: {
    launchPersistentContext: jest.fn(async (dir: string) => {
      launchDirs.push(dir);
      fs.mkdirSync(dir, { recursive: true });
      const c: any = new EventEmitter();
      c.close = jest.fn(async () => {});
      c.pages = () => [];
      c.newPage = jest.fn(async () => ({ goto: jest.fn(async () => {}), url: () => '', addInitScript: jest.fn(async () => {}) }));
      c.cookies = jest.fn(async () => []);
      return c;
    }),
  },
}));
jest.mock('uuid', () => ({ v4: () => 'sess1' }));
jest.mock('../utils/Logger', () => ({ __esModule: true, default: { log: () => {}, warn: () => {}, error: () => {} } }));

import { BrowserLoginService } from '../services/facebook/BrowserLoginService';

test('uses injected deps for proxy lookup, profiles root and executable', async () => {
  const getProxyById = jest.fn(() => ({ type: 'http', host: 'p.example', port: 8080, name: 'p' }));
  const deps = {
    getProxyById,
    browser: {} as any,
    profilesRoot: () => root,
    executablePath: () => '/chrome',
    chromeMajor: async () => 160,
  };
  const svc = new BrowserLoginService(deps);
  const events: string[] = [];
  const { sessionId } = await svc.start({ proxyId: 7 }, (ev) => events.push(ev.kind));
  await new Promise((r) => setTimeout(r, 50));
  expect(getProxyById).toHaveBeenCalledWith(7);
  expect(launchDirs).toHaveLength(1);
  expect(launchDirs[0].startsWith(root)).toBe(true);
  await svc.cancel(sessionId);
});
