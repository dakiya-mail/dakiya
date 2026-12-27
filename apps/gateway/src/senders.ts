import type { EmailAddress, SenderEntry, SenderListKind } from '@dakiya/shared';
import { DELETE_NOT_ALLOWED, mailDeleteAllowed } from './permissions.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from './auth.js';
import type { Sql } from './db.js';
import type { MailSession } from './mail/backend.js';
import { describeError } from './sync.js';
import { reaches } from './access.js';
import { oneAtATime } from './limits.js';

/**
 * What a list entry is written as: one address, or a whole domain as "@example.com".
 * Returns undefined for anything that is neither.
 */
export function normalizeSender(input: string): string | undefined {
  const value = input.trim().toLowerCase();
  if (value.length > 254 || /\s/.test(value)) return undefined;
  if (/^[^@]+@[^@]+\.[^@.]+$/.test(value)) return value;
  const domain = value.replace(/^@/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) ? `@${domain}` : undefined;
}

/** Whether a list entry covers an address: the address itself, or its domain. */
export function senderMatches(entry: string, address: string): boolean {
  const lower = address.toLowerCase();
  return entry.startsWith('@') ? lower.endsWith(entry) : lower === entry;
}

interface Lists {
  blocked: string[];
  safe: string[];
  /** The blocked entries whose mail goes to Trash rather than Spam. */
  trash?: string[];
}

/** Which list decides for a sender. Safe wins, so one trusted person can be let through a blocked domain. */
export function verdictFor(from: EmailAddress[], lists: Lists): SenderListKind | undefined {
  const address = from[0]?.address;
  if (!address) return undefined;
  if (lists.safe.some((entry) => senderMatches(entry, address))) return 'safe';
  if (lists.blocked.some((entry) => senderMatches(entry, address))) return 'blocked';
  return undefined;
}

/** Whether a blocked sender's mail goes to Trash: any entry covering them, the address or its domain, that says so. */
export function blockedToTrash(from: EmailAddress[], lists: Lists): boolean {
  const address = from[0]?.address;
  return !!address && verdictFor(from, lists) === 'blocked' && (lists.trash ?? []).some((entry) => senderMatches(entry, address));
}

type Arrival = { uid: number; from: EmailAddress[] };

/**
 * Acts on the user's blocked and safe senders as mail arrives: mail from a
 * blocked sender goes from the inbox to Spam (or Trash, for those blocked from
 * Spam), mail from those blocked to Trash goes there from Spam too, and mail from
 * a safe sender that the mail server put in Spam is brought back to the inbox.
 */
export class SenderGuard {
  constructor(private readonly deps: { sql: Sql; log?: { warn: (obj: object, msg: string) => void } }) {}

  private async lists(accountId: string): Promise<Lists> {
    const rows = await this.deps.sql<{ kind: SenderListKind; value: string; to_trash: boolean }[]>`
      SELECT s.kind, s.value, s.to_trash FROM sender_lists s JOIN accounts a ON a.user_id = s.user_id WHERE a.id = ${accountId}`;
    return {
      blocked: rows.filter((r) => r.kind === 'blocked').map((r) => r.value),
      safe: rows.filter((r) => r.kind === 'safe').map((r) => r.value),
      trash: rows.filter((r) => r.kind === 'blocked' && r.to_trash).map((r) => r.value),
    };
  }

  /**
   * Moves the messages `destination` picks a place for: the first of its folder roles the account has.
   * Returns the UIDs moved.
   */
  private async sweep(session: MailSession, accountId: string, from: { id: string; path: string }, messages: Arrival[], destination: (m: Arrival, lists: Lists) => string[] | undefined): Promise<number[]> {
    const { sql, log } = this.deps;
    try {
      const lists = await this.lists(accountId);
      if (lists.blocked.length === 0 && lists.safe.length === 0) return [];
      const byRoles = new Map<string, number[]>();
      for (const m of messages) {
        const roles = destination(m, lists);
        if (roles) byRoles.set(roles.join(','), [...(byRoles.get(roles.join(',')) ?? []), m.uid]);
      }
      if (byRoles.size === 0) return [];
      const targets = await sql<{ path: string; role: string }[]>`
        SELECT path, role FROM mailboxes WHERE account_id = ${accountId} AND role IN ('inbox', 'junk', 'trash')`;
      const moved: number[] = [];
      for (const [key, uids] of byRoles) {
        const target = key.split(',').map((role) => targets.find((t) => t.role === role)).find(Boolean);
        if (!target || target.path === from.path) continue;
        await session.move(from.path, uids, target.path);
        await sql`DELETE FROM emails WHERE mailbox_id = ${from.id} AND uid IN (SELECT (jsonb_array_elements_text(${sql.json(uids)}))::bigint)`;
        moved.push(...uids);
      }
      return moved;
    } catch (err) {
      // A list that cannot be applied must never stop mail from syncing.
      log?.warn({ accountId, err: describeError(err) }, 'sender lists could not be applied to new mail');
      return [];
    }
  }

  /** Moves new inbox mail from blocked senders to Spam (or Trash where there is no Spam, or where they were blocked from Spam). Returns the UIDs moved. */
  blockNew(session: MailSession, accountId: string, inbox: { id: string; path: string }, messages: Arrival[]): Promise<number[]> {
    return this.sweep(session, accountId, inbox, messages, (m, lists) =>
      verdictFor(m.from, lists) !== 'blocked' ? undefined : blockedToTrash(m.from, lists) ? ['trash'] : ['junk', 'trash'],
    );
  }

  /** Brings new Spam mail from safe senders back to the inbox, and sends mail from those blocked to Trash there. Returns the UIDs moved. */
  rescueNew(session: MailSession, accountId: string, junk: { id: string; path: string }, messages: Arrival[]): Promise<number[]> {
    return this.sweep(session, accountId, junk, messages, (m, lists) =>
      verdictFor(m.from, lists) === 'safe' ? ['inbox'] : blockedToTrash(m.from, lists) ? ['trash'] : undefined,
    );
  }
}

const entryBody = z.object({ kind: z.enum(['blocked', 'safe']), value: z.string().max(254), trash: z.boolean().optional() });
const MAX_ENTRIES = 1000;

export function senderRoutes(app: FastifyInstance, { sql }: { sql: Sql }): void {
  const auth = { onRequest: requireUser(sql) };
  const all = async (userId: string): Promise<SenderEntry[]> =>
    (await sql<{ kind: SenderListKind; value: string; to_trash: boolean }[]>`
      SELECT kind, value, to_trash FROM sender_lists WHERE user_id = ${userId} ORDER BY kind, value`
    ).map((r) => (r.to_trash ? { kind: r.kind, value: r.value, trash: true } : { kind: r.kind, value: r.value }));

  app.get('/api/senders', auth, async (request) => ({ senders: await all(request.user.id) }));

  /** Adds an address or domain to a list. An entry lives on one list only: adding it to one takes it off the other. */
  app.put('/api/senders', auth, async (request, reply) => {
    const body = parseBody(entryBody, request.body, reply);
    if (!body) return reply;
    const value = normalizeSender(body.value);
    if (!value) return fail(reply, 400, 'invalid_request', 'Give an email address, or a domain such as example.com.');
    // Sending a sender's mail to Trash from now on is deleting it.
    if (body.kind === 'blocked' && body.trash === true && !mailDeleteAllowed(request.user.permissions, true)) return fail(reply, 403, 'forbidden', DELETE_NOT_ALLOWED);

    if (body.kind === 'blocked') {
      // Blocking yourself would send every message you copy yourself on to Spam.
      const [own] = await sql`
        SELECT 1 FROM identities i JOIN accounts a ON a.id = i.account_id
        WHERE ${reaches(sql, request.user.id)} AND lower(i.address) = ${value}`;
      if (own) return fail(reply, 400, 'invalid_request', 'That is one of your own addresses.');
    }
    const kept = await oneAtATime(sql, 'sender_lists', request.user.id, async (tx) => {
      // One already on a list moves to the other, or changes where its mail goes, without counting again.
      const [total] = await tx<{ count: number; known: boolean }[]>`
        SELECT count(*)::int AS count, coalesce(bool_or(value = ${value}), false) AS known FROM sender_lists WHERE user_id = ${request.user.id}`;
      if (!total?.known && (total?.count ?? 0) >= MAX_ENTRIES) return false;
      await tx`
        INSERT INTO sender_lists (user_id, kind, value, to_trash) VALUES (${request.user.id}, ${body.kind}, ${value}, ${body.kind === 'blocked' && body.trash === true})
        ON CONFLICT (user_id, value) DO UPDATE SET kind = EXCLUDED.kind, to_trash = EXCLUDED.to_trash`;
      return true;
    });
    if (!kept) return fail(reply, 400, 'limit_reached', 'The lists hold 1,000 entries at most.');
    return { senders: await all(request.user.id) };
  });

  app.delete('/api/senders', auth, async (request, reply) => {
    const body = parseBody(z.object({ value: z.string().max(255) }), request.body, reply);
    if (!body) return reply;
    await sql`DELETE FROM sender_lists WHERE user_id = ${request.user.id} AND value = ${body.value.trim().toLowerCase()}`;
    return { senders: await all(request.user.id) };
  });
}
