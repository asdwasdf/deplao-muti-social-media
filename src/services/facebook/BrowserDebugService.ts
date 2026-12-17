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

/** Distinct post IDs linked from a group's feed markup: a cheap "have we scrolled enough" check, not the parser. */
export function countGroupPostLinks(html: string, groupId: string): number {
  const gid = String(groupId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:/|\\\\/)groups(?:/|\\\\/)${gid}(?:/|\\\\/)(?:posts|permalink)(?:/|\\\\/)(\\d+)`, 'g');
  const ids = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) ids.add(m[1]);
  return ids.size;
}

export interface RenderedFeedResult {
  success: boolean;
  /** Page snapshots and group-feed GraphQL responses, merged. */
  html?: string;
  url?: string;
  feedReady?: boolean;
  scrolls?: number;
  error?: string;
}

export interface RenderFeedOptions {
  maxScrolls?: number;
  scrollDelayMs?: number;
  stableScrolls?: number;
  /** Stop scrolling once this returns true for the collected markup. */
  isEnough?: (html: string) => boolean;
  /** Collect every GraphQL answer, not only the group feed's (other pages use other query names). */
  allGraphql?: boolean;
}

/**
 * Loads a group feed in the account's own browser profile (its proxy and device, a tab of the open
 * window or a headless run of that profile) and scrolls it, so posts past the first server-rendered
 * few get loaded. Collects page snapshots plus the feed's GraphQL pagination responses.
 */
export async function renderGroupFeed(browser: AccountBrowserService, accountId: string, url: string, options: RenderFeedOptions = {}): Promise<RenderedFeedResult> {
  try {
    return await browser.withPage(accountId, async (page: any) => {
      const graphqlResponses: string[] = [];
      page.on('response', async (response: any) => {
        const body = response.request().postData() || '';
        if (options.allGraphql
          ? !response.url().includes('/api/graphql/')
          : !isFacebookGroupFeedGraphQLRequest(response.url(), body)) return;
        const text = await response.text().catch(() => '');
        if (text) graphqlResponses.push(text);
      });

      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      let feedReady = true;
      try {
        await page.waitForSelector('[role="feed"] [role="article"], [role="article"]', { timeout: 20000 });
      } catch {
        feedReady = false;
      }

      const bodyText = await page.locator('body').innerText().catch(() => '');
      if (isFacebookContentUnavailable(bodyText)) {
        return { success: false, url: page.url(), error: 'Tài khoản Facebook không có quyền xem group hoặc group không tồn tại.' };
      }

      const maxScrolls = Math.max(0, options.maxScrolls ?? 10);
      const stableLimit = Math.max(1, options.stableScrolls ?? 3);
      const collected = () => mergeUniqueHtmlSnapshots([snapshot, ...graphqlResponses]);
      let snapshot: string = await page.content();
      let stable = 0;
      let scrolls = 0;
      while (scrolls < maxScrolls && stable < stableLimit && !options.isEnough?.(collected())) {
        const height = await page.evaluate('document.documentElement.scrollHeight');
        await page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
        await page.waitForTimeout(Math.max(250, options.scrollDelayMs ?? 1500));
        scrolls++;
        snapshot = await page.content();
        const nextHeight = await page.evaluate('document.documentElement.scrollHeight');
        stable = nextHeight <= height ? stable + 1 : 0;
      }
      return { success: true, html: collected(), url: page.url(), feedReady, scrolls };
    });
  } catch (err: any) {
    return { success: false, error: err?.message || String(err) };
  }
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
