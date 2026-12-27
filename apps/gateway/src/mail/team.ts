import type { TeamInfo } from '@dakiya/shared';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { reaches } from '../access.js';
import { fail, requireUser } from '../auth.js';
import type { Sql } from '../db.js';
import { asOfNow } from './collision.js';

/**
 * What the team of a mailbox of the organisation's shares about a conversation: that it is one conversation (Dakiya's
 * own id, see conversations.ts), when someone last looked at it (so a reply is stopped if it changed since, see
 * collision.ts), and merging conversations for everyone. Who is looking or replying is in presence.ts.
 */

type Db = Sql | TransactionSql;

/** What the rest of the server does when a team changes something: refresh whoever has the mailbox. */
export interface TeamNotices {
  changed(accountId: string): void;
}

let notices: TeamNotices = { changed() {} };

/** Set once, as the server starts. */
export function setTeamNotices(next: TeamNotices): void {
  notices = next;
}

export function teamRoutes(app: FastifyInstance, deps: { sql: Sql }): void {
  const { sql } = deps;
  const auth = { onRequest: requireUser(sql) };

  /** The conversation a message of an organisation mailbox is in, as of now, for someone who has the mailbox. */
  app.get<{ Params: { id: string } }>('/api/emails/:id/team', auth, async (request, reply): Promise<TeamInfo | typeof reply> => {
    if (!z.string().uuid().safeParse(request.params.id).success) return fail(reply, 404, 'not_found', 'This message is not in a mailbox the team shares.');
    const [row] = await sql<{ conversation_id: string }[]>`
      SELECT cm.conversation_id FROM emails e JOIN accounts a ON a.id = e.account_id
      JOIN conversation_messages cm ON cm.account_id = e.account_id AND cm.message_key = e.message_key
      WHERE e.id = ${request.params.id} AND a.user_id IS NULL AND ${reaches(sql, request.user.id)}`;
    if (!row) return fail(reply, 404, 'not_found', 'This message is not in a mailbox the team shares.');
    return { conversationId: row.conversation_id, asOf: await asOfNow(sql) };
  });
}

/** Merges team conversations into one for everyone, as someone who may answer the mailbox chose: the messages of each join the first. */
export async function mergeTeamConversations(sql: Db, accountId: string, targetId: string, sourceIds: string[]): Promise<void> {
  for (const sourceId of sourceIds) {
    if (sourceId === targetId) continue;
    await sql`UPDATE conversation_messages SET conversation_id = ${targetId}, merged_from = coalesce(merged_from, ${sourceId}) WHERE conversation_id = ${sourceId}`;
    await sql`UPDATE conversations SET merged_into = ${targetId} WHERE id = ${sourceId} OR merged_into = ${sourceId}`;
  }
  notices.changed(accountId);
}

/** Separates what was merged into a team conversation, for everyone: each conversation merged into it takes its own messages back. */
export async function separateTeamConversations(sql: Db, accountId: string, targetId: string): Promise<void> {
  const sources = await sql<{ id: string }[]>`SELECT id FROM conversations WHERE merged_into = ${targetId}`;
  if (sources.length === 0) return;
  for (const { id } of sources) {
    await sql`UPDATE conversation_messages SET conversation_id = ${id}, merged_from = NULL WHERE conversation_id = ${targetId} AND merged_from = ${id}`;
    await sql`UPDATE conversations SET merged_into = NULL WHERE id = ${id}`;
  }
  notices.changed(accountId);
}

/**
 * Splits a message, and the replies to it, out of its team conversation into one of their own, for everyone, as
 * someone who may answer the mailbox chose; replies to them that arrive later follow them there (conversations.ts
 * places a reply with the message it answers). `key` is the message as `thread_splits` knows it.
 */
export async function splitTeamConversation(sql: Db, accountId: string, message: { key: string; message_key: string | null; thread_key: string }): Promise<void> {
  await sql`
    INSERT INTO team_thread_splits (account_id, message_key, from_key) VALUES (${accountId}, ${message.key}, ${message.thread_key})
    ON CONFLICT (account_id, message_key) DO NOTHING`;
  if (!message.message_key) return;
  const [current] = await sql<{ conversation_id: string }[]>`
    SELECT conversation_id FROM conversation_messages WHERE account_id = ${accountId} AND message_key = ${message.message_key} AND NOT placeholder`;
  if (!current) return;
  const id = randomUUID();
  await sql`INSERT INTO conversations (id, account_id) VALUES (${id}, ${accountId})`;
  await sql`
    UPDATE conversation_messages cm SET conversation_id = ${id}
    WHERE cm.account_id = ${accountId} AND cm.conversation_id = ${current.conversation_id}
      AND (cm.message_key = ${message.message_key} OR EXISTS (
        SELECT 1 FROM emails e WHERE e.account_id = ${accountId} AND e.message_key = cm.message_key
          AND e.thread_key = ${message.thread_key} AND ${message.key} = ANY(e.refs)))`;
  await sql`UPDATE team_thread_splits SET conversation_id = ${id}, from_conversation = ${current.conversation_id} WHERE account_id = ${accountId} AND message_key = ${message.key}`;
  notices.changed(accountId);
}

/** Puts a message split out of a team conversation back, for everyone: its team conversation's messages go back to the one they left. */
export async function putBackTeamConversation(sql: Db, accountId: string, key: string): Promise<void> {
  const [split] = await sql<{ conversation_id: string | null; from_conversation: string | null }[]>`
    DELETE FROM team_thread_splits WHERE account_id = ${accountId} AND message_key = ${key} RETURNING conversation_id, from_conversation`;
  if (!split?.conversation_id || !split.from_conversation) return;
  // Where the conversation it left is now, should it have been merged since.
  const [to] = await sql<{ id: string }[]>`SELECT coalesce(merged_into, id) AS id FROM conversations WHERE id = ${split.from_conversation}`;
  if (!to) return;
  await sql`UPDATE conversation_messages SET conversation_id = ${to.id} WHERE conversation_id = ${split.conversation_id}`;
  await sql`UPDATE conversations SET merged_into = ${to.id} WHERE id = ${split.conversation_id} OR merged_into = ${split.conversation_id}`;
  notices.changed(accountId);
}

/**
 * Notes from when each person has a mailbox of the organisation's, and puts the team's splits and merges of
 * conversations in the view of everyone who has those mailboxes, as they are now: run after
 * a merge, and whenever someone is given a mailbox. One's own earlier merges into a conversation merged since follow it.
 */
export async function applyTeamMerges(sql: Db, accountId?: string): Promise<void> {
  const scope = accountId ? sql`AND t.account_id = ${accountId}` : sql``;
  // From when each person has the mailbox: what arrived before is read for them (see teamUnread in personal.ts).
  await sql`
    INSERT INTO team_read_since (user_id, account_id)
    SELECT x.user_id, x.account_id FROM account_access x JOIN accounts a ON a.id = x.account_id
    WHERE a.user_id IS NULL ${accountId ? sql`AND x.account_id = ${accountId}` : sql``}
    ON CONFLICT (user_id, account_id) DO NOTHING`;
  await sql`
    DELETE FROM team_read_since s WHERE ${accountId ? sql`s.account_id = ${accountId} AND` : sql``}
      NOT EXISTS (SELECT 1 FROM account_access x WHERE x.user_id = s.user_id AND x.account_id = s.account_id)`;
  // Its splits first: a merge may name a conversation split off.
  await sql`
    INSERT INTO thread_splits (user_id, account_id, message_key, from_key)
    SELECT x.user_id, t.account_id, t.message_key, t.from_key FROM team_thread_splits t
    JOIN account_access x ON x.account_id = t.account_id
    WHERE true ${scope}
    ON CONFLICT (user_id, account_id, message_key) DO NOTHING`;
  await sql`
    INSERT INTO thread_merges (user_id, account_id, thread_key, into_key)
    SELECT x.user_id, t.account_id, t.thread_key, t.into_key FROM team_thread_merges t
    JOIN account_access x ON x.account_id = t.account_id
    WHERE true ${scope}
    ON CONFLICT (user_id, account_id, thread_key) DO UPDATE SET into_key = EXCLUDED.into_key`;
  await sql`
    UPDATE thread_merges m SET into_key = t.into_key FROM team_thread_merges t
    WHERE m.account_id = t.account_id AND m.into_key = t.thread_key ${scope}`;
}
