import * as fs from 'fs';
import type { AutoCommentConfig, AutoCommentJob, AutoCommentLog } from '../../src/models/autoComment';
import type { SqlStore } from '../../src/fbservice/db/ServiceDatabase';
import { isManagedAutoCommentImagePath } from '../../src/services/facebook/AutoCommentImage';
import { normalizeCommentAttachments, resolveAutoCommentImagePath } from '../../src/services/facebook/FacebookAutoCommentService';

export const LEGACY_IMPORTED_SETTING = 'fbservice_autocomment_imported';
/** Rows per RPC call: the service's request body limit is 2 MB. */
export const LEGACY_IMPORT_CHUNK = 500;

/** Images travel as source paths: the service copies them from disk (same machine). */
export interface LegacyAutoCommentBundle {
  workspaceId: string;
  configs: AutoCommentConfig[];
  logs: AutoCommentLog[];
  jobs: AutoCommentJob[];
  images: Array<{ originalPath: string }>;
}

interface LegacyClient { call<T = any>(method: string, params?: any, timeoutMs?: number): Promise<T> }

function parseJsonArray(raw: unknown): any[] {
  if (Array.isArray(raw)) return raw;
  try {
    const v = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

/**
 * Reads the workspace's legacy auto-comment tables. Read only: never writes or deletes Deplao rows.
 * Attachment paths in the returned configs are absolute; those inside the managed image dir are listed in `images`.
 */
export function collectLegacyBundle(db: SqlStore, workspaceId: string, imageDir: string): LegacyAutoCommentBundle {
  const images = new Map<string, { originalPath: string }>();
  const configs = db.query<any>('SELECT * FROM fb_auto_comment_configs').map((row): AutoCommentConfig => {
    const comments = parseJsonArray(row.comments).map(String);
    const attachments = normalizeCommentAttachments(row.comment_attachments, comments.length).map((att) => {
      if (!att) return null;
      const abs = resolveAutoCommentImagePath(att.file_path, imageDir);
      if (isManagedAutoCommentImagePath(abs, imageDir) && fs.existsSync(abs)) images.set(abs, { originalPath: abs });
      return { file_path: abs };
    });
    return {
      id: row.id,
      workspace_id: row.workspace_id ?? '',
      account_id: row.account_id ?? '',
      comments,
      group_ids: parseJsonArray(row.group_ids).map(String),
      max_posts_per_run: row.max_posts_per_run ?? 10,
      schedule_minutes: row.schedule_minutes ?? 60,
      enabled: !!row.enabled,
      created_at: row.created_at,
      updated_at: row.updated_at,
      doc_id_create_comment: row.doc_id_create_comment ?? null,
      comment_count_per_post: row.comment_count_per_post ?? undefined,
      comment_pick_mode: row.comment_pick_mode ?? 'sequential',
      comment_attachments: attachments,
    };
  });
  const logs = db.query<any>('SELECT * FROM fb_auto_comment_logs').map((row): AutoCommentLog => ({
    id: row.id,
    config_id: row.config_id,
    group_id: row.group_id,
    group_name: row.group_name ?? '',
    post_id: row.post_id,
    comments: parseJsonArray(row.comments).map(String),
    status: row.status,
    error: row.error ?? '',
    executed_at: row.executed_at,
    ...(row.job_id ? { job_id: row.job_id } : {}),
  } as AutoCommentLog));
  const jobs = db.query<any>('SELECT * FROM fb_auto_comment_jobs').map((row): AutoCommentJob => ({
    id: row.id,
    config_id: row.config_id,
    account_id: row.account_id ?? '',
    trigger: row.trigger,
    status: row.status,
    scheduled_at: row.scheduled_at,
    started_at: row.started_at ?? null,
    ended_at: row.ended_at ?? null,
    posts_targeted: row.posts_targeted ?? 0,
    comments_posted: row.comments_posted ?? 0,
    error: row.error ?? '',
  }));
  return { workspaceId, configs, logs, jobs, images: [...images.values()] };
}

/**
 * Sends the workspace's flows to the FB Service once. The flag is written only after every call succeeds;
 * the service import is idempotent, so a failed run is simply retried.
 * `stillCurrent` is checked right before the flag is written: when `db` now points at another workspace
 * (switched while the RPCs were awaited) nothing is written and the result is 'aborted' (retried later).
 */
export async function runLegacyImportOnce(
  db: SqlStore,
  workspaceId: string,
  imageDir: string,
  client: LegacyClient,
  opts: { stillCurrent?: () => boolean } = {},
): Promise<'done' | 'skipped' | 'aborted'> {
  if (db.getSetting(LEGACY_IMPORTED_SETTING) === '1') return 'skipped';
  const bundle = collectLegacyBundle(db, workspaceId, imageDir);
  if (bundle.configs.length === 0) return 'skipped';

  const chunk = <T>(rows: T[]): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < rows.length; i += LEGACY_IMPORT_CHUNK) out.push(rows.slice(i, i + LEGACY_IMPORT_CHUNK));
    return out;
  };
  const calls: LegacyAutoCommentBundle[] = [{ ...bundle, logs: [], jobs: [] }];
  for (const jobs of chunk(bundle.jobs)) calls.push({ workspaceId, configs: [], logs: [], jobs, images: [] });
  for (const logs of chunk(bundle.logs)) calls.push({ workspaceId, configs: [], logs, jobs: [], images: [] });
  for (const b of calls) await client.call('legacy.importAutoComment', b, 120_000);

  if (opts.stillCurrent && !opts.stillCurrent()) return 'aborted';
  db.setSetting(LEGACY_IMPORTED_SETTING, '1');
  return 'done';
}

