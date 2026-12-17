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

  // Columns Deplao adds through its own migrations (not in the shared CREATE statements), then the service-only one:
  // which Deplao workspace a flow was imported from.
  addColumnIfMissing(db, 'fb_auto_comment_configs', 'doc_id_create_comment', 'TEXT DEFAULT NULL');
  addColumnIfMissing(db, 'fb_auto_comment_configs', 'imported_from_workspace', 'TEXT');
  // "Buff 1 người": the person (UID or vanity name) whose posts the flow comments on; empty = anyone's new posts.
  addColumnIfMissing(db, 'fb_auto_comment_configs', 'target_user', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'fb_auto_comment_configs', 'target_max_age_days', 'INTEGER DEFAULT 1');
  // Shown in the UI; learned from the person's posts on a run.
  addColumnIfMissing(db, 'fb_auto_comment_configs', 'target_name', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'fb_auto_comment_logs', 'job_id', 'TEXT DEFAULT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_fb_auto_comment_logs_job ON fb_auto_comment_logs(job_id)');
}

function addColumnIfMissing(db: SqliteConnection, table: string, column: string, type: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c: any) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
