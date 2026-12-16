/** Shared DDL for Auto Comment tables: used by Deplao's DatabaseService and by the FB Service. */

export const AUTO_COMMENT_CONFIGS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS fb_auto_comment_configs (
        id                      TEXT PRIMARY KEY,
        workspace_id            TEXT DEFAULT '',
        account_id              TEXT NOT NULL,
        comments                TEXT DEFAULT '[]',
        group_ids               TEXT DEFAULT '[]',
        max_posts_per_run       INTEGER DEFAULT 10,
        schedule_minutes        INTEGER DEFAULT 60,
        enabled                 INTEGER DEFAULT 1,
        created_at              INTEGER NOT NULL,
        updated_at              INTEGER NOT NULL,
        comment_count_per_post  INTEGER DEFAULT NULL,
        comment_pick_mode       TEXT DEFAULT 'sequential',
        comment_attachments     TEXT DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS idx_fb_auto_comment_account ON fb_auto_comment_configs(account_id);
`;

export const AUTO_COMMENT_LOGS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS fb_auto_comment_logs (
        id              TEXT PRIMARY KEY,
        config_id       TEXT NOT NULL,
        group_id        TEXT NOT NULL,
        group_name      TEXT DEFAULT '',
        post_id         TEXT NOT NULL,
        comments        TEXT DEFAULT '[]',
        status          TEXT DEFAULT 'success',
        error           TEXT DEFAULT '',
        executed_at     INTEGER NOT NULL,
        FOREIGN KEY (config_id) REFERENCES fb_auto_comment_configs(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_fb_auto_comment_logs_config ON fb_auto_comment_logs(config_id);
`;

export const AUTO_COMMENT_JOBS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS fb_auto_comment_jobs (
        id              TEXT PRIMARY KEY,
        config_id       TEXT NOT NULL,
        account_id      TEXT NOT NULL,
        trigger         TEXT NOT NULL DEFAULT 'manual',
        status          TEXT NOT NULL DEFAULT 'pending',
        scheduled_at    INTEGER NOT NULL,
        started_at      INTEGER,
        ended_at        INTEGER,
        posts_targeted  INTEGER DEFAULT 0,
        comments_posted INTEGER DEFAULT 0,
        error           TEXT DEFAULT '',
        FOREIGN KEY (config_id) REFERENCES fb_auto_comment_configs(id) ON DELETE CASCADE,
        FOREIGN KEY (account_id) REFERENCES fb_accounts(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_fb_auto_comment_jobs_account ON fb_auto_comment_jobs(account_id, status);
    CREATE INDEX IF NOT EXISTS idx_fb_auto_comment_jobs_config  ON fb_auto_comment_jobs(config_id, scheduled_at DESC);
    CREATE INDEX IF NOT EXISTS idx_fb_auto_comment_jobs_status  ON fb_auto_comment_jobs(status, scheduled_at);
`;

/** Jobs DDL for the FB Service: service accounts live in seeding_accounts, so no FK to fb_accounts. */
export const AUTO_COMMENT_JOBS_SERVICE_SCHEMA = AUTO_COMMENT_JOBS_SCHEMA.replace(
  /,\s*FOREIGN KEY \(account_id\) REFERENCES fb_accounts\(id\) ON DELETE CASCADE/,
  '',
);

export { AUTO_COMMENT_USAGE_SCHEMA } from './autoCommentUsageStore';
