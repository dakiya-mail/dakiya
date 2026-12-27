import { plainAuthResults } from './bimi.js';
import type { AttachmentInfo, Caution, EmailAddress, Invitation, MessageOrigin, Unsubscribe } from '@dakiya/shared';
import PostalMime, { type Address } from 'postal-mime';
import { parseInvitation } from './invitation.js';

/** Inline images up to this size are embedded in the response for the body to show. */
const INLINE_IMAGE_LIMIT = 512 * 1024;
const HTML_LIMIT = 2 * 1024 * 1024;
const INLINE_IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i;

export interface ParsedMessage {
  cc: EmailAddress[];
  /** Only a sender's own copy carries these. */
  bcc: EmailAddress[];
  replyTo: EmailAddress[];
  messageId?: string;
  text?: string;
  html?: string;
  attachments: AttachmentInfo[];
  cautions: Caution[];
  origin: MessageOrigin;
  /** The first From address, in lower case; for the server's own checks, not shown. */
  fromAddress?: string;
  /** Whether the receiving server's checks say the From address is not really the sender's (DMARC failed, or SPF with no DKIM). */
  forged: boolean;
  invitation?: Invitation;
  unsubscribe?: Unsubscribe;
  /** Where the sender asked a read receipt to go (Disposition-Notification-To). */
  receiptTo?: string;
  /** Attachment bytes, by `AttachmentInfo.index`. */
  contents: Uint8Array[];
}

function flatten(list: Address[] | undefined): EmailAddress[] {
  return (list ?? []).flatMap((entry): EmailAddress[] => {
    if (entry.group) return flatten(entry.group);
    if (!entry.address) return [];
    return [entry.name ? { name: entry.name, address: entry.address } : { address: entry.address }];
  });
}

function toBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === 'string') return Buffer.from(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

/** The verdicts the receiving mail server recorded when the message came in: "pass", "fail" and so on. */
export interface AuthResults {
  spf?: string;
  dkim?: string;
  dmarc?: string;
}

/**
 * Reads an Authentication-Results header. Only the topmost one is passed in:
 * it is the one the user's own mail server added, and any below it could have
 * been written by the sender.
 */
export function parseAuthResults(header: string | undefined): AuthResults {
  const results: AuthResults = {};
  const plain = plainAuthResults(header ?? '');
  for (const method of ['spf', 'dkim', 'dmarc'] as const) {
    const verdict = new RegExp(`(?:^|[;\\s])${method}=([a-z]+)`, 'i').exec(plain)?.[1];
    if (verdict) results[method] = verdict.toLowerCase();
  }
  return results;
}

/** The part of a domain that is registered, near enough: its last two labels, or three for names like example.co.uk. */
function siteOf(address: string): string {
  const labels = address.slice(address.lastIndexOf('@') + 1).toLowerCase().split('.');
  const twoPartEnding = labels.length >= 3 && labels[labels.length - 1]!.length === 2 && labels[labels.length - 2]!.length <= 3;
  return labels.slice(twoPartEnding ? -3 : -2).join('.');
}

/** The checks that prove who sent a message failed: DMARC, or with no DMARC verdict, SPF and no passing DKIM. */
export const failedChecks = (auth: AuthResults) => auth.dmarc === 'fail' || (auth.dmarc === undefined && auth.spf === 'fail' && auth.dkim !== 'pass');

/** What about a message's sender deserves a second look. */
export function senderCautions(from: EmailAddress[], replyTo: EmailAddress[], auth: AuthResults): Caution[] {
  const cautions: Caution[] = [];
  const sender = from[0];
  if (!sender) return cautions;
  const site = siteOf(sender.address);

  if (failedChecks(auth)) {
    cautions.push({ level: 'warning', text: `This message failed the checks that prove who sent it. It may not really be from ${site}.` });
  }
  // A name that is itself an address, and not the real one, is a common way to pose as someone else.
  const shown = /[^\s<>"']+@[^\s<>"']+\.[a-z]{2,}/i.exec((sender.name ?? '').slice(0, 500))?.[0];
  if (shown && shown.toLowerCase() !== sender.address.toLowerCase()) {
    cautions.push({ level: 'warning', text: `The sender's name shows "${shown}", but the message came from ${sender.address}.` });
  }
  const elsewhere = replyTo.find((r) => siteOf(r.address) !== site);
  if (elsewhere) {
    cautions.push({ level: 'note', text: `A reply would go to ${elsewhere.address}, which is not at ${site} like the sender.` });
  }
  return cautions;
}

const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/**
 * Whether the message reached the user's mail provider over an encrypted connection, from the
 * Received lines, newest first. Each server adds its line above the others, so the lines from the
 * top down to the one where the message crossed in from somewhere else were written by the provider
 * and can be believed; that crossing is the one judged. Returns the TLS version, an empty string when
 * encrypted with no version given, or undefined when the provider's line does not say.
 */
export function arrivedEncrypted(received: string[]): string | undefined {
  const host = (line: string, word: 'from' | 'by') => new RegExp(`(?:^|\\s)${word}\\s+([a-z0-9.-]+\\.[a-z]{2,})`, 'i').exec(line)?.[1]?.toLowerCase();
  const home = received[0] ? host(received[0], 'by') : undefined;
  if (!home) return undefined;
  for (const line of received.slice(0, 12)) {
    const by = host(line, 'by');
    // A line written by anyone but the provider: everything from here down could be made up.
    if (!by || siteOf(by) !== siteOf(home)) return undefined;
    const from = host(line, 'from');
    // Still passing between the provider's own machines.
    if (from && siteOf(from) === siteOf(home)) continue;
    const version = /TLS\s?v?_?(1)[._](\d)/i.exec(line);
    if (version) return `${version[1]}.${version[2]}`;
    return /\bE?SMTPS(A)?\b|\bTLS\b|cipher=/i.test(line) ? '' : undefined;
  }
  return undefined;
}

/**
 * Where a message came from. `authResults` is the topmost Authentication-Results header, the one the
 * user's own mail server wrote: a signature is only reported when that server says it checked out.
 */
export function messageOrigin(headers: { returnPath?: string | undefined; listId?: string | undefined; authResults?: string | undefined }): MessageOrigin {
  const origin: MessageOrigin = {};
  const bounce = /@([^\s<>@]+?)>?\s*$/.exec(headers.returnPath ?? '')?.[1];
  if (bounce && DOMAIN.test(bounce)) origin.mailedBy = bounce.toLowerCase();
  // "dkim=pass header.d=example.com" or "dkim=pass header.i=@example.com".
  const signed = /dkim=pass\b[^;]*?header\.(?:d=|i=[^\s;]*@)([^\s;]+)/i.exec(plainAuthResults(headers.authResults ?? ''))?.[1];
  if (signed && DOMAIN.test(signed)) origin.signedBy = signed.toLowerCase();
  // "Some list <list.example.com>": the part in brackets is the list's identity.
  const list = (/<([^<>]+)>\s*$/.exec(headers.listId ?? '')?.[1] ?? headers.listId ?? '').trim();
  if (list) origin.mailingList = list.slice(0, 200);
  return origin;
}

/**
 * The ways out a List-Unsubscribe header offers, such as `<mailto:leave@list.example?subject=unsubscribe>, <https://list.example/u/123>`.
 * Only https pages and mailto addresses are kept. One click needs both the https address and the
 * List-Unsubscribe-Post header that says the address accepts it.
 */
export function parseUnsubscribe(header: string | undefined, post: string | undefined): Unsubscribe | undefined {
  if (!header) return undefined;
  let url: string | undefined;
  let mailto: string | undefined;
  for (const [, target] of header.replace(/\s+/g, ' ').matchAll(/<([^<>]+)>/g)) {
    const value = target!.trim();
    if (!url && /^https:\/\//i.test(value) && value.length <= 2000) {
      try {
        url = new URL(value).toString();
      } catch {
        // Not a usable address: left out.
      }
    }
    if (!mailto && /^mailto:/i.test(value) && value.length <= 500) mailto = value;
  }
  if (!url && !mailto) return undefined;
  const oneClick = Boolean(url) && /List-Unsubscribe=One-Click/i.test(post ?? '');
  return { ...(url ? { url } : {}), ...(mailto ? { mailto } : {}), oneClick };
}

/**
 * How spam-like the receiving server's filter found a message: rspamd's X-Rspamd-Score or X-Spamd-Result
 * ("default: False [3.20 / 15.00]"), or SpamAssassin's X-Spam-Status ("score=5.1 required=5.0") or X-Spam-Score.
 * Only the topmost of each is read, the one the user's own server added.
 */
export function spamScore(header: (key: string) => string | undefined): { score: number; threshold?: number } | undefined {
  const number = (text: string | undefined) => (text !== undefined && /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : undefined);
  const result = /\[\s*(-?\d+(?:\.\d+)?)\s*\/\s*(-?\d+(?:\.\d+)?)\s*\]/.exec(header('x-spamd-result') ?? '');
  if (result) return { score: Number(result[1]), threshold: Number(result[2]) };
  const status = /score=(-?\d+(?:\.\d+)?)(?:.*?required=(-?\d+(?:\.\d+)?))?/i.exec(header('x-spam-status') ?? '');
  if (status) return { score: Number(status[1]), ...(status[2] ? { threshold: Number(status[2]) } : {}) };
  const score = number(header('x-rspamd-score')?.trim()) ?? number(header('x-spam-score')?.trim());
  return score === undefined ? undefined : { score };
}

export async function parseMessage(raw: Buffer): Promise<ParsedMessage> {
  const mail = await PostalMime.parse(raw);
  const contents: Uint8Array[] = [];
  const attachments = mail.attachments.map((att, index): AttachmentInfo => {
    const bytes = toBytes(att.content);
    contents.push(bytes);
    const contentId = att.contentId?.replace(/^<|>$/g, '');
    const inline = Boolean(contentId) && (att.related === true || att.disposition === 'inline');
    const embed = inline && INLINE_IMAGE_TYPES.test(att.mimeType) && bytes.length <= INLINE_IMAGE_LIMIT;
    return {
      index,
      filename: att.filename || `attachment-${index + 1}`,
      mimeType: att.mimeType,
      size: bytes.length,
      inline,
      ...(contentId ? { contentId } : {}),
      ...(embed ? { dataUrl: `data:${att.mimeType.toLowerCase()};base64,${Buffer.from(bytes).toString('base64')}` } : {}),
    };
  });

  // A calendar file, whether sent as an alternative to the text or as an ordinary attachment.
  const calendarAt = mail.attachments.findIndex((att) => /^text\/calendar/i.test(att.mimeType) || /\.ics$/i.test(att.filename ?? ''));
  const calendarBytes = calendarAt >= 0 ? contents[calendarAt]! : undefined;
  const invitation = calendarBytes && calendarBytes.length <= 512 * 1024 ? parseInvitation(Buffer.from(calendarBytes).toString('utf8')) : undefined;

  const tls = arrivedEncrypted(mail.headers.filter((h) => h.key === 'received').map((h) => h.value));
  // The first of each header: for Authentication-Results that is the one the user's own server added.
  const header = (key: string) => mail.headers.find((h) => h.key === key)?.value;
  const unsubscribe = parseUnsubscribe(header('list-unsubscribe'), header('list-unsubscribe-post'));
  const spam = spamScore(header);
  const auth = parseAuthResults(mail.headers.find((h) => h.key === 'authentication-results')?.value);
  const fromAddress = flatten(mail.from ? [mail.from] : [])[0]?.address.toLowerCase();
  // "Name <address>" or a bare address: only one address, the first, is ever sent a receipt.
  const receiptTo = /([^\s<>,"]+@[^\s<>,"]+\.[^\s<>,"]+)/.exec((header('disposition-notification-to') ?? '').slice(0, 1000))?.[1]?.toLowerCase();

  return {
    cc: flatten(mail.cc),
    bcc: flatten(mail.bcc),
    replyTo: flatten(mail.replyTo),
    ...(mail.messageId ? { messageId: mail.messageId } : {}),
    ...(mail.text ? { text: mail.text } : {}),
    ...(mail.html ? { html: mail.html.slice(0, HTML_LIMIT) } : {}),
    attachments,
    ...(invitation ? { invitation } : {}),
    ...(unsubscribe ? { unsubscribe } : {}),
    ...(receiptTo ? { receiptTo } : {}),
    cautions: senderCautions(flatten(mail.from ? [mail.from] : []), flatten(mail.replyTo), auth),
    ...(fromAddress ? { fromAddress } : {}),
    forged: failedChecks(auth),
    origin: {
      ...messageOrigin({ returnPath: header('return-path'), listId: header('list-id'), authResults: header('authentication-results') }),
      ...(tls === undefined ? {} : { tls }),
      ...(spam ? { spam } : {}),
    },
    contents,
  };
}
