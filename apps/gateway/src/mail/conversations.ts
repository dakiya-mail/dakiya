import { randomBytes, randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import type { Sql } from '../db.js';
import type { RemoteEmail } from './backend.js';

/**
 * Conversations of the organisation's mailboxes, with an id of Dakiya's own. What a team does with a conversation
 * (who has it, whether it is done, its notes) hangs off this id, so it must not move when other mail apps move, copy
 * or delete the mail, and a reply must find its conversation even when its headers are thin.
 *
 * A message is placed by, in order: having been seen before (in any folder); the message it answers, then those it
 * refers to, nearest first; Dakiya's own Message-ID on mail sent from the mailbox, which carries the conversation;
 * the mail server's own id for the conversation (Gmail). Otherwise it starts one. Ids it refers to that have not
 * arrived are kept as placeholders, so a message that arrives late joins rather than starting another. The subject
 * is never used: unrelated mail often shares one.
 */

/** Dakiya's own Message-ID on mail sent from an organisation mailbox: `<dk.{conversation}.{random}@{domain}>`. */
const DAKIYA_ID = /^<dk\.([0-9a-f]{32})\.[0-9a-f]+@/i;

/** A Message-ID for mail sent from an organisation mailbox, carrying its conversation for replies that keep little else. */
export function dakiyaMessageId(conversationId: string, address: string): string {
  const domain = address.slice(address.lastIndexOf('@') + 1);
  return `<dk.${conversationId.replace(/-/g, '')}.${randomBytes(8).toString('hex')}@${domain}>`;
}

/** The conversation a Message-ID of Dakiya's own names, if it is one. */
export function conversationInMessageId(messageId: string): string | undefined {
  const hex = DAKIYA_ID.exec(messageId)?.[1]?.toLowerCase();
  return hex?.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** A message newly placed in a conversation. */
export interface Placed {
  conversationId: string;
  key: string;
  direction: 'in' | 'out' | 'auto';
  receivedAt: Date;
}

type Db = Sql | TransactionSql;

/** Follows merges to where a conversation is now. */
function forwarder(merged: Map<string, string>) {
  return (id: string): string => {
    let at = id;
    for (let hops = 0; hops < 20 && merged.has(at); hops += 1) at = merged.get(at)!;
    return at;
  };
}

/**
 * Places messages just read from an organisation mailbox in their conversations, and returns those seen for the
 * first time. A message seen before (moved, copied, in another folder, read again) is not new, whatever else changed.
 * Mailboxes someone connected for themselves are left alone.
 */
export async function placeInConversations(sql: Db, accountId: string, emails: RemoteEmail[]): Promise<Placed[]> {
  if (emails.length === 0) return [];
  const [account] = await sql<{ org: boolean }[]>`SELECT user_id IS NULL AS org FROM accounts WHERE id = ${accountId}`;
  if (!account?.org) return [];

  const own = new Set((await sql<{ address: string }[]>`SELECT lower(address) AS address FROM identities WHERE account_id = ${accountId}`).map((r) => r.address));
  const keyOf = (m: RemoteEmail) => m.messageKey ?? m.messageId;

  // Everything this batch could match on, read at once.
  const wanted = new Set<string>();
  for (const m of emails) {
    const key = keyOf(m);
    if (key) wanted.add(key);
    if (m.originalMessageId) wanted.add(m.originalMessageId);
    for (const id of m.refs ?? []) wanted.add(id);
  }
  const known = new Map<string, { conversation: string; placeholder: boolean; sentBy?: string | null }>();
  if (wanted.size > 0) {
    for (const row of await sql<{ message_key: string; conversation_id: string; placeholder: boolean; sent_by: string | null }[]>`
      SELECT message_key, conversation_id, placeholder, sent_by FROM conversation_messages
      WHERE account_id = ${accountId} AND message_key = ANY(${[...wanted]})`) {
      known.set(row.message_key, { conversation: row.conversation_id, placeholder: row.placeholder, sentBy: row.sent_by });
    }
  }
  const threadIds = [...new Set(emails.map((m) => m.serverThreadId).filter((t): t is string => Boolean(t)))];
  const byThread = new Map<string, string>();
  if (threadIds.length > 0) {
    for (const row of await sql<{ id: string; server_thread_id: string }[]>`
      SELECT id, server_thread_id FROM conversations WHERE account_id = ${accountId} AND server_thread_id = ANY(${threadIds}) ORDER BY created_at`) {
      if (!byThread.has(row.server_thread_id)) byThread.set(row.server_thread_id, row.id);
    }
  }
  const merged = new Map((await sql<{ id: string; merged_into: string }[]>`
    SELECT id, merged_into FROM conversations WHERE account_id = ${accountId} AND merged_into IS NOT NULL`).map((r) => [r.id, r.merged_into]));
  const current = forwarder(merged);

  // A conversation named in a Dakiya Message-ID counts only if it is this mailbox's.
  const named = [...new Set([...wanted].map(conversationInMessageId).filter((id): id is string => Boolean(id)))];
  const ours = new Set(named.length ? (await sql<{ id: string }[]>`SELECT id FROM conversations WHERE account_id = ${accountId} AND id = ANY(${named})`).map((r) => r.id) : []);

  const started: { id: string; account_id: string; created_at: Date; server_thread_id: string | null }[] = [];
  const rows = new Map<string, { account_id: string; message_key: string; conversation_id: string; placeholder: boolean; direction: string | null; sent_by: string | null; arrived_unread: boolean | null }>();
  const placed: Placed[] = [];
  const joined: { from: string; into: string }[] = [];

  // Oldest first, so a message arriving with its ancestors in the same batch finds them.
  for (const m of [...emails].sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime())) {
    const key = keyOf(m);
    if (!key) continue;
    const seen = known.get(key);
    if (seen && !seen.placeholder) continue;

    const refs = m.refs ?? [];
    const nearestFirst = [...(m.inReplyTo ? [m.inReplyTo] : []), ...[...refs].reverse()];
    // Sent through Microsoft, which gave it a Message-ID of its own: it is the message Dakiya sent and noted under the
    // one it was sent with, so it goes where that went, with whoever sent it.
    const sentAs = m.originalMessageId && m.originalMessageId !== key ? known.get(m.originalMessageId) : undefined;
    const sentIn = sentAs && !sentAs.placeholder ? current(sentAs.conversation) : undefined;
    // An answer to Microsoft's id that came in before this copy started a conversation of its own: it joins this one.
    if (sentIn && seen?.placeholder && current(seen.conversation) !== sentIn) {
      joined.push({ from: current(seen.conversation), into: sentIn });
      merged.set(current(seen.conversation), sentIn);
    }
    let conversation = sentIn ?? seen?.conversation;
    for (const id of nearestFirst) {
      if (conversation) break;
      conversation = known.get(id)?.conversation;
    }
    for (const id of nearestFirst) {
      if (conversation) break;
      const named = conversationInMessageId(id);
      if (named && ours.has(named)) conversation = named;
    }
    if (!conversation && m.serverThreadId) conversation = byThread.get(m.serverThreadId);
    if (!conversation) {
      conversation = randomUUID();
      started.push({ id: conversation, account_id: accountId, created_at: m.receivedAt, server_thread_id: m.serverThreadId ?? null });
    }
    conversation = current(conversation);
    if (m.serverThreadId && !byThread.has(m.serverThreadId)) byThread.set(m.serverThreadId, conversation);

    const direction = m.automatic ? 'auto' : own.has((m.from[0]?.address ?? '').toLowerCase()) ? 'out' : 'in';
    known.set(key, { conversation, placeholder: false });
    rows.set(key, { account_id: accountId, message_key: key, conversation_id: conversation, placeholder: false, direction, sent_by: sentAs?.sentBy ?? null, arrived_unread: m.unread });
    for (const id of refs) {
      if (known.has(id)) continue;
      known.set(id, { conversation, placeholder: true });
      rows.set(id, { account_id: accountId, message_key: id, conversation_id: conversation, placeholder: true, direction: null, sent_by: null, arrived_unread: null });
    }
    placed.push({ conversationId: conversation, key, direction, receivedAt: m.receivedAt });
  }

  if (started.length > 0) await sql`INSERT INTO conversations ${sql(started)} ON CONFLICT DO NOTHING`;
  const all = [...rows.values()];
  for (let i = 0; i < all.length; i += 1000) {
    // A placeholder that arrives becomes a real message, staying in the conversation it was already in.
    await sql`
      INSERT INTO conversation_messages ${sql(all.slice(i, i + 1000), 'account_id', 'message_key', 'conversation_id', 'placeholder', 'direction', 'sent_by', 'arrived_unread')}
      ON CONFLICT (account_id, message_key) DO UPDATE SET placeholder = false, direction = EXCLUDED.direction, first_seen_at = now(), arrived_unread = EXCLUDED.arrived_unread,
        sent_by = coalesce(conversation_messages.sent_by, EXCLUDED.sent_by)
      WHERE conversation_messages.placeholder AND NOT EXCLUDED.placeholder`;
  }
  const latest = new Map<string, { inbound?: Date; outbound?: Date; thread?: string }>();
  for (const p of placed) {
    const entry = latest.get(p.conversationId) ?? {};
    if (p.direction === 'in' && (!entry.inbound || p.receivedAt > entry.inbound)) entry.inbound = p.receivedAt;
    if (p.direction === 'out' && (!entry.outbound || p.receivedAt > entry.outbound)) entry.outbound = p.receivedAt;
    latest.set(p.conversationId, entry);
  }
  for (const m of emails) {
    const conversation = m.serverThreadId ? byThread.get(m.serverThreadId) : undefined;
    if (conversation) latest.set(conversation, { ...latest.get(conversation), thread: m.serverThreadId! });
  }
  for (const [id, entry] of latest) {
    await sql`
      UPDATE conversations SET
        last_inbound_at = greatest(last_inbound_at, ${entry.inbound ?? null}::timestamptz),
        last_outbound_at = greatest(last_outbound_at, ${entry.outbound ?? null}::timestamptz),
        server_thread_id = coalesce(server_thread_id, ${entry.thread ?? null})
      WHERE id = ${id}`;
  }
  for (const { from, into } of joined) {
    await sql`UPDATE conversations SET merged_into = ${into} WHERE id = ${from} AND account_id = ${accountId} AND merged_into IS NULL`;
  }
  // A merge made while this was reading leaves what it placed in the conversation merged away: it follows.
  if (placed.length > 0) {
    await sql`
      UPDATE conversation_messages cm SET conversation_id = c.merged_into, merged_from = coalesce(cm.merged_from, c.id)
      FROM conversations c
      WHERE cm.account_id = ${accountId} AND cm.conversation_id = c.id AND c.merged_into IS NOT NULL`;
  }
  return placed;
}

/**
 * The conversation a reply from an organisation mailbox goes in: that of the message it answers, else a new one,
 * not yet written down (it is once the message has gone, by {@link recordSent}).
 */
export async function conversationForSending(sql: Db, accountId: string, parentKey: string | undefined): Promise<{ id: string; isNew: boolean }> {
  if (parentKey) {
    const [row] = await sql<{ conversation_id: string }[]>`
      SELECT conversation_id FROM conversation_messages WHERE account_id = ${accountId} AND message_key = ${parentKey}`;
    if (row) {
      const merged = new Map((await sql<{ id: string; merged_into: string }[]>`
        SELECT id, merged_into FROM conversations WHERE account_id = ${accountId} AND merged_into IS NOT NULL`).map((r) => [r.id, r.merged_into]));
      return { id: forwarder(merged)(row.conversation_id), isNew: false };
    }
  }
  return { id: randomUUID(), isNew: true };
}

/** Notes a message sent from an organisation mailbox in its conversation, with who sent it. */
export async function recordSent(sql: Db, accountId: string, conversation: { id: string; isNew: boolean }, messageId: string, userId: string, parentKey?: string): Promise<void> {
  if (conversation.isNew) await sql`INSERT INTO conversations (id, account_id) VALUES (${conversation.id}, ${accountId}) ON CONFLICT DO NOTHING`;
  await sql`
    INSERT INTO conversation_messages (account_id, message_key, conversation_id, direction, sent_by, arrived_unread)
    VALUES (${accountId}, ${messageId}, ${conversation.id}, 'out', ${userId}, false)
    ON CONFLICT (account_id, message_key) DO UPDATE SET sent_by = EXCLUDED.sent_by`;
  // The message answered, when it was not known yet (an old one, before the mailbox was indexed), joins too.
  if (parentKey) {
    await sql`
      INSERT INTO conversation_messages (account_id, message_key, conversation_id, placeholder)
      VALUES (${accountId}, ${parentKey}, ${conversation.id}, true) ON CONFLICT DO NOTHING`;
  }
  await sql`UPDATE conversations SET last_outbound_at = now() WHERE id = ${conversation.id}`;
}
