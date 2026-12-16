import {
  AUTO_COMMENT_CONFIGS_SCHEMA,
  AUTO_COMMENT_JOBS_SERVICE_SCHEMA,
  AUTO_COMMENT_LOGS_SCHEMA,
  AUTO_COMMENT_USAGE_SCHEMA,
} from '../../services/facebook/autoCommentSchema';
import type { SqliteConnection } from './sqliteDriver';

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
);
CREATE TABLE IF NOT EXISTS proxies (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT NOT NULL DEFAULT '',
    type            TEXT NOT NULL DEFAULT 'http',
    host            TEXT NOT NULL DEFAULT '',
    port            INTEGER NOT NULL DEFAULT 0,
    username        TEXT DEFAULT '',
    password_sealed TEXT DEFAULT '',
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS seeding_accounts (
    id            TEXT PRIMARY KEY,
    facebook_id   TEXT UNIQUE NOT NULL,
    name          TEXT,
    avatar_url    TEXT,
    proxy_id      INTEGER,
    cookie_sealed TEXT,
    health        TEXT NOT NULL DEFAULT 'unknown',
    health_reason TEXT,
    checked_at    INTEGER,
    created_at    INTEGER NOT NULL
);
`;

export function ensureSchema(db: SqliteConnection): void {
  db.exec(BASE_SCHEMA);
  db.exec(AUTO_COMMENT_CONFIGS_SCHEMA);
  db.exec(AUTO_COMMENT_LOGS_SCHEMA);
  db.exec(AUTO_COMMENT_USAGE_SCHEMA);
  db.exec(AUTO_COMMENT_JOBS_SERVICE_SCHEMA);

  // Service-only column: which Deplao workspace a flow was imported from.
  const cols = db.prepare('PRAGMA table_info(fb_auto_comment_configs)').all();
  if (!cols.some((c: any) => c.name === 'imported_from_workspace')) {
    db.exec('ALTER TABLE fb_auto_comment_configs ADD COLUMN imported_from_workspace TEXT');
  }
}
