import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import MailComposer from 'nodemailer/lib/mail-composer';
import type Mail from 'nodemailer/lib/mailer';
import { PSTFile, type PSTFolder, type PSTMessage } from 'pst-extractor';

/** The kinds of file mail can be imported from. */
export type MailFileKind = 'mbox' | 'eml' | 'pst';

/** One message read from a file, ready to be put into a folder. */
export interface FileMessage {
  /** Folders inside the file it sat in, outermost first; empty for a file that has none. */
  folder: string[];
  raw: Buffer;
  flags: string[];
  date?: Date;
  /** What tells this message apart from others, so importing the same file twice copies nothing twice. */
  key: string;
}

/** Tells what a file holds from its first bytes, falling back to its name. Undefined when it is none of the kinds. */
export async function detectMailFile(path: string, name: string): Promise<MailFileKind | undefined> {
  const handle = await open(path, 'r');
  const head = Buffer.alloc(1024);
  const { bytesRead } = await handle.read(head, 0, head.length, 0).finally(() => handle.close());
  const start = head.subarray(0, bytesRead);
  if (start.subarray(0, 4).toString('latin1') === '!BDN') return 'pst';
  if (start.subarray(0, 5).toString('latin1') === 'From ') return 'mbox';
  // A single message starts with headers: a name, a colon, then a value.
  const text = start.toString('latin1');
  if (/^[\x21-\x39\x3b-\x7e]+:[^\r\n]*\r?\n/.test(text) && /^(from|date|subject|received|return-path|message-id|mime-version|to|delivered-to|x-[\w-]+):/im.test(text)) {
    return /\.mbox$/i.test(name) ? undefined : 'eml';
  }
  return undefined;
}

/** The header block of a message as text, folded lines joined, for reading a few values from. */
function headerBlock(raw: Buffer): string {
  const end = raw.indexOf('\r\n\r\n');
  return raw.subarray(0, end < 0 ? Math.min(raw.length, 64 * 1024) : end).toString('latin1').replace(/\r\n[ \t]+/g, ' ');
}

function header(block: string, name: string): string | undefined {
  const match = new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(block);
  return match?.[1]?.trim();
}

const keyOf = (block: string, raw: Buffer) => header(block, 'message-id')?.toLowerCase() || `sha256:${createHash('sha256').update(raw).digest('hex')}`;

function parseDate(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value.replace(/\s*\([^)]*\)\s*$/, ''));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * Read marks and flags as the program that wrote the file kept them. Old mail being brought in is taken as read
 * unless the file says otherwise, so an archive does not arrive as thousands of unread messages.
 */
export function flagsFromHeaders(block: string): string[] {
  let seen = true;
  let flagged = false;
  let answered = false;
  const status = header(block, 'status');
  if (status !== undefined) seen = status.includes('R');
  const extra = header(block, 'x-status');
  if (extra !== undefined) {
    flagged = extra.includes('F');
    answered = extra.includes('A');
  }
  // Thunderbird: a hexadecimal number of bits.
  const mozilla = header(block, 'x-mozilla-status');
  if (mozilla && /^[0-9a-f]{1,4}$/i.test(mozilla)) {
    const bits = parseInt(mozilla, 16);
    seen = (bits & 0x1) !== 0;
    answered = (bits & 0x2) !== 0;
    flagged = (bits & 0x4) !== 0;
  }
  // Gmail's Takeout: labels, among them Unread and Starred.
  const labels = header(block, 'x-gmail-labels');
  if (labels !== undefined) {
    const list = labels.split(',').map((label) => label.trim().toLowerCase());
    seen = !list.includes('unread');
    flagged = flagged || list.includes('starred');
  }
  return [...(seen ? ['\\Seen'] : []), ...(flagged ? ['\\Flagged'] : []), ...(answered ? ['\\Answered'] : [])];
}

function fromRaw(raw: Buffer, folder: string[] = [], fallbackDate?: Date): FileMessage {
  const block = headerBlock(raw);
  const date = parseDate(header(block, 'date')) ?? fallbackDate;
  return { folder, raw, flags: flagsFromHeaders(block), ...(date ? { date } : {}), key: keyOf(block, raw) };
}

/** Lines of a file as bytes, without their line ends, read a piece at a time so a file of any size can be read. */
async function* lines(path: string): AsyncGenerator<Buffer> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 }) as AsyncIterable<Buffer>) {
    const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let start = 0;
    for (let end = data.indexOf(10, start); end >= 0; end = data.indexOf(10, start)) {
      yield data.subarray(start, end > start && data[end - 1] === 13 ? end - 1 : end);
      start = end + 1;
    }
    rest = Buffer.from(data.subarray(start));
  }
  if (rest.length) yield rest;
}

const FROM_LINE = Buffer.from('From ');
const isFromLine = (line: Buffer) => line.length >= 5 && line.subarray(0, 5).equals(FROM_LINE);

/**
 * Messages of an mbox file, as Gmail's Takeout, Thunderbird and Apple Mail write them: each starts with a line
 * "From sender date", after an empty line. Lines in a message that began with "From " were written with a ">" in
 * front, which is taken off again.
 */
export async function* readMbox(path: string): AsyncGenerator<FileMessage> {
  let current: Buffer[] | undefined;
  let fromLine = '';
  let blank = true;
  const finish = (): FileMessage | undefined => {
    if (!current) return undefined;
    // The empty line before the next "From " belongs to the file, not the message.
    while (current.length && current[current.length - 1]!.length === 0) current.pop();
    if (!current.length) return undefined;
    const raw = Buffer.concat(current.flatMap((line) => [line, CRLF]));
    return fromRaw(raw, [], parseDate(fromLine.split(/\s+/).slice(2).join(' ')));
  };
  for await (const line of lines(path)) {
    if (blank && isFromLine(line)) {
      const done = finish();
      if (done) yield done;
      current = [];
      fromLine = line.toString('latin1');
      blank = false;
      continue;
    }
    blank = line.length === 0;
    if (!current) continue;
    current.push(/^>+From /.test(line.subarray(0, 64).toString('latin1')) ? line.subarray(1) : line);
  }
  const last = finish();
  if (last) yield last;
}

const CRLF = Buffer.from('\r\n');

/** How many messages an mbox file holds, counted quickly before they are copied. */
export async function countMbox(path: string): Promise<number> {
  let count = 0;
  let blank = true;
  for await (const line of lines(path)) {
    if (blank && isFromLine(line)) count += 1;
    blank = line.length === 0;
  }
  return count;
}

/** A single message saved as a file. */
export async function* readEml(path: string): AsyncGenerator<FileMessage> {
  const parts: Buffer[] = [];
  for await (const line of lines(path)) parts.push(line, CRLF);
  yield fromRaw(Buffer.concat(parts));
}

/** Outlook folders whose contents are not worth bringing over, as in copying between accounts. */
const SKIPPED_PST_FOLDERS = new Set(['deleted items', 'junk email', 'junk e-mail', 'drafts', 'outbox', 'sync issues', 'conversation action settings', 'quick step settings']);

const address = (value: string | undefined) => (value && value.includes('@') ? value.trim() : undefined);

/** Who a message is from, To and Cc, from what Outlook kept of the internet headers when it has no plain address. */
function pstSender(message: PSTMessage, block: string): Mail.Address | string {
  const plain = address(message.senderEmailAddress) ?? address(message.sentRepresentingEmailAddress);
  if (plain) return { name: message.senderName || '', address: plain };
  return header(block, 'from') ?? (message.senderName || 'Unknown sender');
}

/** Builds a standard message from one Outlook keeps in its own form. Messages attached to it are built too, to a few levels. */
export async function pstToMime(message: PSTMessage, depth = 0): Promise<Buffer> {
  const block = (message.transportMessageHeaders || '').replace(/\r?\n[ \t]+/g, ' ');
  const to: Mail.Address[] = [];
  const cc: Mail.Address[] = [];
  for (let i = 0; i < message.numberOfRecipients; i += 1) {
    const recipient = message.getRecipient(i);
    const where = recipient?.recipientType === 2 ? cc : recipient?.recipientType === 1 ? to : undefined;
    const plain = address(recipient?.smtpAddress) ?? address(recipient?.emailAddress);
    if (where && recipient && plain) where.push({ name: recipient.displayName || '', address: plain });
  }
  const attachments: Mail.Attachment[] = [];
  for (let i = 0; i < message.numberOfAttachments; i += 1) {
    const attachment = message.getAttachment(i);
    const embedded = attachment.embeddedPSTMessage;
    if (embedded) {
      if (depth < 3) attachments.push({ filename: `${(embedded.subject || 'Message').replace(/[\\/:*?"<>|]/g, '-')}.eml`, content: await pstToMime(embedded, depth + 1), contentType: 'message/rfc822' });
      continue;
    }
    const stream = attachment.fileInputStream;
    if (!stream) continue;
    const content = Buffer.alloc(attachment.filesize);
    stream.readCompletely(content);
    attachments.push({
      filename: attachment.longFilename || attachment.filename || 'attachment',
      content,
      ...(attachment.mimeTag ? { contentType: attachment.mimeTag } : {}),
      ...(attachment.contentId ? { cid: attachment.contentId } : {}),
    });
  }
  const date = message.messageDeliveryTime ?? message.clientSubmitTime ?? parseDate(header(block, 'date'));
  const references = header(block, 'references');
  const options: Mail.Options = {
    from: pstSender(message, block),
    ...(to.length ? { to } : header(block, 'to') ? { to: header(block, 'to') } : {}),
    ...(cc.length ? { cc } : header(block, 'cc') ? { cc: header(block, 'cc') } : {}),
    subject: message.subject || '',
    ...(date ? { date } : {}),
    ...(message.internetMessageId ? { messageId: message.internetMessageId } : {}),
    ...(message.inReplyToId ? { inReplyTo: message.inReplyToId } : {}),
    ...(references ? { references } : {}),
    ...(message.body ? { text: message.body } : {}),
    ...(message.bodyHTML ? { html: message.bodyHTML } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
  return new MailComposer(options).compile().build();
}

/** Mail, meeting requests and answers to them among it (shown in Outlook as mail, and brought in as mail without their calendar part). */
const isMail = (message: { messageClass?: string }) => /^IPM\.(Note|Schedule\.Meeting)(\.|$)/i.test(message.messageClass ?? '');

/**
 * Wrapper folders Outlook puts above the real ones: "Top of Personal Folders" in a .pst, and in a mailbox's own file
 * (an .ost, kept for Exchange or Outlook.com) "Root - Mailbox" and the IPM_SUBTREE below it, which holds the folders
 * a person sees.
 */
const wrapper = (name: string) => name === '' || /^top of /i.test(name) || /^root - mailbox$/i.test(name) || /^ipm_subtree$/i.test(name);

function* pstFolders(folder: PSTFolder, path: string[]): Generator<{ folder: PSTFolder; path: string[] }> {
  yield { folder, path };
  if (!folder.hasSubfolders) return;
  const children = folder.getSubFolders();
  // Where there is an IPM_SUBTREE, only it: beside it are Outlook's search folders (Reminders, among them, holds
  // copies of mail kept elsewhere), its views and settings, and other people's public folders.
  const seen = children.filter((child) => /^ipm_subtree$/i.test(child.displayName.trim()));
  for (const child of seen.length ? seen : children) {
    const name = child.displayName.trim();
    if (path.length === 0 && (SKIPPED_PST_FOLDERS.has(name.toLowerCase()) || /^root - public$/i.test(name))) continue;
    yield* pstFolders(child, wrapper(name) && path.length === 0 ? path : [...path, name]);
  }
}

/** How many items an Outlook file's mail folders hold. Some of them may be calendar entries or contacts, which are passed over. */
export function countPst(path: string): number {
  const file = new PSTFile(path);
  try {
    let count = 0;
    for (const { folder } of pstFolders(file.getRootFolder(), [])) count += folder.contentCount;
    return count;
  } finally {
    file.close();
  }
}

/** Mail in an Outlook data file, folder by folder. Calendar entries, contacts and tasks are passed over. */
export async function* readPst(path: string): AsyncGenerator<FileMessage | { skipped: true }> {
  const file = new PSTFile(path);
  try {
    for (const { folder, path: where } of pstFolders(file.getRootFolder(), [])) {
      if (folder.contentCount === 0) continue;
      folder.moveChildCursorTo(0);
      for (let item = folder.getNextChild() as PSTMessage | null; item; item = folder.getNextChild() as PSTMessage | null) {
        if (!isMail(item)) {
          yield { skipped: true };
          continue;
        }
        const raw = await pstToMime(item);
        const date = item.messageDeliveryTime ?? item.clientSubmitTime ?? undefined;
        const key = item.internetMessageId?.toLowerCase() || `sha256:${createHash('sha256').update(raw).digest('hex')}`;
        yield { folder: where, raw, flags: item.isRead ? ['\\Seen'] : [], ...(date ? { date } : {}), key };
        // Reading an Outlook file blocks; let other requests in between messages.
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  } finally {
    file.close();
  }
}

/** Every message in a file of the given kind, with how many it holds. */
export async function openMailFile(path: string, kind: MailFileKind): Promise<{ total: number; messages: AsyncGenerator<FileMessage | { skipped: true }> }> {
  if (kind === 'eml') return { total: 1, messages: readEml(path) };
  if (kind === 'mbox') return { total: await countMbox(path), messages: readMbox(path) };
  return { total: countPst(path), messages: readPst(path) };
}
