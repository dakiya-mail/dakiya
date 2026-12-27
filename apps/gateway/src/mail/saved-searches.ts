import type { SavedSearch } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from '../auth.js';
import type { Sql } from '../db.js';
import { oneAtATime } from '../limits.js';

/** At most this many searches are kept per person; the sidebar is not the place for hundreds. */
const MAX_SAVED = 50;

/** Searches a person keeps to run again. Each is the search text itself, so it can still be changed in the box. */
export function savedSearchRoutes(app: FastifyInstance, deps: { sql: Sql }): void {
  const { sql } = deps;
  const auth = { onRequest: requireUser(sql) };
  const list = async (userId: string): Promise<SavedSearch[]> =>
    (await sql<SavedSearch[]>`SELECT id, name, query FROM saved_searches WHERE user_id = ${userId} ORDER BY lower(name), created_at`).map((row) => ({ ...row }));

  app.get('/api/saved-searches', auth, async (request) => ({ searches: await list(request.user.id) }));

  app.post('/api/saved-searches', auth, async (request, reply) => {
    const body = parseBody(z.object({ name: z.string().trim().min(1).max(80), query: z.string().trim().min(1).max(500) }), request.body, reply);
    if (!body) return reply;
    const kept = await oneAtATime(sql, 'saved_searches', request.user.id, async (tx) => {
      const [{ count } = { count: 0 }] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM saved_searches WHERE user_id = ${request.user.id}`;
      if (count >= MAX_SAVED) return false;
      await tx`INSERT INTO saved_searches (user_id, name, query) VALUES (${request.user.id}, ${body.name}, ${body.query})`;
      return true;
    });
    if (!kept) return fail(reply, 400, 'too_many', 'You can keep 50 searches. Remove one first.');
    return reply.code(201).send({ searches: await list(request.user.id) });
  });

  app.delete<{ Params: { id: string } }>('/api/saved-searches/:id', auth, async (request, reply) => {
    if (z.string().uuid().safeParse(request.params.id).success) {
      await sql`DELETE FROM saved_searches WHERE id = ${request.params.id} AND user_id = ${request.user.id}`;
    }
    return reply.send({ searches: await list(request.user.id) });
  });
}
