import type { Template } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from './auth.js';
import type { Sql } from './db.js';
import { oneAtATime } from './limits.js';

const templateBody = z.object({
  name: z.string().trim().min(1).max(80),
  subject: z.string().max(998).regex(/^[^\r\n]*$/).default(''),
  text: z.string().max(200_000).default(''),
  /** The writer's own content, stored and later placed in their own message as written. */
  html: z.string().max(400_000).default(''),
});
const MAX_TEMPLATES = 200;

interface TemplateRow {
  id: string;
  name: string;
  subject: string;
  body: string;
  body_html: string;
}

const toTemplate = (row: TemplateRow): Template => ({ id: row.id, name: row.name, subject: row.subject, text: row.body, html: row.body_html });

/** Messages the user writes often, saved once and dropped into a new message when needed. */
export function templateRoutes(app: FastifyInstance, { sql }: { sql: Sql }): void {
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };
  const validId = (id: string) => z.string().uuid().safeParse(id).success;
  const notFound = (reply: Parameters<typeof fail>[0]) => fail(reply, 404, 'not_found', 'Template not found.');

  app.get('/api/templates', auth, async (request) => {
    const rows = await sql<TemplateRow[]>`SELECT * FROM templates WHERE user_id = ${request.user.id} ORDER BY lower(name), created_at`;
    return { templates: rows.map(toTemplate) };
  });

  app.post('/api/templates', auth, async (request, reply) => {
    const body = parseBody(templateBody, request.body, reply);
    if (!body) return reply;
    const row = await oneAtATime(sql, 'templates', request.user.id, async (tx) => {
      const [total] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM templates WHERE user_id = ${request.user.id}`;
      if ((total?.count ?? 0) >= MAX_TEMPLATES) return undefined;
      const [made] = await tx<TemplateRow[]>`
        INSERT INTO templates (user_id, name, subject, body, body_html)
        VALUES (${request.user.id}, ${body.name}, ${body.subject}, ${body.text}, ${body.html})
        RETURNING *`;
      return made;
    });
    if (!row) return fail(reply, 400, 'limit_reached', 'You can keep 200 templates at most.');
    return reply.code(201).send({ template: toTemplate(row) });
  });

  app.put<IdParams>('/api/templates/:id', auth, async (request, reply) => {
    if (!validId(request.params.id)) return notFound(reply);
    const body = parseBody(templateBody, request.body, reply);
    if (!body) return reply;
    const [row] = await sql<TemplateRow[]>`
      UPDATE templates SET name = ${body.name}, subject = ${body.subject}, body = ${body.text}, body_html = ${body.html}, updated_at = now()
      WHERE id = ${request.params.id} AND user_id = ${request.user.id}
      RETURNING *`;
    if (!row) return notFound(reply);
    return { template: toTemplate(row) };
  });

  app.delete<IdParams>('/api/templates/:id', auth, async (request, reply) => {
    if (!validId(request.params.id)) return notFound(reply);
    const removed = await sql`DELETE FROM templates WHERE id = ${request.params.id} AND user_id = ${request.user.id} RETURNING id`;
    if (removed.length === 0) return notFound(reply);
    return reply.code(204).send();
  });
}
