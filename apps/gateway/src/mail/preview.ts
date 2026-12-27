/** The slice of an IMAP BODYSTRUCTURE node that preview extraction needs. */
export interface StructureNode {
  part?: string;
  type?: string;
  encoding?: string;
  disposition?: string;
  parameters?: Record<string, string>;
  dispositionParameters?: Record<string, string>;
  childNodes?: StructureNode[];
  /** The part's size on the server, as encoded. */
  size?: number;
}

export interface TextPart {
  /** IMAP part number to fetch. */
  key: string;
  html: boolean;
  encoding: string;
  charset: string;
}

const isAttachment = (n: StructureNode) => n.disposition?.toLowerCase() === 'attachment';

/** The message's HTML part, outside its attachments, if it has one. */
export function findHtmlPart(root: StructureNode): TextPart | undefined {
  if (root.childNodes?.length) {
    for (const child of root.childNodes) {
      const found = findHtmlPart(child);
      if (found) return found;
    }
    return undefined;
  }
  if (isAttachment(root) || root.type?.toLowerCase() !== 'text/html') return undefined;
  return { key: root.part ?? '1', html: true, encoding: root.encoding?.toLowerCase() ?? '7bit', charset: root.parameters?.charset ?? 'utf-8' };
}

/** The first readable text part, preferring plain text over HTML. */
export function findTextPart(root: StructureNode): TextPart | undefined {
  let html: TextPart | undefined;
  const walk = (node: StructureNode): TextPart | undefined => {
    const type = node.type?.toLowerCase() ?? '';
    if (node.childNodes?.length) {
      for (const child of node.childNodes) {
        const found = walk(child);
        if (found) return found;
      }
      return undefined;
    }
    if (isAttachment(node) || !type.startsWith('text/')) return undefined;
    const part: TextPart = {
      // A single-part message has no part number; its body is part 1.
      key: node.part ?? '1',
      html: type === 'text/html',
      encoding: node.encoding?.toLowerCase() ?? '7bit',
      charset: node.parameters?.charset ?? 'utf-8',
    };
    if (type === 'text/plain') return part;
    if (part.html && !html) html = part;
    return undefined;
  };
  return walk(root) ?? html;
}

/** Whether any part of the message is a calendar file, sent as an alternative to the text or attached. */
export function hasCalendarPart(root: StructureNode): boolean {
  if (root.childNodes?.length) return root.childNodes.some(hasCalendarPart);
  return (root.type?.toLowerCase() ?? '') === 'text/calendar' || /\.ics$/i.test(String(root.parameters?.name ?? ''));
}

export function hasAttachment(root: StructureNode): boolean {
  if (root.childNodes?.length) return root.childNodes.some(hasAttachment);
  if (isAttachment(root)) return true;
  // Inline text and the images of an HTML body are not attachments; anything else with a filename is.
  const type = root.type?.toLowerCase() ?? '';
  const named = Boolean(root.parameters?.name);
  return named && !type.startsWith('text/') && root.disposition?.toLowerCase() !== 'inline';
}

/** A header value with its encoded words ("=?utf-8?B?…?=", used for letters outside ASCII) turned back into text. */
export function decodeWords(value: string): string {
  return value
    // Space between two encoded words is not part of the text.
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (whole, charset: string, kind: string, data: string) => {
      try {
        const bytes =
          kind.toLowerCase() === 'b'
            ? Buffer.from(data, 'base64')
            : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
        return new TextDecoder(charset.split('*')[0]).decode(bytes);
      } catch {
        return whole;
      }
    });
}

/** A message's attachments as parts of it, with what is needed to fetch and decode each, in order. */
export function attachmentParts(root: StructureNode): { part: string; filename: string; type: string; encoding: string; size: number }[] {
  if (root.childNodes?.length) return root.childNodes.flatMap(attachmentParts);
  if (!hasAttachment(root) || !root.part) return [];
  const name = root.dispositionParameters?.filename ?? root.parameters?.name ?? '';
  return [{ part: root.part, filename: decodeWords(name).trim().slice(0, 200), type: (root.type ?? 'application/octet-stream').toLowerCase(), encoding: (root.encoding ?? '7bit').toLowerCase(), size: root.size ?? 0 }];
}

/** The file names of a message's attachments, in order, by the same reckoning as `hasAttachment`. */
export function attachmentNames(root: StructureNode): string[] {
  if (root.childNodes?.length) return root.childNodes.flatMap(attachmentNames);
  if (!hasAttachment(root)) return [];
  const name = root.dispositionParameters?.filename ?? root.parameters?.name ?? '';
  return [(decodeWords(name).trim() || 'Attachment').slice(0, 200)];
}

export function decodeTransfer(data: Buffer, encoding: string): Buffer {
  if (encoding === 'base64') {
    const clean = data.toString('latin1').replace(/[^A-Za-z0-9+/]/g, '');
    // The fetch is truncated, so drop a trailing partial group.
    return Buffer.from(clean.slice(0, clean.length - (clean.length % 4)), 'base64');
  }
  if (encoding === 'quoted-printable') {
    const text = data
      .toString('latin1')
      .replace(/=\r?\n/g, '')
      .replace(/=[0-9A-Fa-f]?$/, '');
    return Buffer.from(
      text.replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
      'latin1',
    );
  }
  return data;
}

function decodeCharset(data: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset).decode(data);
  } catch {
    return new TextDecoder('utf-8').decode(data);
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  // Invisible characters that padding is made of; turned into the characters themselves so the clean-up below removes them.
  zwnj: '\u200c', zwj: '\u200d', shy: '\u00ad', lrm: '\u200e', rlm: '\u200f',
};

const codePoint = (n: number, fallback: string) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback);

/** Ampersands first, so text encoded twice ("&amp;#847;") comes out right as well. */
export function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/&#(\d+);/g, (m, n: string) => codePoint(Number(n), m))
    .replace(/&#x([0-9a-f]+);/gi, (m, n: string) => codePoint(parseInt(n, 16), m));
}

/** Patterns for tags stop at the next "<", so a message made of them is read once through, not once from each. */
export function htmlToText(html: string): string {
  return html.replace(/<(style|script|head|title)\b[^<>]*>[\s\S]*?(<\/\1>|$)/gi, ' ').replace(/<[^>]*>?/g, ' ');
}

/**
 * HTML tags as some senders leave them in a plain-text part, or escaped in it ("&lt;body&gt;"): only the names of
 * tags, so an address written as <name@example.com> stays.
 */
const STRAY_TAGS =
  /<\/?(html|head|body|div|p|br|span|table|tbody|thead|tfoot|tr|td|th|a|img|b|i|u|s|strong|em|font|center|ul|ol|li|h[1-6]|meta|style|title|hr|blockquote|pre|section|article|header|footer|main|nav|o:p|v:\w+)\b[^<>]*>/gi;

/** Turns HTML codes into characters and drops stray tags, invisible padding and runs of space. Safe to run again on a preview already made. */
export function tidyPreview(text: string): string {
  // Some senders put HTML codes, and even HTML, in the plain-text part too.
  return decodeEntities(text)
    .replace(STRAY_TAGS, ' ')
    .replace(/(?<!�)�+$/, '') // a multi-byte character cut by the truncated fetch
    .replace(/[​-‏͏﻿­]/g, '') // invisible padding used by marketing mail
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/ ?&#(x[0-9a-f]{0,6}|[0-9]{0,7})$/i, ''); // a numeric HTML code cut by the fetch too ("&#84" of "&#8473;")
}

/** A body part's text, as fetched. */
export function partText(data: Buffer, part: TextPart): string {
  return decodeCharset(decodeTransfer(data, part.encoding), part.charset);
}

/** One line of readable text from the start of a body part, for the message list. */
export function buildPreview(data: Buffer, part: TextPart, maxLength = 200): string {
  let text = decodeCharset(decodeTransfer(data, part.encoding), part.charset);
  if (part.html) text = htmlToText(text);
  text = tidyPreview(text);
  return text.length > maxLength ? text.slice(0, maxLength).trimEnd() : text;
}

/**
 * A subject as people should read it. Some senders write characters into the subject as HTML codes ("a promo
 * &#127881;"), which mail apps show as the character; only numeric codes are turned, as "&amp;" may well be meant.
 */
export function subjectText(subject: string): string {
  if (!subject.includes('&#')) return subject;
  return subject
    .replace(/&#(\d+);/g, (m, n: string) => codePoint(Number(n), m))
    .replace(/&#x([0-9a-f]+);/gi, (m, n: string) => codePoint(parseInt(n, 16), m));
}
