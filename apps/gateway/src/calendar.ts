import { randomUUID } from 'node:crypto';
import { mailSendAllowed, SEND_NOT_ALLOWED } from './permissions.js';
import { FOLDER_COLORS, type Attendee, type AttendeeStatus, type Calendar, type CalendarEvent, type CalendarImportResult, type EventOverride, type EventRepeat, MAX_EVENT_ATTACHMENT_BYTES } from '@dakiya/shared';
import { reaches as mailReaches } from './access.js';
import { describeWhen, occurrenceStarts } from './calendar-time.js';
import { buildCalendarFile, buildIcs, type IcsEvent } from './mail/ics.js';
import type { Outbox } from './mail/outbox.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { fail, loadUser, parseBody, requireUser } from './auth.js';
import { filled, say } from './said.js';
import { sendAnswer } from './invitations.js';
import type { Sql } from './db.js';
import type { TransactionSql } from 'postgres';
import { parseCalendarFile } from './mail/invitation.js';
import { feedAddress, REFRESH_MINUTES, type CalendarFeeds } from './calendar-links.js';
import { oneAtATime } from './limits.js';

const repeat = z.object({
  freq: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
  interval: z.number().int().min(1).max(99).default(1),
  until: z.string().datetime().optional(),
  count: z.number().int().min(1).max(999).optional(),
  /** Weekly: which days, 0 for Sunday to 6 for Saturday. */
  weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  /** Monthly: the first to fourth, or last (-1), of the first date's weekday. */
  weekOfMonth: z.union([z.literal(-1), z.number().int().min(1).max(4)]).optional(),
});

const eventBody = z
  .object({
    title: z.string().trim().min(1).max(300),
    start: z.string().datetime(),
    end: z.string().datetime(),
    allDay: z.boolean().default(false),
    location: z.string().trim().max(500).default(''),
    notes: z.string().trim().max(4000).default(''),
    calendarId: z.string().uuid().optional(),
    repeat: repeat.optional(),
    /** Up to four weeks before; negative for a time on the day of an all-day event. */
    reminderMinutes: z.number().int().min(-1439).max(40_320).optional(),
    /** The event's id in the invitation or file it came from. Adding the same one twice updates the one event. */
    uid: z.string().max(500).optional(),
    /** The people to invite. Sent the invitation, and told when it changes or is called off. */
    attendees: z.array(z.object({ email: z.string().trim().toLowerCase().email().max(254), name: z.string().trim().max(120).optional() })).max(50).optional(),
    /** The sending address invitations go out from. Left out, the user's usual one. */
    identityId: z.string().uuid().optional(),
  })
  .refine((e) => new Date(e.end).getTime() >= new Date(e.start).getTime(), say('An event cannot end before it starts.'));

const rangeQuery = z.object({ from: z.string().datetime(), to: z.string().datetime() });
const calendarBody = z.object({
  name: z.string().trim().min(1).max(60),
  color: z.string().regex(/^#[0-9a-f]{6}$/i),
  /** For a calendar from a link: how often it is fetched again, in minutes. */
  refreshMinutes: z.number().int().min(REFRESH_MINUTES.min).max(REFRESH_MINUTES.max).optional(),
});
const MAX_CALENDARS = 30;
/** Events one calendar can hold, made here, imported or put by a calendar app; synced calendars have their own limit. */
export const MAX_EVENTS_PER_CALENDAR = 20_000;
/** Files one person can attach to their events, together. */
export const PERSON_EVENT_FILES_BYTES = 1024 * 1024 * 1024;

/** Whether adding this many events would take a calendar past what it can hold. */
export async function calendarFull(sql: Sql, calendarId: string, adding = 1): Promise<boolean> {
  const [held] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM events WHERE calendar_id = ${calendarId}`;
  return (held?.count ?? 0) + adding > MAX_EVENTS_PER_CALENDAR;
}

export interface EventRow {
  id: string;
  calendar_id: string;
  title: string;
  starts_at: Date;
  ends_at: Date;
  all_day: boolean;
  location: string;
  notes: string;
  repeat: EventRepeat | null;
  reminder_minutes: number | null;
  skipped: Date[];
  overrides: EventOverride[];
  uid: string | null;
  attendees: Attendee[];
  organizer: string | null;
  sequence: number;
  my_status: AttendeeStatus | null;
  identity_id: string | null;
  /** Its attachments, without their bytes, when read with EVENT_COLUMNS. */
  files?: { id: string; name: string; contentType: string; size: number; url: string | null }[];
}

/**
 * An event's columns, aliased `e`, without the copy kept of an event in a calendar elsewhere (remote_data): that is
 * read only when the event goes back there, and would otherwise make up most of what every list of events reads.
 */
export const EVENT_COLUMNS =
  'e.id, e.user_id, e.title, e.starts_at, e.ends_at, e.all_day, e.location, e.notes, e.uid, e.created_at, e.updated_at, e.calendar_id, e.repeat, e.skipped, ' +
  'e.reminder_minutes, e.attendees, e.organizer, e.sequence, e.my_status, e.identity_id, e.overrides, e.dav_name, e.remote_href, e.remote_etag, e.dirty, ' +
  "(SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'contentType', a.content_type, 'size', a.size, 'url', a.url) ORDER BY a.created_at, a.id), '[]'::jsonb) " +
  'FROM event_attachments a WHERE a.event_id = e.id) AS files';

/** An event as written to a calendar file: everything about it, in its owner's time zone. */
export const icsEventOf = (row: EventRow, timeZone: string | undefined, attachments?: IcsEvent['attachments']): IcsEvent => ({
  uid: row.uid ?? `${row.id}@dakiya`,
  sequence: row.sequence,
  title: row.title,
  start: row.starts_at,
  end: row.ends_at,
  allDay: row.all_day,
  location: row.location,
  description: row.notes,
  ...(row.organizer ? { organizer: { email: row.organizer } } : {}),
  attendees: row.attendees,
  repeat: row.repeat,
  skipped: row.skipped,
  overrides: row.overrides,
  ...(row.reminder_minutes !== null ? { reminderMinutes: row.reminder_minutes } : {}),
  timeZone,
  ...(attachments?.length ? { attachments } : {}),
});

const toEvent = (row: EventRow): CalendarEvent => ({
  id: row.id,
  calendarId: row.calendar_id,
  title: row.title,
  start: row.starts_at.toISOString(),
  end: row.ends_at.toISOString(),
  allDay: row.all_day,
  location: row.location,
  notes: row.notes,
  ...(row.repeat ? { repeat: row.repeat } : {}),
  ...(row.reminder_minutes !== null ? { reminderMinutes: row.reminder_minutes } : {}),
  ...(row.skipped.length ? { skipped: row.skipped.map((d) => d.toISOString()) } : {}),
  ...(row.overrides?.length ? { overrides: row.overrides } : {}),
  ...(row.uid ? { uid: row.uid } : {}),
  ...(row.attendees.length ? { attendees: row.attendees } : {}),
  ...(row.organizer ? { organizer: row.organizer } : {}),
  ...(row.my_status ? { myStatus: row.my_status } : {}),
  ...(row.identity_id ? { identityId: row.identity_id } : {}),
  ...(row.files?.length ? { attachments: row.files.map((f) => ({ id: f.id, name: f.name, contentType: f.contentType, size: f.size, ...(f.url ? { url: f.url } : {}) })) } : {}),
});

/**
 * Calendars kept by Dakiya. All-day events are stored as whole days in UTC,
 * ending at the start of the day after. A repeating event is one row; the
 * browser works out its occurrences, since only it knows the reader's time zone.
 */
export function calendarRoutes(
  app: FastifyInstance,
  { sql, outbox, feeds, onChange, respondThere, filesThere }: {
    sql: Sql;
    outbox: Outbox;
    feeds: CalendarFeeds;
    /** After events change, so calendars kept in step elsewhere are synced soon. */
    onChange?: (userId: string) => void;
    /** Answers an invitation through the calendar's own service (Microsoft's); false when Dakiya should send it by mail. */
    respondThere?: (calendarId: string, href: string, response: 'accepted' | 'declined' | 'tentative', sendResponse: boolean) => Promise<boolean>;
    /** Files on events in a calendar of Microsoft's, which keeps them through its own calls. */
    filesThere?: {
      /** Whether the calendar is Microsoft's. */
      handles(calendarId: string): Promise<boolean>;
      add(calendarId: string, href: string, file: { name: string; contentType: string; content: Buffer }): Promise<string>;
      remove(calendarId: string, href: string, remoteId: string): Promise<void>;
      content(calendarId: string, href: string, remoteId: string): Promise<Buffer>;
    };
  },
): void {
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };
  const validId = (id: string) => z.string().uuid().safeParse(id).success;
  const noEvent = (reply: FastifyReply) => fail(reply, 404, 'not_found', 'Event not found.');

  interface Sender {
    id: string;
    address: string;
    display_name: string;
  }

  /** The address invitations go out from: the one asked for if the user may send from it, else their usual one. */
  async function sender(userId: string, wanted: string | null | undefined): Promise<Sender | undefined> {
    const rows = await sql<Sender[]>`
      SELECT i.id, i.address, i.display_name FROM identities i JOIN accounts a ON a.id = i.account_id
      WHERE ${mailReaches(sql, userId, 'send')} ${wanted ? sql`AND i.id = ${wanted}` : sql``}
      ORDER BY (a.user_id IS NULL), a.created_at, i.is_default DESC, i.address LIMIT 1`;
    return rows[0];
  }

  /**
   * Tells guests about an event: invites or updates them (REQUEST), or calls it off (CANCEL).
   * Returns why it could not be sent, if it could not; the event itself is saved either way.
   */
  async function tell(userId: string, row: EventRow, method: 'REQUEST' | 'CANCEL', to: string[]): Promise<string | undefined> {
    if (to.length === 0) return undefined;
    const user = await loadUser(sql, userId);
    if (!user || !mailSendAllowed(user.permissions)) return SEND_NOT_ALLOWED;
    const from = await sender(userId, row.identity_id);
    if (!from) return say('The guests were not told: you have no mail account to send invitations from.');
    const [zone] = await sql<{ time_zone: string }[]>`SELECT time_zone FROM users WHERE id = ${userId}`;
    const when = describeWhen(row.starts_at, row.ends_at, row.all_day, zone?.time_zone ?? 'UTC');
    const result = await outbox.deliver(userId, {
      unattended: true,
      identityId: from.id,
      to,
      cc: [],
      bcc: [],
      subject: method === 'CANCEL' ? `Cancelled: ${row.title}` : row.sequence > 0 ? `Updated invitation: ${row.title}` : `Invitation: ${row.title}`,
      text:
        (method === 'CANCEL' ? `This event has been cancelled.\n\n` : `You are invited to the following event.\n\n`) +
        `${row.title}\nWhen: ${when}${row.all_day ? '' : ` (${zone?.time_zone ?? 'UTC'})`}\n` +
        (row.location ? `Where: ${row.location}\n` : '') +
        (row.notes ? `\n${row.notes}\n` : '') +
        (method === 'REQUEST' ? `\nYour mail or calendar app should offer to accept or decline.\n` : ''),
      // An invitation carries the files attached to the event; calling it off does not.
      ...(method === 'REQUEST' ? { eventId: row.id } : {}),
      calendar: {
        method,
        content: buildIcs({
          method,
          uid: row.uid!,
          sequence: row.sequence,
          title: row.title,
          start: row.starts_at,
          end: row.ends_at,
          allDay: row.all_day,
          location: row.location,
          description: row.notes,
          organizer: { email: from.address, ...(from.display_name ? { name: from.display_name } : {}) },
          attendees: row.attendees,
          repeat: row.repeat,
          skipped: row.skipped,
          // A repeating invitation keeps to the organiser's clock, so it falls on the right weekday for every guest.
          timeZone: zone?.time_zone,
        }),
      },
    });
    return result.ok ? undefined : filled(say('The guests were not told: {reason}'), { reason: filled(result.message, result.vars) });
  }

  /** The guest list as it should be stored: each address once, never the organiser's own, keeping answers already given. */
  function guestList(wanted: { email: string; name?: string | undefined }[], own: string | undefined, before: Attendee[], keepAnswers: boolean): Attendee[] {
    const seen = new Set<string>(own ? [own.toLowerCase()] : []);
    return wanted.flatMap((guest): Attendee[] => {
      if (seen.has(guest.email)) return [];
      seen.add(guest.email);
      const earlier = before.find((a) => a.email === guest.email);
      return [{ email: guest.email, ...(guest.name ? { name: guest.name } : earlier?.name ? { name: earlier.name } : {}), status: keepAnswers && earlier ? earlier.status : 'needs-action' }];
    });
  }

  /**
   * For a query whose calendar is aliased `c`: true when it is the user's own, or one they were given at this level.
   * A calendar from a link is the link's to change: its owner may only look at it. So is one of an account elsewhere
   * that the account may only look at there.
   */
  const reaches = (userId: string, level: 'view' | 'edit' = 'view') => sql`(
    (c.user_id = ${userId} ${level === 'edit' ? sql`AND c.source_url IS NULL AND c.remote_writable` : sql``})
    OR EXISTS (SELECT 1 FROM calendar_access x WHERE x.calendar_id = c.id AND x.user_id = ${userId} ${level === 'edit' ? sql`AND x.level = 'edit'` : sql``}))`;

  /** SQL over `events`: in a calendar of the person's own, or one they may still change. */
  const stillTheirs = (userId: string) => sql`events.calendar_id IN (
    SELECT c.id FROM calendars c WHERE c.user_id = ${userId} OR EXISTS (SELECT 1 FROM calendar_access x WHERE x.calendar_id = c.id AND x.user_id = ${userId} AND x.level = 'edit'))`;

  /**
   * The calendars a user has: their own, then those given to them. Someone with
   * none of their own is given a first one. Exactly one is their default: the
   * one they chose while they can still add to it, else their oldest own.
   */
  async function calendarsOf(userId: string): Promise<Calendar[]> {
    const list = () => sql<
      (Omit<Calendar, 'isDefault' | 'subscription' | 'syncedWith'> & {
        chosen: boolean;
        source_url: string | null;
        source_refresh_minutes: number | null;
        source_synced_at: Date | null;
        source_error: string | null;
        sync_source_id: string | null;
        sync_name: string | null;
        sync_account: string | null;
      })[]
    >`
      SELECT c.id, c.name, c.color, (c.user_id IS NULL) AS shared,
        CASE WHEN c.user_id = ${userId} THEN (CASE WHEN c.source_url IS NULL AND c.remote_writable THEN 'edit' ELSE 'view' END)
          ELSE (SELECT x.level FROM calendar_access x WHERE x.calendar_id = c.id AND x.user_id = ${userId}) END AS access,
        (c.id = (SELECT default_calendar_id FROM users WHERE id = ${userId})) IS TRUE AS chosen,
        c.source_url, c.source_refresh_minutes, c.source_synced_at, c.source_error,
        c.sync_source_id, s.name AS sync_name, s.username AS sync_account
      FROM calendars c LEFT JOIN calendar_sources s ON s.id = c.sync_source_id
      WHERE ${reaches(userId)}
      ORDER BY (c.user_id IS NULL), (c.source_url IS NOT NULL), (c.sync_source_id IS NOT NULL), s.created_at, c.created_at, c.id`;
    // A calendar of Dakiya's own that they can add to: not one given to them, from a link, or of an account elsewhere.
    const writable = (c: { shared: boolean; source_url: string | null; sync_source_id: string | null }) => !c.shared && !c.source_url && !c.sync_source_id;
    let rows = await list();
    if (!rows.some(writable)) {
      await sql`INSERT INTO calendars (user_id, name, color) VALUES (${userId}, 'Personal', ${FOLDER_COLORS[0]})`;
      rows = await list();
    }
    const fallback = rows.find((c) => c.chosen && c.access === 'edit') ?? rows.find(writable)!;
    return rows.map(({ chosen: _chosen, source_url, source_refresh_minutes, source_synced_at, source_error, sync_source_id, sync_name, sync_account, ...calendar }) => ({
      ...calendar,
      isDefault: calendar.id === fallback.id,
      ...(sync_source_id ? { syncedWith: { sourceId: sync_source_id, name: sync_name ?? '', account: sync_account ?? '' } } : {}),
      ...(source_url
        ? {
            subscription: {
              url: source_url,
              refreshMinutes: source_refresh_minutes ?? REFRESH_MINUTES.default,
              ...(source_synced_at ? { syncedAt: source_synced_at.toISOString() } : {}),
              ...(source_error ? { error: source_error } : {}),
            },
          }
        : {}),
    }));
  }

  /** The calendar an event should go in: the one asked for when the user may add to it, else their default. */
  async function calendarFor(userId: string, wanted: string | undefined): Promise<string | undefined> {
    const calendars = await calendarsOf(userId);
    if (wanted === undefined) return calendars.find((c) => c.isDefault)!.id;
    return calendars.find((c) => c.id === wanted && c.access === 'edit')?.id;
  }

  /** One of the user's own calendars. Those of the organisation are an administrator's to change. */
  const ownCalendar = async (userId: string, id: string) => (validId(id) ? (await sql<{ id: string }[]>`SELECT id FROM calendars WHERE id = ${id} AND user_id = ${userId}`)[0] : undefined);

  app.get('/api/calendar/calendars', auth, async (request) => ({ calendars: await calendarsOf(request.user.id) }));

  /**
   * Keeps a calendar of the person's own, counted with theirs in one step (those of accounts elsewhere aside), so that
   * calendars made at once cannot pass the limit. Nothing is kept when they have as many as they may.
   */
  const addCalendar = (userId: string, add: (tx: TransactionSql) => Promise<{ id: string }[]>) =>
    oneAtATime(sql, 'calendars', userId, async (tx) => {
      const [held] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM calendars WHERE user_id = ${userId} AND sync_source_id IS NULL`;
      return (held?.n ?? 0) >= MAX_CALENDARS ? undefined : (await add(tx))[0];
    });

  app.post('/api/calendar/calendars', auth, async (request, reply) => {
    const body = parseBody(calendarBody, request.body, reply);
    if (!body) return reply;
    if ((await calendarsOf(request.user.id)).filter((c) => !c.shared && !c.syncedWith).length >= MAX_CALENDARS) return fail(reply, 400, 'limit_reached', 'You can have 30 calendars at most.');
    const row = await addCalendar(request.user.id, (tx) => tx<{ id: string }[]>`
      INSERT INTO calendars (user_id, name, color) VALUES (${request.user.id}, ${body.name}, ${body.color.toLowerCase()}) RETURNING id`);
    if (!row) return fail(reply, 400, 'limit_reached', 'You can have 30 calendars at most.');
    return reply.code(201).send({ calendar: (await calendarsOf(request.user.id)).find((c) => c.id === row!.id) });
  });

  app.put<IdParams>('/api/calendar/calendars/:id', auth, async (request, reply) => {
    const body = parseBody(calendarBody, request.body, reply);
    if (!body) return reply;
    const own = await ownCalendar(request.user.id, request.params.id);
    if (!own) return fail(reply, 404, 'not_found', 'Calendar not found among your own.');
    await sql`
      UPDATE calendars SET name = ${body.name}, color = ${body.color.toLowerCase()},
        source_refresh_minutes = CASE WHEN source_url IS NULL THEN NULL ELSE coalesce(${body.refreshMinutes ?? null}, source_refresh_minutes) END
      WHERE id = ${own.id}`;
    return { calendar: (await calendarsOf(request.user.id)).find((c) => c.id === own.id) };
  });

  /**
   * Keeps a copy of a calendar published elsewhere, from its link, refreshed every so many minutes. The link is read
   * once first, so one that leads nowhere is refused straight away.
   */
  app.post('/api/calendar/subscriptions', auth, async (request, reply) => {
    const body = parseBody(
      calendarBody.extend({ url: z.string().trim().min(8).max(2000), refreshMinutes: calendarBody.shape.refreshMinutes.default(REFRESH_MINUTES.default) }),
      request.body,
      reply,
    );
    if (!body) return reply;
    const url = feedAddress(body.url);
    if (!url) return fail(reply, 400, 'invalid_link', 'Give the calendar\'s link: a web address (https:// or webcal://) of an .ics file.');
    if ((await calendarsOf(request.user.id)).filter((c) => !c.shared && !c.syncedWith).length >= MAX_CALENDARS) return fail(reply, 400, 'limit_reached', 'You can have 30 calendars at most.');
    const problem = await feeds.check(url);
    if (problem) return fail(reply, 400, 'unreadable_link', problem);
    const row = await addCalendar(request.user.id, (tx) => tx<{ id: string }[]>`
      INSERT INTO calendars (user_id, name, color, source_url, source_refresh_minutes)
      VALUES (${request.user.id}, ${body.name}, ${body.color.toLowerCase()}, ${url}, ${body.refreshMinutes}) RETURNING id`);
    if (!row) return fail(reply, 400, 'limit_reached', 'You can have 30 calendars at most.');
    await feeds.refresh(row.id).catch(() => {});
    return reply.code(201).send({ calendar: (await calendarsOf(request.user.id)).find((c) => c.id === row!.id) });
  });

  /** Fetches a calendar's link now, rather than at its next turn. */
  app.post<IdParams>('/api/calendar/calendars/:id/refresh', auth, async (request, reply) => {
    const calendar = (await calendarsOf(request.user.id)).find((c) => c.id === request.params.id && c.subscription && !c.shared);
    if (!calendar) return fail(reply, 404, 'not_found', 'Calendar from a link not found among your own.');
    try {
      const result = await feeds.refresh(calendar.id);
      return { calendar: (await calendarsOf(request.user.id)).find((c) => c.id === calendar.id), result };
    } catch (err) {
      return fail(reply, 502, 'unreadable_link', err instanceof Error ? err.message : say('The link could not be read.'));
    }
  });

  /** Deletes a calendar and every event in it. The last calendar cannot be deleted. */
  app.delete<IdParams>('/api/calendar/calendars/:id', auth, async (request, reply) => {
    const calendars = (await calendarsOf(request.user.id)).filter((c) => !c.shared);
    if (!calendars.some((c) => c.id === request.params.id)) return fail(reply, 404, 'not_found', 'Calendar not found among your own.');
    // A calendar from a link can always go; the last one to add events to cannot.
    const target = calendars.find((c) => c.id === request.params.id)!;
    if (target.syncedWith) return fail(reply, 400, 'synced_calendar', 'This calendar is kept in step with {account}. Hide it, or disconnect the account under Calendar accounts.', { account: target.syncedWith.name });
    if (!target.subscription && calendars.filter((c) => !c.subscription && !c.syncedWith).length === 1) return fail(reply, 400, 'last_calendar', 'This is your only calendar of your own. Add another before deleting it.');
    await sql`DELETE FROM calendars WHERE id = ${request.params.id} AND user_id = ${request.user.id}`;
    return reply.code(204).send();
  });

  /** Chooses the calendar new events go in. It must be one the user can add to. */
  app.put('/api/calendar/default', auth, async (request, reply) => {
    const body = parseBody(z.object({ calendarId: z.string().uuid() }), request.body, reply);
    if (!body) return reply;
    const calendar = (await calendarsOf(request.user.id)).find((c) => c.id === body.calendarId);
    if (!calendar) return fail(reply, 404, 'not_found', 'Calendar not found.');
    if (calendar.access !== 'edit') return fail(reply, 400, 'view_only', 'You can only see this calendar, so new events cannot go in it.');
    await sql`UPDATE users SET default_calendar_id = ${calendar.id} WHERE id = ${request.user.id}`;
    return { calendars: await calendarsOf(request.user.id) };
  });

  /**
   * Events that fall in a span of time, in order. A repeating event is returned
   * once, whenever any of its occurrences could fall in the span.
   */
  app.get('/api/calendar/events', auth, async (request, reply) => {
    const range = rangeQuery.safeParse(request.query);
    if (!range.success) return fail(reply, 400, 'invalid_request', 'Give the start and end of the time to show.');
    const rows = await sql<EventRow[]>`
      SELECT ${sql.unsafe(EVENT_COLUMNS)} FROM events e JOIN calendars c ON c.id = e.calendar_id
      WHERE ${reaches(request.user.id)} AND e.starts_at < ${range.data.to}
        -- An invitation one declined is left out, as other calendars leave it out.
        AND e.my_status IS DISTINCT FROM 'declined'
        AND (
          (e.repeat IS NULL AND e.ends_at >= ${range.data.from})
          OR (e.repeat IS NOT NULL AND (e.repeat->>'until' IS NULL OR (e.repeat->>'until')::timestamptz >= ${range.data.from}
            -- A date moved by itself can be later than the series' end.
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(e.overrides) o WHERE (o->>'end')::timestamptz >= ${range.data.from})))
        )
      ORDER BY e.starts_at, e.title LIMIT 5000`;
    return { events: rows.map(toEvent) };
  });

  app.post('/api/calendar/events', auth, async (request, reply) => {
    const body = parseBody(eventBody, request.body, reply);
    if (!body) return reply;
    const calendarId = await calendarFor(request.user.id, body.calendarId);
    if (!calendarId) return fail(reply, 404, 'not_found', 'Calendar not found.');
    if (await calendarFull(sql, calendarId)) return fail(reply, 400, 'limit_reached', 'A calendar can hold 20,000 events. Delete old events, or use another calendar.');
    // With guests, the event needs an address to invite them from and an id their mail apps can follow it by.
    const from = body.attendees?.length ? await sender(request.user.id, body.identityId) : undefined;
    if (body.attendees?.length && !from) return fail(reply, 400, 'no_sender', 'To invite people you need a mail account you can send from.');
    const attendees = guestList(body.attendees ?? [], from?.address, [], false);
    const uid = body.uid ?? (attendees.length ? `${randomUUID()}@dakiya` : null);
    const [row] = await sql<EventRow[]>`
      INSERT INTO events (user_id, calendar_id, title, starts_at, ends_at, all_day, location, notes, repeat, reminder_minutes, uid, attendees, identity_id)
      VALUES (${request.user.id}, ${calendarId}, ${body.title}, ${body.start}, ${body.end}, ${body.allDay}, ${body.location}, ${body.notes},
        ${body.repeat ? sql.json(body.repeat) : null}, ${body.reminderMinutes ?? null}, ${uid}, ${sql.json(attendees as never)}, ${from?.id ?? null})
      ON CONFLICT (user_id, uid) DO UPDATE SET
        title = EXCLUDED.title, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, all_day = EXCLUDED.all_day,
        location = EXCLUDED.location, updated_at = now()
      -- One they made in a calendar they may no longer change stays as it is there.
      WHERE ${stillTheirs(request.user.id)}
      RETURNING *`;
    if (!row) return noEvent(reply);
    onChange?.(request.user.id);
    const problem = await tell(request.user.id, row, 'REQUEST', attendees.map((a) => a.email));
    return reply.code(201).send({ event: toEvent(row), ...(problem ? { problem } : {}) });
  });

  app.put<IdParams>('/api/calendar/events/:id', auth, async (request, reply) => {
    const body = parseBody(eventBody, request.body, reply);
    if (!body) return reply;
    if (!validId(request.params.id)) return noEvent(reply);
    const calendarId = body.calendarId === undefined ? undefined : await calendarFor(request.user.id, body.calendarId);
    if (body.calendarId !== undefined && !calendarId) return fail(reply, 404, 'not_found', 'Calendar not found.');
    const [before] = await sql<EventRow[]>`
      SELECT ${sql.unsafe(EVENT_COLUMNS)} FROM events e WHERE e.id = ${request.params.id} AND e.calendar_id IN (SELECT c.id FROM calendars c WHERE ${reaches(request.user.id, 'edit')})`;
    if (!before) return noEvent(reply);
    // The guest list is the organiser's to change. An event that came from someone else's invitation keeps theirs.
    const organised = before.organizer === null;
    const from = organised && (body.attendees?.length || before.attendees.length) ? await sender(request.user.id, body.identityId ?? before.identity_id) : undefined;
    if (organised && body.attendees?.length && !from) return fail(reply, 400, 'no_sender', 'To invite people you need a mail account you can send from.');
    const moved = before.starts_at.toISOString() !== body.start || before.ends_at.toISOString() !== body.end || before.all_day !== body.allDay;
    // A new time needs answering afresh; a change of wording does not.
    const attendees = organised ? guestList(body.attendees ?? before.attendees, from?.address, before.attendees, !moved) : before.attendees;
    const removed = before.attendees.filter((a) => !attendees.some((b) => b.email === a.email));
    const changed =
      moved || before.title !== body.title || before.location !== body.location || before.notes !== body.notes ||
      JSON.stringify(before.repeat ?? null) !== JSON.stringify(body.repeat ?? null) || attendees.length !== before.attendees.length || removed.length > 0;
    const sequence = organised && changed && (attendees.length || removed.length) ? before.sequence + 1 : before.sequence;
    const uid = before.uid ?? (attendees.length ? `${randomUUID()}@dakiya` : null);

    // Changing when or how an event repeats makes the dates removed from the old pattern meaningless.
    const [row] = await sql<EventRow[]>`
      UPDATE events SET attendees = ${sql.json(attendees as never)}, sequence = ${sequence}, uid = ${uid}, identity_id = ${from?.id ?? before.identity_id},
        title = ${body.title}, starts_at = ${body.start}, ends_at = ${body.end}, all_day = ${body.allDay},
        location = ${body.location}, notes = ${body.notes}, repeat = ${body.repeat ? sql.json(body.repeat) : null}::jsonb,
        calendar_id = coalesce(${calendarId ?? null}, calendar_id),
        reminder_minutes = ${body.reminderMinutes ?? null},
        skipped = CASE WHEN starts_at = ${body.start} AND repeat IS NOT DISTINCT FROM ${body.repeat ? sql.json(body.repeat) : null}::jsonb THEN skipped ELSE '{}' END,
        overrides = CASE WHEN starts_at = ${body.start} AND repeat IS NOT DISTINCT FROM ${body.repeat ? sql.json(body.repeat) : null}::jsonb THEN overrides ELSE '[]' END,
        updated_at = now()
      WHERE id = ${request.params.id} AND calendar_id IN (SELECT c.id FROM calendars c WHERE ${reaches(request.user.id, 'edit')}) RETURNING *`;
    if (!row) return noEvent(reply);
    onChange?.(request.user.id);
    let problem: string | undefined;
    if (organised && changed) {
      problem = await tell(request.user.id, row, 'REQUEST', attendees.map((a) => a.email));
      // Whoever was taken off the list is told it is off for them.
      problem ??= await tell(request.user.id, { ...row, attendees: removed }, 'CANCEL', removed.map((a) => a.email));
    }
    return { event: toEvent(row), ...(problem ? { problem } : {}) };
  });

  /**
   * Changes one date of a repeating event by itself: its time, title, place or notes. The others stay as they are.
   * Not for an event with guests, whose invitations describe the whole series.
   */
  app.put<IdParams>('/api/calendar/events/:id/occurrence', auth, async (request, reply) => {
    const body = parseBody(
      z
        .object({
          original: z.string().datetime(),
          start: z.string().datetime(),
          end: z.string().datetime(),
          title: z.string().trim().min(1).max(300).optional(),
          location: z.string().trim().max(500).optional(),
          notes: z.string().trim().max(4000).optional(),
        })
        .refine((o) => new Date(o.end).getTime() >= new Date(o.start).getTime(), say('An event cannot end before it starts.')),
      request.body,
      reply,
    );
    if (!body) return reply;
    const [before] = validId(request.params.id)
      ? await sql<EventRow[]>`
          SELECT ${sql.unsafe(EVENT_COLUMNS)} FROM events e WHERE e.id = ${request.params.id} AND e.calendar_id IN (SELECT c.id FROM calendars c WHERE ${reaches(request.user.id, 'edit')})`
      : [];
    if (!before) return noEvent(reply);
    if (!before.repeat) return fail(reply, 400, 'not_repeating', 'This event does not repeat; change it as a whole.');
    if (before.attendees.length || before.organizer) return fail(reply, 409, 'has_guests', 'An event with guests is changed for every date, so they all hear of it.');
    const original = new Date(body.original).toISOString();
    const override: EventOverride = {
      original,
      start: new Date(body.start).toISOString(),
      end: new Date(body.end).toISOString(),
      ...(body.title !== undefined && body.title !== before.title ? { title: body.title } : {}),
      ...(body.location !== undefined && body.location !== before.location ? { location: body.location } : {}),
      ...(body.notes !== undefined && body.notes !== before.notes ? { notes: body.notes } : {}),
    };
    const overrides = [...before.overrides.filter((o) => new Date(o.original).getTime() !== new Date(original).getTime()), override].slice(-500);
    const [row] = await sql<EventRow[]>`UPDATE events SET overrides = ${sql.json(overrides as never)}, updated_at = now() WHERE id = ${before.id} RETURNING *`;
    onChange?.(request.user.id);
    return { event: toEvent(row!) };
  });

  /**
   * When people on this server are busy, for choosing a time to meet: only the times, never what the events are.
   * A person is found by their sign-in or by any address of a mail account of theirs; their own calendars count,
   * except events they declined. Addresses of no one here are listed as unknown.
   */
  app.get('/api/calendar/busy', auth, async (request, reply) => {
    const query = z
      .object({ from: z.string().datetime(), to: z.string().datetime(), emails: z.string().max(5000) })
      .safeParse(request.query);
    if (!query.success) return fail(reply, 400, 'invalid_request', 'Give a span of time and some addresses.');
    const from = new Date(query.data.from);
    const to = new Date(query.data.to);
    if (to.getTime() <= from.getTime() || to.getTime() - from.getTime() > 32 * 86_400_000) return fail(reply, 400, 'invalid_request', 'Ask for up to a month at a time.');
    const emails = [...new Set(query.data.emails.split(',').map((e) => e.trim().toLowerCase()).filter((e) => z.string().email().safeParse(e).success))].slice(0, 20);

    const people = emails.length
      ? await sql<{ email: string; user_id: string; time_zone: string }[]>`
          SELECT DISTINCT wanted.email, u.id AS user_id, u.time_zone
          FROM unnest(${emails}::text[]) AS wanted(email)
          JOIN users u ON NOT u.disabled AND u.id <> ${request.user.id} AND (
            lower(u.email) = wanted.email
            OR EXISTS (SELECT 1 FROM accounts a WHERE a.user_id = u.id AND lower(a.address) = wanted.email)
            OR EXISTS (SELECT 1 FROM identities i JOIN accounts a ON a.id = i.account_id WHERE a.user_id = u.id AND lower(i.address) = wanted.email))`
      : [];
    const busy: Record<string, { start: string; end: string }[]> = {};
    for (const person of people) {
      const rows = await sql<EventRow[]>`
        SELECT ${sql.unsafe(EVENT_COLUMNS)} FROM events e JOIN calendars c ON c.id = e.calendar_id
        WHERE c.user_id = ${person.user_id} AND e.my_status IS DISTINCT FROM 'declined'
          AND e.starts_at < ${to}
          AND ((e.repeat IS NULL AND e.ends_at > ${from}) OR (e.repeat IS NOT NULL AND (e.repeat->>'until' IS NULL OR (e.repeat->>'until')::timestamptz >= ${from})))`;
      const spans = rows.flatMap((row) => {
        const length = row.ends_at.getTime() - row.starts_at.getTime();
        return occurrenceStarts({ start: row.starts_at, end: row.ends_at, allDay: row.all_day, repeat: row.repeat, skipped: row.skipped, overrides: row.overrides }, from, to, person.time_zone)
          .map((start) => {
            const moved = row.overrides.find((o) => new Date(o.start).getTime() === start.getTime());
            return { start, end: moved ? new Date(moved.end) : new Date(start.getTime() + length) };
          });
      });
      // Overlapping times become one, so nothing is told by how they stack.
      spans.sort((a, b) => a.start.getTime() - b.start.getTime());
      const merged: { start: Date; end: Date }[] = [];
      for (const span of spans) {
        const last = merged[merged.length - 1];
        if (last && span.start.getTime() <= last.end.getTime()) last.end = new Date(Math.max(last.end.getTime(), span.end.getTime()));
        else merged.push({ ...span });
      }
      busy[person.email] = [...(busy[person.email] ?? []), ...merged.map((m) => ({ start: m.start.toISOString(), end: m.end.toISOString() }))];
    }
    return { busy, unknown: emails.filter((e) => !people.some((p) => p.email === e)) };
  });

  /** A whole calendar as an .ics file, to keep or to bring into another calendar app. */
  app.get<IdParams>('/api/calendar/calendars/:id/export', auth, async (request, reply) => {
    const [calendar] = validId(request.params.id)
      ? await sql<{ id: string; name: string }[]>`SELECT c.id, c.name FROM calendars c WHERE c.id = ${request.params.id} AND ${reaches(request.user.id, 'view')}`
      : [];
    if (!calendar) return fail(reply, 404, 'not_found', 'Calendar not found.');
    const [zone] = await sql<{ time_zone: string }[]>`SELECT time_zone FROM users WHERE id = ${request.user.id}`;
    const rows = await sql<EventRow[]>`SELECT ${sql.unsafe(EVENT_COLUMNS)} FROM events e WHERE e.calendar_id = ${calendar.id} ORDER BY e.starts_at`;
    const file = buildCalendarFile(rows.map((row) => icsEventOf(row, zone?.time_zone)), { name: calendar.name });
    const name = calendar.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 60) || 'calendar';
    return reply
      .header('content-type', 'text/calendar; charset=utf-8')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${name}.ics`)}`)
      .send(file);
  });

  /** Removes one occurrence of a repeating event, leaving the rest. */
  app.post<IdParams>('/api/calendar/events/:id/skip', auth, async (request, reply) => {
    const body = parseBody(z.object({ start: z.string().datetime() }), request.body, reply);
    if (!body) return reply;
    const [row] = validId(request.params.id)
      ? await sql<EventRow[]>`
          UPDATE events SET skipped = array_append(skipped, ${body.start}::timestamptz), updated_at = now(),
            -- A date changed by itself and then removed goes altogether.
            overrides = (SELECT coalesce(jsonb_agg(o), '[]') FROM jsonb_array_elements(overrides) o WHERE (o->>'original')::timestamptz <> ${body.start}::timestamptz)
          WHERE id = ${request.params.id} AND calendar_id IN (SELECT c.id FROM calendars c WHERE ${reaches(request.user.id, 'edit')}) AND repeat IS NOT NULL
            AND cardinality(skipped) < 500 AND NOT (${body.start}::timestamptz = ANY(skipped))
          RETURNING *`
      : [];
    if (!row) return noEvent(reply);
    onChange?.(request.user.id);
    // Guests are told that this one date is off.
    if (row.organizer === null && row.attendees.length) {
      const [bumped] = await sql<EventRow[]>`UPDATE events SET sequence = sequence + 1 WHERE id = ${row.id} RETURNING *`;
      await tell(request.user.id, bumped!, 'REQUEST', bumped!.attendees.map((a) => a.email));
      return { event: toEvent(bumped!) };
    }
    return { event: toEvent(row) };
  });

  app.delete<IdParams>('/api/calendar/events/:id', auth, async (request, reply) => {
    if (validId(request.params.id)) {
      const [gone] = await sql<EventRow[]>`
        DELETE FROM events WHERE id = ${request.params.id} AND calendar_id IN (SELECT c.id FROM calendars c WHERE ${reaches(request.user.id, 'edit')}) RETURNING *`;
      if (gone) onChange?.(request.user.id);
      // Deleting a meeting one organises calls it off for the guests.
      if (gone && gone.organizer === null && gone.attendees.length) {
        await tell(request.user.id, { ...gone, sequence: gone.sequence + 1 }, 'CANCEL', gone.attendees.map((a) => a.email));
      }
    }
    return reply.code(204).send();
  });

  /**
   * Answers an invitation that is in one's calendar: accept, maybe or decline. In a calendar of Microsoft's, Microsoft
   * records the answer and tells the organiser; anywhere else Dakiya sends the organiser the answer by mail, from the
   * address that was invited. Declining an invitation kept only in Dakiya takes it out, as answering from mail does.
   */
  app.post<IdParams>('/api/calendar/events/:id/respond', auth, async (request, reply) => {
    const body = parseBody(z.object({ response: z.enum(['accepted', 'declined', 'tentative']) }), request.body, reply);
    if (!body) return reply;
    if (!validId(request.params.id)) return noEvent(reply);
    const userId = request.user.id;
    const [event] = await sql<(EventRow & { remote_href: string | null; remote_data: string | null; sync_source_id: string | null })[]>`
      SELECT ${sql.unsafe(EVENT_COLUMNS)}, e.remote_data, c.sync_source_id FROM events e JOIN calendars c ON c.id = e.calendar_id
      WHERE e.id = ${request.params.id} AND c.user_id = ${userId}`;
    if (!event) return noEvent(reply);
    if (!event.organizer) return fail(reply, 400, 'not_an_invitation', 'This is your own event; there is nobody to answer.');
    // The answer reaches the organiser, through Microsoft or by mail: sending, which a role allows apart.
    if (!mailSendAllowed(request.user.permissions)) return fail(reply, 403, 'forbidden', SEND_NOT_ALLOWED);

    const done = event.sync_source_id && event.remote_href && respondThere
      ? await respondThere(event.calendar_id, event.remote_href, body.response, (JSON.parse(event.remote_data ?? '{}') as { responseRequested?: boolean }).responseRequested !== false)
          .catch((err: unknown) => (err instanceof Error ? err : new Error('no answer')))
      : false;
    if (done instanceof Error) return fail(reply, 502, 'not_answered', 'Your answer could not be given: {reason}', { reason: done.message });
    if (!done) {
      // By mail, from the address that was invited when it is one of the user's, else their usual one.
      const invited = event.attendees.map((a) => a.email);
      const [me] = await sql<Sender[]>`
        SELECT i.id, i.address, i.display_name FROM identities i JOIN accounts a ON a.id = i.account_id
        WHERE ${mailReaches(sql, userId, 'send')} AND lower(i.address) = ANY(${invited})
        ORDER BY (a.user_id IS NULL), a.created_at, i.is_default DESC LIMIT 1`;
      const from = me ?? (await sender(userId, null));
      if (!from) return fail(reply, 400, 'no_sender', 'To answer you need a mail account you can send from.');
      if (!event.uid) return fail(reply, 400, 'not_an_invitation', 'This invitation cannot be answered: it has no id the organiser would know.');
      const sent = await sendAnswer(sql, outbox, userId, from, {
        uid: event.uid, sequence: event.sequence, title: event.title, start: event.starts_at, end: event.ends_at, allDay: event.all_day, location: event.location, organizer: event.organizer,
      }, body.response);
      if (!sent.ok) return fail(reply, sent.status, sent.error, 'Your answer could not be sent: {reason}', { reason: filled(sent.message, sent.vars) });
    }
    if (body.response === 'declined' && !event.sync_source_id) {
      await sql`DELETE FROM events WHERE id = ${event.id}`;
    } else {
      // Only the answer changes here: the guest list stays the organiser's, and is not written back.
      await sql`UPDATE events SET my_status = ${body.response}, updated_at = now() WHERE id = ${event.id}`;
    }
    return { response: body.response };
  });

  // ---- Attachments ----

  const fileQuery = z.object({
    filename: z.string().max(255).transform((name) => name.replace(/[\\/\u0000-\u001f\u007f]/g, '_').trim() || 'attachment'),
    type: z.string().regex(/^[\w.+-]+\/[\w.+-]+$/).catch('application/octet-stream'),
  });
  type FileParams = { Params: { id: string; fileId: string } };
  /** An event, with where it is kept, that the user may look at or (with 'edit') change. */
  const eventFor = async (userId: string, id: string, level: 'view' | 'edit') =>
    validId(id)
      ? (await sql<{ id: string; user_id: string; calendar_id: string; remote_href: string | null; sync_source_id: string | null }[]>`
          SELECT e.id, e.user_id, e.calendar_id, e.remote_href, c.sync_source_id FROM events e JOIN calendars c ON c.id = e.calendar_id
          WHERE e.id = ${id} AND ${reaches(userId, level)}`)[0]
      : undefined;

  /**
   * Attaches a file to an event: the raw request body, named in the query string, 10 MB at most and 25 files to an
   * event. In a calendar of Microsoft's it goes to Microsoft at once; in another kept calendar it goes with the event's
   * next sync, inside the event.
   */
  app.post<IdParams>('/api/calendar/events/:id/attachments', { ...auth, bodyLimit: MAX_EVENT_ATTACHMENT_BYTES + 1024 }, async (request, reply) => {
    const query = fileQuery.safeParse(request.query);
    const content = request.body;
    if (!query.success || !Buffer.isBuffer(content)) return fail(reply, 400, 'invalid_request', 'Send the file as the request body with a filename.');
    if (content.length === 0) return fail(reply, 400, 'empty_file', 'This file is empty.');
    if (content.length > MAX_EVENT_ATTACHMENT_BYTES) return fail(reply, 413, 'too_large', 'A file attached to an event can be 10 MB at most.');
    const event = await eventFor(request.user.id, request.params.id, 'edit');
    if (!event) return noEvent(reply);
    const file = { name: query.data.filename, contentType: query.data.type, content };
    // The files count towards whoever made the event, whoever attaches them. Counted once before anything is sent
    // elsewhere, then again as the file is kept, with the event's maker held, so files sent at once cannot together
    // pass either limit.
    const room = async (q: Sql) => {
      const [held] = await q<{ count: number }[]>`SELECT count(*)::int AS count FROM event_attachments WHERE event_id = ${event.id}`;
      if ((held?.count ?? 0) >= 25) return 'event' as const;
      const [total] = await q<{ bytes: number }[]>`
        SELECT coalesce(sum(a.size), 0)::bigint::float8 AS bytes FROM event_attachments a JOIN events e ON e.id = a.event_id WHERE e.user_id = ${event.user_id}`;
      if ((total?.bytes ?? 0) + content.length > PERSON_EVENT_FILES_BYTES) return 'person' as const;
      return undefined;
    };
    // (Said here, not in room(): a reply is itself awaitable, and would not come back from it as itself.)
    const full = (which: 'event' | 'person') =>
      which === 'event'
        ? fail(reply, 400, 'limit_reached', 'An event can have 25 files at most.')
        : fail(reply, 400, 'limit_reached', 'Files on your events take up 1 GB, the most they can. Remove some first.');
    const before = await room(sql);
    if (before) return full(before);
    let remoteId: string | null = null;
    if (event.remote_href && filesThere && (await filesThere.handles(event.calendar_id))) {
      try {
        remoteId = (await filesThere.add(event.calendar_id, event.remote_href, file)) || null;
      } catch (err) {
        return fail(reply, 502, 'not_attached', 'The file could not be attached there: {reason}', { reason: err instanceof Error ? err.message : 'no answer' });
      }
    }
    const kept = await sql.begin(async (tx) => {
      await tx`SELECT 1 FROM users WHERE id = ${event.user_id} FOR UPDATE`;
      const refused = await room(tx as unknown as Sql);
      if (refused) return refused;
      const [made] = await tx<{ id: string; name: string; contentType: string; size: number }[]>`
        INSERT INTO event_attachments (event_id, name, content_type, size, content, remote_id)
        VALUES (${event.id}, ${file.name}, ${file.contentType}, ${content.length}, ${content}, ${remoteId})
        RETURNING id, name, content_type AS "contentType", size`;
      return made!;
    });
    if (typeof kept === 'string') {
      // Refused after all: what was sent there is taken back.
      if (remoteId && event.remote_href) await filesThere?.remove(event.calendar_id, event.remote_href, remoteId).catch(() => {});
      return full(kept);
    }
    const row = kept;
    // A calendar file carries its files inside the event: the event goes back there.
    if (event.sync_source_id && !remoteId) await sql`UPDATE events SET dirty = true WHERE id = ${event.id}`;
    onChange?.(request.user.id);
    return reply.code(201).send({ attachment: row });
  });

  /**
   * An attached file. Pictures may show in the page; everything else downloads, and nothing it holds can run. One in
   * a calendar of Microsoft's is fetched from there the first time, and kept. A link goes to where it points.
   */
  app.get<FileParams>('/api/calendar/events/:id/attachments/:fileId', auth, async (request, reply) => {
    const event = await eventFor(request.user.id, request.params.id, 'view');
    const [file] = event && validId(request.params.fileId)
      ? await sql<{ id: string; name: string; content_type: string; content: Buffer | null; url: string | null; remote_id: string | null }[]>`
          SELECT id, name, content_type, content, url, remote_id FROM event_attachments WHERE id = ${request.params.fileId} AND event_id = ${event.id}`
      : [];
    if (!event || !file) return fail(reply, 404, 'not_found', 'File not found.');
    // A file kept as a link is followed only to a web address, however it was put there.
    if (file.url) return /^https?:\/\//i.test(file.url) ? reply.redirect(file.url, 302) : fail(reply, 404, 'not_found', 'File not found.');
    let content = file.content;
    if (!content && file.remote_id && event.remote_href && filesThere) {
      try {
        content = await filesThere.content(event.calendar_id, event.remote_href, file.remote_id);
      } catch (err) {
        return fail(reply, 502, 'not_fetched', 'The file could not be fetched: {reason}', { reason: err instanceof Error ? err.message : 'no answer' });
      }
      if (content.length <= MAX_EVENT_ATTACHMENT_BYTES) await sql`UPDATE event_attachments SET content = ${content}, size = ${content.length} WHERE id = ${file.id}`;
    }
    if (!content) return fail(reply, 404, 'not_found', 'File not found.');
    const picture = /^image\/(png|jpeg|gif|webp)$/i.test(file.content_type);
    return reply
      .header('content-type', picture ? file.content_type : 'application/octet-stream')
      .header('content-disposition', `${picture ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, no-store')
      .send(content);
  });

  /** Takes a file off an event, there as well as here. */
  app.delete<FileParams>('/api/calendar/events/:id/attachments/:fileId', auth, async (request, reply) => {
    const event = await eventFor(request.user.id, request.params.id, 'edit');
    if (!event) return noEvent(reply);
    const [file] = validId(request.params.fileId)
      ? await sql<{ id: string; remote_id: string | null }[]>`SELECT id, remote_id FROM event_attachments WHERE id = ${request.params.fileId} AND event_id = ${event.id}`
      : [];
    if (!file) return reply.code(204).send();
    if (file.remote_id && event.remote_href && filesThere) {
      try {
        await filesThere.remove(event.calendar_id, event.remote_href, file.remote_id);
      } catch (err) {
        return fail(reply, 502, 'not_removed', 'The file could not be removed there: {reason}', { reason: err instanceof Error ? err.message : 'no answer' });
      }
    }
    await sql`DELETE FROM event_attachments WHERE id = ${file.id}`;
    if (event.sync_source_id && !file.remote_id) await sql`UPDATE events SET dirty = true WHERE id = ${event.id}`;
    onChange?.(request.user.id);
    return reply.code(204).send();
  });

  /** The event an invitation was added as, if it has been. */
  app.get('/api/calendar/by-uid', auth, async (request) => {
    const uid = z.object({ uid: z.string().max(500) }).safeParse(request.query);
    if (!uid.success) return { event: null };
    // The invitation as this user added it, wherever they put it and while they can still see it there.
    const [row] = await sql<EventRow[]>`
      SELECT ${sql.unsafe(EVENT_COLUMNS)} FROM events e JOIN calendars c ON c.id = e.calendar_id
      WHERE e.user_id = ${request.user.id} AND e.uid = ${uid.data.uid} AND ${reaches(request.user.id)}`;
    return { event: row ? toEvent(row) : null };
  });

  /** Adds the events of a calendar file (.ics), as exported by other calendars, to one calendar. */
  app.post('/api/calendar/import', { ...auth, bodyLimit: 12 * 1024 * 1024 }, async (request, reply) => {
    const body = parseBody(z.object({ ics: z.string().max(10 * 1024 * 1024), calendarId: z.string().uuid() }), request.body, reply);
    if (!body) return reply;
    const calendarId = await calendarFor(request.user.id, body.calendarId);
    if (!calendarId) return fail(reply, 404, 'not_found', 'Calendar not found.');
    const parsed = parseCalendarFile(body.ics);
    if (!parsed) return fail(reply, 400, 'invalid_file', 'That file could not be read as a calendar.');
    // Only the events not in this calendar already are added to it.
    const uids = [...new Set(parsed.slice(0, 5000).map((e) => e.uid.slice(0, 500)))];
    const [there] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM events WHERE user_id = ${request.user.id} AND calendar_id = ${calendarId} AND uid = ANY(${uids})`;
    if (await calendarFull(sql, calendarId, uids.length - (there?.count ?? 0))) return fail(reply, 400, 'limit_reached', 'A calendar can hold 20,000 events. Delete old events, or use another calendar.');

    const result: CalendarImportResult = { added: 0, updated: 0, simplified: 0 };
    for (const event of parsed.slice(0, 5000)) {
      const [row] = await sql<{ fresh: boolean }[]>`
        INSERT INTO events (user_id, calendar_id, title, starts_at, ends_at, all_day, location, notes, repeat, skipped, overrides, reminder_minutes, uid)
        VALUES (${request.user.id}, ${calendarId}, ${event.title.slice(0, 300)}, ${event.start}, ${event.end}, ${event.allDay},
          ${event.location.slice(0, 500)}, ${event.notes.slice(0, 4000)}, ${event.repeat ? sql.json(event.repeat as never) : null}, ${event.skipped}, ${sql.json(event.overrides as never)}, ${event.reminderMinutes ?? null}, ${event.uid.slice(0, 500)})
        ON CONFLICT (user_id, uid) DO UPDATE SET
          title = EXCLUDED.title, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, all_day = EXCLUDED.all_day,
          location = EXCLUDED.location, notes = EXCLUDED.notes, repeat = EXCLUDED.repeat, skipped = EXCLUDED.skipped, overrides = EXCLUDED.overrides, reminder_minutes = EXCLUDED.reminder_minutes,
          calendar_id = EXCLUDED.calendar_id, updated_at = now()
        WHERE ${stillTheirs(request.user.id)}
        RETURNING (xmax = 0) AS fresh`;
      // Kept in a calendar they may no longer change: left as it is there.
      if (!row) continue;
      if (row.fresh) result.added += 1;
      else result.updated += 1;
      if (event.simplified) result.simplified += 1;
    }
    onChange?.(request.user.id);
    return result;
  });
}
