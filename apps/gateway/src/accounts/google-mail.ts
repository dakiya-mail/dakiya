import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { allows } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { APP_KEY, type AppReturn } from '../app-return.js';
import { fail, parseBody, requireUser } from '../auth.js';
import type { Config } from '../config.js';
import type { CredentialStore } from '../credentials.js';
import type { SecretBox } from '../crypto.js';
import type { Sql } from '../db.js';
import { googleClient } from '../google-sign-in.js';
import type { MailCredentials } from '../mail/backend.js';
import type { SyncService } from '../sync.js';
import type { AccountDeps } from './routes.js';
import { accountsFull } from './room.js';
import { say } from '../said.js';

const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
/** Gmail over IMAP and SMTP needs Google's full mail scope; it is a "restricted" one, see docs/limits.md. */
export const GMAIL_SCOPE = 'openid email https://mail.google.com/';

export const GMAIL_SERVERS = {
  imap: { host: 'imap.gmail.com', port: 993, security: 'tls' },
  smtp: { host: 'smtp.gmail.com', port: 465, security: 'tls' },
} as const;

export class GoogleAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface GoogleTokens {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  /** From the id_token Google handed over at sign-in: the account signed in to. */
  email?: string;
}

/** Google's tokens for Gmail, through the Google client an administrator set up (Administration, Google). */
export class GoogleMail {
  constructor(private readonly deps: { sql: Sql; secrets: SecretBox; config: Pick<Config, 'PUBLIC_URL' | 'ALLOW_INSECURE_MAIL'>; fetch?: typeof fetch }) {}

  client() {
    return googleClient(this.deps.sql, this.deps.secrets, this.deps.config);
  }

  private async token(form: Record<string, string>): Promise<GoogleTokens> {
    const google = await this.client();
    if (!google) throw new GoogleAuthError('not_configured', 'Signing in with Google is not set up on this server.');
    const response = await (this.deps.fetch ?? fetch)(TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: google.clientId, client_secret: google.clientSecret, ...form }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await response.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; error?: string; error_description?: string };
    if (!response.ok || !data.access_token) throw new GoogleAuthError(data.error ?? 'failed', data.error_description ?? say('Google did not give a token.'));
    let email: string | undefined;
    try {
      // Straight from Google's token address, over TLS: what it says of the account is Google's own.
      email = (JSON.parse(Buffer.from(data.id_token!.split('.')[1]!, 'base64url').toString('utf8')) as { email?: string }).email?.toLowerCase();
    } catch {
      email = undefined;
    }
    return { accessToken: data.access_token, ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}), expiresIn: data.expires_in ?? 3600, ...(email ? { email } : {}) };
  }

  async exchange(code: string, verifier: string): Promise<GoogleTokens> {
    const google = await this.client();
    return this.token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: google?.redirect ?? '' });
  }

  refresh(refreshToken: string): Promise<GoogleTokens> {
    return this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }
}

/**
 * Adding a Gmail mailbox by signing in with Google, instead of with an app password: the browser goes to Google and
 * comes back through the one address registered with Google (shared with contacts, calendars and signing in to
 * Dakiya), and the mailbox is added with Google's tokens. From the phone app, it is finished in the app.
 */
export function googleMailRoutes(
  app: FastifyInstance,
  deps: { sql: Sql; secrets: SecretBox; credentials: CredentialStore; sync: SyncService; watch: AccountDeps['watch']; verify: NonNullable<AccountDeps['verify']>; google: GoogleMail; appReturn: AppReturn },
): void {
  const { sql, secrets, credentials, sync, watch, google } = deps;
  const auth = { onRequest: requireUser(sql) };

  app.post('/api/accounts/google/start', auth, async (request, reply) => {
    const body = parseBody(
      z.object({
        address: z.string().trim().toLowerCase().email().max(254),
        displayName: z.string().trim().max(120).default(''),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex colour'),
        app: z.string().regex(APP_KEY).optional(),
      }),
      request.body,
      reply,
    );
    if (!body) return reply;
    const client = await google.client();
    if (!client) return fail(reply, 409, 'google_off', 'Signing in with Google is not set up on this server.');
    if (await accountsFull(sql, request.user.id, { address: body.address })) return fail(reply, 400, 'limit_reached', 'You can add 50 mail accounts at most. Remove one first.');
    const state = randomBytes(24).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    await sql`DELETE FROM oauth_states WHERE expires_at < now()`;
    await sql`
      INSERT INTO oauth_states (state, user_id, verifier, expires_at, purpose, data)
      VALUES (${state}, ${request.user.id}, ${verifier}, now() + interval '10 minutes', 'gmail-mail', ${sql.json(body)})`;
    const params = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: client.redirect,
      response_type: 'code',
      scope: GMAIL_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      login_hint: body.address,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    return { url: `${AUTHORIZE}?${params}` };
  });

  /** Adds (or connects again) the Gmail mailbox Google's tokens open, for this person; "refused" when Gmail does not take them. */
  async function connect(userId: string, tokens: { accessToken: string; refreshToken: string; expiresIn: number }, address: string, chosen: { displayName: string; color: string }): Promise<string> {
    const creds: MailCredentials = { username: address, auth: { type: 'oauth', accessToken: tokens.accessToken }, ...GMAIL_SERVERS };
    const check = await deps.verify(creds);
    if (!check.ok) return 'refused';
    const [existing] = await sql<{ id: string }[]>`SELECT id FROM accounts WHERE user_id = ${userId} AND address = ${address}`;
    const id = existing?.id ?? randomUUID();
    const { imap, smtp } = GMAIL_SERVERS;
    const kept = await sql.begin(async (tx) => {
      if (!existing && (await accountsFull(tx, userId, { lock: true }))) return false;
      await tx`
        INSERT INTO accounts (id, user_id, kind, address, display_name, color, username, auth_type, secret_enc,
          imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security)
        VALUES (${id}, ${userId}, 'gmail', ${address}, ${chosen.displayName}, ${chosen.color}, ${address},
          'oauth_google', ${secrets.seal(tokens.refreshToken, id)},
          ${imap.host}, ${imap.port}, ${imap.security}, ${smtp.host}, ${smtp.port}, ${smtp.security})
        ON CONFLICT (id) DO UPDATE SET
          auth_type = 'oauth_google', username = EXCLUDED.username, secret_enc = EXCLUDED.secret_enc, last_error = NULL, auth_failed = false,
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

  /** Passed on from the address registered with Google. On the web the mail opens again; from the app, it goes back there. */
  app.get('/api/accounts/google/return', async (request, reply) => {
    const query = request.query as { code?: string; state?: string; error?: string };
    const [found] = query.state
      ? await sql<{ user_id: string; data: { app?: string } }[]>`SELECT user_id, data FROM oauth_states WHERE state = ${query.state} AND purpose = 'gmail-mail' AND expires_at > now()`
      : [];
    const forApp = found?.data.app;
    if (!forApp) {
      await auth.onRequest(request, reply);
      if (reply.sent) return reply;
    }
    const back = (outcome: string, address?: string) =>
      forApp ? deps.appReturn.backToApp(reply, 'gmail-mail', outcome) : reply.redirect(`/?${new URLSearchParams({ gmail: outcome, ...(address ? { address } : {}) })}`);
    // On the web, only by the person who began it, in their own browser.
    const [pending] = found && (forApp || found.user_id === request.user.id)
      ? await sql<{ user_id: string; verifier: string; data: { address: string; displayName: string; color: string } }[]>`
          DELETE FROM oauth_states WHERE state = ${query.state!} RETURNING user_id, verifier, data`
      : [];
    if (query.error) return back(query.error === 'access_denied' ? 'declined' : 'failed');
    if (!pending || !query.code) return back('failed');
    let tokens: GoogleTokens;
    try {
      tokens = await google.exchange(query.code, pending.verifier);
    } catch (err) {
      request.log.warn({ err: err instanceof GoogleAuthError ? err.code : String(err) }, 'Gmail sign-in failed');
      return back('failed');
    }
    if (!tokens.refreshToken) return back('failed');
    // The person may have chosen another Google account than the address typed: the one signed in to is used.
    const address = tokens.email ?? pending.data.address;
    const chosen = { displayName: pending.data.displayName, color: pending.data.color };
    const kept = { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresIn: tokens.expiresIn };
    if (forApp) return deps.appReturn.park(reply, 'gmail-mail', pending.user_id, forApp, { tokens: kept, address, chosen });
    return back(await connect(request.user.id, kept, address, chosen), address);
  });

  deps.appReturn.on('gmail-mail', async (request, _reply, payload) => {
    const { tokens, address, chosen } = payload as { tokens: { accessToken: string; refreshToken: string; expiresIn: number }; address: string; chosen: { displayName: string; color: string } };
    if (!allows(request.user.permissions, 'accounts', 'edit')) return 'failed';
    return connect(request.user.id, tokens, address, chosen);
  });
}
