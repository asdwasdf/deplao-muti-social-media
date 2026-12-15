import { toRendererLoginEvent } from '../services/facebook/browserLoginSave';

describe('toRendererLoginEvent', () => {
  test('progress events pass through unchanged', async () => {
    const save = jest.fn();
    expect(await toRendererLoginEvent({ kind: 'waitingUser' }, save)).toEqual({ kind: 'waitingUser' });
    expect(save).not.toHaveBeenCalled();
  });

  test('success saves the account in main and never sends the cookie to the renderer', async () => {
    const save = jest.fn(async () => ({ success: true, facebookId: '615', name: 'An' }));
    const ev = await toRendererLoginEvent({ kind: 'success', facebookId: '615', name: '615', cookie: 'c_user=615; xs=1' }, save);
    expect(save).toHaveBeenCalledWith('c_user=615; xs=1');
    expect(ev).toEqual({ kind: 'success', facebookId: '615', name: 'An' });
    expect(JSON.stringify(ev)).not.toContain('xs=');
  });

  test('a failed save becomes an error event', async () => {
    const save = jest.fn(async () => ({ success: false, error: 'Phiên Facebook đã hết hạn.' }));
    expect(await toRendererLoginEvent({ kind: 'success', facebookId: '1', name: '1', cookie: 'c' }, save))
      .toEqual({ kind: 'error', message: 'Lưu tài khoản thất bại: Phiên Facebook đã hết hạn.' });
  });

  test('a throwing save becomes an error event', async () => {
    const save = jest.fn(async () => { throw new Error('db closed'); });
    expect(await toRendererLoginEvent({ kind: 'success', facebookId: '1', name: '1', cookie: 'c' }, save))
      .toEqual({ kind: 'error', message: 'Lưu tài khoản thất bại: db closed' });
  });
});
