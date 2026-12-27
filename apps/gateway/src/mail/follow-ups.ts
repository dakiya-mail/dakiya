import type { FollowUp } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, requireUser } from '../auth.js';
import type { Sql } from '../db.js';
import type { EventHub } from '../watch.js';

/**
 * Watches sent messages whose writer asked "remind me if nobody answers". An answer is anything that arrives in
 * the same conversation after the message was sent, in a folder other than Sent, Drafts, Trash, Spam or All Mail,
 * and not from one of the account's own addresses. When the time is up with no answer, the writer is reminded.
 */
export class FollowUps {
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: { sql: Sql; events: EventHub }) {}

  /** Marks answered conversations, then makes the unanswered ones whose time has come due. Returns how many fell due. */
  async check(): Promise<number> {
    const { sql, events } = this.deps;
    // Sent through Microsoft, the message is filed under a Message-ID of Microsoft's, which answers then refer to: the
    // reminder follows it, and the conversation it starts (one that answers another keeps that one's).
    await sql`
      UPDATE follow_ups f SET message_id = s.message_id, thread_key = CASE WHEN f.thread_key = f.message_id THEN s.thread_key ELSE f.thread_key END
      FROM emails s
      WHERE f.state IN ('waiting', 'due') AND s.account_id = f.account_id AND s.original_message_id = f.message_id
        AND s.message_id IS NOT NULL AND s.message_id <> f.message_id`;
    await sql`
      UPDATE follow_ups f SET state = 'answered'
      WHERE f.state IN ('waiting', 'due') AND EXISTS (
        SELECT 1 FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id
        -- Mail servers keep arrival times to the second, so the send is compared at that precision too.
        WHERE e.account_id = f.account_id AND e.thread_key = f.thread_key AND e.received_at >= date_trunc('second', f.sent_at)
          AND e.message_id IS DISTINCT FROM f.message_id
          AND (m.role IS NULL AND NOT m.in_trash OR m.role NOT IN ('sent', 'drafts', 'trash', 'junk', 'all'))
          AND NOT EXISTS (
            SELECT 1 FROM identities i
            WHERE i.account_id = f.account_id AND lower(i.address) = lower(e.from_addrs -> 0 ->> 'address')))`;
    const due = await sql<{ user_id: string; subject: string }[]>`
      UPDATE follow_ups SET state = 'due' WHERE state = 'waiting' AND due_at <= now() RETURNING user_id, subject`;
    const byUser = new Map<string, string[]>();
    for (const row of due) byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row.subject]);
    for (const [userId, subjects] of byUser) events.publish(userId, { type: 'follow_ups', subjects });
    return due.length;
  }

  start(intervalSeconds: number): void {
    if (intervalSeconds <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.check().catch(() => {}), intervalSeconds * 1000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

export function followUpRoutes(app: FastifyInstance, deps: { sql: Sql; followUps: FollowUps }): void {
  const { sql, followUps } = deps;
  const auth = { onRequest: requireUser(sql) };

  /** Sent messages still waiting for an answer past the time their writer chose, newest first. */
  app.get('/api/follow-ups', auth, async (request) => {
    await followUps.check();
    const rows = await sql<{ id: string; subject: string; recipients: string; account_id: string; sent_at: Date; email_id: string | null }[]>`
      SELECT f.id, f.subject, f.recipients, f.account_id, f.sent_at,
        (SELECT e.id FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id
         WHERE e.account_id = f.account_id AND e.message_id = f.message_id ORDER BY (m.role = 'sent') DESC LIMIT 1) AS email_id
      FROM follow_ups f
      WHERE f.user_id = ${request.user.id} AND f.state = 'due'
      ORDER BY f.sent_at DESC LIMIT 50`;
    const followUpsDue: FollowUp[] = rows.map((row) => ({
      id: row.id,
      subject: row.subject,
      to: row.recipients,
      accountId: row.account_id,
      sentAt: row.sent_at.toISOString(),
      ...(row.email_id ? { emailId: row.email_id } : {}),
    }));
    return { followUps: followUpsDue };
  });

  /** Puts a reminder away: followed up, or no longer wanted. */
  app.delete<{ Params: { id: string } }>('/api/follow-ups/:id', auth, async (request, reply) => {
    if (!z.string().uuid().safeParse(request.params.id).success) return fail(reply, 404, 'not_found', 'Reminder not found.');
    await sql`UPDATE follow_ups SET state = 'dismissed' WHERE id = ${request.params.id} AND user_id = ${request.user.id}`;
    return reply.code(204).send();
  });
}
