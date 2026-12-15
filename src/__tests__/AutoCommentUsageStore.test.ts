import { DatabaseSync } from 'node:sqlite';
import {
  AUTO_COMMENT_USAGE_SCHEMA,
  commentUsageSince,
  recordCommentUsage,
} from '../services/facebook/autoCommentUsageStore';
import { commentsPerPost } from '../services/facebook/autoCommentQuota';

function openDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(AUTO_COMMENT_USAGE_SCHEMA);
  const run = (sql: string, params: any[]) => { db.prepare(sql).run(...params); };
  const queryOne = (sql: string, params: any[]) => db.prepare(sql).get(...params) as any;
  return { db, run, queryOne };
}

describe('comment usage store (independent of flows)', () => {
  it('sums one account\'s posted comments since a time', () => {
    const { run, queryOne } = openDb();
    recordCommentUsage(run, 'acc-A', 3, 1_000);
    recordCommentUsage(run, 'acc-A', 2, 2_000);
    recordCommentUsage(run, 'acc-B', 5, 2_000);
    expect(commentUsageSince(queryOne, 'acc-A', 0)).toBe(5);
    expect(commentUsageSince(queryOne, 'acc-A', 1_500)).toBe(2);
    expect(commentUsageSince(queryOne, 'acc-B', 0)).toBe(5);
  });

  it('reports 0 for an account with no usage', () => {
    const { queryOne } = openDb();
    expect(commentUsageSince(queryOne, 'nobody', 0)).toBe(0);
  });

  it('does not store a post where nothing was posted', () => {
    const { db, run } = openDb();
    recordCommentUsage(run, 'acc-A', 0, 1_000);
    expect((db.prepare('SELECT COUNT(*) AS n FROM fb_auto_comment_usage').get() as any).n).toBe(0);
  });

  it('keeps usage when the flow that produced it is deleted', () => {
    // The usage table has no config_id / FK, so deleting or moving a flow cannot reset an account's count.
    const { db } = openDb();
    const cols = (db.prepare('PRAGMA table_info(fb_auto_comment_usage)').all() as any[]).map((c) => c.name);
    expect(cols).not.toContain('config_id');
    expect(cols).toEqual(expect.arrayContaining(['account_id', 'comment_count', 'posted_at']));
  });
});

describe('commentsPerPost', () => {
  it('defaults to every non-empty template (legacy flows)', () => {
    expect(commentsPerPost({ comments: ['a', 'b', 'c'] })).toBe(3);
  });

  it('caps the configured count by the number of non-empty templates', () => {
    expect(commentsPerPost({ comments: ['a', 'b', 'c'], comment_count_per_post: 2 })).toBe(2);
    expect(commentsPerPost({ comments: ['a', ' ', ''], comment_count_per_post: 5 })).toBe(1);
  });

  it('is at least 1', () => {
    expect(commentsPerPost({ comments: [], comment_count_per_post: 0 })).toBe(1);
  });
});
