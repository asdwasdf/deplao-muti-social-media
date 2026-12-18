/**
 * "Buff 1 người": pure logic for flows that keep commenting on one person's recent posts in the chosen groups.
 * The engine (FacebookAutoCommentService.runBuff) does the I/O.
 */

/** How far back used phrases and failed attempts count. */
export const BUFF_WINDOW_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How old a post may be, in days. */
export const DEFAULT_BUFF_MAX_AGE_DAYS = 1;

export function normalizeMaxAgeDays(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 30) : DEFAULT_BUFF_MAX_AGE_DAYS;
}
/** A post that failed this often within the window is left alone (comments turned off, removed…). */
export const BUFF_MAX_FAILURES = 3;

/**
 * Short questions a shopper would leave under a sales post. Only questions and requests: never claims about having
 * bought, used or verified anything, which other buyers could rely on.
 */
export const BUFF_PHRASES = [
  'Em xin giá ạ', 'Xin giá với ạ', 'Cho em xin giá nhé', 'Giá sao ạ', 'Bao nhiêu vậy ạ', 'Báo giá giúp em với',
  'Inbox em giá nhé', 'Ib em với ạ', 'Check ib giúp em ạ', 'Cho em xin thông tin ạ', 'Em xin thông tin với',
  'Tư vấn giúp em với ạ', 'Tư vấn em với', 'Cho em hỏi chút ạ', 'Còn hàng không ạ', 'Còn không ạ', 'Bên mình còn không ạ',
  'Có ship không ạ', 'Phí ship sao ạ', 'Ship tỉnh được không ạ', 'Ship mấy ngày ạ', 'Mua combo thì giá sao ạ',
  'Lấy nhiều có giảm không ạ', 'Có freeship không ạ', 'Có được kiểm hàng không ạ', 'Thanh toán khi nhận được không ạ',
  'Đặt hàng sao ạ', 'Mua ở đâu vậy ạ', 'Cho em xin link với ạ', 'Xin link ạ', 'Date đến khi nào vậy ạ', 'Hạn dùng sao ạ',
  'Có những loại nào vậy ạ', 'Giá này đến khi nào ạ', 'Có ưu đãi gì không ạ', 'Cho em xin zalo với ạ', 'Quan tâm ạ',
  'Em quan tâm ạ', 'Hóng giá ạ', 'Chấm hóng giá',
];

/** A person's link or id → numeric UID or vanity name; '' when it names nobody. */
export function parseTargetUser(raw: unknown): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/^\d{5,}$/.test(text)) return text;
  if (!/[/?]/.test(text)) return /^@?[A-Za-z][A-Za-z0-9.]{2,}$/.test(text) && !/\.com$/i.test(text) ? text.replace(/^@/, '') : '';
  let url: URL;
  try { url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`); } catch { return ''; }
  if (!/(^|\.)(facebook|fb)\.com$/i.test(url.hostname)) return '';
  const parts = url.pathname.split('/').filter(Boolean);
  const numeric = (v: string | null | undefined) => (v && /^\d{5,}$/.test(v) ? v : '');
  if (parts[0] === 'profile.php') return numeric(url.searchParams.get('id'));
  if (parts[0] === 'groups') return parts[2] === 'user' ? numeric(parts[3]) : '';
  if (parts[0] === 'people') return numeric(parts[2]);
  if (parts.length === 0) return '';
  if (/^(share|story\.php|permalink\.php|photo|photo\.php|watch|reel|events|pages|marketplace|login)$/i.test(parts[0])) return '';
  return numeric(parts[0]) || (/^[A-Za-z][A-Za-z0-9.]{2,}$/.test(parts[0]) ? parts[0] : '');
}

export function buildGroupMemberUrl(groupId: string, userId: string): string {
  return `https://www.facebook.com/groups/${encodeURIComponent(groupId)}/user/${encodeURIComponent(userId)}/`;
}

/** Numeric id of the profile a page shows. Only ids tied to that vanity name or to the page itself. */
export function extractUserId(html: string, vanity: string): string {
  const name = vanity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`"userVanity"\\s*:\\s*"${name}"\\s*,\\s*"userID"\\s*:\\s*"(\\d+)"`, 'i'),
    new RegExp(`"userID"\\s*:\\s*"(\\d+)"\\s*,\\s*"userVanity"\\s*:\\s*"${name}"`, 'i'),
    /fb:\/\/profile\/(\d+)/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1] !== '0') return m[1];
  }
  return '';
}

export interface MemberPost {
  postId: string;
  groupId: string;
  /** ms */
  timestamp: number;
  authorName?: string;
}

/** JSON documents in a page: embedded <script type="application/json"> blocks and GraphQL response lines. */
function jsonDocuments(markup: string): any[] {
  const docs: any[] = [];
  const add = (text: string) => { try { docs.push(JSON.parse(text)); } catch { /* not a whole document */ } };
  const script = /<script\b[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/g;
  let m: RegExpExecArray | null;
  while ((m = script.exec(markup)) !== null) add(m[1]);
  for (const line of markup.split('\n')) {
    const text = line.replace(/^\s*for\s*\(;;\);/, '').trim();
    if (text.startsWith('{')) add(text);
  }
  return docs;
}

/** Subtrees that describe something other than the post itself: shared posts, its comments. */
const FOREIGN_KEYS = /^(attached_story|attachments|feedback|comments?|interesting_top_level_comments|comment_rendering_instance.*)$/;

interface StoryFacts { author?: string; authorName?: string; time?: number; inGroup?: boolean }

function readStory(node: any, postId: string, groupNames: string[], facts: StoryFacts): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) readStory(item, postId, groupNames, facts); return; }
  // A nested story with its own, different post id is not this post.
  if (node.post_id && String(node.post_id) !== postId) return;
  if (!facts.author && node.actors?.[0]?.id) facts.author = String(node.actors[0].id);
  if (!facts.authorName && node.actors?.[0]?.name && String(node.actors[0].id) === facts.author) facts.authorName = String(node.actors[0].name);
  const time = Number(node.creation_time);
  if (!facts.time && time > 0) facts.time = time < 10_000_000_000 ? time * 1000 : time;
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (typeof value === 'string') {
      if (!facts.inGroup && groupNames.some((g) => value.includes(`/groups/${g}/`)) && value.includes(`/${postId}`)) facts.inGroup = true;
    } else if (!FOREIGN_KEYS.test(key)) readStory(value, postId, groupNames, facts);
  }
}

/** Names a group goes by in links: its id, plus its custom address when the page shows one. */
export function groupLinkNames(markup: string, groupId: string): string[] {
  const names = new Set([groupId]);
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (!Array.isArray(node) && String(node.id ?? '') === groupId && typeof node.url === 'string') {
      const m = node.url.match(/\/groups\/([A-Za-z0-9._-]+)\/?$/);
      if (m) names.add(m[1]);
    }
    for (const key of Object.keys(node)) walk(node[key]);
  };
  jsonDocuments(markup).forEach(walk);
  return [...names];
}

/** Numeric id of the group with this custom address; '' when the page does not show it. */
export function extractGroupId(markup: string, name: string): string {
  let id = '';
  const walk = (node: any) => {
    if (id || !node || typeof node !== 'object') return;
    if (typeof node.url === 'string' && /^\d+$/.test(String(node.id ?? ''))) {
      const m = node.url.match(/\/groups\/([A-Za-z0-9._-]+)\/?$/);
      if (m && m[1].toLowerCase() === name.toLowerCase()) { id = String(node.id); return; }
    }
    for (const key of Object.keys(node)) walk(node[key]);
  };
  jsonDocuments(markup).forEach(walk);
  return id || markup.match(/fb:\/\/group\/(\d+)/)?.[1] || '';
}

/** The person's posts in this group. A post whose author or publish time cannot be read is left out. */
export function extractMemberPosts(markup: string, groupId: string, userId: string): MemberPost[] {
  const groupNames = groupLinkNames(markup, groupId);
  const found = new Map<string, StoryFacts>();
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.post_id && /^\d+$/.test(String(node.post_id))) {
      const id = String(node.post_id);
      const facts = found.get(id) ?? {};
      found.set(id, facts);
      readStory(node, id, groupNames, facts);
    }
    for (const key of Object.keys(node)) if (!FOREIGN_KEYS.test(key)) walk(node[key]);
  };
  jsonDocuments(markup).forEach(walk);
  return Array.from(found.entries())
    .filter(([, f]) => f.inGroup && f.author === userId && f.time)
    .map(([postId, f]) => ({ postId, groupId, timestamp: f.time!, ...(f.authorName ? { authorName: f.authorName } : {}) }));
}

/** What this flow did to a post within the window. */
export interface BuffHistory {
  comments: string[];
  failures: number;
}

/** The person's newest posts within the age limit, newest first; posts that keep failing are passed over. */
export function selectBuffPosts<T extends MemberPost>(
  posts: T[],
  history: Map<string, BuffHistory>,
  opts: { now: number; limit: number; maxAgeDays?: number },
): T[] {
  return posts
    .filter((p) => p.timestamp > opts.now - normalizeMaxAgeDays(opts.maxAgeDays) * DAY_MS && p.timestamp <= opts.now + 10 * 60_000)
    .filter((p) => (history.get(p.postId)?.failures ?? 0) < BUFF_MAX_FAILURES)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, Math.max(0, opts.limit));
}

/** A random phrase, not one already on the post while unused ones remain. */
export function pickBuffPhrase(used: string[], random: () => number = Math.random): string {
  const unused = BUFF_PHRASES.filter((p) => !used.includes(p));
  const pool = unused.length > 0 ? unused : BUFF_PHRASES;
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
}
