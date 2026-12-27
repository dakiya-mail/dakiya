import type { PresenceResponse, TeamPresence } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audience, reaches } from '../access.js';
import { fail, parseBody, requireUser } from '../auth.js';
import type { Sql } from '../db.js';
import type { EventHub } from '../watch.js';
import { conversationOfReply } from './collision.js';
import { teamDraftsIn } from './team-drafts.js';

/**
 * Who else has a team conversation open, and who is writing a reply to it, so two people do not answer the same
 * customer. Each open view (a browser tab, the phone's message or compose screen) says so every few seconds; what it
 * last said lapses soon after it stops. Nothing is written down: it lives in this process, a restart forgets it, and it
 * fills again within one round. Someone with several views open shows once, replying if any of them is.
 */

/** How long what a view said holds without being said again. Views say it every 15 seconds. */
export const PRESENCE_TTL_MS = 40_000;

interface Entry {
  userId: string;
  email: string;
  accountId: string;
  conversationId: string;
  state: 'viewing' | 'replying';
  until: number;
}

export class Presence {
  /** By user, view and conversation. */
  private readonly entries = new Map<string, Entry>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: { sql: Sql; events: EventHub; now?: () => number }) {}

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  /** Who is in a conversation, each once, replying first, but `except` (the one asking). */
  of(conversationId: string, except?: string): TeamPresence[] {
    const now = this.now();
    const people = new Map<string, TeamPresence>();
    for (const e of this.entries.values()) {
      if (e.conversationId !== conversationId || e.until <= now || e.userId === except) continue;
      const known = people.get(e.userId);
      if (!known || (known.state === 'viewing' && e.state === 'replying')) people.set(e.userId, { id: e.userId, email: e.email, state: e.state });
    }
    return [...people.values()].sort((a, b) => (a.state === b.state ? a.email.localeCompare(b.email) : a.state === 'replying' ? -1 : 1));
  }

  /** What a conversation looks like to everyone else, to tell whether it changed. */
  private signature(conversationId: string) {
    return this.of(conversationId)
      .map((p) => `${p.id}:${p.state}`)
      .join(',');
  }

  /** Tells everyone who has the mailbox that who is in this conversation changed. */
  private changed(accountId: string, conversationId: string) {
    void audience(this.deps.sql, accountId).then((people) => {
      for (const userId of people) this.deps.events.publish(userId, { type: 'presence', accountId, conversationId });
    });
  }

  /** A view says it is open on a conversation (or replying to it), or that it left (`state` null). */
  report(entry: Omit<Entry, 'until' | 'state'> & { view: string; state: Entry['state'] | null }): void {
    const before = this.signature(entry.conversationId);
    const key = `${entry.userId}/${entry.view}/${entry.conversationId}`;
    if (entry.state) {
      // A view shows one conversation at a time: opening another leaves the last.
      for (const [k, e] of this.entries) {
        if (k !== key && k.startsWith(`${entry.userId}/${entry.view}/`)) {
          this.entries.delete(k);
          this.changed(e.accountId, e.conversationId);
        }
      }
      this.entries.set(key, { userId: entry.userId, email: entry.email, accountId: entry.accountId, conversationId: entry.conversationId, state: entry.state, until: this.now() + PRESENCE_TTL_MS });
    } else {
      this.entries.delete(key);
    }
    if (this.signature(entry.conversationId) !== before) this.changed(entry.accountId, entry.conversationId);
  }

  /** Forgets what lapsed, telling those it changes anything for. */
  sweep(): void {
    const now = this.now();
    const touched = new Map<string, string>();
    for (const [key, e] of this.entries) {
      if (e.until > now) continue;
      this.entries.delete(key);
      touched.set(e.conversationId, e.accountId);
    }
    for (const [conversationId, accountId] of touched) this.changed(accountId, conversationId);
  }

  start(): void {
    this.timer ??= setInterval(() => this.sweep(), 5_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

const reportBody = z.object({
  /** viewing, replying, or gone (the view closed, or moved on). */
  state: z.enum(['viewing', 'replying', 'gone']),
  /** Which view of the person's is saying it: one per tab or screen, made up by the app. */
  view: z.string().min(1).max(64),
});

export function presenceRoutes(app: FastifyInstance, deps: { sql: Sql; presence: Presence }): void {
  const { sql, presence } = deps;
  const auth = { onRequest: requireUser(sql) };

  /** The team conversation a message is in, for someone who has its mailbox now. */
  async function conversationOf(userId: string, emailId: string) {
    if (!z.string().uuid().safeParse(emailId).success) return undefined;
    const [row] = await sql<{ account_id: string; conversation_id: string }[]>`
      SELECT e.account_id, cm.conversation_id FROM emails e JOIN accounts a ON a.id = e.account_id
      JOIN conversation_messages cm ON cm.account_id = e.account_id AND cm.message_key = e.message_key
      WHERE e.id = ${emailId} AND a.user_id IS NULL AND ${reaches(sql, userId)}`;
    return row;
  }

  /** Who else has the conversation open, and who is replying. */
  app.get<{ Params: { id: string } }>('/api/emails/:id/presence', auth, async (request, reply): Promise<PresenceResponse | typeof reply> => {
    const row = await conversationOf(request.user.id, request.params.id);
    if (!row) return fail(reply, 404, 'not_found', 'This message is not in a mailbox the team works.');
    return { conversationId: row.conversation_id, people: presence.of(row.conversation_id, request.user.id), drafts: await draftsOf(request.user.id, request.params.id, row) };
  });

  /** A view of the reader's says it has the conversation open, is replying to it, or has gone. */
  app.post<{ Params: { id: string } }>('/api/emails/:id/presence', auth, async (request, reply): Promise<PresenceResponse | typeof reply> => {
    const body = parseBody(reportBody, request.body, reply);
    if (!body) return reply;
    const row = await conversationOf(request.user.id, request.params.id);
    if (!row) return fail(reply, 404, 'not_found', 'This message is not in a mailbox the team works.');
    presence.report({
      userId: request.user.id,
      email: request.user.email,
      accountId: row.account_id,
      conversationId: row.conversation_id,
      view: body.view,
      state: body.state === 'gone' ? null : body.state,
    });
    return { conversationId: row.conversation_id, people: presence.of(row.conversation_id, request.user.id), drafts: await draftsOf(request.user.id, request.params.id, row) };
  });

  /** The replies teammates are writing to the conversation, which is the one a reply to this message goes in. */
  async function draftsOf(userId: string, emailId: string, row: { account_id: string; conversation_id: string }) {
    return teamDraftsIn(sql, userId, row.account_id, (await conversationOfReply(sql, emailId)) ?? row.conversation_id);
  }
}
