import { repeatFromRule, type Attendee, type AttendeeStatus, type EventOverride, type EventRepeat, type Invitation } from '@dakiya/shared';

const PARTSTAT: Record<string, AttendeeStatus> = { ACCEPTED: 'accepted', DECLINED: 'declined', TENTATIVE: 'tentative' };

/** The people a calendar file lists as invited, with what each has answered. */
function attendeesOf(vevent: InstanceType<typeof ICAL.Component>): Attendee[] {
  // At most two hundred (as from Microsoft), each address and name no longer than one made here may be: a file can say anything.
  return vevent.getAllProperties('attendee').slice(0, 200).flatMap((property): Attendee[] => {
    const email = String(property.getFirstValue() ?? '').replace(/^mailto:/i, '').trim().toLowerCase();
    if (!email.includes('@') || email.length > 254) return [];
    const name = property.getParameter('cn');
    const status = PARTSTAT[String(property.getParameter('partstat') ?? '').toUpperCase()] ?? 'needs-action';
    const optional = /^(OPT|NON)-PARTICIPANT$/i.test(String(property.getParameter('role') ?? ''));
    return [{ email, ...(typeof name === 'string' && name ? { name: name.slice(0, 120) } : {}), status, ...(optional ? { optional: true } : {}) }];
  });
}
import ICAL from 'ical.js';
import { zonedInstant } from '../calendar-time.js';
import { decodeComponent } from '../uri.js';

/** Repeating changes of the clock taken from one file, and the earliest year one may begin (Outlook's begin in 1601). */
const MAX_ZONE_RULES = 100;
const FIRST_ZONE_YEAR = 1600;
const LAST_ZONE_YEAR = 2200;

/**
 * Whether a file's definition of a time zone can be worked out: the clocks change a time or two a year. One said to
 * change every second would be counted through from its first year, which stops the server for everyone.
 */
function zoneRules(zone: InstanceType<typeof ICAL.Component>): number | undefined {
  let rules = 0;
  for (const change of [...zone.getAllSubcomponents('standard'), ...zone.getAllSubcomponents('daylight')]) {
    for (const property of change.getAllProperties('rrule')) {
      const rule = property.getFirstValue() as unknown as { freq?: string; parts?: Record<string, unknown[]> } | null;
      const parts = rule?.parts ?? {};
      const most: Record<string, number> = { BYMONTH: 1, BYDAY: 1, BYMONTHDAY: 7, BYSETPOS: 1 };
      if (rule?.freq !== 'YEARLY' || Object.entries(parts).some(([part, values]) => values.length > (most[part] ?? 0))) return undefined;
      const from = change.getFirstPropertyValue('dtstart') as unknown as InstanceType<typeof ICAL.Time> | null;
      if (!from || from.year < FIRST_ZONE_YEAR) return undefined;
      rules += 1;
    }
  }
  return rules;
}

/** A time zone by its usual name ("America/Vancouver"), as this server knows it; undefined for a name it does not. */
function knownZone(tzid: string): InstanceType<typeof ICAL.Timezone> | undefined {
  const name = tzid.replace(/^\/?(?:[^/]+\.[^/]+\/)?(?:Olson_[^/]*\/)?/, '');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
  } catch {
    return undefined;
  }
  const zone = new ICAL.Timezone({ tzid });
  zone.utcOffset = (at) => Math.round((Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute, at.second) - zonedInstant(name, at.year, at.month - 1, at.day, at.hour, at.minute, at.second).getTime()) / 1000);
  return zone;
}

/**
 * Readies the time zones a file's times are in, so "9:00 in New York" lands on the right instant: its own definitions,
 * and for a zone it only names, this server's. The reader keeps zones for everything it reads, so those of the file
 * before (someone else's, perhaps wrong) are forgotten first. What follows must read the times without waiting.
 */
function useZonesOf(calendar: InstanceType<typeof ICAL.Component>): void {
  ICAL.TimezoneService.reset();
  const zoned = calendar.getAllSubcomponents('vevent').flatMap((vevent) => vevent.getAllProperties().filter((property) => typeof property.getParameter('tzid') === 'string'));
  // Clock changes are worked out up to the year of each time: none are for one centuries away.
  const far = zoned.some((property) => property.toJSON().slice(3).some((value: unknown) => Number(/^(\d{4})-/.exec(String(value))?.[1] ?? 0) > LAST_ZONE_YEAR));
  let left = far ? 0 : MAX_ZONE_RULES;
  for (const zone of calendar.getAllSubcomponents('vtimezone')) {
    const rules = zoneRules(zone);
    if (rules === undefined || rules > left || !zone.getFirstPropertyValue('tzid')) {
      // Taken out of what was read: the reader looks for a zone in the file itself too.
      calendar.removeSubcomponent(zone);
      continue;
    }
    left -= rules;
    ICAL.TimezoneService.register(zone);
  }
  const looked = new Set<string>();
  for (const property of zoned) {
    const tzid = String(property.getParameter('tzid'));
    if (looked.has(tzid)) continue;
    looked.add(tzid);
    const zone = looked.size <= 200 && !ICAL.TimezoneService.has(tzid) ? knownZone(tzid) : undefined;
    if (zone) ICAL.TimezoneService.register(zone, tzid);
  }
}

/** No event is longer: ten years. */
const MAX_DURATION_S = 10 * 366 * 86_400;

/**
 * Takes out lengths no event has. The reader finds an event's end from its DURATION by counting the days one by one: a
 * length of a billion years, which anyone can write in an invitation, would keep the whole server counting.
 */
function dropAbsurdDurations(calendar: InstanceType<typeof ICAL.Component>): void {
  for (const vevent of calendar.getAllSubcomponents('vevent')) {
    // Copied first, as they are taken out while going through them.
    for (const property of [...vevent.getAllProperties('duration')]) {
      const value = property.getFirstValue() as { toSeconds?: () => number } | null;
      const seconds = typeof value?.toSeconds === 'function' ? value.toSeconds() : NaN;
      if (!(Math.abs(seconds) <= MAX_DURATION_S)) vevent.removeProperty(property);
    }
  }
}

/**
 * Reads the event out of a calendar file sent with a message. Returns
 * undefined when the file holds no event or cannot be read.
 */
export function parseInvitation(ics: string): Invitation | undefined {
  try {
    const calendar = new ICAL.Component(ICAL.parse(ics));
    useZonesOf(calendar);
    dropAbsurdDurations(calendar);
    const vevent = calendar.getFirstSubcomponent('vevent');
    if (!vevent) return undefined;
    const event = new ICAL.Event(vevent);
    if (!event.startDate) return undefined;

    const allDay = event.startDate.isDate;
    // An all-day event is kept as whole days in UTC, so it shows on the same date everywhere.
    const instant = (time: InstanceType<typeof ICAL.Time>) => (allDay ? new Date(Date.UTC(time.year, time.month - 1, time.day)) : time.toJSDate());
    const start = instant(event.startDate);
    const end = event.endDate ? instant(event.endDate) : start;
    const method = String(calendar.getFirstPropertyValue('method') ?? '').toUpperCase();
    const organizer = String(vevent.getFirstPropertyValue('organizer') ?? '').replace(/^mailto:/i, '');
    const status = String(vevent.getFirstPropertyValue('status') ?? '').toUpperCase();

    return {
      uid: event.uid || `${start.toISOString()}-${event.summary ?? ''}`,
      title: (event.summary ?? '').trim().slice(0, 300) || '(no title)',
      start: start.toISOString(),
      end: (end.getTime() >= start.getTime() ? end : start).toISOString(),
      allDay,
      ...(event.location ? { location: String(event.location).slice(0, 500) } : {}),
      ...(organizer ? { organizer: organizer.toLowerCase() } : {}),
      method: method || 'PUBLISH',
      attendees: attendeesOf(vevent),
      sequence: Number(vevent.getFirstPropertyValue('sequence') ?? 0) || 0,
      recurring: event.isRecurring(),
      ...(vevent.hasProperty('recurrence-id') ? { recurrenceId: String(vevent.getFirstPropertyValue('recurrence-id')) } : {}),
      cancelled: method === 'CANCEL' || status === 'CANCELLED',
    };
  } catch {
    return undefined;
  }
}

/** A file attached to an event: its bytes, a link to it, or (in Microsoft's calendar) Microsoft's id for it. */
export interface FileAttachment {
  name: string;
  contentType: string;
  size: number;
  content?: Buffer;
  url?: string;
  remoteId?: string;
}

/** The largest attached file kept from a calendar file, as for one added in Dakiya. */
export const MAX_EVENT_FILE_BYTES = 10 * 1024 * 1024;

/** The files an event in a calendar file carries (ATTACH): inline ones by their bytes, others by an http(s) link. */
function attachmentsOf(vevent: InstanceType<typeof ICAL.Component>): FileAttachment[] {
  const found: FileAttachment[] = [];
  for (const property of vevent.getAllProperties('attach').slice(0, 25)) {
    const raw = property.getFirstValue() as unknown;
    const value = typeof raw === 'string' ? raw : String(raw ?? '');
    const parameter = (name: string) => {
      const v = property.getParameter(name);
      return typeof v === 'string' && v.trim() ? v.trim() : undefined;
    };
    const contentType = (parameter('fmttype') ?? 'application/octet-stream').toLowerCase().replace(/[^\w.+/-]/g, '').slice(0, 100) || 'application/octet-stream';
    const named = parameter('filename') ?? parameter('x-filename') ?? parameter('x-apple-filename') ?? parameter('x-oracle-filename');
    const binary = property.type === 'binary' || parameter('encoding')?.toUpperCase() === 'BASE64';
    if (binary) {
      const content = Buffer.from(value.replace(/\s+/g, ''), 'base64');
      if (content.length === 0 || content.length > MAX_EVENT_FILE_BYTES) continue;
      found.push({ name: (named ?? 'attachment').replace(/[\\/\u0000-\u001f\u007f]/g, '_').slice(0, 255), contentType, size: content.length, content });
    } else if (/^https?:\/\//i.test(value)) {
      const last = (decodeComponent(value.replace(/[?#].*$/, '').split('/').pop() ?? '') ?? '').trim();
      found.push({ name: (named ?? (last || 'link')).replace(/[\\/\u0000-\u001f\u007f]/g, '_').slice(0, 255), contentType, size: Number(parameter('size') ?? 0) || 0, url: value.slice(0, 2000) });
    }
  }
  return found;
}

/** An event read from a calendar file, ready to be stored. */
export interface FileEvent {
  uid: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  notes: string;
  repeat?: EventRepeat;
  /** Minutes before the start that the file asks for a reminder. */
  reminderMinutes?: number;
  /** Starts of occurrences the file says do not happen. */
  skipped: string[];
  /** Single dates the file says were changed by themselves. */
  overrides: EventOverride[];
  /** True when the file's repeat pattern is one Dakiya cannot express, and a plainer one was used. */
  simplified: boolean;
  /** The people invited, and who invited them, when the file says. */
  attendees?: Attendee[];
  organizer?: string;
  /** The reader's own answer, when the calendar knows it (Microsoft's does). */
  myStatus?: AttendeeStatus;
  /** Files attached to it, when the calendar says (an empty list says there are none). */
  attachments?: FileAttachment[];
}


/** The guests of an event in a file and its organiser, when it has guests. */
function organised(vevent: InstanceType<typeof ICAL.Component>): Pick<FileEvent, 'attendees' | 'organizer'> {
  const attendees = attendeesOf(vevent).slice(0, 200);
  const organizer = String(vevent.getFirstPropertyValue('organizer') ?? '').replace(/^mailto:/i, '').trim().toLowerCase();
  // The organiser is often listed among the guests too; they are said once, as the organiser.
  const guests = attendees.filter((a) => a.email !== organizer);
  return guests.length > 0 ? { attendees: guests, ...(organizer.includes('@') ? { organizer } : {}) } : {};
}

/**
 * Every event in a calendar file, such as another calendar's export. Returns
 * undefined when the text is not a calendar at all.
 */
export function parseCalendarFile(ics: string): FileEvent[] | undefined {
  let calendar: InstanceType<typeof ICAL.Component>;
  try {
    calendar = new ICAL.Component(ICAL.parse(ics));
  } catch {
    return undefined;
  }
  useZonesOf(calendar);
  dropAbsurdDurations(calendar);

  const events: FileEvent[] = [];
  const changedDates = new Map<string, EventOverride[]>();
  for (const vevent of calendar.getAllSubcomponents('vevent')) {
    try {
      // A changed single date of a repeating event: kept aside, and joined to its series once the file is read.
      if (vevent.hasProperty('recurrence-id')) {
        const changed = new ICAL.Event(vevent);
        const recurrence = vevent.getFirstPropertyValue('recurrence-id') as InstanceType<typeof ICAL.Time> | null;
        if (!recurrence || !changed.startDate) continue;
        const whole = changed.startDate.isDate;
        const at = (time: InstanceType<typeof ICAL.Time>) => (whole ? new Date(Date.UTC(time.year, time.month - 1, time.day)) : time.toJSDate()).toISOString();
        const list = changedDates.get(changed.uid) ?? [];
        list.push({
          original: at(recurrence),
          start: at(changed.startDate),
          end: at(changed.endDate ?? changed.startDate),
          ...(changed.summary ? { title: String(changed.summary).slice(0, 300) } : {}),
          ...(changed.location ? { location: String(changed.location).slice(0, 500) } : {}),
          ...(changed.description ? { notes: String(changed.description).slice(0, 4000) } : {}),
        });
        changedDates.set(changed.uid, list);
        continue;
      }
      const event = new ICAL.Event(vevent);
      if (!event.startDate) continue;
      const allDay = event.startDate.isDate;
      const instant = (time: InstanceType<typeof ICAL.Time>) => (allDay ? new Date(Date.UTC(time.year, time.month - 1, time.day)) : time.toJSDate());
      const start = instant(event.startDate);
      let end = event.endDate ? instant(event.endDate) : start;
      if (end.getTime() < start.getTime()) end = start;
      // An all-day event always covers at least its own day.
      if (allDay && end.getTime() === start.getTime()) end = new Date(start.getTime() + 86_400_000);

      let repeat: EventRepeat | undefined;
      let simplified = false;
      const rule = vevent.getFirstPropertyValue('rrule') as { freq?: string; interval?: number; count?: number; until?: InstanceType<typeof ICAL.Time>; parts?: Record<string, unknown[]> } | null;
      if (rule?.freq) {
        const parts = rule.parts ?? {};
        const firstDay = allDay
          ? { year: start.getUTCFullYear(), month: start.getUTCMonth(), day: start.getUTCDate() }
          : { year: event.startDate.year, month: event.startDate.month - 1, day: event.startDate.day };
        // A single BYMONTHDAY or BYMONTH that only says what the first date already does changes nothing.
        const says = (key: string, value: number) => (parts[key] ?? []).length === 1 && Number((parts[key] ?? [])[0]) === value;
        const other = Object.keys(parts).filter((key) => key !== 'BYDAY' && (parts[key] ?? []).length > 0 && !(key === 'BYMONTHDAY' && says(key, firstDay.day)) && !(key === 'BYMONTH' && says(key, firstDay.month + 1)));
        const made = repeatFromRule(
          {
            freq: rule.freq,
            ...(rule.interval ? { interval: rule.interval } : {}),
            ...(rule.count ? { count: rule.count } : {}),
            ...(rule.until ? { until: rule.until.toJSDate().toISOString() } : {}),
            byDay: (parts.BYDAY ?? []).map(String),
            other,
          },
          firstDay,
        );
        if (made) {
          repeat = made.repeat;
          simplified = !made.exact;
        } else {
          simplified = true;
        }
      } else if (rule) {
        simplified = true;
      }

      const skipped = vevent
        .getAllProperties('exdate')
        .flatMap((property) => property.getValues() as InstanceType<typeof ICAL.Time>[])
        .map((time) => instant(time).toISOString())
        .slice(0, 500);

      // The file's first reminder that is set relative to the start ("15 minutes before").
      let reminderMinutes: number | undefined;
      for (const alarm of vevent.getAllSubcomponents('valarm')) {
        const trigger = alarm.getFirstPropertyValue('trigger') as { toSeconds?: () => number } | null;
        if (typeof trigger?.toSeconds !== 'function') continue;
        reminderMinutes = Math.min(40_320, Math.max(-1439, Math.round(-trigger.toSeconds() / 60)));
        break;
      }

      events.push({
        uid: event.uid || `${start.toISOString()}-${event.summary ?? ''}`,
        // Held to what an event made here may hold (notes more, as invitations carry long ones), whatever the file says.
        title: (event.summary ?? '').trim().slice(0, 300) || '(no title)',
        start: start.toISOString(),
        end: end.toISOString(),
        allDay,
        location: String(event.location ?? '').trim().slice(0, 500),
        notes: String(event.description ?? '').trim().slice(0, 20_000),
        ...(repeat ? { repeat } : {}),
        ...(reminderMinutes !== undefined ? { reminderMinutes } : {}),
        skipped,
        overrides: [],
        simplified,
        attachments: attachmentsOf(vevent),
        ...organised(vevent),
      });
    } catch {
      // One unreadable event does not spoil the rest of the file.
    }
  }
  for (const event of events) if (event.repeat) event.overrides = (changedDates.get(event.uid) ?? []).slice(0, 500);
  return events;
}
