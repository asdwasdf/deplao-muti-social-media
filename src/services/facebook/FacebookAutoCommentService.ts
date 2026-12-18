/**
 * FacebookAutoCommentService.ts
 * Service tự động comment vào các bài viết trong groups được chọn
 *
 * Luồng (multi-account, flow/job tách biệt):
 * 1. Worker (scheduler) tick → với mỗi enabled flow quá hạn → enqueueJob
 * 2. Job chờ slot toàn cục (≤3) + account lock (1 job / account tại 1 thời điểm)
 * 3. Job chạy runConfig → log per-post vào fb_auto_comment_logs với job_id
 * 4. Kết thúc: cập nhật fb_auto_comment_jobs (status, started_at, ended_at, counters)
 *
 * Manual + scheduled cùng đi qua enqueueJob → cùng lock → chống duplicate.
 */

import type { AccountBrowserService } from './AccountBrowserService';
import { countGroupPostLinks, renderGroupFeed } from './BrowserDebugService';
import { withBrowserCommenter, type BrowserCommenter } from './autoCommentBrowser';
import {
  BUFF_WINDOW_MS,
  buildGroupMemberUrl,
  extractGroupId,
  extractMemberPosts,
  extractUserId,
  groupLinkNames,
  normalizeMaxAgeDays,
  parseTargetUser,
  pickBuffPhrase,
  selectBuffPosts,
  type BuffHistory,
  type MemberPost,
} from './autoCommentBuff';
import { saveGroupPostsJson } from './autoCommentFiles';
import { parseGroupRef } from '../../shared/facebook/groupRef';
import type { SqlStore } from '../../fbservice/db/ServiceDatabase';
import { SessionError, type SeedingSession, type SessionProvider } from '../../fbservice/accounts/SessionProvider';
import Logger from '../../utils/Logger';
import { randomUUID as uuid } from 'crypto';
import {
  AutoCommentConfig,
  AutoCommentJob,
  AutoCommentJobStatus,
  AutoCommentLog,
  AutoCommentRunResult,
  AccountSessionState,
} from '../../models/autoComment';
import axios from 'axios';
import { buildFormData, buildGraphQLRequest, buildPostConfig, parseFBResponse, jsonMinimal, getNextReqId } from './FacebookUtils';
import { isManagedAutoCommentImagePath, validateAutoCommentImageFile } from './AutoCommentImage';
import {
  AutoCommentLimits,
  AutoCommentQuota,
  batchWindow,
  buildQuotaFromCounts,
  commentsPerPost,
  fitsQuota,
  limitsSettingKey,
  parseLimits,
  quotaBlockMessage,
  validateLimits,
} from './autoCommentQuota';
import { commentUsageSince, pruneCommentUsage, recordCommentUsage } from './autoCommentUsageStore';
import { autoCommentAxiosNetwork } from './autoCommentNetwork';
import * as fs from 'fs';
import * as path from 'path';
import { fbUserAgent } from './accountDevice';

const GRAPHQL_URL = 'https://www.facebook.com/webgraphql/mutation/';

// ─── Doc IDs + Friendly names (captured từ browser DevTools) ────────────────
const DOC_ID_GROUP_ROOT = '4901247942874490';
const FRIENDLY_GROUP_ROOT = 'GroupsCometQuery';

/** How often the worker looks for due flows. */
const WORKER_TICK_MS = 60_000;

/** What the engine needs from its host (the FB Service): storage, sessions, the account browsers and its folders. */
export interface AutoCommentDeps {
  db: SqlStore;
  sessions: SessionProvider;
  browser: AccountBrowserService;
  /** Managed folder of comment-template images. */
  imageDir(): string;
  /** Folder where group-post checks are saved as JSON. */
  postsDir(): string;
  emit(e: AutoCommentEvent): void;
  now?: () => number;
}

export type AutoCommentEvent =
  | { type: 'job'; job: AutoCommentJob }
  | { type: 'worker'; running: boolean }
  | { type: 'account-health'; accountId: string; state: AccountSessionState; reason?: string };

/** Job error line for a session that could not be opened. */
function sessionErrorMessage(err: SessionError): string {
  return err.health === 'cookie_missing'
    ? `Nick seeding chưa có cookie (${err.message})`
    : `Phiên Facebook đã hết hạn (${err.message})`;
}

export function recoverInterruptedAutoCommentJobs(
  database: { run(sql: string, params?: any[]): void },
  endedAt = Date.now(),
): void {
  database.run(
    `UPDATE fb_auto_comment_jobs
       SET status = 'failed', ended_at = ?, error = ?
       WHERE status IN ('pending', 'running')`,
    [endedAt, 'App bị dừng khi job đang chạy; cần chạy lại.'],
  );
}

export function normalizeCommentAttachments(
  raw: unknown,
  commentCount: number,
): Array<{ file_path: string } | null> {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { parsed = []; }
  }
  const items = Array.isArray(parsed) ? parsed : [];
  return Array.from({ length: Math.max(0, commentCount) }, (_, index) => {
    const item = items[index];
    const filePath = item && typeof item === 'object' && typeof item.file_path === 'string' ? item.file_path.trim() : '';
    return filePath ? { file_path: filePath } : null;
  });
}

export function listAttachmentPaths(raw: unknown): string[] {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { parsed = []; }
  }
  const items = Array.isArray(parsed) ? parsed : [];
  return normalizeCommentAttachments(items, items.length)
    .filter((item): item is { file_path: string } => Boolean(item))
    .map((item) => item.file_path);
}

/**
 * Absolute path of a template image. New attachments are stored absolute (inside the managed folder); a legacy
 * relative path ("media/auto-comment-images/x.jpg") is looked up by file name inside the managed folder.
 */
export function resolveAutoCommentImagePath(filePath: string, imageDir: string): string {
  if (!filePath) return '';
  return path.isAbsolute(filePath) ? filePath : path.join(imageDir, path.basename(filePath));
}

/**
 * Chuẩn hóa group ID: chấp nhận URL đầy đủ, relative path, hoặc ID số thuần.
 * GraphQL cần numeric group ID, không phải URL.
 */

function normalizeGroupId(raw: string): string {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  const fromUrl = trimmed.match(/groups\/(\d+)/);
  if (fromUrl) return fromUrl[1];
  if (/^\d+$/.test(trimmed)) return trimmed;
  return '';
}

export class FacebookAutoCommentService {
  private workerTimer: ReturnType<typeof setTimeout> | null = null;
  private workerEnabled: boolean = false;
  private lastTickAt: number = 0;
  private lastTickError: string = '';
  /** Set by shutdown(): the host is going away, nothing may start or post any more. */
  private shuttingDown = false;

  /** Max parallel jobs across all accounts. */
  private readonly GLOBAL_CONCURRENCY = 3;
  /** Per-account serialization. accountId → promise chain. */
  private accountLocks = new Map<string, Promise<unknown>>();
  /** Currently executing job per account (for UI badges). */
  private activeJobByAccount = new Map<string, string>();
  /** Cancel flags by jobId, checked between posts. */
  private cancelFlags = new Map<string, boolean>();
  /** Set of jobIds scheduled but not yet started (so we don't double-enqueue). */
  private pendingJobIds = new Set<string>();
  /** Scheduler last-tick → for "minutesSinceLastRun" UI. */
  private lastRunAt: number = 0;
  private nextRunAt: number = 0;
  /** Interrupted jobs are recovered once per process, never while a job of this process may be running. */
  private recovered = false;
  /** Last time comment usage was pruned (by deps.now); pruning runs at most once a day. */
  private lastPruneAt = 0;
  private readonly db: SqlStore;
  private readonly now: () => number;

  constructor(private readonly deps: AutoCommentDeps) {
    this.db = deps.db;
    this.now = deps.now ?? Date.now;
  }

  // ─── Worker (scheduler) ────────────────────────────────────────────────────

  start(): void {
    if (this.workerEnabled || this.shuttingDown) return;
    if (!this.recovered) {
      this.recovered = true;
      recoverInterruptedAutoCommentJobs(this.db, this.now());
    }
    this.pruneUsageDaily();
    this.workerEnabled = true;
    this.lastTickError = '';
    Logger.log('[FacebookAutoCommentService] Worker started');
    this.safeEmit({ type: 'worker', running: true });
    this.scheduleNextTick();
  }

  stop(): void {
    if (this.workerTimer) {
      clearTimeout(this.workerTimer);
      this.workerTimer = null;
    }
    const wasRunning = this.workerEnabled;
    this.workerEnabled = false;
    Logger.log('[FacebookAutoCommentService] Worker stopped');
    if (wasRunning) this.safeEmit({ type: 'worker', running: false });
  }

  /**
   * Host shutdown: stop scheduling for good, cancel pending jobs, signal running ones (they stop at the next
   * group/post boundary), then wait at most `waitMs` for them to settle. New jobs are refused from here on.
   */
  async shutdown(waitMs = 4000): Promise<void> {
    this.shuttingDown = true;
    this.stop();
    for (const id of this.pendingJobIds) this.cancelFlags.set(id, true);
    for (const id of this.activeJobByAccount.values()) this.cancelFlags.set(id, true);
    const locks = [...this.accountLocks.values()];
    if (locks.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(locks),
      new Promise<void>((r) => { timer = setTimeout(r, waitMs); }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /**
   * Schedule the next tick. Ticks are frequent and cheap (a few local queries); each flow's own interval is checked in
   * enqueueDueJobs(). Ticking once per interval would skip every other run: the last job always ended a little after
   * the tick that started it. It also makes a new or just edited flow start within a minute.
   */
  private scheduleNextTick(): void {
    if (!this.workerEnabled) return;
    const now = Date.now();
    const due = this.getAllEnabledConfigs().map((c) => this.dueAt(c));
    this.nextRunAt = Math.max(now + WORKER_TICK_MS, due.length > 0 ? Math.min(...due) : 0);
    this.workerTimer = setTimeout(() => this.tick(), WORKER_TICK_MS);
  }

  /** When a flow's next scheduled run is due: its interval after the last job, or right away when it never ran. */
  private dueAt(config: AutoCommentConfig): number {
    const last = this.getLastJobForConfig(config.id);
    return last ? (last.ended_at || last.started_at || last.scheduled_at) + config.schedule_minutes * 60 * 1000 : 0;
  }

  /** Only the current batch's usage is ever read; keep two days, pruned at most once a day. */
  private pruneUsageDaily(): void {
    const now = this.now();
    if (this.lastPruneAt && now - this.lastPruneAt < 86_400_000) return;
    this.lastPruneAt = now;
    try {
      pruneCommentUsage((sql, params) => this.db.run(sql, params), now - 2 * 86_400_000);
    } catch (err: any) {
      Logger.warn(`[FacebookAutoCommentService] Usage prune failed: ${err.message}`);
    }
  }

  /** Host listeners must never break the engine: a throwing emit is logged and ignored. */
  private safeEmit(e: AutoCommentEvent): void {
    try {
      this.deps.emit(e);
    } catch (err: any) {
      Logger.warn(`[FacebookAutoCommentService] emit(${e.type}) failed: ${err?.message || err}`);
    }
  }

  private async tick(): Promise<void> {
    if (!this.workerEnabled) return;
    this.lastTickAt = Date.now();
    this.lastRunAt = this.lastTickAt;
    this.pruneUsageDaily();
    try {
      await this.enqueueDueJobs();
    } catch (err: any) {
      this.lastTickError = err.message || String(err);
      Logger.error(`[FacebookAutoCommentService] Tick crashed: ${this.lastTickError}`);
    } finally {
      this.scheduleNextTick();
    }
  }

  /**
   * For each enabled flow, decide if a new job is due. Enqueue respects
   * per-account lock (one at a time per account) and global concurrency cap.
   */
  private async enqueueDueJobs(): Promise<void> {
    const configs = this.getAllEnabledConfigs();
    const now = this.now();
    for (const config of configs) {
      // Skip flows without a seeding account, whose account no longer exists, or whose account has no cookie.
      if (!config.account_id) continue;
      const health = this.accountHealth(config.account_id);
      if (health === undefined || health === 'cookie_missing') continue;
      // Not enough batch quota for one post of this flow: wait for the next batch
      // (no job row, no feed fetch).
      // "Buff 1 người" flows are not bound by the batch limit; they only respect a paused account (limit 0).
      if (config.target_user
        ? this.getLimits(config.account_id).batchLimit === 0
        : !fitsQuota(this.getQuota(config.account_id), commentsPerPost(config))) continue;

      // Don't enqueue another if this account already has pending/running job for this config.
      if (this.activeJobByAccount.get(config.account_id)) {
        const activeJobId = this.activeJobByAccount.get(config.account_id)!;
        if (!this.cancelFlags.get(activeJobId) && this.jobBelongsToConfig(activeJobId, config.id)) {
          continue;
        }
      }
      if (this.hasPendingJobForConfig(config.id)) continue;

      if (now < this.dueAt(config)) continue;

      // Soft cap: don't enqueue if we're at global cap and this account is not already running.
      if (this.activeJobByAccount.size >= this.GLOBAL_CONCURRENCY) continue;

      // Fire-and-forget; enqueueJob handles its own error logging.
      this.enqueueJob(config.id, 'scheduled').catch((err) =>
        Logger.error(`[FacebookAutoCommentService] enqueueJob failed: ${err.message}`),
      );
    }
  }

  // ─── Job lifecycle (manual + scheduled share this) ─────────────────────────

  /**
   * Insert a job row, then schedule execution through the lock pipeline.
   * Returns the jobId immediately so the caller can navigate / poll.
   */
  async enqueueJob(configId: string, trigger: 'manual' | 'scheduled'): Promise<string> {
    if (this.shuttingDown) throw new Error('FB Service đang dừng');
    const config = this.getConfig(configId);
    if (!config) throw new Error(`Config not found: ${configId}`);
    if (!config.account_id) {
      throw new Error('Config chưa gán tài khoản. Vui lòng chỉnh sửa flow và chọn tài khoản.');
    }

    // Reject duplicate manual clicks: if this config already has pending/running job.
    if (this.hasPendingJobForConfig(configId)) {
      throw new Error('Flow đã có job đang chờ/đang chạy. Vui lòng đợi hoặc dừng.');
    }

    const jobId = uuid();
    const now = this.now();
    this.db.run(
      `INSERT INTO fb_auto_comment_jobs
         (id, config_id, account_id, trigger, status, scheduled_at)
       VALUES (?, ?, ?, ?, 'pending', ?)`,
      [jobId, configId, config.account_id, trigger, now],
    );
    this.pendingJobIds.add(jobId);
    this.emitJob(jobId);

    // Schedule actual execution without awaiting (caller gets jobId now).
    this.runJob(jobId, config).catch((err) =>
      Logger.error(`[FacebookAutoCommentService] runJob crashed: ${err.message}`),
    );
    return jobId;
  }

  private async runJob(jobId: string, config: AutoCommentConfig): Promise<void> {
    // Acquire account lock — chain on existing promise.
    const prev = this.accountLocks.get(config.account_id) || Promise.resolve();
    const next = prev.then(() => this.executeJob(jobId, config)).catch(() => undefined);
    this.accountLocks.set(config.account_id, next);
    try {
      await next;
    } finally {
      // Only clear if we are still the head of the chain.
      if (this.accountLocks.get(config.account_id) === next) {
        this.accountLocks.delete(config.account_id);
      }
    }
  }

  private async executeJob(jobId: string, config: AutoCommentConfig): Promise<void> {
    this.pendingJobIds.delete(jobId);
    // Cancelled while it waited for the account lock (cancelJob / shutdown): never start it.
    if (this.cancelFlags.get(jobId)) {
      this.cancelFlags.delete(jobId);
      if (this.getJob(jobId)?.status === 'pending') {
        this.updateJob(jobId, { status: 'cancelled', ended_at: this.now(), error: 'Đã huỷ trước khi chạy' });
      }
      return;
    }
    this.activeJobByAccount.set(config.account_id, jobId);

    const startedAt = this.now();
    this.updateJob(jobId, { status: 'running', started_at: startedAt });
    Logger.log(`[FacebookAutoCommentService] Job ${jobId.slice(0, 8)} start account=${config.account_id.slice(0, 8)} config=${config.id.slice(0, 8)}`);

    let result: AutoCommentRunResult;
    try {
      // Each job starts from a freshly verified session.
      this.deps.sessions.invalidate(config.account_id);
      const session = await this.openSession(config.account_id);
      result = await this.runConfig(config, jobId, session);
    } catch (err: any) {
      Logger.error(`[FacebookAutoCommentService] runConfig threw: ${err.message}`);
      result = { success: false, commentsPosted: 0, postsTargeted: 0, errors: [err.message], logs: [] };
    } finally {
      this.activeJobByAccount.delete(config.account_id);
    }

    const endedAt = this.now();
    const cancelRequested = !!this.cancelFlags.get(jobId);
    this.cancelFlags.delete(jobId);

    let finalStatus: AutoCommentJobStatus = 'success';
    let errorSummary = '';
    if (cancelRequested) {
      finalStatus = 'cancelled';
      errorSummary = 'Đã huỷ bởi người dùng';
    } else if (!result.success) {
      finalStatus = 'failed';
      errorSummary = summarizeJobErrors(result.errors);
    } else if (result.note) {
      errorSummary = result.note;
    }

    this.updateJob(jobId, {
      status: finalStatus,
      ended_at: endedAt,
      posts_targeted: result.postsTargeted,
      comments_posted: result.commentsPosted,
      error: errorSummary,
    });
    Logger.log(
      `[FacebookAutoCommentService] Job ${jobId.slice(0, 8)} ${finalStatus} ` +
      `posts=${result.postsTargeted} comments=${result.commentsPosted}`,
    );
  }

  /** Convenience: enqueue + return UI-shaped result. */
  async runJobNow(configId: string): Promise<{ jobId: string }> {
    const jobId = await this.enqueueJob(configId, 'manual');
    return { jobId };
  }

  cancelJob(jobId: string): { success: boolean; error?: string } {
    const job = this.getJob(jobId);
    if (!job) return { success: false, error: 'Job not found' };
    if (job.status === 'success' || job.status === 'failed' || job.status === 'cancelled') {
      return { success: false, error: `Job đã ở trạng thái ${job.status}` };
    }
    // pending → mark immediately. running → set cancel flag for runConfig to honor.
    this.cancelFlags.set(jobId, true);
    if (job.status === 'pending') {
      this.updateJob(jobId, { status: 'cancelled', ended_at: this.now(), error: 'Đã huỷ trước khi chạy' });
      this.pendingJobIds.delete(jobId);
    }
    return { success: true };
  }

  /**
   * Cancel every pending job of a flow and signal any running job to stop.
   * Does NOT toggle the schedule — flow remains enabled and will fire again.
   */
  stopFlow(configId: string): { cancelled: number; signalled: number } {
    let cancelled = 0;
    let signalled = 0;
    const all = this.getJobsByConfig(configId);
    for (const j of all) {
      if (j.status === 'pending') {
        this.updateJob(j.id, { status: 'cancelled', ended_at: this.now(), error: 'Dừng flow' });
        this.pendingJobIds.delete(j.id);
        cancelled++;
      } else if (j.status === 'running') {
        this.cancelFlags.set(j.id, true);
        signalled++;
      }
    }
    Logger.log(`[FacebookAutoCommentService] stopFlow ${configId.slice(0, 8)} cancelled=${cancelled} signalled=${signalled}`);
    return { cancelled, signalled };
  }

  /** Session of a seeding account; a session failure is reported as the account's health before it is rethrown. */
  private async openSession(accountId: string): Promise<SeedingSession> {
    try {
      return await this.deps.sessions.get(accountId);
    } catch (err: any) {
      if (err instanceof SessionError) {
        this.safeEmit({ type: 'account-health', accountId, state: err.health, reason: err.message });
        throw new Error(sessionErrorMessage(err));
      }
      throw err;
    }
  }

  /** Health of a seeding account (the service's seeding_accounts table); undefined when the account does not exist. */
  private accountHealth(accountId: string): AccountSessionState | undefined {
    try {
      return this.db.queryOne<{ health: AccountSessionState }>(
        `SELECT health FROM seeding_accounts WHERE id = ?`, [accountId],
      )?.health;
    } catch {
      return undefined;
    }
  }

  private hasPendingJobForConfig(configId: string): boolean {
    const jobs = this.getJobsByConfig(configId);
    return jobs.some(j => j.status === 'pending' || j.status === 'running');
  }

  private jobBelongsToConfig(jobId: string, configId: string): boolean {
    const j = this.getJob(jobId);
    return !!j && j.config_id === configId;
  }

  // ─── Status / read APIs ────────────────────────────────────────────────────

  // ─── Batch comment limit (per Facebook account) ───────────────────

  getLimits(accountId: string): AutoCommentLimits {
    return parseLimits(this.db.getSetting(limitsSettingKey(accountId)));
  }

  setLimits(accountId: string, input: Partial<AutoCommentLimits>): AutoCommentLimits {
    const limits = validateLimits({ ...this.getLimits(accountId), ...input });
    this.db.setSetting(limitsSettingKey(accountId), JSON.stringify(limits));
    return limits;
  }

  getQuota(accountId: string, now: number = this.now()): AutoCommentQuota {
    const limits = this.getLimits(accountId);
    const window = batchWindow(now, limits.batchHours);
    const db = this.db;
    const queryOne = (sql: string, params: any[]) => db.queryOne<any>(sql, params);
    return buildQuotaFromCounts(
      limits,
      commentUsageSince(queryOne, accountId, window.start),
      window,
    );
  }

  /**
   * Worker-level status. Kept the legacy fields for back-compat with
   * getStatus callers; add runningCount/pendingCount for the new UI.
   */
  getStatus(): {
    enabled: boolean;
    lastRunAt: number;
    lastRunSummary: string;
    nextRunAt: number;
    totalRuns: number;
    minutesSinceLastRun: number;
    minutesToNextRun: number;
  } {
    const now = Date.now();
    return {
      enabled: this.workerEnabled,
      lastRunAt: this.lastRunAt,
      lastRunSummary: this.lastRunAt
        ? `Worker tick — ${this.activeJobByAccount.size}/${this.GLOBAL_CONCURRENCY} job(s) running`
        : '',
      nextRunAt: this.nextRunAt,
      totalRuns: this.lastRunAt ? 1 : 0,
      minutesSinceLastRun: this.lastRunAt ? Math.round((now - this.lastRunAt) / 60000) : -1,
      minutesToNextRun: this.nextRunAt ? Math.max(0, Math.round((this.nextRunAt - now) / 60000)) : -1,
    };
  }

  /** New, richer worker status for the redesigned UI card. */
  getWorkerStatus(): {
    enabled: boolean;
    lastTickAt: number;
    lastError: string;
    nextTickAt: number;
    runningCount: number;
    runningJobIds: string[];
    pendingCount: number;
    globalConcurrency: number;
  } {
    return {
      enabled: this.workerEnabled,
      lastTickAt: this.lastTickAt,
      lastError: this.lastTickError,
      nextTickAt: this.nextRunAt,
      runningCount: this.activeJobByAccount.size,
      runningJobIds: Array.from(this.activeJobByAccount.values()),
      pendingCount: this.pendingJobIds.size,
      globalConcurrency: this.GLOBAL_CONCURRENCY,
    };
  }

  getJobs(opts: { configId?: string; accountId?: string; limit?: number } = {}): AutoCommentJob[] {
    const where: string[] = [];
    const params: any[] = [];
    if (opts.configId) { where.push('config_id = ?'); params.push(opts.configId); }
    if (opts.accountId) { where.push('account_id = ?'); params.push(opts.accountId); }
    const sql = `SELECT * FROM fb_auto_comment_jobs${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY scheduled_at DESC LIMIT ?`;
    params.push(opts.limit ?? 50);
    const rows = this.db.query<any>(sql, params) || [];
    return rows.map(this.mapJob);
  }

  getJob(id: string): AutoCommentJob | null {
    const row = this.db.queryOne<any>(
      `SELECT * FROM fb_auto_comment_jobs WHERE id = ?`, [id],
    );
    return row ? this.mapJob(row) : null;
  }

  getJobsByConfig(configId: string): AutoCommentJob[] {
    return this.getJobs({ configId, limit: 100 });
  }

  getLastJobForConfig(configId: string): AutoCommentJob | null {
    const rows = this.getJobs({ configId, limit: 1 });
    return rows[0] || null;
  }

  getJobLogs(jobId: string): AutoCommentLog[] {
    return this.getLogsByJob(jobId);
  }

  private mapJob = (row: any): AutoCommentJob => ({
    id: row.id,
    config_id: row.config_id,
    account_id: row.account_id,
    trigger: row.trigger,
    status: row.status,
    scheduled_at: row.scheduled_at,
    started_at: row.started_at,
    ended_at: row.ended_at,
    posts_targeted: row.posts_targeted || 0,
    comments_posted: row.comments_posted || 0,
    error: row.error || '',
  });

  private updateJob(jobId: string, patch: Partial<AutoCommentJob>): void {
    const fields: string[] = [];
    const values: any[] = [];
    for (const [k, v] of Object.entries(patch)) {
      fields.push(`${k} = ?`);
      values.push(v ?? null);
    }
    if (fields.length === 0) return;
    values.push(jobId);
    this.db.run(
      `UPDATE fb_auto_comment_jobs SET ${fields.join(', ')} WHERE id = ?`,
      values,
    );
    this.emitJob(jobId);
  }

  private emitJob(jobId: string): void {
    const job = this.getJob(jobId);
    if (job) this.safeEmit({ type: 'job', job });
  }

  // ─── Configs / logs (unchanged behavior) ──────────────────────────────────

  private getAllEnabledConfigs(): AutoCommentConfig[] {
    try {
      const rows = this.db.query<any>(
        `SELECT * FROM fb_auto_comment_configs WHERE enabled = 1`
      ) || [];
      return rows.map((row) => this.rowToConfig(row));
    } catch (err: any) {
      Logger.error(`[FacebookAutoCommentService] Error getting configs: ${err.message}`);
      return [];
    }
  }

  /** Map raw DB row → AutoCommentConfig. Giữ nguyên \n bên trong từng comment template. */
  private rowToConfig(row: any): AutoCommentConfig {
    const comments = JSON.parse(row.comments || '[]');
    return {
      id: row.id,
      workspace_id: row.workspace_id || '',
      account_id: row.account_id,
      comments,
      comment_attachments: normalizeCommentAttachments(row.comment_attachments, comments.length),
      group_ids: JSON.parse(row.group_ids || '[]').map(normalizeGroupId).filter((id: string) => id),
      max_posts_per_run: row.max_posts_per_run || 10,
      schedule_minutes: row.schedule_minutes || 60,
      enabled: !!row.enabled,
      created_at: row.created_at,
      updated_at: row.updated_at,
      doc_id_create_comment: row.doc_id_create_comment || null,
      comment_count_per_post: row.comment_count_per_post == null ? undefined : Number(row.comment_count_per_post),
      comment_pick_mode: row.comment_pick_mode === 'random' ? 'random' : 'sequential',
      target_user: row.target_user || '',
      target_name: row.target_name || '',
      target_max_age_days: normalizeMaxAgeDays(row.target_max_age_days),
    };
  }

  /** A group's link, id or custom address → its numeric id. A custom address is looked up in the account's browser. */
  async resolveGroup(accountId: string, raw: string): Promise<{ groupId: string }> {
    const ref = parseGroupRef(raw);
    if (!ref) throw new Error('Group ID không hợp lệ');
    if (/^\d+$/.test(ref)) return { groupId: ref };
    const session = await this.openSession(accountId);
    const url = `https://www.facebook.com/groups/${encodeURIComponent(ref)}/`;
    const page = await renderGroupFeed(this.deps.browser, session.accountId, url, { maxScrolls: 0, allGraphql: true });
    if (!page.success) throw new Error(page.error || `Không mở được group "${ref}"`);
    if (/\/(login|checkpoint)(\/|\.php|\?|$)/.test(page.url || '')) throw new Error('Nick seeding cần đăng nhập lại');
    const groupId = extractGroupId(page.html || '', ref);
    if (!groupId) throw new Error(`Không tìm được ID của group "${ref}". Hãy kiểm tra link hoặc nhập ID số`);
    return { groupId };
  }

  async fetchGroupPostsForVerification(
    accountId: string,
    rawGroupId: string,
    requestedLimit: number,
    feedType: FacebookGroupFeedType = 'new_posts',
  ): Promise<GroupPostVerification> {
    const { groupId } = await this.resolveGroup(accountId, rawGroupId);

    const limit = Math.min(100, Math.max(1, Math.floor(Number(requestedLimit) || 0)));
    const session = await this.openSession(accountId);
    this.network(session);

    const feedUrl = buildFacebookGroupFeedUrl(groupId, feedType);
    const posts = await this.getGroupPosts(session, groupId, limit, feedUrl);
    const groupName = posts.length > 0 ? await this.getGroupName(session, groupId) : '';
    return buildGroupPostVerification({
      accountId,
      groupId,
      fetchedAt: this.now(),
      feedType,
      feedUrl,
      posts: posts.map((post) => ({ ...post, groupName })),
    });
  }

  /** "Kiểm tra bài mới trong group": fetch a group's posts and save them as JSON in the posts folder. */
  async fetchGroupPosts(
    accountId: string,
    rawGroupId: string,
    requestedLimit: number,
    feedType: FacebookGroupFeedType = 'new_posts',
  ): Promise<GroupPostVerification & { filePath: string }> {
    const result = await this.fetchGroupPostsForVerification(accountId, rawGroupId, requestedLimit, feedType);
    return saveGroupPostsJson(result, this.deps.postsDir());
  }

  /** Chạy 1 config — giữ nguyên logic, thêm jobId/cancelToken. Without `session` the account's session is opened here. */
  async runConfig(config: AutoCommentConfig, jobId?: string, session?: SeedingSession): Promise<AutoCommentRunResult> {
    const result: AutoCommentRunResult = {
      success: true,
      commentsPosted: 0,
      postsTargeted: 0,
      errors: [],
      logs: [],
    };

    if (!session) {
      try {
        session = await this.openSession(config.account_id);
      } catch (err: any) {
        result.success = false;
        result.errors.push(err.message);
        return result;
      }
    }
    const service = session;
    try {
      this.network(service);
    } catch (err: any) {
      result.success = false;
      result.errors.push(err.message);
      return result;
    }

    if (config.target_user) return this.runBuff(config, service, result, jobId);

    // Mỗi phần tử của config.comments = 1 mẫu trọn vẹn (có thể chứa \n).
    // Không split theo \n ở đây — chỉ filter mẫu rỗng (data cũ từ schema split-by-line).
    const templates = config.comments
      .map((text, index) => ({ text, attachment: config.comment_attachments?.[index] || null }))
      .filter(({ text }) => text.trim().length > 0);
    const comments = templates.map(({ text }) => text);
    if (templates.length === 0) {
      result.success = false;
      result.errors.push('Chưa có nội dung comment');
      return result;
    }

    // Checked before any group feed is fetched: a run that cannot post even one post must not scrape Facebook.
    const initialQuota = this.getQuota(config.account_id);
    if (!fitsQuota(initialQuota, commentsPerPost(config))) {
      result.success = false;
      result.errors.push(quotaBlockMessage(initialQuota));
      return result;
    }
    let quotaMessage: string | null = null;

    // Số comment / bài: legacy (thiếu field) → mặc định = tất cả mẫu.
    // Mới: cap bởi số mẫu hiện có, tối thiểu 1.
    const perPost = commentsPerPost(config);
    const pickMode: 'random' | 'sequential' = config.comment_pick_mode === 'random' ? 'random' : 'sequential';
    // Sequential: chỉ số chung cho cả job (xoay vòng giữa các bài).
    let seqCursor = 0;

    // Load replacement candidates too: skipped/failed posts must not consume success quota.
    const candidateLimit = getAutoCommentCandidateLimit(config.max_posts_per_run);
    const allPosts: { groupId: string; groupName: string; posts: GroupPost[] }[] = [];

    for (const groupId of config.group_ids) {
      // Honor cancel between groups too.
      if (jobId && this.cancelFlags.get(jobId)) {
        result.success = false;
        result.errors.push('Đã huỷ giữa chừng');
        return result;
      }
      try {
        const posts = await this.getGroupPosts(service, groupId, candidateLimit);
        const groupName = await this.getGroupName(service, groupId);
        if (posts.length > 0) {
          allPosts.push({ groupId, groupName, posts });
        }
      } catch (err: any) {
        Logger.warn(`[FacebookAutoCommentService] Error getting posts from group ${groupId}: ${err.message}`);
        result.errors.push(`Group ${groupId}: ${err.message}`);
      }
    }

    // Flatten và sort (mới nhất trước)
    const sortedPosts = selectNewestGroupPosts(
      allPosts.flatMap(g => g.posts.map(p => ({ ...p, groupName: g.groupName }))),
      candidateLimit,
    );

    let postsAttempted = 0;
    let successfulPosts = 0;

    // Track posts đã comment để tránh spam cùng 1 post
    const commentedPosts = new Set<string>();

    // Comments go through the account's own browser profile: one page for the whole job.
    const postAll = async (commenter: BrowserCommenter) => {
    for (const post of sortedPosts) {
      if (jobId && this.cancelFlags.get(jobId)) {
        result.success = false;
        if (!result.errors.includes('Đã huỷ giữa chừng')) {
          result.errors.push('Đã huỷ giữa chừng');
        }
        break;
      }
      if (hasReachedAutoCommentTarget(successfulPosts, config.max_posts_per_run)) break;
      if (commentedPosts.has(post.postId)) continue;

      // Recomputed per post from the saved logs: covers other flows of the account and a batch change mid-run.
      const quota = this.getQuota(config.account_id);
      if (!fitsQuota(quota, perPost)) {
        quotaMessage = quotaBlockMessage(quota);
        result.success = false;
        result.errors.push(quotaMessage);
        Logger.log(`[FacebookAutoCommentService] ${quotaMessage} — account ${config.account_id}`);
        break;
      }

      // Top N was fixed before this loop. Recently handled posts are skipped,
      // never replaced with older posts outside that newest-N set.
      if (await this.hasCommentedRecently(config.id, post.postId)) {
        Logger.log(`[FacebookAutoCommentService] Skipping post ${post.postId} - already commented recently`);
        continue;
      }

      const postedComments: string[] = [];
      const commentErrors: string[] = [];
      let hasError = false;

      // Chọn tối đa `perPost` mẫu cho bài này theo pickMode.
      const picks = pickCommentIndices({
        total: comments.length,
        perPost,
        mode: pickMode,
        seqCursor,
        randomSeed: post.postId + ':' + postsAttempted, // deterministic-ish per (post, slot) cho log
      });
      // Cập nhật seqCursor cho sequential mode (xoay vòng giữa các bài).
      if (pickMode === 'sequential') {
        seqCursor = (seqCursor + perPost) % comments.length;
      }

      for (let i = 0; i < picks.length; i++) {
        const template = templates[picks[i]];
        const commentText = template.text;

        try {
          const commentResult = await this.commentOnPost(
            commenter,
            post,
            commentText,
            template.attachment?.file_path,
          );

          if (commentResult.success) {
            postedComments.push(commentText);
            result.commentsPosted++;
          } else {
            hasError = true;
            const error = commentResult.error || 'Comment failed';
            commentErrors.push(`Mẫu ${picks[i] + 1}: ${error}`);
            Logger.warn(`[FacebookAutoCommentService] Comment ${i + 1} failed: ${error}`);
            result.errors.push(`Post ${post.postId}, mẫu ${picks[i] + 1}: ${error}`);
          }

          // Delay giữa các comments (tránh spam)
          if (i < picks.length - 1) {
            await this.delay(2000);
          }
        } catch (err: any) {
          Logger.error(`[FacebookAutoCommentService] Error posting comment ${i + 1}: ${err.message}`);
          commentErrors.push(`Mẫu ${picks[i] + 1}: ${err.message}`);
          hasError = true;
        }
      }

      // Log kết quả — failed nếu không comment được cái nào hoặc có lỗi
      const logStatus: 'success' | 'failed' =
        postedComments.length === 0 || hasError ? 'failed' : 'success';
      const log: AutoCommentLog = {
        id: uuid(),
        config_id: config.id,
        group_id: post.groupId,
        group_name: post.groupName,
        post_id: post.postId,
        comments: postedComments,
        status: logStatus,
        // The real per-template errors, so the job's log shows why a post failed.
        error: logStatus === 'failed'
          ? (commentErrors.join('; ') || (postedComments.length === 0 ? 'No comment posted' : 'Some comments failed')).slice(0, 500)
          : undefined,
        executed_at: this.now(),
      };

      this.saveLog(log, jobId);
      try {
        recordCommentUsage((sql, params) => this.db.run(sql, params), config.account_id, postedComments.length, log.executed_at);
      } catch (err: any) {
        Logger.error(`[FacebookAutoCommentService] Error recording comment usage: ${err.message}`);
      }
      result.logs.push(log);
      commentedPosts.add(post.postId);
      postsAttempted++;
      result.postsTargeted = postsAttempted;
      if (postedComments.length > 0) successfulPosts++;

      Logger.log(
        `[FacebookAutoCommentService] Commented ${postedComments.length} times on post ${post.postId} ` +
        `in group ${post.groupName}; progress=${successfulPosts}/${config.max_posts_per_run}`
      );

      // Delay giữa các bài viết
      await this.delay(3000);
    }
    };
    if (sortedPosts.length > 0) {
      try {
        await withBrowserCommenter(this.deps.browser, config.account_id, postAll);
      } catch (err: any) {
        result.success = false;
        result.errors.push(`Không mở được browser của tài khoản: ${err.message}`);
      }
    }

    if (!quotaMessage && !hasReachedAutoCommentTarget(successfulPosts, config.max_posts_per_run)) {
      result.success = false;
      if (sortedPosts.length === 0 && result.errors.length === 0) {
        result.errors.push(
          `Không lấy được bài viết nào từ ${config.group_ids.length} group(s). ` +
          `Kiểm tra group ID và quyền xem group của tài khoản Facebook.`
        );
      } else if (result.errors.length === 0) {
        result.errors.push(
          `Chỉ comment thành công ${successfulPosts}/${config.max_posts_per_run} bài; ` +
          `đã hết ${sortedPosts.length} bài ứng viên.`
        );
      }
    }

    return result;
  }

  /** "Buff 1 người": like (when not liked yet) and comment once on each of the person's newest posts. */
  private async runBuff(
    config: AutoCommentConfig,
    session: SeedingSession,
    result: AutoCommentRunResult,
    jobId?: string,
  ): Promise<AutoCommentRunResult> {
    const cancelled = () => !!jobId && !!this.cancelFlags.get(jobId);
    const fail = (message: string) => {
      result.success = false;
      if (!result.errors.includes(message)) result.errors.push(message);
      return result;
    };

    // No batch limit here (owner's decision), except that 0 means the account is paused.
    if (this.getLimits(config.account_id).batchLimit === 0) return fail('Nick seeding đang tạm dừng (giới hạn mỗi đợt = 0)');

    let userId: string;
    try {
      userId = await this.resolveTargetUser(config, session);
    } catch (err: any) {
      return fail(err.message);
    }
    // Saved as a profile name in one flow and a UID in the other, the same person only shows now. The older flow runs on.
    const clash = this.findBuffClash({ ...config, target_user: userId });
    const ownNumber = this.getConfigs().findIndex((c) => c.id === config.id) + 1;
    if (clash && clash.flowNumber < ownNumber) return fail(clash.message);

    const posts: MemberPost[] = [];
    for (const groupId of config.group_ids) {
      if (cancelled()) return fail('Đã huỷ giữa chừng');
      try {
        posts.push(...await this.getMemberPosts(session, groupId, userId));
      } catch (err: any) {
        Logger.warn(`[AutoComment.buff] group=${groupId} user=${userId}: ${err.message}`);
        result.errors.push(`Group ${groupId}: ${err.message}`);
      }
    }

    const name = posts.find((p) => p.authorName)?.authorName;
    if (name && name !== config.target_name) {
      this.db.run(`UPDATE fb_auto_comment_configs SET target_name = ? WHERE id = ? AND target_user = ?`, [name, config.id, userId]);
    }

    const now = this.now();
    const history = this.buffHistory(config.id, now - BUFF_WINDOW_MS);
    const targets = selectBuffPosts(posts, history, {
      now, limit: config.max_posts_per_run, maxAgeDays: config.target_max_age_days,
    });
    if (targets.length === 0) {
      if (result.errors.length > 0) { result.success = false; return result; }
      result.note = `Chưa có bài để buff (không có bài nào trong ${normalizeMaxAgeDays(config.target_max_age_days)} ngày qua)`;
      return result;
    }

    const groupNames = new Map<string, string>();
    const usedThisRun: string[] = [];
    try {
      await withBrowserCommenter(this.deps.browser, config.account_id, async (commenter) => {
        for (const [index, post] of targets.entries()) {
          if (index > 0) await this.delay(3000);
          if (cancelled()) { fail('Đã huỷ giữa chừng'); return; }

          const text = pickBuffPhrase([...(history.get(post.postId)?.comments ?? []), ...usedThisRun]);
          usedThisRun.push(text);
          const done = await commenter.comment({ postUrl: buildGroupPostUrl(post.groupId, post.postId), text, like: true });
          Logger.log(`[AutoComment.buff] post=${post.postId} like=${done.like ?? 'none'} ok=${done.success}${done.error ? ` error="${done.error}"` : ''}`);

          if (!groupNames.has(post.groupId)) groupNames.set(post.groupId, await this.getGroupName(session, post.groupId));
          const log: AutoCommentLog = {
            id: uuid(),
            config_id: config.id,
            group_id: post.groupId,
            group_name: groupNames.get(post.groupId) || '',
            post_id: post.postId,
            comments: done.success ? [text] : [],
            status: done.success ? 'success' : 'failed',
            error: done.success
              ? (done.like === 'failed' ? 'Đã comment nhưng không like được bài' : undefined)
              : (done.error || 'Comment failed').slice(0, 500),
            executed_at: this.now(),
          };
          this.saveLog(log, jobId);
          result.logs.push(log);
          result.postsTargeted++;
          if (done.success) {
            // Not counted as batch usage: buff comments must not use up the limit of the account's other flows.
            result.commentsPosted++;
          } else {
            fail(`Post ${post.postId}, ${log.error}`);
          }
        }
      });
    } catch (err: any) {
      fail(`Không mở được browser của tài khoản: ${err.message}`);
    }
    // One unreadable group must stay visible even when the others worked.
    if (result.success && result.errors.length > 0) result.note = summarizeJobErrors(result.errors);
    return result;
  }

  /**
   * Another enabled flow in which the same account already buffs the same person in one of these groups: both would
   * comment on the same posts. `flowNumber` is the flow's number on screen.
   */
  private findBuffClash(
    flow: Pick<AutoCommentConfig, 'id' | 'account_id' | 'target_user' | 'group_ids'>,
  ): { flowNumber: number; message: string } | null {
    if (!flow.account_id) return null;
    const flows = this.getConfigs();
    for (const [index, other] of flows.entries()) {
      if (other.id === flow.id || !other.enabled || other.account_id !== flow.account_id) continue;
      if ((other.target_user || '').toLowerCase() !== (flow.target_user || '').toLowerCase()) continue;
      const shared = flow.group_ids.filter((g) => other.group_ids.includes(g));
      if (shared.length === 0) continue;
      return {
        flowNumber: index + 1,
        message: `Nick này đang buff người này trong group ${shared.join(', ')} ở Flow ${index + 1}. Hãy sửa Flow ${index + 1} thay vì tạo thêm`,
      };
    }
    return null;
  }

  /** The flow's target as a numeric UID; a vanity name is looked up once and the UID saved on the flow. */
  private async resolveTargetUser(config: AutoCommentConfig, session: SeedingSession): Promise<string> {
    const target = config.target_user || '';
    if (/^\d+$/.test(target)) return target;
    const url = `https://www.facebook.com/${encodeURIComponent(target)}`;
    let userId = '';
    const page = await renderGroupFeed(this.deps.browser, session.accountId, url, { maxScrolls: 0 });
    if (page.success && page.html) userId = extractUserId(page.html, target);
    if (!userId) throw new Error(`Không tìm được UID của "${target}". Hãy nhập UID hoặc link trang cá nhân dạng profile.php?id=…`);
    this.db.run(`UPDATE fb_auto_comment_configs SET target_user = ? WHERE id = ? AND target_user = ?`, [userId, config.id, target]);
    return userId;
  }

  /** The person's posts in one group, read from their member page through the account's own browser. */
  private async getMemberPosts(session: SeedingSession, groupId: string, userId: string): Promise<MemberPost[]> {
    const rendered = await renderGroupFeed(this.deps.browser, session.accountId, buildGroupMemberUrl(groupId, userId), {
      maxScrolls: 4,
      stableScrolls: 2,
      allGraphql: true,
    });
    if (!rendered.success || !rendered.html) throw new Error(rendered.error || 'Không mở được trang của người cần buff trong group');
    const posts = extractMemberPosts(rendered.html, groupId, userId);
    const links = groupLinkNames(rendered.html, groupId)
      .reduce((sum, name) => sum + countGroupPostLinks(rendered.html!, name), 0);
    Logger.log(`[AutoComment.buff] group=${groupId} user=${userId} links=${links} posts=${posts.length}`);
    if (/\/(login|checkpoint)(\/|\.php|\?|$)/.test(rendered.url || '')) throw new Error('Nick seeding cần đăng nhập lại');
    if (posts.length === 0 && links > 0) throw new Error('Thấy bài nhưng không đọc được người đăng hoặc giờ đăng');
    return posts;
  }

  /** What this flow did to each post since a moment: phrases posted and failed attempts. */
  private buffHistory(configId: string, since: number): Map<string, BuffHistory> {
    const history = new Map<string, BuffHistory>();
    const rows = this.db.query<any>(
      `SELECT post_id, comments, status FROM fb_auto_comment_logs WHERE config_id = ? AND executed_at > ?`,
      [configId, since],
    );
    for (const row of rows) {
      const entry = history.get(row.post_id) ?? { comments: [], failures: 0 };
      entry.comments.push(...JSON.parse(row.comments || '[]'));
      if (row.status === 'failed') entry.failures++;
      history.set(row.post_id, entry);
    }
    return history;
  }

  /** Axios network options: requests leave through the account's proxy, never silently direct. */
  private network(session: SeedingSession) {
    return autoCommentAxiosNetwork(session.proxyId, session.httpsAgent);
  }

  /** Lấy bài viết mới nhất từ HTML và response feed của browser đã đăng nhập. */
  private async getGroupPosts(
    service: SeedingSession,
    groupId: string,
    limit: number,
    feedUrl = buildFacebookGroupFeedUrl(groupId, 'new_posts'),
  ): Promise<GroupPost[]> {
    try {
      const { accountId, cookie } = service;
      if (!cookie) {
        Logger.error(`[AutoComment] No cookie for account ${accountId}`);
        return [];
      }

      const response = await axios.get(feedUrl, {
        headers: {
          'Cookie': cookie,
          'User-Agent': fbUserAgent(cookie),
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
          'sec-fetch-dest': 'document',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-site': 'none',
          'sec-fetch-user': '?1',
          'upgrade-insecure-requests': '1',
        },
        timeout: 30000,
        maxRedirects: 5,
        ...this.network(service),
        validateStatus: (s) => s >= 200 && s < 400,
      });

      const html = String(response.data || '');
      const posts = this.parseWwwGroupFeed(html, groupId);
      const count = (pattern: RegExp) => Array.from(html.matchAll(pattern)).length;
      Logger.log(
        `[AutoComment] www group=${groupId} status=${response.status} htmlLen=${html.length} ` +
        `parsedPosts=${posts.length} firstPid=${posts[0]?.postId || 'none'} ` +
        `signals={group:${count(new RegExp(groupId, 'g'))},permalink:${count(/(?:\/|\\\/)permalink(?:\/|\\\/)/g)},` +
        `posts:${count(/(?:\/|\\\/)posts(?:\/|\\\/)/g)},storyFbid:${count(/story_fbid/g)},postId:${count(/post_id/g)}}`
      );

      if (posts.length >= limit) return selectNewestGroupPosts(posts, limit);

      // The plain HTML carries only the first few server-rendered stories. Scroll the feed in the
      // account's own browser profile (its proxy and device, never a fresh cookie-injected browser).
      const rendered = await renderGroupFeed(this.deps.browser, accountId, feedUrl, {
        maxScrolls: Math.min(30, Math.max(4, Math.ceil(limit / 2))),
        scrollDelayMs: 1500,
        stableScrolls: 3,
        isEnough: (markup) => groupLinkNames(markup, groupId)
          .reduce((sum, name) => sum + countGroupPostLinks(markup, name), 0) >= limit,
      });
      if (rendered.success && rendered.html) {
        const renderedPosts = this.parseWwwGroupFeed(rendered.html, groupId);
        Logger.log(
          `[AutoComment] browser group=${groupId} feedReady=${!!rendered.feedReady} scrolls=${rendered.scrolls} ` +
          `htmlLen=${rendered.html.length} posts=${renderedPosts.length} (html=${posts.length})`
        );
        const merged = selectNewestGroupPosts([...posts, ...renderedPosts], limit);
        if (merged.length > 0) return merged;
      } else if (rendered.error) {
        Logger.warn(`[AutoComment] browser group=${groupId} failed: ${rendered.error}`);
        if (rendered.error.includes('không có quyền xem group')) throw new Error(rendered.error);
      }
      if (posts.length > 0) return selectNewestGroupPosts(posts, limit);

      // Diagnostic — detect login page (tight check, không match incidental text trong HTML)
      const isLogin = /<form[^>]*action="[^"]*login\.php/i.test(html)
        || /"isLoginPage":\s*true/i.test(html)
        || /<title>Đăng nhập Facebook<\/title>/i.test(html);
      if (isLogin) {
        Logger.error(`[AutoComment] www returned login page. Cookie hết hạn.`);
      } else {
        const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
        Logger.log(`[AutoComment] www HTML title: "${titleMatch?.[1] || 'no title'}"`);
      }

      return selectNewestGroupPosts(posts, limit);
    } catch (err: any) {
      Logger.error(
        `[AutoComment] getGroupPosts error for group=${groupId}: ${err.message}. ` +
        `status=${err.response?.status ?? '?'}`
      );
      return [];
    }
  }

  /**
   * Parse www HTML → list top-level post IDs.
   *
   * BUG-FIX: trước đây regex match mọi `/groups/<gid>/permalink/<pid>/` xuất hiện
   * trong toàn trang — kể cả permalink của comment/reply (vì mỗi comment có URL
   * permalink riêng). Hậu quả: bot duyệt cả reply và tự comment vào đó → spam
   * câu trả lời. Cách phân biệt: top-level post permalink thường nằm trong
   * FeedUnit_*, comment permalink nằm trong subtree có `data-pagelet*Comment*`
   * hoặc anchor có `aria-label` chứa "Bình luận". Ta scan ~600 char phía trước
   * anchor để xem anchor có nằm trong comment context không — nếu có thì bỏ qua.
   *
   * Implementation lives in module-level `extractPostIdsFromWwwFeed` so it can be
   * unit-tested without instantiating the service.
   */
  private parseWwwGroupFeed(html: string, groupId: string): GroupPost[] {
    return extractPostIdsFromWwwFeed(html, groupId);
  }

  /** Lấy tên group từ GraphQL — fallback `Group <id>` nếu query fail */
  private async getGroupName(service: SeedingSession, groupId: string): Promise<string> {
    try {
      const cookie = service.cookie;
      if (!cookie) return `Group ${groupId}`;
      const dataFB = service.dataFB;
      if (!dataFB || !dataFB.lsd) return `Group ${groupId}`;

      const variables = {
        id: groupId,
        scale: 1.5,
        __relay_internal__pv__GroupsCometMemberYouShouldVisit_relayprovider: false,
      };

      const { url, body, headers } = buildGraphQLRequest(dataFB, cookie, {
        friendlyName: FRIENDLY_GROUP_ROOT,
        docId: DOC_ID_GROUP_ROOT,
        variables,
        endpoint: '/webgraphql/query/',
      });

      const response = await axios.post(url, body, { headers, timeout: 15000, ...this.network(service) });
      const parsed = parseFBResponse(response.data);
      const name = parsed?.data?.group?.name
        || parsed?.data?.node?.name
        || parsed?.data?.viewer?.group?.name;
      return name || `Group ${groupId}`;
    } catch {
      return `Group ${groupId}`;
    }
  }

  /** Comment lên bài viết, qua browser của tài khoản. */
  private async commentOnPost(
    commenter: BrowserCommenter,
    post: GroupPost,
    text: string,
    imagePath?: string,
  ): Promise<{ success: boolean; error?: string }> {
    let absoluteImage: string | undefined;
    if (imagePath) {
      absoluteImage = this.resolveImage(imagePath);
      if (!fs.existsSync(absoluteImage)) return { success: false, error: 'Không tìm thấy ảnh đính kèm' };
      const imageError = await validateAutoCommentImageFile(absoluteImage, this.deps.imageDir());
      if (imageError) return { success: false, error: imageError };
    }
    const postUrl = buildGroupPostUrl(post.groupId, post.postId);
    const result = await commenter.comment({ postUrl, text, imagePath: absoluteImage });
    Logger.log(
      `[AutoComment.browser] post=${post.postId} image=${absoluteImage ? 'yes' : 'no'} ` +
      `ok=${result.success} commentId=${result.commentId || 'none'}${result.error ? ` error="${result.error}"` : ''}`
    );
    return result;
  }

  /** Kiểm tra đã comment bài này chưa.
   *  Trả về true nếu flow đã đăng được ít nhất 1 comment vào bài này trong 24h (kể cả khi mẫu khác lỗi).
   *  Bài không đăng được comment nào được thử lại ở lần chạy sau.
   */
  private async hasCommentedRecently(configId: string, postId: string): Promise<boolean> {
    try {
      const oneDayAgo = this.now() - 24 * 60 * 60 * 1000;
      const row = this.db.queryOne<any>(
        `SELECT id FROM fb_auto_comment_logs
         WHERE config_id = ? AND post_id = ? AND executed_at > ?
           AND (status = 'success' OR (comments IS NOT NULL AND comments NOT IN ('', '[]')))
         LIMIT 1`,
        [configId, postId, oneDayAgo]
      );
      return !!row;
    } catch {
      return false;
    }
  }

  /** Lưu log vào DB. jobId gắn row với job đang chạy (nullable cho legacy). */
  private saveLog(log: AutoCommentLog, jobId?: string): void {
    try {
      this.db.run(
        `INSERT INTO fb_auto_comment_logs
         (id, config_id, group_id, group_name, post_id, comments, status, error, executed_at, job_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [log.id, log.config_id, log.group_id, log.group_name, log.post_id,
         JSON.stringify(log.comments), log.status, log.error || '', log.executed_at,
         jobId || null]
      );
    } catch (err: any) {
      Logger.error(`[FacebookAutoCommentService] Error saving log: ${err.message}`);
    }
  }

  private resolveImage(filePath: string): string {
    return resolveAutoCommentImagePath(filePath, this.deps.imageDir());
  }

  /** Delay helper */
  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /** Lấy tất cả configs (back-compat — đã trả về enabled trước đây nên giữ nguyên). */
  getAllConfigs(): AutoCommentConfig[] {
    return this.getAllEnabledConfigs();
  }

  /** Every flow, enabled or not (the service API). The worker keeps using the enabled-only list. */
  getConfigs(): AutoCommentConfig[] {
    try {
      const rows = this.db.query<any>(`SELECT * FROM fb_auto_comment_configs ORDER BY created_at, id`) || [];
      return rows.map((row) => this.rowToConfig(row));
    } catch (err: any) {
      Logger.error(`[FacebookAutoCommentService] Error getting configs: ${err.message}`);
      return [];
    }
  }

  /** Lấy 1 config */
  getConfig(id: string): AutoCommentConfig | null {
    try {
      const row = this.db.queryOne<any>(
        `SELECT * FROM fb_auto_comment_configs WHERE id = ?`,
        [id]
      );
      if (!row) return null;
      return this.rowToConfig(row);
    } catch {
      return null;
    }
  }

  /** Lưu config mới */
  saveConfig(config: Partial<AutoCommentConfig>): string {
    const id = config.id || uuid();
    const now = this.now();
    const normalizedGroups = (config.group_ids || []).map(normalizeGroupId).filter((g: string) => g);

    // comment_count_per_post: explicit number → write through. undefined → NULL (= legacy
    //   "đăng tất cả mẫu", giữ tương thích với dữ liệu cũ).
    const perPostForDb =
      config.comment_count_per_post == null
        ? null
        : Math.max(1, Math.floor(config.comment_count_per_post));
    const pickModeForDb = config.comment_pick_mode === 'random' ? 'random' : 'sequential';
    const comments = config.comments || [];
    const attachments = normalizeCommentAttachments(config.comment_attachments, comments.length);
    const imageDir = this.deps.imageDir();
    if (attachments.some((item) => item && !isManagedAutoCommentImagePath(this.resolveImage(item.file_path), imageDir))) {
      throw new Error('Ảnh đính kèm không hợp lệ');
    }
    const targetUser = parseTargetUser(config.target_user);
    if (config.target_user && !targetUser) throw new Error('Link Facebook hoặc UID của người cần buff không hợp lệ');
    if (targetUser && config.enabled) {
      const clash = this.findBuffClash({ id, account_id: config.account_id || '', target_user: targetUser, group_ids: normalizedGroups });
      if (clash) throw new Error(clash.message);
    }
    const previousPaths = config.id ? this.getConfigImagePaths(config.id) : [];

    this.db.run(
      // An upsert, not REPLACE: replacing the row would cascade-delete the flow's jobs and logs.
      `INSERT INTO fb_auto_comment_configs
       (id, workspace_id, account_id, comments, group_ids,
        max_posts_per_run, schedule_minutes, enabled, created_at, updated_at, doc_id_create_comment,
        comment_count_per_post, comment_pick_mode, comment_attachments, target_user, target_max_age_days)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         workspace_id = excluded.workspace_id, account_id = excluded.account_id, comments = excluded.comments,
         group_ids = excluded.group_ids, max_posts_per_run = excluded.max_posts_per_run,
         schedule_minutes = excluded.schedule_minutes, enabled = excluded.enabled, updated_at = excluded.updated_at,
         doc_id_create_comment = excluded.doc_id_create_comment, comment_count_per_post = excluded.comment_count_per_post,
         comment_pick_mode = excluded.comment_pick_mode, comment_attachments = excluded.comment_attachments,
         target_name = CASE WHEN target_user = excluded.target_user THEN target_name ELSE '' END,
         target_user = excluded.target_user, target_max_age_days = excluded.target_max_age_days`,
      [id, config.workspace_id || '', config.account_id || '',
       JSON.stringify(comments),
       JSON.stringify(normalizedGroups),
       config.max_posts_per_run || 10,
       config.schedule_minutes || 60,
       config.enabled ? 1 : 0,
       config.created_at || now,
       now,
       config.doc_id_create_comment || null,
       perPostForDb,
       pickModeForDb,
       JSON.stringify(attachments),
       targetUser,
       normalizeMaxAgeDays(config.target_max_age_days)]
    );
    this.removeUnreferencedImages(previousPaths);

    // Refresh scheduler so new schedule_minutes takes effect.
    this.stop();
    this.start();

    return id;
  }

  /** Xóa config */
  deleteConfig(id: string): void {
    const previousPaths = this.getConfigImagePaths(id);
    this.db.run(`DELETE FROM fb_auto_comment_configs WHERE id = ?`, [id]);
    this.db.run(`DELETE FROM fb_auto_comment_logs WHERE config_id = ?`, [id]);
    // Jobs rows left in place for audit; FK CASCADE handles configs.
    this.removeUnreferencedImages(previousPaths);
  }

  private getConfigImagePaths(id: string): string[] {
    const row = this.db.queryOne<any>(
      `SELECT comment_attachments FROM fb_auto_comment_configs WHERE id = ?`,
      [id]
    );
    return listAttachmentPaths(row?.comment_attachments);
  }

  /** Chỉ xóa sau khi DB đã commit; ảnh còn được config khác tham chiếu thì giữ. Lỗi xóa = file mồ côi vô hại. */
  private removeUnreferencedImages(candidates: string[]): void {
    if (candidates.length === 0) return;
    const rows = this.db.query<any>(
      `SELECT comment_attachments FROM fb_auto_comment_configs`
    ) || [];
    const referenced = new Set(rows.flatMap((row) => listAttachmentPaths(row.comment_attachments)));
    const imageDir = this.deps.imageDir();
    for (const filePath of candidates) {
      if (referenced.has(filePath)) continue;
      const absolutePath = this.resolveImage(filePath);
      if (!isManagedAutoCommentImagePath(absolutePath, imageDir)) continue;
      fs.promises.unlink(absolutePath).catch(() => undefined);
    }
  }

  /** Lấy logs theo config (giữ API cũ). jobId = null → trả legacy bucket. */
  getLogs(configId: string, limit: number = 100): AutoCommentLog[] {
    try {
      const rows = this.db.query<any>(
        `SELECT * FROM fb_auto_comment_logs WHERE config_id = ? ORDER BY executed_at DESC LIMIT ?`,
        [configId, limit]
      ) || [];
      return rows.map(row => ({
        id: row.id,
        config_id: row.config_id,
        group_id: row.group_id,
        group_name: row.group_name,
        post_id: row.post_id,
        comments: JSON.parse(row.comments || '[]'),
        status: row.status,
        error: row.error,
        executed_at: row.executed_at,
        job_id: row.job_id,
      } as any));
    } catch {
      return [];
    }
  }

  /** Logs của một job cụ thể. */
  getLogsByJob(jobId: string, limit: number = 200): AutoCommentLog[] {
    try {
      const rows = this.db.query<any>(
        `SELECT * FROM fb_auto_comment_logs WHERE job_id = ? ORDER BY executed_at DESC LIMIT ?`,
        [jobId, limit]
      ) || [];
      return rows.map(row => ({
        id: row.id,
        config_id: row.config_id,
        group_id: row.group_id,
        group_name: row.group_name,
        post_id: row.post_id,
        comments: JSON.parse(row.comments || '[]'),
        status: row.status,
        error: row.error,
        executed_at: row.executed_at,
        job_id: row.job_id,
      } as any));
    } catch {
      return [];
    }
  }

  /** Legacy API for UI: chạy thủ công 1 config qua enqueueJob. */
  async runNow(configId: string): Promise<AutoCommentRunResult> {
    try {
      const jobId = await this.enqueueJob(configId, 'manual');
      // Wait for terminal state by polling DB.
      const deadline = Date.now() + 30 * 60_000;
      while (Date.now() < deadline) {
        const j = this.getJob(jobId);
        if (j && (j.status === 'success' || j.status === 'failed' || j.status === 'cancelled')) {
          return {
            success: j.status === 'success',
            commentsPosted: j.comments_posted || 0,
            postsTargeted: j.posts_targeted || 0,
            errors: j.status === 'success' ? [] : [j.error || 'Job failed'],
            logs: this.getLogsByJob(jobId),
          };
        }
        await new Promise(r => setTimeout(r, 1000));
      }
      return { success: false, commentsPosted: 0, postsTargeted: 0, errors: ['Timeout waiting for job'], logs: [] };
    } catch (err: any) {
      return { success: false, commentsPosted: 0, postsTargeted: 0, errors: [err.message], logs: [] };
    }
  }

  /** Verifies one seeding account's session (through the session provider) and reports its health. */
  async checkAccountSession(accountId: string): Promise<{ state: AccountSessionState; reason?: string }> {
    try {
      const result = await this.deps.sessions.check(accountId);
      this.safeEmit({ type: 'account-health', accountId, state: result.state, ...(result.reason ? { reason: result.reason } : {}) });
      return result;
    } catch (err: any) {
      return { state: 'unknown', reason: err.message };
    }
  }
}

/** A failed job's error line: each distinct error once, without the per-post prefix, capped for the DB. */
export function summarizeJobErrors(errors: string[]): string {
  const distinct = Array.from(new Set(errors.map((e) => e.replace(/^Post \d+,\s*/, '').trim()).filter(Boolean)));
  return (distinct.join(' · ') || 'Không rõ lỗi').slice(0, 500);
}

export function buildGroupPostUrl(groupId: string, postId: string): string {
  return `https://www.facebook.com/groups/${encodeURIComponent(groupId)}/permalink/${encodeURIComponent(postId)}/`;
}

export function getAutoCommentCandidateLimit(target: number): number {
  return Math.max(0, target) * 3;
}

export function hasReachedAutoCommentTarget(successfulPosts: number, target: number): boolean {
  return successfulPosts >= Math.max(0, target);
}

export interface GroupPost {
  postId: string;
  groupId: string;
  groupName: string;
  timestamp: number;
}

export type FacebookGroupFeedType = 'relevant' | 'recent_activity' | 'new_posts';

export function buildFacebookGroupFeedUrl(groupId: string, feedType: FacebookGroupFeedType): string {
  const root = `https://www.facebook.com/groups/${encodeURIComponent(groupId)}/`;
  if (feedType === 'recent_activity') return `${root}?sorting_setting=RECENT_ACTIVITY`;
  if (feedType === 'new_posts') return `${root}?sorting_setting=CHRONOLOGICAL`;
  return root;
}

export interface GroupPostVerification {
  accountId: string;
  groupId: string;
  fetchedAt: number;
  feedType: FacebookGroupFeedType;
  feedUrl: string;
  postCount: number;
  posts: Array<GroupPost & { url: string }>;
}

export function buildGroupPostVerification(input: {
  accountId: string;
  groupId: string;
  fetchedAt: number;
  feedType: FacebookGroupFeedType;
  feedUrl: string;
  posts: GroupPost[];
}): GroupPostVerification {
  return {
    accountId: input.accountId,
    groupId: input.groupId,
    fetchedAt: input.fetchedAt,
    feedType: input.feedType,
    feedUrl: input.feedUrl,
    postCount: input.posts.length,
    posts: input.posts.map((post) => ({
      ...post,
      url: buildGroupPostUrl(post.groupId, post.postId),
    })),
  };
}

export function normalizeScannedGroupPosts(items: any[], groupId: string, limit: number): GroupPost[] {
  return selectNewestGroupPosts(items.flatMap((item) => {
    const postId = String(item?.postId || '').trim();
    if (!/^\d+$/.test(postId)) return [];
    const raw = Number(item?.timestamp);
    const parsed = raw > 0 && raw < 10_000_000_000 ? raw * 1000 : raw;
    const timestamp = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    return [{ postId, groupId, groupName: '', timestamp }];
  }), limit);
}

/** Select N newest unique posts across all configured groups. */
export function selectNewestGroupPosts(posts: GroupPost[], limit: number): GroupPost[] {
  const newestById = new Map<string, GroupPost>();
  for (const post of posts) {
    const previous = newestById.get(post.postId);
    if (!previous || post.timestamp > previous.timestamp) newestById.set(post.postId, post);
  }
  // Facebook post ids grow with posting time, so the largest ids are the newest posts. Timestamps are
  // not used for ranking: the feed HTML often lacks them, and pinned/featured old posts sit at its top.
  return Array.from(newestById.values())
    .sort((a, b) => comparePostIdsDesc(a.postId, b.postId))
    .slice(0, Math.max(0, limit));
}

function comparePostIdsDesc(a: string, b: string): number {
  const numeric = /^\d+$/;
  if (numeric.test(a) && numeric.test(b)) {
    if (a.length !== b.length) return b.length - a.length;
    return a < b ? 1 : a > b ? -1 : 0;
  }
  return a < b ? 1 : a > b ? -1 : 0;
}

/**
 * Parse www HTML → list top-level post IDs. Module-level so it can be
 * unit-tested. See `parseWwwGroupFeed` for full comment.
 *
 * @internal exported for testability
 */
export function extractPostIdsFromWwwFeed(html: string, groupId: string): GroupPost[] {
  const posts: GroupPost[] = [];
  const seen = new Set<string>();

  const push = (postId: string, timestamp: number) => {
    if (seen.has(postId) || postId === groupId) return;
    seen.add(postId);
    posts.push({ postId, groupId, groupName: '', timestamp });
  };

  // Tìm kiếm "đang ở trong comment subtree" cho anchor tại vị trí idx.
  // Ý tưởng: tìm comment-marker gần nhất trước anchor, lùi về `<tag` mở chứa
  // marker đó, rồi đếm thẻ mở/đóng từ `<tag` đó tới anchor. Nếu depth > 0
  // → anchor vẫn nằm trong comment subtree → bỏ.
  const COMMENT_MARKER = /(?:data-pagelet="[^"]*[Cc]omment[^"]*"|aria-label="[^"]*[Bb]ình luận[^"]*"|aria-label="[^"]*[Cc]omment[^"]*"|data-testid="[^"]*[Cc]omment[^"]*")/g;
  const OPEN_TAG = /<(div|article|section|aside)\b[^>]*>/g;
  const CLOSE_TAG = /<\/(div|article|section|aside)>/g;

  const isInCommentContext = (idx: number): boolean => {
    // 1. Tìm comment-marker gần nhất trước anchor.
    COMMENT_MARKER.lastIndex = 0;
    let lastMarkerIdx = -1;
    let mk: RegExpExecArray | null;
    while ((mk = COMMENT_MARKER.exec(html)) !== null) {
      if (mk.index >= idx) break;
      lastMarkerIdx = mk.index;
    }
    if (lastMarkerIdx < 0) return false;

    // 2. Lùi từ marker về `<tag` mở gần nhất chứa nó. Đây là thẻ "gốc" của
    //    comment subtree. Nếu không tìm thấy (self-closing / marker ở thẻ khác),
    //    fallback về vị trí marker.
    OPEN_TAG.lastIndex = 0;
    let enclosingOpenIdx = -1;
    let openM: RegExpExecArray | null;
    while ((openM = OPEN_TAG.exec(html)) !== null) {
      if (openM.index >= lastMarkerIdx) break;
      enclosingOpenIdx = openM.index;
    }
    const startFrom = enclosingOpenIdx >= 0 ? enclosingOpenIdx : lastMarkerIdx;

    // 3. Đếm thẻ mở/đóng từ startFrom tới idx.
    let depth = 0;
    OPEN_TAG.lastIndex = startFrom;
    CLOSE_TAG.lastIndex = startFrom;
    openM = OPEN_TAG.exec(html);
    let closeM: RegExpExecArray | null = CLOSE_TAG.exec(html);
    while ((openM && openM.index < idx) || (closeM && closeM.index < idx)) {
      const nextOpen = openM ? openM.index : Infinity;
      const nextClose = closeM ? closeM.index : Infinity;
      if (nextOpen < nextClose) {
        depth++;
        openM = OPEN_TAG.exec(html);
      } else {
        depth--;
        if (depth <= 0) return false; // đã đóng subtree trước anchor
        closeM = CLOSE_TAG.exec(html);
      }
    }
    return depth > 0;
  };

  // Facebook embeds feed URLs both normally and JSON-escaped (`\/groups\/...`).
  // Only IDs coupled to this exact group URL are safe post IDs. Generic fields
  // such as actorID, fbid, post_id and id also describe users/tracking objects.
  // A group with a custom address links its posts by that name, not by its id.
  const groupPath = `(?:${groupLinkNames(html, groupId).map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`;
  const timestampPattern = /["'](?:creation_time|publish_time|created_time|creation_timestamp)["']\s*:\s*["']?(\d{10,13})/g;
  const directPatterns = [
    new RegExp(`(?:/|\\\\/)groups(?:/|\\\\/)${groupPath}(?:/|\\\\/)permalink(?:/|\\\\/)(\\d+)`, 'g'),
    new RegExp(`(?:/|\\\\/)groups(?:/|\\\\/)${groupPath}(?:/|\\\\/)posts(?:/|\\\\/)(\\d+)`, 'g'),
  ];
  const candidates: Array<{ postId: string; index: number }> = [];
  let m: RegExpExecArray | null;
  for (const re of directPatterns) {
    while ((m = re.exec(html)) !== null) {
      if (!isInCommentContext(m.index)) candidates.push({ postId: m[1], index: m.index });
    }
  }
  candidates.sort((a, b) => a.index - b.index);

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    // Bound metadata by adjacent post URLs, then use nearest publication field.
    // This prevents one story's timestamp from being reused by the next story.
    const start = Math.max(
      candidate.index - 2000,
      i > 0 ? Math.floor((candidates[i - 1].index + candidate.index) / 2) : 0,
    );
    const end = Math.min(
      candidate.index + 2000,
      i + 1 < candidates.length
        ? Math.floor((candidate.index + candidates[i + 1].index) / 2)
        : html.length,
    );
    const metadata = html.slice(start, end);
    const relativeIndex = candidate.index - start;
    timestampPattern.lastIndex = 0;
    let timestampMatch: RegExpExecArray | null;
    let nearest: { raw: string; distance: number } | null = null;
    while ((timestampMatch = timestampPattern.exec(metadata)) !== null) {
      const distance = Math.abs(timestampMatch.index - relativeIndex);
      if (!nearest || distance < nearest.distance) nearest = { raw: timestampMatch[1], distance };
    }
    const value = Number(nearest?.raw);
    const parsedTimestamp = nearest?.raw.length === 10 ? value * 1000 : value;
    const timestamp = Number.isSafeInteger(parsedTimestamp)
      && parsedTimestamp > 0
      && parsedTimestamp <= Date.now() + 24 * 60 * 60 * 1000
      ? parsedTimestamp
      : 0; // unknown: never invent one, it would make an old post look new
    push(candidate.postId, timestamp);
  }

  return posts;
}

/**
 * Chọn chỉ số mẫu để comment trên 1 bài.
 * - sequential: lấy liên tiếp từ `seqCursor`, dừng khi hết 1 vòng.
 * - random: shuffle lấy `perPost` mẫu không trùng; seed ổn định theo randomSeed.
 *
 * Không vượt quá `total`. Nếu `perPost >= total`, trả về tất cả (1 vòng).
 */
function pickCommentIndices(opts: {
  total: number;
  perPost: number;
  mode: 'random' | 'sequential';
  seqCursor: number;
  randomSeed: string;
}): number[] {
  const { total, perPost, mode, seqCursor } = opts;
  if (total <= 0 || perPost <= 0) return [];
  const want = Math.min(perPost, total);

  if (mode === 'random') {
    // Seedable shuffle (mulberry32) — đảm bảo mỗi post lấy cùng tập con
    // cho cùng seed; tránh kết quả khác nhau giữa các log của cùng job.
    let h = 1779033703 ^ opts.randomSeed.length;
    for (let i = 0; i < opts.randomSeed.length; i++) {
      h = Math.imul(h ^ opts.randomSeed.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    const rng = () => {
      h = (h + 0x6D2B79F5) | 0;
      let t = h;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const idxs = Array.from({ length: total }, (_, i) => i);
    for (let i = idxs.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [idxs[i], idxs[j]] = [idxs[j], idxs[i]];
    }
    return idxs.slice(0, want);
  }

  // sequential
  const out: number[] = [];
  for (let k = 0; k < want; k++) {
    out.push((seqCursor + k) % total);
  }
  return out;
}
