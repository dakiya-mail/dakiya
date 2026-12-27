import { repeatDays, weekdayOf, weekOfMonthOf, type Calendar, type CalendarDay, type CalendarEvent, type Contact, type EventRepeat } from '@dakiya/shared';
import { shortClock } from './format';
import { formatLocale, t, tn } from './i18n';

const DAY = 86_400_000;

/** The local calendar day a moment falls on, as a number that grows by one each day. */
const dayNumber = (date: Date) => Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY);

/** `2026-10-07` for a local date: the value a date input uses. */
export function dateValue(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** `09:30` for a local time: the value a time input uses. */
export function timeValue(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** The six weeks shown for a month, Monday first, including the days of neighbouring months that fill the grid. */
export function monthGrid(year: number, month: number): Date[] {
  const first = new Date(year, month, 1);
  // getDay() counts from Sunday; shift so Monday is 0.
  const lead = (first.getDay() + 6) % 7;
  return Array.from({ length: 42 }, (_, index) => new Date(year, month, 1 - lead + index));
}

/**
 * The first and last local day an event covers, as day numbers. An all-day
 * event is stored as whole days in UTC, with its end the day after its last day.
 */
export function eventDays(event: CalendarEvent): { first: number; last: number } {
  const start = new Date(event.start);
  const end = new Date(event.end);
  if (event.allDay) {
    const first = Math.floor(start.getTime() / DAY);
    return { first, last: Math.max(first, Math.floor(end.getTime() / DAY) - 1) };
  }
  const first = dayNumber(start);
  // An event that ends exactly at midnight does not spill into the next day.
  const last = end.getTime() > start.getTime() ? dayNumber(new Date(end.getTime() - 1)) : first;
  return { first, last: Math.max(first, last) };
}

export function eventsOn(events: CalendarEvent[], day: Date): CalendarEvent[] {
  const number = dayNumber(day);
  return events.filter((event) => {
    const { first, last } = eventDays(event);
    return first <= number && number <= last;
  });
}

/** What an event form holds: local dates and times as their inputs give them. */
export type RepeatChoice = 'none' | 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'yearly';

export const REPEAT_LABEL: Record<RepeatChoice, string> = {
  none: t('Does not repeat'),
  daily: t('Every day'),
  weekly: t('Every week'),
  biweekly: t('Every two weeks'),
  monthly: t('Every month'),
  yearly: t('Every year'),
};

const REPEATS: Record<Exclude<RepeatChoice, 'none'>, Pick<EventRepeat, 'freq' | 'interval'>> = {
  daily: { freq: 'daily', interval: 1 },
  weekly: { freq: 'weekly', interval: 1 },
  biweekly: { freq: 'weekly', interval: 2 },
  monthly: { freq: 'monthly', interval: 1 },
  yearly: { freq: 'yearly', interval: 1 },
};

/** The choice in the form that stands for a stored pattern, or undefined for one the form cannot show (every three days, say). */
function choiceOf(repeat: EventRepeat | undefined): RepeatChoice | undefined {
  if (!repeat) return 'none';
  return (Object.keys(REPEATS) as (keyof typeof REPEATS)[]).find((key) => REPEATS[key].freq === repeat.freq && REPEATS[key].interval === repeat.interval);
}

/** Reminder choices for an event at a time: minutes before it starts. */
export const TIMED_REMINDERS: { minutes: number; label: string }[] = [
  { minutes: 0, label: t('When it starts') },
  { minutes: 5, label: t('5 minutes before') },
  { minutes: 10, label: t('10 minutes before') },
  { minutes: 30, label: t('30 minutes before') },
  { minutes: 60, label: t('1 hour before') },
  { minutes: 120, label: t('2 hours before') },
  { minutes: 1440, label: t('1 day before') },
  { minutes: 2880, label: t('2 days before') },
  { minutes: 10_080, label: t('1 week before') },
];

/** Reminder choices for an all-day event: minutes before the start of its day, so 9:00 that morning is -540. */
export const ALL_DAY_REMINDERS: { minutes: number; label: string }[] = [
  { minutes: -540, label: t('On the day, at 9:00') },
  { minutes: 900, label: t('The day before, at 9:00') },
  { minutes: 2340, label: t('2 days before, at 9:00') },
  { minutes: 3780, label: t('3 days before, at 9:00') },
  { minutes: 9540, label: t('1 week before, at 9:00') },
];

/** A reminder in words, including ones the lists above do not offer (from an imported calendar). */
export function reminderLabel(minutes: number, allDay: boolean): string {
  const known = (allDay ? ALL_DAY_REMINDERS : TIMED_REMINDERS).find((r) => r.minutes === minutes);
  if (known) return known.label;
  if (minutes < 0) return tn(-minutes, '{n} minute after the start', '{n} minutes after the start');
  if (minutes % 1440 === 0) return tn(minutes / 1440, '{n} day before', '{n} days before');
  if (minutes % 60 === 0) return tn(minutes / 60, '{n} hour before', '{n} hours before');
  return tn(minutes, '{n} minute before', '{n} minutes before');
}

export interface EventFields {
  /** The addresses of the people invited, separated by commas, as typed. */
  guests: string;
  /** Minutes before, as the select gives it; empty for no reminder. */
  reminder: string;
  calendarId: string;
  /** 'keep' leaves a pattern the form cannot show exactly as it is. */
  repeat: RepeatChoice | 'keep';
  /** The last date the event repeats on, as a date input gives it. Empty for no end. */
  until: string;
  /** Weekly: the days it happens on, 0 for Sunday. Empty: the first date's own day. */
  weekdays: number[];
  /** Monthly: on the same date, or on the first date's weekday place in the month (the second Tuesday), or the last one. */
  monthlyBy: 'date' | 'nth' | 'last';
  title: string;
  allDay: boolean;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  location: string;
  notes: string;
}

export function fieldsOf(event: CalendarEvent): EventFields {
  const start = new Date(event.start);
  const end = new Date(event.end);
  const base = {
    title: event.title,
    allDay: event.allDay,
    location: event.location,
    notes: event.notes,
    calendarId: event.calendarId,
    guests: (event.attendees ?? []).map((a) => a.email).join(', '),
    reminder: event.reminderMinutes === undefined ? '' : String(event.reminderMinutes),
    repeat: choiceOf(event.repeat) ?? ('keep' as const),
    weekdays: event.repeat?.weekdays ?? [],
    monthlyBy: event.repeat?.weekOfMonth === undefined ? ('date' as const) : event.repeat.weekOfMonth === -1 ? ('last' as const) : ('nth' as const),
    until: event.repeat?.until ? (event.allDay ? event.repeat.until.slice(0, 10) : dateValue(new Date(event.repeat.until))) : '',
  };
  if (event.allDay) {
    // Stored in UTC; the form shows the last day, not the day after it.
    const lastDay = new Date(Math.max(start.getTime(), end.getTime() - DAY));
    return { ...base, startDate: start.toISOString().slice(0, 10), endDate: lastDay.toISOString().slice(0, 10), startTime: '09:00', endTime: '10:00' };
  }
  return { ...base, startDate: dateValue(start), startTime: timeValue(start), endDate: dateValue(end), endTime: timeValue(end) };
}

/** A new event on a day: an hour long, starting at the next full hour if the day is today, else at nine. */
export function newFields(day: Date, calendarId: string, now = new Date(), hour?: number): EventFields {
  const today = dayNumber(day) === dayNumber(now);
  const startHour = hour ?? (today ? Math.min(now.getHours() + 1, 23) : 9);
  const pad = (n: number) => String(n).padStart(2, '0');
  return { calendarId, guests: '', reminder: '', repeat: 'none', until: '', weekdays: [], monthlyBy: 'date', title: '', allDay: false, startDate: dateValue(day), startTime: `${pad(startHour)}:00`, endDate: dateValue(day), endTime: `${pad(Math.min(startHour + 1, 23))}:${startHour === 23 ? '59' : '00'}`, location: '', notes: '' };
}

/** The instants a form's fields describe, or a reason they cannot be saved. */
export function toInstants(fields: EventFields): { start: string; end: string } | { problem: string } {
  if (!fields.startDate || !fields.endDate) return { problem: t('Choose the dates.') };
  if (fields.allDay) {
    const start = new Date(`${fields.startDate}T00:00:00Z`);
    const lastDay = new Date(`${fields.endDate}T00:00:00Z`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(lastDay.getTime())) return { problem: t('Choose the dates.') };
    if (lastDay.getTime() < start.getTime()) return { problem: t('The last day is before the first.') };
    return { start: start.toISOString(), end: new Date(lastDay.getTime() + DAY).toISOString() };
  }
  const start = new Date(`${fields.startDate}T${fields.startTime || '00:00'}`);
  const end = new Date(`${fields.endDate}T${fields.endTime || '00:00'}`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return { problem: t('Choose the dates and times.') };
  if (end.getTime() < start.getTime()) return { problem: t('The event ends before it starts.') };
  return { start: start.toISOString(), end: end.toISOString() };
}

/** The pattern a form's fields describe. `original` is the event being edited, whose pattern is kept where the form says so. */
export function toRepeat(fields: EventFields, original?: EventRepeat): EventRepeat | undefined {
  if (fields.repeat === 'none') return undefined;
  const pattern = fields.repeat === 'keep' ? original : REPEATS[fields.repeat];
  if (!pattern) return undefined;
  // The last date counts in full: for a timed event that is the end of that day here.
  const until = fields.until ? (fields.allDay ? new Date(`${fields.until}T00:00:00Z`) : new Date(`${fields.until}T23:59:59`)) : undefined;
  const unchanged = original !== undefined && original.freq === pattern.freq && original.interval === pattern.interval;
  const first = calendarDayOf(fields);
  // Several days of the week, or one other than the first date's own; the first date's day alone needs no list.
  const weekdays = pattern.freq === 'weekly' && first && fields.weekdays.length > 0 && !(fields.weekdays.length === 1 && fields.weekdays[0] === weekdayOf(first)) ? [...fields.weekdays].sort() : undefined;
  const weekOfMonth = pattern.freq === 'monthly' && first ? (fields.monthlyBy === 'last' ? -1 : fields.monthlyBy === 'nth' ? Math.min(weekOfMonthOf(first), 4) : undefined) : undefined;
  return {
    freq: pattern.freq,
    interval: pattern.interval,
    ...(weekdays ? { weekdays } : fields.repeat === 'keep' && original?.weekdays ? { weekdays: original.weekdays } : {}),
    ...(weekOfMonth !== undefined ? { weekOfMonth } : fields.repeat === 'keep' && original?.weekOfMonth !== undefined ? { weekOfMonth: original.weekOfMonth } : {}),
    ...(until && !Number.isNaN(until.getTime()) ? { until: until.toISOString() } : {}),
    // "Ten times in all" from an imported event survives an edit that leaves the pattern alone.
    ...(unchanged && original.count && !fields.until ? { count: original.count } : {}),
  };
}

/** One date on which an event happens. A repeating event has many. */
export interface Occurrence {
  event: CalendarEvent;
  start: Date;
  end: Date;
  /** The first and last local day it covers, as day numbers. */
  first: number;
  last: number;
  /** Covers whole days, or runs past midnight: drawn as a bar rather than at a time. */
  banner: boolean;
  key: string;
  /** For a date of a repeating event changed by itself: when it would have started. */
  original?: Date;
  /** For such a date, the series itself; `event` then carries this date's own title, place and notes. */
  source?: CalendarEvent;
}

function occurrenceOf(event: CalendarEvent, start: Date, end: Date): Occurrence {
  const { first, last } = eventDays({ ...event, start: start.toISOString(), end: end.toISOString() });
  return { event, start, end, first, last, banner: event.allDay || last > first, key: `${event.id}:${start.getTime()}` };
}

/**
 * The dates an event happens on between two moments. Times repeat by the
 * clock on the wall, so a 9:00 weekly meeting stays at 9:00 when the clocks
 * change; all-day events repeat by the calendar date.
 */
export function occurrences(event: CalendarEvent, from: Date, to: Date): Occurrence[] {
  const start = new Date(event.start);
  const end = new Date(event.end);
  const length = end.getTime() - start.getTime();
  const reaches = (s: Date) => s.getTime() < to.getTime() && s.getTime() + length >= from.getTime();
  const repeat = event.repeat;
  if (!repeat) return reaches(start) ? [occurrenceOf(event, start, end)] : [];

  const until = repeat.until ? new Date(repeat.until).getTime() : Infinity;
  const skipped = new Set((event.skipped ?? []).map((iso) => new Date(iso).getTime()));
  // A timed event repeats by this device's clock and calendar; an all-day one by its date in UTC.
  const first = event.allDay
    ? { year: start.getUTCFullYear(), month: start.getUTCMonth(), day: start.getUTCDate() }
    : { year: start.getFullYear(), month: start.getMonth(), day: start.getDate() };
  const at = (d: CalendarDay) =>
    event.allDay ? new Date(Date.UTC(d.year, d.month, d.day)) : new Date(d.year, d.month, d.day, start.getHours(), start.getMinutes(), start.getSeconds());
  // Started a day early, so an occurrence still running at `from` is found.
  const earliest = new Date(from.getTime() - length - DAY);
  const notBefore = event.allDay
    ? { year: earliest.getUTCFullYear(), month: earliest.getUTCMonth(), day: earliest.getUTCDate() }
    : { year: earliest.getFullYear(), month: earliest.getMonth(), day: earliest.getDate() };

  // Dates changed by themselves show as changed; they keep the place in the series they were moved from.
  const changed = new Map((event.overrides ?? []).map((o) => [new Date(o.original).getTime(), o]));
  const found: Occurrence[] = [];
  for (const day of repeatDays(first, repeat, notBefore)) {
    const at0 = at(day);
    if (at0.getTime() > until || at0.getTime() >= to.getTime()) break;
    if (skipped.has(at0.getTime()) || changed.has(at0.getTime())) continue;
    if (reaches(at0)) found.push(occurrenceOf(event, at0, new Date(at0.getTime() + length)));
  }
  // Looked for by where they went: a date can be moved far from its place in the series, which only has to be in it.
  for (const [original, override] of changed) {
    const moved = { start: new Date(override.start), end: new Date(override.end) };
    if (original > until || skipped.has(original) || moved.start.getTime() >= to.getTime() || moved.end.getTime() < from.getTime()) continue;
    const at0 = new Date(original);
    const place = event.allDay ? { year: at0.getUTCFullYear(), month: at0.getUTCMonth(), day: at0.getUTCDate() } : { year: at0.getFullYear(), month: at0.getMonth(), day: at0.getDate() };
    for (const day of repeatDays(first, repeat, place)) {
      const time = at(day).getTime();
      if (time === original) {
        const shown = { ...event, title: override.title ?? event.title, location: override.location ?? event.location, notes: override.notes ?? event.notes };
        found.push({ ...occurrenceOf(shown, moved.start, moved.end), original: at0, source: event, key: `${event.id}:${original}` });
      }
      if (time >= original) break;
    }
  }
  return found.sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** Every occurrence of every event in a span, earliest first. */
export function allOccurrences(events: CalendarEvent[], from: Date, to: Date): Occurrence[] {
  return events.flatMap((event) => occurrences(event, from, to)).sort((a, b) => a.start.getTime() - b.start.getTime() || a.event.title.localeCompare(b.event.title));
}

export const dayNumberOf = (date: Date): number => dayNumber(date);

/** An occurrence as placed in a row of days: which column it starts in, how many it spans, and which line it sits on. */
export interface Segment {
  occurrence: Occurrence;
  column: number;
  span: number;
  lane: number;
  /** It began before this row, or carries on after it. */
  fromBefore: boolean;
  toAfter: boolean;
}

/**
 * Places occurrences in a row of consecutive days so that none overlap: bars
 * first, longest first, each on the highest free line.
 */
export function layoutRow(items: Occurrence[], rowStart: Date, days = 7): Segment[] {
  const first = dayNumber(rowStart);
  const last = first + days - 1;
  const inRow = items
    .filter((o) => o.first <= last && o.last >= first)
    .sort((a, b) => Number(b.banner) - Number(a.banner) || a.first - b.first || b.last - b.first - (a.last - a.first) || a.start.getTime() - b.start.getTime());
  const taken: boolean[][] = [];
  return inRow.map((occurrence) => {
    const column = Math.max(occurrence.first, first) - first;
    const span = Math.min(occurrence.last, last) - first - column + 1;
    let lane = 0;
    const free = (row: boolean[] | undefined) => !row || !row.slice(column, column + span).some(Boolean);
    while (!free(taken[lane])) lane += 1;
    const row = (taken[lane] ??= Array<boolean>(days).fill(false));
    for (let c = column; c < column + span; c += 1) row[c] = true;
    return { occurrence, column, span, lane, fromBefore: occurrence.first < first, toAfter: occurrence.last > last };
  });
}

/** A timed occurrence as placed in one day's column: minutes from midnight, and which of how many side-by-side columns. */
export interface Block {
  occurrence: Occurrence;
  top: number;
  height: number;
  column: number;
  columns: number;
}

/** Places a day's timed events down the day, side by side where they overlap. */
export function layoutDay(items: Occurrence[], day: Date): Block[] {
  const dayStart = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const number = dayNumber(day);
  const timed = items
    .filter((o) => !o.banner && o.first === number)
    .map((occurrence) => {
      const top = Math.max(0, Math.round((occurrence.start.getTime() - dayStart) / 60_000));
      const bottom = Math.min(1440, Math.round((occurrence.end.getTime() - dayStart) / 60_000));
      // Short events still need room for their title.
      return { occurrence, top, height: Math.max(bottom - top, 24), column: 0, columns: 1 };
    })
    .sort((a, b) => a.top - b.top || b.height - a.height);

  // Events that overlap, directly or through others, share the width between them.
  let group: Block[] = [];
  let groupEnd = -1;
  const close = () => {
    const columns = Math.max(0, ...group.map((b) => b.column)) + 1;
    for (const block of group) block.columns = columns;
    group = [];
  };
  for (const block of timed) {
    if (block.top >= groupEnd) close();
    const used = new Set(group.filter((b) => b.top + b.height > block.top).map((b) => b.column));
    let column = 0;
    while (used.has(column)) column += 1;
    block.column = column;
    group.push(block);
    groupEnd = Math.max(groupEnd, block.top + block.height);
  }
  close();
  return timed;
}

/** When an event happens, in words: "Thu, Oct 8, all day", "Thu, Oct 8, 09:00 – 10:00", or with both dates when it runs over several days. */
export function eventWhen(event: Pick<CalendarEvent, 'start' | 'end' | 'allDay'>): string {
  const start = new Date(event.start);
  const end = new Date(event.end);
  const date = (d: Date, utc: boolean) => d.toLocaleDateString(formatLocale(), { weekday: 'short', month: 'short', day: 'numeric', ...(utc ? { timeZone: 'UTC' } : {}) });
  if (event.allDay) {
    const last = new Date(Math.max(start.getTime(), end.getTime() - DAY));
    return last.getTime() === start.getTime() ? t('{date}, all day', { date: date(start, true) }) : t('{first} – {last}, all day', { first: date(start, true), last: date(last, true) });
  }
  const sameDay = dateValue(start) === dateValue(end);
  return sameDay ? `${date(start, false)}, ${shortClock(start)} – ${shortClock(end)}` : `${date(start, false)}, ${shortClock(start)} – ${date(end, false)}, ${shortClock(end)}`;
}

/** How an event repeats, in words. Empty when it does not. */
/** Weekday names, Sunday first as in Date. */
export const WEEKDAY_NAMES = [t('Sunday'), t('Monday'), t('Tuesday'), t('Wednesday'), t('Thursday'), t('Friday'), t('Saturday')];
const ORDINALS = () => ['', t('first'), t('second'), t('third'), t('fourth')];

/** The calendar day an event's form starts on, or undefined before a date is chosen. */
export function calendarDayOf(fields: Pick<EventFields, 'startDate'>): CalendarDay | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fields.startDate);
  return match ? { year: Number(match[1]), month: Number(match[2]) - 1, day: Number(match[3]) } : undefined;
}

/** "the second Tuesday" or "the last Friday", for a monthly repeat on a weekday's place in the month. */
export function weekdayPlace(day: CalendarDay, weekOfMonth: number): string {
  return t('the {place} {weekday}', { place: weekOfMonth === -1 ? t('last') : ORDINALS()[weekOfMonth], weekday: WEEKDAY_NAMES[weekdayOf(day)] });
}

/** `allDay`: its last date is a day in UTC, not a moment here. */
export function repeatLabel(repeat: EventRepeat | undefined, first?: CalendarDay, allDay = false): string {
  if (!repeat) return '';
  const n = repeat.interval;
  let every = {
    daily: tn(n, 'Every day', 'Every {n} days'),
    weekly: tn(n, 'Every week', 'Every {n} weeks'),
    monthly: tn(n, 'Every month', 'Every {n} months'),
    yearly: tn(n, 'Every year', 'Every {n} years'),
  }[repeat.freq];
  if (repeat.freq === 'weekly' && repeat.weekdays?.length) {
    const days = [...repeat.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => new Date(2026, 0, 4 + d).toLocaleDateString(formatLocale(), { weekday: 'short' }));
    every += t(' on {days}', { days: days.join(', ') });
  }
  if (repeat.freq === 'monthly' && repeat.weekOfMonth !== undefined && first) every += t(' on {first}', { first: weekdayPlace(first, repeat.weekOfMonth) });
  const ends = repeat.until
    ? t(', until {date}', { date: new Date(repeat.until).toLocaleDateString(formatLocale(), { month: 'short', day: 'numeric', year: 'numeric', ...(allDay ? { timeZone: 'UTC' } : {}) }) })
    : repeat.count
      ? tn(repeat.count, ', once', ', {n} times')
      : '';
  return every + ends;
}

/** The moment an occurrence's reminder is due, or undefined when the event has none. */
export function reminderTime(occurrence: Occurrence): Date | undefined {
  const minutes = occurrence.event.reminderMinutes;
  if (minutes === undefined) return undefined;
  if (!occurrence.event.allDay) return new Date(occurrence.start.getTime() - minutes * 60_000);
  // Counted on the clock rather than in elapsed time, so "9:00 on the day" is 9:00 even on the day the clocks change.
  return new Date(occurrence.start.getUTCFullYear(), occurrence.start.getUTCMonth(), occurrence.start.getUTCDate(), 0, -minutes);
}

export interface DueReminder {
  /** Identifies this reminder of this date of this event, so it is shown once. */
  key: string;
  occurrence: Occurrence;
  at: Date;
}

/** How long after its time a reminder is still worth showing, for one that came due while Dakiya was closed. */
export const REMINDER_GRACE_MS = 12 * 3_600_000;

/**
 * Reminders whose time has come and that have not been shown: those due in the
 * last twelve hours, unless the event itself is already over.
 */
export function dueReminders(events: CalendarEvent[], now: Date, shown: ReadonlySet<string>): DueReminder[] {
  // Reminders can be set up to four weeks ahead of an event.
  const upcoming = allOccurrences(events.filter((e) => e.reminderMinutes !== undefined), new Date(now.getTime() - 2 * DAY), new Date(now.getTime() + 30 * DAY));
  return upcoming.flatMap((occurrence) => {
    const at = reminderTime(occurrence);
    if (!at) return [];
    const key = `${occurrence.event.id}:${occurrence.start.getTime()}:${occurrence.event.reminderMinutes}`;
    const waited = now.getTime() - at.getTime();
    const over = occurrence.event.allDay ? occurrence.last < dayNumber(now) : occurrence.end.getTime() < now.getTime();
    return waited >= 0 && waited <= REMINDER_GRACE_MS && !over && !shown.has(key) ? [{ key, occurrence, at }] : [];
  });
}

/** When an event is, relative to now, for a reminder: "today, all day", "tomorrow at 09:00", "in 10 minutes". */
export function reminderWhen(occurrence: Occurrence, now: Date): string {
  const days = occurrence.first - dayNumber(now);
  const day = days === 0 ? t('today') : days === 1 ? t('tomorrow') : days < 0 ? t('earlier') : t('on {date}', { date: new Date(now.getFullYear(), now.getMonth(), now.getDate() + days).toLocaleDateString(formatLocale(), { weekday: 'long', month: 'short', day: 'numeric' }) });
  if (occurrence.event.allDay) return days < 0 ? t('going on now') : day;
  const minutes = Math.round((occurrence.start.getTime() - now.getTime()) / 60_000);
  if (minutes <= 0) return occurrence.end.getTime() > now.getTime() ? t('started at {value}', { value: shortClock(occurrence.start) }) : t('was at {value}', { value: shortClock(occurrence.start) });
  if (minutes < 60) return tn(minutes, 'in {n} minute', 'in {n} minutes');
  return t('{day} at {value}', { day, value: shortClock(occurrence.start) });
}

/** The calendar that contacts' birthdays are shown in. It exists only on screen: nothing of it is stored. */
export const BIRTHDAYS: Calendar = { id: 'birthdays', name: t('Birthdays'), color: '#e0a44a', shared: true, access: 'view', isDefault: false };

/**
 * Each contact's birthday as an all-day event that comes round every year, with a reminder at 9:00
 * on the day. Someone in both the reader's contacts and a shared book is listed once.
 */
export function birthdayEvents(contacts: Contact[]): CalendarEvent[] {
  const seen = new Set<string>();
  return contacts.flatMap((contact): CalendarEvent[] => {
    const start = new Date(`${contact.birthday}T00:00:00Z`);
    const key = `${contact.email}/${contact.birthday}`;
    if (!contact.birthday || Number.isNaN(start.getTime()) || seen.has(key)) return [];
    seen.add(key);
    return [
      {
        id: `birthday-${contact.id}`,
        calendarId: BIRTHDAYS.id,
        title: `${contact.name || contact.email}'s birthday`,
        start: start.toISOString(),
        end: new Date(start.getTime() + DAY).toISOString(),
        allDay: true,
        location: '',
        notes: t('Born {birthday}. Change this in Contacts.', { birthday: contact.birthday }),
        repeat: { freq: 'yearly', interval: 1 },
        reminderMinutes: -540,
        attendees: [],
      } as CalendarEvent,
    ];
  });
}
