import path from 'path';

/** Prefix of the profile dir a browser login writes into before the account is known. */
export const LOGIN_TEMP_PREFIX = '_login-';

/** Written in a profile once it holds the account's session (seeded cookie or browser login), so the saved cookie is not re-injected over it. */
export const SESSION_MARKER = 'deplao-session';

/** Root of all Facebook browser profiles of a workspace: next to its DB and media folder. */
export function profilesRoot(mediaDir: string): string {
  return path.join(path.dirname(mediaDir), 'browser-profiles');
}

/** Profile dir of one account. Only a numeric Facebook id is accepted, so the path cannot leave the root. */
export function accountProfileDir(root: string, facebookId: string): string {
  if (!/^\d+$/.test(facebookId)) throw new Error(`Facebook id không hợp lệ cho profile: ${facebookId}`);
  return path.join(root, facebookId);
}

export function loginTempDir(root: string, sessionId: string): string {
  return path.join(root, `${LOGIN_TEMP_PREFIX}${sessionId}`);
}
