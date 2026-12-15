import { sharedProxyCount, sharedProxyWarning } from '../ui/lib/accounts/sharedProxy';

const accounts = [
  { zalo_id: '1', channel: 'facebook', proxy_id: 1 },
  { zalo_id: '2', channel: 'facebook', proxy_id: 1 },
  { zalo_id: '3', channel: 'zalo', proxy_id: 1 },
  { zalo_id: '4', proxy_id: 2 },
  { zalo_id: '5', channel: 'facebook', proxy_id: null },
];

describe('sharedProxyCount', () => {
  test('no proxy is never shared', () => {
    expect(sharedProxyCount(accounts, null, 'facebook')).toBe(0);
  });

  test('counts only accounts of the same channel on that proxy', () => {
    expect(sharedProxyCount(accounts, 1, 'facebook')).toBe(2);
    expect(sharedProxyCount(accounts, 1, 'zalo')).toBe(1);
  });

  test('leaves out the account being edited', () => {
    expect(sharedProxyCount(accounts, 1, 'facebook', '1')).toBe(1);
  });

  test('accounts without a channel are Zalo', () => {
    expect(sharedProxyCount(accounts, 2, 'zalo')).toBe(1);
  });
});

describe('sharedProxyWarning', () => {
  test('Zalo warning names Zalo, not Facebook', () => {
    expect(sharedProxyWarning(1, 'zalo')).toBe('Proxy này đang được 1 tài khoản Zalo khác dùng. Zalo có thể liên kết các tài khoản dùng chung IP.');
  });

  test('names the count and channel, empty when not shared', () => {
    expect(sharedProxyWarning(0, 'facebook')).toBe('');
    expect(sharedProxyWarning(2, 'facebook')).toBe('Proxy này đang được 2 tài khoản Facebook khác dùng. Facebook có thể liên kết các tài khoản dùng chung IP.');
  });
});
