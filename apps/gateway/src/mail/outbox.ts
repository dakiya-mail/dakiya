import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parseRecipients, type AccountKind, type Attribution, type SmimeSignHere, type TeamChange } from '@dakiya/shared';
import type { FastifyReply } from 'fastify';
import type { AccountRow, CredentialStore } from '../credentials.js';
import type { Sql } from '../db.js';
import { describeError, type SyncService } from '../sync.js';
import type { EventHub } from '../watch.js';
import type { MailCredentials, OutgoingMessage } from './backend.js';
import { buildMessage, sendMessage } from './imap.js';
import type { Smime } from './smime.js';
import { conversationForSending, dakiyaMessageId, recordSent } from './conversations.js';
import { collision, conversationOfReply, describeChanges } from './collision.js';
import { fillSenderName, fromNameFor, replyNameOf } from './attribution.js';
import type { DraftMirror } from './drafts-mirror.js';
import type { SessionPool } from './pool.js';
import { reaches } from '../access.js';
import { loadUser } from '../auth.js';
import { mailSendAllowed } from '../permissions.js';
import { filled, say, type Said } from '../said.js';

/** Mail servers that put a copy of what is sent through them in Sent themselves. */
export const serverFilesSent = (kind: string) => kind === 'gmail' || kind === 'microsoft';

/** A message ready to go out: who it is from, who it is to, and what it says. */
export interface Outgoing {
  identityId: string;
  /** A reply in a team conversation: when its writer last looked at it. It is stopped if anything came in since. */
  seen?: string | undefined;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  /** The formatted version, sent alongside the plain text. */
  html?: string | undefined;
  /** Marks the message as important for whoever receives it. */
  important?: boolean | undefined;
  /** An invitation, an answer or a cancelling, sent as a calendar part. */
  calendar?: { method: 'REQUEST' | 'REPLY' | 'CANCEL'; content: string } | undefined;
  /** Id of the message being answered, so the reply joins its conversation. */
  inReplyTo?: string | undefined;
  /** The saved draft it was written in: its attachments are sent, and it is removed afterwards. */
  draftId?: string | undefined;
  /** An event whose invitation this is: the files attached to it that Dakiya holds go with it. */
  eventId?: string | undefined;
  /** Remind the writer this many days after sending if nobody has answered by then. */
  followUpDays?: number | undefined;
  /** Asks for a read receipt from the recipients' mail apps. */
  readReceipt?: boolean | undefined;
  /** Asks the mail servers on the way for delivery reports, where they support them. */
  deliveryReceipt?: boolean | undefined;
  /** Kept on Dakiya, to be read by following a link, instead of sent: for this many days, with a password if one is given. */
  protect?: { days: number; password?: string | undefined } | undefined;
  /** Signed and/or encrypted with S/MIME; absent, as the sending address is set to. */
  smime?: { sign: boolean; encrypt: boolean } | undefined;
  /**
   * Made by the server, not written in a browser (a calendar invitation, an unsubscribe): from an address whose key is
   * kept in a browser, nobody is there to sign it, so it goes unsigned unless an administrator requires signing.
   */
  unattended?: boolean | undefined;
  /** Signed in a browser holding the key: the content it was given to sign, found by its SHA-256, and the signature. */
  smimeSigned?: { digest: string; signature: string } | undefined;
  /** The same, kept with a message held back or sent later: the content itself, and the signature. */
  smimeSignedContent?: { entity: Buffer; signature: Buffer } | undefined;
  /** A read receipt for a message received: sent as a disposition notification (RFC 8098) instead of a body. */
  receipt?: { originalMessageId?: string | undefined; finalRecipient: string; text: string } | undefined;
}

export type DeliveryResult =
  | { ok: true }
  | {
      ok: false;
      status: number;
      error: string;
      message: string;
      vars?: Record<string, string>;
      collision?: { changes: TeamChange[]; asOf: string };
      /** To be signed in the browser that holds the sender's key: the content, as it is to be signed, and the address. */
      signHere?: { entity: Buffer; address: string };
    };

/** A signature made in a browser, as it is sent with a message: which content (SHA-256, hex) and the signature (base64). */
export const smimeSignedBody = z.object({ digest: z.string().regex(/^[0-9a-f]{64}$/), signature: z.string().max(200_000) });

/** The reply that asks the browser to sign: the content to sign, in base64, and the sending address. */
export function signHere(reply: FastifyReply, result: Extract<DeliveryResult, { ok: false }>): FastifyReply {
  // Its message as fail() gives one, so an app that cannot sign says it in the reader's language.
  return reply.code(409).send({
    error: 'smime_sign_here',
    message: filled(result.message, result.vars),
    ...(result.vars ? { template: result.message, vars: result.vars } : {}),
    entity: result.signHere!.entity.toString('base64'),
    address: result.signHere!.address,
  } satisfies SmimeSignHere);
}

/** Content given to a browser to sign is kept this long, for the signature to come back. */
const SIGNING_MINUTES = 15;
/** And at most this much of it, all people together; the oldest goes first. */
const SIGNING_BYTES = 256 * 1024 * 1024;

export interface OutboxDeps {
  sql: Sql;
  credentials: CredentialStore;
  pool: SessionPool;
  sync: SyncService;
  events: EventHub;
  log?: { warn: (obj: object, msg: string) => void };
  /** Removes a sent draft's copy from the mail server's Drafts folder. */
  drafts?: Pick<DraftMirror, 'remove'>;
  /** Replaced in tests. */
  send?: (creds: MailCredentials, message: OutgoingMessage) => Promise<Buffer>;
  /** Keeps a protected message on Dakiya, returning what is sent in its place. Absent when the server cannot (no PUBLIC_URL). */
  protect?: (userId: string, message: { sender: string; recipients: string; subject: string; text: string; html?: string | undefined; days: number; password?: string | undefined }) => Promise<{ id: string; text: string; html: string }>;
  /** Signs and encrypts with S/MIME. */
  smime?: Pick<Smime, 'wrap' | 'rules' | 'hasKey' | 'signsInBrowser' | 'policy'>;
  /** Takes back a protected message whose notice could not be sent. */
  unprotect?: (id: string) => Promise<void>;
  /** Tells the writer, wherever they are, that a scheduled message could not go. */
  onSendFailed?: (userId: string, subject: string, reason: string, held?: boolean) => void;
}

interface DueDraft {
  id: string;
  user_id: string;
  identity_id: string | null;
  to_line: string;
  cc_line: string;
  bcc_line: string;
  subject: string;
  body: string;
  body_html: string | null;
  important: boolean;
  in_reply_to: string | null;
  follow_up_days: number | null;
  read_receipt: boolean;
  delivery_receipt: boolean;
  team_seen: string | null;
  smime_sign: boolean | null;
  smime_encrypt: boolean | null;
  smime_entity: Buffer | null;
  smime_signature: Buffer | null;
}

/** How long a claimed send may take before another attempt is allowed, should the server stop mid-send. */
const CLAIM_MINUTES = 10;

/**
 * Rewrites the pictures placed in a message's text from the draft's own address
 * for them to a reference to the attached file, and says which attachments those are.
 */
export function inlinePictures(html: string | undefined, draftId: string | undefined, attachmentIds: string[]): { html: string | undefined; cids: Map<string, string> } {
  const cids = new Map<string, string>();
  if (!html || !draftId) return { html, cids };
  let rewritten = html;
  for (const id of attachmentIds) {
    const address = `/api/drafts/${draftId}/attachments/${id}`;
    if (!rewritten.includes(address)) continue;
    const cid = `${id}@dakiya`;
    cids.set(id, cid);
    rewritten = rewritten.split(address).join(`cid:${cid}`);
  }
  return { html: rewritten, cids };
}

/** At most this many pictures carried inside the text (as a signature's are) become attachments, each up to this size. */
const EMBEDDED_LIMIT = { count: 20, bytes: 512 * 1024 };

/**
 * Pictures carried inside the text itself, as `data:` addresses (a signature's pictures are kept that way),
 * become pictures attached to the message, since many mail apps refuse to show `data:` pictures. Others are
 * left as they are; ones too large or of another type are removed rather than sent in a form that will not show.
 */
export function embeddedPictures(html: string | undefined): { html: string | undefined; files: { filename: string; contentType: string; content: Buffer; cid: string }[] } {
  const files: { filename: string; contentType: string; content: Buffer; cid: string }[] = [];
  if (!html || !html.includes('data:')) return { html, files };
  const rewritten = html.replace(/(<img\b[^>]*?\bsrc=)(["'])data:([^;,"']+);base64,([A-Za-z0-9+/=\s]+)\2/gi, (_match, before: string, quote: string, type: string, data: string) => {
    const kind = /^image\/(png|jpeg|gif|webp)$/i.exec(type.trim())?.[1]?.toLowerCase();
    const content = Buffer.from(data.replace(/\s+/g, ''), 'base64');
    if (!kind || content.length === 0 || content.length > EMBEDDED_LIMIT.bytes || files.length >= EMBEDDED_LIMIT.count) return `${before}${quote}${quote}`;
    const cid = `${randomUUID()}@dakiya`;
    files.push({ filename: `picture-${files.length + 1}.${kind === 'jpeg' ? 'jpg' : kind}`, contentType: `image/${kind}`, content, cid });
    return `${before}${quote}cid:${cid}${quote}`;
  });
  return { html: rewritten, files };
}

/**
 * Sends mail through the owner's own account: at once when asked, and at the
 * chosen time for messages scheduled to go later.
 */
export const SEND_NO_LONGER_ALLOWED = say('Your role no longer allows sending mail.');
export const SIGN_IN_TURNED_OFF = say('Your sign-in was turned off, so it was not sent.');

export class Outbox {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<number> | undefined;
  /** Timers for messages due before the next regular pass, such as one held back for undo. */
  private readonly soon = new Set<NodeJS.Timeout>();

  constructor(private readonly deps: OutboxDeps) {}

  /** Content given to browsers to sign, by person and SHA-256, until the signature comes back. */
  private readonly toSign = new Map<string, { entity: Buffer; at: number }>();

  private keepToSign(userId: string, entity: Buffer): void {
    const now = Date.now();
    this.toSign.set(`${userId}:${createHash('sha256').update(entity).digest('hex')}`, { entity, at: now });
    let bytes = 0;
    for (const [key, kept] of [...this.toSign].reverse()) {
      bytes += kept.entity.length;
      if (now - kept.at > SIGNING_MINUTES * 60_000 || bytes > SIGNING_BYTES) this.toSign.delete(key);
    }
  }

  /** The content a browser was given to sign and signed, with its signature; undefined once it is no longer kept. */
  signedContent(userId: string, signed: { digest: string; signature: string }): { entity: Buffer; signature: Buffer } | undefined {
    const kept = this.toSign.get(`${userId}:${signed.digest}`);
    if (!kept || Date.now() - kept.at > SIGNING_MINUTES * 60_000) return undefined;
    return { entity: kept.entity, signature: Buffer.from(signed.signature, 'base64') };
  }

  /**
   * For a message about to be held back or sent later: whether it is to be signed in a browser, and if so what that
   * browser is to sign, built as it will be sent. Nothing is sent; undefined when there is nothing to sign there.
   */
  async toSignInBrowser(userId: string, message: Outgoing): Promise<Extract<DeliveryResult, { ok: false }> | undefined> {
    if (!this.deps.smime || !(await this.deps.smime.signsInBrowser(userId))) return undefined;
    const result = await this.deliverNow(userId, message, true);
    return result.ok ? undefined : result;
  }

  /** Replies being sent in each team conversation, one after another, so the check before each sees the one before. */
  private readonly replying = new Map<string, Promise<unknown>>();

  /**
   * Sends one message for a user. A reply in a team conversation waits for any other reply going in it: two people
   * pressing Send at once would otherwise both pass the check before either was written down.
   */
  async deliver(userId: string, message: Outgoing): Promise<DeliveryResult> {
    const conversationId = message.inReplyTo && message.seen ? await conversationOfReply(this.deps.sql, message.inReplyTo) : undefined;
    if (!conversationId) return this.deliverNow(userId, message);
    const before = this.replying.get(conversationId) ?? Promise.resolve();
    const turn = before.catch(() => {}).then(() => this.deliverNow(userId, message));
    this.replying.set(conversationId, turn);
    try {
      return await turn;
    } finally {
      if (this.replying.get(conversationId) === turn) this.replying.delete(conversationId);
    }
  }

  /**
   * Sends one message for a user. Every lookup is scoped by that user's id. `dry` builds it without sending, to find
   * what a browser is to sign: it stops there, and gives { ok: true } when there is nothing to sign.
   */
  private async deliverNow(userId: string, message: Outgoing, dry = false): Promise<DeliveryResult> {
    const { sql, credentials, pool, sync, events, log } = this.deps;

    const [sender] = await sql<(AccountRow & { kind: AccountKind; user_id: string | null; identity_address: string; identity_name: string; smime_sign: boolean; smime_encrypt: boolean })[]>`
      SELECT a.*, i.address AS identity_address, i.display_name AS identity_name, i.smime_sign, i.smime_encrypt
      FROM identities i JOIN accounts a ON a.id = i.account_id
      WHERE i.id = ${message.identityId} AND ${reaches(sql, userId, 'send')}`;
    if (!sender) return { ok: false, status: 404, error: 'not_found', message: 'Sending address not found.' };

    // A reply must be to a message in the same account, or its headers would leak across accounts.
    const [original] = message.inReplyTo
      ? await sql<{ account_id: string; uid: string; message_id: string | null; thread_key: string; refs: string[]; path: string }[]>`
          SELECT e.account_id, e.uid, e.message_id, e.thread_key, e.refs, m.path
          FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id JOIN accounts a ON a.id = e.account_id
          WHERE e.id = ${message.inReplyTo} AND ${reaches(sql, userId)}`
      : [];
    const parent = original?.account_id === sender.id ? original : undefined;
    // A reply in a team conversation waits if anything came in since its writer looked.
    if (parent && sender.user_id === null) {
      const changed = await collision(sql, userId, message.inReplyTo, message.seen);
      if (changed) return { ok: false, status: 409, error: 'conversation_changed', message: describeChanges(changed.changes), collision: changed };
    }
    // The whole chain the answered message carried, then the message itself, so mail apps that thread by any of them
    // keep the conversation together. Older mail kept without its chain gives its root instead.
    const chain = parent?.message_id ? [...new Set([...(parent.refs.length ? parent.refs : [parent.thread_key]), parent.message_id].filter((id) => id.startsWith('<')))] : [];
    const references = chain.length > 50 ? [chain[0]!, ...chain.slice(-49)] : chain;
    // Mail from a mailbox of the organisation's carries its conversation in its Message-ID, and who sent it is noted.
    const conversation = sender.user_id === null ? await conversationForSending(sql, sender.id, parent?.message_id ?? undefined) : undefined;
    const ownMessageId = conversation ? dakiyaMessageId(conversation.id, sender.identity_address) : undefined;

    // Files attached while writing live with the draft, and only its owner can send them.
    const attachments = message.draftId
      ? await sql<{ id: string; filename: string; contentType: string; content: Buffer }[]>`
          SELECT a.id, a.filename, a.mime_type AS "contentType", a.content
          FROM draft_attachments a JOIN drafts d ON d.id = a.draft_id
          WHERE d.id = ${message.draftId} AND d.user_id = ${userId}
          ORDER BY a.created_at, a.id`
      : [];

    // A picture placed in the text points at the draft's copy of it while the message is written.
    // In the message that goes out, it points at the attached picture itself.
    const placed = inlinePictures(message.html, message.draftId, attachments.map((a) => a.id));
    const embedded = embeddedPictures(placed.html);
    placed.html = embedded.html;
    let files = [...attachments.map(({ id, ...file }) => (placed.cids.has(id) ? { ...file, cid: placed.cids.get(id)! } : file)), ...embedded.files];
    if (message.eventId) {
      files.push(...(await sql<{ filename: string; contentType: string; content: Buffer }[]>`
        SELECT name AS filename, content_type AS "contentType", content FROM event_attachments
        WHERE event_id = ${message.eventId} AND content IS NOT NULL ORDER BY created_at, id`));
    }

    // A protected message stays on Dakiya; its recipients are sent a link to read it there.
    let text = message.text;
    let html = placed.html ? placed.html : undefined;
    // From a team mailbox: who sent it, as the mailbox says to say it, in the signature and the name it comes from.
    let fromName = sender.identity_name;
    if (sender.user_id === null) {
      const team = sender as unknown as { attribution: Attribution; attribution_template: string };
      const name = await replyNameOf(sql, userId);
      ({ text, html } = fillSenderName(text, html, name));
      fromName = fromNameFor(team.attribution, sender.kind, team.attribution_template, sender.identity_name || sender.identity_address.split('@')[0]!, name) ?? fromName;
    }
    let kept: string | undefined;
    if (message.protect) {
      if (!this.deps.protect) return { ok: false, status: 409, error: 'protect_off', message: 'This server cannot keep protected messages: it needs to know its own address (PUBLIC_URL).' };
      if (attachments.length > 0) return { ok: false, status: 400, error: 'attachments', message: 'A protected message cannot carry attachments. Send the files as links, or send the message unprotected.' };
      const notice = await this.deps.protect(userId, {
        sender: sender.identity_name ? `${sender.identity_name} <${sender.identity_address}>` : sender.identity_address,
        recipients: [...message.to, ...message.cc, ...message.bcc].join(', '),
        subject: message.subject,
        text: message.text,
        html: message.html,
        days: message.protect.days,
        password: message.protect.password,
      });
      kept = notice.id;
      text = notice.text;
      html = notice.html;
      files = [];
    }

    // S/MIME as asked, else as the address is set to; not for a receipt, nor a protected message, which is a link and no mail.
    let smimeWanted = message.receipt || message.protect ? undefined : (message.smime ?? { sign: sender.smime_sign, encrypt: sender.smime_encrypt });
    if (this.deps.smime && !message.receipt && !message.protect) {
      const rules = await this.deps.smime.rules(userId);
      if (!rules.allowed) {
        // A role without S/MIME sends plain mail; asked for outright, it is refused rather than sent unsigned.
        if (message.smime && (message.smime.sign || message.smime.encrypt)) return { ok: false, status: 403, error: 'not_allowed', message: 'Your role does not allow signing or encrypting with S/MIME.' };
        smimeWanted = undefined;
      } else if (rules.policy !== 'off') {
        // An administrator's rule: signed whenever there is a certificate for the address, or else not sent at all.
        if (await this.deps.smime.hasKey(userId, sender.identity_address)) smimeWanted = { sign: true, encrypt: smimeWanted?.encrypt ?? false };
        else if (rules.policy === 'required') {
          return { ok: false, status: 400, error: 'smime_required', message: 'Signed mail is required here, and there is no S/MIME certificate of yours for {address}. Add one under Settings, Security, S/MIME.', vars: { address: sender.identity_address } };
        }
      }
    }
    if (message.unattended && smimeWanted?.sign && this.deps.smime && (await this.deps.smime.signsInBrowser(userId, sender.identity_address)) && (await this.deps.smime.policy()) !== 'required') {
      smimeWanted = { ...smimeWanted, sign: false };
    }
    const wrapping = smimeWanted && (smimeWanted.sign || smimeWanted.encrypt) && this.deps.smime ? smimeWanted : undefined;
    // Signed in a browser already: the content it was given, and its signature.
    const signed = message.smimeSignedContent ?? (message.smimeSigned ? this.signedContent(userId, message.smimeSigned) : undefined);
    let wrapProblem: Extract<DeliveryResult, { ok: false }> | undefined;
    const wrap = wrapping
      ? async (raw: Buffer) => {
          const done = await this.deps.smime!.wrap(raw, userId, sender.identity_address, [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])], wrapping, signed);
          if ('raw' in done) return done.raw;
          if (done.problem === 'sign_in_browser') this.keepToSign(userId, done.entity);
          wrapProblem =
            done.problem === 'sign_in_browser'
              ? { ok: false, status: 409, error: 'smime_sign_here', message: 'Your S/MIME key for {address} is kept in a browser, so mail from it is signed there. Send it from Dakiya in that browser, or send it without signing.', vars: { address: sender.identity_address }, signHere: { entity: done.entity, address: sender.identity_address } }
              : done.problem === 'bad_signature'
                ? { ok: false, status: 400, error: 'smime_bad_signature', message: 'The signature made in this browser is not of this message, or not by your certificate for {address}. Send it again.', vars: { address: sender.identity_address } }
                : done.problem === 'no_key'
              ? { ok: false, status: 400, error: 'smime_no_key', message: 'There is no S/MIME certificate of yours for {address}. Add one under Settings, Security, or send without signing.', vars: { address: sender.identity_address } }
              : done.problem === 'own_revoked'
                ? { ok: false, status: 400, error: 'smime_own_revoked', message: 'Your S/MIME certificate for {address} has been revoked by its authority, so it cannot sign. Add a new one under Settings, Security, or send without signing.', vars: { address: sender.identity_address } }
                : done.problem === 'revoked'
                  ? { ok: false, status: 400, error: 'smime_revoked', message: 'The certificate of {addresses} has been revoked by its authority, so nothing is encrypted to it. They need to send you signed mail with their new one, or send without encrypting.', vars: { addresses: done.missing!.join(', ') } }
                  : { ok: false, status: 400, error: 'smime_no_cert', message: 'There is no certificate to encrypt to {addresses}. They need to send you signed mail first, or send without encrypting.', vars: { addresses: done.missing!.join(', ') } };
          throw new Error(filled(wrapProblem.message, wrapProblem.vars));
        }
      : undefined;

    const outgoing: OutgoingMessage = {
      ...(wrap ? { wrap } : {}),
      from: { address: sender.identity_address, ...(fromName ? { name: fromName } : {}) },
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      subject: message.subject,
      text,
      ...(html ? { html } : {}),
      ...(message.readReceipt ? { readReceiptTo: sender.identity_address } : {}),
      ...(message.receipt
        ? {
            report: {
              text: message.receipt.text,
              notification: [
                'Reporting-UA: Dakiya',
                `Final-Recipient: rfc822; ${message.receipt.finalRecipient}`,
                ...(message.receipt.originalMessageId ? [`Original-Message-ID: ${message.receipt.originalMessageId}`] : []),
                'Disposition: manual-action/MDN-sent-manually; displayed',
                '',
              ].join('\r\n'),
            },
          }
        : {}),
      ...(message.deliveryReceipt ? { deliveryReport: true } : {}),
      ...(message.important ? { important: true } : {}),
      ...(message.calendar ? { calendar: message.calendar } : {}),
      ...(parent?.message_id ? { inReplyTo: parent.message_id, references } : {}),
      ...(ownMessageId ? { messageId: ownMessageId } : {}),
      ...(files.length ? { attachments: files } : {}),
    };

    if (dry) {
      // Built as it will be sent, to find what is to be signed in a browser; nothing goes anywhere.
      if (!wrap) return { ok: true };
      try {
        await wrap(await buildMessage(outgoing, outgoing.messageId ?? `<${randomUUID()}@dakiya>`));
      } catch {
        // Only what concerns signing there; anything else is found when it is sent, as for any message.
        if (wrapProblem?.error === 'smime_sign_here' || wrapProblem?.error === 'smime_bad_signature') return wrapProblem;
      }
      return { ok: true };
    }

    let sentCopy: Buffer;
    try {
      sentCopy = await (this.deps.send ?? sendMessage)(await credentials.of(sender), outgoing);
    } catch (err) {
      if (kept) await this.deps.unprotect?.(kept).catch(() => {});
      if (wrapProblem) return wrapProblem;
      return { ok: false, status: 502, error: 'send_failed', message: 'The mail server refused the message: {reason}', vars: { reason: describeError(err) } };
    }

    if (conversation && ownMessageId) {
      try {
        await recordSent(sql, sender.id, conversation, ownMessageId, userId, parent?.message_id ?? undefined);
      } catch (err) {
        log?.warn({ accountId: sender.id, err: describeError(err) }, 'sent message could not be noted in its conversation');
      }
    }

    // The message is sent: from here on nothing that fails may say otherwise, or its writer would send it twice.
    const afterwards = async (what: string, work: () => Promise<unknown>, tries = 1): Promise<void> => {
      for (let left = tries; left > 0; left--) {
        try {
          await work();
          return;
        } catch (err) {
          log?.warn({ accountId: sender.id, err: describeError(err) }, what);
          if (left > 1) await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    };

    // First, and tried again: a draft left behind that was set to be sent would be sent once more.
    if (message.draftId) {
      const draftId = message.draftId;
      await afterwards('draft of a sent message could not be removed', async () => {
        const [gone] = await sql<{ mirrored_account_id: string | null }[]>`
          DELETE FROM drafts WHERE id = ${draftId} AND user_id = ${userId} RETURNING mirrored_account_id`;
        if (gone) void this.deps.drafts?.remove(draftId, gone.mirrored_account_id);
      }, 5);
      events.publish(userId, { type: 'drafts' });
    }

    // Answered, the conversation leaves the writer's pile of mail to reply to later.
    if (parent) {
      await afterwards('answered conversation could not leave Reply later', () => sql`
        DELETE FROM reply_later rl USING emails e
        WHERE rl.user_id = ${userId} AND e.account_id = ${parent.account_id} AND e.thread_key = ${parent.thread_key}
          AND rl.account_id = e.account_id AND rl.message_key = coalesce(e.message_id, e.id::text)`);
    }

    // Asked to be reminded if nobody answers: the conversation is noted, to watch for an answer in it.
    if (message.followUpDays) {
      const messageId = /^Message-ID:\s*(<[^>\r\n]+>)/im.exec(sentCopy.subarray(0, 64 * 1024).toString('utf8'))?.[1];
      if (messageId) {
        await afterwards('reminder to follow up could not be kept', () => sql`
          INSERT INTO follow_ups (user_id, account_id, thread_key, message_id, subject, recipients, due_at)
          VALUES (${userId}, ${sender.id}, ${parent?.thread_key ?? messageId}, ${messageId}, ${message.subject},
            ${[...message.to, ...message.cc].join(', ').slice(0, 1000)}, now() + make_interval(days => ${message.followUpDays ?? null}))`);
      }
    }

    // The message is sent; filing it must not turn success into an error.
    try {
      const [sent] = await sql<{ path: string }[]>`SELECT path FROM mailboxes WHERE account_id = ${sender.id} AND role = 'sent' LIMIT 1`;
      await pool.use(sender.id, async (s) => {
        // Gmail and Microsoft (Outlook.com, and Microsoft 365 as it is set up by default) file their own copy of
        // everything sent through their SMTP servers; a second from Dakiya would show every message twice.
        if (sent && !serverFilesSent(sender.kind)) await s.append(sent.path, sentCopy, ['\\Seen']);
        if (parent) await s.setFlags(parent.path, [Number(parent.uid)], { answered: true });
      });
    } catch (err) {
      log?.warn({ accountId: sender.id, err: describeError(err) }, 'sent message could not be filed');
    }
    void sync.syncAccount(sender.id).catch(() => {});
    return { ok: true };
  }

  /**
   * Why a draft cannot be sent as it stands, or the message built from it.
   * Used both when a send is scheduled and again when its time comes.
   */
  static fromDraft(
    draft: Pick<DueDraft, 'id' | 'identity_id' | 'to_line' | 'cc_line' | 'bcc_line' | 'subject' | 'body' | 'body_html' | 'important' | 'in_reply_to'> & { follow_up_days?: number | null; read_receipt?: boolean; delivery_receipt?: boolean; team_seen?: string | null; smime_sign?: boolean | null; smime_encrypt?: boolean | null; smime_entity?: Buffer | null; smime_signature?: Buffer | null },
  ): Outgoing | ({ problem: string } & Pick<Said, 'vars'>) {
    if (!draft.identity_id) return { problem: say('Choose an address to send from.') };
    const lists = [parseRecipients(draft.to_line), parseRecipients(draft.cc_line), parseRecipients(draft.bcc_line)];
    for (const list of lists) if ('invalid' in list) return { problem: say('"{address}" is not an email address.'), vars: { address: list.invalid } };
    const [to, cc, bcc] = lists.map((list) => ('addresses' in list ? list.addresses.map((a) => a.toLowerCase()) : []));
    if (to!.length + cc!.length + bcc!.length === 0) return { problem: say('Add at least one recipient.') };
    if (to!.length + cc!.length + bcc!.length > 100) return { problem: say('A message can have 100 recipients at most.') };
    if (/[\r\n]/.test(draft.subject) || draft.subject.length > 998) return { problem: say('The subject must be a single line.') };
    return {
      identityId: draft.identity_id,
      to: to!,
      cc: cc!,
      bcc: bcc!,
      subject: draft.subject.trim(),
      text: draft.body,
      html: draft.body_html ?? undefined,
      important: draft.important,
      inReplyTo: draft.in_reply_to ?? undefined,
      draftId: draft.id,
      followUpDays: draft.follow_up_days ?? undefined,
      readReceipt: draft.read_receipt ?? false,
      deliveryReceipt: draft.delivery_receipt ?? false,
      ...(draft.team_seen ? { seen: draft.team_seen } : {}),
      ...(draft.smime_sign != null && draft.smime_encrypt != null ? { smime: { sign: draft.smime_sign, encrypt: draft.smime_encrypt } } : {}),
      ...(draft.smime_entity && draft.smime_signature ? { smimeSignedContent: { entity: draft.smime_entity, signature: draft.smime_signature } } : {}),
    };
  }

  /**
   * Sends every scheduled message whose time has come. Returns how many went out.
   * A message that cannot be sent goes back to being an ordinary draft, with the reason attached.
   */
  sendDue(): Promise<number> {
    // One pass at a time: the timer must not start a second while a slow send is still going.
    this.running ??= this.pass().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async pass(): Promise<number> {
    const { sql, events, log } = this.deps;
    // Claiming first means a message is never picked up twice, even by two servers on one database.
    const due = await sql<DueDraft[]>`
      UPDATE drafts SET send_claimed_at = now()
      WHERE id IN (
        SELECT id FROM drafts
        WHERE send_at <= now() AND (send_claimed_at IS NULL OR send_claimed_at < now() - make_interval(mins => ${CLAIM_MINUTES}))
        ORDER BY send_at LIMIT 20 FOR UPDATE SKIP LOCKED)
      RETURNING id, user_id, identity_id, to_line, cc_line, bcc_line, subject, body, body_html, important, in_reply_to, follow_up_days, read_receipt, delivery_receipt, team_seen, smime_sign, smime_encrypt, smime_entity, smime_signature`;

    let sent = 0;
    for (const draft of due) {
      let problem: string | undefined;
      let held = false;
      try {
        const message = Outbox.fromDraft(draft);
        const user = await loadUser(sql, draft.user_id);
        const [state] = await sql<{ disabled: boolean }[]>`SELECT disabled FROM users WHERE id = ${draft.user_id}`;
        // Asked for while the role allowed it, but sent only now: the role is what it is now, and someone whose
        // sign-in was turned off sends nothing more.
        if (!user || !state || state.disabled) problem = SIGN_IN_TURNED_OFF;
        else if (!mailSendAllowed(user.permissions)) problem = SEND_NO_LONGER_ALLOWED;
        else if ('problem' in message) problem = filled(message.problem, message.vars);
        else {
          const result = await this.deliver(draft.user_id, message);
          if (result.ok) sent += 1;
          else {
            problem = filled(result.message, result.vars);
            // Something came into its conversation while it waited: it stays a draft for its writer to look again.
            held = result.error === 'conversation_changed';
          }
        }
      } catch (err) {
        problem = describeError(err);
      }
      if (problem) {
        if (!held) log?.warn({ draftId: draft.id, err: problem }, 'scheduled message could not be sent');
        const error = held ? filled(say('Held back: {reason} Look at the conversation, then send it again.'), { reason: problem }) : problem;
        await sql`UPDATE drafts SET send_at = NULL, send_claimed_at = NULL, send_error = ${error} WHERE id = ${draft.id}`;
        events.publish(draft.user_id, { type: 'send_failed', subject: draft.subject, reason: error, ...(held ? { held: true } : {}) });
        this.deps.onSendFailed?.(draft.user_id, draft.subject, error, held);
        events.publish(draft.user_id, { type: 'drafts' });
      }
    }
    return sent;
  }

  /**
   * Makes sure a message due at `when` goes then, not at the next regular pass, when that is within a few
   * minutes: a message held back for undo should leave as the undo button goes. Off while sending is off.
   */
  wake(when: Date): void {
    const wait = when.getTime() - Date.now();
    if (!this.timer || wait > 5 * 60_000) return;
    const timer = setTimeout(
      () => {
        this.soon.delete(timer);
        // A pass already under way may have looked before this message was due, so run one more after it.
        void this.sendDue()
          .then(() => this.sendDue())
          .catch(() => {});
      },
      Math.max(0, wait) + 100,
    );
    timer.unref();
    this.soon.add(timer);
  }

  start(intervalSeconds: number): void {
    if (intervalSeconds <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.sendDue().catch(() => {}), intervalSeconds * 1000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    for (const timer of this.soon) clearTimeout(timer);
    this.soon.clear();
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => {});
  }
}
