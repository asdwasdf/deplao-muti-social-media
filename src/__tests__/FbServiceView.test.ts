import {
  STOPPED_HINT,
  batchTotals,
  canAct,
  eventRefreshTargets,
  flowQuotaLine,
  flowsNeedingAccount,
  formatAgo,
  healthBadge,
  initials,
  isSameProxy,
  parseLimitInput,
  proxyTestBadge,
  statusBadge,
  validateProxyForm,
} from '../ui/features/fbservice/fbServiceHelpers';

const at = (h: number, m = 0) => new Date(2026, 11, 16, h, m).getTime();

describe('statusBadge', () => {
  it.each([
    [{ state: 'running' }, 'Đang chạy', 'green'],
    [{ state: 'starting' }, 'Đang khởi động', 'amber'],
    [{ state: 'unresponsive' }, 'Không phản hồi', 'red'],
    [{ state: 'stopped' }, 'Đã dừng', 'gray'],
    [{ state: 'running', restartPending: true }, 'Chờ khởi động lại', 'amber'],
  ] as const)('%j → %s / %s', (s, label, tone) => {
    expect(statusBadge(s as any)).toEqual({ label, tone });
  });

  it('a stopped service is reported as stopped even with a stale restart flag', () => {
    expect(statusBadge({ state: 'stopped', restartPending: true })).toEqual({ label: 'Đã dừng', tone: 'gray' });
  });
});

describe('healthBadge', () => {
  it.each([
    ['verified', 'Khỏe', 'green'],
    ['expired', 'Hết hạn', 'red'],
    ['cookie_missing', 'Chưa đăng nhập', 'amber'],
    ['unknown', 'Chưa kiểm tra', 'gray'],
  ] as const)('%s → %s', (h, label, tone) => {
    expect(healthBadge(h)).toEqual({ label, tone });
  });
});

describe('flowsNeedingAccount', () => {
  const flows = [
    { id: 'a', account_id: '' },
    { id: 'b', account_id: 'acc-1' },
    { id: 'c', account_id: '' },
  ];

  it('returns the flows that have no seeding account', () => {
    expect(flowsNeedingAccount(flows).map((f) => f.id)).toEqual(['a', 'c']);
  });

  it('with the account list, also returns flows whose account no longer exists', () => {
    expect(flowsNeedingAccount(flows, [{ id: 'acc-2' }]).map((f) => f.id)).toEqual(['a', 'b', 'c']);
    expect(flowsNeedingAccount(flows, [{ id: 'acc-1' }]).map((f) => f.id)).toEqual(['a', 'c']);
  });
});

describe('eventRefreshTargets', () => {
  it('a manager status refreshes the status, and everything when it turns running', () => {
    expect(eventRefreshTargets({ channel: 'status', payload: { state: 'stopped' } })).toEqual(['status']);
    expect(eventRefreshTargets({ channel: 'status', payload: { state: 'running', version: '1' } }))
      .toEqual(['status', 'accounts', 'proxies', 'flows']);
  });

  it('service change notices refresh what changed', () => {
    expect(eventRefreshTargets({ channel: 'status', payload: { type: 'accounts-changed' } })).toEqual(['accounts']);
    expect(eventRefreshTargets({ channel: 'status', payload: { type: 'account-health' } })).toEqual(['accounts']);
    expect(eventRefreshTargets({ channel: 'status', payload: { type: 'proxies-changed' } })).toEqual(['proxies']);
  });

  it('login events refresh accounts; auto-comment events refresh quotas', () => {
    expect(eventRefreshTargets({ channel: 'login', payload: { attemptId: 'x', event: { kind: 'success' } } })).toEqual(['accounts']);
    expect(eventRefreshTargets({ channel: 'autoComment', payload: { type: 'job' } })).toEqual(['quotas']);
  });
});

describe('proxyTestBadge', () => {
  it('shows untested, working with latency, and connection error', () => {
    expect(proxyTestBadge(undefined)).toEqual({ label: 'Chưa kiểm tra', tone: 'gray' });
    expect(proxyTestBadge({ ok: true, ms: 182 })).toEqual({ label: 'Hoạt động 182ms', tone: 'green' });
    expect(proxyTestBadge({ ok: false, error: 'timeout' })).toEqual({ label: 'Lỗi kết nối', tone: 'red', title: 'timeout' });
  });
});

describe('isSameProxy', () => {
  it('matches on host, port and type', () => {
    const a = { host: '1.2.3.4', port: 8080, type: 'http' as const };
    expect(isSameProxy(a, { host: '1.2.3.4', port: 8080, type: 'http' })).toBe(true);
    expect(isSameProxy(a, { host: '1.2.3.4', port: 8080, type: 'socks5' })).toBe(false);
    expect(isSameProxy(a, { host: '1.2.3.4', port: 8081, type: 'http' })).toBe(false);
  });
});

describe('parseLimitInput', () => {
  it('accepts integers: batchHours 1–24, batchLimit ≥ 0', () => {
    expect(parseLimitInput('20', '5')).toEqual({ ok: true, limits: { batchLimit: 20, batchHours: 5 } });
    expect(parseLimitInput('0', '24')).toEqual({ ok: true, limits: { batchLimit: 0, batchHours: 24 } });
  });

  it('rejects out-of-range or non-integer values', () => {
    expect(parseLimitInput('20', '0').ok).toBe(false);
    expect(parseLimitInput('20', '25').ok).toBe(false);
    expect(parseLimitInput('-1', '5').ok).toBe(false);
    expect(parseLimitInput('2.5', '5').ok).toBe(false);
    expect(parseLimitInput('', '5').ok).toBe(false);
  });
});

describe('validateProxyForm', () => {
  it('needs a host and a port 1–65535', () => {
    expect(validateProxyForm({ host: '1.2.3.4', port: '8080' })).toEqual({});
    expect(validateProxyForm({ host: ' ', port: '8080' }).host).toBeTruthy();
    expect(validateProxyForm({ host: 'h', port: '0' }).port).toBeTruthy();
    expect(validateProxyForm({ host: 'h', port: '70000' }).port).toBeTruthy();
  });
});

describe('batchTotals', () => {
  it('sums the current batch usage and limits of all seeding accounts', () => {
    const q = (used: number, limit: number) => ({
      limits: { batchLimit: limit, batchHours: 5 }, batchUsed: used, batchRemaining: limit - used,
      batchStart: 0, batchEnd: 0, remaining: limit - used,
    });
    expect(batchTotals({ a: q(12, 20), b: q(3, 10) })).toEqual({ used: 15, limit: 30 });
    expect(batchTotals({})).toEqual({ used: 0, limit: 0 });
  });
});

describe('flowQuotaLine', () => {
  it('reads "Đợt này X/Y · đợt sau lúc HH:MM"', () => {
    const q = {
      limits: { batchLimit: 20, batchHours: 5 }, batchUsed: 12, batchRemaining: 8,
      batchStart: at(10), batchEnd: at(15), remaining: 8,
    };
    expect(flowQuotaLine(q)).toBe('Đợt này 12/20 · đợt sau lúc 15:00');
  });
});

describe('formatAgo', () => {
  const now = at(12);
  it('reads relative time in Vietnamese', () => {
    expect(formatAgo(undefined, now)).toBe('—');
    expect(formatAgo(now - 20_000, now)).toBe('Vừa xong');
    expect(formatAgo(now - 5 * 60_000, now)).toBe('5 phút trước');
    expect(formatAgo(now - 2 * 3600_000, now)).toBe('2 giờ trước');
    expect(formatAgo(now - 3 * 86400_000, now)).toBe('3 ngày trước');
  });
});

describe('initials', () => {
  it('takes the first letters of the first and last words', () => {
    expect(initials('Trần Nam')).toBe('TN');
    expect(initials('Lan')).toBe('L');
    expect(initials('  ')).toBe('?');
  });
});

describe('canAct', () => {
  it('allows service actions only while the service is running (each call would start a stopped service)', () => {
    expect(canAct({ state: 'running' })).toBe(true);
    expect(canAct({ state: 'running', restartPending: true })).toBe(true);
    expect(canAct({ state: 'starting' })).toBe(false);
    expect(canAct({ state: 'stopped' })).toBe(false);
    expect(canAct({ state: 'unresponsive' })).toBe(false);
    expect(STOPPED_HINT).toBe('FB Service đang dừng');
  });
});
