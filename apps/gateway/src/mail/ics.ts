import { repeatToRrule, type Attendee, type EventOverride, type EventRepeat } from '@dakiya/shared';
import { vtimezone, wallTime } from '../calendar-time.js';

export interface IcsEvent {
  /** REQUEST invites or updates; REPLY answers; CANCEL calls it off. Absent in a calendar file, which is no message. */
  method?: 'REQUEST' | 'REPLY' | 'CANCEL' | undefined;
  uid: string;
  /** Goes up each time the organiser changes the event, so mail apps know which version is newest. */
  sequence: number;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  location?: string | undefined;
  description?: string | undefined;
  /** Whoever organises it. Required in a message; left out of a calendar file for an event without guests. */
  organizer?: { email: string; name?: string | undefined } | undefined;
  attendees: Attendee[];
  repeat?: EventRepeat | null | undefined;
  /** Starts of occurrences that do not happen. */
  skipped?: Date[] | undefined;
  /** Single dates changed by themselves. */
  overrides?: EventOverride[] | undefined;
  /** Minutes before it starts; negative for a time on the day of an all-day event. */
  reminderMinutes?: number | undefined;
  /**
   * The owner's time zone. A repeating event at a time is written in it, so it keeps to that zone's clock
   * (and weekday) through changes of the clocks, rather than to a fixed moment in UTC.
   */
  timeZone?: string | undefined;
  /** Files attached to it: written inline by their bytes, or as a link. */
  attachments?: { name: string; contentType: string; content?: Buffer | null | undefined; url?: string | null | undefined }[] | undefined;
}

const escapeText = (text: string) => text.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1');
const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const utcStamp = (d: Date) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
const dateStamp = (d: Date) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
/** A name in a parameter: quoted, with nothing that could end the quote or the line. */
const param = (text: string) => `"${text.replace(/["\r\n]/g, '')}"`;
/** An address is only ever written after "mailto:", so it must not carry anything that would start a new line or property. */
const address = (email: string) => email.replace(/[\s<>"',;:\\]/g, '');

const STATUS = { 'needs-action': 'NEEDS-ACTION', accepted: 'ACCEPTED', declined: 'DECLINED', tentative: 'TENTATIVE' } as const;

/** Lines longer than 75 bytes are folded onto continuation lines, as the format requires. */
function fold(line: string): string {
  // Plain ASCII (as an attached file's base64 is) is cut every 75 characters at once, however long the line.
  if (line.length > 75 && /^[\x20-\x7e]*$/.test(line)) {
    const pieces = [line.slice(0, 75)];
    for (let at = 75; at < line.length; at += 74) pieces.push(line.slice(at, at + 74));
    return pieces.join('\r\n ');
  }
  const bytes = Buffer.from(line);
  if (bytes.length <= 75) return line;
  const pieces: string[] = [];
  let rest = line;
  while (Buffer.byteLength(rest) > 75) {
    // Cut on a character boundary at or below the limit.
    let cut = Math.min(rest.length, 75);
    while (Buffer.byteLength(rest.slice(0, cut)) > (pieces.length ? 74 : 75)) cut -= 1;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  pieces.push(rest);
  return pieces.join('\r\n ');
}

/** The VEVENT components for an event: the event itself, then each of its dates changed by themselves. */
function veventLines(event: IcsEvent, now: Date): string[] {
  const zone = !event.allDay && event.repeat && event.timeZone ? event.timeZone : undefined;
  const localStamp = (d: Date) => {
    const w = wallTime(d, zone!);
    return `${w.year}${pad(w.month + 1)}${pad(w.day)}T${pad(w.hour)}${pad(w.minute)}${pad(w.second)}`;
  };
  // A time, as the event is written: a date for all-day events, the owner's clock for a repeating timed one, else UTC.
  const time = (name: string, d: Date) =>
    event.allDay ? `${name};VALUE=DATE:${dateStamp(d)}` : zone ? `${name};TZID=${zone}:${localStamp(d)}` : `${name}:${utcStamp(d)}`;

  const repeat = event.repeat;
  const firstWall = zone ? wallTime(event.start, zone) : undefined;
  const first = firstWall
    ? { year: firstWall.year, month: firstWall.month, day: firstWall.day }
    : { year: event.start.getUTCFullYear(), month: event.start.getUTCMonth(), day: event.start.getUTCDate() };
  const rule = repeat ? [`RRULE:${repeatToRrule(repeat, first, repeat.until ? (event.allDay ? dateStamp(new Date(repeat.until)) : utcStamp(new Date(repeat.until))) : undefined)}`] : [];
  const alarm =
    event.reminderMinutes === undefined
      ? []
      : [
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          `DESCRIPTION:${escapeText(event.title)}`,
          `TRIGGER:${event.reminderMinutes >= 0 ? `-PT${event.reminderMinutes}M` : `PT${-event.reminderMinutes}M`}`,
          'END:VALARM',
        ];
  const people = [
    ...(event.organizer ? [`ORGANIZER${event.organizer.name ? `;CN=${param(event.organizer.name)}` : ''}:mailto:${address(event.organizer.email)}`] : []),
    ...event.attendees.map(
      (a) => `ATTENDEE${a.name ? `;CN=${param(a.name)}` : ''};ROLE=REQ-PARTICIPANT;PARTSTAT=${STATUS[a.status]}${event.method === 'REQUEST' ? ';RSVP=TRUE' : ''}:mailto:${address(a.email)}`,
    ),
  ];
  const body = (title: string, location: string | undefined, description: string | undefined) => [
    `SUMMARY:${escapeText(title)}`,
    ...(location ? [`LOCATION:${escapeText(location)}`] : []),
    ...(description ? [`DESCRIPTION:${escapeText(description)}`] : []),
  ];
  const status = `STATUS:${event.method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`;
  const files = (event.attachments ?? []).flatMap((a) => {
    const type = a.contentType.replace(/[^\w.+/-]/g, '') || 'application/octet-stream';
    const name = param(a.name.replace(/[\u0000-\u001f\u007f]/g, ''));
    if (a.content) return [`ATTACH;FMTTYPE=${type};ENCODING=BASE64;VALUE=BINARY;FILENAME=${name};X-FILENAME=${name}:${a.content.toString('base64')}`];
    if (a.url && /^https?:\/\/[^\s]+$/i.test(a.url)) return [`ATTACH;FMTTYPE=${type};FILENAME=${name}:${a.url}`];
    return [];
  });

  const lines = [
    'BEGIN:VEVENT',
    `UID:${escapeText(event.uid)}`,
    `SEQUENCE:${event.sequence}`,
    `DTSTAMP:${utcStamp(now)}`,
    time('DTSTART', event.start),
    time('DTEND', event.end),
    ...rule,
    ...(event.skipped ?? []).map((d) => time('EXDATE', d)),
    ...body(event.title, event.location, event.description),
    ...people,
    ...files,
    status,
    ...alarm,
    'END:VEVENT',
  ];
  // Each changed date is its own VEVENT, naming the date it replaces with RECURRENCE-ID.
  for (const o of repeat ? (event.overrides ?? []) : []) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${escapeText(event.uid)}`,
      `SEQUENCE:${event.sequence}`,
      `DTSTAMP:${utcStamp(now)}`,
      time('RECURRENCE-ID', new Date(o.original)),
      time('DTSTART', new Date(o.start)),
      time('DTEND', new Date(o.end)),
      ...body(o.title ?? event.title, o.location ?? event.location, o.notes ?? event.description),
      ...people,
      status,
      ...alarm,
      'END:VEVENT',
    );
  }
  return lines;
}

/** The VTIMEZONE components a set of events needs: one per zone used, covering the years they span. */
function zonesFor(events: IcsEvent[]): string[] {
  const zones = new Set(events.filter((e) => !e.allDay && e.repeat && e.timeZone).map((e) => e.timeZone!));
  if (zones.size === 0) return [];
  const years = events.map((e) => e.start.getUTCFullYear());
  const from = Math.min(...years) - 1;
  const to = Math.max(new Date().getUTCFullYear() + 5, ...years);
  return [...zones].flatMap((zone) => vtimezone(zone, from, to));
}

/** A calendar file carrying one event, as mail programs exchange invitations and answers (iCalendar, RFC 5545 and 5546). */
export function buildIcs(event: IcsEvent, now = new Date()): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Dakiya//Calendar//EN',
    'CALSCALE:GREGORIAN',
    ...(event.method ? [`METHOD:${event.method}`] : []),
    ...zonesFor([event]),
    ...veventLines(event, now),
    'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}

/** A whole calendar as one file, to keep or to bring into another calendar app. */
export function buildCalendarFile(events: IcsEvent[], opts: { name?: string } = {}, now = new Date()): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Dakiya//Calendar//EN',
    'CALSCALE:GREGORIAN',
    ...(opts.name ? [`X-WR-CALNAME:${escapeText(opts.name)}`] : []),
    ...zonesFor(events),
    ...events.flatMap((event) => veventLines(event, now)),
    'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}
