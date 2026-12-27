import { repeatDays, type CalendarDay, type EventRepeat } from '@dakiya/shared';
import { localeOf, tr, type Language } from './i18n.js';

/**
 * Working out when a calendar event happens, on the server, for a person in a
 * given time zone. The browser does the same for what it draws; this is for
 * what has to happen while it is closed, such as sending a reminder.
 */

const DAY = 86_400_000;

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** What the clock on the wall reads in a time zone at an instant. */
export function wallTime(instant: Date, timeZone: string): Wall {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return { year: get('year'), month: get('month') - 1, day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

/** The instant at which the clock on the wall in a time zone reads the given time. Months count from 0, and overflow is carried. */
export function zonedInstant(timeZone: string, year: number, month: number, day: number, hour = 0, minute = 0, second = 0): Date {
  const wanted = Date.UTC(year, month, day, hour, minute, second);
  let guess = wanted;
  // The zone's offset depends on the instant, which is what is being looked for; two rounds settle it.
  for (let round = 0; round < 2; round += 1) {
    const wall = wallTime(new Date(guess), timeZone);
    guess += wanted - Date.UTC(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second);
  }
  return new Date(guess);
}

export interface Timed {
  start: Date;
  end: Date;
  allDay: boolean;
  repeat?: EventRepeat | null | undefined;
  /** Starts of occurrences removed by hand. */
  skipped?: Date[];
  /** Occurrences moved by themselves: when each would have started, and when it does. */
  overrides?: { original: string; start: string }[];
}

/**
 * The starts of an event's occurrences between two instants. A timed event
 * repeats by the clock on the wall in the person's time zone; an all-day one,
 * kept as a date in UTC, repeats by the calendar.
 */
export function occurrenceStarts(event: Timed, from: Date, to: Date, timeZone: string): Date[] {
  const length = event.end.getTime() - event.start.getTime();
  const reaches = (s: Date) => s.getTime() < to.getTime() && s.getTime() + length >= from.getTime();
  const repeat = event.repeat;
  if (!repeat) return reaches(event.start) ? [event.start] : [];

  const until = repeat.until ? new Date(repeat.until).getTime() : Infinity;
  const skipped = new Set((event.skipped ?? []).map((d) => d.getTime()));
  const wall = event.allDay
    ? { year: event.start.getUTCFullYear(), month: event.start.getUTCMonth(), day: event.start.getUTCDate(), hour: 0, minute: 0, second: 0 }
    : wallTime(event.start, timeZone);
  const at = (d: CalendarDay) => (event.allDay ? new Date(Date.UTC(d.year, d.month, d.day)) : zonedInstant(timeZone, d.year, d.month, d.day, wall.hour, wall.minute, wall.second));
  // Started a day early, so an occurrence still running at `from` is found.
  const earliest = new Date(from.getTime() - length - DAY);
  const notBefore = event.allDay ? { year: earliest.getUTCFullYear(), month: earliest.getUTCMonth(), day: earliest.getUTCDate() } : wallTime(earliest, timeZone);

  const moved = new Map((event.overrides ?? []).map((o) => [new Date(o.original).getTime(), new Date(o.start)]));
  const found: Date[] = [];
  for (const day of repeatDays(wall, repeat, notBefore)) {
    const start = at(day);
    if (start.getTime() > until || start.getTime() >= to.getTime()) break;
    if (skipped.has(start.getTime()) || moved.has(start.getTime())) continue;
    if (reaches(start)) found.push(start);
  }
  // Dates moved by themselves are looked for by where they went: one can be far from its place in the series.
  for (const [original, start] of moved) {
    if (original > until || skipped.has(original) || !reaches(start)) continue;
    const place = new Date(original);
    const from = event.allDay ? { year: place.getUTCFullYear(), month: place.getUTCMonth(), day: place.getUTCDate() } : wallTime(place, timeZone);
    for (const day of repeatDays(wall, repeat, from)) {
      const time = at(day).getTime();
      if (time === original) found.push(start);
      if (time >= original) break;
    }
  }
  return found.sort((a, b) => a.getTime() - b.getTime());
}

/**
 * When the reminder for an occurrence is due. For a timed event, so many
 * minutes before it starts; for an all-day one, before the start of its day
 * where the person is, so a negative number is a time on the day itself.
 */
export function reminderInstant(occurrenceStart: Date, allDay: boolean, minutes: number, timeZone: string): Date {
  if (!allDay) return new Date(occurrenceStart.getTime() - minutes * 60_000);
  // Counted on the clock rather than in elapsed time, so "9:00 on the day" is 9:00 even on the day the clocks change.
  return zonedInstant(timeZone, occurrenceStart.getUTCFullYear(), occurrenceStart.getUTCMonth(), occurrenceStart.getUTCDate(), 0, -minutes);
}

/** When an occurrence is, in words, for a person in a time zone: "Thu, Oct 8, 2026, all day" or "Thu, Oct 8, 2026, 2:00 PM – 3:00 PM". */
export function describeWhen(start: Date, end: Date, allDay: boolean, timeZone: string, lang: Language = 'en'): string {
  const locale = localeOf(lang);
  const date = (d: Date, zone: string) => new Intl.DateTimeFormat(locale, { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(d);
  const time = (d: Date) => new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit' }).format(d);
  if (allDay) {
    const last = new Date(Math.max(start.getTime(), end.getTime() - DAY));
    return last.getTime() === start.getTime()
      ? tr(lang, '{date}, all day', { date: date(start, 'UTC') })
      : tr(lang, '{first} – {last}, all day', { first: date(start, 'UTC'), last: date(last, 'UTC') });
  }
  return date(start, timeZone) === date(end, timeZone) ? `${date(start, timeZone)}, ${time(start)} – ${time(end)}` : `${date(start, timeZone)}, ${time(start)} – ${date(end, timeZone)}, ${time(end)}`;
}

/** How far a time zone is ahead of UTC at an instant, in minutes. */
export function zoneOffset(instant: Date, timeZone: string): number {
  const wall = wallTime(instant, timeZone);
  return Math.round((Date.UTC(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(instant.getTime() / 1000) * 1000) / 60_000);
}

const pad2 = (n: number) => String(Math.abs(n)).padStart(2, '0');
const offsetText = (minutes: number) => `${minutes < 0 ? '-' : '+'}${pad2(Math.trunc(minutes / 60))}${pad2(minutes % 60)}`;

/**
 * A time zone as an iCalendar VTIMEZONE: every change of its clocks from one year to another, worked out
 * from the time zone data this server has. Mail and calendar apps use it to place local times correctly,
 * whatever zone they are in themselves. A zone that never changes its clocks has one observance.
 */
export function vtimezone(timeZone: string, fromYear: number, toYear: number): string[] {
  const lines = ['BEGIN:VTIMEZONE', `TZID:${timeZone}`];
  const local = (instant: Date, offset: number) => {
    const at = new Date(instant.getTime() + offset * 60_000);
    return `${at.getUTCFullYear()}${pad2(at.getUTCMonth() + 1)}${pad2(at.getUTCDate())}T${pad2(at.getUTCHours())}${pad2(at.getUTCMinutes())}00`;
  };
  const observance = (instant: Date, from: number, to: number, daylight: boolean) =>
    lines.push(daylight ? 'BEGIN:DAYLIGHT' : 'BEGIN:STANDARD', `DTSTART:${local(instant, from)}`, `TZOFFSETFROM:${offsetText(from)}`, `TZOFFSETTO:${offsetText(to)}`, daylight ? 'END:DAYLIGHT' : 'END:STANDARD');

  const start = new Date(Date.UTC(fromYear, 0, 1));
  const end = new Date(Date.UTC(toYear + 1, 0, 1));
  let offset = zoneOffset(start, timeZone);
  let lowest = offset;
  const changes: { at: Date; from: number; to: number }[] = [];
  // A day at a time, then narrowed to the minute where the offset changed.
  for (let t = start.getTime(); t < end.getTime(); t += DAY) {
    const next = zoneOffset(new Date(t + DAY), timeZone);
    if (next === offset) continue;
    let low = t;
    let high = t + DAY;
    while (high - low > 60_000) {
      const mid = low + Math.floor((high - low) / 120_000) * 60_000;
      if (zoneOffset(new Date(mid), timeZone) === offset) low = mid;
      else high = mid;
    }
    changes.push({ at: new Date(high), from: offset, to: next });
    lowest = Math.min(lowest, next);
    offset = next;
  }
  // Standard time is the zone's lower offset; the higher one is daylight time.
  const first = zoneOffset(start, timeZone);
  observance(start, first, first, first > lowest);
  for (const change of changes) observance(change.at, change.from, change.to, change.to > lowest);
  lines.push('END:VTIMEZONE');
  return lines;
}
