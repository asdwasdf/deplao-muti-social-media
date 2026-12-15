import { isLoginComplete, isVerificationUrl } from '../services/facebook/browserLoginState';

describe('isLoginComplete', () => {
  test('cookies on a normal page mean the login is done', () => {
    expect(isLoginComplete('https://www.facebook.com/', true, true)).toBe(true);
    expect(isLoginComplete('https://m.facebook.com/home.php', true, true)).toBe(true);
  });

  test('cookies during a checkpoint or 2FA are not done yet: the window stays open', () => {
    for (const url of [
      'https://www.facebook.com/checkpoint/1501092823525282/?next=https%3A%2F%2Fwww.facebook.com%2F',
      'https://www.facebook.com/two_step_verification/two_factor/?encrypted_context=x',
      'https://www.facebook.com/auth_platform/codesubmit/?encrypted_context=x',
      'https://m.facebook.com/login/checkpoint/',
      'https://www.facebook.com/login/device-based/regular/login/',
      'https://www.facebook.com/recover/initiate/',
    ]) expect(isLoginComplete(url, true, true)).toBe(false);
  });

  test('missing cookies are never done', () => {
    expect(isLoginComplete('https://www.facebook.com/', true, false)).toBe(false);
  });
});

describe('isVerificationUrl', () => {
  test('flags checkpoint and 2FA pages', () => {
    expect(isVerificationUrl('https://www.facebook.com/checkpoint/123/')).toBe(true);
    expect(isVerificationUrl('https://www.facebook.com/two_step_verification/authentication/')).toBe(true);
    expect(isVerificationUrl('https://www.facebook.com/')).toBe(false);
  });
});
