/** Pages where Facebook is still verifying the login: the session cookies already exist but the account is not usable yet. */
const IN_PROGRESS_PATH = /^\/(login|checkpoint|two_step_verification|two_factor|auth_platform|recover|confirmemail)(\/|\.php|$)/i;
const VERIFICATION_PATH = /^\/(checkpoint|login\/checkpoint|two_step_verification|two_factor|auth_platform)(\/|$)/i;

const pathOf = (url: string): string => {
  try { return new URL(url).pathname; } catch { return ''; }
};

export function isVerificationUrl(url: string): boolean {
  return VERIFICATION_PATH.test(pathOf(url));
}

/** Done only when both session cookies exist AND the page has left login / checkpoint / 2FA. */
export function isLoginComplete(url: string, hasUser: boolean, hasXs: boolean): boolean {
  return hasUser && hasXs && !!pathOf(url) && !IN_PROGRESS_PATH.test(pathOf(url));
}
