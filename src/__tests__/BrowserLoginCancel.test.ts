import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'login-'));
let releaseLaunch!: () => void;
const launchGate = new Promise<void>((r) => { releaseLaunch = r; });
const contexts: any[] = [];

jest.mock('playwright', () => ({
  chromium: {
    launchPersistentContext: jest.fn(async (dir: string) => {
      await launchGate;
      fs.mkdirSync(dir, { recursive: true });
      const c: any = new EventEmitter();
      c.close = jest.fn(async () => {});
      c.pages = () => [];
      c.newPage = jest.fn(async () => ({ goto: jest.fn(async () => {}), url: () => '' }));
      c.cookies = jest.fn(async () => []);
      contexts.push(c);
      return c;
    }),
  },
}), { virtual: false });
let n = 0;
jest.mock('uuid', () => ({ v4: () => `s${++n}` }));
jest.mock('../services/facebook/FacebookUtils', () => ({ resolvePlaywrightBrowserPath: () => '/chrome' }));
jest.mock('../services/facebook/browserProfile/chromiumVersion', () => ({ getChromiumMajor: async () => 160 }));
jest.mock('../services/database/DatabaseService', () => ({ __esModule: true, default: { getInstance: () => ({ getProxyById: () => null }) } }));
jest.mock('../utils/app/WorkspaceManager', () => ({
  __esModule: true,
  default: { getInstance: () => ({ resolveMediaPath: () => path.join(root, 'media'), getRuntimeWorkspace: () => ({}) }) },
}));
jest.mock('../utils/Logger', () => ({ __esModule: true, default: { log: () => {}, warn: () => {}, error: () => {} } }));

import BrowserLoginService from '../services/facebook/BrowserLoginService';

test('cancel while Chromium is starting closes the window and leaves no login profile', async () => {
  const events: string[] = [];
  const svc = BrowserLoginService.getInstance();
  const { sessionId } = await svc.start({ proxyId: null }, (ev) => events.push(ev.kind));
  await new Promise((r) => setTimeout(r, 20));
  await svc.cancel(sessionId);
  releaseLaunch();
  await new Promise((r) => setTimeout(r, 50));
  expect(contexts).toHaveLength(1);
  expect(contexts[0].close).toHaveBeenCalled();
  const left = fs.existsSync(path.join(root, 'browser-profiles'))
    ? fs.readdirSync(path.join(root, 'browser-profiles')).filter((n) => n.startsWith('_login-'))
    : [];
  expect(left).toEqual([]);
  expect(events).toContain('cancelled');
});
