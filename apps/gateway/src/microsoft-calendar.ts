import type { Attendee, AttendeeStatus, EventRepeat } from '@dakiya/shared';
import type { CalendarRemote, Outgoing, RemoteCalendar, RemoteEvent } from './caldav.js';
import { CardDavError } from './carddav.js';
import { wallTime } from './calendar-time.js';
import type { FileAttachment, FileEvent } from './mail/invitation.js';
import { filled, say } from './said.js';

/**
 * Microsoft's calendars (Outlook.com, Hotmail, Live and Microsoft 365), through Microsoft Graph, since Microsoft
 * offers no CalDAV. Events are read in UTC and as plain text. Guests (required and optional), the organiser and the
 * reader's own answer are read, never written: the guest list is Microsoft's to change. A single date of a series
 * changed or cancelled by itself there is not brought across.
 */

const GRAPH = 'https://graph.microsoft.com/v1.0';
export const MICROSOFT_CALENDAR_SCOPE = 'https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/User.Read offline_access';
export const MICROSOFT_CONTACTS_SCOPE = 'https://graph.microsoft.com/Contacts.ReadWrite https://graph.microsoft.com/User.Read offline_access';
/** What a person is asked to allow when they connect a Microsoft account: its calendars and its contacts, at once. */
export const MICROSOFT_GRAPH_SCOPE = 'https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/Contacts.ReadWrite https://graph.microsoft.com/User.Read offline_access';
const FIELDS = 'id,changeKey,subject,body,location,isAllDay,start,end,isReminderOn,reminderMinutesBeforeStart,recurrence,lastModifiedDateTime,isCancelled,type,attendees,organizer,responseStatus,isOrganizer,responseRequested,hasAttachments';
/** Graph's answers as Dakiya says them; anything else (none, notResponded, organizer) is no answer yet. */
const RESPONSE: Record<string, AttendeeStatus> = { accepted: 'accepted', declined: 'declined', tentativelyAccepted: 'tentative' };
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
const INDEX: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, last: -1 };
const INDEX_NAME: Record<number, string> = { 1: 'first', 2: 'second', 3: 'third', 4: 'fourth', [-1]: 'last' };
const pad = (n: number) => String(n).padStart(2, '0');

interface GraphTime {
  dateTime: string;
  timeZone: string;
}

export interface GraphEvent {
  /** Whether the organiser wants answers sent to them. */
  responseRequested?: boolean;
  hasAttachments?: boolean;
  id: string;
  '@odata.etag'?: string;
  changeKey?: string;
  subject?: string;
  body?: { contentType?: string; content?: string };
  location?: { displayName?: string };
  isAllDay?: boolean;
  start: GraphTime;
  end: GraphTime;
  isReminderOn?: boolean;
  reminderMinutesBeforeStart?: number;
  recurrence?: {
    pattern: { type: string; interval?: number; daysOfWeek?: string[]; dayOfMonth?: number; month?: number; index?: string };
    range: { type: string; startDate?: string; endDate?: string; numberOfOccurrences?: number };
  } | null;
  lastModifiedDateTime?: string;
  isCancelled?: boolean;
  type?: string;
  attendees?: { type?: string; status?: { response?: string }; emailAddress?: { name?: string; address?: string } }[];
  organizer?: { emailAddress?: { name?: string; address?: string } };
  responseStatus?: { response?: string };
  isOrganizer?: boolean;
}

/** An instant Graph wrote in UTC, as asked: "2026-10-12T15:00:00.0000000". */
const utc = (time: GraphTime) => new Date(`${time.dateTime.slice(0, 19)}Z`);

/**
 * The day an all-day event falls on. Asked for in UTC, Graph may move its midnight by the event's own time zone
 * (midnight in Tokyo is 15:00 the day before in UTC), so it is rounded to the nearest midnight.
 */
const wholeDay = (time: GraphTime) => {
  const at = utc(time);
  return new Date(Math.round(at.getTime() / 86_400_000) * 86_400_000);
};

/** A Graph event as Dakiya reads events. */
export function fromGraph(event: GraphEvent): FileEvent {
  const allDay = Boolean(event.isAllDay);
  const start = allDay ? wholeDay(event.start) : utc(event.start);
  let end = allDay ? wholeDay(event.end) : utc(event.end);
  if (end.getTime() < start.getTime()) end = start;
  if (allDay && end.getTime() === start.getTime()) end = new Date(start.getTime() + 86_400_000);
  let repeat: EventRepeat | undefined;
  let simplified = false;
  const pattern = event.recurrence?.pattern;
  const range = event.recurrence?.range;
  if (pattern && range) {
    const interval = Math.min(99, Math.max(1, pattern.interval ?? 1));
    const ends = {
      ...(range.type === 'endDate' && range.endDate ? { until: `${range.endDate}T23:59:59.000Z` } : {}),
      ...(range.type === 'numbered' && range.numberOfOccurrences ? { count: Math.min(999, range.numberOfOccurrences) } : {}),
    };
    const weekdays = (pattern.daysOfWeek ?? []).map((d) => DAYS.indexOf(d.toLowerCase() as (typeof DAYS)[number])).filter((d) => d >= 0);
    if (pattern.type === 'daily') repeat = { freq: 'daily', interval, ...ends };
    else if (pattern.type === 'weekly') repeat = { freq: 'weekly', interval, ...(weekdays.length ? { weekdays: [...new Set(weekdays)].sort() } : {}), ...ends };
    else if (pattern.type === 'absoluteMonthly') repeat = { freq: 'monthly', interval, ...ends };
    else if (pattern.type === 'relativeMonthly') {
      repeat = { freq: 'monthly', interval, weekOfMonth: INDEX[pattern.index ?? 'first'] ?? 1, ...ends };
      simplified = weekdays.length > 1;
    } else if (pattern.type === 'absoluteYearly' || pattern.type === 'relativeYearly') {
      repeat = { freq: 'yearly', interval, ...ends };
      simplified = pattern.type === 'relativeYearly';
    }
  }
  const reminder = event.isReminderOn && typeof event.reminderMinutesBeforeStart === 'number' ? Math.min(40_320, Math.max(0, event.reminderMinutesBeforeStart)) : undefined;
  const organizer = event.organizer?.emailAddress?.address?.trim().toLowerCase();
  // Rooms and equipment booked for it are not people to show.
  const attendees = (event.attendees ?? []).flatMap((a): Attendee[] => {
    const email = a.emailAddress?.address?.trim().toLowerCase();
    if (!email?.includes('@') || a.type === 'resource' || email === organizer) return [];
    const name = a.emailAddress?.name?.trim();
    return [{ email, ...(name && name.toLowerCase() !== email ? { name: name.slice(0, 120) } : {}), status: RESPONSE[a.status?.response ?? ''] ?? 'needs-action', ...(a.type === 'optional' ? { optional: true } : {}) }];
  }).slice(0, 200);
  // Invited and not answered yet ("none", "notResponded") is waiting for an answer, not no invitation at all.
  const mine = event.isOrganizer === false && attendees.length > 0 ? (RESPONSE[event.responseStatus?.response ?? ''] ?? 'needs-action') : undefined;
  return {
    uid: event.id,
    title: (event.subject ?? '').trim() || '(no title)',
    start: start.toISOString(),
    end: end.toISOString(),
    allDay,
    location: (event.location?.displayName ?? '').trim(),
    notes: (event.body?.content ?? '').trim(),
    ...(repeat ? { repeat } : {}),
    ...(reminder !== undefined ? { reminderMinutes: reminder } : {}),
    skipped: [],
    overrides: [],
    simplified,
    ...(attendees.length > 0 ? { attendees, ...(organizer?.includes('@') ? { organizer } : {}) } : {}),
    ...(mine ? { myStatus: mine } : {}),
  };
}

/** An event as Graph takes it. A repeating timed event keeps to the owner's time zone; anything else is written in UTC. */
export function toGraph(event: FileEvent, timeZone: string): Record<string, unknown> {
  const zone = event.allDay || !event.repeat ? 'UTC' : timeZone;
  const wall = (instant: Date) => (zone === 'UTC' ? { year: instant.getUTCFullYear(), month: instant.getUTCMonth(), day: instant.getUTCDate(), hour: instant.getUTCHours(), minute: instant.getUTCMinutes(), second: instant.getUTCSeconds() } : wallTime(instant, zone));
  const date = (w: { year: number; month: number; day: number }) => `${w.year}-${pad(w.month + 1)}-${pad(w.day)}`;
  const at = (instant: Date): GraphTime => {
    const w = wall(instant);
    return { dateTime: event.allDay ? `${date(w)}T00:00:00` : `${date(w)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}`, timeZone: zone };
  };
  const start = new Date(event.start);
  const first = wall(start);
  const weekday = new Date(Date.UTC(first.year, first.month, first.day)).getUTCDay();
  let recurrence: GraphEvent['recurrence'] = null;
  const repeat = event.repeat;
  if (repeat) {
    const interval = repeat.interval || 1;
    const pattern =
      repeat.freq === 'daily'
        ? { type: 'daily', interval }
        : repeat.freq === 'weekly'
          ? { type: 'weekly', interval, daysOfWeek: (repeat.weekdays?.length ? repeat.weekdays : [weekday]).map((d) => DAYS[d]!), firstDayOfWeek: 'monday' }
          : repeat.freq === 'monthly'
            ? repeat.weekOfMonth
              ? { type: 'relativeMonthly', interval, daysOfWeek: [DAYS[weekday]!], index: INDEX_NAME[repeat.weekOfMonth] ?? 'first' }
              : { type: 'absoluteMonthly', interval, dayOfMonth: first.day }
            : { type: 'absoluteYearly', interval, dayOfMonth: first.day, month: first.month + 1 };
    const range = repeat.until
      ? { type: 'endDate', startDate: date(first), endDate: date(wall(new Date(repeat.until))) }
      : repeat.count
        ? { type: 'numbered', startDate: date(first), numberOfOccurrences: repeat.count }
        : { type: 'noEnd', startDate: date(first) };
    recurrence = { pattern, range: { ...range, recurrenceTimeZone: zone } as never };
  }
  const reminder = event.reminderMinutes;
  return {
    subject: event.title,
    body: { contentType: 'text', content: event.notes },
    location: { displayName: event.location },
    isAllDay: event.allDay,
    start: at(start),
    end: at(new Date(event.end)),
    // A time on the day of an all-day event (a negative reminder) is not something Graph can say; its own stays.
    ...(reminder === undefined ? { isReminderOn: false } : reminder >= 0 ? { isReminderOn: true, reminderMinutesBeforeStart: reminder } : {}),
    recurrence,
  };
}

export class MicrosoftCalendarRemote implements CalendarRemote {
  /** Events read by the last listing of each calendar, so fetching them asks nothing more. */
  private readonly listed = new Map<string, GraphEvent>();

  constructor(
    private readonly token: () => Promise<string>,
    private readonly doFetch: typeof fetch = fetch,
  ) {}

  private async call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    let response: Response;
    try {
      response = await this.doFetch(url, {
        method,
        headers: {
          authorization: `Bearer ${await this.token()}`,
          prefer: 'outlook.timezone="UTC", outlook.body-content-type="text"',
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new CardDavError(filled(say('Microsoft\'s calendar could not be reached: {reason}.'), { reason: err instanceof Error ? err.message : 'no answer' }));
    }
    if (response.status === 401) throw new CardDavError(say('Microsoft no longer lets Dakiya into the calendar: sign in with Microsoft again.'), 401);
    return response;
  }

  /** `doing` is the whole message, marked with say(), with a `{reason}`: Microsoft's own words, or its status. */
  private async json<T>(response: Response, doing: string): Promise<T> {
    if (!response.ok) {
      const detail = ((await response.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message;
      throw new CardDavError(filled(doing, { reason: detail?.slice(0, 200) || String(response.status) }), response.status);
    }
    return (await response.json()) as T;
  }

  async discover(): Promise<RemoteCalendar[]> {
    const data = await this.json<{ value: { id: string; name: string; hexColor?: string; canEdit?: boolean }[] }>(
      await this.call('GET', `${GRAPH}/me/calendars?$select=id,name,hexColor,canEdit&$top=100`),
      say('Microsoft\'s calendar would not list its calendars: {reason}.'),
    );
    return data.value.map((c) => ({
      href: `${GRAPH}/me/calendars/${encodeURIComponent(c.id)}`,
      name: (c.name || 'Calendar').slice(0, 60),
      ...(/^#[0-9a-f]{6}$/i.test(c.hexColor ?? '') ? { color: c.hexColor!.toLowerCase() } : {}),
      writable: c.canEdit !== false,
    }));
  }

  private hrefOf(event: GraphEvent) {
    return `${GRAPH}/me/events/${encodeURIComponent(event.id)}`;
  }

  async list(calendar: string): Promise<Map<string, string>> {
    const events = new Map<string, string>();
    let next: string | undefined = `${calendar}/events?$select=${FIELDS}&$top=200`;
    // At most 5,000 events, in pages of 200.
    for (let page = 0; next && page < 25; page += 1) {
      const data: { value: GraphEvent[]; '@odata.nextLink'?: string } = await this.json(await this.call('GET', next), say('Microsoft\'s calendar would not list its events: {reason}.'));
      for (const event of data.value) {
        if (event.isCancelled) continue;
        const href = this.hrefOf(event);
        this.listed.set(href, event);
        events.set(href, event['@odata.etag'] ?? event.changeKey ?? '');
      }
      next = data['@odata.nextLink'];
    }
    return events;
  }

  private remote(event: GraphEvent): RemoteEvent {
    const changed = event.lastModifiedDateTime ? new Date(event.lastModifiedDateTime) : undefined;
    return {
      href: this.hrefOf(event),
      etag: event['@odata.etag'] ?? event.changeKey ?? '',
      data: JSON.stringify(event),
      event: fromGraph(event),
      ...(changed && !Number.isNaN(changed.getTime()) ? { changedAt: changed } : {}),
    };
  }

  async fetch(_calendar: string, hrefs: string[]): Promise<RemoteEvent[]> {
    const found: RemoteEvent[] = [];
    for (const href of hrefs) {
      let event = this.listed.get(href);
      if (!event) {
        const response = await this.call('GET', `${href}?$select=${FIELDS}`);
        if (response.status === 404) continue;
        event = await this.json<GraphEvent>(response, say('Microsoft\'s calendar would not give the event: {reason}.'));
      }
      const remote = this.remote(event);
      // Its files, without their bytes: those are fetched when opened. A list that cannot be read leaves them as they were.
      const files = event.hasAttachments ? await this.attachments(href).catch(() => undefined) : [];
      if (files) remote.event.attachments = files;
      found.push(remote);
    }
    return found;
  }

  async put(calendar: string, outgoing: Outgoing, original?: { href: string; etag: string | null; data: string | null }) {
    const body: Partial<ReturnType<typeof toGraph>> = toGraph(outgoing.event, outgoing.timeZone);
    if (original?.data) {
      // Only what was changed here is sent. The text holds a Teams meeting's link, which plain text written over it ends;
      // and a repeat may say more than Dakiya keeps of it.
      const before = fromGraph(JSON.parse(original.data) as GraphEvent);
      const was = toGraph({ ...before, title: before.title.slice(0, 300), location: before.location.slice(0, 500), notes: before.notes.slice(0, 4000) }, outgoing.timeZone);
      const same = (key: keyof typeof was) => JSON.stringify(was[key]) === JSON.stringify(body[key]);
      for (const key of ['body', 'location'] as const) if (same(key)) delete body[key];
      const dates = ['start', 'end', 'isAllDay', 'recurrence'] as const;
      if (dates.every(same)) for (const key of dates) delete body[key];
    }
    const response = original
      ? await this.call('PATCH', original.href, body, original.etag ? { 'if-match': original.etag } : {})
      : await this.call('POST', `${calendar}/events`, body);
    if (response.status === 412) return 'conflict' as const;
    const event = await this.json<GraphEvent>(response, say('Microsoft\'s calendar would not take the event: {reason}.'));
    const remote = this.remote(event);
    return { href: remote.href, etag: remote.etag, data: remote.data };
  }

  /**
   * Answers an invitation in the calendar as Microsoft does: it records the answer and, unless the organiser asked for
   * none, tells them. A declined event leaves the calendar there.
   */
  async respond(href: string, response: 'accepted' | 'declined' | 'tentative', sendResponse: boolean): Promise<void> {
    const action = { accepted: 'accept', declined: 'decline', tentative: 'tentativelyAccept' }[response];
    const answered = await this.call('POST', `${href}/${action}`, { sendResponse });
    if (!answered.ok) await this.json(answered, say('Microsoft\'s calendar would not take the answer: {reason}.'));
  }

  /** The files attached to an event there, without their contents; pictures placed in its text are left out. */
  async attachments(href: string): Promise<FileAttachment[]> {
    const data = await this.json<{ value: { id: string; name?: string; contentType?: string; size?: number; isInline?: boolean; '@odata.type'?: string }[] }>(
      await this.call('GET', `${href}/attachments?$select=id,name,contentType,size,isInline`),
      say('Microsoft\'s calendar would not list the event\'s files: {reason}.'),
    );
    return data.value
      .filter((a) => !a.isInline && a['@odata.type'] !== '#microsoft.graph.referenceAttachment')
      .map((a) => ({ remoteId: a.id, name: (a.name ?? 'attachment').slice(0, 255), contentType: a.contentType || 'application/octet-stream', size: a.size ?? 0 }));
  }

  /** One attached file's bytes. */
  async attachmentContent(href: string, remoteId: string): Promise<Buffer> {
    const response = await this.call('GET', `${href}/attachments/${encodeURIComponent(remoteId)}/$value`);
    if (!response.ok) await this.json(response, say('Microsoft\'s calendar would not give the file: {reason}.'));
    return Buffer.from(await response.arrayBuffer());
  }

  /**
   * Attaches a file to an event there, returning Microsoft's id for it. Up to 3 MB goes in one request; anything
   * larger in pieces through an upload session, as Microsoft requires.
   */
  async addAttachment(href: string, file: { name: string; contentType: string; content: Buffer }): Promise<string> {
    if (file.content.length <= 3 * 1024 * 1024) {
      const made = await this.json<{ id: string }>(
        await this.call('POST', `${href}/attachments`, { '@odata.type': '#microsoft.graph.fileAttachment', name: file.name, contentType: file.contentType, contentBytes: file.content.toString('base64') }),
        say('Microsoft\'s calendar would not take the file: {reason}.'),
      );
      return made.id;
    }
    const session = await this.json<{ uploadUrl: string }>(
      await this.call('POST', `${href}/attachments/createUploadSession`, { AttachmentItem: { attachmentType: 'file', name: file.name, size: file.content.length, contentType: file.contentType } }),
      say('Microsoft\'s calendar would not take the file: {reason}.'),
    );
    const PIECE = 3 * 1024 * 1024;
    let last: Response | undefined;
    for (let at = 0; at < file.content.length; at += PIECE) {
      const piece = file.content.subarray(at, Math.min(at + PIECE, file.content.length));
      // The upload address carries its own permission; it is sent no sign-in.
      last = await this.doFetch(session.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream', 'content-range': `bytes ${at}-${at + piece.length - 1}/${file.content.length}` },
        body: piece,
        signal: AbortSignal.timeout(60_000),
      });
      if (!last.ok) throw new CardDavError(filled(say('Microsoft\'s calendar would not take the file ({status}).'), { status: last.status }), last.status);
    }
    // The finished upload says where the attachment is: .../attachments('id').
    const location = last?.headers.get('location') ?? '';
    return /attachments\('([^']+)'\)/.exec(location)?.[1] ?? /attachments\/([^/?]+)/.exec(location)?.[1] ?? '';
  }

  async removeAttachment(href: string, remoteId: string): Promise<void> {
    const response = await this.call('DELETE', `${href}/attachments/${encodeURIComponent(remoteId)}`);
    if (!response.ok && response.status !== 404) await this.json(response, say('Microsoft\'s calendar would not remove the file: {reason}.'));
  }

  async remove(href: string): Promise<void> {
    const response = await this.call('DELETE', href);
    if (!response.ok && response.status !== 404 && response.status !== 410) await this.json(response, say('Microsoft\'s calendar would not delete the event: {reason}.'));
  }

  /**
   * The calendar's most recently changed event and when. New and changed events show in it; a deletion does not, and
   * waits for the quarter-hourly sync (or Microsoft's own notice, where Dakiya gets those).
   */
  async fingerprint(calendar: string): Promise<string | undefined> {
    try {
      const response = await this.call('GET', `${calendar}/events?$select=id,lastModifiedDateTime&$orderby=lastModifiedDateTime desc&$top=1`);
      if (!response.ok) return undefined;
      const [latest] = ((await response.json()) as { value?: { id: string; lastModifiedDateTime?: string }[] }).value ?? [];
      return latest ? `${latest.id}@${latest.lastModifiedDateTime ?? ''}` : 'empty';
    } catch {
      return undefined;
    }
  }

  /**
   * Asks Microsoft to say at `url` the moment an event of the calendar is made, changed or deleted, until `until`
   * (Microsoft allows under three days). Microsoft first checks the address answers, so it must be public.
   */
  async subscribe(calendar: string, url: string, secret: string, until: Date): Promise<{ id: string; expires: Date }> {
    // Microsoft names what to watch by its path, with the calendar's id as Microsoft wrote it, not as it goes in an address.
    const resource = `${decodeURIComponent(calendar.slice(GRAPH.length + 1))}/events`;
    const data = await this.json<{ id: string; expirationDateTime: string }>(
      await this.call('POST', `${GRAPH}/subscriptions`, {
        changeType: 'created,updated,deleted',
        notificationUrl: url,
        lifecycleNotificationUrl: url,
        resource,
        expirationDateTime: until.toISOString(),
        clientState: secret,
      }),
      say('Microsoft\'s calendar would not tell Dakiya of changes: {reason}.'),
    );
    return { id: data.id, expires: new Date(data.expirationDateTime) };
  }

  /** Makes a subscription last until `until`. Undefined when Microsoft no longer has it, to be made again. */
  async renew(id: string, until: Date): Promise<Date | undefined> {
    const response = await this.call('PATCH', `${GRAPH}/subscriptions/${encodeURIComponent(id)}`, { expirationDateTime: until.toISOString() });
    if (response.status === 404) return undefined;
    return new Date((await this.json<{ expirationDateTime: string }>(response, say('Microsoft\'s calendar would not keep telling Dakiya of changes: {reason}.'))).expirationDateTime);
  }

  async unsubscribe(id: string): Promise<void> {
    await this.call('DELETE', `${GRAPH}/subscriptions/${encodeURIComponent(id)}`).catch(() => undefined);
  }
}
