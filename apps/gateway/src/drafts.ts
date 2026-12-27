import { MAX_ATTACHMENT_BYTES, type CollisionError, type Draft, type DraftAttachment } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from './auth.js';
import type { Sql } from './db.js';
import type { DraftMirror } from './mail/drafts-mirror.js';
import { Outbox, signHere, smimeSignedBody } from './mail/outbox.js';
import type { EventHub } from './watch.js';
import { reaches } from './access.js';
import { collision, describeChanges } from './mail/collision.js';
import { draftPlace, takenOverBy, teamDraftChanged } from './mail/team-drafts.js';

/** Recipients are kept exactly as typed; they are only validated when the message is sent. */
/** The most the attachments of all of one person's drafts may hold together, so that no one fills the database. */
export const PERSON_DRAFT_FILES_BYTES = 500 * 1024 * 1024;
/** The most drafts (messages waiting to be sent among them) one person may keep. */
export const MAX_DRAFTS = 1000;

type NewAttachment = { filename: string; mimeType: string; content: Buffer };

/**
 * Adds files to one of a person's drafts if they fit both the draft's limit and the person's, and answers which
 * limit they would pass otherwise. A person's additions are made one at a time, so that several sent at once cannot
 * each find room that only one of them has.
 */
export async function attachToDraft(sql: Sql, userId: string, draftId: string, files: NewAttachment[]): Promise<DraftAttachment[] | 'not_found' | 'draft_full' | 'person_full'> {
  const adding = files.reduce((sum, f) => sum + f.content.length, 0);
  return sql.begin(async (tx) => {
    await tx`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`;
    const [used] = await tx<{ draft: number; person: number }[]>`
      SELECT coalesce((SELECT sum(size_bytes) FROM draft_attachments WHERE draft_id = d.id), 0)::bigint AS draft,
        (SELECT coalesce(sum(a.size_bytes), 0) FROM draft_attachments a JOIN drafts o ON o.id = a.draft_id WHERE o.user_id = ${userId})::bigint AS person
      FROM drafts d WHERE d.id = ${draftId} AND d.user_id = ${userId}`;
    if (!used) return 'not_found' as const;
    if (Number(used.draft) + adding > MAX_ATTACHMENT_BYTES) return 'draft_full' as const;
    if (Number(used.person) + adding > PERSON_DRAFT_FILES_BYTES) return 'person_full' as const;
    const added: DraftAttachment[] = [];
    for (const file of files) {
      const [row] = await tx<DraftAttachment[]>`
        INSERT INTO draft_attachments (draft_id, filename, mime_type, size_bytes, content)
        VALUES (${draftId}, ${file.filename}, ${file.mimeType}, ${file.content.length}, ${file.content})
        RETURNING id, filename, mime_type AS "mimeType", size_bytes AS size`;
      added.push(row!);
    }
    return added;
  });
}

const line = z.string().max(5000).default('');

/** Picture types a message can show inline. SVG is left out: it can carry scripts. */
const INLINE_PICTURE_TYPES = /^image\/(png|jpe?g|gif|webp)$/i;

const draftBody = z.object({
  identityId: z.string().uuid().optional(),
  to: line,
  cc: line,
  bcc: line,
  subject: z.string().max(998).default(''),
  text: z.string().max(1_000_000).default(''),
  /** The formatted body. It is the writer's own content, stored and sent as written. */
  html: z.string().max(2_000_000).optional(),
  important: z.boolean().default(false),
  inReplyTo: z.string().uuid().optional(),
  followUpDays: z.number().int().min(1).max(60).optional(),
  readReceipt: z.boolean().default(false),
  deliveryReceipt: z.boolean().default(false),
  /** Signing and encrypting chosen for this message; absent, as the sending address is set to. */
  smime: z.object({ sign: z.boolean(), encrypt: z.boolean() }).optional(),
});

interface DraftRow {
  id: string;
  identity_id: string | null;
  to_line: string;
  cc_line: string;
  bcc_line: string;
  subject: string;
  body: string;
  body_html: string | null;
  important: boolean;
  in_reply_to: string | null;
  follow_up_days: number | null;
  read_receipt: boolean;
  delivery_receipt: boolean;
  smime_sign: boolean | null;
  smime_encrypt: boolean | null;
  send_at: Date | null;
  send_error: string | null;
  updated_at: Date;
  attachments: DraftAttachment[];
}

const toDraft = (row: DraftRow): Draft => ({
  id: row.id,
  ...(row.identity_id ? { identityId: row.identity_id } : {}),
  to: row.to_line,
  cc: row.cc_line,
  bcc: row.bcc_line,
  subject: row.subject,
  text: row.body,
  ...(row.body_html ? { html: row.body_html } : {}),
  ...(row.important ? { important: true } : {}),
  ...(row.in_reply_to ? { inReplyTo: row.in_reply_to } : {}),
  ...(row.follow_up_days ? { followUpDays: row.follow_up_days } : {}),
  ...(row.read_receipt ? { readReceipt: true } : {}),
  ...(row.delivery_receipt ? { deliveryReceipt: true } : {}),
  ...(row.smime_sign != null && row.smime_encrypt != null ? { smime: { sign: row.smime_sign, encrypt: row.smime_encrypt } } : {}),
  attachments: row.attachments,
  ...(row.send_at ? { sendAt: row.send_at.toISOString() } : {}),
  ...(row.send_error ? { sendError: row.send_error } : {}),
  updatedAt: row.updated_at.toISOString(),
});

/**
 * Unsent messages, saved as they are written so they survive a closed browser
 * and can be picked up on another device.
 */
export function draftRoutes(app: FastifyInstance, deps: { sql: Sql; events: EventHub; outbox: Pick<Outbox, 'wake' | 'toSignInBrowser' | 'signedContent'>; mirror?: Pick<DraftMirror, 'later' | 'remove'> }): void {
  const { sql, events, outbox, mirror } = deps;
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };
  const validId = (id: string) => z.string().uuid().safeParse(id).success;

  // Attachment listings never include the file contents.
  const attachmentsOf = sql`coalesce((
    SELECT jsonb_agg(jsonb_build_object('id', a.id, 'filename', a.filename, 'mimeType', a.mime_type, 'size', a.size_bytes)
      ORDER BY a.created_at, a.id)
    FROM draft_attachments a WHERE a.draft_id = d.id), '[]'::jsonb) AS attachments`;

  const selectDrafts = (userId: string, draftId?: string) => sql<DraftRow[]>`
    SELECT d.*, ${attachmentsOf} FROM drafts d
    WHERE d.user_id = ${userId} ${draftId ? sql`AND d.id = ${draftId}` : sql``}
    ORDER BY d.updated_at DESC`;

  app.get('/api/drafts', auth, async (request) => ({
    drafts: (await selectDrafts(request.user.id)).map(toDraft),
  }));

  /** Creates or replaces a draft. The id is chosen by the client, so a repeated save cannot create a second copy. */
  // A draft may hold as much as it may send: its text and formatted text are larger together than Fastify's 1 MB.
  app.put<IdParams>('/api/drafts/:id', { ...auth, bodyLimit: 16 * 1024 * 1024 }, async (request, reply) => {
    if (!validId(request.params.id)) return fail(reply, 400, 'invalid_request', 'Invalid draft id.');
    const body = parseBody(draftBody, request.body, reply);
    if (!body) return reply;

    // A message waiting to be sent is frozen: changing it means cancelling the send first.
    const [scheduled] = await sql`SELECT 1 FROM drafts WHERE id = ${request.params.id} AND user_id = ${request.user.id} AND send_at IS NOT NULL`;
    if (scheduled) return fail(reply, 409, 'scheduled', 'This message is scheduled to be sent. Cancel the send to change it.');

    // A draft can only use one of the user's own sending addresses.
    const [identity] = body.identityId
      ? await sql`
          SELECT i.id FROM identities i JOIN accounts a ON a.id = i.account_id
          WHERE i.id = ${body.identityId} AND ${reaches(sql, request.user.id, 'send')}`
      : [];
    const identityId = identity ? body.identityId! : null;

    // A new draft is counted and kept in one locked step, so that drafts started at once cannot pass the limit.
    const saved = await sql.begin(async (tx) => {
      await tx`SELECT 1 FROM users WHERE id = ${request.user.id} FOR UPDATE`;
      const [known] = await tx`SELECT 1 FROM drafts WHERE id = ${request.params.id}`;
      if (!known) {
        const [held] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM drafts WHERE user_id = ${request.user.id}`;
        if (held!.n >= MAX_DRAFTS) return 'full' as const;
      }
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO drafts (id, user_id, identity_id, to_line, cc_line, bcc_line, subject, body, body_html, important, in_reply_to, follow_up_days, read_receipt, delivery_receipt, smime_sign, smime_encrypt)
        VALUES (${request.params.id}, ${request.user.id}, ${identityId}, ${body.to}, ${body.cc}, ${body.bcc},
          ${body.subject}, ${body.text}, ${body.html ?? null}, ${body.important}, ${body.inReplyTo ?? null}, ${body.followUpDays ?? null},
          ${body.readReceipt}, ${body.deliveryReceipt}, ${body.smime?.sign ?? null}, ${body.smime?.encrypt ?? null})
        ON CONFLICT (id) DO UPDATE SET
          identity_id = EXCLUDED.identity_id, to_line = EXCLUDED.to_line, cc_line = EXCLUDED.cc_line,
          bcc_line = EXCLUDED.bcc_line, subject = EXCLUDED.subject, body = EXCLUDED.body, body_html = EXCLUDED.body_html,
          important = EXCLUDED.important, follow_up_days = EXCLUDED.follow_up_days,
          read_receipt = EXCLUDED.read_receipt, delivery_receipt = EXCLUDED.delivery_receipt,
          smime_sign = EXCLUDED.smime_sign, smime_encrypt = EXCLUDED.smime_encrypt,
          in_reply_to = EXCLUDED.in_reply_to, send_error = NULL, updated_at = now(), smime_entity = NULL, smime_signature = NULL
        WHERE drafts.user_id = ${request.user.id}
        RETURNING id`;
      return row;
    });
    if (saved === 'full') return fail(reply, 400, 'limit_reached', 'You can have 1,000 drafts at most. Send or delete some, and try again.');
    if (!saved) {
      // A team reply a teammate took over from its writer: theirs to write now.
      const name = await takenOverBy(sql, request.user.id, request.params.id);
      if (name) return fail(reply, 409, 'taken_over', '{name} took over this reply.', { name });
      // No row means the id belongs to someone else's draft.
      return fail(reply, 404, 'not_found', 'Draft not found.');
    }
    const [row] = await selectDrafts(request.user.id, saved.id);

    mirror?.later(saved.id);
    events.publish(request.user.id, { type: 'drafts' });
    void draftPlace(sql, saved.id).then((place) => teamDraftChanged(sql, events, place));
    return { draft: toDraft(row!) };
  });

  app.delete<IdParams>('/api/drafts/:id', auth, async (request, reply) => {
    if (validId(request.params.id)) {
      const place = await draftPlace(sql, request.params.id);
      const [gone] = await sql<{ mirrored_account_id: string | null }[]>`
        DELETE FROM drafts WHERE id = ${request.params.id} AND user_id = ${request.user.id} RETURNING mirrored_account_id`;
      if (gone) void mirror?.remove(request.params.id, gone.mirrored_account_id);
      events.publish(request.user.id, { type: 'drafts' });
      if (gone) void teamDraftChanged(sql, events, place);
    }
    // Deleting a draft that is already gone is not an error: discard must always succeed.
    return reply.code(204).send();
  });

  /**
   * Sets a time for the draft to be sent by itself. It must be complete enough to send. `inSeconds` is for
   * undo send: the message is held back that long, counted by the server's clock, not the browser's.
   */
  app.post<IdParams>('/api/drafts/:id/schedule', auth, async (request, reply) => {
    const body = parseBody(
      z.union([
        z.object({ sendAt: z.string().datetime(), seen: z.string().datetime().optional(), smimeSigned: smimeSignedBody.optional() }),
        z.object({ inSeconds: z.number().int().min(1).max(60), seen: z.string().datetime().optional(), smimeSigned: smimeSignedBody.optional() }),
      ]),
      request.body,
      reply,
    );
    if (!body) return reply;
    const [draft] = validId(request.params.id) ? await selectDrafts(request.user.id, request.params.id) : [];
    if (!draft) return fail(reply, 404, 'not_found', 'Draft not found.');

    const when = 'inSeconds' in body ? new Date(Date.now() + body.inSeconds * 1000) : new Date(body.sendAt);
    if (when.getTime() <= Date.now()) return fail(reply, 400, 'invalid_request', 'Choose a time in the future.');
    if (when.getTime() > Date.now() + 366 * 86_400_000) return fail(reply, 400, 'invalid_request', 'A message can be scheduled up to a year ahead.');
    const message = Outbox.fromDraft(draft);
    if ('problem' in message) return fail(reply, 400, 'not_ready', message.problem, message.vars);

    // A reply in a team conversation is checked now, and again when it goes, against what its writer last saw.
    const changed = await collision(sql, request.user.id, draft.in_reply_to ?? undefined, body.seen);
    if (changed) return reply.code(409).send({ error: 'conversation_changed', message: describeChanges(changed.changes), ...changed } satisfies CollisionError);

    // Signed with a key kept in a browser: signed there now, as the server cannot sign it when it goes; what was
    // signed, and the signature, wait with it.
    const signed = body.smimeSigned ? outbox.signedContent(request.user.id, body.smimeSigned) : undefined;
    const ask = await outbox.toSignInBrowser(request.user.id, { ...message, ...(signed ? { smimeSignedContent: signed } : {}) });
    if (ask?.signHere) return signHere(reply, ask);
    if (ask) return fail(reply, ask.status, ask.error, ask.message, ask.vars);

    // A reply from a team mailbox may also finish its conversation once it has gone.
    await sql`
      UPDATE drafts SET send_at = ${when}, send_error = NULL, send_claimed_at = NULL, team_seen = ${body.seen ?? null},
        smime_entity = ${signed?.entity ?? null}, smime_signature = ${signed?.signature ?? null}
      WHERE id = ${draft.id}`;
    outbox.wake(when);
    events.publish(request.user.id, { type: 'drafts' });
    void draftPlace(sql, draft.id).then((place) => teamDraftChanged(sql, events, place));
    const [row] = await selectDrafts(request.user.id, draft.id);
    return { draft: toDraft(row!) };
  });

  /** Cancels a scheduled send. The message stays as an ordinary draft. */
  app.delete<IdParams>('/api/drafts/:id/schedule', auth, async (request, reply) => {
    const [draft] = validId(request.params.id) ? await selectDrafts(request.user.id, request.params.id) : [];
    if (!draft) return fail(reply, 404, 'not_found', 'Draft not found.');
    // A message already being sent can no longer be stopped.
    const [cancelled] = await sql`UPDATE drafts SET send_at = NULL, smime_entity = NULL, smime_signature = NULL WHERE id = ${draft.id} AND send_claimed_at IS NULL RETURNING 1`;
    if (!cancelled && draft.send_at) return fail(reply, 409, 'sending', 'This message is being sent right now.');
    events.publish(request.user.id, { type: 'drafts' });
    void draftPlace(sql, draft.id).then((place) => teamDraftChanged(sql, events, place));
    const [row] = await selectDrafts(request.user.id, draft.id);
    return { draft: toDraft(row!) };
  });

  /**
   * Takes over a reply a teammate is writing in a team conversation: it becomes the taker's, to write on and send, and
   * its writer can no longer save or send it. Only for someone who may send from the mailbox, and not while it is set
   * to be sent.
   */
  app.post<IdParams>('/api/drafts/:id/take-over', auth, async (request, reply) => {
    const userId = request.user.id;
    const place = validId(request.params.id) ? await draftPlace(sql, request.params.id) : undefined;
    const [reached] = place ? await sql<{ sends: boolean }[]>`
      SELECT ${reaches(sql, userId, 'send')} AS sends FROM accounts a WHERE a.id = ${place.accountId} AND ${reaches(sql, userId)}` : [];
    // Those who may only read the mailbox see the reply, but cannot take it.
    if (!place || !reached || (place.userId !== userId && !reached.sends)) return fail(reply, 404, 'not_found', 'Draft not found.');
    if (place.userId !== userId) {
      const taken = await sql.begin(async (tx) => {
        await tx`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`;
        const [held] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM drafts WHERE user_id = ${userId}`;
        if (held!.n >= MAX_DRAFTS) return 'full' as const;
        // Its writer may have sent it, or set it to go, a moment ago; what a browser signed was signed by them.
        const [row] = await tx`
          UPDATE drafts SET user_id = ${userId}, updated_at = now(), team_seen = NULL, smime_entity = NULL, smime_signature = NULL
          WHERE id = ${request.params.id} AND user_id = ${place.userId} AND send_at IS NULL RETURNING id`;
        return row ? ('taken' as const) : ('scheduled' as const);
      });
      if (taken === 'full') return fail(reply, 400, 'limit_reached', 'You can have 1,000 drafts at most. Send or delete some, and try again.');
      if (taken === 'scheduled') return fail(reply, 409, 'scheduled', 'This reply is set to be sent, so it cannot be taken over.');
      for (const person of [userId, place.userId]) events.publish(person, { type: 'drafts' });
      void teamDraftChanged(sql, events, place);
    }
    const [row] = await selectDrafts(userId, request.params.id);
    return { draft: toDraft(row!) };
  });

  // Files arrive as the raw request body, with their name and type in the query string.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  const uploadQuery = z.object({
    filename: z
      .string()
      .max(255)
      // A name is a label only: no folders, no control characters.
      .transform((name) => name.replace(/[\\/\u0000-\u001f\u007f]/g, '_').trim() || 'attachment'),
    type: z
      .string()
      .regex(/^[\w.+-]+\/[\w.+-]+$/)
      .catch('application/octet-stream'),
  });

  app.post<IdParams>(
    '/api/drafts/:id/attachments',
    { ...auth, bodyLimit: MAX_ATTACHMENT_BYTES + 1024 },
    async (request, reply) => {
      const query = uploadQuery.safeParse(request.query);
      const content = request.body;
      if (!validId(request.params.id) || !query.success || !Buffer.isBuffer(content)) {
        return fail(reply, 400, 'invalid_request', 'Send the file as the request body with a filename.');
      }
      if (content.length === 0) return fail(reply, 400, 'empty_file', 'This file is empty.');

      const added = await attachToDraft(sql, request.user.id, request.params.id, [{ filename: query.data.filename, mimeType: query.data.type, content }]);
      if (added === 'not_found') return fail(reply, 404, 'not_found', 'Draft not found.');
      if (added === 'draft_full') return fail(reply, 413, 'too_large', 'Attachments on one message can total 25 MB at most.');
      if (added === 'person_full') return fail(reply, 413, 'drafts_full', 'Your drafts already hold as many attachments as they can. Send or delete some drafts with files, and try again.');
      const row = added[0];
      await sql`UPDATE drafts SET updated_at = now(), smime_entity = NULL, smime_signature = NULL WHERE id = ${request.params.id}`;
      mirror?.later(request.params.id);
      events.publish(request.user.id, { type: 'drafts' });
      return reply.code(201).send({ attachment: row });
    },
  );

  /**
   * A picture attached to a draft, for showing inside the message while it is written.
   * Only real picture types are served, and never as anything but a picture.
   */
  app.get<{ Params: { id: string; attachmentId: string } }>('/api/drafts/:id/attachments/:attachmentId', auth, async (request, reply) => {
    const { id, attachmentId } = request.params;
    const [file] =
      validId(id) && validId(attachmentId)
        ? await sql<{ mime_type: string; content: Buffer }[]>`
            SELECT a.mime_type, a.content FROM draft_attachments a JOIN drafts d ON d.id = a.draft_id
            WHERE a.id = ${attachmentId} AND d.id = ${id} AND d.user_id = ${request.user.id}`
        : [];
    if (!file || !INLINE_PICTURE_TYPES.test(file.mime_type)) return fail(reply, 404, 'not_found', 'Picture not found.');
    return reply
      .header('content-type', file.mime_type.toLowerCase())
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, max-age=3600')
      .send(file.content);
  });

  app.delete<{ Params: { id: string; attachmentId: string } }>('/api/drafts/:id/attachments/:attachmentId', auth, async (request, reply) => {
    const { id, attachmentId } = request.params;
    if (validId(id) && validId(attachmentId)) {
      await sql`
        DELETE FROM draft_attachments a USING drafts d
        WHERE a.id = ${attachmentId} AND a.draft_id = d.id AND d.id = ${id} AND d.user_id = ${request.user.id}`;
      // What a browser signed was the message with it.
      await sql`UPDATE drafts SET smime_entity = NULL, smime_signature = NULL WHERE id = ${id} AND user_id = ${request.user.id}`;
      mirror?.later(id);
      events.publish(request.user.id, { type: 'drafts' });
    }
    return reply.code(204).send();
  });
}
