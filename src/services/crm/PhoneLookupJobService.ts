import ConnectionManager from '../../utils/connection/ConnectionManager';
import WorkspaceManager from '../../utils/app/WorkspaceManager';
import DatabaseService from '../database/DatabaseService';
import EventBroadcaster from '../event/EventBroadcaster';
import Logger from '../../utils/Logger';
import { extractUserProfile } from '../../utils/zalo/profileUtils';
import {
  MAX_ACCOUNT_ERRORS, MAX_ITEM_ATTEMPTS, canLookupNow, clampDailyCap, clampDelaySec, localDay, nextLocalMidnight,
  nextLookupAt, normalizeVnPhone, type PhoneLookupItemStatus, type PhoneLookupJobStatus,
  type PhoneLookupItemRow, type PhoneLookupJobSummary, type PhoneLookupAccountState,
} from '../../shared/crm/phoneLookupRules';

export type { PhoneLookupItemRow, PhoneLookupJobSummary, PhoneLookupAccountState };

const TICK_MS = 10_000;
const ZALO_TIMEOUT_MS = 15_000;
/** Numbers settled from CRM (no Zalo lookup) in one turn of an account, so a big job does not block the loop. */
const MAX_CRM_HITS_PER_TURN = 200;

export interface PhoneLookupJobRow {
  id: number;
  name: string;
  account_ids: string;
  daily_cap: number;
  delay_sec: number;
  status: PhoneLookupJobStatus;
  headers: string;
  phone_col: number;
  created_at: number;
  updated_at: number;
}



export interface CreatePhoneLookupJob {
  name: string;
  accountIds: string[];
  dailyCap: number;
  delaySec: number;
  headers: string[];
  phoneCol: number;
  rows: unknown[][];
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} quá ${ms / 1000} giây không phản hồi`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function parseIds(json: string): string[] {
  try { const v = JSON.parse(json); return Array.isArray(v) ? v.map(String).filter(Boolean) : []; } catch { return []; }
}

function isEmployeeWorkspace(): boolean {
  try { return WorkspaceManager.getInstance().getActiveWorkspace()?.type === 'remote'; } catch { return false; }
}

/**
 * Runs the phone lookup jobs in the background: each chosen Zalo account takes the next number in turn, at most one every
 * `delay_sec` and `daily_cap` a day (counted with every other Zalo phone lookup of the account). A Zalo uid is only valid
 * for the account that looked it up, so a found person is saved in that account's CRM. Numbers already in the CRM of one
 * of the job's accounts are settled without a Zalo lookup.
 */
export default class PhoneLookupJobService {
  private static instance: PhoneLookupJobService;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Accounts in the middle of a lookup */
  private readonly busy = new Set<string>();
  /** `${jobId}|${phone}` being looked up */
  private readonly claimed = new Set<string>();
  private readonly nextAt = new Map<string, number>();
  private readonly benchedUntil = new Map<string, number>();
  private readonly errors = new Map<string, number>();

  public static getInstance(): PhoneLookupJobService {
    if (!PhoneLookupJobService.instance) PhoneLookupJobService.instance = new PhoneLookupJobService();
    return PhoneLookupJobService.instance;
  }

  private db(): DatabaseService { return DatabaseService.getInstance(); }

  // ─── Daily usage (shared with every other Zalo phone lookup) ────────────

  /** Counts one Zalo phone lookup of the account today. Never throws. */
  public static recordUsage(zaloId: string | null | undefined): void {
    if (!zaloId) return;
    try {
      DatabaseService.getInstance().run(
        `INSERT INTO crm_phone_lookup_usage (zalo_id, day, count) VALUES (?, ?, 1)
         ON CONFLICT(zalo_id, day) DO UPDATE SET count = count + 1`,
        [String(zaloId), localDay()],
      );
    } catch (err: any) {
      Logger.warn(`[PhoneLookup] recordUsage failed: ${err?.message || err}`);
    }
  }

  public static usageToday(zaloId: string): number {
    try {
      const row = DatabaseService.getInstance().queryOne<{ count: number }>(
        `SELECT count FROM crm_phone_lookup_usage WHERE zalo_id = ? AND day = ?`, [zaloId, localDay()],
      );
      return Number(row?.count) || 0;
    } catch { return 0; }
  }

  /** Today's state of each account for the UI: lookups used, whether it is connected and until when it sits out. */
  public accountStates(ids: string[]): PhoneLookupAccountState[] {
    return [...new Set(ids.map(String))].map(zaloId => ({
      zaloId,
      usedToday: PhoneLookupJobService.usageToday(zaloId),
      connected: !!ConnectionManager.getConnection(zaloId)?.api,
      benchedUntil: this.benchedUntil.get(zaloId) || 0,
      nextAt: this.nextAt.get(zaloId) || 0,
    }));
  }

  // ─── Jobs ───────────────────────────────────────────────────────────────

  public createJob(p: CreatePhoneLookupJob): number {
    const accountIds = [...new Set((p.accountIds || []).map(String).filter(Boolean))];
    if (accountIds.length === 0) throw new Error('Chọn ít nhất 1 tài khoản Zalo');
    const rows = Array.isArray(p.rows) ? p.rows : [];
    const phoneCol = Math.max(0, Math.floor(Number(p.phoneCol) || 0));
    const now = Date.now();
    const db = this.db();
    const id = db.transaction(() => {
      const jobId = db.runInsert(
        `INSERT INTO crm_phone_lookup_jobs (name, account_ids, daily_cap, delay_sec, status, headers, phone_col, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
        [String(p.name || '').trim() || `Tra SĐT ${new Date(now).toLocaleString('vi-VN')}`, JSON.stringify(accountIds),
          clampDailyCap(p.dailyCap), clampDelaySec(p.delaySec), JSON.stringify((p.headers || []).map(String)), phoneCol, now, now],
      );
      let valid = 0;
      rows.forEach((row, i) => {
        const cells = Array.isArray(row) ? row : [];
        const phone = normalizeVnPhone(cells[phoneCol]);
        if (phone) valid++;
        db.run(
          `INSERT INTO crm_phone_lookup_items (job_id, row_index, phone, row_json, status) VALUES (?, ?, ?, ?, ?)`,
          [jobId, i, phone || '', JSON.stringify(cells), phone ? 'pending' : 'invalid'],
        );
      });
      if (valid === 0) throw new Error('File không có số điện thoại hợp lệ nào');
      return jobId;
    });
    this.changed(id);
    this.kick();
    return id;
  }

  public listJobs(): PhoneLookupJobSummary[] {
    const db = this.db();
    const jobs = db.query<PhoneLookupJobRow>(`SELECT * FROM crm_phone_lookup_jobs ORDER BY id DESC`);
    // Counts per unique number: several rows of a file may hold the same number
    const counts = db.query<{ job_id: number; status: PhoneLookupItemStatus; n: number }>(
      `SELECT job_id, status, COUNT(DISTINCT CASE WHEN phone != '' THEN phone ELSE 'row:' || id END) AS n
       FROM crm_phone_lookup_items GROUP BY job_id, status`,
    );
    const rows = db.query<{ job_id: number; n: number }>(`SELECT job_id, COUNT(*) AS n FROM crm_phone_lookup_items GROUP BY job_id`);
    return jobs.map(j => {
      const c: Record<PhoneLookupItemStatus, number> = { pending: 0, found: 0, saved: 0, not_found: 0, error: 0, invalid: 0 };
      for (const r of counts) if (r.job_id === j.id && r.status in c) c[r.status] = Number(r.n) || 0;
      return {
        id: j.id, name: j.name, accountIds: parseIds(j.account_ids), dailyCap: j.daily_cap, delaySec: j.delay_sec,
        status: j.status, createdAt: j.created_at, counts: c, rows: Number(rows.find(r => r.job_id === j.id)?.n) || 0,
      };
    });
  }

  /** Everything the export needs: the original header, phone column and rows with their result. */
  public getJobExport(jobId: number): { headers: string[]; phoneCol: number; items: PhoneLookupItemRow[] } | null {
    const job = this.db().queryOne<PhoneLookupJobRow>(`SELECT * FROM crm_phone_lookup_jobs WHERE id = ?`, [jobId]);
    if (!job) return null;
    let headers: string[] = [];
    try { headers = JSON.parse(job.headers); } catch { headers = []; }
    const items = this.db().query<PhoneLookupItemRow>(`SELECT * FROM crm_phone_lookup_items WHERE job_id = ? ORDER BY row_index`, [jobId]);
    return { headers, phoneCol: job.phone_col, items };
  }

  public updateJob(jobId: number, p: { status?: PhoneLookupJobStatus; accountIds?: string[]; dailyCap?: number; delaySec?: number }): void {
    const job = this.db().queryOne<PhoneLookupJobRow>(`SELECT * FROM crm_phone_lookup_jobs WHERE id = ?`, [jobId]);
    if (!job) throw new Error('Không tìm thấy job tra SĐT');
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (p.status === 'active' || p.status === 'paused') { sets.push('status = ?'); vals.push(p.status); }
    if (p.accountIds) {
      const ids = [...new Set(p.accountIds.map(String).filter(Boolean))];
      if (ids.length === 0) throw new Error('Chọn ít nhất 1 tài khoản Zalo');
      sets.push('account_ids = ?'); vals.push(JSON.stringify(ids));
    }
    if (p.dailyCap !== undefined) { sets.push('daily_cap = ?'); vals.push(clampDailyCap(p.dailyCap)); }
    if (p.delaySec !== undefined) { sets.push('delay_sec = ?'); vals.push(clampDelaySec(p.delaySec)); }
    if (sets.length === 0) return;
    sets.push('updated_at = ?'); vals.push(Date.now());
    this.db().run(`UPDATE crm_phone_lookup_jobs SET ${sets.join(', ')} WHERE id = ?`, [...vals, jobId]);
    // Resuming a finished job with numbers back to pending (retry errors) makes it active again
    this.changed(jobId);
    this.kick();
  }

  /** Puts the numbers that failed back in the queue. */
  public retryErrors(jobId: number): number {
    const n = this.db().runChanges(
      `UPDATE crm_phone_lookup_items SET status = 'pending', attempts = 0, error = '' WHERE job_id = ? AND status = 'error'`, [jobId],
    );
    if (n > 0) this.db().run(`UPDATE crm_phone_lookup_jobs SET status = 'active', updated_at = ? WHERE id = ? AND status = 'done'`, [Date.now(), jobId]);
    this.changed(jobId);
    this.kick();
    return n;
  }

  public deleteJob(jobId: number): void {
    const db = this.db();
    db.transaction(() => {
      db.run(`DELETE FROM crm_phone_lookup_items WHERE job_id = ?`, [jobId]);
      db.run(`DELETE FROM crm_phone_lookup_jobs WHERE id = ?`, [jobId]);
    });
    this.changed(jobId);
  }

  // ─── Runner ─────────────────────────────────────────────────────────────

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.kick(), TICK_MS);
    this.timer.unref?.();
    this.kick();
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Gives every free account of every active job its turn. */
  public kick(): void {
    if (isEmployeeWorkspace()) return;
    let jobs: PhoneLookupJobRow[];
    try {
      jobs = this.db().query<PhoneLookupJobRow>(`SELECT * FROM crm_phone_lookup_jobs WHERE status = 'active' ORDER BY id`);
    } catch { return; }
    const now = Date.now();
    for (const job of jobs) {
      for (const acc of parseIds(job.account_ids)) {
        if (this.busy.has(acc)) continue;
        const ok = canLookupNow({
          connected: !!ConnectionManager.getConnection(acc)?.api,
          usedToday: PhoneLookupJobService.usageToday(acc),
          dailyCap: job.daily_cap,
          nextAt: this.nextAt.get(acc) || 0,
          benchedUntil: this.benchedUntil.get(acc) || 0,
        }, now);
        if (!ok) continue;
        this.busy.add(acc);
        this.turn(job, acc)
          .catch(err => Logger.error(`[PhoneLookup] job ${job.id} / ${acc}: ${err?.message || err}`))
          .finally(() => { this.busy.delete(acc); });
      }
    }
  }

  /** Next number of the job nobody is looking up, or null. */
  private nextPending(jobId: number): string | null {
    const rows = this.db().query<{ phone: string }>(
      `SELECT DISTINCT phone FROM crm_phone_lookup_items WHERE job_id = ? AND status = 'pending' AND phone != '' ORDER BY id LIMIT 50`, [jobId],
    );
    return rows.map(r => r.phone).find(p => !this.claimed.has(`${jobId}|${p}`)) ?? null;
  }

  private setResult(jobId: number, phone: string, fields: Partial<PhoneLookupItemRow>): void {
    const keys = Object.keys(fields) as (keyof PhoneLookupItemRow)[];
    this.db().run(
      `UPDATE crm_phone_lookup_items SET ${keys.map(k => `${k} = ?`).join(', ')}, looked_up_at = ? WHERE job_id = ? AND phone = ?`,
      [...keys.map(k => fields[k] ?? null), Date.now(), jobId, phone],
    );
  }

  /** The number is already a contact in the CRM of one of the job's accounts (whole-number match). */
  private crmHit(accounts: string[], phone: string): { owner: string; c: any } | null {
    for (const owner of accounts) {
      const c: any = this.db().searchContactByPhone(owner, phone);
      if (c?.contact_id && normalizeVnPhone(c.phone) === phone) return { owner, c };
    }
    return null;
  }

  private finishIfDone(jobId: number): void {
    const left = this.db().queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM crm_phone_lookup_items WHERE job_id = ? AND status = 'pending'`, [jobId],
    );
    if (Number(left?.n) === 0 && ![...this.claimed].some(k => k.startsWith(`${jobId}|`))) {
      this.db().run(`UPDATE crm_phone_lookup_jobs SET status = 'done', updated_at = ? WHERE id = ? AND status = 'active'`, [Date.now(), jobId]);
    }
  }

  /** One turn of an account: settle numbers already in CRM, then look up one number on Zalo. */
  private async turn(job: PhoneLookupJobRow, acc: string): Promise<void> {
    const accounts = parseIds(job.account_ids);
    let phone: string | null = null;
    for (let i = 0; i < MAX_CRM_HITS_PER_TURN; i++) {
      phone = this.nextPending(job.id);
      if (!phone) break;
      const hit = this.crmHit(accounts, phone);
      if (!hit) break;
      this.setResult(job.id, phone, {
        status: 'saved', owner_zalo_id: hit.owner, uid: String(hit.c.contact_id), name: hit.c.display_name || '',
        avatar: hit.c.avatar_url || '', gender: hit.c.gender ?? null, birthday: hit.c.birthday || '', error: '',
      });
      phone = null;
    }
    if (!phone) { this.finishIfDone(job.id); this.changed(job.id); return; }

    const key = `${job.id}|${phone}`;
    this.claimed.add(key);
    try {
      const api: any = ConnectionManager.getConnection(acc)?.api;
      if (!api) return;
      PhoneLookupJobService.recordUsage(acc);
      this.nextAt.set(acc, nextLookupAt(Date.now(), job.delay_sec));
      let user: any;
      try {
        user = await withTimeout(Promise.resolve(api.findUser(phone)), ZALO_TIMEOUT_MS, 'findUser');
      } catch (err: any) {
        const message = String(err?.message || err || 'Lỗi không rõ');
        const errs = (this.errors.get(acc) || 0) + 1;
        this.errors.set(acc, errs);
        if (errs >= MAX_ACCOUNT_ERRORS) {
          // Most likely out of lookups for today: this account sits out until tomorrow, the others go on
          this.benchedUntil.set(acc, nextLocalMidnight(Date.now()));
          this.errors.set(acc, 0);
          Logger.warn(`[PhoneLookup] ${acc}: ${errs} lỗi liên tiếp, tạm nghỉ tới ngày mai (${message})`);
        }
        const item = this.db().queryOne<{ attempts: number }>(
          `SELECT MAX(attempts) AS attempts FROM crm_phone_lookup_items WHERE job_id = ? AND phone = ?`, [job.id, phone],
        );
        const attempts = (Number(item?.attempts) || 0) + 1;
        this.setResult(job.id, phone, attempts >= MAX_ITEM_ATTEMPTS
          ? { status: 'error', attempts, error: message, owner_zalo_id: acc }
          : { attempts, error: message });
        return;
      }
      this.errors.set(acc, 0);
      if (!user?.uid) {
        this.setResult(job.id, phone, { status: 'not_found', owner_zalo_id: acc, error: '' });
        return;
      }
      const uid = String(user.uid);
      let profile: any = null;
      try {
        const info: any = await withTimeout(Promise.resolve(api.getUserInfo(uid)), ZALO_TIMEOUT_MS, 'getUserInfo');
        profile = info?.changed_profiles?.[uid] ?? info?.response?.changed_profiles?.[uid] ?? null;
      } catch { /* the profile is best-effort */ }
      const ex = profile ? extractUserProfile(profile) : null;
      const name = ex?.displayName || user.display_name || user.zalo_name || uid;
      const avatar = ex?.avatar || user.avatar || '';
      this.setResult(job.id, phone, {
        status: 'found', owner_zalo_id: acc, uid, name, avatar, gender: ex?.gender ?? null, birthday: ex?.birthday || '', error: '',
      });
      // The uid only means something to this account: the contact goes into this account's CRM
      this.db().updateContactProfile(acc, uid, name, avatar, phone, 'user', ex?.gender ?? null, ex?.birthday ?? null);
    } finally {
      this.claimed.delete(key);
      this.finishIfDone(job.id);
      this.changed(job.id);
    }
  }

  private changed(jobId: number): void {
    try { EventBroadcaster.emit('phoneLookup:changed', { jobId }); } catch { /* no window */ }
  }
}
