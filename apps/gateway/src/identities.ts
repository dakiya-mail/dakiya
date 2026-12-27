import { parseRecipients, type Attribution, type Identity } from '@dakiya/shared';
import { replyNameOf, signatureFor } from './mail/attribution.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from './auth.js';
import type { Sql } from './db.js';
import { reaches } from './access.js';
import type { CredentialStore } from './credentials.js';
import { describeError } from './sync.js';
import { oneAtATime } from './limits.js';

/** Microsoft's own list of a work or school mailbox's addresses; personal Outlook.com accounts have none to give. */
const GRAPH_USER_SCOPE = 'https://graph.microsoft.com/User.Read offline_access';

/** The addresses in a Graph user's proxyAddresses ("SMTP:main", "smtp:alias"), lower-cased, the main one first. */
const MAX_IDENTITIES = 50;

export function proxyAliases(proxyAddresses: unknown): string[] {
  if (!Array.isArray(proxyAddresses)) return [];
  const smtp = proxyAddresses.filter((p): p is string => typeof p === 'string' && /^smtp:/i.test(p));
  return [...new Set([...smtp.filter((p) => p.startsWith('SMTP:')), ...smtp].map((p) => p.slice(5).trim().toLowerCase()))].filter((a) => /^[^\s@]+@[^\s@]+$/.test(a));
}

/** Where Microsoft's consumer accounts have their addresses, aliases included. */
const MICROSOFT_CONSUMER = /^(outlook|hotmail|live|msn|windowslive|passport)\./;

/** At least this many messages, and this share of the most common, for an address mail arrives at to be suggested. */
const RECEIVED_AT_LEAST = 20;
const RECEIVED_SHARE = 0.02;

const address = z.string().trim().toLowerCase().email().max(254);
const name = z.string().trim().max(120);
const signature = z.string().max(5000);
/**
 * The signature with its formatting. It is the user's own content, placed in their own messages. Its pictures are
 * carried inside it, which is why it may be this large; they become attached pictures when a message is sent.
 */
const signatureHtml = z.string().max(1_000_000);
/** An empty string clears the field. */
const optionalAddress = z.union([address, z.literal('')]);
/** Addresses copied on every message from an address, as a line is typed: up to ten, or an empty line for none. */
const copies = z
  .string()
  .trim()
  .max(1000)
  .refine((line) => {
    const parsed = parseRecipients(line);
    return 'addresses' in parsed && parsed.addresses.length <= 10;
  }, 'list up to ten email addresses, separated by commas');

const createBody = z.object({
  accountId: z.string().uuid(),
  address,
  displayName: name.default(''),
  replyTo: optionalAddress.default(''),
  signature: signature.default(''),
});

const updateBody = z
  .object({
    displayName: name.optional(),
    replyTo: optionalAddress.optional(),
    signature: signature.optional(),
    signatureHtml: signatureHtml.optional(),
    autoCc: copies.optional(),
    autoBcc: copies.optional(),
    /** Only `true` is accepted: another address becomes the default by being chosen, not by this one being unchosen. */
    isDefault: z.literal(true).optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'nothing to change');

interface IdentityRow {
  id: string;
  account_id: string;
  address: string;
  display_name: string;
  reply_to: string | null;
  signature: string | null;
  signature_html: string | null;
  is_default: boolean;
  auto_cc: string;
  auto_bcc: string;
}

export const toIdentity = (row: IdentityRow): Identity => ({
  id: row.id,
  accountId: row.account_id,
  address: row.address,
  displayName: row.display_name,
  ...(row.reply_to ? { replyTo: row.reply_to } : {}),
  ...(row.signature ? { signature: row.signature } : {}),
  ...(row.signature_html ? { signatureHtml: row.signature_html } : {}),
  isDefault: row.is_default,
  ...(row.auto_cc ? { autoCc: row.auto_cc } : {}),
  ...(row.auto_bcc ? { autoBcc: row.auto_bcc } : {}),
});

/**
 * Sending addresses. Every account starts with its own address; aliases are
 * further addresses the account's mail server lets it send as. Whether an alias
 * is really allowed is decided by that server when a message is sent.
 */
export function identityRoutes(app: FastifyInstance, deps: { sql: Sql; credentials?: CredentialStore; fetch?: typeof fetch; log?: { warn: (obj: object, msg: string) => void } }): void {
  const { sql } = deps;
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };

  // Every lookup is scoped by the owning account's user_id.
  async function owned(userId: string, identityId: string) {
    if (!z.string().uuid().safeParse(identityId).success) return undefined;
    const [row] = await sql<(IdentityRow & { account_address: string })[]>`
      SELECT i.*, a.address AS account_address FROM identities i JOIN accounts a ON a.id = i.account_id
      WHERE i.id = ${identityId} AND ${reaches(sql, userId, 'full')}`;
    return row;
  }

  app.get('/api/identities', auth, async (request) => {
    const rows = await sql<(IdentityRow & { team: boolean; attribution: Attribution })[]>`
      SELECT i.*, a.user_id IS NULL AS team, a.attribution FROM identities i JOIN accounts a ON a.id = i.account_id
      WHERE ${reaches(sql, request.user.id)}
      ORDER BY a.created_at, (i.address = a.address) DESC, i.address`;
    // A team mailbox's signature, as it goes on this person's replies: their name in it, where the mailbox says so.
    const name = rows.some((r) => r.team) ? await replyNameOf(sql, request.user.id) : '';
    return {
      identities: rows.map((row) => {
        const identity = toIdentity(row);
        if (!row.team) return identity;
        const mine = signatureFor(row.signature ?? undefined, row.signature_html ?? undefined, name, row.attribution);
        return { ...identity, ...(mine.text ? { replySignature: mine.text } : {}), ...(mine.html ? { replySignatureHtml: mine.html } : {}) };
      }),
    };
  });

  app.post('/api/identities', auth, async (request, reply) => {
    const body = parseBody(createBody, request.body, reply);
    if (!body) return reply;
    const [account] = await sql`SELECT 1 FROM accounts a WHERE a.id = ${body.accountId} AND ${reaches(sql, request.user.id, 'full')}`;
    if (!account) return fail(reply, 404, 'not_found', 'Account not found.');
    // Counted and kept in one step per account, so that addresses added at once (by several people sharing the
    // mailbox, too) cannot pass the limit.
    const row = await oneAtATime(sql, 'identities', body.accountId, async (tx) => {
      const [held] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM identities WHERE account_id = ${body.accountId}`;
      if ((held?.count ?? 0) >= MAX_IDENTITIES) return 'full' as const;
      const [made] = await tx<IdentityRow[]>`
        INSERT INTO identities (account_id, address, display_name, reply_to, signature)
        VALUES (${body.accountId}, ${body.address}, ${body.displayName}, ${body.replyTo || null}, ${body.signature || null})
        ON CONFLICT (account_id, address) DO NOTHING
        RETURNING *`;
      return made;
    });
    if (row === 'full') return fail(reply, 400, 'limit_reached', 'An account can have 50 sending addresses at most.');
    if (!row) return fail(reply, 409, 'identity_exists', 'This address is already set up for this account.');
    return reply.code(201).send({ identity: toIdentity(row) });
  });

  /**
   * Addresses this account may well send from that are not sending addresses yet: those Microsoft lists for a work
   * or school mailbox, and those its mail arrives at (other than its own). Mail to an address counts only where the
   * account's own is not on the To line, outside Sent, Drafts, Trash and Junk, and on the account's domain (or, for
   * Microsoft's personal accounts, theirs); then only the frequent ones, so a friend's address on a group message is not.
   */
  app.get<IdParams>('/api/accounts/:id/suggested-addresses', auth, async (request, reply) => {
    if (!z.string().uuid().safeParse(request.params.id).success) return fail(reply, 404, 'not_found', 'Account not found.');
    const [account] = await sql<{ id: string; address: string; auth_type: string }[]>`
      SELECT a.id, lower(a.address) AS address, a.auth_type FROM accounts a WHERE a.id = ${request.params.id} AND ${reaches(sql, request.user.id, 'full')}`;
    if (!account) return fail(reply, 404, 'not_found', 'Account not found.');
    const taken = new Set((await sql<{ address: string }[]>`SELECT lower(address) AS address FROM identities WHERE account_id = ${account.id}`).map((r) => r.address));
    taken.add(account.address);
    const domain = account.address.split('@')[1] ?? '';
    const consumer = account.auth_type === 'oauth_microsoft' && MICROSOFT_CONSUMER.test(domain);

    const suggestions: { address: string; source: 'microsoft' | 'received'; messages?: number }[] = [];
    if (account.auth_type === 'oauth_microsoft' && deps.credentials && !consumer) {
      try {
        const { accessToken } = await deps.credentials.exchange(account.id, GRAPH_USER_SCOPE);
        const response = await (deps.fetch ?? fetch)('https://graph.microsoft.com/v1.0/me?$select=proxyAddresses', { headers: { authorization: `Bearer ${accessToken}` } });
        if (response.ok) {
          for (const address of proxyAliases(((await response.json()) as { proxyAddresses?: unknown }).proxyAddresses)) {
            if (!taken.has(address)) suggestions.push({ address, source: 'microsoft' });
            taken.add(address);
          }
        }
      } catch (err) {
        deps.log?.warn({ accountId: account.id, err: describeError(err) }, "Microsoft's list of addresses could not be read");
      }
    }

    const received = await sql<{ address: string; messages: number }[]>`
      SELECT x.address, count(*)::int AS messages FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id,
        LATERAL (SELECT lower(trim(both '"' from split_part(t->>'address', '@', 1))) || '@' || lower(split_part(t->>'address', '@', 2)) AS address
                 FROM jsonb_array_elements(e.to_addrs) t) x
      WHERE e.account_id = ${account.id} AND coalesce(m.role, '') NOT IN ('sent', 'drafts', 'trash', 'junk')
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(e.to_addrs) own WHERE lower(own->>'address') = ${account.address})
        AND position('+' in x.address) = 0 AND x.address ~ '^[^@[:space:]]+@[^@[:space:]]+$'
        AND (split_part(x.address, '@', 2) = ${domain} OR (${consumer} AND split_part(x.address, '@', 2) ~ ${MICROSOFT_CONSUMER.source}))
      GROUP BY x.address ORDER BY messages DESC LIMIT 50`;
    const most = received[0]?.messages ?? 0;
    for (const r of received) {
      if (r.messages < RECEIVED_AT_LEAST || r.messages < most * RECEIVED_SHARE || taken.has(r.address)) continue;
      suggestions.push({ address: r.address, source: 'received', messages: r.messages });
      if (suggestions.length >= 10) break;
    }
    return { suggestions };
  });

  app.patch<IdParams>('/api/identities/:id', auth, async (request, reply) => {
    const body = parseBody(updateBody, request.body, reply);
    if (!body) return reply;
    const current = await owned(request.user.id, request.params.id);
    if (!current) return fail(reply, 404, 'not_found', 'Sending address not found.');

    const row = await sql.begin(async (tx) => {
      // One default per account: choosing this one releases the other.
      if (body.isDefault) await tx`UPDATE identities SET is_default = false WHERE account_id = ${current.account_id}`;
      const [updated] = await tx<IdentityRow[]>`
        UPDATE identities SET
          display_name = ${body.displayName ?? current.display_name},
          reply_to = ${body.replyTo === undefined ? current.reply_to : body.replyTo || null},
          signature = ${body.signature === undefined ? current.signature : body.signature || null},
          -- A new plain signature without formatting replaces any formatted one.
          signature_html = ${body.signatureHtml !== undefined ? body.signatureHtml || null : body.signature === undefined ? current.signature_html : null},
          is_default = ${body.isDefault ? true : current.is_default},
          auto_cc = ${body.autoCc ?? current.auto_cc},
          auto_bcc = ${body.autoBcc ?? current.auto_bcc}
        WHERE id = ${current.id}
        RETURNING *`;
      return updated!;
    });
    return { identity: toIdentity(row) };
  });

  app.delete<IdParams>('/api/identities/:id', auth, async (request, reply) => {
    const current = await owned(request.user.id, request.params.id);
    if (!current) return fail(reply, 404, 'not_found', 'Sending address not found.');
    if (current.address === current.account_address) {
      return fail(reply, 409, 'primary_identity', 'This is the account\'s own address. Remove the account to stop using it.');
    }
    await sql.begin(async (tx) => {
      await tx`DELETE FROM identities WHERE id = ${current.id}`;
      // If the default went away, the account's own address takes over.
      if (current.is_default) {
        await tx`UPDATE identities SET is_default = true WHERE account_id = ${current.account_id} AND address = ${current.account_address}`;
      }
    });
    return reply.code(204).send();
  });
}
