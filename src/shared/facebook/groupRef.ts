/** Paths under facebook.com/groups/ that are Facebook's own pages, not a group. */
const RESERVED = /^(feed|discover|joins|create|search|notifications|category|you)$/i;

/** A group's link, id or custom address → numeric id or custom name; '' when it names no group. */
export function parseGroupRef(raw: unknown): string {
  const text = String(raw ?? '').trim();
  const link = text.match(/^(?:(?:https?:\/\/)?(?:[\w-]+\.)*(?:facebook|fb)\.com)?\/?groups\/([^/?#]+)/i);
  const name = link ? link[1] : text;
  if (/^\d+$/.test(name)) return name;
  if (!link && /\.com$/i.test(name)) return '';
  return /^[A-Za-z0-9][A-Za-z0-9._-]{2,}$/.test(name) && !RESERVED.test(name) ? name : '';
}
