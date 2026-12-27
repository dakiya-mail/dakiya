import { randomUUID } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import ICAL from 'ical.js';
import { CardDavClient, CardDavError, escapeXml, hrefIn, responses, type DavAuth } from './carddav.js';
import { parseCalendarFile, type FileEvent } from './mail/invitation.js';
import { filled, say } from './said.js';

/**
 * Calendars elsewhere, as Dakiya keeps them in step: the calendars an account has, the events in each with their
 * versions, and writing and deleting events. Two kinds: CalDAV (RFC 4791: iCloud, Yahoo, a mail server's own such as
 * mailcow's SOGo, Google's for whoever signs in with Google), and Microsoft's calendar API (microsoft-calendar.ts).
 */

/** One calendar of the account there. */
export interface RemoteCalendar {
  href: string;
  name: string;
  /** `#rrggbb`, when the server says. */
  color?: string;
  /** Whether the account may change it there; one it may only look at is only looked at here. */
  writable: boolean;
}

/** One event there, read in full: where it is, its version, the event as the server keeps it, and as Dakiya reads it. */
export interface RemoteEvent {
  href: string;
  etag: string;
  data: string;
  event: FileEvent;
  /** When the server says it last changed, if it does. */
  changedAt?: Date;
}

/** What is written for an event, made from it in Dakiya and, for one already there, what the server kept of it. */
export interface Outgoing {
  /** The event as an iCalendar file, from Dakiya's own fields. */
  ics: string;
  event: FileEvent;
  /** The time zone a repeating timed event keeps to. */
  timeZone: string;
  /** Its attachments there have not been read yet: the server's own are kept as they are. */
  keepAttachments?: boolean;
}

export interface CalendarRemote {
  discover(): Promise<RemoteCalendar[]>;
  /** Every event of a calendar, by address, with its version. */
  list(calendar: string): Promise<Map<string, string>>;
  fetch(calendar: string, hrefs: string[]): Promise<RemoteEvent[]>;
  /**
   * Writes an event: over what is there (`original`, with the version last seen), or as a new one in the calendar.
   * Returns where it is now and its version, or 'conflict' when it changed there in the meantime.
   */
  put(calendar: string, outgoing: Outgoing, original?: { href: string; etag: string | null; data: string | null }): Promise<{ href: string; etag: string; data: string } | 'conflict'>;
  remove(href: string): Promise<void>;
  /**
   * A short word the calendar says of itself that changes whenever anything in it changes, to check cheaply every
   * minute; undefined when it says none, and then only the quarter-hourly sync finds changes.
   */
  fingerprint(calendar: string): Promise<string | undefined>;
}

/** Properties of an event that Dakiya writes; everything else on the event there is kept as it was. */
const MANAGED = new Set(['uid', 'dtstamp', 'dtstart', 'dtend', 'duration', 'summary', 'location', 'description', 'rrule', 'rdate', 'exdate', 'sequence', 'last-modified', 'created', 'attendee', 'organizer', 'attach']);

/**
 * The event as it goes back to the server: Dakiya's own version of it, plus everything the server's copy held that
 * Dakiya does not show (a video call link, categories, colours, other apps' own properties). The guests on the
 * server's copy stay as they are there, and so do its reminders unless the reminder was changed here. Given the event
 * as Dakiya has it, so do its words and its dates where they were not changed: Dakiya keeps less than the server may
 * (long notes, "the 1st and the 15th"), and what it could not keep must not be lost for a changed title.
 */
export function mergeIcs(ours: string, original: string | null, keepAlarms: boolean, keepAttachments = false, event?: FileEvent): string {
  if (!original) return ours;
  let theirs: InstanceType<typeof ICAL.Component>;
  let mine: InstanceType<typeof ICAL.Component>;
  try {
    theirs = new ICAL.Component(ICAL.parse(original));
    mine = new ICAL.Component(ICAL.parse(ours));
  } catch {
    return ours;
  }
  const master = (calendar: InstanceType<typeof ICAL.Component>) => calendar.getAllSubcomponents('vevent').find((v) => !v.hasProperty('recurrence-id'));
  const a = master(mine);
  const b = master(theirs);
  if (!a || !b) return ours;
  const theirGuests = b.getAllProperties('attendee').length > 0;
  if (theirGuests) {
    a.removeAllProperties('attendee');
    a.removeAllProperties('organizer');
  }
  const was = event ? parseCalendarFile(original)?.find((e) => e.uid === event.uid) ?? parseCalendarFile(original)?.[0] : undefined;
  const same = event && was ? unchangedIn(event, was) : new Set<string>();
  for (const name of same) a.removeAllProperties(name);
  if (same.has('dtstart')) {
    // The dates changed by themselves, and the time zones all of them are in, go with the dates.
    for (const changed of mine.getAllSubcomponents('vevent')) if (changed !== a) mine.removeSubcomponent(changed);
    for (const changed of theirs.getAllSubcomponents('vevent')) if (changed !== b) mine.addSubcomponent(new ICAL.Component(changed.toJSON() as never));
    const zones = theirs.getAllSubcomponents('vtimezone');
    const named = new Set(zones.map((zone) => String(zone.getFirstPropertyValue('tzid'))));
    for (const zone of mine.getAllSubcomponents('vtimezone')) if (named.has(String(zone.getFirstPropertyValue('tzid')))) mine.removeSubcomponent(zone);
    for (const zone of zones) mine.addSubcomponent(new ICAL.Component(zone.toJSON() as never));
  }
  // Attachments are Dakiya's to write once it has read them there; until then the server's stay.
  if (keepAttachments) a.removeAllProperties('attach');
  for (const property of b.getAllProperties()) {
    const guest = property.name === 'attendee' || property.name === 'organizer';
    if (MANAGED.has(property.name) && !same.has(property.name) && !(guest && theirGuests) && !(keepAttachments && property.name === 'attach')) continue;
    if (!MANAGED.has(property.name) && a.hasProperty(property.name)) continue;
    a.addProperty(new ICAL.Property(property.toJSON() as never));
  }
  if (keepAlarms) {
    a.removeAllSubcomponents('valarm');
    for (const alarm of b.getAllSubcomponents('valarm')) a.addSubcomponent(new ICAL.Component(alarm.toJSON() as never));
  }
  return mine.toString().replace(/\r?\n/g, '\r\n') + '\r\n';
}

/** What an event's dates are, in one word to compare: the same however its parts are ordered. */
const datesOf = (event: FileEvent) =>
  JSON.stringify([
    event.start,
    event.end,
    event.allDay,
    event.repeat ? Object.entries(event.repeat).filter(([, value]) => value !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)) : null,
    [...event.skipped].sort(),
    event.overrides.map((o) => [o.original, o.start, o.end, o.title ?? null, o.location ?? null, o.notes ?? null]).sort(),
  ]);

/** The properties of an event's file that still say what Dakiya has, cut as Dakiya cuts them (calendar-sync.ts, take). */
function unchangedIn(event: FileEvent, was: FileEvent): Set<string> {
  const same = new Set<string>();
  if (event.title === (was.title.slice(0, 300) || '(no title)')) same.add('summary');
  if (event.location === was.location.slice(0, 500)) same.add('location');
  if (event.notes === was.notes.slice(0, 4000)) same.add('description');
  if (datesOf(event) === datesOf(was)) for (const name of ['dtstart', 'dtend', 'duration', 'rrule', 'rdate', 'exdate']) same.add(name);
  return same;
}

/** When an event file says its event last changed (LAST-MODIFIED, else DTSTAMP), or undefined. */
export function changedAtOf(ics: string): Date | undefined {
  const unfolded = ics.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '');
  const value = /^LAST-MODIFIED(?:;[^:]*)?:(\d{8}T\d{6}Z)$/im.exec(unfolded)?.[1] ?? /^DTSTAMP(?:;[^:]*)?:(\d{8}T\d{6}Z)$/im.exec(unfolded)?.[1];
  if (!value) return undefined;
  const date = new Date(value.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** A parser that keeps attributes, for <c:comp name="VEVENT"/>. */
const withAttributes = new XMLParser({ removeNSPrefix: true, ignoreAttributes: false, attributeNamePrefix: '@', isArray: (name) => ['response', 'propstat', 'href', 'comp', 'privilege'].includes(name) });

const has = (value: unknown, key: string) => Boolean(value && typeof value === 'object' && key in (value as object));

/** `#rrggbb` from a calendar-color such as `#FF2968FF`, or undefined. */
const colorOf = (value: unknown) => {
  const text = typeof value === 'string' ? value : typeof value === 'object' && value && '#text' in value ? String((value as { '#text': unknown })['#text']) : '';
  const match = /^#([0-9a-f]{6})/i.exec(text.trim());
  return match ? `#${match[1]!.toLowerCase()}` : undefined;
};

export class CalDavRemote implements CalendarRemote {
  private readonly dav: CardDavClient;

  constructor(
    auth: DavAuth,
    private readonly start: string,
    opts: { allowHttp?: boolean; fetch?: typeof fetch } = {},
  ) {
    this.dav = new CardDavClient(auth, { ...opts, what: 'calendar' });
  }

  /** The calendars there that hold events: from the server's address, its well-known address, or a calendar's own. */
  async discover(): Promise<RemoteCalendar[]> {
    const base = new URL(this.start);
    const tries = base.pathname === '/' || base.pathname === '' ? [new URL('/.well-known/caldav', base).toString(), base.toString()] : [base.toString()];
    // Why the server could not be asked at all (not reached, not https, not on the public internet): said in place of
    // "none found" when no address there leads anywhere, as that is the reason.
    let unasked: CardDavError | undefined;
    for (const url of tries) {
      let found: { href: string; props: Record<string, unknown> }[];
      try {
        found = await this.dav.propfind(url, '0', '<d:current-user-principal/><c:calendar-home-set/><d:resourcetype/>');
      } catch (err) {
        if (err instanceof CardDavError && err.status === 401) throw err;
        if (err instanceof CardDavError && err.status === undefined) unasked ??= err;
        continue;
      }
      const here = found[0];
      if (!here) continue;
      if (has(here.props.resourcetype, 'calendar')) {
        const [one] = await this.calendarsAt(url, '0');
        if (one) return [one];
        continue;
      }
      let home = hrefIn(here.props['calendar-home-set']);
      if (!home) {
        const principal = hrefIn(here.props['current-user-principal']);
        if (!principal) continue;
        const [who] = await this.dav.propfind(new URL(principal, url).toString(), '0', '<c:calendar-home-set/>');
        home = hrefIn(who?.props['calendar-home-set']);
      }
      if (!home) continue;
      const calendars = await this.calendarsAt(new URL(home, url).toString(), '1');
      if (calendars.length > 0) return calendars;
    }
    throw unasked ?? new CardDavError(say('No calendar was found there. Check the server address.'));
  }

  /** The calendars of events at an address: itself (depth 0) or what is in it (depth 1). */
  private async calendarsAt(url: string, depth: '0' | '1'): Promise<RemoteCalendar[]> {
    const response = await this.dav.request('PROPFIND', url, {
      depth,
      body:
        `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ical="http://apple.com/ns/ical/">` +
        `<d:prop><d:resourcetype/><d:displayname/><ical:calendar-color/><c:supported-calendar-component-set/><d:current-user-privilege-set/></d:prop></d:propfind>`,
    });
    if (response.status !== 207) throw new CardDavError(filled(say('The calendar\'s server answered {status}.'), { status: response.status }), response.status);
    const doc = withAttributes.parse(await response.text()) as {
      multistatus?: { response?: { href?: string[]; propstat?: { prop?: Record<string, unknown>; status?: string }[] }[] };
    };
    return (doc.multistatus?.response ?? []).flatMap((r): RemoteCalendar[] => {
      const href = r.href?.[0];
      if (!href) return [];
      const ok = (r.propstat ?? []).filter((p) => !p.status || /\s200\s/.test(p.status));
      const props = Object.assign({}, ...ok.map((p) => p.prop ?? {})) as Record<string, unknown>;
      if (!has(props.resourcetype, 'calendar')) return [];
      // A calendar of tasks only, or of reminders, is not one of events.
      const comps = (props['supported-calendar-component-set'] as { comp?: { '@name'?: string }[] } | undefined)?.comp;
      if (comps && comps.length > 0 && !comps.some((c) => String(c['@name']).toUpperCase() === 'VEVENT')) return [];
      const privileges = props['current-user-privilege-set'];
      const writable = privileges === undefined || privileges === '' || /"(write|write-content|all|bind)"/.test(JSON.stringify(privileges));
      const name = typeof props.displayname === 'string' && props.displayname.trim() ? props.displayname.trim() : 'Calendar';
      const color = colorOf(props['calendar-color']);
      return [{ href: new URL(String(href), url).toString(), name: name.slice(0, 60), ...(color ? { color } : {}), writable }];
    });
  }

  async list(calendar: string): Promise<Map<string, string>> {
    const body =
      `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">` +
      `<d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter></c:calendar-query>`;
    const response = await this.dav.request('REPORT', calendar, { depth: '1', body });
    if (response.status !== 207) throw new CardDavError(filled(say('The calendar\'s server answered {status} when asked for its events.'), { status: response.status }), response.status);
    const events = new Map<string, string>();
    for (const r of responses(await response.text())) {
      const url = new URL(r.href, calendar).toString();
      if (url.replace(/\/$/, '') === calendar.replace(/\/$/, '')) continue;
      events.set(url, String(r.props.getetag ?? ''));
    }
    return events;
  }

  async fetch(calendar: string, hrefs: string[]): Promise<RemoteEvent[]> {
    if (hrefs.length === 0) return [];
    const body =
      `<?xml version="1.0" encoding="utf-8"?><c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">` +
      `<d:prop><d:getetag/><c:calendar-data/></d:prop>${hrefs.map((h) => `<d:href>${escapeXml(new URL(h).pathname)}</d:href>`).join('')}</c:calendar-multiget>`;
    const response = await this.dav.request('REPORT', calendar, { depth: '1', body });
    if (response.status !== 207) throw new CardDavError(filled(say('The calendar\'s server answered {status} when asked for events.'), { status: response.status }), response.status);
    return responses(await response.text()).flatMap((r): RemoteEvent[] => {
      const data = r.props['calendar-data'];
      if (typeof data !== 'string' || !data.includes('BEGIN:VCALENDAR')) return [];
      const event = parseCalendarFile(data)?.[0];
      if (!event) return [];
      const changedAt = changedAtOf(data);
      return [{ href: new URL(r.href, calendar).toString(), etag: String(r.props.getetag ?? ''), data, event, ...(changedAt ? { changedAt } : {}) }];
    });
  }

  async put(calendar: string, outgoing: Outgoing, original?: { href: string; etag: string | null; data: string | null }) {
    const before = original?.data ? parseCalendarFile(original.data)?.[0] : undefined;
    // The server's reminders stay unless the reminder was changed here.
    const keepAlarms = before !== undefined && before.reminderMinutes === outgoing.event.reminderMinutes;
    const data = mergeIcs(outgoing.ics, original?.data ?? null, keepAlarms, outgoing.keepAttachments === true, outgoing.event);
    const href = original?.href ?? new URL(`${randomUUID()}.ics`, calendar.endsWith('/') ? calendar : `${calendar}/`).toString();
    const response = await this.dav.request('PUT', href, {
      body: data,
      headers: original ? (original.etag ? { 'if-match': original.etag } : {}) : { 'if-none-match': '*' },
    });
    if (response.status === 412) return 'conflict' as const;
    if (response.status >= 300) throw new CardDavError(filled(say('The calendar\'s server would not take the event ({status}).'), { status: response.status }), response.status);
    return { href, etag: response.headers.get('etag') ?? '', data };
  }

  async remove(href: string): Promise<void> {
    const response = await this.dav.request('DELETE', href);
    if (response.status >= 300 && response.status !== 404 && response.status !== 410) throw new CardDavError(filled(say('The calendar\'s server would not delete the event ({status}).'), { status: response.status }), response.status);
  }

  /** The calendar's ctag (iCloud, SOGo, Google, Yahoo) or sync-token, which changes with any change in it. */
  async fingerprint(calendar: string): Promise<string | undefined> {
    try {
      const [here] = await this.dav.propfind(calendar, '0', '<cs:getctag/><d:sync-token/>');
      const value = here?.props.getctag ?? here?.props['sync-token'];
      return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
    } catch {
      return undefined;
    }
  }
}
