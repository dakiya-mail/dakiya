import type { EmailAddress } from '@dakiya/shared';
import PostalMime, { type Address } from 'postal-mime';
import type { OutgoingMessage } from './backend.js';

/**
 * Mail that Dakiya sends by itself on a rule's behalf: forwards and automatic
 * replies. Both are easy ways to create mail loops or to answer machines, so
 * everything sent here is marked, and marked or machine-made mail is never acted on.
 */

/** Carried by every message a rule sends, so a rule never acts on another rule's output. */
export const AUTO_HEADER = 'X-Dakiya-Auto';

export interface ReceivedMessage {
  from: EmailAddress | undefined;
  to: EmailAddress[];
  cc: EmailAddress[];
  replyTo: EmailAddress | undefined;
  subject: string;
  messageId: string | undefined;
  date: Date | undefined;
  text: string | undefined;
  html: string | undefined;
  attachments: { filename: string; contentType: string; content: Buffer; cid?: string }[];
  /** Header values by lower-cased name. */
  headers: Map<string, string[]>;
}

function flatten(list: Address[] | undefined): EmailAddress[] {
  return (list ?? []).flatMap((entry): EmailAddress[] => {
    if (entry.group) return flatten(entry.group);
    if (!entry.address) return [];
    return [entry.name ? { name: entry.name, address: entry.address } : { address: entry.address }];
  });
}

export async function readMessage(raw: Buffer): Promise<ReceivedMessage> {
  const mail = await PostalMime.parse(raw);
  const headers = new Map<string, string[]>();
  for (const { key, value } of mail.headers) headers.set(key.toLowerCase(), [...(headers.get(key.toLowerCase()) ?? []), value]);
  const date = mail.date ? new Date(mail.date) : undefined;
  return {
    from: flatten(mail.from ? [mail.from] : [])[0],
    to: flatten(mail.to),
    cc: flatten(mail.cc),
    replyTo: flatten(mail.replyTo)[0],
    subject: mail.subject ?? '',
    messageId: mail.messageId || undefined,
    date: date && !Number.isNaN(date.getTime()) ? date : undefined,
    text: mail.text || undefined,
    html: mail.html || undefined,
    attachments: mail.attachments.map((att, index) => {
      const cid = att.contentId?.replace(/^<|>$/g, '');
      const content = typeof att.content === 'string' ? Buffer.from(att.content) : Buffer.from(att.content as ArrayBuffer);
      return { filename: att.filename || `attachment-${index + 1}`, contentType: att.mimeType, content, ...(cid ? { cid } : {}) };
    }),
    headers,
  };
}

const has = (message: ReceivedMessage, header: string) => message.headers.has(header);
const first = (message: ReceivedMessage, header: string) => message.headers.get(header)?.[0]?.trim().toLowerCase();
const show = (a: EmailAddress) => (a.name ? `${a.name} <${a.address}>` : a.address);
const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);

/** True for mail a rule itself sent; such mail is never forwarded or answered again. */
export const isOwnAutoMail = (message: ReceivedMessage) => has(message, AUTO_HEADER.toLowerCase());

/**
 * Why an automatic reply must not be sent, or undefined when it may.
 * Follows the usual courtesy rules for auto-responders: answer people, once,
 * and only for mail addressed to you; never answer machines or mailing lists.
 */
export function autoReplyBlocker(message: ReceivedMessage, ownAddresses: string[]): string | undefined {
  const own = new Set(ownAddresses.map((a) => a.toLowerCase()));
  const sender = (message.replyTo ?? message.from)?.address.toLowerCase();
  if (!sender) return 'no sender';
  // One address and no more: "<a@x.org,b@y.org>" is read as one, and would be sent to each.
  if (!/^[^\s@,;:<>()"]+@[^\s@,;:<>()"]+$/.test(sender)) return 'not one plain address';
  if (own.has(sender)) return 'sent by the account itself';
  if (isOwnAutoMail(message)) return 'sent by a rule';

  const auto = first(message, 'auto-submitted');
  if (auto && auto !== 'no') return 'automatic message';
  if (/^(bulk|junk|list)$/.test(first(message, 'precedence') ?? '')) return 'bulk mail';
  for (const header of ['list-id', 'list-unsubscribe', 'list-post', 'x-autoreply', 'x-autorespond', 'x-auto-response-suppress', 'feedback-id']) {
    if (has(message, header)) return 'mailing list or automated sender';
  }
  if (first(message, 'return-path') === '<>') return 'bounce message';
  if (/^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounces?|notifications?|alerts?)\b/.test(sender.split('@')[0]!)) {
    return 'sender does not read replies';
  }
  // Mail that reached the inbox through a list or a Bcc was not addressed to the reader.
  if (![...message.to, ...message.cc].some((a) => own.has(a.address.toLowerCase()))) return 'not addressed to this account';
  return undefined;
}

export function autoReply(message: ReceivedMessage, from: EmailAddress, text: string): OutgoingMessage {
  const target = (message.replyTo ?? message.from)!;
  return {
    from,
    to: [target.address],
    cc: [],
    bcc: [],
    subject: `Automatic reply: ${message.subject}`,
    text,
    ...(message.messageId ? { inReplyTo: message.messageId, references: [message.messageId] } : {}),
    headers: {
      [AUTO_HEADER]: 'reply',
      // Tells other auto-responders, and Exchange, not to answer this.
      'Auto-Submitted': 'auto-replied',
      'X-Auto-Response-Suppress': 'All',
      Precedence: 'bulk',
    },
  };
}

/** A forward that reads like one made by hand: the original's details, its text, and its attachments. */
export function forward(message: ReceivedMessage, from: EmailAddress, to: string[]): OutgoingMessage {
  const lines: [string, string][] = [
    ['From', message.from ? show(message.from) : 'unknown sender'],
    ...(message.date ? [['Date', message.date.toUTCString()] as [string, string]] : []),
    ['Subject', message.subject],
    ['To', message.to.map(show).join(', ')],
    ...(message.cc.length ? [['Cc', message.cc.map(show).join(', ')] as [string, string]] : []),
  ];
  const banner = '---------- Forwarded message ----------';
  const text = `${banner}\n${lines.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${message.text ?? '(This message has no plain-text version.)'}\n`;
  const html = message.html
    ? `<div>${banner}<br>${lines.map(([k, v]) => `<b>${k}:</b> ${escapeHtml(v)}`).join('<br>')}</div><br>${message.html}`
    : undefined;
  const original = message.replyTo ?? message.from;

  return {
    from,
    to,
    cc: [],
    bcc: [],
    subject: /^fwd?:/i.test(message.subject) ? message.subject : `Fwd: ${message.subject}`,
    text,
    ...(html ? { html } : {}),
    // Answering the forward reaches the person who wrote the original.
    ...(original ? { replyTo: original.address } : {}),
    ...(message.attachments.length ? { attachments: message.attachments } : {}),
    headers: { [AUTO_HEADER]: 'forward' },
  };
}
