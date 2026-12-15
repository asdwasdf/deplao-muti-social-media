/**
 * BrowserDebugService.ts
 * The "open browser" actions of Auto Comment. Each account opens its own persistent profile through its proxy
 * (AccountBrowserService); this class keeps the old API and maps profile ids back to the ids the UI uses.
 */

import AccountBrowserService from './AccountBrowserService';

export function isFacebookContentUnavailable(text: string): boolean {
  return /Bạn hiện không xem được nội dung này|This content isn't available/i.test(text);
}

export function mergeUniqueHtmlSnapshots(snapshots: string[]): string {
  return Array.from(new Set(snapshots.filter(Boolean))).join('\n');
}

export function isFacebookGroupFeedGraphQLRequest(url: string, body: string): boolean {
  if (!url.includes('/api/graphql/')) return false;
  const name = new URLSearchParams(body).get('fb_api_req_friendly_name') || '';
  return name.startsWith('GroupsCometFeed');
}

export async function openFacebookTab(context: any, url: string): Promise<OpenBrowserResult> {
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.bringToFront();
  return { success: true, url: page.url() };
}

export interface OpenBrowserOptions {
  accountId: string;
  startUrl?: string;
  headless?: boolean;
  keepOpen?: boolean;
}

export interface OpenBrowserResult {
  success: boolean;
  url?: string;
  alreadyOpen?: boolean;
  error?: string;
}

export class BrowserDebugService {
  private static instance: BrowserDebugService;

  static getInstance(): BrowserDebugService {
    if (!BrowserDebugService.instance) {
      BrowserDebugService.instance = new BrowserDebugService();
    }
    return BrowserDebugService.instance;
  }

  async openTabWithCookie(accountId: string, url: string): Promise<OpenBrowserResult> {
    if (!accountId) return { success: false, error: 'accountId is required' };
    if (!/^https:\/\/(?:www\.)?facebook\.com\//i.test(url)) {
      return { success: false, error: 'Chỉ cho phép mở URL Facebook HTTPS' };
    }
    return AccountBrowserService.getInstance().open(accountId, { startUrl: url });
  }

  /** Opens (or focuses) the account's own browser profile. headless/keepOpen are kept for API compatibility. */
  async openWithCookie(opts: OpenBrowserOptions): Promise<OpenBrowserResult> {
    if (!opts.accountId) return { success: false, error: 'accountId is required' };
    return AccountBrowserService.getInstance().open(opts.accountId, { startUrl: opts.startUrl });
  }

  /** Close one account's browser, or all if accountId omitted. */
  async close(accountId?: string): Promise<void> {
    await AccountBrowserService.getInstance().close(accountId);
  }

  /** Open browsers, as the internal account ids the Auto Comment UI uses. */
  listOpen(): string[] {
    const db = require('../database/DatabaseService').default.getInstance();
    return AccountBrowserService.getInstance().listOpen()
      .map((facebookId) => db.getFBAccountByFacebookId(facebookId)?.id ?? facebookId)
      .sort();
  }
}

export default BrowserDebugService;
