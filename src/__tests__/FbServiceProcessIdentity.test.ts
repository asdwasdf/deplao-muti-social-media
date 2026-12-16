import { spawn } from 'child_process';
import { commandLineMatches, isFbServiceProcess, parseProcCmdline } from '../../electron/fbservice/processIdentity';

const LINUX = { execPath: '/opt/Deplao/deplao', entryMarker: 'fbservice/main' };
const WIN = { execPath: 'C:\\Program Files\\Deplao\\Deplao.exe', entryMarker: 'fbservice/main' };
const MAC = { execPath: '/Applications/Deplao.app/Contents/MacOS/Deplao', entryMarker: 'fbservice/main' };

describe('parseProcCmdline', () => {
  it('splits NUL-separated argv and drops the trailing terminator', () => {
    const raw = Buffer.from('/opt/Deplao/deplao\0/opt/Deplao/resources/app.asar/dist-electron/src/fbservice/main.js\0');
    expect(parseProcCmdline(raw)).toEqual(['/opt/Deplao/deplao', '/opt/Deplao/resources/app.asar/dist-electron/src/fbservice/main.js']);
    expect(parseProcCmdline(Buffer.alloc(0))).toEqual([]);
  });
});

describe('commandLineMatches', () => {
  it('accepts the packaged service on Linux, macOS and Windows', () => {
    expect(commandLineMatches(['/opt/Deplao/deplao', '/opt/Deplao/resources/app.asar/dist-electron/src/fbservice/main.js'], LINUX)).toBe(true);
    expect(commandLineMatches('/Applications/Deplao.app/Contents/MacOS/Deplao /Applications/Deplao.app/Contents/Resources/app.asar/dist-electron/src/fbservice/main.js', MAC)).toBe(true);
    expect(commandLineMatches('"C:\\Program Files\\Deplao\\Deplao.exe" "C:\\Program Files\\Deplao\\resources\\app.asar\\dist-electron\\src\\fbservice\\main.js"', WIN)).toBe(true);
    expect(commandLineMatches('"c:\\program files\\deplao\\deplao.exe" C:\\x\\fbservice\\main.js', WIN)).toBe(true); // case-insensitive
  });
  it('accepts the dev / ts-node entry', () => {
    expect(commandLineMatches(['/repo/node_modules/electron/dist/electron', '-r', 'ts-node/register/transpile-only', 'src/fbservice/main.ts'], { execPath: '/repo/node_modules/electron/dist/electron', entryMarker: 'fbservice/main' })).toBe(true);
  });
  it('accepts the binary by basename when the path differs (e.g. a symlinked install)', () => {
    expect(commandLineMatches(['/usr/lib/deplao/deplao', '/usr/lib/deplao/resources/app.asar/dist-electron/src/fbservice/main.js'], LINUX)).toBe(true);
  });
  it('accepts the full exec path anywhere in the command line', () => {
    expect(commandLineMatches(['/usr/bin/env', '/opt/Deplao/deplao', '/x/fbservice/main.js'], LINUX)).toBe(true);
  });
  it('rejects anything else', () => {
    expect(commandLineMatches(['/opt/Deplao/deplao'], LINUX)).toBe(false); // the Deplao UI itself
    expect(commandLineMatches(['/usr/bin/node', '/x/fbservice/main.js'], LINUX)).toBe(false); // other binary
    expect(commandLineMatches(['/opt/Deplao/deplao', '/x/fbservice/main-old.js'], LINUX)).toBe(false);
    expect(commandLineMatches(['/opt/Deplao/deplao', '/x/notfbservice/main.js'], LINUX)).toBe(false);
    expect(commandLineMatches('', LINUX)).toBe(false);
    expect(commandLineMatches('"C:\\Windows\\notepad.exe" C:\\x\\fbservice\\main.js', WIN)).toBe(false);
  });
});

describe('isFbServiceProcess', () => {
  it('Linux: reads /proc/<pid>/cmdline', async () => {
    const files: string[] = [];
    const rt = { platform: 'linux' as const, readFile: async (f: string) => { files.push(f); return Buffer.from('/opt/Deplao/deplao\0/a/fbservice/main.js\0'); } };
    await expect(isFbServiceProcess(42, LINUX, rt)).resolves.toBe(true);
    expect(files).toEqual(['/proc/42/cmdline']);
    await expect(isFbServiceProcess(42, LINUX, { ...rt, readFile: async () => Buffer.from('/usr/sbin/sshd\0') })).resolves.toBe(false);
    await expect(isFbServiceProcess(42, LINUX, { ...rt, readFile: async () => Buffer.alloc(0) })).resolves.toBeNull();
    await expect(isFbServiceProcess(42, LINUX, { ...rt, readFile: async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } })).resolves.toBeNull();
  });
  it('macOS: ps without a shell; Windows: PowerShell with only the validated pid', async () => {
    const calls: any[] = [];
    const execFile = async (cmd: string, args: string[], opts: any) => { calls.push([cmd, args, opts.timeout]); return cmd === 'ps' ? `${MAC.execPath} /a/fbservice/main.js\n` : `"${WIN.execPath}" C:\\a\\fbservice\\main.js\r\n`; };
    await expect(isFbServiceProcess(7, MAC, { platform: 'darwin', execFile })).resolves.toBe(true);
    await expect(isFbServiceProcess(8, WIN, { platform: 'win32', execFile })).resolves.toBe(true);
    expect(calls[0]).toEqual(['ps', ['-p', '7', '-o', 'command='], 3000]);
    expect(calls[1]).toEqual(['powershell', ['-NoProfile', '-NonInteractive', '-Command', "(Get-CimInstance Win32_Process -Filter 'ProcessId=8').CommandLine"], 3000]);
    await expect(isFbServiceProcess(8, WIN, { platform: 'win32', execFile: async () => '\r\n' })).resolves.toBeNull();
    await expect(isFbServiceProcess(8, WIN, { platform: 'win32', execFile: async () => { throw new Error('ETIMEDOUT'); } })).resolves.toBeNull();
  });
  it('rejects a non-integer pid without running anything, and is bounded in time', async () => {
    const execFile = jest.fn(async () => '');
    for (const bad of [0, -1, 1.5, NaN, Number.MAX_VALUE]) await expect(isFbServiceProcess(bad, WIN, { platform: 'win32', execFile })).resolves.toBeNull();
    expect(execFile).not.toHaveBeenCalled();
    const t0 = Date.now();
    await expect(isFbServiceProcess(9, WIN, { platform: 'win32', timeoutMs: 50, execFile: () => new Promise<string>(() => {}) })).resolves.toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
    await expect(isFbServiceProcess(9, LINUX, { platform: 'freebsd' as any })).resolves.toBeNull();
  });
  (process.platform === 'linux' ? it : it.skip)('Linux: identifies a real process by its command line', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', '/tmp/x/fbservice/main.js'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      await expect(isFbServiceProcess(child.pid!, { execPath: process.execPath, entryMarker: 'fbservice/main' })).resolves.toBe(true);
      await expect(isFbServiceProcess(process.pid, { execPath: process.execPath, entryMarker: 'fbservice/main' })).resolves.toBe(false); // jest itself
    } finally {
      child.kill('SIGKILL');
    }
  });
});
