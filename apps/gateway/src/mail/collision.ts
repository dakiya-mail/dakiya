import type { TeamChange } from '@dakiya/shared';
import type { TransactionSql } from 'postgres';
import { reaches } from '../access.js';
import type { Sql } from '../db.js';

/**
 * The check made before a reply leaves a mailbox of the organisation's: has anything come into its conversation since
 * the writer last looked? Someone outside writing again, or a teammate answering (in Dakiya or another mail app), stop
 * the reply until the writer has seen them. The writer's own sends, machines' answers, and old mail that only now reached Dakiya do not.
 *
 * What the writer was shown is a moment by the server's clock (`asOf`, given with the conversation's team info), kept
 * to the microsecond so nothing is ever counted twice or missed between the two clocks. The check is made when the
 * reply is sent, and again when one held back for undo, sent later, or queued offline actually goes.
 */

type Db = Sql | TransactionSql;

/** Mail that reaches Dakiya this long after the mail server got it still counts as new: syncing can lag that much. */
const SYNC_LAG = '10 minutes';

/** Now, by the database's clock, to the microsecond, as the moment someone was shown a conversation. */
export async function asOfNow(sql: Db): Promise<string> {
  const [row] = await sql<{ at: string }[]>`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`;
  return row!.at;
}

/** The conversation a reply to this message goes in, when the message is in a mailbox of the organisation's. */
export async function conversationOfReply(sql: Db, emailId: string): Promise<string | undefined> {
  const [row] = await sql<{ conversation_id: string }[]>`
    SELECT cm.conversation_id FROM emails e
    JOIN accounts a ON a.id = e.account_id AND a.user_id IS NULL
    JOIN conversation_messages cm ON cm.account_id = e.account_id AND cm.message_key = e.message_key
    WHERE e.id = ${emailId}`;
  let id = row?.conversation_id;
  // Merged away: its messages answer in the one it went into.
  for (let hops = 0; id && hops < 10; hops++) {
    const [next] = await sql<{ merged_into: string | null }[]>`SELECT merged_into FROM conversations WHERE id = ${id}`;
    if (!next?.merged_into) break;
    id = next.merged_into;
  }
  return id;
}

/** What came into a conversation after `seen` that the writer has not seen, oldest first. */
export async function changesSince(sql: Db, conversationId: string, userId: string, seen: string): Promise<TeamChange[]> {
  const rows = await sql<{ kind: TeamChange['kind']; at: Date; who: string | null; email_id: string | null }[]>`
    SELECT CASE WHEN cm.direction = 'in' THEN 'message' ELSE 'reply' END AS kind, cm.first_seen_at AS at,
      coalesce(u.email, e.from_addrs->0->>'name', e.from_addrs->0->>'address') AS who, e.id AS email_id
    FROM conversation_messages cm
    LEFT JOIN users u ON u.id = cm.sent_by
    LEFT JOIN LATERAL (
      SELECT e.id, e.from_addrs, e.received_at FROM emails e
      WHERE e.account_id = cm.account_id AND e.message_key = cm.message_key ORDER BY e.received_at DESC LIMIT 1
    ) e ON true
    WHERE cm.conversation_id = ${conversationId} AND NOT cm.placeholder AND cm.first_seen_at > ${seen}::timestamptz
      AND (
        -- A teammate's reply from Dakiya, known the moment it went.
        (cm.direction = 'out' AND cm.sent_by IS NOT NULL AND cm.sent_by <> ${userId})
        -- Mail from outside, or the mailbox answering from another app: only if it is recent, not old mail found late.
        OR ((cm.direction = 'in' OR (cm.direction = 'out' AND cm.sent_by IS NULL)) AND e.received_at > ${seen}::timestamptz - ${SYNC_LAG}::interval)
      )
    ORDER BY at`;
  return rows.map((r) => ({ kind: r.kind, at: r.at.toISOString(), who: r.who ?? 'someone', ...(r.email_id ? { emailId: r.email_id } : {}) }));
}

/** What came in, in a few words, without times (the server does not know the writer's time zone). */
export function describeChanges(changes: TeamChange[]): string {
  const said = changes.slice(0, 3).map((c) =>
    c.kind === 'message' ? `${c.who} wrote again` : `${c.who.split('@')[0]} replied`,
  );
  const more = changes.length > 3 ? `, and ${changes.length - 3} more` : '';
  return `Since you started this reply, ${said.join(', ')}${more}.`;
}

/**
 * Whether a reply to `inReplyTo`, written by someone shown its conversation at `seen`, should wait for them to look
 * again: what came in since, and the moment to send with once they have. Nothing for mail outside the organisation's
 * mailboxes, or without a moment to compare with.
 */
export async function collision(sql: Db, userId: string, inReplyTo: string | undefined, seen: string | undefined): Promise<{ changes: TeamChange[]; asOf: string } | undefined> {
  if (!inReplyTo || !seen) return undefined;
  // Only of a mailbox they still have: who wrote in it, and when, is not for anyone else.
  if (!(await sql`SELECT 1 FROM emails e JOIN accounts a ON a.id = e.account_id WHERE e.id = ${inReplyTo} AND ${reaches(sql as Sql, userId)}`).length) return undefined;
  const conversationId = await conversationOfReply(sql, inReplyTo);
  if (!conversationId) return undefined;
  const changes = await changesSince(sql, conversationId, userId, seen);
  return changes.length > 0 ? { changes, asOf: await asOfNow(sql) } : undefined;
}
