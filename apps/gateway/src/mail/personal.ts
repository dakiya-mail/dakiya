import type { FastifyInstance } from 'fastify';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { fail, parseBody, requireUser } from '../auth.js';
import type { Sql } from '../db.js';
import { reaches } from '../access.js';
import { applyTeamMerges, mergeTeamConversations, putBackTeamConversation, separateTeamConversations, splitTeamConversation } from './team.js';
import { oneAtATime } from '../limits.js';

/**
 * What each reader keeps for themselves about mail: conversations they muted, renamed or merged, and notes on
 * messages. None of it is on the mail server, and nobody else who has the mailbox sees it.
 */

/** The database, or a transaction in it. */
type Db = Sql | TransactionSql;

/** How a message is known to a note: its Message-ID, so the note follows it between folders, or its id here. Written for a message called `e`. */
export const messageKey = (sql: Sql) => sql`coalesce(e.message_id, e.id::text)`;

/**
 * Joins what the reader keeps about each message onto a query whose message is called `e`. The conversation a
 * message is in for this reader is `coalesce(tm.into_key, sp.key, e.thread_key)`: its own (`sp.key` when they split
 * it, or a message it answers, out of the one it came in), or the one they merged that into.
 */
export const readerJoins = (sql: Db, userId: string) => sql`
  LEFT JOIN LATERAL (${splitOf(sql, userId)}) sp ON true
  LEFT JOIN thread_merges tm ON tm.user_id = ${userId} AND tm.account_id = e.account_id AND tm.thread_key = coalesce(sp.key, e.thread_key)
  LEFT JOIN thread_names tn ON tn.user_id = ${userId} AND tn.account_id = e.account_id AND tn.thread_key = coalesce(tm.into_key, sp.key, e.thread_key)
  LEFT JOIN muted_threads mt ON mt.user_id = ${userId} AND mt.account_id = e.account_id AND mt.thread_key = coalesce(tm.into_key, sp.key, e.thread_key)
  LEFT JOIN email_notes nt ON nt.user_id = ${userId} AND nt.account_id = e.account_id AND nt.message_key = coalesce(e.message_id, e.id::text)
  LEFT JOIN vip_senders vp ON vp.user_id = ${userId} AND vp.value = lower(e.from_addrs -> 0 ->> 'address')
  LEFT JOIN reply_later rl ON rl.user_id = ${userId} AND rl.account_id = e.account_id AND rl.message_key = coalesce(e.message_id, e.id::text)
  -- Which teammate sent the message from Dakiya, in a mailbox of the organisation's. The same for everyone.
  LEFT JOIN conversation_messages tcm ON tcm.account_id = e.account_id AND tcm.message_key = e.message_key
  LEFT JOIN users tsb ON tsb.id = tcm.sent_by
  -- Read or unread for this reader, in a mailbox of the organisation's (see teamUnread).
  LEFT JOIN team_reads trd ON tcm.message_key IS NOT NULL AND trd.user_id = ${userId} AND trd.account_id = e.account_id AND trd.message_key = e.message_key
  LEFT JOIN team_read_since trs ON tcm.message_key IS NOT NULL AND trs.user_id = ${userId} AND trs.account_id = e.account_id`;

/**
 * Whether a message called `e` mentions its mailbox with @: the account's address or one it sends as. The same for
 * everyone who has the mailbox.
 */
export const mentionsMailbox = (sql: Db) => sql`(cardinality(e.mentioned) > 0 AND e.mentioned && ARRAY(
  SELECT lower(ma.address) FROM accounts ma WHERE ma.id = e.account_id
  UNION SELECT lower(mi.address) FROM identities mi WHERE mi.account_id = e.account_id))`;

/** The columns `readerJoins` adds, to select alongside `e.*`. */
export const readerColumns = (sql: Sql) => sql`
  coalesce(tm.into_key, sp.key, e.thread_key) AS view_thread, tn.subject AS own_subject,
  (mt.thread_key IS NOT NULL) AS muted, (nt.message_key IS NOT NULL) AS has_note,
  (vp.value IS NOT NULL) AS is_vip, (rl.message_key IS NOT NULL) AS reply_later,
  CASE WHEN cardinality(e.mentioned) = 0 THEN false ELSE ${mentionsMailbox(sql)} END AS mentions_me,
  -- Tags kept here for mail whose server keeps no keywords. They are the mailbox's, like keywords, not the reader's.
  ARRAY(SELECT t.keyword FROM email_tags t WHERE t.account_id = e.account_id AND t.message_key = coalesce(e.message_id, e.id::text)) AS local_tags,
  tsb.id AS team_sent_by_id, tsb.email AS team_sent_by_email,
  CASE WHEN tcm.message_key IS NULL OR tcm.placeholder THEN e.is_unread
    ELSE coalesce(trd.unread, coalesce(tcm.arrived_unread, e.is_unread) AND tcm.first_seen_at >= coalesce(trs.since, '-infinity')) END AS my_unread`;

/** What `readerColumns` adds to a row. */
export interface ReaderFields {
  view_thread?: string;
  own_subject?: string | null;
  muted?: boolean;
  has_note?: boolean;
  is_vip?: boolean;
  reply_later?: boolean;
  mentions_me?: boolean;
  local_tags?: string[];
  team_sent_by_id?: string | null;
  team_sent_by_email?: string | null;
  /** Unread for this reader: their own, in a mailbox of the organisation's; else the mail server's. */
  my_unread?: boolean;
}

/**
 * Whether a message called `e` is unread for a reader, without the joins of `readerJoins`. In a mailbox of the
 * organisation's, each person's own: as they marked it, else as it arrived (unread, unless it came already read) if
 * it arrived since they were given the mailbox, else read. Elsewhere, as the mail server says. The reader may be
 * given as an expression of the query, such as n.user_id.
 */
export const teamUnread = (sql: Db, userId: string | ReturnType<Db>) => sql`coalesce((
  SELECT coalesce(r.unread, coalesce(cm.arrived_unread, e.is_unread) AND cm.first_seen_at >= coalesce(s.since, '-infinity'))
  FROM conversation_messages cm
  LEFT JOIN team_reads r ON r.user_id = ${userId} AND r.account_id = cm.account_id AND r.message_key = cm.message_key
  LEFT JOIN team_read_since s ON s.user_id = ${userId} AND s.account_id = cm.account_id
  WHERE cm.account_id = e.account_id AND cm.message_key = e.message_key AND NOT cm.placeholder), e.is_unread)`;

/**
 * How many messages of a folder of the organisation's are unread for a reader (see teamUnread), the folder given as
 * an expression of the query it goes in, such as m.id. Counted from the mail loaded here.
 */
export const teamUnreadIn = (sql: Db, userId: string, mailbox: ReturnType<Db>) => sql`(
  SELECT count(*)::int FROM emails e
  LEFT JOIN conversation_messages cm ON cm.account_id = e.account_id AND cm.message_key = e.message_key AND NOT cm.placeholder
  LEFT JOIN team_reads r ON cm.message_key IS NOT NULL AND r.user_id = ${userId} AND r.account_id = e.account_id AND r.message_key = e.message_key
  LEFT JOIN team_read_since s ON s.user_id = ${userId} AND s.account_id = e.account_id
  WHERE e.mailbox_id = ${mailbox} AND CASE WHEN cm.message_key IS NULL THEN e.is_unread
    ELSE coalesce(r.unread, coalesce(cm.arrived_unread, e.is_unread) AND cm.first_seen_at >= coalesce(s.since, '-infinity')) END)`;

/** Marks messages of a mailbox of the organisation's read or unread for one reader alone. */
export async function markForReader(sql: Db, userId: string, messages: { account_id: string; message_key: string }[], unread: boolean): Promise<void> {
  // Copies in several folders are one message.
  const once = [...new Map(messages.map((m) => [`${m.account_id}\u0000${m.message_key}`, m])).values()];
  if (once.length === 0) return;
  await sql`
    INSERT INTO team_reads (user_id, account_id, message_key, unread)
    SELECT ${userId}, a, k, ${unread} FROM unnest(${once.map((m) => m.account_id)}::uuid[], ${once.map((m) => m.message_key)}::text[]) AS t(a, k)
    ON CONFLICT (user_id, account_id, message_key) DO UPDATE SET unread = EXCLUDED.unread`;
}

/** What a split conversation is known by. */
export const SPLIT = 'split:';

/**
 * The conversation the reader split a message called `e` out into, if they did: the split of the message itself, or
 * else of the nearest message it answers. Only messages of the conversation it left are looked at.
 */
const splitOf = (sql: Db, userId: string) => sql`
  SELECT ${SPLIT} || s.message_key AS key FROM thread_splits s
  WHERE s.user_id = ${userId} AND s.account_id = e.account_id AND s.from_key = e.thread_key
    AND (s.message_key = coalesce(e.message_id, e.id::text) OR s.message_key = ANY(e.refs))
  ORDER BY (s.message_key = coalesce(e.message_id, e.id::text)) DESC, array_position(e.refs, s.message_key) DESC NULLS LAST
  LIMIT 1`;

/** What is needed of a message to know its conversation. */
export interface Placeable {
  id: string;
  account_id: string;
  thread_key: string;
  message_id: string | null;
  refs: string[];
}

/** The conversation a message is in for this reader before merges: one they split it into, or the one it came in. */
export async function ownKeyOf(sql: Db, userId: string, email: Placeable): Promise<string> {
  const splits = await sql<{ message_key: string }[]>`
    SELECT message_key FROM thread_splits WHERE user_id = ${userId} AND account_id = ${email.account_id} AND from_key = ${email.thread_key}`;
  if (splits.length === 0) return email.thread_key;
  const keys = new Set(splits.map((s) => s.message_key));
  const own = email.message_id ?? email.id;
  if (keys.has(own)) return SPLIT + own;
  const nearest = [...email.refs].reverse().find((r) => keys.has(r));
  return nearest ? SPLIT + nearest : email.thread_key;
}

/** The conversation a message is in for this reader, after their splits and merges. */
export async function conversationOf(sql: Db, userId: string, email: Placeable): Promise<{ own: string; root: string }> {
  const own = await ownKeyOf(sql, userId, email);
  return { own, root: await rootOf(sql, userId, email.account_id, own) };
}

/**
 * The thread keys under which the messages of some of the reader's conversations are kept: their own, and for one
 * split off, that of the conversation it left. Whose they are after splits and merges is `view_thread`'s to say.
 */
export async function keptUnder(sql: Db, userId: string, pairs: { account_id: string; key: string }[]): Promise<{ account_id: string; key: string }[]> {
  const split = pairs.filter((p) => p.key.startsWith(SPLIT));
  if (split.length === 0) return pairs;
  const rows = await sql<{ account_id: string; message_key: string; from_key: string }[]>`
    SELECT account_id, message_key, from_key FROM thread_splits
    WHERE user_id = ${userId} AND (account_id, message_key) IN (SELECT * FROM unnest(${split.map((p) => p.account_id)}::uuid[], ${split.map((p) => p.key.slice(SPLIT.length))}::text[]))`;
  const from = new Map(rows.map((r) => [`${r.account_id}\u0000${r.message_key}`, r.from_key]));
  return pairs.map((p) => (p.key.startsWith(SPLIT) ? { account_id: p.account_id, key: from.get(`${p.account_id}\u0000${p.key.slice(SPLIT.length)}`) ?? p.key } : p));
}

/** The conversation a thread key belongs to for this reader: the one it was merged into, or itself. */
export async function rootOf(sql: Db, userId: string, accountId: string, threadKey: string): Promise<string> {
  const [row] = await sql<{ into_key: string }[]>`
    SELECT into_key FROM thread_merges WHERE user_id = ${userId} AND account_id = ${accountId} AND thread_key = ${threadKey}`;
  return row?.into_key ?? threadKey;
}

/** Every thread key that makes up a reader's conversation: its root and whatever was merged into it. */
export async function keysOf(sql: Db, userId: string, accountId: string, root: string): Promise<string[]> {
  const rows = await sql<{ thread_key: string }[]>`
    SELECT thread_key FROM thread_merges WHERE user_id = ${userId} AND account_id = ${accountId} AND into_key = ${root}`;
  return [root, ...rows.map((r) => r.thread_key)];
}

const uuid = z.string().uuid();
/** The longest note kept on one message. */
const NOTE_LENGTH = 10_000;

export function personalRoutes(app: FastifyInstance, deps: { sql: Sql }): void {
  const { sql } = deps;
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };

  /** A message the reader can see, with what identifies it and its conversation. Seeing it is enough: all of this is theirs alone. */
  async function find(userId: string, emailId: string) {
    if (!uuid.safeParse(emailId).success) return undefined;
    const [row] = await sql<(Placeable & { key: string; message_key: string | null })[]>`
      SELECT e.id, e.account_id, e.thread_key, e.message_id, e.refs, e.message_key, ${messageKey(sql)} AS key FROM emails e JOIN accounts a ON a.id = e.account_id
      WHERE e.id = ${emailId} AND ${reaches(sql, userId)}`;
    return row;
  }
  const notFound = (reply: Parameters<typeof fail>[0]) => fail(reply, 404, 'not_found', 'Message not found.');

  /** A mailbox of the organisation's the reader may answer: merging and separating there is for the whole team. */
  async function teamMailbox(userId: string, accountId: string) {
    const [row] = await sql<{ address: string }[]>`
      SELECT a.address FROM accounts a WHERE a.id = ${accountId} AND a.user_id IS NULL AND ${reaches(sql, userId, 'send')}`;
    return row;
  }

  /** Mutes the conversation a message is in, or with `muted: false` lets it back into the inbox. */
  app.post<IdParams>('/api/emails/:id/mute', auth, async (request, reply) => {
    const body = parseBody(z.object({ muted: z.boolean() }), request.body, reply);
    if (!body) return reply;
    const email = await find(request.user.id, request.params.id);
    if (!email) return notFound(reply);
    const { root } = await conversationOf(sql, request.user.id, email);
    if (body.muted) {
      await sql`INSERT INTO muted_threads (user_id, account_id, thread_key) VALUES (${request.user.id}, ${email.account_id}, ${root}) ON CONFLICT DO NOTHING`;
    } else {
      await sql`DELETE FROM muted_threads WHERE user_id = ${request.user.id} AND account_id = ${email.account_id} AND thread_key = ${root}`;
    }
    return reply.code(204).send();
  });

  /** Keeps a note on a message for the reader alone. An empty note removes it. */
  app.put<IdParams>('/api/emails/:id/note', auth, async (request, reply) => {
    const body = parseBody(z.object({ note: z.string().max(NOTE_LENGTH) }), request.body, reply);
    if (!body) return reply;
    const email = await find(request.user.id, request.params.id);
    if (!email) return notFound(reply);
    const note = body.note.trim();
    if (note) {
      await sql`
        INSERT INTO email_notes (user_id, account_id, message_key, note) VALUES (${request.user.id}, ${email.account_id}, ${email.key}, ${note})
        ON CONFLICT (user_id, account_id, message_key) DO UPDATE SET note = EXCLUDED.note, updated_at = now()`;
    } else {
      await sql`DELETE FROM email_notes WHERE user_id = ${request.user.id} AND account_id = ${email.account_id} AND message_key = ${email.key}`;
    }
    return reply.code(204).send();
  });

  /** Gives the conversation a message is in a name of the reader's own. An empty name goes back to its subject. */
  app.put<IdParams>('/api/emails/:id/thread-name', auth, async (request, reply) => {
    const body = parseBody(z.object({ name: z.string().trim().max(300).regex(/^[^\r\n]*$/, 'must be a single line') }), request.body, reply);
    if (!body) return reply;
    const email = await find(request.user.id, request.params.id);
    if (!email) return notFound(reply);
    const { root } = await conversationOf(sql, request.user.id, email);
    if (body.name) {
      await sql`
        INSERT INTO thread_names (user_id, account_id, thread_key, subject) VALUES (${request.user.id}, ${email.account_id}, ${root}, ${body.name})
        ON CONFLICT (user_id, account_id, thread_key) DO UPDATE SET subject = EXCLUDED.subject`;
    } else {
      await sql`DELETE FROM thread_names WHERE user_id = ${request.user.id} AND account_id = ${email.account_id} AND thread_key = ${root}`;
    }
    return reply.code(204).send();
  });

  /**
   * Merges the conversations of some messages into one, for the reader. They must be in one account, since
   * conversations are kept per account. The first message's conversation is the one the rest join, and keeps
   * its name; one that was muted keeps the whole merged conversation muted.
   */
  app.post('/api/emails/merge', auth, async (request, reply) => {
    const body = parseBody(z.object({ ids: z.array(uuid).min(2).max(200) }), request.body, reply);
    if (!body) return reply;
    const rows = await sql<Placeable[]>`
      SELECT e.id, e.account_id, e.thread_key, e.message_id, e.refs FROM emails e JOIN accounts a ON a.id = e.account_id
      WHERE e.id IN ${sql(body.ids)} AND ${reaches(sql, request.user.id)}`;
    if (rows.length !== new Set(body.ids).size) return notFound(reply);
    const accountId = rows[0]!.account_id;
    if (rows.some((r) => r.account_id !== accountId)) return fail(reply, 400, 'several_accounts', 'Only conversations of one account can be merged.');
    const userId = request.user.id;
    const ordered = body.ids.map((id) => rows.find((r) => r.id === id)!);
    const roots = [...new Set(await Promise.all(ordered.map(async (r) => (await conversationOf(sql, userId, r)).root)))];
    const [target, ...others] = roots;
    if (!target || others.length === 0) return { threadId: target };
    await sql.begin(async (tx) => {
      // Whatever was merged into the others now belongs to the target, and so do the others themselves.
      await tx`UPDATE thread_merges SET into_key = ${target} WHERE user_id = ${userId} AND account_id = ${accountId} AND into_key IN ${tx(others)}`;
      for (const key of others) {
        await tx`
          INSERT INTO thread_merges (user_id, account_id, thread_key, into_key) VALUES (${userId}, ${accountId}, ${key}, ${target})
          ON CONFLICT (user_id, account_id, thread_key) DO UPDATE SET into_key = EXCLUDED.into_key`;
      }
      // A name given to one of the others is kept when the target has none; muting any of them mutes the whole.
      await tx`
        INSERT INTO thread_names (user_id, account_id, thread_key, subject)
        SELECT user_id, account_id, ${target}, subject FROM thread_names
        WHERE user_id = ${userId} AND account_id = ${accountId} AND thread_key IN ${tx(others)} LIMIT 1
        ON CONFLICT DO NOTHING`;
      await tx`DELETE FROM thread_names WHERE user_id = ${userId} AND account_id = ${accountId} AND thread_key IN ${tx(others)}`;
      const [muted] = await tx`SELECT 1 FROM muted_threads WHERE user_id = ${userId} AND account_id = ${accountId} AND thread_key IN ${tx(others)}`;
      if (muted) await tx`INSERT INTO muted_threads (user_id, account_id, thread_key) VALUES (${userId}, ${accountId}, ${target}) ON CONFLICT DO NOTHING`;
      await tx`DELETE FROM muted_threads WHERE user_id = ${userId} AND account_id = ${accountId} AND thread_key IN ${tx(others)}`;

      // In a team mailbox, someone who may answer it merges for everyone: in every view, and the team's conversations.
      const team = await teamMailbox(userId, accountId);
      if (team) {
        await tx`UPDATE team_thread_merges SET into_key = ${target} WHERE account_id = ${accountId} AND into_key IN ${tx(others)}`;
        for (const key of others) {
          await tx`
            INSERT INTO team_thread_merges (account_id, thread_key, into_key) VALUES (${accountId}, ${key}, ${target})
            ON CONFLICT (account_id, thread_key) DO UPDATE SET into_key = EXCLUDED.into_key`;
        }
        await applyTeamMerges(tx, accountId);
        const conversations = await tx<{ id: string; conversation_id: string }[]>`
          SELECT e.id, cm.conversation_id FROM emails e
          JOIN conversation_messages cm ON cm.account_id = e.account_id AND cm.message_key = e.message_key
          WHERE e.id IN ${tx(body.ids)}`;
        const ids = [...new Set(body.ids.map((id) => conversations.find((c) => c.id === id)?.conversation_id).filter((id): id is string => Boolean(id)))];
        const [first, ...rest] = ids;
        if (first && rest.length > 0) await mergeTeamConversations(tx, accountId, first, rest);
      }
    });
    return { threadId: target };
  });

  /** Asks to be told of new mail in a message's conversation, or with `followed: false` stops. */
  app.post<IdParams>('/api/emails/:id/follow', auth, async (request, reply) => {
    const body = parseBody(z.object({ followed: z.boolean() }), request.body, reply);
    if (!body) return reply;
    const email = await find(request.user.id, request.params.id);
    if (!email) return notFound(reply);
    const { root } = await conversationOf(sql, request.user.id, email);
    if (body.followed) {
      await sql`INSERT INTO followed_threads (user_id, account_id, thread_key) VALUES (${request.user.id}, ${email.account_id}, ${root}) ON CONFLICT DO NOTHING`;
    } else {
      await sql`DELETE FROM followed_threads WHERE user_id = ${request.user.id} AND account_id = ${email.account_id} AND thread_key = ${root}`;
    }
    return reply.code(204).send();
  });

  /** Puts messages on the reader's pile to reply to later, or takes them off. Answering one takes it off by itself. */
  app.post('/api/emails/later', auth, async (request, reply) => {
    const body = parseBody(z.object({ ids: z.array(uuid).min(1).max(500), later: z.boolean() }), request.body, reply);
    if (!body) return reply;
    const rows = await sql<{ account_id: string; key: string }[]>`
      SELECT e.account_id, ${messageKey(sql)} AS key FROM emails e JOIN accounts a ON a.id = e.account_id
      WHERE e.id IN ${sql(body.ids)} AND ${reaches(sql, request.user.id)}`;
    for (const row of rows) {
      if (body.later) {
        await sql`INSERT INTO reply_later (user_id, account_id, message_key) VALUES (${request.user.id}, ${row.account_id}, ${row.key}) ON CONFLICT DO NOTHING`;
      } else {
        await sql`DELETE FROM reply_later WHERE user_id = ${request.user.id} AND account_id = ${row.account_id} AND message_key = ${row.key}`;
      }
    }
    return { done: rows.length };
  });

  /** The reader's VIPs: addresses whose mail is marked, gathered in a view of its own, and always announced. */
  const vips = async (userId: string) => (await sql<{ value: string }[]>`SELECT value FROM vip_senders WHERE user_id = ${userId} ORDER BY value`).map((r) => r.value);
  const vipBody = z.object({ value: z.string().trim().toLowerCase().email().max(254) });
  app.get('/api/vips', auth, async (request) => ({ vips: await vips(request.user.id) }));
  app.put('/api/vips', auth, async (request, reply) => {
    const body = parseBody(vipBody, request.body, reply);
    if (!body) return reply;
    const kept = await oneAtATime(sql, 'vip_senders', request.user.id, async (tx) => {
      const [held] = await tx<{ count: number; known: boolean }[]>`
        SELECT count(*)::int AS count, coalesce(bool_or(value = ${body.value}), false) AS known FROM vip_senders WHERE user_id = ${request.user.id}`;
      if (held?.known) return true;
      if ((held?.count ?? 0) >= 500) return false;
      await tx`INSERT INTO vip_senders (user_id, value) VALUES (${request.user.id}, ${body.value}) ON CONFLICT DO NOTHING`;
      return true;
    });
    if (!kept) return fail(reply, 400, 'too_many', 'You can have 500 VIPs at most.');
    return { vips: await vips(request.user.id) };
  });
  app.delete('/api/vips', auth, async (request, reply) => {
    const body = parseBody(vipBody, request.body, reply);
    if (!body) return reply;
    await sql`DELETE FROM vip_senders WHERE user_id = ${request.user.id} AND value = ${body.value}`;
    return { vips: await vips(request.user.id) };
  });

  /** How many messages a reader's conversation has, not counting the bin, junk and drafts. */
  async function countIn(db: Db, userId: string, accountId: string, root: string): Promise<number> {
    const keys = await keysOf(db, userId, accountId, root);
    const kept = [...new Set((await keptUnder(db, userId, keys.map((key) => ({ account_id: accountId, key })))).map((k) => k.key))];
    const [row] = await db<{ n: number }[]>`
      SELECT count(DISTINCT coalesce(e.message_id, e.id::text))::int AS n
      FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id
      ${readerJoins(db, userId)}
      WHERE e.account_id = ${accountId} AND e.thread_key IN ${db(kept)}
        AND coalesce(tm.into_key, sp.key, e.thread_key) = ${root}
        AND (m.role IS NULL AND NOT m.in_trash OR m.role NOT IN ('trash', 'junk', 'drafts'))`;
    return row?.n ?? 0;
  }

  /**
   * Splits a message out of its conversation, with the replies to it (and those to come), into one of their own, for
   * the reader; in a team mailbox, by someone who may answer it, for everyone. It leaves a merged conversation too.
   */
  app.post<IdParams>('/api/emails/:id/split', auth, async (request, reply) => {
    const userId = request.user.id;
    const email = await find(userId, request.params.id);
    if (!email) return notFound(reply);
    const { own, root } = await conversationOf(sql, userId, email);
    if (own === SPLIT + email.key) return { threadId: root };
    const team = await teamMailbox(userId, email.account_id);
    const whole = Symbol('whole');
    try {
      await sql.begin(async (tx) => {
        await tx`
          INSERT INTO thread_splits (user_id, account_id, message_key, from_key) VALUES (${userId}, ${email.account_id}, ${email.key}, ${email.thread_key})
          ON CONFLICT (user_id, account_id, message_key) DO UPDATE SET from_key = EXCLUDED.from_key`;
        // Something must stay behind, or there is nothing to split it from.
        if ((await countIn(tx, userId, email.account_id, root)) === 0) throw whole;
        if (team) {
          await splitTeamConversation(tx, email.account_id, email);
          await applyTeamMerges(tx, email.account_id);
        }
      });
    } catch (err) {
      if (err === whole) return fail(reply, 400, 'whole_conversation', 'This message and the replies to it are the whole conversation, so there is nothing to split it from.');
      throw err;
    }
    return { threadId: SPLIT + email.key };
  });

  /**
   * Puts a conversation split off back where it was: that of the message given, or the one it is merged into. What
   * was merged into it goes along; its name, muting and following are let go. In a team mailbox, by someone who may
   * answer it, for everyone.
   */
  app.delete<IdParams>('/api/emails/:id/split', auth, async (request, reply) => {
    const userId = request.user.id;
    const email = await find(userId, request.params.id);
    if (!email) return notFound(reply);
    const { own, root } = await conversationOf(sql, userId, email);
    const key = own.startsWith(SPLIT) ? own : root.startsWith(SPLIT) ? root : undefined;
    if (!key) return reply.code(204).send();
    const accountId = email.account_id;
    const messageKey = key.slice(SPLIT.length);
    const team = await teamMailbox(userId, accountId);
    await sql.begin(async (tx) => {
      const forTeam = team ? (await tx`SELECT 1 FROM team_thread_splits WHERE account_id = ${accountId} AND message_key = ${messageKey}`).length > 0 : false;
      const people = (await tx<{ user_id: string }[]>`
        DELETE FROM thread_splits WHERE account_id = ${accountId} AND message_key = ${messageKey} ${forTeam ? tx`` : tx`AND user_id = ${userId}`}
        RETURNING user_id`).map((r) => r.user_id);
      let teamRoot: string | undefined;
      for (const person of people) {
        // Its messages go to the conversation the message is in for them now, and so does what was merged into it.
        const [message] = await tx<Placeable[]>`
          SELECT id, account_id, thread_key, message_id, refs FROM emails WHERE account_id = ${accountId} AND coalesce(message_id, id::text) = ${messageKey} LIMIT 1`;
        const back = message ? (await conversationOf(tx, person, message)).root : email.thread_key;
        if (person === userId) teamRoot = back;
        await tx`UPDATE thread_merges SET into_key = ${back} WHERE user_id = ${person} AND account_id = ${accountId} AND into_key = ${key}`;
        await tx`DELETE FROM thread_merges WHERE user_id = ${person} AND account_id = ${accountId} AND (thread_key = ${key} OR thread_key = into_key)`;
        for (const table of ['thread_names', 'muted_threads', 'followed_threads'] as const) {
          await tx`DELETE FROM ${tx(table)} WHERE user_id = ${person} AND account_id = ${accountId} AND thread_key = ${key}`;
        }
      }
      if (forTeam) {
        const back = teamRoot ?? email.thread_key;
        await tx`UPDATE team_thread_merges SET into_key = ${back} WHERE account_id = ${accountId} AND into_key = ${key}`;
        await tx`DELETE FROM team_thread_merges WHERE account_id = ${accountId} AND (thread_key = ${key} OR thread_key = into_key)`;
        await putBackTeamConversation(tx, accountId, messageKey);
      }
    });
    return reply.code(204).send();
  });

  /** Separates a merged conversation into the ones it was made of. */
  app.delete<IdParams>('/api/emails/:id/merge', auth, async (request, reply) => {
    const email = await find(request.user.id, request.params.id);
    if (!email) return notFound(reply);
    const { root } = await conversationOf(sql, request.user.id, email);
    await sql.begin(async (tx) => {
      await tx`DELETE FROM thread_merges WHERE user_id = ${request.user.id} AND account_id = ${email.account_id} AND into_key = ${root}`;
      // In a team mailbox, someone who may answer it separates for everyone what the team merged.
      if (!(await teamMailbox(request.user.id, email.account_id))) return;
      const keys = (await tx<{ thread_key: string }[]>`
        DELETE FROM team_thread_merges WHERE account_id = ${email.account_id} AND into_key = ${root} RETURNING thread_key`).map((r) => r.thread_key);
      if (keys.length > 0) await tx`DELETE FROM thread_merges WHERE account_id = ${email.account_id} AND into_key = ${root} AND thread_key IN ${tx(keys)}`;
      const [conversation] = await tx<{ conversation_id: string }[]>`
        SELECT cm.conversation_id FROM emails e JOIN conversation_messages cm ON cm.account_id = e.account_id AND cm.message_key = e.message_key
        WHERE e.id = ${email.id}`;
      if (conversation) await separateTeamConversations(tx, email.account_id, conversation.conversation_id);
    });
    return reply.code(204).send();
  });
}
