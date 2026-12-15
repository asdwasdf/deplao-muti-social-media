import fs from 'fs';
import path from 'path';
import { LOGIN_TEMP_PREFIX } from './profilePaths';

export function removeDirQuiet(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/**
 * Makes a finished login's profile the account's profile. A re-login replaces the old one, but the old one is only
 * deleted once the new one is in place; if the move fails, the old one is put back.
 */
export function promoteLoginProfile(tempDir: string, accountDir: string, now: () => number = Date.now): void {
  if (!fs.existsSync(accountDir)) {
    fs.mkdirSync(path.dirname(accountDir), { recursive: true });
    fs.renameSync(tempDir, accountDir);
    return;
  }
  const backup = `${accountDir}.old-${now()}`;
  fs.renameSync(accountDir, backup);
  try {
    fs.renameSync(tempDir, accountDir);
  } catch (err) {
    fs.renameSync(backup, accountDir);
    throw err;
  }
  removeDirQuiet(backup);
}

/** Deletes login profiles left by a login that never finished (app closed mid-login). */
export function cleanupLoginTempDirs(root: string): number {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return 0; }
  let removed = 0;
  for (const e of entries) {
    if (e.isDirectory() && e.name.startsWith(LOGIN_TEMP_PREFIX)) {
      removeDirQuiet(path.join(root, e.name));
      removed++;
    }
  }
  return removed;
}
