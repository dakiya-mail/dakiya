import { formatLocale } from './i18n';
import type { Draft, DraftAttachment, DraftInput, EmailDetail, Identity } from '@dakiya/shared';
import { senderName } from './format';
import { sanitizeEmailHtml } from './sanitize';
import { withAs } from './sign-ins';

/** A message being written. It mirrors a saved draft once the first save has happened. */
export interface ComposeDraft {
  id: string;
  identityId: string | undefined;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  /** The message as plain text, kept in step with `html` by the editor. */
  text: string;
  /** The message as written in the editor, with its formatting. Empty when nothing has been written. */
  html: string;
  /**
   * The message being answered or forwarded, with its own formatting, as cleaned HTML. It is kept out of
   * the editor, which would flatten it, and joined on beneath what was written when the draft is saved or sent.
   */
  quote?: string;
  /** Send it marked as important. */
  important?: boolean;
  /** Id of the message being answered. */
  inReplyTo?: string;
  /** Remind the writer this many days after sending if nobody has answered. */
  followUpDays?: number;
  /** Ask for a read receipt, and for delivery reports. */
  readReceipt?: boolean;
  deliveryReceipt?: boolean;
  /** Signing and encrypting with S/MIME chosen for this message; absent, as its sending address is set to. */
  smime?: { sign: boolean; encrypt: boolean };
  attachments: DraftAttachment[];
  /** A message whose attachments should be copied onto this draft when it opens (forwarding). */
  attachFrom?: string;
  /** True when the server already holds this draft. */
  saved: boolean;
}

/** `crypto.randomUUID` only exists on HTTPS and localhost; this works on plain HTTP too. */
export function uuid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = [...b].map((n) => n.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export { parseRecipients } from '@dakiya/shared';

/** The address in one entry of a recipient line, "Name <a@b.c>" or "a@b.c", in lower case. */
const addressIn = (entry: string) => (/<([^<>]+)>\s*$/.exec(entry.trim())?.[1] ?? entry).trim().toLowerCase();
const entriesOf = (line: string) => line.split(/[,;\n]+/).map((part) => part.trim()).filter(Boolean);

/** A recipient line with the addresses of `copies` added, each one not already on it. */
export function withCopies(line: string, copies: string | undefined): string {
  const have = new Set(entriesOf(line).map(addressIn));
  const added = entriesOf(copies ?? '').filter((entry) => {
    const address = addressIn(entry);
    if (have.has(address)) return false;
    have.add(address);
    return true;
  });
  return [...entriesOf(line), ...added].join(', ');
}

/**
 * A recipient line as it should be when the sending address changes: the copies the old address adds taken off,
 * and the new address's put on. Anyone typed in by hand stays.
 */
export function swapCopies(line: string, from: string | undefined, to: string | undefined): string {
  const old = new Set(entriesOf(from ?? '').map(addressIn));
  const kept = entriesOf(line).filter((entry) => !old.has(addressIn(entry)));
  return withCopies(kept.join(', '), to);
}

/**
 * Whether what someone wrote says a file is attached: "attached", "attachment", "enclosed" and the like, in
 * English and a few other languages. Only their own words count: quoted lines, and anything after the line
 * that introduces a quoted message, are left out.
 */
export function mentionsAttachment(text: string): boolean {
  const own: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(-{5,}\s*Forwarded message|On .{4,200} wrote:\s*$)/i.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    own.push(line);
  }
  return /\b(attach(ed|ment|ments|ing)?|enclosed|PFA|see the (file|document)s?|I('| ha)ve included the (file|document))\b|\b(anbei|im anhang|adjunto|adjunta|ci-joint|pi[eè]ce jointe|in allegato|allegato|bijlage|em anexo|anexo)\b/i.test(own.join('\n'));
}

function withSignature(identity: Identity | undefined): string {
  const signature = identity?.replySignature ?? identity?.signature;
  return signature ? `\n\n${signature}` : '';
}

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);

/** Plain text as simple HTML: a blank line starts a new paragraph, a single line break stays a line break. */
export function textToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .trim()
    .split(/\n{2,}/)
    .filter((block) => block.trim())
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/** An empty first line to type on, then the signature. Nothing at all when there is no signature. */
function signatureHtml(identity: Identity | undefined): string {
  const signature = signatureOf(identity);
  return signature ? `<p></p><div data-signature="">${signature}</div>` : '';
}

/** An address's signature as formatted text, or empty when it has none. A picture alone counts as a signature. */
export function signatureOf(identity: Identity | undefined): string {
  if (!identity) return '';
  // A team mailbox's, as it goes on the reader's own replies: their name filled in.
  const html = identity.replySignatureHtml ?? identity.signatureHtml;
  const text = identity.replySignature ?? identity.signature;
  return html || (text ? textToHtml(text) : '');
}

/** Where a picture attached to a draft can be loaded from while the message is written. */
export const draftPictureUrl = (draftId: string, attachmentId: string) => withAs(`/api/drafts/${draftId}/attachments/${attachmentId}`);

/** Pictures that can be placed in the text of a message. */
export const isInlinePicture = (type: string) => /^image\/(png|jpe?g|gif|webp)$/i.test(type);

/**
 * The editor's HTML made ready to send. Mail programs collapse an empty
 * paragraph to nothing, so blank lines are given a line break to hold them open.
 */
export function htmlForSending(html: string): string {
  const withBreaks = html.replace(/<p><\/p>/g, '<p><br></p>');
  if (!/<(table|img|blockquote)\b/i.test(withBreaks)) return withBreaks;
  // Mail apps ignore style sheets, so the look of tables and resized pictures is written on the elements themselves.
  const doc = new DOMParser().parseFromString(`<body>${withBreaks}</body>`, 'text/html');
  const add = (element: Element, css: string) => element.setAttribute('style', `${css}${element.getAttribute('style') ? `;${element.getAttribute('style')}` : ''}`);
  doc.querySelectorAll('table').forEach((table) => add(table, 'border-collapse:collapse;margin:0 0 .6em'));
  doc.querySelectorAll('td, th').forEach((cell) => add(cell, 'border:1px solid #c8c8c8;padding:4px 8px;vertical-align:top;text-align:left'));
  doc.querySelectorAll('td > p, th > p').forEach((p) => add(p, 'margin:0'));
  doc.querySelectorAll('img[width]').forEach((img) => add(img, 'max-width:100%;height:auto'));
  doc.querySelectorAll('blockquote').forEach((quote) => add(quote, QUOTE_STYLE));
  return doc.body.innerHTML;
}

export function newDraft(identities: Identity[], preferredAccountId?: string): ComposeDraft {
  const identity =
    identities.find((i) => i.accountId === preferredAccountId && i.isDefault) ??
    identities.find((i) => i.accountId === preferredAccountId) ??
    identities[0];
  return {
    id: uuid(),
    identityId: identity?.id,
    to: '',
    cc: withCopies('', identity?.autoCc),
    bcc: withCopies('', identity?.autoBcc),
    subject: '',
    text: withSignature(identity),
    html: signatureHtml(identity),
    attachments: [],
    saved: false,
  };
}

/** Readable text from an HTML message, for quoting. Nothing in the markup is run or loaded. */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('style, script, head, title').forEach((node) => node.remove());
  doc.querySelectorAll('br').forEach((node) => node.replaceWith('\n'));
  doc.querySelectorAll('p, div, tr, li, h1, h2, h3, h4, h5, h6, blockquote').forEach((node) => node.append('\n'));
  return (doc.body.textContent ?? '')
    .replace(/[ \t ]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function bodyText(email: EmailDetail): string {
  return (email.text ?? (email.html ? htmlToText(email.html) : email.preview)).trimEnd();
}

/** The identity a response should come from: the address the message was sent to, when it is one of ours. */
function respondingIdentity(email: EmailDetail, identities: Identity[]): Identity | undefined {
  const inAccount = identities.filter((i) => i.accountId === email.accountId);
  // Following up one's own message: from the address it was sent from.
  const sent = new Set(email.from.map((a) => a.address.toLowerCase()));
  const own = inAccount.find((i) => sent.has(i.address.toLowerCase()));
  if (own) return own;
  const received = new Set([...email.to, ...email.cc].map((a) => a.address.toLowerCase()));
  return inAccount.find((i) => received.has(i.address.toLowerCase())) ?? inAccount.find((i) => i.isDefault) ?? inAccount[0];
}

const formatWhen = (iso: string) => new Date(iso).toLocaleString(formatLocale(), { dateStyle: 'medium', timeStyle: 'short' });
const formatAddresses = (list: EmailDetail['from']) => list.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', ');

/**
 * A reply quoting the original. `all` also copies in everyone else the message
 * went to, leaving out the user's own addresses.
 */
const QUOTE_OPEN = '<div data-dakiya-quote="1">';
/** A message this large is quoted as plain text instead, to keep the reply a sensible size. */
const QUOTE_LIMIT = 400_000;

/** Someone else's HTML made fit to send on: nothing that runs, no page-wide styles, no pictures that were embedded in it. */
function cleanQuote(html: string): string {
  // In a document of its own that loads nothing: in this page's, each picture would be fetched from its sender the moment
  // it is read in, telling them who replied, from where and when, though pictures were never shown.
  const holder = document.implementation.createHTMLDocument('').createElement('div');
  holder.innerHTML = sanitizeEmailHtml(html, []).body;
  // A style block would restyle the whole reply in the recipient's mail app; styles set on the elements themselves stay.
  holder.querySelectorAll('style').forEach((node) => node.remove());
  // Embedded pictures were attachments of the original and are not carried along; ones on the web stay as links to them.
  holder.querySelectorAll('img').forEach((img) => {
    if (!/^https?:\/\//i.test(img.getAttribute('src') ?? '')) img.remove();
  });
  return holder.innerHTML;
}

/** The original of a reply or forward with its formatting, or undefined when it has none worth keeping. */
function formattedOriginal(email: EmailDetail): string | undefined {
  if (!email.html || email.html.length > QUOTE_LIMIT) return undefined;
  const clean = cleanQuote(email.html);
  return clean.trim() ? clean : undefined;
}

/** What was written in the editor with the quoted original joined on beneath it, as it is saved and sent. */
export function withQuote(html: string, quote: string | undefined): string {
  return quote ? `${html}${QUOTE_OPEN}${quote}</div>` : html;
}

/** The reverse of `withQuote`: a saved draft's HTML as the part to edit and the part quoted. */
export function splitQuote(html: string): { html: string; quote?: string } {
  const at = html.lastIndexOf(QUOTE_OPEN);
  const end = html.lastIndexOf('</div>');
  if (at === -1 || end < at) return { html };
  // Cleaned again on the way back in: a saved draft is not taken on trust.
  return { html: html.slice(0, at), quote: cleanQuote(html.slice(at + QUOTE_OPEN.length, end)) };
}

/** The plain-text version of a draft, with the quoted original's words beneath what was written. */
export function textWithQuote(draft: Pick<ComposeDraft, 'text' | 'quote'>): string {
  return draft.quote ? `${draft.text.trimEnd()}\n\n${htmlToText(draft.quote)}\n` : draft.text;
}

/** How a quoted original is set off from the reply above it. Written on the element, since mail apps ignore style sheets. */
const QUOTE_STYLE = 'margin:0 0 0 .8ex;border-left:1px solid currentColor;padding-left:1ex';

export function replyDraft(email: EmailDetail, identities: Identity[], mode: 'reply' | 'all' = 'reply'): ComposeDraft {
  const identity = respondingIdentity(email, identities);
  const target = email.replyTo[0] ?? email.from[0];
  const quoted = bodyText(email)
    .split('\n')
    .map((line) => (line.startsWith('>') ? `>${line}` : `> ${line}`))
    .join('\n');

  const original = formattedOriginal(email);
  const wrote = `On ${escapeHtml(formatWhen(email.receivedAt))}, ${escapeHtml(senderName(email.from))} wrote:`;

  const mine = new Set(identities.map((i) => i.address.toLowerCase()));
  // Each address once, leaving out the user's own and any already chosen.
  const distinct = (list: EmailDetail['to'], taken: string[]) =>
    list
      .map((a) => a.address)
      .filter((address, index, all) => {
        const lower = address.toLowerCase();
        return !mine.has(lower) && !taken.some((t) => t.toLowerCase() === lower) && all.findIndex((x) => x.toLowerCase() === lower) === index;
      });
  // Answering one's own message (a follow-up, or the team's last reply) goes to whom it was sent, as other mail apps do;
  // only a message to oneself goes back to oneself.
  const fromSelf = email.from.some((a) => mine.has(a.address.toLowerCase()));
  const resent = fromSelf ? distinct(email.to, []) : [];
  const recipients = resent.length > 0 ? resent : target ? [target.address] : [];
  const others = mode === 'all' ? distinct(resent.length > 0 ? email.cc : [...email.to, ...email.cc], recipients) : [];

  return {
    id: uuid(),
    identityId: identity?.id,
    to: recipients.join(', '),
    cc: withCopies(others.join(', '), identity?.autoCc),
    bcc: withCopies('', identity?.autoBcc),
    subject: /^re:/i.test(email.subject) ? email.subject : `Re: ${email.subject}`,
    ...(original
      ? {
          // The original keeps its formatting, beneath the editor; only the signature is in the editor itself.
          text: withSignature(identity),
          html: signatureHtml(identity) || '<p></p>',
          quote: `<p>${wrote}</p><blockquote style="${QUOTE_STYLE}">${original}</blockquote>`,
        }
      : {
          text: `${withSignature(identity)}\n\nOn ${formatWhen(email.receivedAt)}, ${senderName(email.from)} wrote:\n${quoted}\n`,
          // An empty line to type on, the signature, then the original set off as a quotation.
          html: `${signatureHtml(identity) || '<p></p>'}<p>${wrote}</p><blockquote>${textToHtml(bodyText(email))}</blockquote>`,
        }),
    inReplyTo: email.id,
    attachments: [],
    saved: false,
  };
}

/** A new message carrying the original's text and, once opened, its attachments. */
export function forwardDraft(email: EmailDetail, identities: Identity[]): ComposeDraft {
  const identity = respondingIdentity(email, identities);
  const header = [
    '---------- Forwarded message ----------',
    `From: ${formatAddresses(email.from)}`,
    `Date: ${formatWhen(email.receivedAt)}`,
    `Subject: ${email.subject}`,
    `To: ${formatAddresses(email.to)}`,
    ...(email.cc.length ? [`Cc: ${formatAddresses(email.cc)}`] : []),
  ].join('\n');
  const original = formattedOriginal(email);

  return {
    id: uuid(),
    identityId: identity?.id,
    to: '',
    cc: withCopies('', identity?.autoCc),
    bcc: withCopies('', identity?.autoBcc),
    subject: /^fwd?:/i.test(email.subject) ? email.subject : `Fwd: ${email.subject}`,
    ...(original
      ? { text: withSignature(identity), html: signatureHtml(identity) || '<p></p>', quote: `${textToHtml(header)}${original}` }
      : {
          text: `${withSignature(identity)}\n\n${header}\n\n${bodyText(email)}\n`,
          html: `${signatureHtml(identity) || '<p></p>'}${textToHtml(header)}${textToHtml(bodyText(email))}`,
        }),
    attachments: [],
    ...(email.attachments.some((a) => !a.inline) ? { attachFrom: email.id } : {}),
    saved: false,
  };
}

/** Reopens a draft saved earlier, here or on another device. */
export function fromSaved(draft: Draft): ComposeDraft {
  // A draft from before formatting existed has only text; it opens as plain paragraphs.
  const parts = splitQuote(draft.html ?? textToHtml(draft.text));
  return {
    id: draft.id,
    identityId: draft.identityId,
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
    // With a quotation set aside, the text is what the editor holds; the quotation's words are added back on saving.
    text: parts.quote ? htmlToText(parts.html) : draft.text,
    html: parts.html,
    ...(parts.quote ? { quote: parts.quote } : {}),
    ...(draft.important ? { important: true } : {}),
    ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo } : {}),
    ...(draft.followUpDays ? { followUpDays: draft.followUpDays } : {}),
    ...(draft.readReceipt ? { readReceipt: true } : {}),
    ...(draft.deliveryReceipt ? { deliveryReceipt: true } : {}),
    ...(draft.smime ? { smime: draft.smime } : {}),
    attachments: draft.attachments,
    saved: true,
  };
}

/** The part of a draft that is written to the server. */
export function toInput(draft: ComposeDraft): DraftInput {
  return {
    ...(draft.identityId ? { identityId: draft.identityId } : {}),
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
    text: textWithQuote(draft),
    ...(draft.html || draft.quote ? { html: withQuote(draft.html, draft.quote) } : {}),
    ...(draft.important ? { important: true } : {}),
    ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo } : {}),
    ...(draft.followUpDays ? { followUpDays: draft.followUpDays } : {}),
    ...(draft.readReceipt ? { readReceipt: true } : {}),
    ...(draft.deliveryReceipt ? { deliveryReceipt: true } : {}),
    ...(draft.smime ? { smime: draft.smime } : {}),
  };
}

/**
 * The address still being typed on a recipient line (the part after the last
 * comma or semicolon) and the addresses already entered before it.
 */
export function typedRecipient(line: string): { term: string; others: Set<string> } {
  const cut = Math.max(line.lastIndexOf(','), line.lastIndexOf(';')) + 1;
  const others = line
    .slice(0, cut)
    .split(/[,;]/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  return { term: line.slice(cut).trim(), others: new Set(others) };
}

/**
 * The name being typed after an @ that starts a word, at the end of the words before the cursor: "ask @pri" is
 * "pri", and a lone "@" is "". An address being written (me@exam) is not one, nor an @ followed by a space.
 */
export function mentionTyped(before: string): string | undefined {
  return /(?:^|[\s([{"'“‘])@([\p{L}\p{M}\p{N}._'’-]{0,40})$/u.exec(before)?.[1];
}

/** The To line with someone mentioned added to it, unless they are already on it, or in Cc or Bcc. */
export function withMentioned(to: string, address: string, others: string[] = []): string {
  const on = (line: string) =>
    line.split(/[,;\n]+/).some((part) => (/<([^<>]+)>\s*$/.exec(part.trim())?.[1] ?? part).trim().toLowerCase() === address.toLowerCase());
  if ([to, ...others].some(on)) return to;
  const kept = to.trim().replace(/[,;]$/, '').trimEnd();
  return `${kept}${kept ? ', ' : ''}${address}, `;
}

/** The line with the address being typed replaced by a chosen one, ready for the next address. */
export function completeRecipient(line: string, address: string): string {
  const cut = Math.max(line.lastIndexOf(','), line.lastIndexOf(';')) + 1;
  const before = line.slice(0, cut).trimEnd();
  return `${before}${before ? ' ' : ''}${address}, `;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The fields a template can hold, filled in when it is used: about the first recipient, the writer, and today. */
export const TEMPLATE_FIELDS = ['first name', 'name', 'email', 'company', 'my name', 'my first name', 'date'] as const;
export type TemplateField = (typeof TEMPLATE_FIELDS)[number];

/**
 * Fills a template's fields, written as {first name} and so on. A field with nothing known for it is left as
 * written, so the writer sees it and fills it in. `html` says the text is HTML, so values are escaped.
 */
export function fillTemplate(text: string, values: Partial<Record<TemplateField, string>>, html: boolean): string {
  return text.replace(/\{(first name|name|email|company|my name|my first name|date)\}/gi, (whole, field: string) => {
    const value = values[field.toLowerCase() as TemplateField]?.trim();
    return value ? (html ? escapeHtml(value) : value) : whole;
  });
}

/** What a template's fields are filled with, from the first address on the To line, the sender and the date. */
export function templateValues(
  toLine: string,
  sender: { name: string } | undefined,
  contacts: { name: string; email: string; company: string }[],
  today = new Date(),
): Partial<Record<TemplateField, string>> {
  const first = toLine.split(/[,;\n]+/).map((part) => part.trim()).find(Boolean) ?? '';
  const typed = /^(.*?)\s*<([^<>]+)>\s*$/.exec(first);
  const email = (typed?.[2] ?? first).trim();
  const contact = email ? contacts.find((c) => c.email.toLowerCase() === email.toLowerCase()) : undefined;
  const name = (typed?.[1]?.replace(/^"|"$/g, '').trim() || contact?.name || '').trim();
  const myName = sender?.name.trim() ?? '';
  return {
    ...(name ? { name, 'first name': name.split(/\s+/)[0]! } : {}),
    ...(email.includes('@') ? { email } : {}),
    ...(contact?.company ? { company: contact.company } : {}),
    ...(myName ? { 'my name': myName, 'my first name': myName.split(/\s+/)[0]! } : {}),
    date: today.toLocaleDateString(formatLocale(), { day: 'numeric', month: 'long', year: 'numeric' }),
  };
}
