import * as fs from 'fs';
import * as path from 'path';
import { loadSeedingAccounts } from '../ui/features/autocomment/loadAccounts';

const seeding = {
  id: 'acc-1', facebookId: '615', name: 'Lê Gia Hân', avatarUrl: '', proxyId: null,
  health: 'verified' as const, createdAt: 1,
};

describe('loadSeedingAccounts', () => {
  it('returns the FB Service seeding accounts', async () => {
    const out = await loadSeedingAccounts({
      fbService: { accounts: { list: async () => ({ success: true, data: [seeding] }) } },
    });
    expect(out).toEqual({ accounts: [seeding] });
  });

  it('returns null with the error when the service call fails', async () => {
    const out = await loadSeedingAccounts({
      fbService: { accounts: { list: async () => ({ success: false, error: 'FB Service chưa chạy' }) } },
    });
    expect(out).toEqual({ accounts: null, error: 'FB Service chưa chạy' });
  });

  it('returns null when the IPC call throws', async () => {
    const out = await loadSeedingAccounts({
      fbService: { accounts: { list: async () => { throw new Error('ipc down'); } } },
    });
    expect(out.accounts).toBeNull();
    expect(out.error).toBe('ipc down');
  });
});

/**
 * fb.getAccounts returns fb_accounts rows (no channel / zalo_id), which must never replace the app-wide account list.
 * Auto comment now uses seeding accounts, so no renderer file reads fb.getAccounts any more.
 */
test('no renderer file reads fb.getAccounts', () => {
  const uiDir = path.join(__dirname, '..', 'ui');
  const files = (function walk(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? walk(p) : /\.tsx?$/.test(e.name) ? [p] : [];
    });
  })(uiDir);
  const callers = files
    .filter((f) => /\bfb\??\.getAccounts\(/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(uiDir, f).replace(/\\/g, '/'));
  expect(callers).toEqual([]);
});
