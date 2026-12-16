import { ensureSchema } from './schema';
import { betterSqliteDriver, SqliteDriver } from './sqliteDriver';

/** Same shape FacebookAutoCommentService uses from DatabaseService today. */
export interface SqlStore {
  run(sql: string, params?: any[]): void;
  query<T = any>(sql: string, params?: any[]): T[];
  queryOne<T = any>(sql: string, params?: any[]): T | undefined;
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
}

export function openServiceDatabase(
  file: string,
  driver: SqliteDriver = betterSqliteDriver,
): SqlStore & { close(): void } {
  const db = driver.open(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  ensureSchema(db);
  return {
    run(sql, params = []) { db.prepare(sql).run(...params); },
    query<T = any>(sql: string, params: any[] = []): T[] { return db.prepare(sql).all(...params) as T[]; },
    queryOne<T = any>(sql: string, params: any[] = []): T | undefined {
      return (db.prepare(sql).get(...params) ?? undefined) as T | undefined;
    },
    getSetting(key) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
      return row?.value ?? null;
    },
    setSetting(key, value) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    },
    close() {
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
    },
  };
}
