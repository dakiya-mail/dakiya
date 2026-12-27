import { randomUUID } from 'node:crypto';
import type { Account, AccountKeep, AccountStorage, ConnectionSecurity } from '@dakiya/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AccessLevel } from '@dakiya/shared';
import { z } from 'zod';
import { fail, parseBody, requireUser, showsStorage } from '../auth.js';
import type { Config } from '../config.js';
import type { CredentialStore } from '../credentials.js';
import type { SecretBox } from '../crypto.js';
import type { Sql } from '../db.js';
import type { MailCredentials } from '../mail/backend.js';
import { ImapSession, verifySmtp } from '../mail/imap.js';
import type { SessionPool } from '../mail/pool.js';
import { describeError, isAuthFailure, type SyncService } from '../sync.js';
import { discover } from './discover.js';
import type { YahooRegistration } from './yahoo-oauth.js';
import type { MicrosoftRegistration } from './microsoft-oauth.js';
import { reaches } from '../access.js';
import { audit } from '../audit.js';
import { validPhoto } from '../contacts.js';
import { accountsFull } from './room.js';
import { say } from '../said.js';
import { teamUnreadIn } from '../mail/personal.js';

export const mailServerSchema = z.object({
  host: z
    .string()
    .trim()
    .min(1)
    .max(253)
    .regex(/^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:]+\]$/, 'must be a hostname or IP address'),
  port: z.number().int().min(1).max(65535),
  security: z.enum(['tls', 'starttls', 'none']),
});

const createAccount = z.object({
  kind: z.enum(['imap', 'gmail']),
  address: z.string().trim().toLowerCase().email().max(254),
  displayName: z.string().trim().max(120),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex colour'),
  username: z.string().trim().min(1).max(254).optional(),
  password: z.string().min(1).max(1000),
  imap: mailServerSchema,
  smtp: mailServerSchema,
});

const updateAccount = z
  .object({
    displayName: z.string().trim().max(120).optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex colour').optional(),
    keep: z.enum(['recent', 'year', 'all']).optional(),
    emptyTrashDays: z.number().int().min(1).max(365).nullable().optional(),
    username: z.string().trim().min(1).max(254).optional(),
    password: z.string().min(1).max(1000).optional(),
    imap: mailServerSchema.optional(),
    smtp: mailServerSchema.optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'nothing to change');

interface AccountRow {
  id: string;
  username: string;
  auth_type: 'password' | 'oauth_microsoft' | 'oauth_yahoo' | 'oauth_google';
  secret_enc: string;
  directory_mailbox: boolean;
  keep: AccountKeep;
  empty_trash_days: number | null;
  loaded_emails: number;
  server_emails: number;
  /** Null for a mailbox that belongs to the organisation. */
  user_id: string | null;
  access: AccessLevel;
  photo_at: Date | null;
  kind: Account['kind'];
  address: string;
  display_name: string;
  color: string;
  imap_host: string;
  imap_port: number;
  imap_security: ConnectionSecurity;
  smtp_host: string;
  smtp_port: number;
  smtp_security: ConnectionSecurity;
  last_sync_at: Date | null;
  last_error: string | null;
  auth_failed: boolean;
  unread: number;
}

const toAccount = (row: AccountRow): Account => ({
  id: row.id,
  kind: row.kind,
  address: row.address,
  displayName: row.display_name,
  color: row.color,
  ...(row.photo_at ? { photoUrl: `/api/accounts/${row.id}/photo?v=${row.photo_at.getTime()}` } : {}),
  username: row.username,
  keep: row.keep,
  ...(row.empty_trash_days ? { emptyTrashDays: row.empty_trash_days } : {}),
  loadedEmails: row.loaded_emails,
  serverEmails: row.server_emails,
  imap: { host: row.imap_host, port: row.imap_port, security: row.imap_security },
  smtp: { host: row.smtp_host, port: row.smtp_port, security: row.smtp_security },
  unread: row.unread,
  ...(row.last_sync_at ? { lastSyncAt: row.last_sync_at.toISOString() } : {}),
  ...(row.last_error ? { lastError: row.last_error } : {}),
  ...(row.auth_failed ? { signInRefused: true } : {}),
  ...(row.auth_type === 'oauth_microsoft' ? { signIn: 'microsoft' as const } : row.auth_type === 'oauth_yahoo' ? { signIn: 'yahoo' as const } : row.auth_type === 'oauth_google' ? { signIn: 'google' as const } : {}),
  access: row.access,
  shared: row.user_id === null,
  ...(row.directory_mailbox ? { directory: true } : {}),
});

export interface AccountDeps {
  sql: Sql;
  config: Config;
  secrets: SecretBox;
  credentials: CredentialStore;
  sync: SyncService;
  pool: SessionPool;
  watch: { watch(accountId: string): void; unwatch(accountId: string): Promise<void> };
  microsoft: MicrosoftRegistration;
  /** Yahoo sign-in, when an administrator set it up. */
  yahoo?: YahooRegistration | undefined;
  /** Gmail added by signing in with Google, through the administrator's Google client. */
  google?: import('./google-mail.js').GoogleMail | undefined;
  /** Replaced in tests. Checks that the credentials log in to both servers. */
  verify?: (creds: MailCredentials) => Promise<{ ok: true } | { ok: false; step: 'imap' | 'smtp'; reason: string; /** The password itself was refused. */ refused?: boolean }>;
}

export async function verifyLogin(creds: MailCredentials): ReturnType<NonNullable<AccountDeps['verify']>> {
  try {
    await (await ImapSession.open(creds)).close();
  } catch (err) {
    return { ok: false, step: 'imap', reason: describeError(err), refused: isAuthFailure(err) };
  }
  try {
    await verifySmtp(creds);
  } catch (err) {
    return { ok: false, step: 'smtp', reason: describeError(err), refused: isAuthFailure(err) };
  }
  return { ok: true };
}

export function accountRoutes(app: FastifyInstance, deps: AccountDeps): void {
  const { sql, config, secrets, sync } = deps;
  const auth = { onRequest: requireUser(sql) };

  // Every query below is scoped by user_id: the gateway holds everyone's credentials.
  const selectAccounts = (userId: string, accountId?: string) => sql<AccountRow[]>`
    SELECT a.*, coalesce((
      -- In a mailbox of the organisation's, unread is each person's own.
      SELECT sum(CASE WHEN a.user_id IS NULL THEN ${teamUnreadIn(sql, userId, sql`m.id`)} ELSE m.unread_emails END)::int
      FROM mailboxes m WHERE m.account_id = a.id AND m.role = 'inbox'
    ), 0) AS unread
    , (SELECT x.level FROM account_access x WHERE x.account_id = a.id AND x.user_id = ${userId}) AS access
    , (SELECT p.updated_at FROM account_photos p WHERE p.account_id = a.id) AS photo_at
    , (SELECT count(*)::int FROM emails e WHERE e.account_id = a.id) AS loaded_emails
    , coalesce((SELECT sum(m.total_emails)::int FROM mailboxes m WHERE m.account_id = a.id), 0) AS server_emails
    FROM accounts a
    WHERE ${reaches(sql, userId)} ${accountId ? sql`AND a.id = ${accountId}` : sql``}
    ORDER BY a.created_at`;

  // Each one tries a few servers of the domain's, so they are counted.
  const looking = { ...auth, config: { rateLimit: { max: 30, timeWindow: 60_000 } } };
  app.post('/api/accounts/discover', looking, async (request, reply) => {
    const body = parseBody(z.object({ address: z.string().trim().email().max(254) }), request.body, reply);
    if (!body) return reply;
    const found = await discover(body.address, { microsoftSignIn: Boolean(await deps.microsoft.values()) });
    // A Yahoo mailbox can be added by signing in with Yahoo, and a Gmail one with Google, where an administrator set that up.
    if (found.provider === 'yahoo' && (await deps.yahoo?.ready())) return { ...found, signIn: 'yahoo' as const };
    if (found.provider === 'gmail' && (await deps.google?.client())) return { ...found, signIn: 'google' as const };
    return found;
  });

  app.get('/api/accounts', auth, async (request) => ({
    accounts: (await selectAccounts(request.user.id)).map(toAccount),
  }));

  // A mailbox for the organisation is connected the same way as one's own; it then belongs to nobody until it is given out.
  app.post('/api/admin/mailboxes/discover', looking, async (request, reply) => {
    const body = parseBody(z.object({ address: z.string().trim().email().max(254) }), request.body, reply);
    if (!body) return reply;
    return discover(body.address, { microsoftSignIn: false });
  });
  app.post('/api/admin/mailboxes', auth, (request, reply) => connect(request, reply, true));
  app.post('/api/accounts', auth, (request, reply) => connect(request, reply, false));

  async function connect(request: FastifyRequest, reply: FastifyReply, forOrganisation: boolean): Promise<FastifyReply> {
    const body = parseBody(createAccount, request.body, reply);
    if (!body) return reply;
    const owner = forOrganisation ? null : request.user.id;

    if (!config.ALLOW_INSECURE_MAIL && (body.imap.security === 'none' || body.smtp.security === 'none')) {
      return fail(reply, 400, 'insecure_connection', 'Unencrypted mail connections are turned off on this server.');
    }
    const [taken] = await sql`SELECT 1 FROM accounts WHERE user_id IS NOT DISTINCT FROM ${owner} AND lower(address) = ${body.address.toLowerCase()}`;
    if (taken) return fail(reply, 409, 'account_exists', 'This address is already added.');
    if (owner && (await accountsFull(sql, owner))) return fail(reply, 400, 'limit_reached', 'You can add 50 mail accounts at most. Remove one first.');

    const creds: MailCredentials = {
      username: body.username ?? body.address,
      auth: { type: 'password', password: body.password },
      imap: body.imap,
      smtp: body.smtp,
    };
    const check = await (deps.verify ?? verifyLogin)(creds);
    if (!check.ok) {
      return check.step === 'imap'
        ? fail(reply, 422, 'imap_failed', 'Could not sign in to the incoming (IMAP) server: {reason}', { reason: check.reason }, check.refused ? { passwordRefused: true } : {})
        : fail(reply, 422, 'smtp_failed', 'Could not sign in to the outgoing (SMTP) server: {reason}', { reason: check.reason }, check.refused ? { passwordRefused: true } : {});
    }

    const id = randomUUID();
    // Counted again as it is kept, one at a time per person, so that accounts added at once cannot pass the limit.
    const added = await sql.begin(async (tx) => {
      if (owner && (await accountsFull(tx, owner, { lock: true }))) return false;
      await tx`
        INSERT INTO accounts (id, user_id, kind, address, display_name, color, username, secret_enc,
          imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security)
        VALUES (${id}, ${owner}, ${body.kind}, ${body.address}, ${body.displayName}, ${body.color},
          ${creds.username}, ${secrets.seal(body.password, id)},
          ${body.imap.host}, ${body.imap.port}, ${body.imap.security},
          ${body.smtp.host}, ${body.smtp.port}, ${body.smtp.security})`;
      await tx`
        INSERT INTO identities (account_id, address, display_name, is_default)
        VALUES (${id}, ${body.address}, ${body.displayName}, true)`;
      // Whoever connects a mailbox of their own has it in full. An organisation's waits to be given out.
      if (owner) await tx`INSERT INTO account_grants (account_id, user_id, level) VALUES (${id}, ${owner}, 'full')`;
      return true;
    });
    if (!added) return fail(reply, 400, 'limit_reached', 'You can add 50 mail accounts at most. Remove one first.');

    // The first sync can take a while; the client polls the account for its result.
    void sync.syncAccount(id).catch(() => {});
    deps.watch.watch(id);

    if (forOrganisation) {
      await audit(sql, request.user, 'mailbox.connected', body.address);
      return reply.code(201).send({ id });
    }
    const [row] = await selectAccounts(request.user.id, id);
    return reply.code(201).send({ account: toAccount(row!) });
  }

  app.post<{ Params: { id: string } }>('/api/accounts/:id/sync', auth, async (request, reply) => {
    const id = z.string().uuid().safeParse(request.params.id);
    const [owned] = id.success ? await selectAccounts(request.user.id, id.data) : [];
    if (!owned) return fail(reply, 404, 'not_found', 'Account not found.');

    // Checked now, as the timer would. An account whose password was refused waits for a new one, as it does for the
    // timer: asking again would only risk a lockout.
    if (!owned.auth_failed) await sync.syncAccount(owned.id).catch(() => {});
    const [row] = await selectAccounts(request.user.id, owned.id);
    return { account: toAccount(row!) };
  });

  /**
   * Changes an account's name, colour, password or servers. A new password or server is tried against
   * the mail servers first, so a mistake leaves the account as it was instead of cutting it off.
   */
  async function change(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, forOrganisation: boolean): Promise<FastifyReply> {
    const body = parseBody(updateAccount, request.body, reply);
    if (!body) return reply;
    const id = z.string().uuid().safeParse(request.params.id);
    // One's own is the user's to change; an organisation's is changed by whoever administers mailboxes.
    const [row] = id.success
      ? await sql<AccountRow[]>`SELECT a.* FROM accounts a WHERE a.id = ${id.data} AND a.user_id IS NOT DISTINCT FROM ${forOrganisation ? null : request.user.id}`
      : [];
    if (!row) return fail(reply, 404, 'not_found', forOrganisation ? 'Mailbox not found.' : 'Account not found.');

    const connecting = body.username !== undefined || body.password !== undefined || body.imap !== undefined || body.smtp !== undefined;
    if (connecting && row.auth_type !== 'password') {
      const service = row.auth_type === 'oauth_yahoo' ? 'Yahoo' : row.auth_type === 'oauth_google' ? 'Google' : 'Microsoft';
      return fail(reply, 409, 'not_a_password_account', 'This account signs in through {service}. To reconnect it, sign in with {service} again.', { service });
    }
    const servers = {
      imap: body.imap ?? { host: row.imap_host, port: row.imap_port, security: row.imap_security },
      smtp: body.smtp ?? { host: row.smtp_host, port: row.smtp_port, security: row.smtp_security },
    };
    const username = body.username ?? row.username;
    if (connecting) {
      if (!config.ALLOW_INSECURE_MAIL && (servers.imap.security === 'none' || servers.smtp.security === 'none')) {
        return fail(reply, 400, 'insecure_connection', 'Unencrypted mail connections are turned off on this server.');
      }
      // The kept password goes only to the servers and sign-in it was given for: whoever changes these may not know it,
      // and a server of their choosing would be told it.
      const same = (a: typeof servers.imap, b: typeof servers.imap) => a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port && (a.security === b.security || a.security !== 'none');
      const keeps =
        username === row.username &&
        same(servers.imap, { host: row.imap_host, port: row.imap_port, security: row.imap_security }) &&
        same(servers.smtp, { host: row.smtp_host, port: row.smtp_port, security: row.smtp_security });
      if (body.password === undefined && !keeps) return fail(reply, 400, 'secret_needed', 'Enter the password for this server.');
      const password = body.password ?? secrets.open(row.secret_enc, row.id);
      const check = await (deps.verify ?? verifyLogin)({ username, auth: { type: 'password', password }, ...servers });
      if (!check.ok) {
        return check.step === 'imap'
          ? fail(reply, 422, 'imap_failed', 'Could not sign in to the incoming (IMAP) server: {reason}. Nothing was changed.', { reason: check.reason }, check.refused ? { passwordRefused: true } : {})
          : fail(reply, 422, 'smtp_failed', 'Could not sign in to the outgoing (SMTP) server: {reason}. Nothing was changed.', { reason: check.reason }, check.refused ? { passwordRefused: true } : {});
      }
    }

    const displayName = body.displayName ?? row.display_name;
    await sql.begin(async (tx) => {
      await tx`
        UPDATE accounts SET display_name = ${displayName}, color = ${body.color ?? row.color}, keep = ${body.keep ?? row.keep}, username = ${username},
          empty_trash_days = ${body.emptyTrashDays === undefined ? row.empty_trash_days : body.emptyTrashDays},
          secret_enc = ${body.password ? secrets.seal(body.password, row.id) : row.secret_enc},
          imap_host = ${servers.imap.host}, imap_port = ${servers.imap.port}, imap_security = ${servers.imap.security},
          smtp_host = ${servers.smtp.host}, smtp_port = ${servers.smtp.port}, smtp_security = ${servers.smtp.security},
          last_error = ${connecting ? null : row.last_error},
          auth_failed = ${connecting ? false : row.auth_failed}
        WHERE id = ${row.id}`;
      // The name on the account's own address follows, unless it was given a different one on purpose.
      await tx`
        UPDATE identities SET display_name = ${displayName}
        WHERE account_id = ${row.id} AND lower(address) = ${row.address.toLowerCase()} AND display_name = ${row.display_name}`;
    });

    // Asked to keep more: the next sync starts loading it.
    if (!connecting && body.keep !== undefined && body.keep !== row.keep) void sync.syncAccount(row.id).catch(() => {});
    if (connecting) {
      // Connections made with the old details are closed; the next use signs in afresh.
      await deps.watch.unwatch(row.id);
      await deps.pool.drop(row.id);
      void sync.syncAccount(row.id).catch(() => {});
      deps.watch.watch(row.id);
    }
    if (forOrganisation) {
      await audit(sql, request.user, 'mailbox.changed', row.address, { connection: connecting, password: body.password !== undefined });
      return reply.code(204).send();
    }
    const [changed] = await selectAccounts(request.user.id, row.id);
    return reply.send({ account: toAccount(changed!) });
  }
  app.patch<{ Params: { id: string } }>('/api/accounts/:id', auth, (request, reply) => change(request, reply, false));
  app.patch<{ Params: { id: string } }>('/api/admin/mailboxes/:id', auth, (request, reply) => change(request, reply, true));

  /** The account's picture. Its address changes with the picture, so browsers may keep it. */
  app.get<{ Params: { id: string } }>('/api/accounts/:id/photo', auth, async (request, reply) => {
    const id = z.string().uuid().safeParse(request.params.id);
    const [row] = id.success
      ? await sql<{ photo: string }[]>`
          SELECT p.photo FROM account_photos p JOIN accounts a ON a.id = p.account_id WHERE p.account_id = ${id.data} AND ${reaches(sql, request.user.id)}`
      : [];
    const match = row ? /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(row.photo) : null;
    if (!match) return fail(reply, 404, 'not_found', 'No picture.');
    return reply
      .header('content-type', match[1]!)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=31536000, immutable')
      .send(Buffer.from(match[2]!, 'base64'));
  });

  /** Sets the account's picture, or with null takes it away. Whoever has the account in full may; everyone who has it sees it. */
  app.put<{ Params: { id: string } }>('/api/accounts/:id/photo', { ...auth, bodyLimit: 512 * 1024 }, async (request, reply) => {
    const body = parseBody(z.object({ photo: z.string().refine(validPhoto, say('The picture must be a JPEG, PNG or WebP of 250 KB or less.')).nullable() }), request.body, reply);
    if (!body) return reply;
    const id = z.string().uuid().safeParse(request.params.id);
    const [account] = id.success ? await sql<{ id: string }[]>`SELECT a.id FROM accounts a WHERE a.id = ${id.data} AND ${reaches(sql, request.user.id, 'full')}` : [];
    if (!account) return fail(reply, 404, 'not_found', 'Account not found.');
    if (body.photo === null) await sql`DELETE FROM account_photos WHERE account_id = ${account.id}`;
    else
      await sql`
        INSERT INTO account_photos (account_id, photo) VALUES (${account.id}, ${body.photo})
        ON CONFLICT (account_id) DO UPDATE SET photo = EXCLUDED.photo, updated_at = now()`;
    const [row] = await selectAccounts(request.user.id, account.id);
    return { account: toAccount(row!) };
  });

  /** How full each account was when last asked, so Settings opens at once; the mail server is asked again after a few minutes. */
  const storageKnown = new Map<string, { storage: AccountStorage | null; at: number }>();
  const STORAGE_KEPT_MS = 5 * 60_000;

  /** How full the account is on its mail server. Null where it does not say, or an administrator chose not to show it. */
  app.get<{ Params: { id: string } }>('/api/accounts/:id/storage', auth, async (request, reply) => {
    const id = z.string().uuid().safeParse(request.params.id);
    const [account] = id.success ? await sql<{ id: string }[]>`SELECT a.id FROM accounts a WHERE a.id = ${id.data} AND ${reaches(sql, request.user.id)}` : [];
    if (!account) return fail(reply, 404, 'not_found', 'Account not found.');
    if (!(await showsStorage(sql))) return { storage: null };
    const known = storageKnown.get(account.id);
    if (known && Date.now() - known.at < STORAGE_KEPT_MS) return { storage: known.storage };
    const storage = (await deps.pool.use(account.id, (session) => session.storage()).catch(() => undefined)) ?? null;
    storageKnown.set(account.id, { storage, at: Date.now() });
    return { storage };
  });

  app.delete<{ Params: { id: string } }>('/api/accounts/:id', auth, async (request, reply) => {
    const id = z.string().uuid().safeParse(request.params.id);
    const removed = id.success
      ? // Only a mailbox the user connected themselves is theirs to remove; one they were given is taken back by an administrator.
        await sql<{ id: string; directory_mailbox: boolean }[]>`DELETE FROM accounts WHERE id = ${id.data} AND user_id = ${request.user.id} RETURNING id, directory_mailbox`
      : [];
    if (removed.length === 0) return fail(reply, 404, 'not_found', 'Account not found.');
    // The mailbox the directory connected, removed by its owner, is not connected again at their next sign-in.
    if (removed[0]!.directory_mailbox) await sql`UPDATE users SET directory_mailbox_off = true WHERE id = ${request.user.id}`;
    await deps.watch.unwatch(id.data!);
    deps.credentials.forget(id.data!);
    await deps.pool.drop(id.data!);
    return reply.code(204).send();
  });
}
