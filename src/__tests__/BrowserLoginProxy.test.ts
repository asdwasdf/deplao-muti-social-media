import { resolveLoginProxy } from '../services/facebook/browserLoginProxy';

describe('resolveLoginProxy', () => {
  test('no proxy selected means direct connection', () => {
    expect(resolveLoginProxy(null, () => null)).toBeUndefined();
  });

  test('socks5 proxy becomes a Playwright proxy option', () => {
    const p = { id: 1, name: 'A', type: 'socks5', host: '1.2.3.4', port: 1080, username: 'u', password: 'p' };
    expect(resolveLoginProxy(1, () => p)).toEqual({ server: 'socks5://1.2.3.4:1080', username: 'u', password: 'p' });
  });

  test('empty credentials are dropped', () => {
    const p = { id: 2, name: 'B', type: 'http', host: 'h', port: 8080, username: '', password: null };
    expect(resolveLoginProxy(2, () => p)).toEqual({ server: 'http://h:8080', username: undefined, password: undefined });
  });

  test('socks4 proxy refuses instead of falling back to the real IP', () => {
    const p = { id: 3, name: 'Old', type: 'socks4', host: 'h', port: 1080 };
    expect(() => resolveLoginProxy(3, () => p)).toThrow(/SOCKS4/);
  });

  test('missing proxy refuses instead of falling back to the real IP', () => {
    expect(() => resolveLoginProxy(9, () => null)).toThrow(/Không tìm thấy proxy/);
  });

  test('lookup failure refuses instead of falling back to the real IP', () => {
    expect(() => resolveLoginProxy(9, () => { throw new Error('db closed'); })).toThrow(/db closed/);
  });
});
