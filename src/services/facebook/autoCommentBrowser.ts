/**
 * Posts Auto Comment comments through the account's own browser profile (its proxy and device):
 * open the post, type into the comment box, attach the template image, press Enter, and read
 * Facebook's answer to the browser's own create-comment request.
 *
 * Replaces the raw GraphQL mutation, whose pinned doc_id and variables break whenever Facebook
 * changes them, and the Messenger upload endpoint, whose ids are not comment photos.
 */

import AccountBrowserService from './AccountBrowserService';
import { isFacebookContentUnavailable } from './BrowserDebugService';

export interface BrowserCommentInput {
  postUrl: string;
  text: string;
  /** Absolute path of the image to attach, already validated. */
  imagePath?: string;
  /** Also like the post when this account has not reacted to it yet. Never removes or changes a reaction. */
  like?: boolean;
}

export interface BrowserCommentResult {
  success: boolean;
  commentId?: string;
  error?: string;
  /** Only with `like`: what happened to the like. A failed like does not fail the comment. */
  like?: LikeOutcome;
}

export type LikeOutcome = 'liked' | 'already' | 'failed';

export interface BrowserCommenter {
  comment(input: BrowserCommentInput): Promise<BrowserCommentResult>;
}

/** The browser's create-comment request (its name varies: useCometUFICreateCommentMutation, …). */
export function isCreateCommentRequest(url: string, body: string): boolean {
  if (!url.includes('/api/graphql/')) return false;
  const name = new URLSearchParams(body).get('fb_api_req_friendly_name') || '';
  return /CreateComment/i.test(name);
}

/** Facebook's answer to a create-comment request: the new comment's id, or why there is none. */
export function parseCreateCommentResponse(text: string): BrowserCommentResult {
  const first = String(text || '').replace(/^for\s*\(;;\);/, '').trim().split('\n')[0] || '';
  let parsed: any;
  try {
    parsed = JSON.parse(first);
  } catch {
    return { success: false, error: 'Facebook trả về phản hồi không đọc được' };
  }
  const body = parsed?.payload && typeof parsed.payload === 'object' ? parsed.payload : parsed;
  const create = body?.data?.comment_create;
  const commentId = create?.feedback_comment_edge?.node?.id || create?.comment?.id || null;
  if (commentId) return { success: true, commentId: String(commentId) };
  const message = body?.errors?.[0]?.message || body?.error?.message || body?.errorSummary || body?.errorDescription;
  return { success: false, error: message ? `Facebook từ chối comment: ${message}` : 'Facebook không trả về comment mới' };
}

const REACTION = '(?:Thích|Yêu thích|Thương thương|Haha|Wow|Buồn|Phẫn nộ|Like|Love|Care|Sad|Angry)';
/** "Like", "React with Like to X's post", … */
const UNLIKED_LABEL = new RegExp("^(?:Thích|Like|React with Like to .+ post|Bày tỏ cảm xúc Thích .*bài viết.*)$", 'i');
/** "Remove Like", "Remove Like from X's post", "Change Like reaction", … */
const REACTED_LABEL = new RegExp(`^(?:(?:Gỡ|Bỏ|Remove) (?:cảm xúc )?${REACTION}(?: (?:from|khỏi) .*(?:post|bài viết).*)?|(?:Đổi cảm xúc|Change) ${REACTION}(?: reaction)?)$`, 'i');

/** State of a post's like button by its label; null when the label is another button's. */
export function reactionState(label: string | null | undefined): 'none' | 'reacted' | null {
  const text = String(label ?? '').trim();
  if (UNLIKED_LABEL.test(text)) return 'none';
  return REACTED_LABEL.test(text) ? 'reacted' : null;
}

/** The browser's reaction request (CometUFIFeedbackReactMutation). */
export function isReactRequest(url: string, body: string): boolean {
  if (!url.includes('/api/graphql/')) return false;
  return /FeedbackReact/i.test(new URLSearchParams(body).get('fb_api_req_friendly_name') || '');
}

/** Multi-line comment text as lines: the comment box sends on Enter, so lines are joined with Shift+Enter. */
export function commentLines(text: string): string[] {
  return String(text).replace(/\r\n?/g, '\n').split('\n');
}

const COMPOSER = 'div[role="textbox"][contenteditable="true"]';
const COMPOSER_LABEL = /bình luận|comment|viết câu trả lời|answer/i;

class PageCommenter implements BrowserCommenter {
  constructor(private page: any) {}

  async comment(input: BrowserCommentInput): Promise<BrowserCommentResult> {
    let like: LikeOutcome | undefined;
    const result = await this.postComment(input, async (box) => { if (input.like) like = await this.likePost(box); });
    return like ? { ...result, like } : result;
  }

  /**
   * Clicks the like button of the post this comment box belongs to, unless the account already reacted. Facebook opens
   * a post over the group feed, whose posts have the same buttons: the search climbs from the comment box and stops at
   * the closest match.
   */
  private async likePost(box: any): Promise<LikeOutcome> {
    const page = this.page;
    try {
      const found = await box.evaluateHandle((el: any, { unliked, reacted }: { unliked: string; reacted: string }) => {
        const matches = new RegExp(`${unliked}|${reacted}`, 'i');
        for (let area = el.parentElement; area; area = area.parentElement) {
          for (const button of area.querySelectorAll('[role="button"][aria-label]')) {
            const size = button.getBoundingClientRect();
            // Comments are labelled articles with like buttons of their own.
            if (matches.test(button.getAttribute('aria-label').trim()) && size.width > 0 && size.height > 0
              && !button.closest('[role="article"][aria-label]')) return button;
          }
        }
        return null;
      }, { unliked: UNLIKED_LABEL.source, reacted: REACTED_LABEL.source });
      const button = found.asElement();
      if (!button) return 'failed';
      if (reactionState(await button.getAttribute('aria-label')) === 'reacted') return 'already';
      const answer = page.waitForResponse(
        (r: any) => isReactRequest(r.url(), r.request().postData() || ''),
        { timeout: 15000 },
      ).catch(() => null);
      await button.click({ timeout: 10000 });
      const response = await answer;
      if (!response || !response.ok()) return 'failed';
      return /"errors"\s*:/.test(await response.text().catch(() => '')) ? 'failed' : 'liked';
    } catch {
      return 'failed';
    }
  }

  private async postComment(input: BrowserCommentInput, onReady: (box: any) => Promise<void>): Promise<BrowserCommentResult> {
    const page = this.page;
    try {
      await page.goto(input.postUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      const box = await this.findComposer();
      if (!box) {
        const bodyText = await page.locator('body').innerText().catch(() => '');
        if (isFacebookContentUnavailable(bodyText)) return { success: false, error: 'Không xem được bài viết (bị xoá hoặc không có quyền)' };
        return { success: false, error: 'Không tìm thấy ô bình luận (bài có thể đã tắt bình luận)' };
      }

      await onReady(box);
      await box.click();
      const lines = commentLines(input.text);
      for (let i = 0; i < lines.length; i++) {
        if (i > 0) await page.keyboard.press('Shift+Enter');
        if (lines[i]) await page.keyboard.type(lines[i], { delay: 25 });
      }

      if (input.imagePath) {
        const attached = await this.attachImage(box, input.imagePath);
        if (!attached.success) return attached;
      }

      // Requests the page sends after Enter: named in the error when no create-comment answer comes.
      const sent: string[] = [];
      const onRequest = (request: any) => {
        if (!request.url().includes('/api/graphql/')) return;
        const name = new URLSearchParams(request.postData() || '').get('fb_api_req_friendly_name');
        if (name && !sent.includes(name)) sent.push(name);
      };
      page.on('request', onRequest);
      const answer = page.waitForResponse(
        (response: any) => isCreateCommentRequest(response.url(), response.request().postData() || ''),
        { timeout: 45000 },
      );
      await this.submit(box);
      const response = await answer.catch(() => null);
      page.off('request', onRequest);
      if (!response) {
        if (process.env.AUTOCOMMENT_DEBUG_DIR) {
          await page.screenshot({ path: require('path').join(process.env.AUTOCOMMENT_DEBUG_DIR, `no-answer-${Date.now()}.png`) }).catch(() => {});
        }
        return {
          success: false,
          error: `Đã bấm gửi nhưng Facebook không xác nhận comment (quá 45 giây; request đã gửi: ${sent.join(', ') || 'không có'})`,
        };
      }
      return parseCreateCommentResponse(await response.text().catch(() => ''));
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) };
    }
  }

  /**
   * Sends the comment with the box's send button. Clicking into the box first is unsafe: a long
   * comment puts a link under the click. Falls back to Enter with the box focused.
   */
  private async submit(box: any): Promise<void> {
    const area = box.locator('xpath=ancestor::*[.//input[@type="file"]][1]');
    const send = area.locator(
      '#focused-state-composer-submit, [role="button"][aria-label="Bình luận"], [role="button"][aria-label="Comment"], [role="button"][aria-label="Gửi"], [role="button"][aria-label="Post comment"]',
    ).last();
    if (await send.count().catch(() => 0) && await send.isVisible().catch(() => false)) {
      await send.click();
      return;
    }
    await box.focus();
    await this.page.keyboard.press('Enter');
  }

  /** First comment box of the post; some layouts show it only after clicking "Bình luận". */
  private async findComposer(): Promise<any | null> {
    const page = this.page;
    const pick = async () => {
      const boxes = page.locator(COMPOSER);
      const count = await boxes.count();
      for (let i = 0; i < count; i++) {
        const box = boxes.nth(i);
        const label = (await box.getAttribute('aria-label').catch(() => '')) || '';
        if (COMPOSER_LABEL.test(label) && await box.isVisible().catch(() => false)) return box;
      }
      return null;
    };
    try {
      await page.waitForSelector(COMPOSER, { timeout: 15000 });
    } catch {
      const button = page.getByRole('button', { name: /^(Bình luận|Viết bình luận|Comment|Leave a comment)$/i }).first();
      if (await button.count().catch(() => 0)) {
        await button.click().catch(() => {});
        await page.waitForSelector(COMPOSER, { timeout: 10000 }).catch(() => {});
      }
    }
    return pick();
  }

  /** Picks the image through the comment box's own file input and waits for its preview. */
  private async attachImage(box: any, imagePath: string): Promise<BrowserCommentResult> {
    const page = this.page;
    const area = box.locator('xpath=ancestor::*[.//input[@type="file"]][1]');
    const input = area.locator('input[type="file"]').first();
    if (!(await input.count().catch(() => 0))) return { success: false, error: 'Ô bình luận không cho đính ảnh' };
    const imagesBefore = await area.locator('img').count().catch(() => 0);
    await input.setInputFiles(imagePath);
    try {
      await page.waitForFunction(
        ({ el, before }: { el: any; before: number }) => el.querySelectorAll('img').length > before,
        { el: await area.elementHandle(), before: imagesBefore },
        { timeout: 30000 },
      );
    } catch {
      return { success: false, error: 'Ảnh không tải lên được (không thấy ảnh xem trước sau 30 giây)' };
    }
    await page.waitForTimeout(1000);
    return { success: true };
  }
}

/** Runs fn with a commenter on one page of the account's profile, for a whole job's posts. */
export function withBrowserCommenter<T>(browser: AccountBrowserService, accountId: string, fn: (commenter: BrowserCommenter) => Promise<T>): Promise<T> {
  return browser.withPage(accountId, (page: any) => fn(new PageCommenter(page)));
}
