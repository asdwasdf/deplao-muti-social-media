jest.mock('../services/facebook/accountDevice', () => ({
  fbDeviceHeaders: () => ({ 'user-agent': 'UA-LINUX', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Linux"' }),
  fbUserAgent: () => 'UA-LINUX',
}));
import { buildHeaders } from '../services/facebook/FacebookUtils';
import { fbHeaders } from '../services/facebook/FacebookSession';

const lowerKeys = (h: Record<string, string>) => Object.keys(h).map((k) => k.toLowerCase());

test.each([
  ['buildHeaders', () => buildHeaders('c_user=1; xs=2')],
  ['fbHeaders', () => fbHeaders('c_user=1; xs=2')],
])('%s sends the account device once, never the old Windows identity', (_n, make) => {
  const h = make();
  const keys = lowerKeys(h);
  expect(keys.filter((k) => k === 'user-agent')).toHaveLength(1);
  expect(keys.filter((k) => k === 'sec-ch-ua-platform')).toHaveLength(1);
  expect(JSON.stringify(h)).not.toContain('Windows');
  expect(h['user-agent']).toBe('UA-LINUX');
});
