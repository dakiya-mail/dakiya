import type { TeamDraft } from '@dakiya/shared';
import { audience, reaches } from '../access.js';
import type { Sql } from '../db.js';
import type { EventHub } from '../watch.js';
import { conversationOfReply } from './collision.js';

/**
 * Replies written from a mailbox of the organisation's are the team's to see: everyone who has the mailbox sees what a
 * teammate has saved of a reply to one of its conversations, under who is looking and replying. One person writes it
 * at a time; someone else who may send from the mailbox can take it over, and it becomes theirs (their Drafts, their
 * reply to send), while its first writer is told and can no longer save or send it. A new message, not a reply, and a
 * reply from someone's own address, stay their own.
 */

/** The longest text shown of a teammate's reply. */
const SHOWN_TEXT = 20_000;

/** Where a draft is the team's: its mailbox and the conversation it answers. Nothing for a draft that is its writer's own. */
export async function draftPlace(sql: Sql, draftId: string): Promise<{ accountId: string; conversationId: string; userId: string } | undefined> {
  const [row] = await sql<{ account_id: string; in_reply_to: string; user_id: string }[]>`
    SELECT i.account_id, d.in_reply_to, d.user_id FROM drafts d
    JOIN identities i ON i.id = d.identity_id
    JOIN accounts a ON a.id = i.account_id AND a.user_id IS NULL
    JOIN emails e ON e.id = d.in_reply_to AND e.account_id = i.account_id
    WHERE d.id = ${draftId}`;
  if (!row) return undefined;
  const conversationId = await conversationOfReply(sql, row.in_reply_to);
  return conversationId ? { accountId: row.account_id, conversationId, userId: row.user_id } : undefined;
}

/** Tells everyone who has the mailbox that the replies being written to a conversation changed. */
export async function teamDraftChanged(sql: Sql, events: EventHub, place: { accountId: string; conversationId: string } | undefined): Promise<void> {
  if (!place) return;
  for (const userId of await audience(sql, place.accountId)) events.publish(userId, { type: 'presence', accountId: place.accountId, conversationId: place.conversationId });
}

/** The replies others are writing to a team conversation, newest first, as `userId` (who has the mailbox) may see them. */
export async function teamDraftsIn(sql: Sql, userId: string, accountId: string, conversationId: string): Promise<TeamDraft[]> {
  const rows = await sql<
    {
      id: string;
      user_id: string;
      email: string;
      in_reply_to: string;
      to_line: string;
      cc_line: string;
      subject: string;
      body: string;
      send_at: Date | null;
      updated_at: Date;
      attachments: { filename: string; size: number }[];
    }[]
  >`
    SELECT d.id, d.user_id, u.email, d.in_reply_to, d.to_line, d.cc_line, d.subject, left(d.body, ${SHOWN_TEXT}) AS body, d.send_at, d.updated_at,
      coalesce((SELECT jsonb_agg(jsonb_build_object('filename', f.filename, 'size', f.size_bytes) ORDER BY f.created_at, f.id)
        FROM draft_attachments f WHERE f.draft_id = d.id), '[]'::jsonb) AS attachments
    FROM drafts d
    JOIN users u ON u.id = d.user_id
    JOIN identities i ON i.id = d.identity_id AND i.account_id = ${accountId}
    JOIN emails e ON e.id = d.in_reply_to AND e.account_id = ${accountId}
    WHERE d.user_id <> ${userId}
    ORDER BY d.updated_at DESC`;
  if (rows.length === 0) return [];
  const [sends] = await sql`SELECT 1 FROM accounts a WHERE a.id = ${accountId} AND a.user_id IS NULL AND ${reaches(sql, userId, 'send')}`;
  const answers = new Map<string, string | undefined>();
  const drafts: TeamDraft[] = [];
  for (const row of rows) {
    if (!answers.has(row.in_reply_to)) answers.set(row.in_reply_to, await conversationOfReply(sql, row.in_reply_to));
    if (answers.get(row.in_reply_to) !== conversationId) continue;
    drafts.push({
      id: row.id,
      by: { id: row.user_id, email: row.email },
      to: row.to_line,
      cc: row.cc_line,
      subject: row.subject,
      text: row.body,
      attachments: row.attachments,
      updatedAt: row.updated_at.toISOString(),
      ...(row.send_at ? { scheduled: true } : {}),
      mayTakeOver: Boolean(sends) && !row.send_at,
    });
  }
  return drafts;
}

/**
 * Who has taken over a draft from `userId`: the address of its writer now, when it is a team reply someone else holds
 * in a mailbox `userId` has. Nothing when it is theirs, gone, or none of their business.
 */
export async function takenOverBy(sql: Sql, userId: string, draftId: string): Promise<string | undefined> {
  const [row] = await sql<{ email: string }[]>`
    SELECT u.email FROM drafts d
    JOIN users u ON u.id = d.user_id
    JOIN identities i ON i.id = d.identity_id
    JOIN accounts a ON a.id = i.account_id AND a.user_id IS NULL
    JOIN emails e ON e.id = d.in_reply_to AND e.account_id = i.account_id
    WHERE d.id = ${draftId} AND d.user_id <> ${userId} AND ${reaches(sql, userId)}`;
  return row?.email;
}
