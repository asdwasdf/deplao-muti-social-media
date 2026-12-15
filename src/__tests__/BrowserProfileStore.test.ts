import fs from 'fs';
import os from 'os';
import path from 'path';
import { cleanupLoginTempDirs, promoteLoginProfile } from '../services/facebook/browserProfile/profileStore';

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'prof-'));
const put = (dir: string, file: string, text: string) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

afterEach(() => jest.restoreAllMocks());

describe('promoteLoginProfile', () => {
  test('first login moves the temp profile to the account', () => {
    const root = tmpRoot();
    put(path.join(root, '_login-s'), 'Cookies', 'new');
    promoteLoginProfile(path.join(root, '_login-s'), path.join(root, '111'));
    expect(fs.readFileSync(path.join(root, '111', 'Cookies'), 'utf8')).toBe('new');
    expect(fs.existsSync(path.join(root, '_login-s'))).toBe(false);
  });

  test('re-login replaces the old profile and leaves no backup behind', () => {
    const root = tmpRoot();
    put(path.join(root, '111'), 'Cookies', 'old');
    put(path.join(root, '_login-s'), 'Cookies', 'new');
    promoteLoginProfile(path.join(root, '_login-s'), path.join(root, '111'), () => 5);
    expect(fs.readFileSync(path.join(root, '111', 'Cookies'), 'utf8')).toBe('new');
    expect(fs.readdirSync(root)).toEqual(['111']);
  });

  test('a failed move puts the old profile back', () => {
    const root = tmpRoot();
    put(path.join(root, '111'), 'Cookies', 'old');
    put(path.join(root, '_login-s'), 'Cookies', 'new');
    const real = fs.renameSync;
    let n = 0;
    jest.spyOn(fs, 'renameSync').mockImplementation((a: any, b: any) => {
      if (++n === 2) throw new Error('EBUSY');
      return real(a, b);
    });
    expect(() => promoteLoginProfile(path.join(root, '_login-s'), path.join(root, '111'), () => 5)).toThrow('EBUSY');
    expect(fs.readFileSync(path.join(root, '111', 'Cookies'), 'utf8')).toBe('old');
  });
});

describe('cleanupLoginTempDirs', () => {
  test('removes only abandoned login profiles', () => {
    const root = tmpRoot();
    put(path.join(root, '_login-a'), 'x', '1');
    put(path.join(root, '_login-b'), 'x', '1');
    put(path.join(root, '123456'), 'x', '1');
    expect(cleanupLoginTempDirs(root)).toBe(2);
    expect(fs.readdirSync(root)).toEqual(['123456']);
  });

  test('missing root is fine', () => {
    expect(cleanupLoginTempDirs(path.join(tmpRoot(), 'nope'))).toBe(0);
  });
});
