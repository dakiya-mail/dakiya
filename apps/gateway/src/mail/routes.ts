import { takenOverBy } from './team-drafts.js';
import type {
  DraftAttachment,
  EmailAddress,
  EmailDetailResponse,
  EmailListResponse,
  EmailSummary,
  MailboxRole,
} from '@dakiya/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from '../auth.js';
import { audit } from '../audit.js';
import { DELETE_NOT_ALLOWED, mailDeleteAllowed, mailSendAllowed, SEND_NOT_ALLOWED } from '../permissions.js';
import type { CredentialStore } from '../credentials.js';
import type { Sql } from '../db.js';
import { describeError, storeEmails, type SyncService } from '../sync.js';
import type { RemoteSearch } from './backend.js';
import { parseMessage } from './message.js';
import { subjectText, tidyPreview } from './preview.js';
import { toMailbox } from './organize.js';
import type { EventHub } from '../watch.js';
import { signHere, smimeSignedBody, type Outbox } from './outbox.js';
import type { SessionPool } from './pool.js';
import { FOLDER_KINDS, isEmptySearch, likePattern, parseSearch } from './search.js';
import { MOST_WORDS, RANKED_LIMIT, SHORTEST_WORD, type SearchIndex } from './search-index.js';
import { reaches } from '../access.js';
import type { AccessLevel, AttendeeStatus, CollisionError, DomainPicture, SenderPictureSource, SmimeStatus, LoadOlderResponse, MailCategory, ServerSearchResponse, UnsubscribeResponse } from '@dakiya/shared';
import { postOneClickUnsubscribe } from './hosts.js';
import { pictureLinks } from './sender-links.js';
import { simpleIcon } from './sender-sources.js';
import { pictureKind } from './site-icons.js';
import type { Smime } from './smime.js';
import { MIRROR_PATTERN } from './drafts-mirror.js';
import { attachToDraft } from '../drafts.js';
import { mentionedIn } from './mentions.js';
import { conversationOf, keptUnder, keysOf, markForReader, mentionsMailbox, readerColumns, readerJoins, SPLIT, teamUnread, teamUnreadIn, type ReaderFields } from './personal.js';
import { ATTACHMENT_KINDS, type AttachmentKind } from '@dakiya/shared';
import type { PendingQuery, Row } from 'postgres';
import { keywordFor, keywordSchema, taggedWith } from './tags.js';
import { decodeComponent } from '../uri.js';
import { say } from '../said.js';
import { oneAtATime } from '../limits.js';

/** A piece of SQL put into another, as postgres.js builds them. */
type Fragment = PendingQuery<Row[]>;

const listQuery = z.object({
  view: z.enum(['inbox', 'drafts', 'sent', 'archive', 'junk', 'trash', 'all', 'starred', 'snoozed', 'mailbox', 'attachments', 'vip', 'later', 'mentions', 'tag']).default('inbox'),
  accountId: z.string().uuid().optional(),
  mailboxId: z.string().uuid().optional(),
  /** With the tag view: the tag's keyword. */
  tag: keywordSchema.optional(),
  before: z.string().datetime().optional(),
  /** Search text. When present it replaces `view`: every folder except trash and spam is searched. */
  q: z.string().trim().max(500).optional(),
  /** The reader's time zone, such as America/Toronto, so that a date in a search means their day. */
  tz: z
    .string()
    .max(64)
    .refine((zone) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: zone });
        return true;
      } catch {
        return false;
      }
    }, 'not a time zone')
    .default('UTC'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** `1` shows each conversation as one row. Ignored while searching, where every matching message is listed. */
  threads: z.enum(['0', '1']).default('0'),
  /** In the inbox, one of its sections: ordinary mail, newsletters, receipts, notifications, or first-time senders. */
  section: z.enum(['primary', 'newsletter', 'receipt', 'notification', 'screener']).optional(),
  /** `1` keeps first-time senders out of every section but the screener. */
  screener: z.enum(['0', '1']).default('0'),
  /** With the attachments view: part of a file's name, and one kind of file. */
  file: z.string().trim().max(200).optional(),
  kind: z.enum(Object.keys(ATTACHMENT_KINDS) as [AttachmentKind, ...AttachmentKind[]]).optional(),
  /** While searching: newest first, or best match first (with the search index; one page of the best). */
  sort: z.enum(['date', 'best']).default('date'),
});

const snoozeBody = z.object({
  ids: z.array(z.string().uuid()).min(1).max(500),
  until: z.string().datetime().nullable(),
});

const flagsBody = z
  .object({ unread: z.boolean().optional(), flagged: z.boolean().optional() })
  .refine((b) => b.unread !== undefined || b.flagged !== undefined, 'nothing to change');

const moveBody = z.object({ to: z.enum(['archive', 'trash', 'junk', 'inbox']) });

const address = z.string().trim().toLowerCase().email().max(254);
const sendBody = z
  .object({
    identityId: z.string().uuid(),
    to: z.array(address).max(100).default([]),
    cc: z.array(address).max(100).default([]),
    bcc: z.array(address).max(100).default([]),
    subject: z.string().max(998).regex(/^[^\r\n]*$/, 'must be a single line'),
    text: z.string().max(1_000_000),
    html: z.string().max(2_000_000).optional(),
    important: z.boolean().optional(),
    inReplyTo: z.string().uuid().optional(),
    seen: z.string().datetime().optional(),
    draftId: z.string().uuid().optional(),
    followUpDays: z.number().int().min(1).max(60).optional(),
    readReceipt: z.boolean().optional(),
    deliveryReceipt: z.boolean().optional(),
    protect: z.object({ days: z.number().int().min(1).max(365), password: z.string().min(4).max(200).optional() }).optional(),
    smime: z.object({ sign: z.boolean(), encrypt: z.boolean() }).optional(),
    smimeSigned: smimeSignedBody.optional(),
  })
  .refine((b) => b.to.length + b.cc.length + b.bcc.length > 0, say('Add at least one recipient.'));


interface EmailRow extends ReaderFields {
  id: string;
  /** The sender's domain when the message passed DMARC for it; such mail may show the sender's logo. */
  verified_domain?: string | null;
  account_id: string;
  mailbox_id: string;
  uid: string;
  message_id: string | null;
  thread_key: string;
  /** The Message-IDs it answers and refers to, oldest first. */
  refs: string[];
  /** What it is known by in its conversation, in a mailbox of the organisation's (see conversations.ts). */
  message_key: string | null;
  from_addrs: EmailAddress[];
  to_addrs: EmailAddress[];
  subject: string;
  preview: string;
  received_at: Date;
  is_unread: boolean;
  is_flagged: boolean;
  /** Its tags as its mail server keeps them; `local_tags` are those kept here. */
  keywords: string[];
  has_attachment: boolean;
  attachment_names: string[];
  /** The addresses it mentions with @, in lower case (see mentions.ts). */
  mentioned?: string[];
  is_important: boolean;
  category: MailCategory | null;
  /** Present only where the query joined the reader's own snoozes. */
  snoozed_until?: Date | null;
  woke_at?: Date | null;
}

/** The newest message of a conversation, with what is true of the conversation as a whole. */
interface ConversationRow extends EmailRow {
  sort_at: Date;
  thread_count: number;
  thread_ids: string[];
  thread_senders: EmailAddress[][];
  any_unread: boolean;
  any_flagged: boolean;
  any_attachment: boolean;
  any_important: boolean;
  any_tags: string[];
}

/** An email with what is needed to reach it on its server. */
interface LocatedEmail extends EmailRow {
  path: string;
  role: MailboxRole | null;
  uid_validity: string | null;
}

const toSummary = (row: EmailRow): EmailSummary => ({
  id: row.id,
  accountId: row.account_id,
  mailboxId: row.mailbox_id,
  threadId: row.view_thread ?? row.thread_key,
  from: row.from_addrs,
  to: row.to_addrs,
  // A conversation the reader renamed is shown to them by their name for it.
  subject: row.own_subject ?? subjectText(row.subject),
  ...(row.own_subject ? { originalSubject: subjectText(row.subject) } : {}),
  ...(row.muted ? { muted: true } : {}),
  ...(row.has_note ? { hasNote: true } : {}),
  ...(row.is_vip ? { isVip: true } : {}),
  ...(row.reply_later ? { replyLater: true } : {}),
  ...(row.mentions_me ? { mentionsMe: true } : {}),
  // Tidied again as shown, so mail stored before a clean-up was added reads right too.
  preview: tidyPreview(row.preview),
  receivedAt: row.received_at.toISOString(),
  isUnread: row.my_unread ?? row.is_unread,
  isFlagged: row.is_flagged,
  hasAttachment: row.has_attachment,
  attachmentNames: row.attachment_names,
  isImportant: row.is_important,
  ...(row.category ? { category: row.category } : {}),
  ...(row.snoozed_until ? { snoozedUntil: row.snoozed_until.toISOString() } : {}),
  ...(row.woke_at && !row.snoozed_until ? { backFromSnooze: true } : {}),
  ...(tagsOf([row]).length ? { tags: tagsOf([row]) } : {}),
  ...(row.team_sent_by_id && row.team_sent_by_email ? { sentBy: { id: row.team_sent_by_id, email: row.team_sent_by_email } } : {}),
});

/** The tags of messages, wherever each is kept, once each and in order. */
const tagsOf = (rows: Pick<EmailRow, 'keywords' | 'local_tags'>[]): string[] => [...new Set(rows.flatMap((r) => [...(r.keywords ?? []), ...(r.local_tags ?? [])]))].sort();

/** Each person once, by the name the list would show for them, in the order they first wrote. */
function distinctSenders(lists: EmailAddress[][]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const [first] of lists) {
    if (!first || seen.has(first.address.toLowerCase())) continue;
    seen.add(first.address.toLowerCase());
    names.push(first.name || first.address);
  }
  return names;
}

function toConversationSummary(row: ConversationRow): EmailSummary {
  const { tags: _newest, ...summary } = toSummary(row);
  return {
    ...summary,
    isUnread: row.any_unread,
    isFlagged: row.any_flagged,
    hasAttachment: row.any_attachment,
    isImportant: row.any_important,
    ...(row.any_tags.length ? { tags: row.any_tags } : {}),
    ...(row.thread_count > 1
      ? { conversation: { count: row.thread_count, ids: row.thread_ids, senders: distinctSenders(row.thread_senders) } }
      : {}),
  };
}

export interface MailDeps {
  sql: Sql;
  credentials: CredentialStore;
  pool: SessionPool;
  sync: SyncService;
  events: EventHub;
  outbox: Outbox;
  /** Present when there is a search index; a search then finds words anywhere in a message. */
  search?: SearchIndex | undefined;
  /** Opens S/MIME signed and encrypted mail, and wraps what is sent. */
  smime: Smime;
}

/** How many older messages one request brings in per folder. */
const OLDER_BATCH = 300;
/** A search of the mail servers looks in this many folders per account, and takes this many of the newest matches from each. */
const SEARCH_FOLDERS = 40;
const SEARCH_HITS = 40;
/** Searches of the index each person may make at once, and how many more they may make each second after that. */
const INDEX_SEARCH_BURST = 20;
const INDEX_SEARCHES_PER_SECOND = 2;

/**
 * Messages lately fetched from their mail servers, kept for a while so opening one again (or one fetched ahead, while
 * the pointer rests on it in the list) does not wait on the server: a message's content never changes once it is
 * there. Keyed by where it is (account, folder, UIDVALIDITY, UID), so one moved or deleted is simply not found, and a
 * folder the server renumbered does not hand back another message's content under a reused UID. Bounded by size.
 */
export class RecentMessages {
  private readonly held = new Map<string, { raw: Buffer; at: number }>();
  private bytes = 0;

  constructor(
    private readonly maxBytes = 64 * 1024 * 1024,
    private readonly maxEach = 4 * 1024 * 1024,
    private readonly forMs = 15 * 60_000,
  ) {}

  private key(accountId: string, path: string, validity: string | null, uid: number) {
    return `${accountId}\u0000${path}\u0000${validity ?? ''}\u0000${uid}`;
  }

  get(accountId: string, path: string, validity: string | null, uid: number): Buffer | undefined {
    const key = this.key(accountId, path, validity, uid);
    const entry = this.held.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.at > this.forMs) {
      this.drop(key);
      return undefined;
    }
    // Most lately used last, so the oldest goes first.
    this.held.delete(key);
    this.held.set(key, entry);
    return entry.raw;
  }

  keep(accountId: string, path: string, validity: string | null, uid: number, raw: Buffer): void {
    if (raw.length > this.maxEach) return;
    const key = this.key(accountId, path, validity, uid);
    this.drop(key);
    this.held.set(key, { raw, at: Date.now() });
    this.bytes += raw.length;
    for (const oldest of this.held.keys()) {
      if (this.bytes <= this.maxBytes) break;
      this.drop(oldest);
    }
  }

  private drop(key: string) {
    const entry = this.held.get(key);
    if (!entry) return;
    this.held.delete(key);
    this.bytes -= entry.raw.length;
  }
}

export function mailRoutes(app: FastifyInstance, deps: MailDeps): void {
  const recent = new RecentMessages();
  const { sql, pool, sync, events, outbox, search: index, smime } = deps;
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };

  // Every lookup is scoped by user_id: the gateway holds everyone's mail.
  async function locate(userId: string, emailId: string, level: AccessLevel = 'read'): Promise<LocatedEmail | undefined> {
    if (!z.string().uuid().safeParse(emailId).success) return undefined;
    const [row] = await sql<LocatedEmail[]>`
      SELECT e.*, m.path, m.role, m.uid_validity FROM emails e
      JOIN mailboxes m ON m.id = e.mailbox_id
      JOIN accounts a ON a.id = e.account_id
      WHERE e.id = ${emailId} AND ${reaches(sql, userId, level)}`;
    return row;
  }

  const notFound = (reply: FastifyReply) => fail(reply, 404, 'not_found', 'Message not found.');

  /**
   * Rows made into summaries, each with the pictures found for its sender, in the reader's order: a domain picture
   * they set, the BIMI logo, the website icon, a Simple Icons mark, Brandfetch's logo, Gravatar's picture, as each is
   * on. Only for mail that proved who sent it (DMARC); the contact photo is added in the app.
   */
  async function withLogos<R extends EmailRow>(rows: R[], summarize: (row: R) => EmailSummary, userId: string): Promise<EmailSummary[]> {
    const { links } = await pictureLinks(sql, userId, rows.map((row) => ({ address: row.from_addrs[0]?.address ?? '', domain: row.verified_domain })));
    return rows.map((row, i) => {
      const summary = summarize(row);
      const found = links[i] ?? [];
      return found.length ? { ...summary, senderLogo: found[0]!.url, senderLogos: found } : summary;
    });
  }

  /** The message's bytes, or a 410 reply when the server no longer has it. */
  async function fetchRaw(email: LocatedEmail, reply: FastifyReply): Promise<Buffer | undefined> {
    const uid = Number(email.uid);
    const kept = recent.get(email.account_id, email.path, email.uid_validity, uid);
    if (kept) return kept;
    const raw = await pool.use(email.account_id, (s) => s.fetchRaw(email.path, uid));
    if (raw) recent.keep(email.account_id, email.path, email.uid_validity, uid, raw);
    if (!raw) {
      await sql`DELETE FROM emails WHERE id = ${email.id}`;
      await fail(reply, 410, 'gone', 'This message was removed on the mail server.');
    }
    return raw;
  }

  /**
   * The message as the reader reads it: S/MIME opened with their own key and its signature checked, so its text and
   * attachments are those inside. The raw download keeps the message as it came.
   */
  async function openRaw(email: LocatedEmail, reply: FastifyReply, userId: string): Promise<{ raw: Buffer; status?: SmimeStatus } | undefined> {
    const raw = await fetchRaw(email, reply);
    if (!raw) return undefined;
    try {
      const from = email.from_addrs[0]?.address;
      const fromDomain = from?.slice(from.lastIndexOf('@') + 1).toLowerCase();
      return await smime.open(raw, userId, from, Boolean(fromDomain && email.verified_domain === fromDomain));
    } catch {
      // openssl missing or failing: the message as it came, which still shows that it is wrapped.
      return { raw };
    }
  }

  /** Background refresh after a change, so folders and counts catch up. */
  const resync = (accountId: string) => void sync.syncAccount(accountId).catch(() => {});

  app.get('/api/mailboxes', auth, async (request) => {
    // In a mailbox of the organisation's, unread is each person's own.
    const rows = await sql<Parameters<typeof toMailbox>[0][]>`
      SELECT m.*, CASE WHEN a.user_id IS NULL THEN ${teamUnreadIn(sql, request.user.id, sql`m.id`)} ELSE m.unread_emails END AS unread_emails
      FROM mailboxes m JOIN accounts a ON a.id = m.account_id
      WHERE ${reaches(sql, request.user.id)}
      ORDER BY a.created_at, m.path`;
    return { mailboxes: rows.map(toMailbox) };
  });

  /**
   * Which folders a search covers. Unless it names folders with in:, Trash and Spam are left out; named, they may be
   * any folder, by its name or by its kind (in:sent). account: narrows it to accounts by address or name.
   * Written for a query that calls the folder `m` and the account `a`.
   */
  function searchedFolders(search: ReturnType<typeof parseSearch>) {
    const folder =
      search.folder.length === 0
        ? sql`AND (m.role IS NULL AND NOT m.in_trash OR m.role NOT IN ('trash', 'junk'))`
        : sql`AND (${search.folder
            .map((name) => {
              const kind = FOLDER_KINDS[name.toLowerCase()];
              return kind ? sql`m.role = ${kind} ${kind === 'trash' ? sql`OR m.in_trash` : sql``} OR m.name ILIKE ${name}` : sql`m.name ILIKE ${name} OR m.path ILIKE ${name}`;
            })
            .reduce((all, part) => sql`${all} OR ${part}`)})`;
    const account =
      search.account.length === 0
        ? sql``
        : sql`AND (${search.account.map(likePattern).map((p) => sql`a.address ILIKE ${p} OR a.display_name ILIKE ${p}`).reduce((all, part) => sql`${all} OR ${part}`)})`;
    return sql`${folder} ${account}`;
  }

  /**
   * The messages the search index finds for the words of a search that it can look up, in the accounts the user can
   * reach. `rest` are the words left for the database to look for in what it keeps: subjects, previews, senders and
   * recipients. Without an index, or while it is first being built, that is every word.
   */
  /**
   * A search of the index holds up the whole server while it runs, so each person has an allowance that refills
   * steadily: enough for searching as they type, not for keeping the server busy. True when they may search now.
   */
  const allowance = new Map<string, { left: number; at: number }>();
  function mayLookUp(userId: string): boolean {
    const now = Date.now();
    const held = allowance.get(userId) ?? { left: INDEX_SEARCH_BURST, at: now };
    const left = Math.min(INDEX_SEARCH_BURST, held.left + ((now - held.at) / 1000) * INDEX_SEARCHES_PER_SECOND);
    if (left < 1) return false;
    // Someone whose allowance has refilled is the same as someone never seen; they are forgotten, so the list stays short.
    if (allowance.size > 10_000) {
      for (const [id, entry] of allowance) if (now - entry.at > (INDEX_SEARCH_BURST / INDEX_SEARCHES_PER_SECOND) * 1000) allowance.delete(id);
    }
    allowance.set(userId, { left: left - 1, at: now });
    return true;
  }

  async function lookUp(search: ReturnType<typeof parseSearch>, userId: string, accountId: string | undefined, before: string | undefined, rank = false) {
    // The longest words narrow a search the most; the rest are looked for by the database in what it keeps.
    const words = search.text
      .filter((word) => [...word].length >= SHORTEST_WORD)
      .sort((a, b) => [...b].length - [...a].length)
      .slice(0, MOST_WORDS);
    if (!index || words.length === 0) return { rest: search.text };
    if (!mayLookUp(userId)) return { rest: search.text, tooMany: true };
    const accounts = await sql<{ id: string }[]>`
      SELECT a.id FROM accounts a WHERE ${reaches(sql, userId)} ${accountId ? sql`AND a.id = ${accountId}` : sql``}`;
    // Encrypted mail is found by its words only by those whose keys opened it.
    // Not a key kept in a browser: the server never opened mail with it.
    const keys = (await sql<{ fingerprint: string }[]>`SELECT fingerprint FROM smime_keys WHERE user_id = ${userId} AND NOT in_browser`).map((k) => k.fingerprint);
    const found = index.match(words, accounts.map((a) => a.id), { before: before ? new Date(before) : undefined, rank, keys });
    return found ? { found, rest: search.text.filter((word) => !words.includes(word)) } : { rest: search.text };
  }

  /** Conditions for a search, with what the search index found for its words when it was asked. */
  function searchScope(search: ReturnType<typeof parseSearch>, zone: string, looked: Awaited<ReturnType<typeof lookUp>>, userId: string) {
    const inAddresses = (column: 'from_addrs' | 'to_addrs', pattern: string) => sql`EXISTS (
      SELECT 1 FROM jsonb_array_elements(e.${sql(column)}) AS addr
      WHERE addr->>'address' ILIKE ${pattern} OR addr->>'name' ILIKE ${pattern})`;
    const conditions = [
      searchedFolders(search),
      // Gmail's All Mail repeats every message; keep that copy only when it is the only one.
      sql`AND NOT (m.role = 'all' AND EXISTS (
        SELECT 1 FROM emails dup
        WHERE dup.account_id = e.account_id AND dup.message_id = e.message_id AND dup.id <> e.id))`,
      ...(looked.found ? [looked.found.length > 0 ? sql`AND e.id IN ${sql(looked.found)}` : sql`AND false`] : []),
      ...looked.rest.map(likePattern).map(
        (p) => sql`AND (e.subject ILIKE ${p} OR e.preview ILIKE ${p} OR ${inAddresses('from_addrs', p)} OR ${inAddresses('to_addrs', p)})`,
      ),
      ...search.subject.map(likePattern).map((p) => sql`AND e.subject ILIKE ${p}`),
      ...search.from.map(likePattern).map((p) => sql`AND ${inAddresses('from_addrs', p)}`),
      ...search.to.map(likePattern).map((p) => sql`AND ${inAddresses('to_addrs', p)}`),
      // Unread for the searcher: their own, in a team mailbox.
      ...(search.unread === undefined ? [] : [sql`AND ${teamUnread(sql, userId)} = ${search.unread}`]),
      ...(search.starred ? [sql`AND e.is_flagged`] : []),
      ...(search.attachment ? [sql`AND e.has_attachment`] : []),
      ...(search.mentioned ? [sql`AND ${mentionsMailbox(sql)}`] : []),
      ...search.tag.map((keyword) => sql`AND ${taggedWith(sql, keyword)}`),
      ...(search.larger !== undefined ? [sql`AND e.size_bytes > ${search.larger}`] : []),
      ...(search.smaller !== undefined ? [sql`AND e.size_bytes < ${search.smaller}`] : []),
      // A day starts at midnight where the reader is.
      ...(search.after ? [sql`AND e.received_at >= (${search.after}::date::timestamp AT TIME ZONE ${zone})`] : []),
      ...(search.before ? [sql`AND e.received_at < (${search.before}::date::timestamp AT TIME ZONE ${zone})`] : []),
    ];
    return conditions.reduce((all, part) => sql`${all} ${part}`);
  }

  /** A search with the tags it names by name (tag:Work) made into their keywords: the reader's tag of that name, else the keyword the name would have. */
  async function withKeywords(userId: string, search: ReturnType<typeof parseSearch>) {
    if (search.tag.length === 0) return search;
    const mine = await sql<{ name: string; keyword: string }[]>`SELECT name, keyword FROM tags WHERE user_id = ${userId}`;
    const keyword = (name: string) => mine.find((t) => t.name.toLowerCase() === name.toLowerCase())?.keyword ?? keywordFor(name);
    return { ...search, tag: search.tag.map(keyword) };
  }

  /** The views that show one kind of folder, and so can be asked for older mail. */
  /** The folders of a view by their kind. Trash takes in the folders inside it: deleted ones, on Outlook. */
  const ofKind = (view: string) => (view === 'trash' ? sql`(m.role = 'trash' OR m.in_trash)` : sql`m.role = ${view}`);
  const FOLDER_VIEWS = new Set(['inbox', 'sent', 'archive', 'junk', 'trash', 'mailbox']);
  interface BehindRow {
    id: string;
    account_id: string;
    path: string;
    /** The oldest message loaded so far. */
    oldest: string;
  }
  /** The folders of a view that hold more on the mail server than has been loaded. A folder not yet read at all is left to the sync. */
  const unloaded = (userId: string, q: { view: string; mailboxId?: string | undefined; accountId?: string | undefined }) => sql<BehindRow[]>`
    SELECT m.id, m.account_id, m.path, c.oldest
    FROM mailboxes m JOIN accounts a ON a.id = m.account_id
    CROSS JOIN LATERAL (SELECT count(*)::int AS held, min(uid)::text AS oldest FROM emails e WHERE e.mailbox_id = m.id) c
    WHERE ${reaches(sql, userId)}
      AND ${q.view === 'mailbox' ? sql`m.id = ${q.mailboxId ?? null}` : ofKind(q.view)}
      ${q.accountId ? sql`AND a.id = ${q.accountId}` : sql``}
      AND c.held > 0 AND m.total_emails > c.held AND c.oldest::bigint > 1`;

  /** Brings in the next older messages of a folder, or of that kind of folder in every account, from the mail servers. */
  app.post('/api/emails/older', auth, async (request, reply) => {
    const body = parseBody(
      z.object({ view: z.enum(['inbox', 'sent', 'archive', 'junk', 'trash', 'mailbox']), mailboxId: z.string().uuid().optional(), accountId: z.string().uuid().optional() }),
      request.body,
      reply,
    );
    if (!body) return reply;
    if (body.view === 'mailbox' && !body.mailboxId) return fail(reply, 400, 'invalid_request', 'mailboxId is required.');
    let loaded = 0;
    let more = false;
    for (const box of await unloaded(request.user.id, body)) {
      try {
        const batch = await pool.use(box.account_id, (session) => session.readOlder(box.path, Number(box.oldest), OLDER_BATCH));
        await storeEmails(sql, box.account_id, box.id, batch.added);
        loaded += batch.added.length;
        more ||= batch.more;
      } catch (err) {
        return fail(reply, 502, 'mail_server_failed', 'The mail server could not be read: {reason}', { reason: describeError(err) });
      }
    }
    const response: LoadOlderResponse = { loaded, more };
    return response;
  });

  /**
   * Asks the mail servers themselves to search: they look through whole messages and through mail that
   * has not been loaded. What they find is kept like any other loaded mail, and returned newest first.
   */
  app.post('/api/emails/search-server', auth, async (request, reply) => {
    const body = parseBody(z.object({ q: z.string().trim().min(1).max(500), accountId: z.string().uuid().optional(), tz: listQuery.shape.tz }), request.body, reply);
    if (!body) return reply;
    const search = await withKeywords(request.user.id, parseSearch(body.q));
    if (isEmptySearch(search)) return fail(reply, 400, 'invalid_request', 'Type something to search for.');
    const remote: RemoteSearch = {
      text: search.text.slice(0, 6),
      from: search.from.slice(0, 3),
      to: search.to.slice(0, 3),
      subject: search.subject.slice(0, 3),
      // Mail servers compare whole days in their own time, so a day either side is asked for and the exact days are applied below.
      ...(search.after ? { since: new Date(Date.parse(`${search.after}T00:00:00Z`) - 86_400_000) } : {}),
      ...(search.before ? { before: new Date(Date.parse(`${search.before}T00:00:00Z`) + 86_400_000) } : {}),
      ...(search.unread === undefined ? {} : { unread: search.unread }),
      ...(search.starred ? { flagged: true } : {}),
      ...(search.tag.length ? { keyword: search.tag.slice(0, 3) } : {}),
    };

    const boxes = await sql<{ id: string; account_id: string; address: string; path: string }[]>`
      SELECT m.id, m.account_id, a.address, m.path FROM mailboxes m JOIN accounts a ON a.id = m.account_id
      WHERE ${reaches(sql, request.user.id)}
        ${search.folder.length === 0 ? sql`AND (m.role IS NULL OR m.role NOT IN ('drafts'))` : sql``}
        ${searchedFolders(search)}
        ${body.accountId ? sql`AND a.id = ${body.accountId}` : sql``}
      ORDER BY (m.role = 'inbox') DESC NULLS LAST, m.total_emails DESC`;
    const byAccount = new Map<string, (typeof boxes)[number][]>();
    for (const box of boxes) byAccount.set(box.account_id, [...(byAccount.get(box.account_id) ?? []), box]);
    const found: string[] = [];
    const problems: ServerSearchResponse['problems'] = [];
    let folders = 0;
    // Each account's server is asked on its own connection, all at once; one that fails does not stop the others.
    await Promise.all(
      [...byAccount.values()].map(async (list) => {
        try {
          for (const box of list.slice(0, SEARCH_FOLDERS)) {
            const uids = await pool.use(box.account_id, (session) => session.search(box.path, remote, SEARCH_HITS));
            folders += 1;
            if (uids.length === 0) continue;
            const held = await sql<{ id: string; uid: string }[]>`SELECT id, uid::text AS uid FROM emails WHERE mailbox_id = ${box.id} AND uid IN ${sql(uids)}`;
            const missing = uids.filter((uid) => !held.some((row) => Number(row.uid) === uid));
            if (missing.length > 0) {
              await storeEmails(sql, box.account_id, box.id, await pool.use(box.account_id, (session) => session.readUids(box.path, missing)));
            }
            const rows = await sql<{ id: string }[]>`SELECT id FROM emails WHERE mailbox_id = ${box.id} AND uid IN ${sql(uids)}`;
            found.push(...rows.map((row) => row.id));
          }
        } catch (err) {
          problems.push({ address: list[0]!.address, reason: describeError(err) });
        }
      }),
    );

    const rows =
      found.length === 0
        ? []
        : await sql<EmailRow[]>`
            SELECT e.*, z.until AS snoozed_until, z.woke_at, ${readerColumns(sql)} FROM emails e
            LEFT JOIN snoozes z ON z.email_id = e.id AND z.user_id = ${request.user.id}
            ${readerJoins(sql, request.user.id)}
            WHERE e.id IN ${sql(found)} AND (e.message_id IS NULL OR e.message_id NOT LIKE ${MIRROR_PATTERN})
              ${search.attachment ? sql`AND e.has_attachment` : sql``}
              ${search.mentioned ? sql`AND ${mentionsMailbox(sql)}` : sql``}
              ${search.tag.reduce((all, keyword) => sql`${all} AND ${taggedWith(sql, keyword)}`, sql``)}
              ${search.larger !== undefined ? sql`AND e.size_bytes > ${search.larger}` : sql``}
              ${search.smaller !== undefined ? sql`AND e.size_bytes < ${search.smaller}` : sql``}
              ${search.after ? sql`AND e.received_at >= (${search.after}::date::timestamp AT TIME ZONE ${body.tz})` : sql``}
              ${search.before ? sql`AND e.received_at < (${search.before}::date::timestamp AT TIME ZONE ${body.tz})` : sql``}
            ORDER BY e.received_at DESC LIMIT 300`;
    const response: ServerSearchResponse = { emails: rows.map(toSummary), folders, problems };
    return response;
  });

  /**
   * Whether a message's sender is someone the user knows: in their contacts, a safe sender (or of a safe
   * domain), someone they have written to from that account, or one of the account's own addresses. Written
   * for a query that calls the message `e`.
   */
  const knownSender = (userId: string) => {
    const from = sql`lower(e.from_addrs -> 0 ->> 'address')`;
    return sql`(
      EXISTS (SELECT 1 FROM contacts c WHERE (c.user_id = ${userId} OR c.book_id IN (SELECT book_id FROM address_book_access WHERE user_id = ${userId}))
        AND (lower(c.email) = ${from} OR c.more_emails ? ${from}))
      OR EXISTS (SELECT 1 FROM sender_lists s WHERE s.user_id = ${userId} AND s.kind = 'safe' AND (s.value = ${from} OR s.value = split_part(${from}, '@', 2)))
      OR EXISTS (SELECT 1 FROM identities i WHERE i.account_id = e.account_id AND lower(i.address) = ${from})
      -- Everyone written to, gathered once for the whole list (the inbox is tested in full, as its order is not an
      -- index's, and looking through Sent for each message took minutes on a large inbox), in any letter case.
      -- DISTINCT keeps the planner's guess of its size small (it takes every Sent message to have 100 recipients),
      -- so it is held in a hash rather than read through for each message: 31 s became under 1 s on 80,000.
      OR (e.account_id, ${from}) IN (SELECT DISTINCT x.account_id, lower(r ->> 'address') FROM emails x
        JOIN mailboxes xm ON xm.id = x.mailbox_id
        CROSS JOIN jsonb_array_elements(CASE WHEN jsonb_typeof(x.to_addrs) = 'array' THEN x.to_addrs ELSE '[]'::jsonb END) r
        WHERE xm.role = 'sent'))`;
  };

  /** The inbox narrowed to one of its sections. With the screener on, first-time senders are kept to theirs. */
  function inSection(section: string | undefined, screener: boolean, userId: string) {
    if (!section) return sql``;
    if (section === 'screener') return sql`AND NOT ${knownSender(userId)}`;
    const known = screener ? sql`AND ${knownSender(userId)}` : sql``;
    if (section === 'primary') return sql`AND e.category IS NULL ${known}`;
    return sql`AND e.category = ${section} ${known}`;
  }

  /**
   * The attachments view: every message with files, in every folder but Trash, Spam and Drafts, narrowed to files
   * whose name holds some text or that are of one kind.
   */
  function attachmentScope(file: string | undefined, kind: AttachmentKind | undefined) {
    const ending = kind ? `\\.(${ATTACHMENT_KINDS[kind].extensions.join('|')})$` : undefined;
    const named = file || ending
      ? sql`AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(e.attachment_names) AS f(name)
          WHERE true ${file ? sql`AND f.name ILIKE ${likePattern(file)}` : sql``} ${ending ? sql`AND f.name ~* ${ending}` : sql``})`
      : sql``;
    return sql`AND jsonb_array_length(e.attachment_names) > 0 AND (m.role IS NULL AND NOT m.in_trash OR m.role NOT IN ('trash', 'junk', 'drafts')) ${named}`;
  }

  /** Messages for a view across the user's accounts, newest first. */
  app.get('/api/emails', auth, async (request, reply) => {
    const parsed = listQuery.safeParse(request.query);
    if (!parsed.success) return fail(reply, 400, 'invalid_request', 'Invalid list query.');
    const q = parsed.data;
    if (q.view === 'mailbox' && !q.mailboxId) return fail(reply, 400, 'invalid_request', 'mailboxId is required.');
    if (q.view === 'tag' && !q.tag) return fail(reply, 400, 'invalid_request', 'tag is required.');

    const search = q.q ? await withKeywords(request.user.id, parseSearch(q.q)) : undefined;
    const searching = search !== undefined && !isEmptySearch(search);
    // A snoozed message is out of every list but Snoozed until it is due. A search still finds it.
    // Snoozing is each reader's own, so it is looked up for this user only.
    // Written as "no snooze running" rather than as a test on the joined row, which the planner badly misjudges.
    const awake = sql`AND NOT EXISTS (SELECT 1 FROM snoozes zs WHERE zs.user_id = ${request.user.id} AND zs.email_id = e.id AND zs.until IS NOT NULL)`;
    const ranking = searching && q.sort === 'best';
    const looked = searching ? await lookUp(search, request.user.id, q.accountId, ranking ? undefined : q.before, ranking) : undefined;
    if (looked?.tooMany) return fail(reply, 429, 'too_many_searches', 'Too many searches at once. Wait a moment and try again.');
    const scope = searching
      ? searchScope(search, q.tz, looked!, request.user.id)
      : q.view === 'mailbox'
        ? sql`AND m.id = ${q.mailboxId!} ${awake}`
        : q.view === 'starred'
          ? sql`AND e.is_flagged AND m.role IS DISTINCT FROM 'trash' AND m.role IS DISTINCT FROM 'junk' AND NOT m.in_trash ${awake}`
          : q.view === 'snoozed'
            ? sql`AND z.until IS NOT NULL`
            : q.view === 'attachments'
              ? attachmentScope(q.file, q.kind)
              : q.view === 'vip'
                ? // Mail from the reader's VIPs in every inbox, muted conversations left out as the inbox leaves them.
                  sql`AND m.role = 'inbox' AND vp.value IS NOT NULL AND mt.thread_key IS NULL ${awake}`
                : q.view === 'tag'
                  ? // Wherever the tagged mail is now, but Trash and Spam.
                    sql`AND ${taggedWith(sql, q.tag!)} AND (m.role IS NULL AND NOT m.in_trash OR m.role NOT IN ('trash', 'junk')) ${awake}`
                : q.view === 'mentions'
                  ? // Mail that mentions the mailbox with @, wherever it is now, but Trash and Spam.
                    sql`AND ${mentionsMailbox(sql)} AND (m.role IS NULL AND NOT m.in_trash OR m.role NOT IN ('trash', 'junk')) ${awake}`
                : q.view === 'later'
                  ? // The reader's pile to answer, wherever its messages are now, but Trash and Spam.
                    sql`AND rl.message_key IS NOT NULL AND (m.role IS NULL AND NOT m.in_trash OR m.role NOT IN ('trash', 'junk'))`
                  : // A conversation the reader muted stays out of their inbox; it is still in its folder for everyone else.
                sql`AND ${ofKind(q.view)} ${awake} ${q.view === 'inbox' ? sql`AND mt.thread_key IS NULL ${inSection(q.section, q.screener === '1', request.user.id)}` : sql``}`;

    // A view that spans folders can meet one message several times: Gmail keeps it in each of its labels and in
    // All Mail, and a copy can sit in two folders anywhere. There it is listed once, from the folder that says
    // most about it: the inbox, then a folder of its own, then the rest, and All Mail last.
    const acrossFolders = searching || q.view === 'starred' || q.view === 'snoozed' || q.view === 'attachments' || q.view === 'later' || q.view === 'mentions' || q.view === 'tag';
    const sameMessage = sql`e.account_id, coalesce(e.message_id, e.id::text)`;
    // A message back from a snooze is placed as if it had just arrived.
    // `narrow` adds conditions on the raw message, so a lookup of one conversation can use the thread index.
    const inViewWhere = (narrow: Fragment) => sql`
      SELECT ${acrossFolders ? sql`DISTINCT ON (${sameMessage})` : sql``}
        e.*, z.until AS snoozed_until, z.woke_at, coalesce(z.woke_at, e.received_at) AS sort_at, ${readerColumns(sql)} FROM emails e
      JOIN mailboxes m ON m.id = e.mailbox_id
      JOIN accounts a ON a.id = e.account_id
      LEFT JOIN snoozes z ON z.email_id = e.id AND z.user_id = ${request.user.id}
      ${readerJoins(sql, request.user.id)}
      WHERE ${reaches(sql, request.user.id)}
        ${scope}
        -- Dakiya's own drafts are listed from Dakiya; their copies on the mail server would show them twice.
        AND (e.message_id IS NULL OR e.message_id NOT LIKE ${MIRROR_PATTERN})
        ${q.accountId ? sql`AND a.id = ${q.accountId}` : sql``}
        ${narrow}
      ${
        acrossFolders
          ? sql`ORDER BY ${sameMessage}, CASE WHEN m.role = 'inbox' THEN 0 WHEN m.role IS NULL THEN 1 WHEN m.role = 'all' THEN 3 ELSE 2 END, e.id`
          : sql``
      }`;
    const inView = inViewWhere(sql``);
    const page = sql`
        ${q.before ? sql`AND v.sort_at < ${q.before}` : sql``}
      ORDER BY v.sort_at DESC, v.id
      LIMIT ${q.limit + 1}`;
    const next = <T extends { sort_at: Date }>(rows: T[]) => {
      const last = rows[Math.min(rows.length, q.limit) - 1];
      return rows.length > q.limit && last ? { nextBefore: last.sort_at.toISOString() } : {};
    };

    // At the end of a folder's list, say whether the mail server holds more of it than has been loaded.
    const older = async (morePages: boolean): Promise<{ olderOnServer?: boolean }> => {
      if (morePages || searching || !FOLDER_VIEWS.has(q.view)) return {};
      const behind = await unloaded(request.user.id, q);
      return behind.length > 0 ? { olderOnServer: true } : {};
    };

    if (q.threads === '1' && !searching && q.view !== 'attachments') {
      // One row per conversation: its newest message here, with the marks of all its messages here.
      // A message with no ids to thread by has a key that is only unique inside its folder.
      // The newest messages of the view are taken first, a few pages' worth; those that are the newest of their
      // conversation here head a row, and only those conversations are then gathered up. The work follows the
      // page, not how much mail the view holds. Should long conversations leave the page short, more is taken.
      // A conversation is the one the reader sees: merging puts several under one key.
      const folderOf = (view: Fragment) => sql`SELECT i.*, CASE WHEN i.view_thread LIKE 'uid:%' THEN i.mailbox_id END AS own_folder FROM (${view}) i`;
      type Member = ConversationRow & { view_thread: string; own_folder: string | null };
      // The newest of the view by arrival, through the date index, and those back from a snooze, which sort by when
      // they woke. A message wakes after it arrived, so these hold the newest `take` by sort_at.
      const newest = (take: number) => sql<Member[]>`
        SELECT s.* FROM (
          (SELECT f.* FROM (${folderOf(inViewWhere(sql`${q.before ? sql`AND e.received_at < ${q.before}` : sql``}`))}) f ORDER BY f.received_at DESC, f.id LIMIT ${take})
          UNION
          (SELECT f.* FROM (${folderOf(inViewWhere(sql`AND z.woke_at IS NOT NULL`))}) f)
        ) s
        WHERE true ${q.before ? sql`AND s.sort_at < ${q.before}` : sql``}
        ORDER BY s.sort_at DESC, s.id
        LIMIT ${take}`;
      const groupOf = (r: Member) => `${r.account_id}\u0000${r.view_thread}\u0000${r.own_folder ?? ''}`;
      const later = (a: Member, b: Member) => a.sort_at.getTime() > b.sort_at.getTime() || (a.sort_at.getTime() === b.sort_at.getTime() && a.id < b.id);
      let rows: ConversationRow[] = [];
      for (let take = (q.limit + 1) * 4; ; take *= 4) {
        const candidates = await newest(take);
        // Every message of those conversations in the view, found at once through the thread index: the
        // conversations' own keys and the keys merged into them. Grouping by the reader's conversation follows.
        const pairs = [...new Map(candidates.map((c) => [`${c.account_id}\u0000${c.view_thread}`, c])).values()];
        const merged = pairs.length
          ? await sql<{ account_id: string; thread_key: string }[]>`
              SELECT account_id, thread_key FROM thread_merges
              WHERE user_id = ${request.user.id} AND account_id = ANY(${pairs.map((c) => c.account_id)}::uuid[]) AND into_key = ANY(${pairs.map((c) => c.view_thread)}::text[])`
          : [];
        // A conversation split off is kept under the key of the one it left.
        const kept = await keptUnder(sql, request.user.id, [...pairs.map((c) => ({ account_id: c.account_id, key: c.view_thread })), ...merged.map((m) => ({ account_id: m.account_id, key: m.thread_key }))]);
        const accounts = kept.map((k) => k.account_id);
        const keys = kept.map((k) => k.key);
        const members = pairs.length
          ? await sql<Member[]>`
              SELECT f.* FROM (${folderOf(inViewWhere(sql`AND (e.account_id, e.thread_key) IN (SELECT * FROM unnest(${accounts}::uuid[], ${keys}::text[]))`))}) f`
          : [];
        const groups = new Map<string, Member[]>();
        for (const m of members) {
          const key = groupOf(m);
          const list = groups.get(key);
          if (list) list.push(m);
          else groups.set(key, [m]);
        }
        // A conversation's row is its newest message here, carrying the marks of all its messages here.
        const heads: ConversationRow[] = [];
        for (const c of candidates) {
          const group = groups.get(groupOf(c)) ?? [c];
          if (group.some((n) => later(n, c))) continue;
          const byTime = [...group].sort((a, b) => a.received_at.getTime() - b.received_at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          heads.push({
            ...c,
            thread_count: group.length,
            thread_ids: group.map((g) => g.id),
            thread_senders: byTime.map((g) => g.from_addrs),
            any_unread: group.some((g) => g.my_unread ?? g.is_unread),
            any_flagged: group.some((g) => g.is_flagged),
            any_attachment: group.some((g) => g.has_attachment),
            any_important: group.some((g) => g.is_important),
            any_tags: tagsOf(group),
          });
          if (heads.length > q.limit) break;
        }
        rows = heads;
        // A full page, or nothing more in the view to look through.
        if (rows.length > q.limit || candidates.length < take) break;
      }
      const response: EmailListResponse = { emails: await withLogos(rows.slice(0, q.limit), toConversationSummary, request.user.id), ...next(rows), ...(await older(rows.length > q.limit)) };
      return response;
    }

    // Best match first: the index put them in order, and the best of them come back as one page.
    if (ranking && looked?.found) {
      const order = new Map(looked.found.map((id, at) => [id, at]));
      const rows = await sql<(EmailRow & { sort_at: Date })[]>`SELECT v.* FROM (${inView}) v LIMIT ${RANKED_LIMIT}`;
      rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
      const response: EmailListResponse = { emails: await withLogos(rows, toSummary, request.user.id), ranked: true };
      return response;
    }

    const rows = await sql<(EmailRow & { sort_at: Date })[]>`
      SELECT v.* FROM (${inView}) v
      WHERE true
      ${page}`;
    const response: EmailListResponse = { emails: await withLogos(rows.slice(0, q.limit), toSummary, request.user.id), ...next(rows), ...(await older(rows.length > q.limit)) };
    return response;
  });

  /** Snoozes messages until a time, or brings snoozed ones straight back. */
  app.post('/api/emails/snooze', auth, async (request, reply) => {
    const body = parseBody(snoozeBody, request.body, reply);
    if (!body) return reply;
    const until = body.until ? new Date(body.until) : null;
    if (until && until.getTime() <= Date.now()) return fail(reply, 400, 'invalid_request', 'Choose a time in the future.');

    // Brought back by hand, a message returns to where it was; only a snooze that runs out moves it to the top.
    // Only messages the user can see count. Putting one off is theirs alone, so reading access is enough.
    const mine = sql`SELECT e.id, e.account_id FROM emails e JOIN accounts a ON a.id = e.account_id WHERE ${reaches(sql, request.user.id)} AND e.id IN ${sql(body.ids)}`;
    const changed = until
      ? await sql<{ account_id: string }[]>`
          INSERT INTO snoozes (user_id, email_id, until)
          SELECT ${request.user.id}, t.id, ${until} FROM (${mine}) t
          ON CONFLICT (user_id, email_id) DO UPDATE SET until = EXCLUDED.until, woke_at = NULL
          RETURNING (SELECT account_id FROM emails WHERE id = email_id) AS account_id`
      : await sql<{ account_id: string }[]>`
          DELETE FROM snoozes z USING (${mine}) t WHERE z.user_id = ${request.user.id} AND z.email_id = t.id
          RETURNING t.account_id`;
    // The user's other devices showing the same lists should drop or regain the messages too.
    for (const accountId of new Set(changed.map((r) => r.account_id))) events.publish(request.user.id, { type: 'synced', accountId });
    return { done: changed.length };
  });

  /** One full message plus the summaries of its conversation. */
  app.get<IdParams>('/api/emails/:id', auth, async (request, reply) => {
    const email = await locate(request.user.id, request.params.id);
    if (!email) return notFound(reply);
    const opened = await openRaw(email, reply, request.user.id);
    if (!opened) return reply;
    const { contents: _contents, receiptTo, fromAddress: _fromAddress, forged: _forged, ...parsed } = await parseMessage(opened.raw);

    // One row per message: a copy in another folder (Gmail's All Mail, a Sent copy) is the same message.
    // The conversation is the reader's: with whatever they merged into it, and without what they split out of it.
    const userId = request.user.id;
    const { own, root } = await conversationOf(sql, userId, email);
    const keys = await keysOf(sql, userId, email.account_id, root);
    const keptAs = [...new Set((await keptUnder(sql, userId, keys.map((key) => ({ account_id: email.account_id, key })))).map((k) => k.key))];
    const thread = await sql<EmailRow[]>`
      SELECT DISTINCT ON (coalesce(e.message_id, e.id::text)) e.*, ${readerColumns(sql)}
      FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id
      ${readerJoins(sql, userId)}
      WHERE e.account_id = ${email.account_id} AND e.thread_key IN ${sql(keptAs)}
        AND coalesce(tm.into_key, sp.key, e.thread_key) = ${root}
        AND (e.id = ${email.id} OR m.role IS NULL AND NOT m.in_trash OR m.role NOT IN ('trash', 'junk', 'drafts'))
      ORDER BY coalesce(e.message_id, e.id::text), (e.id = ${email.id}) DESC, (m.role = 'all'), e.received_at`;
    thread.sort((a, b) => a.received_at.getTime() - b.received_at.getTime());
    const self = thread.find((row) => row.id === email.id);
    // A read receipt asked for is offered once: until it is sent or declined, by anyone who has the mailbox.
    const receiptAnswered = receiptTo
      ? (await sql`SELECT 1 FROM receipt_answers WHERE account_id = ${email.account_id} AND message_key = ${email.message_id ?? email.id}`).length > 0
      : false;
    // Found by the same key a note is kept under: its Message-ID, or its id here.
    const [kept] = await sql<{ note: string }[]>`
      SELECT note FROM email_notes WHERE user_id = ${userId} AND account_id = ${email.account_id} AND message_key = ${email.message_id ?? email.id}`;

    if (parsed.invitation) {
      const [mine] = await sql<{ my_status: AttendeeStatus | null }[]>`SELECT my_status FROM events WHERE user_id = ${request.user.id} AND uid = ${parsed.invitation.uid}`;
      if (mine?.my_status) parsed.invitation.myResponse = mine.my_status;
    }

    // Mail loaded before it arrived was not looked through for mentions; it is as it is opened, every copy of it.
    let mentioned = email.mentioned ?? [];
    if (parsed.html && mentioned.length === 0 && !['sent', 'drafts', 'junk', 'trash'].includes(email.role ?? '')) {
      mentioned = mentionedIn(parsed.html);
      if (mentioned.length > 0) {
        await sql`
          UPDATE emails e SET mentioned = ${mentioned}
          WHERE e.account_id = ${email.account_id} AND (e.id = ${email.id} OR ${email.message_id}::text IS NOT NULL AND e.message_id = ${email.message_id})
            AND cardinality(e.mentioned) = 0`;
      }
    }
    // Which of the mailbox's own addresses it mentions, for the app to pick them out in the message.
    const mentionsOf = mentioned.length === 0 ? [] : (await sql<{ address: string }[]>`
      SELECT lower(address) AS address FROM accounts WHERE id = ${email.account_id}
      UNION SELECT lower(address) FROM identities WHERE account_id = ${email.account_id}`).map((r) => r.address).filter((a) => mentioned.includes(a));
    const mentionsMe = mentionsOf.length > 0;

    // The reader's own snooze on it, so the message can offer to bring it back.
    const [snooze] = await sql<{ until: Date }[]>`SELECT until FROM snoozes WHERE user_id = ${userId} AND email_id = ${email.id} AND until IS NOT NULL`;
    const [summary] = await withLogos([{ ...email, snoozed_until: snooze?.until ?? null, ...(self ? { view_thread: self.view_thread, own_subject: self.own_subject, muted: self.muted, has_note: self.has_note, is_vip: self.is_vip, reply_later: self.reply_later, mentions_me: mentionsMe, local_tags: self.local_tags, team_sent_by_id: self.team_sent_by_id, team_sent_by_email: self.team_sent_by_email, my_unread: self.my_unread } : {}) }], toSummary, request.user.id);
    const response: EmailDetailResponse = {
      email: {
        ...summary!,
        ...parsed,
        ...(receiptTo ? { receiptRequest: { to: receiptTo, answered: receiptAnswered } } : {}),
        ...(opened.status ? { smime: opened.status } : {}),
        ...(mentionsOf.length ? { mentionsOf } : {}),
      },
      thread: await withLogos(thread, toSummary, request.user.id),
      ...(kept ? { note: kept.note } : {}),
      muted: self?.muted ?? false,
      merged: keys.length > 1,
      split: own.startsWith(SPLIT) || root.startsWith(SPLIT),
      followed: (await sql`SELECT 1 FROM followed_threads WHERE user_id = ${userId} AND account_id = ${email.account_id} AND thread_key = ${root}`).length > 0,
    };
    return response;
  });

  /**
   * A sender's BIMI logo, cleaned of anything but drawing, for mail that proved it came from them. Served as an
   * image under a policy that lets it do nothing else, even opened on its own.
   */
  app.get<{ Params: { domain: string } }>('/api/senders/logo/:domain', auth, async (request, reply) => {
    const domain = request.params.domain.toLowerCase();
    const [row] = await sql<{ svg: string | null }[]>`SELECT svg FROM bimi_logos WHERE domain = ${domain}`;
    if (!row?.svg) return fail(reply, 404, 'not_found', 'No logo for this sender.');
    return reply
      .header('content-type', 'image/svg+xml; charset=utf-8')
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=604800, immutable')
      .send(row.svg);
  });

  /**
   * An organisation's website icon, for verified mail from it with no BIMI logo: a picture checked by its first bytes
   * when it was fetched (an SVG one cleaned of anything but drawing), served under a policy that lets it do nothing else.
   */
  app.get<{ Params: { domain: string } }>('/api/senders/icon/:domain', auth, async (request, reply) => {
    const domain = request.params.domain.toLowerCase();
    const [row] = await sql<{ type: string | null; bytes: Buffer | null }[]>`SELECT type, bytes FROM site_icons WHERE domain = ${domain}`;
    if (!row?.bytes || !row.type) return fail(reply, 404, 'not_found', 'No icon for this sender.');
    return reply
      .header('content-type', row.type === 'image/svg+xml' ? 'image/svg+xml; charset=utf-8' : row.type)
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=604800, immutable')
      .send(row.bytes);
  });

  const picture = (reply: FastifyReply, type: string, bytes: Buffer | string, cache = 'private, max-age=604800, immutable') =>
    reply
      .header('content-type', type === 'image/svg+xml' ? 'image/svg+xml; charset=utf-8' : type)
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', cache)
      .send(bytes);

  /** A brand mark from Simple Icons, for an organisation's domain. The same for everyone, so it can be kept long. */
  app.get<{ Params: { domain: string } }>('/api/sender-pictures/simple-icons/:domain', auth, async (request, reply) => {
    const svg = simpleIcon(request.params.domain.toLowerCase());
    return svg ? picture(reply, 'image/svg+xml', svg, 'private, max-age=2592000') : fail(reply, 404, 'not_found', 'No mark for this sender.');
  });

  /** A Gravatar picture kept by this server, by the hash of an address. */
  app.get<{ Params: { hash: string } }>('/api/sender-pictures/gravatar/:hash', auth, async (request, reply) => {
    const [row] = await sql<{ type: string | null; bytes: Buffer | null }[]>`SELECT type, bytes FROM gravatars WHERE hash = ${request.params.hash}`;
    return row?.bytes && row.type ? picture(reply, row.type, row.bytes) : fail(reply, 404, 'not_found', 'No picture for this sender.');
  });

  /** The pictures this person set for whole domains. */
  app.get('/api/sender-pictures/domains', auth, async (request) => {
    const rows = await sql<{ domain: string; at: number }[]>`
      SELECT domain, extract(epoch FROM updated_at)::bigint AS at FROM domain_pictures WHERE user_id = ${request.user.id} ORDER BY domain`;
    return { domains: rows.map((r): DomainPicture => ({ domain: r.domain, url: `/api/sender-pictures/domains/${encodeURIComponent(r.domain)}/picture?v=${r.at}` })) };
  });

  app.get<{ Params: { domain: string } }>('/api/sender-pictures/domains/:domain/picture', auth, async (request, reply) => {
    const [row] = await sql<{ type: string; bytes: Buffer }[]>`SELECT type, bytes FROM domain_pictures WHERE user_id = ${request.user.id} AND domain = ${request.params.domain.toLowerCase()}`;
    return row ? picture(reply, row.type, row.bytes) : fail(reply, 404, 'not_found', 'No picture for this domain.');
  });

  /** Sets a picture for a domain: a PNG, JPEG or WebP as a data URL, at most 256 KB, as contact photos are given. */
  app.put<{ Params: { domain: string } }>('/api/sender-pictures/domains/:domain', auth, async (request, reply) => {
    const domain = request.params.domain.trim().toLowerCase().replace(/^@/, '');
    if (!/^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain)) return fail(reply, 400, 'invalid_request', 'That is not a domain, such as example.com.');
    const body = parseBody(z.object({ photo: z.string().max(400_000) }), request.body, reply);
    if (!body) return reply;
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(body.photo);
    const bytes = match ? Buffer.from(match[2]!, 'base64') : undefined;
    if (!match || !bytes || !pictureKind(bytes) || pictureKind(bytes)!.type === 'image/svg+xml') return fail(reply, 400, 'invalid_request', 'Choose a PNG, JPEG or WebP picture.');
    if (bytes.length > 256 * 1024) return fail(reply, 400, 'too_large', 'The picture is larger than 256 KB.');
    const kept = await oneAtATime(sql, 'domain_pictures', request.user.id, async (tx) => {
      const [held] = await tx<{ count: number; mine: boolean }[]>`
        SELECT count(*)::int AS count, bool_or(domain = ${domain}) AS mine FROM domain_pictures WHERE user_id = ${request.user.id}`;
      if (!held?.mine && (held?.count ?? 0) >= 500) return false;
      await tx`
        INSERT INTO domain_pictures (user_id, domain, type, bytes) VALUES (${request.user.id}, ${domain}, ${match[1]!}, ${bytes})
        ON CONFLICT (user_id, domain) DO UPDATE SET type = EXCLUDED.type, bytes = EXCLUDED.bytes, updated_at = now()`;
      return true;
    });
    if (!kept) return fail(reply, 400, 'limit_reached', 'You can have pictures for 500 domains at most.');
    return { ok: true };
  });

  app.delete<{ Params: { domain: string } }>('/api/sender-pictures/domains/:domain', auth, async (request) => {
    await sql`DELETE FROM domain_pictures WHERE user_id = ${request.user.id} AND domain = ${request.params.domain.toLowerCase()}`;
    return { ok: true };
  });

  // ---- Brandfetch, set up by an administrator ----

  const brandfetchSettings = async () => {
    const [row] = await sql<{ value: { clientId: string } }[]>`SELECT value FROM settings WHERE key = 'brandfetch'`;
    return { clientId: row?.value.clientId ?? null };
  };
  app.get('/api/admin/settings/brandfetch', auth, brandfetchSettings);
  app.put('/api/admin/settings/brandfetch', auth, async (request, reply) => {
    const body = parseBody(z.object({ clientId: z.string().trim().min(6).max(200).regex(/^[\w-]+$/, 'is not a Brandfetch client ID') }), request.body, reply);
    if (!body) return reply;
    const [before] = await sql`SELECT 1 FROM settings WHERE key = 'brandfetch'`;
    await sql`INSERT INTO settings (key, value) VALUES ('brandfetch', ${sql.json({ clientId: body.clientId })}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await audit(sql, request.user, before ? 'brandfetch.changed' : 'brandfetch.set_up', body.clientId);
    return brandfetchSettings();
  });
  app.delete('/api/admin/settings/brandfetch', auth, async (request) => {
    const removed = await sql`DELETE FROM settings WHERE key = 'brandfetch' RETURNING key`;
    if (removed.length > 0) await audit(sql, request.user, 'brandfetch.removed');
    return brandfetchSettings();
  });

  /**
   * Who signed a message opened in the browser with a key kept there: the browser found that the signature holds and
   * gives the certificates it carried, the signer's first (never the message). Says whether this server trusts them,
   * and learns the signer's certificate as it would from signed mail it opened itself.
   */
  app.post<IdParams>('/api/emails/:id/smime-signer', auth, async (request, reply) => {
    const body = parseBody(z.object({ certificates: z.array(z.string().max(200_000)).min(1).max(20) }), request.body, reply);
    if (!body) return reply;
    const email = await locate(request.user.id, request.params.id);
    if (!email) return notFound(reply);
    const from = email.from_addrs[0]?.address;
    const fromDomain = from?.slice(from.lastIndexOf('@') + 1).toLowerCase();
    return smime.checkSigner(request.user.id, body.certificates, from, Boolean(fromDomain && email.verified_domain === fromDomain));
  });

  /** The message exactly as the mail server holds it, headers and all, as a .eml file to save or to read as "show original". */
  app.get<IdParams>('/api/emails/:id/raw', auth, async (request, reply) => {
    const email = await locate(request.user.id, request.params.id);
    if (!email) return notFound(reply);
    const raw = await fetchRaw(email, reply);
    if (!raw) return reply;
    const name = (email.subject || 'message').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 80) || 'message';
    // A download with a neutral type: a message is never shown as a page on this origin.
    return reply
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${name}.eml`)}`)
      .header('x-content-type-options', 'nosniff')
      .send(raw);
  });

  /**
   * Unsubscribes from the mailing list a message came from, the way its sender asks: by telling their server
   * directly (one click), or by sending them an email from the account the message arrived in. A sender who
   * offers only a web page is unsubscribed in the browser, by opening it.
   */
  app.post<IdParams>('/api/emails/:id/unsubscribe', auth, async (request, reply) => {
    const email = await locate(request.user.id, request.params.id, 'send');
    if (!email) return notFound(reply);
    const raw = await fetchRaw(email, reply);
    if (!raw) return reply;
    const { unsubscribe } = await parseMessage(raw);
    if (!unsubscribe || (!unsubscribe.oneClick && !unsubscribe.mailto)) return fail(reply, 400, 'no_unsubscribe', 'This message does not offer a way to unsubscribe from here.');

    if (unsubscribe.oneClick && unsubscribe.url) {
      try {
        const status = await postOneClickUnsubscribe(unsubscribe.url);
        if (status >= 200 && status < 400) return { done: 'one_click' } satisfies UnsubscribeResponse;
        if (!unsubscribe.mailto) return fail(reply, 502, 'unsubscribe_failed', 'The sender\'s server answered {status}. Try the unsubscribe link in the message.', { status });
      } catch (err) {
        if (!unsubscribe.mailto) return fail(reply, 502, 'unsubscribe_failed', 'The sender\'s server could not be reached: {reason}', { reason: describeError(err) });
      }
    }

    // By mail from here on: sending, which a role allows apart.
    if (!mailSendAllowed(request.user.permissions)) return fail(reply, 403, 'forbidden', SEND_NOT_ALLOWED);
    // mailto:list@example.com?subject=unsubscribe&body=... (RFC 6068). Only the subject and body are taken from it.
    const target = (() => {
      try {
        return new URL(unsubscribe.mailto!);
      } catch {
        return undefined;
      }
    })();
    const to = (target && decodeComponent(target.pathname))?.split(',')[0]!.trim();
    if (!target || !to || !z.string().email().safeParse(to).success) return fail(reply, 400, 'no_unsubscribe', 'The unsubscribe address in this message is not usable.');
    const [identity] = await sql<{ id: string }[]>`SELECT id FROM identities WHERE account_id = ${email.account_id} ORDER BY is_default DESC, address LIMIT 1`;
    if (!identity) return fail(reply, 400, 'no_identity', 'This account has no address to send from.');
    const result = await outbox.deliver(request.user.id, {
      unattended: true,
      identityId: identity.id,
      to: [to],
      cc: [],
      bcc: [],
      subject: (target.searchParams.get('subject') ?? 'unsubscribe').slice(0, 200),
      text: (target.searchParams.get('body') ?? 'unsubscribe').slice(0, 2000),
    });
    if (!result.ok) return fail(reply, result.status, result.error, result.message, result.vars);
    return { done: 'email' } satisfies UnsubscribeResponse;
  });

  /**
   * Answers a message's request for a read receipt: sends one (RFC 8098) from the account it arrived in, or with
   * `send: false` declines. Either way it is not asked again. Sending one needs the right to send from the mailbox.
   */
  app.post<IdParams>('/api/emails/:id/receipt', auth, async (request, reply) => {
    const body = parseBody(z.object({ send: z.boolean() }), request.body, reply);
    if (!body) return reply;
    const email = await locate(request.user.id, request.params.id, body.send ? 'send' : 'read');
    if (!email) return notFound(reply);
    const key = email.message_id ?? email.id;
    const [answered] = await sql`SELECT 1 FROM receipt_answers WHERE account_id = ${email.account_id} AND message_key = ${key}`;
    if (answered) return fail(reply, 409, 'answered', 'This read receipt was already answered.');
    if (body.send) {
      const raw = await fetchRaw(email, reply);
      if (!raw) return reply;
      const { receiptTo } = await parseMessage(raw);
      if (!receiptTo) return fail(reply, 400, 'no_receipt', 'This message does not ask for a read receipt.');
      // From the address it was sent to, when that is one of the account's; otherwise the account's default.
      const identities = await sql<{ id: string; address: string; is_default: boolean }[]>`SELECT id, address, is_default FROM identities WHERE account_id = ${email.account_id}`;
      const to = new Set(email.to_addrs.map((a) => a.address.toLowerCase()));
      const identity = identities.find((i) => to.has(i.address.toLowerCase())) ?? identities.find((i) => i.is_default) ?? identities[0];
      if (!identity) return fail(reply, 400, 'no_identity', 'This account has no address to send from.');
      const result = await outbox.deliver(request.user.id, {
        identityId: identity.id,
        to: [receiptTo],
        cc: [],
        bcc: [],
        subject: `Read: ${email.subject}`.slice(0, 900),
        text: '',
        receipt: {
          originalMessageId: email.message_id ?? undefined,
          finalRecipient: identity.address,
          text: `This is a receipt for the message you sent to ${identity.address}${email.subject ? ` with the subject "${email.subject}"` : ''}. It was shown on the recipient's screen on ${new Date().toUTCString()}. That does not mean it was read or understood.`,
        },
      });
      if (!result.ok) return fail(reply, result.status, result.error, result.message, result.vars);
    }
    await sql`INSERT INTO receipt_answers (account_id, message_key, sent) VALUES (${email.account_id}, ${key}, ${body.send}) ON CONFLICT DO NOTHING`;
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string; index: string } }>('/api/emails/:id/attachments/:index', auth, async (request, reply) => {
    const email = await locate(request.user.id, request.params.id);
    if (!email) return notFound(reply);
    const opened = await openRaw(email, reply, request.user.id);
    if (!opened) return reply;
    const parsed = await parseMessage(opened.raw);
    const index = Number(request.params.index);
    const info = parsed.attachments[index];
    const content = parsed.contents[index];
    if (!info || !content) return fail(reply, 404, 'not_found', 'Attachment not found.');

    // Always a download with a neutral type: an attachment must never render as a page on this origin.
    return reply
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(info.filename)}`)
      .header('x-content-type-options', 'nosniff')
      .send(Buffer.from(content));
  });

  app.post<IdParams>('/api/emails/:id/flags', auth, async (request, reply) => {
    const body = parseBody(flagsBody, request.body, reply);
    if (!body) return reply;
    // Anyone who has a mailbox of the organisation's marks its mail read or unread for themselves; changing it on
    // the mail server takes the right to answer it.
    const email = await locate(request.user.id, request.params.id, 'read');
    if (!email) return notFound(reply);
    const [account] = await sql<{ team: boolean; may_send: boolean }[]>`
      SELECT a.user_id IS NULL AND EXISTS (
          SELECT 1 FROM conversation_messages cm WHERE cm.account_id = a.id AND cm.message_key = ${email.message_key} AND NOT cm.placeholder) AS team,
        ${reaches(sql, request.user.id, 'send')} AS may_send
      FROM accounts a WHERE a.id = ${email.account_id}`;
    const own = Boolean(account?.team && body.unread !== undefined);
    if (!account?.may_send && (!own || body.flagged !== undefined)) return notFound(reply);
    if (own) await markForReader(sql, request.user.id, [{ account_id: email.account_id, message_key: email.message_key! }], body.unread!);

    // The mail server's mark, which other mail apps show, is read once anyone has read it; unread is the reader's own.
    const serverUnread = body.unread === undefined ? undefined : !own ? body.unread : body.unread === false && email.is_unread && account?.may_send ? false : undefined;
    const flags = {
      ...(serverUnread !== undefined ? { unread: serverUnread } : {}),
      ...(body.flagged !== undefined ? { flagged: body.flagged } : {}),
    };
    if (Object.keys(flags).length === 0) return reply.code(204).send();
    await pool.use(email.account_id, (s) => s.setFlags(email.path, [Number(email.uid)], flags));

    const unread = serverUnread ?? email.is_unread;
    await sql.begin(async (tx) => {
      await tx`UPDATE emails SET is_unread = ${unread}, is_flagged = ${body.flagged ?? email.is_flagged} WHERE id = ${email.id}`;
      if (unread !== email.is_unread) {
        // Keep the folder's badge right without waiting for the next sync.
        await tx`
          UPDATE mailboxes SET unread_emails = greatest(0, unread_emails + ${unread ? 1 : -1})
          WHERE id = ${email.mailbox_id}`;
      }
    });
    return reply.code(204).send();
  });

  app.post<IdParams>('/api/emails/:id/move', auth, async (request, reply) => {
    const body = parseBody(moveBody, request.body, reply);
    if (!body) return reply;
    if (!mailDeleteAllowed(request.user.permissions, body.to === 'trash')) return fail(reply, 403, 'forbidden', DELETE_NOT_ALLOWED);
    const email = await locate(request.user.id, request.params.id, 'send');
    if (!email) return notFound(reply);
    const uid = Number(email.uid);

    if (body.to === 'trash' && email.role === 'trash') {
      await pool.use(email.account_id, (s) => s.expunge(email.path, [uid]));
    } else {
      // Gmail has no Archive folder; taking a message out of the inbox leaves it in All Mail.
      const roles = body.to === 'archive' ? ['archive', 'all'] : [body.to];
      const [target] = await sql<{ id: string; path: string }[]>`
        SELECT id, path FROM mailboxes
        WHERE account_id = ${email.account_id} AND role IN ${sql(roles)}
        ORDER BY (role = 'all') LIMIT 1`;
      if (!target) {
        if (body.to === 'archive') return fail(reply, 409, 'no_folder', 'This account has no Archive folder.');
        if (body.to === 'trash') return fail(reply, 409, 'no_folder', 'This account has no Trash folder.');
        if (body.to === 'junk') return fail(reply, 409, 'no_folder', 'This account has no Spam folder.');
        return fail(reply, 409, 'no_folder', 'This account has no Inbox.');
      }
      if (target.id === email.mailbox_id) return reply.code(204).send();
      await pool.use(email.account_id, (s) => s.move(email.path, [uid], target.path));
    }

    await sql.begin(async (tx) => {
      await tx`DELETE FROM emails WHERE id = ${email.id}`;
      await tx`
        UPDATE mailboxes SET total_emails = greatest(0, total_emails - 1),
          unread_emails = greatest(0, unread_emails - ${email.is_unread ? 1 : 0})
        WHERE id = ${email.mailbox_id}`;
    });
    resync(email.account_id);
    return reply.code(204).send();
  });

  /** Copies a message's attachments onto a draft, for forwarding. Images shown inside the body are left out. */
  app.post<{ Params: { id: string; emailId: string } }>('/api/drafts/:id/attachments/from/:emailId', auth, async (request, reply) => {
    const { id } = request.params;
    const [draft] = z.string().uuid().safeParse(id).success ? await sql`SELECT 1 FROM drafts WHERE id = ${id} AND user_id = ${request.user.id}` : [];
    const email = await locate(request.user.id, request.params.emailId);
    if (!draft || !email) return fail(reply, 404, 'not_found', 'Draft or message not found.');

    const opened = await openRaw(email, reply, request.user.id);
    if (!opened) return reply;
    const parsed = await parseMessage(opened.raw);
    const files = parsed.attachments.filter((a) => !a.inline).map((a) => ({ filename: a.filename, mimeType: a.mimeType, content: Buffer.from(parsed.contents[a.index]!) }));
    const added = await attachToDraft(sql, request.user.id, id, files);
    if (added === 'not_found') return fail(reply, 404, 'not_found', 'Draft or message not found.');
    if (added === 'draft_full') return fail(reply, 413, 'too_large', 'Attachments on one message can total 25 MB at most.');
    if (added === 'person_full') return fail(reply, 413, 'drafts_full', 'Your drafts already hold as many attachments as they can. Send or delete some drafts with files, and try again.');
    const attachments = await sql<DraftAttachment[]>`
      SELECT id, filename, mime_type AS "mimeType", size_bytes AS size
      FROM draft_attachments WHERE draft_id = ${id} ORDER BY created_at, id`;
    events.publish(request.user.id, { type: 'drafts' });
    return { attachments };
  });

  // Files go with the draft; the text and its formatting can still be large.
  app.post('/api/send', { ...auth, bodyLimit: 16 * 1024 * 1024 }, async (request, reply) => {
    const body = parseBody(sendBody, request.body, reply);
    if (!body) return reply;
    // A team reply a teammate took over is theirs to send now, not its first writer's.
    const takenBy = body.draftId ? await takenOverBy(sql, request.user.id, body.draftId) : undefined;
    if (takenBy) return fail(reply, 409, 'taken_over', '{name} took over this reply.', { name: takenBy });
    const result = await outbox.deliver(request.user.id, body);
    if (!result.ok && result.collision) return reply.code(409).send({ error: 'conversation_changed', message: result.message, ...result.collision } satisfies CollisionError);
    if (!result.ok && result.signHere) return signHere(reply, result);
    if (!result.ok) return fail(reply, result.status, result.error, result.message, result.vars);
    return reply.code(202).send({ status: 'sent' });
  });
}
