import { decodeEntities } from './preview.js';

/**
 * Where the part a person wrote ends and the mail they answer begins, as mail apps mark it: what is quoted is
 * someone else's, and an old mention of the reader in it is not a new one.
 */
const QUOTED =
  /<blockquote\b|<div[^<>]{0,2000}\bclass=["']?[^"'<>]{0,300}\b(?:gmail_quote|moz-cite-prefix|yahoo_quoted|protonmail_quote)\b|<[^<>]{0,2000}\bid=["']?(?:divRplyFwdMsg|appendonsend|mail-editor-reference-message-container)\b|<hr[^<>]{0,2000}\bid=["']?stopSpelling\b/i;

/**
 * The addresses a message's HTML mentions, in lower case, in the part written for it (not the quoted mail below). A
 * mention is a link to someone's address written as their name after @ (or +, as Gmail once wrote them), which is how
 * Dakiya, Outlook, Gmail, Nextcloud Mail and Thunderbird's add-ons write one, or a link marked as a mention by its
 * maker (data-mention, Outlook's OWAAM ids, a "mention" class) whatever its text.
 */
export function mentionedIn(html: string): string[] {
  const quoted = QUOTED.exec(html);
  const written = quoted ? html.slice(0, quoted.index) : html;
  const found = new Set<string>();
  for (const [, attrs = '', inner = ''] of written.matchAll(/<a\b([^<>]{0,4000})>([\s\S]{0,400}?)<\/a\s{0,20}>/gi)) {
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const target = decodeEntities(href?.[1] ?? href?.[2] ?? href?.[3] ?? '').trim();
    const mailto = /^mailto:([^?]+)/i.exec(target);
    if (!mailto) continue;
    let address: string;
    try {
      address = decodeURIComponent(mailto[1]!).trim().toLowerCase();
    } catch {
      continue;
    }
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(address)) continue;
    const text = decodeEntities(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    const marked = /\bdata-mention\b|\bid\s*=\s*["']?OWAAM|\bclass\s*=\s*["']?[^"'>]*mention/i.test(attrs);
    if (marked || /^[@+]\S/.test(text)) found.add(address);
    if (found.size >= 50) break;
  }
  return [...found];
}
