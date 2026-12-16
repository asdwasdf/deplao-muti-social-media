import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { acquireInstanceLock } from '../fbservice/core/instanceLock';
import { nodeSqliteDriver } from '../fbservice/db/sqliteDriver';

// node:sqlite here; the production better-sqlite3 lock across real processes is pinned in FbServiceProcess.test.ts.
describe('acquireInstanceLock', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbsvc-lock-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('a second holder is refused while the first holds it, and gets it once released', () => {
    const file = path.join(dir, 'service.lock.db');
    const first = acquireInstanceLock(file, nodeSqliteDriver);
    expect(first).not.toBeNull();
    const t0 = Date.now();
    expect(acquireInstanceLock(file, nodeSqliteDriver)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000); // no busy wait
    first!.release();
    first!.release(); // idempotent
    const second = acquireInstanceLock(file, nodeSqliteDriver);
    expect(second).not.toBeNull();
    second!.release();
  });

  it('throws on errors other than "locked"', () => {
    expect(() => acquireInstanceLock(path.join(dir, 'missing-dir', 'x.db'), nodeSqliteDriver)).toThrow();
  });
});
