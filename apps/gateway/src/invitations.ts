import { allows, FOLDER_COLORS, MAX_EVENT_ATTACHMENT_BYTES, type AttendeeStatus } from '@dakiya/shared';
import PostalMime from 'postal-mime';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { reaches } from './access.js';
import { fail, parseBody, requireUser } from './auth.js';
import { filled } from './said.js';
import { describeWhen } from './calendar-time.js';
import type { Sql } from './db.js';
import type { MailSession } from './mail/backend.js';
import { buildIcs } from './mail/ics.js';
import { parseMessage } from './mail/message.js';
import type { Outbox } from './mail/outbox.js';
import { mailSendAllowed, SEND_NOT_ALLOWED } from './permissions.js';
import type { SessionPool } from './mail/pool.js';
import { describeError } from './sync.js';

const WORD: Record<Exclude<AttendeeStatus, 'needs-action'>, string> = { accepted: 'Accepted', declined: 'Declined', tentative: 'Maybe' };

export interface InvitationDeps {
  sql: Sql;
  pool: SessionPool;
  outbox: Outbox;
  log?: { warn: (obj: object, msg: string) => void };
}

/**
 * The two halves of answering invitations: sending the user's own answer to
 * an organiser, and reading guests' answers to meetings the user organised.
 */
export class Invitations {
  constructor(private readonly deps: InvitationDeps) {}

  /**
   * Looks at mail that has just arrived for answers to invitations sent from
   * this mailbox, and records what each guest said. Only messages that carry a
   * calendar part are fetched. Never stops mail from syncing.
   */
  async onNewMail(session: MailSession, accountId: string, path: string, messages: { uid: number; calendarPart: boolean }[]): Promise<void> {
    const { sql, log } = this.deps;
    for (const message of messages.filter((m) => m.calendarPart)) {
      try {
        const raw = await session.fetchRaw(path, message.uid);
        const parsed = raw ? await parseMessage(raw) : undefined;
        const invitation = parsed?.invitation;
        if (!invitation || invitation.method !== 'REPLY') continue;
        // An answer about one date of a series says nothing of the rest, and Dakiya keeps only one answer for all of it.
        if (invitation.recurrenceId) continue;
        // An answer names the one guest who is answering.
        const [guest] = invitation.attendees;
        if (!guest || guest.status === 'needs-action') continue;
        // And comes from that guest: every guest has the invitation, so one could otherwise answer for another. Nor
        // is a message believed that the receiving server found not to be from its sender.
        if (parsed.forged || parsed.fromAddress !== guest.email.toLowerCase()) continue;
        // Only a meeting organised from this very mailbox is touched, and only the entry of a guest who was invited.
        await sql`
          UPDATE events e SET attendees = (
            SELECT jsonb_agg(CASE WHEN a->>'email' = ${guest.email} THEN a || ${sql.json({ status: guest.status })} ELSE a END)
            FROM jsonb_array_elements(e.attendees) a)
          WHERE e.uid = ${invitation.uid} AND e.organizer IS NULL
            AND e.identity_id IN (SELECT id FROM identities WHERE account_id = ${accountId})
            AND e.attendees @> ${sql.json([{ email: guest.email }])}`;
      } catch (err) {
        log?.warn({ accountId, err: describeError(err) }, 'an answer to an invitation could not be read');
      }
    }
  }
}

/** What an answer to an invitation needs to say which event it is about. */
export interface Answered {
  uid: string;
  sequence: number;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  location?: string | undefined;
  organizer: string;
}

/** Sends the organiser the user's answer as a calendar REPLY, from one of their addresses. */
export async function sendAnswer(
  sql: Sql,
  outbox: Outbox,
  userId: string,
  me: { id: string; address: string; display_name: string },
  event: Answered,
  response: Exclude<AttendeeStatus, 'needs-action'>,
): Promise<{ ok: true } | { ok: false; status: number; error: string; message: string; vars?: Record<string, string> }> {
  const [zone] = await sql<{ time_zone: string }[]>`SELECT time_zone FROM users WHERE id = ${userId}`;
  const sent = await outbox.deliver(userId, {
    unattended: true,
    identityId: me.id,
    to: [event.organizer],
    cc: [],
    bcc: [],
    subject: `${WORD[response]}: ${event.title}`,
    text: `${me.display_name || me.address} has ${response === 'tentative' ? 'answered maybe to' : response} this invitation.\n\n${event.title}\nWhen: ${describeWhen(event.start, event.end, event.allDay, zone?.time_zone ?? 'UTC')}\n`,
    calendar: {
      method: 'REPLY',
      content: buildIcs({
        method: 'REPLY',
        uid: event.uid,
        sequence: event.sequence,
        title: event.title,
        start: event.start,
        end: event.end,
        allDay: event.allDay,
        ...(event.location ? { location: event.location } : {}),
        organizer: { email: event.organizer },
        attendees: [{ email: me.address.toLowerCase(), ...(me.display_name ? { name: me.display_name } : {}), status: response }],
      }),
    },
  });
  return sent.ok ? { ok: true } : { ok: false, status: sent.status, error: sent.error, message: sent.message, ...(sent.vars ? { vars: sent.vars } : {}) };
}

export function invitationRoutes(app: FastifyInstance, { sql, pool, outbox }: InvitationDeps): void {
  const auth = { onRequest: requireUser(sql) };

  /**
   * Answers the invitation in a message: tells the organiser, and puts the
   * event in the user's calendar (or, when declining, takes it out).
   */
  app.post<{ Params: { id: string } }>('/api/emails/:id/invitation', auth, async (request, reply) => {
    const body = parseBody(z.object({ response: z.enum(['accepted', 'declined', 'tentative']) }), request.body, reply);
    if (!body) return reply;
    // The answer goes to the organiser by mail: sending, which a role allows apart.
    if (!mailSendAllowed(request.user.permissions)) return fail(reply, 403, 'forbidden', SEND_NOT_ALLOWED);
    const userId = request.user.id;
    const [email] = z.string().uuid().safeParse(request.params.id).success
      ? await sql<{ account_id: string; uid: string; path: string }[]>`
          SELECT e.account_id, e.uid, m.path FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id JOIN accounts a ON a.id = e.account_id
          WHERE e.id = ${request.params.id} AND ${reaches(sql, userId, 'send')}`
      : [];
    if (!email) return fail(reply, 404, 'not_found', 'Message not found among those you can answer from.');
    const raw = await pool.use(email.account_id, (s) => s.fetchRaw(email.path, Number(email.uid)));
    const invitation = raw ? (await parseMessage(raw)).invitation : undefined;
    if (!invitation || invitation.method !== 'REQUEST' || !invitation.organizer) return fail(reply, 400, 'not_an_invitation', 'This message is not an invitation that can be answered.');
    if (invitation.cancelled) return fail(reply, 400, 'cancelled', 'This event has been cancelled.');

    // Answer as the address that was invited, when it is one of this mailbox's; otherwise as the mailbox itself.
    const identities = await sql<{ id: string; address: string; display_name: string }[]>`
      SELECT id, address, display_name FROM identities WHERE account_id = ${email.account_id} ORDER BY is_default DESC, address`;
    const me = identities.find((i) => invitation.attendees.some((a) => a.email === i.address.toLowerCase())) ?? identities[0];
    if (!me) return fail(reply, 400, 'no_sender', 'This mailbox has no address to answer from.');

    const start = new Date(invitation.start);
    const end = new Date(invitation.end);
    const sent = await sendAnswer(sql, outbox, userId, me, { ...invitation, start, end, organizer: invitation.organizer }, body.response);
    if (!sent.ok) return fail(reply, sent.status, sent.error, 'Your answer could not be sent: {reason}', { reason: filled(sent.message, sent.vars) });

    // The calendar follows the answer, where the user's role lets them keep one.
    // An invitation to one changed date of a series is answered, but does not move or remove the series kept here.
    if (!invitation.recurrenceId && allows(request.user.permissions, 'calendar', 'edit')) {
      // Only where they may still change the calendar it is in.
      const mayChange = sql`events.calendar_id IN (SELECT c.id FROM calendars c WHERE c.user_id = ${userId} OR EXISTS (SELECT 1 FROM calendar_access x WHERE x.calendar_id = c.id AND x.user_id = ${userId} AND x.level = 'edit'))`;
      if (body.response === 'declined') {
        await sql`DELETE FROM events WHERE user_id = ${userId} AND uid = ${invitation.uid} AND organizer IS NOT NULL AND ${mayChange}`;
      } else {
        // Someone who has never opened their calendar has none yet; they are given their first, as the calendar screen would.
        await sql`
          INSERT INTO calendars (user_id, name, color) SELECT ${userId}, 'Personal', ${FOLDER_COLORS[0]}
          WHERE NOT EXISTS (SELECT 1 FROM calendars WHERE user_id = ${userId})`;
        const [kept] = await sql<{ id: string }[]>`
          INSERT INTO events (user_id, calendar_id, title, starts_at, ends_at, all_day, location, uid, organizer, my_status, attendees, sequence)
          VALUES (${userId},
            coalesce(
              (SELECT u.default_calendar_id FROM users u JOIN calendars c ON c.id = u.default_calendar_id WHERE u.id = ${userId} AND c.user_id = ${userId}),
              (SELECT id FROM calendars WHERE user_id = ${userId} ORDER BY created_at LIMIT 1)),
            ${invitation.title}, ${start}, ${end}, ${invitation.allDay}, ${invitation.location ?? ''}, ${invitation.uid}, ${invitation.organizer}, ${body.response},
            ${sql.json(invitation.attendees as never)}, ${invitation.sequence})
          ON CONFLICT (user_id, uid) DO UPDATE SET
            title = EXCLUDED.title, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, all_day = EXCLUDED.all_day, location = EXCLUDED.location,
            organizer = EXCLUDED.organizer, my_status = EXCLUDED.my_status, attendees = EXCLUDED.attendees, sequence = EXCLUDED.sequence, updated_at = now()
          WHERE ${mayChange}
          RETURNING id`;
        // The files sent with the invitation go on the event, once: not the calendar part, nor pictures placed in the text.
        if (kept && raw && !(await sql`SELECT 1 FROM event_attachments WHERE event_id = ${kept.id} LIMIT 1`).length) {
          const files = (await PostalMime.parse(raw)).attachments.filter(
            (a) => !/^text\/calendar/i.test(a.mimeType) && !/\.ics$/i.test(a.filename ?? '') && !(a.contentId && (a.related || a.disposition === 'inline')),
          );
          for (const file of files.slice(0, 25)) {
            const content = typeof file.content === 'string' ? Buffer.from(file.content) : Buffer.from(file.content as ArrayBuffer);
            if (content.length === 0 || content.length > MAX_EVENT_ATTACHMENT_BYTES) continue;
            await sql`
              INSERT INTO event_attachments (event_id, name, content_type, size, content)
              VALUES (${kept.id}, ${(file.filename || 'attachment').replace(/[\\/\u0000-\u001f\u007f]/g, '_').slice(0, 255)}, ${file.mimeType || 'application/octet-stream'}, ${content.length}, ${content})`;
          }
        }
      }
    }
    return { response: body.response };
  });
}
