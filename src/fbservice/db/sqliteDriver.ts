/** Minimal SQLite seam so the service runs on better-sqlite3 and tests on node:sqlite. */
export interface SqliteStatement {
  run(...params: any[]): unknown;
  all(...params: any[]): any[];
  get(...params: any[]): any;
}

export interface SqliteConnection {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export interface SqliteDriver {
  open(file: string): SqliteConnection;
}

/** Production driver. better-sqlite3 is loaded lazily so importing this module never loads the native addon. */
export const betterSqliteDriver: SqliteDriver = {
  open(file: string): SqliteConnection {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3');
    return new Database(file) as SqliteConnection;
  },
};

/** node:sqlite driver, used by tests (better-sqlite3 is built for Electron's ABI). */
export const nodeSqliteDriver: SqliteDriver = {
  open(file: string): SqliteConnection {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(file) as SqliteConnection;
  },
};
