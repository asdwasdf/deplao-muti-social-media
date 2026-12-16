import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';

export interface FbServiceIdentity {
  /** The Deplao Electron binary (process.execPath). */
  execPath: string;
  /** Path fragment of the service entry, e.g. `fbservice/main` (matches main.js and main.ts). */
  entryMarker: string;
}

/** Upper bound of one identity check on every platform. */
export const IDENTITY_TIMEOUT_MS = 3000;

/** /proc/<pid>/cmdline: NUL-separated argv, usually NUL-terminated. */
export function parseProcCmdline(raw: Buffer | string): string[] {
  const s = typeof raw === 'string' ? raw : raw.toString('utf8');
  return s.split('\0').filter(a => a !== '');
}

const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase();

/** First argument of a flat command line (`"C:\x y\a.exe" b` or `/a/b c`). */
function firstToken(line: string): string {
  const t = line.trimStart();
  if (t.startsWith('"')) {
    const end = t.indexOf('"', 1);
    return end > 0 ? t.slice(1, end) : t.slice(1);
  }
  const m = /^\S+/.exec(t);
  return m ? m[0] : '';
}

/**
 * True if the command line runs the Deplao Electron binary (full path, or the same basename as argv[0]) AND names the
 * service entry (`<marker>`, `<marker>.js` or `<marker>.ts`, as a whole path component). Case- and slash-insensitive.
 */
export function commandLineMatches(cmdline: string | string[], expected: FbServiceIdentity): boolean {
  const args = Array.isArray(cmdline) ? cmdline : null;
  const flat = typeof cmdline === 'string' ? cmdline : '';
  const line = norm(args ? args.join(' ') : flat);
  if (!line.trim()) return false;
  const exe = norm(expected.execPath || '');
  const exeBase = exe ? path.posix.basename(exe) : '';
  const argv0 = norm(args ? (args[0] ?? '') : firstToken(flat));
  const hasExe = (!!exe && line.includes(exe)) || (!!exeBase && path.posix.basename(argv0) === exeBase);
  if (!hasExe) return false;
  const marker = norm(expected.entryMarker).replace(/^\/+/, '');
  if (!marker) return false;
  const esc = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[/\\s"'])${esc}(\\.js|\\.ts)?($|[\\s"'])`).test(line);
}

export interface IdentityRuntime {
  platform?: NodeJS.Platform;
  readFile?: (file: string) => Promise<Buffer>;
  execFile?: (cmd: string, args: string[], opts: { timeout: number; windowsHide: boolean }) => Promise<string>;
  timeoutMs?: number;
}

function execFileText(cmd: string, args: string[], opts: { timeout: number; windowsHide: boolean }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { ...opts, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

async function readCommandLine(pid: number, rt: Required<Omit<IdentityRuntime, 'timeoutMs'>>, timeoutMs: number): Promise<string | string[] | null> {
  if (rt.platform === 'linux') {
    const args = parseProcCmdline(await rt.readFile(`/proc/${pid}/cmdline`));
    return args.length ? args : null; // empty: zombie or kernel thread, cannot tell
  }
  if (rt.platform === 'darwin') {
    const out = (await rt.execFile('ps', ['-p', String(pid), '-o', 'command='], { timeout: timeoutMs, windowsHide: true })).trim();
    return out || null;
  }
  if (rt.platform === 'win32') {
    // pid is a validated positive integer; nothing else is interpolated
    const out = (await rt.execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`],
      { timeout: timeoutMs, windowsHide: true },
    )).trim();
    return out || null; // empty: no such process, or another user's process we may not read
  }
  return null;
}

/**
 * Whether `pid` is a Deplao FB Service process: true / false when its command line could be read, null when it could
 * not (gone, access denied, unsupported platform, timeout). Bounded by `timeoutMs` (≤ 3 s); never throws.
 */
export async function isFbServiceProcess(pid: number, expected: FbServiceIdentity, runtime: IdentityRuntime = {}): Promise<boolean | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const timeoutMs = Math.min(runtime.timeoutMs ?? IDENTITY_TIMEOUT_MS, IDENTITY_TIMEOUT_MS);
  const rt = {
    platform: runtime.platform ?? process.platform,
    readFile: runtime.readFile ?? ((f: string) => fs.promises.readFile(f)),
    execFile: runtime.execFile ?? execFileText,
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    const cmdline = await Promise.race([
      readCommandLine(pid, rt, timeoutMs).catch(() => null), // a late rejection must not go unhandled
      new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); }),
    ]);
    if (cmdline === null) return null;
    return commandLineMatches(cmdline, expected);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
