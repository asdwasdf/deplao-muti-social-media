import { autoCommentAxiosNetwork } from '../services/facebook/autoCommentNetwork';

describe('autoCommentAxiosNetwork', () => {
  test('account without a proxy goes direct', () => {
    expect(autoCommentAxiosNetwork(null, undefined)).toEqual({});
  });

  test('account with a working proxy sends every request through its agent', () => {
    const agent = { tag: 'agent' };
    expect(autoCommentAxiosNetwork(7, agent)).toEqual({ httpsAgent: agent, httpAgent: agent, proxy: false });
  });

  test('account whose proxy cannot be used refuses instead of using the real IP', () => {
    expect(() => autoCommentAxiosNetwork(7, undefined)).toThrow(/Proxy của tài khoản/);
  });
});
