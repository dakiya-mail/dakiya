import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { allows } from '@dakiya/shared';
import { z } from 'zod';
import { audit } from '../audit.js';
import { fail, parseBody, requireUser } from '../auth.js';
import type { CredentialStore } from '../credentials.js';
import type { SecretBox } from '../crypto.js';
import type { Sql } from '../db.js';
import type { MailCredentials } from '../mail/backend.js';
import type { SyncService } from '../sync.js';
import { APP_KEY, type AppReturn } from '../app-return.js';
import type { AccountDeps } from './routes.js';
import { YahooAuthError, YAHOO_SERVERS, type YahooRegistration } from './yahoo-oauth.js';
import { accountsFull } from './room.js';

export interface YahooDeps {
  sql: Sql;
  secrets: SecretBox;
  credentials: CredentialStore;
  sync: SyncService;
  watch: AccountDeps['watch'];
  yahoo: YahooRegistration;
  verify: NonNullable<AccountDeps['verify']>;
  /** Sign-ins begun in the phone app, finished there. */
  appReturn: AppReturn;
}

/**
 * Adding a Yahoo mailbox by signing in with Yahoo: the browser goes to Yahoo and comes back here, and the mailbox is
 * added (or connected again) with Yahoo's tokens rather than a password. And the Yahoo app, set by an administrator.
 */
export function yahooRoutes(app: FastifyInstance, deps: YahooDeps): void {
  const { sql, secrets, credentials, sync, watch, yahoo } = deps;
  const auth = { onRequest: requireUser(sql) };

  /** Where to send the browser to sign in with Yahoo, for the mailbox about to be added. */
  app.post('/api/accounts/yahoo/start', auth, async (request, reply) => {
    const body = parseBody(
      z.object({
        address: z.string().trim().toLowerCase().email().max(254),
        displayName: z.string().trim().max(120).default(''),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex colour'),
        /** From the phone app: the hash of the secret it keeps until it finishes. */
        app: z.string().regex(APP_KEY).optional(),
      }),
      request.body,
      reply,
    );
    if (!body) return reply;
    if (!(await yahoo.ready())) return fail(reply, 409, 'not_configured', 'Yahoo sign-in is not set up on this server. An administrator sets it up on the Yahoo page, and the server needs its https address.');
    if (await accountsFull(sql, request.user.id, { address: body.address })) return fail(reply, 400, 'limit_reached', 'You can add 50 mail accounts at most. Remove one first.');
    const state = randomBytes(24).toString('base64url');
    await sql`DELETE FROM oauth_states WHERE expires_at < now()`;
    await sql`
      INSERT INTO oauth_states (state, user_id, verifier, expires_at, purpose, data)
      VALUES (${state}, ${request.user.id}, '', now() + interval '10 minutes', 'yahoo-mail', ${sql.json(body)})`;
    return { url: await yahoo.authorizeUrl(state, body.address) };
  });

  /**
   * Adds (or connects again) the mailbox Yahoo's tokens open, for this person; "refused" when Yahoo's mail server
   * does not take them.
   */
  async function connect(userId: string, tokens: { accessToken: string; refreshToken: string; expiresIn: number }, address: string, chosen: { displayName: string; color: string }): Promise<string> {
    const creds: MailCredentials = { username: address, auth: { type: 'oauth', accessToken: tokens.accessToken }, ...YAHOO_SERVERS };
    const check = await deps.verify(creds);
    if (!check.ok) return 'refused';
    const [existing] = await sql<{ id: string }[]>`SELECT id FROM accounts WHERE user_id = ${userId} AND address = ${address}`;
    const id = existing?.id ?? randomUUID();
    const { imap, smtp } = YAHOO_SERVERS;
    const kept = await sql.begin(async (tx) => {
      if (!existing && (await accountsFull(tx, userId, { lock: true }))) return false;
      await tx`
        INSERT INTO accounts (id, user_id, kind, address, display_name, color, username, auth_type, secret_enc,
          imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security)
        VALUES (${id}, ${userId}, 'imap', ${address}, ${chosen.displayName}, ${chosen.color}, ${address},
          'oauth_yahoo', ${secrets.seal(tokens.refreshToken, id)},
          ${imap.host}, ${imap.port}, ${imap.security}, ${smtp.host}, ${smtp.port}, ${smtp.security})
        ON CONFLICT (id) DO UPDATE SET
          auth_type = 'oauth_yahoo', username = EXCLUDED.username, secret_enc = EXCLUDED.secret_enc, last_error = NULL, auth_failed = false,
          imap_host = EXCLUDED.imap_host, imap_port = EXCLUDED.imap_port, imap_security = EXCLUDED.imap_security,
          smtp_host = EXCLUDED.smtp_host, smtp_port = EXCLUDED.smtp_port, smtp_security = EXCLUDED.smtp_security`;
      await tx`
        INSERT INTO identities (account_id, address, display_name, is_default)
        VALUES (${id}, ${address}, ${chosen.displayName}, true)
        ON CONFLICT (account_id, address) DO NOTHING`;
      await tx`INSERT INTO account_grants (account_id, user_id, level) VALUES (${id}, ${userId}, 'full') ON CONFLICT DO NOTHING`;
      return true;
    });
    if (!kept) return 'too_many';
    credentials.remember(id, tokens.accessToken, tokens.expiresIn);
    void sync.syncAccount(id).catch(() => {});
    watch.watch(id);
    return 'connected';
  }

  /**
   * Where Yahoo sends the browser back. On the web the mail opens again, saying how it went. Begun in the phone app,
   * the browser goes back to the app, which finishes it (see app-return.ts): the phone's browser is not signed in.
   */
  app.get('/api/accounts/yahoo/callback', async (request, reply) => {
    const query = request.query as { code?: string; state?: string; error?: string };
    const [found] = query.state
      ? await sql<{ user_id: string; data: { address: string; displayName: string; color: string; app?: string } }[]>`
          SELECT user_id, data FROM oauth_states WHERE state = ${query.state} AND purpose = 'yahoo-mail' AND expires_at > now()`
      : [];
    const forApp = found?.data.app;
    if (!forApp) {
      await auth.onRequest(request, reply);
      if (reply.sent) return reply;
    }
    const back = (outcome: string, address?: string) =>
      forApp ? deps.appReturn.backToApp(reply, 'yahoo-mail', outcome) : reply.redirect(`/?${new URLSearchParams({ yahoo: outcome, ...(address ? { address } : {}) })}`);
    // On the web, only by the person who began it, in their own browser.
    const [pending] = found && (forApp || found.user_id === request.user.id)
      ? await sql<{ user_id: string; data: { address: string; displayName: string; color: string; app?: string } }[]>`DELETE FROM oauth_states WHERE state = ${query.state!} RETURNING user_id, data`
      : [];
    if (query.error) return back(query.error === 'access_denied' ? 'declined' : 'failed');
    if (!pending || !query.code) return back('failed');
    let tokens;
    try {
      tokens = await yahoo.exchange(query.code);
    } catch (err) {
      request.log.warn({ err: err instanceof YahooAuthError ? err.code : String(err) }, 'Yahoo sign-in failed');
      return back('failed');
    }
    if (!tokens.refreshToken) return back('failed');
    // The person may have signed in as a different Yahoo account than the address they typed: theirs is the one used.
    const address = (await yahoo.addressOf(tokens)) ?? pending.data.address;
    const chosen = { displayName: pending.data.displayName, color: pending.data.color };
    if (forApp) return deps.appReturn.park(reply, 'yahoo-mail', pending.user_id, forApp, { tokens, address, chosen });
    const outcome = await connect(request.user.id, { ...tokens, refreshToken: tokens.refreshToken }, address, chosen);
    return back(outcome, address);
  });

  deps.appReturn.on('yahoo-mail', async (request, _reply, payload) => {
    const { tokens, address, chosen } = payload as { tokens: { accessToken: string; refreshToken: string; expiresIn: number }; address: string; chosen: { displayName: string; color: string } };
    if (!allows(request.user.permissions, 'accounts', 'edit')) return 'failed';
    return connect(request.user.id, tokens, address, chosen);
  });

  // ---- The Yahoo app, set by an administrator ----

  const settings = async () => {
    const values = await yahoo.values();
    const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM accounts WHERE auth_type = 'oauth_yahoo'`;
    return { clientId: values?.clientId ?? null, redirect: yahoo.redirect ?? null, httpsReady: Boolean(yahoo.redirect), mailboxes: count };
  };

  app.get('/api/admin/settings/yahoo', auth, settings);

  app.put('/api/admin/settings/yahoo', auth, async (request, reply) => {
    const body = parseBody(z.object({ clientId: z.string().trim().min(10).max(300).regex(/^[\w.-]+$/, 'is not a Yahoo client ID'), clientSecret: z.string().trim().min(10).max(300).optional() }), request.body, reply);
    if (!body) return reply;
    const [before] = await sql<{ value: { clientId: string; secret: string } }[]>`SELECT value FROM settings WHERE key = 'yahoo'`;
    const secret = body.clientSecret ? secrets.seal(body.clientSecret, 'yahoo') : before?.value.secret;
    if (!secret) return fail(reply, 400, 'secret_needed', 'Enter the app\'s client secret.');
    await sql`INSERT INTO settings (key, value) VALUES ('yahoo', ${sql.json({ clientId: body.clientId, secret })}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await audit(sql, request.user, before ? 'yahoo.changed' : 'yahoo.set_up', body.clientId, { newSecret: body.clientSecret !== undefined });
    return settings();
  });

  app.delete('/api/admin/settings/yahoo', auth, async (request) => {
    const removed = await sql`DELETE FROM settings WHERE key = 'yahoo' RETURNING key`;
    if (removed.length > 0) await audit(sql, request.user, 'yahoo.removed');
    return settings();
  });
}
