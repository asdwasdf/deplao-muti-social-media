/** Opt-out detection for multi-account spread campaigns. Pure: no Electron, DB or Node imports. */

export const DEFAULT_OPT_OUT_LINE = "Nếu không muốn nhận tin nữa, bạn nhắn 'không' giúp mình nhé.";

const EXACT = new Set(['khong', 'k', 'ko', 'stop', 'dung', 'huy']);

/** Lowercase, strip diacritics (đ -> d), drop punctuation, collapse spaces, trim. */
export function normalizeReply(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isOptOutReply(text: string): boolean {
  const n = normalizeReply(text);
  if (!n) return false;
  return EXACT.has(n) || n.startsWith('khong muon');
}

/**
 * Appends the opt-out line (after a blank line) when enabled and not already the template's ending. An empty / blank line
 * falls back to DEFAULT_OPT_OUT_LINE: an enabled opt-out must never silently add nothing.
 */
export function withOptOutLine(template: string, enabled: boolean, line?: string | null): string {
  if (!enabled) return template;
  if (!String(line ?? '').trim()) line = DEFAULT_OPT_OUT_LINE;
  if (template.endsWith(line as string)) return template;
  return `${template}\n\n${line}`;
}

/**
 * Template a child campaign sends: the plain text (with the opt-out line) when there are no photos, else one JSON block
 * `{ mode: 'all', blocks: [{ text, images }] }` (the ordinary campaign content format), so the queue sends photo + text.
 */
export function buildChildTemplate(text: string, images: string[] | undefined, enabled: boolean, line?: string | null): string {
  const message = withOptOutLine(text, enabled, line);
  const photos = (images ?? []).filter(p => typeof p === 'string' && p.length > 0);
  if (!photos.length) return message;
  return JSON.stringify({ mode: 'all', blocks: [{ id: 'spread', text: message, images: photos, videos: [], files: [] }] });
}

/** True when an incoming message is an opt-out reply from a contact this spread already messaged. */
export function matchOptOut(
  msg: { isSelf: boolean; uidFrom: string; ts: number; text: string },
  targets: Array<{ claimedUid: string; sentAt: number; status: string }>,
): boolean {
  if (msg.isSelf) return false;
  if (!isOptOutReply(msg.text)) return false;
  return targets.some(t => t.claimedUid === msg.uidFrom && t.status === 'sent' && msg.ts >= t.sentAt);
}
