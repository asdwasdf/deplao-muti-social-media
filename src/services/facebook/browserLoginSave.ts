import type { BrowserLoginEvent } from './BrowserLoginService';

export type RendererLoginEvent =
  | Exclude<BrowserLoginEvent, { kind: 'success' }>
  | { kind: 'success'; facebookId: string; name: string };

type SaveResult = { success: boolean; facebookId?: string; name?: string; error?: string };

/**
 * Event sent to the login screen. A successful browser login is saved as an account here, in main: the cookie never
 * reaches the renderer, and a failed save turns into an error the screen shows.
 */
export async function toRendererLoginEvent(ev: BrowserLoginEvent, save: (cookie: string) => Promise<SaveResult>): Promise<RendererLoginEvent> {
  if (ev.kind !== 'success') return ev;
  try {
    const res = await save(ev.cookie);
    if (!res.success) return { kind: 'error', message: `Lưu tài khoản thất bại: ${res.error || 'không rõ lỗi'}` };
    return { kind: 'success', facebookId: res.facebookId || ev.facebookId, name: res.name || ev.name };
  } catch (err: any) {
    return { kind: 'error', message: `Lưu tài khoản thất bại: ${err?.message || String(err)}` };
  }
}
