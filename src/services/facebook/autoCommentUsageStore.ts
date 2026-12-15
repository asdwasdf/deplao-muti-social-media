/**
 * Per-account record of posted Auto Comment comments, used for the daily / batch limits.
 * Deliberately not tied to a flow (no config_id, no FK): deleting a flow or moving it to
 * another account must not reset or transfer what an account already posted today.
 * Functions take query callbacks so they work with DatabaseService and are testable in isolation.
 */

export const AUTO_COMMENT_USAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS fb_auto_comment_usage (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id    TEXT NOT NULL,
    comment_count INTEGER NOT NULL,
    posted_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fb_auto_comment_usage_account_time
    ON fb_auto_comment_usage(account_id, posted_at);
`;

type Run = (sql: string, params: any[]) => void;
type QueryOne = (sql: string, params: any[]) => { total?: number | null } | undefined | null;

export function recordCommentUsage(run: Run, accountId: string, count: number, postedAt: number): void {
  if (!accountId || !(count > 0)) return;
  run(
    'INSERT INTO fb_auto_comment_usage (account_id, comment_count, posted_at) VALUES (?, ?, ?)',
    [accountId, Math.floor(count), postedAt],
  );
}

export function commentUsageSince(queryOne: QueryOne, accountId: string, since: number): number {
  const row = queryOne(
    'SELECT COALESCE(SUM(comment_count), 0) AS total FROM fb_auto_comment_usage WHERE account_id = ? AND posted_at >= ?',
    [accountId, since],
  );
  return Number(row?.total ?? 0) || 0;
}

/** Drop usage rows older than `before` (only today's and the current batch's rows are ever read). */
export function pruneCommentUsage(run: Run, before: number): void {
  run('DELETE FROM fb_auto_comment_usage WHERE posted_at < ?', [before]);
}
