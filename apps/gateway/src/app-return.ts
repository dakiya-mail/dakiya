import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { fail, parseBody } from './auth.js';
import type { SecretBox } from './crypto.js';
import type { Sql } from './db.js';

/** The hash of the secret the phone app keeps while a sign-in is out in the browser: SHA-256, base64url, as PKCE's S256. */
export const APP_KEY = /^[A-Za-z0-9_-]{43}$/;
/** Where the phone app is sent back to: its own address, which only it opens. */
export const APP_RETURN = 'email.dakiya.android:/return';

const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

/** Finishes a sign-in the app began, as the person signed in on it; says how it went ("connected", "refused"…). */
export type AppCompleter = (request: FastifyRequest, reply: FastifyReply, payload: Record<string, unknown>) => Promise<string>;

/**
 * Sign-ins the phone app sends out to the browser (Yahoo or Gmail mail, Google's address books and calendars) come
 * back to the app, not to a page of Dakiya's: the phone's browser is not signed in to Dakiya. What the provider
 * gave is kept here a few minutes, sealed with the server's secret, under a ticket; the browser goes back to the app
 * with the ticket; and the app finishes with it, signed in as the person who began, and with the secret it gave only
 * the hash of at the start. So a sign-in begun by someone else and sent to be finished on this phone (to connect
 * their mailbox to this person's Dakiya, or this person's to theirs) finishes nothing.
 */
export function appReturn(app: FastifyInstance, deps: { sql: Sql; secrets: SecretBox; auth: { onRequest: (request: FastifyRequest, reply: FastifyReply) => Promise<void> }; limited: object }) {
  const { sql, secrets } = deps;
  const completers = new Map<string, AppCompleter>();

  const backToApp = (reply: FastifyReply, purpose: string, outcome: string, extra: Record<string, string> = {}) =>
    reply.redirect(`${APP_RETURN}?${new URLSearchParams({ purpose, outcome, ...extra })}`);

  /** Keeps what came back for the app that began it, and sends the browser back to the app with the ticket. */
  async function park(reply: FastifyReply, purpose: string, userId: string, binding: string, payload: Record<string, unknown>) {
    const ticket = randomBytes(24).toString('base64url');
    await sql`
      INSERT INTO oauth_states (state, user_id, verifier, expires_at, purpose, data)
      VALUES (${hash(ticket)}, ${userId}, '', now() + interval '5 minutes', 'app-return', ${sql.json({ purpose, binding, sealed: secrets.seal(JSON.stringify(payload), 'app-return') })})`;
    return backToApp(reply, purpose, 'code', { ticket });
  }

  app.post('/api/app-return/finish', { ...deps.limited, ...deps.auth }, async (request, reply) => {
    const body = parseBody(z.object({ ticket: z.string().max(100), secret: z.string().max(200) }), request.body, reply);
    if (!body) return reply;
    // Taken once, whatever happens next.
    const [pending] = await sql<{ data: { purpose: string; binding: string; sealed: string } }[]>`
      DELETE FROM oauth_states WHERE state = ${hash(body.ticket)} AND purpose = 'app-return' AND user_id = ${request.user.id} AND expires_at > now()
      RETURNING data`;
    const completer = pending ? completers.get(pending.data.purpose) : undefined;
    if (!pending || !completer || hash(body.secret) !== pending.data.binding) return fail(reply, 401, 'expired', 'That sign-in has run out. Start again.');
    const outcome = await completer(request, reply, JSON.parse(secrets.open(pending.data.sealed, 'app-return')) as Record<string, unknown>);
    if (reply.sent) return reply;
    return { outcome };
  });

  return {
    park,
    backToApp,
    /** What finishing a sign-in of this kind does. */
    on(purpose: string, completer: AppCompleter) {
      completers.set(purpose, completer);
    },
  };
}

export type AppReturn = ReturnType<typeof appReturn>;
