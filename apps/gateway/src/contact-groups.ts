import type { ContactGroup } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from './auth.js';
import type { Sql } from './db.js';
import { oneAtATime } from './limits.js';

/** At most this many groups per person, and this many people in a group. */
const MAX_GROUPS = 200;
const MAX_MEMBERS = 1000;

/**
 * Contact groups: named sets of contacts, each person's own, to write to all at once. A group may hold the
 * person's own contacts and ones from shared address books they have; one they can no longer see is left out.
 */
export function contactGroupRoutes(app: FastifyInstance, deps: { sql: Sql }): void {
  const { sql } = deps;
  const auth = { onRequest: requireUser(sql) };
  const validId = (id: string) => z.string().uuid().safeParse(id).success;
  const name = z.object({ name: z.string().trim().min(1).max(80) });
  const sees = (userId: string) =>
    sql`(c.user_id = ${userId} OR c.book_id IN (SELECT book_id FROM address_book_access WHERE user_id = ${userId}))`;

  const list = async (userId: string): Promise<ContactGroup[]> => {
    const rows = await sql<{ id: string; name: string; contact_ids: string[] | null }[]>`
      SELECT g.id, g.name,
        (SELECT array_agg(m.contact_id ORDER BY m.contact_id) FROM contact_group_members m JOIN contacts c ON c.id = m.contact_id
         WHERE m.group_id = g.id AND ${sees(userId)}) AS contact_ids
      FROM contact_groups g WHERE g.user_id = ${userId} ORDER BY lower(g.name)`;
    return rows.map((row) => ({ id: row.id, name: row.name, contactIds: row.contact_ids ?? [] }));
  };
  const taken = (reply: Parameters<typeof fail>[0]) => fail(reply, 409, 'exists', 'You already have a group with that name.');
  const isDuplicate = (err: unknown) => (err as { code?: string }).code === '23505';

  app.get('/api/contact-groups', auth, async (request) => ({ groups: await list(request.user.id) }));

  app.post('/api/contact-groups', auth, async (request, reply) => {
    const body = parseBody(name.extend({ contactIds: z.array(z.string().uuid()).max(MAX_MEMBERS).default([]) }), request.body, reply);
    if (!body) return reply;
    try {
      const group = await oneAtATime(sql, 'contact_groups', request.user.id, async (tx) => {
        const [count] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM contact_groups WHERE user_id = ${request.user.id}`;
        if ((count?.n ?? 0) >= MAX_GROUPS) return undefined;
        return (await tx<{ id: string }[]>`INSERT INTO contact_groups (user_id, name) VALUES (${request.user.id}, ${body.name}) RETURNING id`)[0];
      });
      if (!group) return fail(reply, 400, 'limit_reached', 'You can have 200 groups at most.');
      if (body.contactIds.length) await setMembers(request.user.id, group.id, body.contactIds);
    } catch (err) {
      if (isDuplicate(err)) return taken(reply);
      throw err;
    }
    return reply.code(201).send({ groups: await list(request.user.id) });
  });

  /** Sets who is in a group: the contacts given, of those the person can see. */
  async function setMembers(userId: string, groupId: string, contactIds: string[]): Promise<void> {
    await sql.begin(async (tx) => {
      await tx`DELETE FROM contact_group_members WHERE group_id = ${groupId}`;
      if (contactIds.length === 0) return;
      await tx`
        INSERT INTO contact_group_members (group_id, contact_id)
        SELECT ${groupId}, c.id FROM contacts c WHERE c.id IN ${tx(contactIds)} AND ${sees(userId)}
        ON CONFLICT DO NOTHING`;
    });
  }

  app.put<{ Params: { id: string } }>('/api/contact-groups/:id', auth, async (request, reply) => {
    const body = parseBody(
      z.object({ name: z.string().trim().min(1).max(80).optional(), contactIds: z.array(z.string().uuid()).max(MAX_MEMBERS).optional() }),
      request.body,
      reply,
    );
    if (!body) return reply;
    const [group] = validId(request.params.id)
      ? await sql<{ id: string }[]>`SELECT id FROM contact_groups WHERE id = ${request.params.id} AND user_id = ${request.user.id}`
      : [];
    if (!group) return fail(reply, 404, 'not_found', 'Group not found.');
    try {
      if (body.name !== undefined) await sql`UPDATE contact_groups SET name = ${body.name}, updated_at = now() WHERE id = ${group.id}`;
    } catch (err) {
      if (isDuplicate(err)) return taken(reply);
      throw err;
    }
    if (body.contactIds !== undefined) {
      await setMembers(request.user.id, group.id, body.contactIds);
      await sql`UPDATE contact_groups SET updated_at = now() WHERE id = ${group.id}`;
    }
    return { groups: await list(request.user.id) };
  });

  app.delete<{ Params: { id: string } }>('/api/contact-groups/:id', auth, async (request) => {
    if (validId(request.params.id)) await sql`DELETE FROM contact_groups WHERE id = ${request.params.id} AND user_id = ${request.user.id}`;
    return { groups: await list(request.user.id) };
  });
}
