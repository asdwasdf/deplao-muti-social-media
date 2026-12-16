import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { AutoCommentConfig, AutoCommentJob, AutoCommentLog } from '../../models/autoComment';
import { validateAutoCommentImageFile } from '../../services/facebook/AutoCommentImage';
import type { SqlStore } from '../db/ServiceDatabase';

export interface LegacyAutoCommentBundle {
  workspaceId: string;
  configs: AutoCommentConfig[];
  logs: AutoCommentLog[];
  jobs: AutoCommentJob[];
  images: Array<{ originalPath: string }>;
}

const exists = (db: SqlStore, table: string, id: string) =>
  !!db.queryOne(`SELECT 1 AS x FROM ${table} WHERE id = ?`, [id]);

/**
 * Same source file always maps to the same copy, so repeated imports never pile up duplicates.
 *
 * Trust boundary: `src` is whatever path the RPC caller supplied. Only Deplao main (holding the bearer token, same
 * machine) calls this, and it only lists files inside its managed image dir, so the service does not re-check the
 * location. Content validation (extension, size, magic bytes) is still applied to every file.
 * The copy is atomic (temp file + rename) and an existing destination is re-validated, so a copy interrupted by a
 * service crash is replaced on the next import instead of being kept.
 */
async function copyImage(src: string, imagesDir: string): Promise<string | null> {
  try {
    if (await validateAutoCommentImageFile(src)) return null;
    const dest = path.join(imagesDir, `legacy-${crypto.createHash('sha1').update(path.resolve(src)).digest('hex')}${path.extname(src).toLowerCase()}`);
    fs.mkdirSync(imagesDir, { recursive: true });
    if (fs.existsSync(dest) && !(await validateAutoCommentImageFile(dest).catch(() => 'invalid'))
      && fs.statSync(dest).size === fs.statSync(src).size) return dest;
    const tmp = `${dest}.${process.pid}.tmp`;
    try {
      await fs.promises.copyFile(src, tmp);
      await fs.promises.rename(tmp, dest);
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
    return dest;
  } catch { return null; }
}

/**
 * Imports Deplao's legacy flows. Idempotent (INSERT OR IGNORE keeping ids). Flows arrive disabled and without a
 * seeding account; per-account limits and usage are not imported. Returns the rows newly inserted.
 */
export async function importLegacyAutoComment(
  db: SqlStore,
  imagesDir: string,
  b: LegacyAutoCommentBundle,
): Promise<{ configs: number; logs: number; jobs: number }> {
  const copies = new Map<string, string | null>();
  for (const img of b.images ?? []) copies.set(img.originalPath, await copyImage(img.originalPath, imagesDir));

  const out = { configs: 0, logs: 0, jobs: 0 };
  for (const c of b.configs ?? []) {
    const isNew = !exists(db, 'fb_auto_comment_configs', c.id);
    // Only validated copies survive; an attachment that could not be copied is dropped.
    const attachments = (c.comment_attachments ?? []).map((a) => {
      const copied = a ? copies.get(a.file_path) : null;
      return copied ? { file_path: copied } : null;
    });
    db.run(
      `INSERT OR IGNORE INTO fb_auto_comment_configs
        (id, workspace_id, account_id, comments, group_ids, max_posts_per_run, schedule_minutes, enabled, created_at, updated_at,
         doc_id_create_comment, comment_count_per_post, comment_pick_mode, comment_attachments, imported_from_workspace)
       VALUES (?, ?, '', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      [c.id, c.workspace_id ?? '', JSON.stringify(c.comments ?? []), JSON.stringify(c.group_ids ?? []),
        c.max_posts_per_run ?? 10, c.schedule_minutes ?? 60, c.created_at, c.updated_at,
        c.doc_id_create_comment ?? null, c.comment_count_per_post ?? null, c.comment_pick_mode ?? 'sequential',
        JSON.stringify(attachments), b.workspaceId],
    );
    if (isNew) out.configs++;
  }
  for (const l of b.logs ?? []) {
    if (!exists(db, 'fb_auto_comment_configs', l.config_id)) continue; // FK: its flow is not in the service
    const isNew = !exists(db, 'fb_auto_comment_logs', l.id);
    db.run(
      `INSERT OR IGNORE INTO fb_auto_comment_logs (id, config_id, group_id, group_name, post_id, comments, status, error, executed_at, job_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [l.id, l.config_id, l.group_id, l.group_name ?? '', l.post_id, JSON.stringify(l.comments ?? []), l.status,
        l.error ?? '', l.executed_at, (l as any).job_id ?? null],
    );
    if (isNew) out.logs++;
  }
  for (const j of b.jobs ?? []) {
    if (!exists(db, 'fb_auto_comment_configs', j.config_id)) continue;
    const isNew = !exists(db, 'fb_auto_comment_jobs', j.id);
    db.run(
      `INSERT OR IGNORE INTO fb_auto_comment_jobs
        (id, config_id, account_id, trigger, status, scheduled_at, started_at, ended_at, posts_targeted, comments_posted, error)
       VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [j.id, j.config_id, j.trigger,
        // An unfinished legacy job must never be picked up by the service worker.
        j.status === 'pending' || j.status === 'running' ? 'cancelled' : j.status, j.scheduled_at, j.started_at ?? null, j.ended_at ?? null,
        j.posts_targeted ?? 0, j.comments_posted ?? 0, j.error ?? ''],
    );
    if (isNew) out.jobs++;
  }
  return out;
}
