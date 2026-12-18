import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let fakeHome = '';
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => fakeHome }));
jest.mock('../utils/Logger', () => ({ __esModule: true, default: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} } }));

import { resolvePlaywrightBrowserPath } from '../services/facebook/FacebookUtils';

/** The repo copy made by `npm run install:playwright` must work with an emptied ~/.cache (no ms-playwright). */
describe('resolvePlaywrightBrowserPath (dev)', () => {
  const exe = process.platform === 'win32' ? 'chrome.exe' : 'chrome';
  let cwd: string;
  let home: string;
  const saved = { cwd: process.cwd(), env: { ...process.env } };

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pwb-cwd-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pwb-home-'));
    process.chdir(cwd);
    delete process.env.PLAYWRIGHT_CHROMIUM_PATH;
    delete process.env.LOCALAPPDATA;
    fakeHome = home;
  });
  afterEach(() => {
    process.chdir(saved.cwd);
    process.env = { ...saved.env };
  });

  it.each(['chrome-linux64', 'chrome-linux', 'chrome-win64'])('finds playwright-browsers/%s without the cache', (dir) => {
    const file = path.join(cwd, 'playwright-browsers', dir, exe);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    expect(fs.realpathSync(resolvePlaywrightBrowserPath())).toBe(fs.realpathSync(file));
  });

  it('still explains how to install when nothing is there', () => {
    expect(() => resolvePlaywrightBrowserPath()).toThrow('install:playwright');
  });
});
