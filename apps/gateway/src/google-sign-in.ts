import { createHash, randomBytes } from 'node:crypto';
import { justConfirmed } from './auth.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { fail, loadUser, parseBody } from './auth.js';
import type { Config } from './config.js';
import type { SecretBox } from './crypto.js';
import type { Sql } from './db.js';
import { securityEvent } from './security.js';

const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
/** Where Google sends the browser back: the one address registered with Google, shared with calendars and contacts. */
export const GOOGLE_CALLBACK = '/api/contact-sources/google/callback';
/** A sign-in's state starts with this, so that shared address knows to pass it on here. */
export const SIGN_IN_STATE = 'signin.';
/** Ties a sign-in to the browser that started it, so no one can finish theirs in someone else's browser. */
const BINDING_COOKIE = 'dakiya_google';
const BINDING_PATH = '/api/auth/google';
/**
 * Where the phone app is sent back to: its own address, which only it opens. The app holds a secret of its own and gives
 * only its hash at the start, as PKCE does, so a sign-in passed back there is finished only by the app that began it.
 */
export const APP_RETURN = 'email.dakiya.android:/google';
const APP_KEY = /^[A-Za-z0-9_-]{43}$/;

/** The Google client an administrator set up, when it can be used: it needs the server's own https address. */
export async function googleClient(
  sql: Sql,
  secrets: SecretBox,
  config: Pick<Config, 'PUBLIC_URL' | 'ALLOW_INSECURE_MAIL'>,
): Promise<{ clientId: string; clientSecret: string; redirect: string } | undefined> {
  const [row] = await sql<{ value: { clientId: string; secret: string } }[]>`SELECT value FROM settings WHERE key = 'google'`;
  const base = config.PUBLIC_URL?.replace(/\/+$/, '');
  if (!row || !base || !(base.startsWith('https://') || config.ALLOW_INSECURE_MAIL)) return undefined;
  return { clientId: row.value.clientId, clientSecret: secrets.open(row.value.secret, 'google'), redirect: `${base}${GOOGLE_CALLBACK}` };
}

interface IdClaims {
  iss?: string;
  aud?: string;
  sub?: string;
  email?: string;
  email_verified?: boolean;
  exp?: number;
  nonce?: string;
}

/**
 * Signing in to Dakiya with Google. A person links their Google account first, under Security, signed in as
 * themselves; after that, Google can stand in for their password. No one is made a Dakiya user by signing in with
 * Google, and the match is by Google's own id for the account, not its address. Two-step sign-in still asks for its
 * code afterwards, as it would after a password.
 */
export function googleSignInRoutes(
  app: FastifyInstance,
  deps: {
    sql: Sql;
    config: Config;
    secrets: SecretBox;
    auth: { onRequest: (request: FastifyRequest, reply: FastifyReply) => Promise<void> };
    limited: object;
    startSession: (request: FastifyRequest, reply: FastifyReply, userId: string, keep?: boolean) => Promise<void>;
    secondStep: (request: FastifyRequest, reply: FastifyReply, row: { id: string; totp_enabled: boolean }, code: string | undefined, remember: boolean | undefined) => Promise<boolean>;
    fetch?: typeof fetch;
  },
): void {
  const { sql, config, secrets, auth, limited } = deps;
  const doFetch = deps.fetch ?? fetch;
  const client = () => googleClient(sql, secrets, config);
  const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

  /** Where to send the browser: to sign in (no one signed in yet), or to link Google to the person signed in. */
  async function begin(request: FastifyRequest, reply: FastifyReply, userId: string | null, add = false, app?: string, keep = true) {
    const google = await client();
    if (!google) return fail(reply, 409, 'google_off', 'Signing in with Google is not set up on this server.');
    const state = SIGN_IN_STATE + randomBytes(24).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const nonce = randomBytes(16).toString('base64url');
    const binding = randomBytes(24).toString('base64url');
    await sql`DELETE FROM oauth_states WHERE expires_at < now()`;
    await sql`
      INSERT INTO oauth_states (state, user_id, verifier, expires_at, purpose, data)
      VALUES (${state}, ${userId}, ${verifier}, now() + interval '10 minutes', ${userId ? 'google-link' : 'google-sign-in'}, ${sql.json(app ? { nonce, binding: app, app: true, add, keep } : { nonce, binding: hash(binding), add, keep })})`;
    if (!app) reply.setCookie(BINDING_COOKIE, binding, { path: BINDING_PATH, httpOnly: true, sameSite: 'lax', secure: config.COOKIE_SECURE, maxAge: 600 });
    const params = new URLSearchParams({
      client_id: google.clientId,
      redirect_uri: google.redirect,
      response_type: 'code',
      scope: 'openid email',
      prompt: 'select_account',
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    return { url: `${AUTHORIZE}?${params}` };
  }

  // Adding keeps whoever else is signed in in this browser. The phone app gives the hash of its secret instead.
  app.post('/api/auth/google/start', limited, async (request, reply) => {
    const body = parseBody(z.object({ add: z.boolean().optional(), app: z.string().regex(APP_KEY).optional(), keep: z.boolean().optional() }), request.body ?? {}, reply);
    if (!body) return reply;
    return begin(request, reply, null, body.add === true, body.app, body.keep !== false);
  });
  app.post('/api/auth/google/link', { onRequest: [auth.onRequest, justConfirmed(sql)] }, async (request, reply) => {
    const body = parseBody(z.object({ app: z.string().regex(APP_KEY).optional() }), request.body ?? {}, reply);
    if (!body) return reply;
    return begin(request, reply, request.user.id, false, body.app);
  });

  app.delete('/api/auth/google', auth, async (request) => {
    const removed = await sql`UPDATE users SET google_sub = NULL, google_email = NULL WHERE id = ${request.user.id} AND google_sub IS NOT NULL RETURNING id`;
    if (removed.length > 0) await securityEvent(sql, request.user.id, 'google_removed', request);
    return { user: await loadUser(sql, request.user.id) };
  });

  /** Who Google says signed in, from the token its own server hands over for the code. */
  async function claimsFor(code: string, verifier: string, nonce: string): Promise<{ sub: string; email: string } | undefined> {
    const google = await client();
    if (!google) return undefined;
    let data: { id_token?: string };
    try {
      const response = await doFetch(TOKEN, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: google.clientId, client_secret: google.clientSecret, redirect_uri: google.redirect, grant_type: 'authorization_code', code_verifier: verifier }).toString(),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) return undefined;
      data = (await response.json()) as { id_token?: string };
    } catch {
      return undefined;
    }
    // Straight from Google's token address over TLS, with this server's secret, so its signature needs no second
    // check (OpenID Connect Core 3.1.3.7); what it says is still checked: for this client, fresh, this sign-in's own.
    let claims: IdClaims;
    try {
      claims = JSON.parse(Buffer.from(data.id_token!.split('.')[1]!, 'base64url').toString('utf8')) as IdClaims;
    } catch {
      return undefined;
    }
    const issuer = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
    if (!issuer || claims.aud !== google.clientId || !claims.sub || !claims.email || claims.email_verified === false) return undefined;
    if (!claims.exp || claims.exp * 1000 < Date.now() || claims.nonce !== nonce) return undefined;
    return { sub: claims.sub, email: claims.email.toLowerCase() };
  }

  /**
   * Where the shared Google address passes a sign-in on to. Linking goes back to Dakiya to say how it went; signing in either opens
   * Dakiya, or, with two-step sign-in on, goes back to the sign-in page to ask for the code.
   */
  app.get('/api/auth/google/return', async (request, reply) => {
    const query = request.query as { code?: string; state?: string; error?: string };
    const binding = request.cookies[BINDING_COOKIE];
    reply.clearCookie(BINDING_COOKIE, { path: BINDING_PATH });
    const [pending] = query.state
      ? await sql<{ user_id: string | null; verifier: string; purpose: string; data: { nonce: string; binding: string; add?: boolean; app?: boolean; keep?: boolean } }[]>`
          DELETE FROM oauth_states WHERE state = ${query.state} AND purpose IN ('google-sign-in', 'google-link') AND expires_at > now()
          RETURNING user_id, verifier, purpose, data`
      : [];
    const linking = pending?.purpose === 'google-link';
    const forApp = pending?.data.app === true;
    const back = (outcome: string, extra: Record<string, string> = {}) =>
      reply.redirect(forApp ? `${APP_RETURN}?${new URLSearchParams({ outcome, ...(linking ? { purpose: 'link' } : {}), ...extra })}` : `/?${new URLSearchParams({ [linking ? 'google-link' : 'google']: outcome, ...extra })}`);
    if (query.error) return back(query.error === 'access_denied' ? 'declined' : 'failed');
    // The phone app's secret stays on the phone: it is checked when the app finishes, not here, in the browser.
    if (!pending || !query.code || (!forApp && (!binding || hash(binding) !== pending.data.binding))) return back('failed');
    const who = await claimsFor(query.code, pending.verifier, pending.data.nonce);
    if (!who) return back('failed');

    if (linking) {
      const [other] = await sql<{ id: string }[]>`SELECT id FROM users WHERE google_sub = ${who.sub} AND id <> ${pending.user_id}`;
      if (other) return back('taken');
      if (forApp) {
        // Linked only once the app that began it says so, with its secret: a link begun by someone else, and sent to
        // be finished here, would otherwise tie this Google account to their Dakiya login.
        const ticket = randomBytes(24).toString('base64url');
        await sql`
          INSERT INTO oauth_states (state, user_id, verifier, expires_at, purpose, data)
          VALUES (${hash(ticket)}, ${pending.user_id}, '', now() + interval '5 minutes', 'google-link-code', ${sql.json({ binding: pending.data.binding, sub: who.sub, email: who.email })})`;
        return back('code', { ticket });
      }
      await sql`UPDATE users SET google_sub = ${who.sub}, google_email = ${who.email} WHERE id = ${pending.user_id}`;
      await securityEvent(sql, pending.user_id!, 'google_linked', request);
      return back('linked');
    }

    const [row] = await sql<{ id: string; disabled: boolean; totp_enabled: boolean }[]>`SELECT id, disabled, totp_enabled FROM users WHERE google_sub = ${who.sub}`;
    if (!row) return back('unknown', { email: who.email });
    if (row.disabled) return back('disabled');
    // Kept the Google address up to date, as shown under Security.
    await sql`UPDATE users SET google_email = ${who.email} WHERE id = ${row.id}`;
    if (forApp) {
      // The app finishes it itself, with its secret, and gets the session in its own cookie jar, not the browser's.
      const ticket = randomBytes(24).toString('base64url');
      await sql`
        INSERT INTO oauth_states (state, user_id, verifier, expires_at, purpose, data)
        VALUES (${hash(ticket)}, ${row.id}, '', now() + interval '5 minutes', 'google-code', ${sql.json({ binding: pending.data.binding, app: true, add: pending.data.add === true, keep: pending.data.keep !== false })})`;
      return back('code', { ticket });
    }
    if (row.totp_enabled) {
      // The code is asked for on the sign-in page; this ticket, for this browser, says Google already answered.
      const ticket = randomBytes(24).toString('base64url');
      const ticketBinding = randomBytes(24).toString('base64url');
      await sql`
        INSERT INTO oauth_states (state, user_id, verifier, expires_at, purpose, data)
        VALUES (${hash(ticket)}, ${row.id}, '', now() + interval '5 minutes', 'google-code', ${sql.json({ binding: hash(ticketBinding), add: pending.data.add === true, keep: pending.data.keep !== false })})`;
      reply.setCookie(BINDING_COOKIE, ticketBinding, { path: BINDING_PATH, httpOnly: true, sameSite: 'strict', secure: config.COOKIE_SECURE, maxAge: 300 });
      // A browser trusted after an earlier code is let in straight away by the sign-in page's first try.
      return back('code', { ticket });
    }
    await sql`UPDATE users SET last_sign_in_at = now() WHERE id = ${row.id}`;
    await deps.startSession(request, reply, row.id, pending.data.keep !== false);
    // The tab opens as the one just signed in: others this browser holds stay signed in beside them.
    return reply.redirect(`/?${new URLSearchParams({ as: row.id })}`);
  });

  /** The phone app finishing a link it began: the ticket Google's return gave, and the app's secret. */
  app.post('/api/auth/google/link/finish', { ...limited, ...auth }, async (request, reply) => {
    const body = parseBody(z.object({ ticket: z.string().max(100), secret: z.string().max(200) }), request.body, reply);
    if (!body) return reply;
    const [pending] = await sql<{ user_id: string; data: { binding: string; sub: string; email: string } }[]>`
      DELETE FROM oauth_states WHERE state = ${hash(body.ticket)} AND purpose = 'google-link-code' AND expires_at > now() AND user_id = ${request.user.id}
      RETURNING user_id, data`;
    if (!pending || hash(body.secret) !== pending.data.binding) return fail(reply, 401, 'google_expired', 'That sign-in with Google has run out. Start again.');
    const [other] = await sql<{ id: string }[]>`SELECT id FROM users WHERE google_sub = ${pending.data.sub} AND id <> ${request.user.id}`;
    if (other) return fail(reply, 409, 'taken', 'That Google account is already linked to another Dakiya user.');
    await sql`UPDATE users SET google_sub = ${pending.data.sub}, google_email = ${pending.data.email} WHERE id = ${request.user.id}`;
    await securityEvent(sql, request.user.id, 'google_linked', request);
    return { user: await loadUser(sql, request.user.id) };
  });

  /** After Google, the two-step code: or nothing, for a browser trusted after an earlier code. */
  app.post('/api/auth/google/finish', limited, async (request, reply) => {
    const body = parseBody(z.object({ ticket: z.string().max(100), code: z.string().trim().max(40).optional(), remember: z.boolean().optional(), secret: z.string().max(200).optional() }), request.body, reply);
    if (!body) return reply;
    const [pending] = await sql<{ user_id: string; data: { binding: string; add?: boolean; app?: boolean; keep?: boolean } }[]>`
      SELECT user_id, data FROM oauth_states WHERE state = ${hash(body.ticket)} AND purpose = 'google-code' AND expires_at > now()`;
    // A browser shows its cookie; the phone app, the secret it gave the hash of at the start.
    const binding = pending?.data.app ? body.secret : request.cookies[BINDING_COOKIE];
    if (!pending || !binding || hash(binding) !== pending.data.binding) {
      return fail(reply, 401, 'google_expired', 'That sign-in with Google has run out. Start again.');
    }
    const [row] = await sql<{ id: string; disabled: boolean; totp_enabled: boolean }[]>`SELECT id, disabled, totp_enabled FROM users WHERE id = ${pending.user_id}`;
    if (!row || row.disabled) return fail(reply, 403, 'disabled', 'This user has been disabled. Ask an administrator.');
    if (!(await deps.secondStep(request, reply, row, body.code, body.remember))) return reply;
    await sql`DELETE FROM oauth_states WHERE state = ${hash(body.ticket)}`;
    reply.clearCookie(BINDING_COOKIE, { path: BINDING_PATH });
    await sql`UPDATE users SET last_sign_in_at = now() WHERE id = ${row.id}`;
    await deps.startSession(request, reply, row.id, pending.data.keep !== false);
    return { user: await loadUser(sql, row.id) };
  });
}
