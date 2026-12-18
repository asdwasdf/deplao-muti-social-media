/**
 * Rules of the background phone lookup jobs (CRM → Tra SĐT): number format, pacing and quotas. Pure, shared by the
 * main-process runner and the renderer.
 *
 * Zalo does not publish its phone-lookup quota; the app's own safe range is at most 30 numbers an hour and 100-200 a day
 * per account. A job therefore never looks up faster than one number every MIN_DELAY_SEC on an account.
 */

/** Minimum gap between two Zalo lookups on one account (≈ 30 an hour). */
export const MIN_DELAY_SEC = 120;
/** Default lookups per account per day. */
export const DEFAULT_DAILY_CAP = 100;
/** Consecutive Zalo errors after which an account sits out until the next day (most likely out of lookups). */
export const MAX_ACCOUNT_ERRORS = 3;
/** Lookups of one number that may fail before it is marked as an error. */
export const MAX_ITEM_ATTEMPTS = 3;

/** Any phone cell (text or the number Excel keeps without its leading 0) → `0xxxxxxxxx`, or null when it is not a Vietnamese mobile number. */
export function normalizeVnPhone(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  let digits = String(raw).trim().replace(/[\s.\-()]/g, '');
  if (!/^\+?\d+$/.test(digits)) return null;
  digits = digits.replace(/^\+/, '');
  if (digits.startsWith('84') && digits.length >= 11) digits = '0' + digits.slice(2);
  else if (!digits.startsWith('0') && digits.length === 9) digits = '0' + digits;
  return /^0\d{9,10}$/.test(digits) ? digits : null;
}

export function clampDelaySec(sec: unknown): number {
  const n = Math.floor(Number(sec));
  return Number.isFinite(n) && n > MIN_DELAY_SEC ? n : MIN_DELAY_SEC;
}

export function clampDailyCap(cap: unknown): number {
  const n = Math.floor(Number(cap));
  return Number.isFinite(n) && n >= 1 ? n : DEFAULT_DAILY_CAP;
}

/** When the account may look up again: the gap plus up to 50 % jitter, so several accounts do not fire together. */
export function nextLookupAt(now: number, delaySec: number, rand: number = Math.random()): number {
  return now + Math.round(clampDelaySec(delaySec) * 1000 * (1 + 0.5 * Math.min(1, Math.max(0, rand))));
}

/** Local calendar day, `YYYY-MM-DD`: the daily quota resets at local midnight. */
export function localDay(at: number | Date = Date.now()): string {
  const d = at instanceof Date ? at : new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function nextLocalMidnight(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

export interface AccountTurnState {
  connected: boolean;
  usedToday: number;
  dailyCap: number;
  /** Earliest time of the next lookup (0 = now) */
  nextAt: number;
  /** Sits out until this time after repeated errors (0 = not benched) */
  benchedUntil: number;
}

/** Whether this account may look up a number now. */
export function canLookupNow(s: AccountTurnState, now: number): boolean {
  return s.connected && s.usedToday < s.dailyCap && now >= s.nextAt && now >= s.benchedUntil;
}

export type PhoneLookupItemStatus = 'pending' | 'found' | 'saved' | 'not_found' | 'error' | 'invalid';
export type PhoneLookupJobStatus = 'active' | 'paused' | 'done';

export interface PhoneLookupItemRow {
  id: number;
  job_id: number;
  row_index: number;
  phone: string;
  row_json: string;
  status: PhoneLookupItemStatus;
  owner_zalo_id: string;
  uid: string;
  name: string;
  avatar: string;
  gender: number | null;
  birthday: string;
  error: string;
  attempts: number;
  looked_up_at: number;
}

export interface PhoneLookupJobSummary {
  id: number;
  name: string;
  accountIds: string[];
  dailyCap: number;
  delaySec: number;
  status: PhoneLookupJobStatus;
  createdAt: number;
  /** Unique valid numbers by status */
  counts: Record<PhoneLookupItemStatus, number>;
  rows: number;
}

export interface PhoneLookupAccountState {
  zaloId: string;
  usedToday: number;
  connected: boolean;
  /** Sits out until this time after repeated errors (0 = no) */
  benchedUntil: number;
  /** Earliest next lookup (0 = now) */
  nextAt: number;
}
