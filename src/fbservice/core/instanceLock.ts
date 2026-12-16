import type { SqliteConnection, SqliteDriver } from '../db/sqliteDriver';

/**
 * OS-level single-instance lock for the FB Service.
 *
 * A dedicated SQLite file held with `locking_mode = EXCLUSIVE` after a write: SQLite then keeps its exclusive file lock
 * (fcntl on POSIX, LockFileEx on Windows) for the connection's whole life. The OS drops it when the process dies, even on
 * SIGKILL or power loss, and keeps it while the process is hung — unlike the health probe, which cannot tell a hung
 * service from a dead one.
 */
export interface InstanceLock {
  /** Releases the lock (closes the connection). Idempotent. */
  release(): void;
}

/** Keeps every held connection reachable for the process lifetime, whatever the caller does with the handle. */
const held = new Set<SqliteConnection>();

function isBusy(e: any): boolean {
  const code = String(e?.code ?? '');
  if (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED')) return true; // better-sqlite3
  if (e?.errcode === 5 || e?.errcode === 6) return true; // node:sqlite (SQLITE_BUSY / SQLITE_LOCKED)
  return /database is locked|database table is locked|SQLITE_BUSY/i.test(String(e?.message ?? ''));
}

/** Returns the held lock, or null if another live process holds it. Other failures throw. */
export function acquireInstanceLock(file: string, driver: SqliteDriver): InstanceLock | null {
  let conn: SqliteConnection | null = null;
  try {
    conn = driver.open(file);
    conn.exec('PRAGMA busy_timeout = 0'); // better-sqlite3 waits 5 s by default; fail at once instead
    conn.exec('PRAGMA locking_mode = EXCLUSIVE');
    conn.exec('BEGIN EXCLUSIVE');
    conn.exec('CREATE TABLE IF NOT EXISTS holder (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, acquired_at INTEGER NOT NULL)');
    conn.prepare('INSERT OR REPLACE INTO holder (id, pid, acquired_at) VALUES (1, ?, ?)').run(process.pid, Date.now());
    conn.exec('COMMIT'); // exclusive locking mode keeps the exclusive lock after the commit
  } catch (e) {
    try { conn?.close(); } catch { /* ignore */ }
    if (isBusy(e)) return null;
    throw e;
  }
  const c = conn;
  held.add(c);
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      held.delete(c);
      try { c.close(); } catch { /* ignore */ }
    },
  };
}
