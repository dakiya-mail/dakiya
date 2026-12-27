import { isAdministrative, type Passkey, type User } from '@dakiya/shared';
import { justConfirmed } from './auth.js';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { fail, parseBody } from './auth.js';
import type { Config } from './config.js';
import type { Sql } from './db.js';
import { securityEvent } from './security.js';
import { oneAtATime } from './limits.js';

/** How long a passkey prompt may stay open. */
const CHALLENGE_MINUTES = 5;

/**
 * Where passkeys belong: the server's own address, as set in PUBLIC_URL. Never taken from a request, which
 * anyone can address to any name. Without it (a development server) passkeys are not offered.
 */
export function relyingParty(config: Config): { id: string; origin: string } | undefined {
  if (!config.PUBLIC_URL) return undefined;
  const url = new URL(config.PUBLIC_URL);
  return { id: url.hostname, origin: url.origin };
}

const uuidBytes = (id: string) => Uint8Array.from(id.replace(/-/g, '').match(/../g)!.map((pair) => parseInt(pair, 16)));

interface PasskeyRow {
  id: string;
  user_id: string;
  public_key: Buffer;
  counter: string;
  transports: string[];
  name: string;
  created_at: Date;
  last_used_at: Date | null;
}

const toPasskey = (row: PasskeyRow): Passkey => ({
  id: row.id,
  name: row.name,
  createdAt: row.created_at.toISOString(),
  ...(row.last_used_at ? { lastUsedAt: row.last_used_at.toISOString() } : {}),
});

/**
 * Passkeys: adding one while signed in, removing one, and signing in with one instead of a password. A passkey
 * is a key kept on the person's device, unlocked there by a fingerprint, face or PIN; it cannot be phished or
 * reused elsewhere, so signing in with one also counts as two-step sign-in.
 */
export function passkeyRoutes(
  app: FastifyInstance,
  deps: {
    sql: Sql;
    config: Config;
    auth: { onRequest: (request: FastifyRequest, reply: FastifyReply) => Promise<void> };
    limited: object;
    startSession: (request: FastifyRequest, reply: FastifyReply, userId: string, keep?: boolean) => Promise<void>;
    userById: (id: string) => Promise<User>;
  },
): void {
  const { sql, config, auth, limited } = deps;
  const rp = relyingParty(config);
  const unavailable = (reply: FastifyReply) => fail(reply, 404, 'passkeys_unavailable', 'Passkeys need this server to be reached at its own https address.');
  const list = async (userId: string) => (await sql<PasskeyRow[]>`SELECT * FROM passkeys WHERE user_id = ${userId} ORDER BY created_at`).map(toPasskey);

  async function takeChallenge(id: string, purpose: 'register' | 'sign_in', userId?: string): Promise<string | undefined> {
    if (!z.string().uuid().safeParse(id).success) return undefined;
    await sql`DELETE FROM webauthn_challenges WHERE expires_at < now()`;
    // Taken once: a challenge can never be answered twice.
    const [row] = await sql<{ challenge: string; user_id: string | null }[]>`
      DELETE FROM webauthn_challenges WHERE id = ${id} AND purpose = ${purpose} AND expires_at > now() RETURNING challenge, user_id`;
    if (!row || (userId !== undefined && row.user_id !== userId)) return undefined;
    return row.challenge;
  }

  async function keepChallenge(challenge: string, purpose: 'register' | 'sign_in', userId?: string): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO webauthn_challenges (user_id, purpose, challenge, expires_at)
      VALUES (${userId ?? null}, ${purpose}, ${challenge}, now() + make_interval(mins => ${CHALLENGE_MINUTES})) RETURNING id`;
    return row!.id;
  }

  app.get('/api/auth/passkeys/available', async () => ({ available: rp !== undefined }));

  app.get('/api/auth/passkeys', auth, async (request) => ({ passkeys: await list(request.user.id) }));

  /** Begins adding a passkey: what the browser needs to have the device make one. */
  app.post('/api/auth/passkeys/options', { onRequest: [auth.onRequest, justConfirmed(sql)] }, async (request, reply) => {
    if (!rp) return unavailable(reply);
    const existing = await sql<{ id: string; transports: string[] }[]>`SELECT id, transports FROM passkeys WHERE user_id = ${request.user.id}`;
    const options = await generateRegistrationOptions({
      rpName: 'Dakiya',
      rpID: rp.id,
      userName: request.user.email,
      userID: uuidBytes(request.user.id),
      attestationType: 'none',
      // One passkey per device: a device that already has one is not asked again.
      excludeCredentials: existing.map((p) => ({ id: p.id, transports: p.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    });
    return { options, challengeId: await keepChallenge(options.challenge, 'register', request.user.id) };
  });

  /** Finishes adding a passkey, with what the device made. */
  app.post('/api/auth/passkeys', auth, async (request, reply) => {
    if (!rp) return unavailable(reply);
    const body = parseBody(z.object({ challengeId: z.string(), name: z.string().trim().min(1).max(60), response: z.record(z.string(), z.unknown()) }), request.body, reply);
    if (!body) return reply;
    const challenge = await takeChallenge(body.challengeId, 'register', request.user.id);
    if (!challenge) return fail(reply, 400, 'expired', 'That took too long. Try adding the passkey again.');
    const [held] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM passkeys WHERE user_id = ${request.user.id}`;
    if ((held?.count ?? 0) >= 20) return fail(reply, 400, 'limit_reached', 'You can have 20 passkeys at most. Remove one first.');
    let verified;
    try {
      verified = await verifyRegistrationResponse({
        response: body.response as unknown as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.id,
        requireUserVerification: false,
      });
    } catch (err) {
      return fail(reply, 400, 'passkey_refused', 'The passkey could not be added: {reason}.', { reason: err instanceof Error ? err.message : 'it was not accepted' });
    }
    if (!verified.verified) return fail(reply, 400, 'passkey_refused', 'The passkey could not be added.');
    const { credential } = verified.registrationInfo;
    // Counted again as it is kept: two devices finishing at once cannot pass the limit.
    const kept = await oneAtATime(sql, 'passkeys', request.user.id, async (tx) => {
      const [now] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM passkeys WHERE user_id = ${request.user.id}`;
      if ((now?.count ?? 0) >= 20) return false;
      await tx`
        INSERT INTO passkeys (id, user_id, public_key, counter, transports, name)
        VALUES (${credential.id}, ${request.user.id}, ${Buffer.from(credential.publicKey)}, ${credential.counter}, ${credential.transports ?? []}, ${body.name})
        ON CONFLICT (id) DO NOTHING`;
      return true;
    });
    if (!kept) return fail(reply, 400, 'limit_reached', 'You can have 20 passkeys at most. Remove one first.');
    await securityEvent(sql, request.user.id, 'passkey_added', request);
    return reply.code(201).send({ passkeys: await list(request.user.id) });
  });

  app.delete<{ Params: { id: string } }>('/api/auth/passkeys/:id', auth, async (request, reply) => {
    const mine = await list(request.user.id);
    if (!mine.some((p) => p.id === request.params.id)) return fail(reply, 404, 'not_found', 'Passkey not found.');
    // The last way of giving two-step sign-in cannot go while it is required.
    const [policy] = await sql<{ value: unknown }[]>`SELECT value FROM settings WHERE key = 'require_two_step'`;
    const required = policy?.value === 'everyone' || (policy?.value === 'administrators' && isAdministrative(request.user.permissions));
    if (required && mine.length === 1 && !request.user.twoStep) {
      return fail(reply, 409, 'last_two_step', 'Two-step sign-in is required here. Set up an authenticator app or add another passkey before removing this one.');
    }
    await sql`DELETE FROM passkeys WHERE id = ${request.params.id} AND user_id = ${request.user.id}`;
    await securityEvent(sql, request.user.id, 'passkey_removed', request);
    return { passkeys: await list(request.user.id) };
  });

  /** Begins signing in with a passkey: any passkey made for this server may answer. */
  app.post('/api/auth/passkey/options', limited, async (_request, reply) => {
    if (!rp) return unavailable(reply);
    const options = await generateAuthenticationOptions({ rpID: rp.id, userVerification: 'preferred' });
    return { options, challengeId: await keepChallenge(options.challenge, 'sign_in') };
  });

  /** Signs in with a passkey: no password, and no further code, as the device has already checked who is there. */
  app.post('/api/auth/passkey/login', limited, async (request, reply) => {
    if (!rp) return unavailable(reply);
    const body = parseBody(z.object({ challengeId: z.string(), response: z.record(z.string(), z.unknown()), add: z.boolean().optional(), keep: z.boolean().optional() }), request.body, reply);
    if (!body) return reply;
    const response = body.response as unknown as AuthenticationResponseJSON;
    const challenge = await takeChallenge(body.challengeId, 'sign_in');
    const refused = () => fail(reply, 401, 'passkey_refused', 'That passkey was not accepted. Sign in with your password instead.');
    if (!challenge || typeof response.id !== 'string') return refused();
    const [key] = await sql<(PasskeyRow & { disabled: boolean })[]>`
      SELECT p.*, u.disabled FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.id = ${response.id}`;
    if (!key) return refused();
    let verified;
    try {
      verified = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.id,
        credential: { id: key.id, publicKey: new Uint8Array(key.public_key), counter: Number(key.counter), transports: key.transports },
        // On purpose: a passkey that checked no PIN or fingerprint (a security key only touched)
        // still signs in, and still counts as two-step sign-in. Phones and laptops check one anyway.
        requireUserVerification: false,
      });
    } catch {
      return refused();
    }
    if (!verified.verified) return refused();
    if (key.disabled) return fail(reply, 403, 'disabled', 'This user has been disabled. Ask an administrator.');
    await sql`UPDATE passkeys SET counter = ${verified.authenticationInfo.newCounter}, last_used_at = now() WHERE id = ${key.id}`;
    await sql`UPDATE users SET last_sign_in_at = now() WHERE id = ${key.user_id}`;
    await deps.startSession(request, reply, key.user_id, body.keep !== false);
    return { user: await deps.userById(key.user_id) };
  });
}
