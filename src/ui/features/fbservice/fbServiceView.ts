/** Display helpers for the FB Service screens (pure, no React, no IPC). */
import type { AutoCommentLimitsDto, FbServiceEventDto, FbServiceStatusDto, SeedingAccountDto, ServiceProxyDto } from '@/lib/ipc';
import { formatHHMM, type AutoCommentQuotaView } from '../autocomment/limitView';

export type Tone = 'green' | 'amber' | 'red' | 'gray';
export interface ToneLabel { label: string; tone: Tone; title?: string }

export type AccountHealth = SeedingAccountDto['health'];

/** Auto-comment flow as the service returns it (getConfigs returns enabled and disabled flows, Ruling R8). */
export interface AutoCommentConfig {
  id: string;
  account_id: string;
  comments: string[];
  group_ids: string[];
  max_posts_per_run: number;
  schedule_minutes: number;
  enabled: boolean;
  doc_id_create_comment?: string | null;
  comment_count_per_post?: number;
  comment_pick_mode?: 'random' | 'sequential';
  comment_attachments?: Array<{ file_path: string } | null>;
  /** "Buff 1 người": the person's UID or profile name; empty for flows on anyone's new posts. */
  target_user?: string;
  /** With target_user: how old a post may be, in days. */
  target_max_age_days?: number;
  /** Display name of target_user, read from their posts. Set by the service, never from the form. */
  target_name?: string;
}

export function statusBadge(s: FbServiceStatusDto): ToneLabel {
  if (s.state === 'running' && s.restartPending) return { label: 'Chờ khởi động lại', tone: 'amber' };
  switch (s.state) {
    case 'running': return { label: 'Đang chạy', tone: 'green' };
    case 'starting': return { label: 'Đang khởi động', tone: 'amber' };
    case 'unresponsive': return { label: 'Không phản hồi', tone: 'red' };
    case 'stopped':
    default: return { label: 'Đã dừng', tone: 'gray' };
  }
}

/** Hint on controls that are disabled because the service is not running. */
export const STOPPED_HINT = 'FB Service đang dừng';

/**
 * Whether the screens may call the service. Every `ipc.fbService.*` / `ipc.autoComment.*` call goes through Deplao's
 * `ensureRunning`, which starts a stopped service, so actions are only offered while it is running.
 */
export function canAct(s: FbServiceStatusDto): boolean {
  return s.state === 'running';
}

export function healthBadge(h: AccountHealth): ToneLabel {
  switch (h) {
    case 'verified': return { label: 'Khỏe', tone: 'green' };
    case 'expired': return { label: 'Hết hạn', tone: 'red' };
    case 'cookie_missing': return { label: 'Chưa đăng nhập', tone: 'amber' };
    case 'unknown':
    default: return { label: 'Chưa kiểm tra', tone: 'gray' };
  }
}

/**
 * Flows that cannot run because they have no seeding account (`account_id === ''`, e.g. imported legacy flows).
 * With `accounts`, flows whose account is no longer in the list count too.
 */
export function flowsNeedingAccount<T extends { account_id: string }>(configs: T[], accounts?: Array<{ id: string }>): T[] {
  if (!accounts) return configs.filter((c) => c.account_id === '');
  const ids = new Set(accounts.map((a) => a.id));
  return configs.filter((c) => c.account_id === '' || !ids.has(c.account_id));
}

export type RefreshTarget = 'status' | 'accounts' | 'proxies' | 'flows' | 'quotas';

/**
 * What to reload after an `fbService:event` (auto-comment job events change the per-nick batch usage). Channel 'status' carries either the manager's status
 * (`{ state, … }`) or a service change notice (`{ type: 'accounts-changed' | 'proxies-changed' | 'account-health' }`).
 */
export function eventRefreshTargets(e: FbServiceEventDto): RefreshTarget[] {
  const p = e.payload || {};
  if (e.channel === 'login') return ['accounts'];
  if (e.channel === 'autoComment') return ['quotas'];
  if (typeof p.state === 'string') return p.state === 'running' ? ['status', 'accounts', 'proxies', 'flows'] : ['status'];
  if (p.type === 'accounts-changed' || p.type === 'account-health') return ['accounts'];
  if (p.type === 'proxies-changed') return ['proxies'];
  return [];
}

export interface ProxyTestResult { ok: boolean; ms?: number; error?: string }

export function proxyTestBadge(r: ProxyTestResult | undefined): ToneLabel {
  if (!r) return { label: 'Chưa kiểm tra', tone: 'gray' };
  if (r.ok) return { label: `Hoạt động ${r.ms ?? 0}ms`, tone: 'green' };
  return { label: 'Lỗi kết nối', tone: 'red', title: r.error };
}

export function isSameProxy(
  a: Pick<ServiceProxyDto, 'host' | 'port' | 'type'>,
  b: Pick<ServiceProxyDto, 'host' | 'port' | 'type'>,
): boolean {
  return a.host.trim().toLowerCase() === b.host.trim().toLowerCase() && Number(a.port) === Number(b.port) && a.type === b.type;
}

const INT = /^\d+$/;

/** Per-nick limit editor: `[batchLimit] comment mỗi [batchHours] tiếng`. */
export function parseLimitInput(batchLimit: string, batchHours: string): { ok: true; limits: AutoCommentLimitsDto } | { ok: false; error: string } {
  const l = batchLimit.trim();
  const h = batchHours.trim();
  if (!INT.test(h) || Number(h) < 1 || Number(h) > 24) return { ok: false, error: 'Số tiếng mỗi đợt phải từ 1 đến 24' };
  if (!INT.test(l)) return { ok: false, error: 'Số comment mỗi đợt phải là số nguyên ≥ 0' };
  return { ok: true, limits: { batchLimit: Number(l), batchHours: Number(h) } };
}

export function validateProxyForm(f: { host: string; port: string }): { host?: string; port?: string } {
  const errors: { host?: string; port?: string } = {};
  if (!f.host.trim()) errors.host = 'Nhập địa chỉ proxy';
  const port = f.port.trim();
  if (!INT.test(port) || Number(port) < 1 || Number(port) > 65535) errors.port = 'Cổng từ 1 đến 65535';
  return errors;
}

export function batchTotals(quotas: Record<string, AutoCommentQuotaView | undefined>): { used: number; limit: number } {
  let used = 0;
  let limit = 0;
  for (const q of Object.values(quotas)) {
    if (!q) continue;
    used += q.batchUsed;
    limit += q.limits.batchLimit;
  }
  return { used, limit };
}

export function flowQuotaLine(q: AutoCommentQuotaView): string {
  return `Đợt này ${q.batchUsed}/${q.limits.batchLimit} · đợt sau lúc ${formatHHMM(q.batchEnd, q.batchStart)}`;
}

export function formatAgo(ts: number | undefined, now: number): string {
  if (!ts) return '—';
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return 'Vừa xong';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} phút trước`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} giờ trước`;
  return `${Math.floor(h / 24)} ngày trước`;
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  const first = words[0][0];
  const last = words.length > 1 ? words[words.length - 1][0] : '';
  return (first + last).toUpperCase();
}

/** Badge variant of the UI kit for a tone. */
export function toneVariant(t: Tone): 'success' | 'warning' | 'destructive' | 'default' {
  return t === 'green' ? 'success' : t === 'amber' ? 'warning' : t === 'red' ? 'destructive' : 'default';
}

/** Short label of a proxy for pickers: `name · host:port`. */
export function proxyLabel(p: Pick<ServiceProxyDto, 'name' | 'host' | 'port'>): string {
  const addr = `${p.host}:${p.port}`;
  return p.name ? `${p.name} · ${addr}` : addr;
}

export type JobStatus = 'pending' | 'running' | 'success' | 'failed' | 'cancelled';

export function jobBadge(s: JobStatus): ToneLabel {
  switch (s) {
    case 'running': return { label: 'Đang chạy', tone: 'amber' };
    case 'pending': return { label: 'Đang chờ', tone: 'gray' };
    case 'success': return { label: 'Thành công', tone: 'green' };
    case 'failed': return { label: 'Lỗi', tone: 'red' };
    case 'cancelled':
    default: return { label: 'Đã hủy', tone: 'gray' };
  }
}

/** Text of the pending "Thêm nick" state for a login event kind (BrowserLoginEvent). */
export function loginStageText(kind: string): string {
  switch (kind) {
    case 'opening': return 'Đang mở cửa sổ đăng nhập…';
    case 'navigating': return 'Đang mở Facebook…';
    case 'waitingUser': return 'Đăng nhập Facebook trong cửa sổ vừa mở';
    case 'captchaDetected': return 'Facebook yêu cầu xác minh captcha trong cửa sổ đăng nhập';
    case 'twofaRequired': return 'Nhập mã xác thực 2 lớp trong cửa sổ đăng nhập';
    case 'verifying': return 'Đang kiểm tra phiên đăng nhập…';
    default: return 'Đang chờ đăng nhập…';
  }
}

/** Flows have no name: they are called "Flow N" by their position in the service list (same in every tab). */
export function flowName(flows: Array<{ id: string }>, id: string): string {
  const i = flows.findIndex((f) => f.id === id);
  return i >= 0 ? `Flow ${i + 1}` : 'Flow đã xóa';
}
