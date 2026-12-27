import type { AppPassword } from '@dakiya/shared';
import { justConfirmed } from './auth.js';
import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from './auth.js';
import { hashToken } from './crypto.js';
import type { Sql } from './db.js';
import { securityEvent } from './security.js';
import { oneAtATime } from './limits.js';

const MAX_APP_PASSWORDS = 20;

/** A new app password: sixteen letters in groups of four, easy to type on a phone. Letters only, nothing to mix up. */
export function newAppPassword(): string {
  const letters = 'abcdefghjkmnpqrstuvwxyz';
  // randomInt, not a byte modulo 23, so that every letter is as likely as any other.
  const raw = Array.from({ length: 16 }, () => letters[randomInt(letters.length)]).join('');
  return raw.match(/.{4}/g)!.join('-');
}

/** The hash an app password is kept as. Dashes and case do not matter when it is typed. */
export const appPasswordHash = (password: string) => hashToken(password.replace(/[^a-z]/gi, '').toLowerCase());

/** The user's app passwords: for apps that sign in with a password alone, such as a phone syncing its calendar. */
export function appPasswordRoutes(app: FastifyInstance, deps: { sql: Sql }): void {
  const { sql } = deps;
  const auth = { onRequest: requireUser(sql) };
  const list = async (userId: string): Promise<AppPassword[]> =>
    (
      await sql<{ id: string; name: string; created_at: Date; last_used_at: Date | null }[]>`
        SELECT id, name, created_at, last_used_at FROM app_passwords WHERE user_id = ${userId} ORDER BY created_at`
    ).map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at.toISOString(), ...(row.last_used_at ? { lastUsedAt: row.last_used_at.toISOString() } : {}) }));

  app.get('/api/auth/app-passwords', auth, async (request) => ({ appPasswords: await list(request.user.id) }));

  /** Makes one. The password itself is shown in this answer only, never again. */
  app.post('/api/auth/app-passwords', { onRequest: [auth.onRequest, justConfirmed(sql)] }, async (request, reply) => {
    const body = parseBody(z.object({ name: z.string().trim().min(1).max(60) }), request.body, reply);
    if (!body) return reply;
    const password = newAppPassword();
    const kept = await oneAtATime(sql, 'app_passwords', request.user.id, async (tx) => {
      const [count] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM app_passwords WHERE user_id = ${request.user.id}`;
      if ((count?.n ?? 0) >= MAX_APP_PASSWORDS) return false;
      await tx`INSERT INTO app_passwords (user_id, name, token_hash) VALUES (${request.user.id}, ${body.name}, ${appPasswordHash(password)})`;
      return true;
    });
    if (!kept) return fail(reply, 400, 'limit_reached', 'You can have 20 app passwords. Remove one you no longer use.');
    await securityEvent(sql, request.user.id, 'app_password_added', request);
    return reply.code(201).send({ password, appPasswords: await list(request.user.id) });
  });

  app.delete<{ Params: { id: string } }>('/api/auth/app-passwords/:id', auth, async (request) => {
    if (z.string().uuid().safeParse(request.params.id).success) {
      const gone = await sql`DELETE FROM app_passwords WHERE id = ${request.params.id} AND user_id = ${request.user.id} RETURNING 1`;
      if (gone.length) await securityEvent(sql, request.user.id, 'app_password_removed', request);
    }
    return { appPasswords: await list(request.user.id) };
  });
}
