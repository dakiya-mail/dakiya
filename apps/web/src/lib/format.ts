import { withoutTracking } from './tracking';
import type { EmailAddress } from '@dakiya/shared';
import { getPrefs, hourCycle } from './prefs';
import { formatLocale, language, t, tn } from './i18n';

const DAY = 86_400_000;

/** The `timeZone` option for date formatting: the chosen zone, or nothing to use this device's. */
function zone(): { timeZone?: string } {
  const { timeZone } = getPrefs();
  return timeZone === 'auto' ? {} : { timeZone };
}

/** The calendar date of an instant in the chosen time zone, as year, month and day numbers. */
function calendarDate(date: Date): { year: number; month: number; day: number } {
  // en-CA writes dates as YYYY-MM-DD, which is easy to take apart.
  const [year, month, day] = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', ...zone() })
    .format(date)
    .split('-')
    .map(Number);
  return { year: year!, month: month!, day: day! };
}

/** A number that goes up by one each calendar day in the chosen time zone. */
function dayNumber(date: Date): number {
  const { year, month, day } = calendarDate(date);
  return Date.UTC(year, month - 1, day) / DAY;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The locale whose habits give the chosen date order. `undefined` follows the browser's language. */
function dateLocale(): string | undefined {
  const { dateFormat } = getPrefs();
  // In another language its own habits are kept: English date orders would bring English month names with them.
  if (language() !== 'en') return formatLocale();
  if (dateFormat === 'dmy') return 'en-GB';
  if (dateFormat === 'mdy') return 'en-US';
  return undefined;
}

/** A day and month, with the year when it is not the current one, in the chosen date format. */
function shortDate(date: Date, now: Date): string {
  const { year, month, day } = calendarDate(date);
  if (getPrefs().dateFormat === 'iso') return `${year}-${pad(month)}-${pad(day)}`;
  const otherYear = year !== calendarDate(now).year;
  return date.toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric', ...(otherYear ? { year: 'numeric' } : {}), ...zone() });
}

/** The hour style that goes with the chosen clock: 24-hour times are written with two digits, as in 09:05. */
function hourStyle(): { hour: 'numeric' | '2-digit'; hour12?: boolean } {
  const cycle = hourCycle();
  return { hour: cycle.hour12 === false ? '2-digit' : 'numeric', ...cycle };
}

function clock(date: Date): string {
  return date.toLocaleTimeString(dateLocale(), { ...hourStyle(), minute: '2-digit', ...zone() });
}

/** A clock time in the reader's chosen format and time zone. */
export function shortClock(date: Date): string {
  return clock(date);
}

/** A day and a clock time, such as "Thu, Oct 8, 08:00". */
export function dayAndTime(date: Date): string {
  return `${date.toLocaleDateString(formatLocale(), { weekday: 'short', month: 'short', day: 'numeric' })}, ${clock(date)}`;
}

/** Times offered for snoozing a message, worked out from now. */
export function snoozeChoices(now = new Date()): { label: string; when: Date }[] {
  const at = (daysAhead: number, hour: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + daysAhead);
    d.setHours(hour, 0, 0, 0);
    return d;
  };
  // Days until the coming Saturday and Monday, counting a full week when today is that day.
  const toSaturday = (6 - now.getDay() + 7) % 7 || 7;
  const toMonday = (8 - now.getDay()) % 7 || 7;
  return [
    { label: t('In three hours'), when: new Date(now.getTime() + 3 * 3_600_000) },
    ...(now.getHours() < 17 ? [{ label: t('This evening'), when: at(0, 18) }] : []),
    { label: t('Tomorrow morning'), when: at(1, 8) },
    { label: t('This weekend'), when: at(toSaturday, 9) },
    { label: t('Next week'), when: at(toMonday, 8) },
  ];
}

/** The people in a conversation, in the room a list row has: the first, the last, and a gap when more wrote between. */
export function conversationSenders(senders: string[]): string {
  const short = senders.map((name) => (senders.length > 1 ? (name.split(/[\s@]/)[0] ?? name) : name));
  if (short.length <= 3) return short.join(', ');
  return `${short[0]} .. ${short[short.length - 2]}, ${short[short.length - 1]}`;
}

/** How long ago something happened, in a few words: "just now", "5 minutes ago", "3 days ago". */
function ago(date: Date, now: Date): string | undefined {
  const minutes = Math.round((now.getTime() - date.getTime()) / 60_000);
  if (minutes < 1) return t('just now');
  if (minutes < 60) return tn(minutes, '{n} minute ago', '{n} minutes ago');
  const hours = Math.round(minutes / 60);
  if (hours < 24) return tn(hours, '{n} hour ago', '{n} hours ago');
  const days = Math.round(hours / 24);
  if (days < 30) return tn(days, '{n} day ago', '{n} days ago');
  return undefined;
}

/** The heading a message is grouped under in the list. */
export function dayLabel(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const days = dayNumber(now) - dayNumber(date);
  if (days <= 0) return t('Today');
  if (days === 1) return t('Yesterday');
  if (days < 7) return date.toLocaleDateString(formatLocale(), { weekday: 'long', ...zone() });
  const otherYear = calendarDate(date).year !== calendarDate(now).year;
  return date.toLocaleDateString(formatLocale(), { month: 'long', ...(otherYear ? { year: 'numeric' } : {}), ...zone() });
}

/** Time for today's mail, a short date for anything older. */
export function shortTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (dayNumber(date) !== dayNumber(now)) return shortDate(date, now);
  if (!getPrefs().relativeTimes) return clock(date);
  // Compact, to fit the narrow time column of the list.
  const minutes = Math.round((now.getTime() - date.getTime()) / 60_000);
  if (minutes < 1) return t('now');
  return minutes < 60 ? t('{minutes} min ago', { minutes }) : t('{hours} h ago', { hours: Math.round(minutes / 60) });
}

/** A full timestamp for an open message, with how long ago it was when that is wanted. */
export function longTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const prefs = getPrefs();
  let stamp: string;
  if (prefs.dateFormat === 'iso') {
    const weekday = prefs.showWeekday ? `${date.toLocaleDateString('en-GB', { weekday: 'short', ...zone() })} ` : '';
    stamp = `${weekday}${shortDate(date, now)}, ${clock(date)}`;
  } else {
    const otherYear = calendarDate(date).year !== calendarDate(now).year;
    stamp = date.toLocaleString(dateLocale(), {
      ...(prefs.showWeekday ? { weekday: 'short' } : {}),
      day: 'numeric',
      month: 'short',
      ...hourStyle(),
      minute: '2-digit',
      ...(otherYear ? { year: 'numeric' } : {}),
      ...zone(),
    });
  }
  const since = prefs.showAgo ? ago(date, now) : undefined;
  return since ? `${stamp} (${since})` : stamp;
}

/** The time zones the browser knows, for the settings page. Just UTC on browsers that cannot list them. */
export function timeZones(): string[] {
  const list = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  return list.includes('UTC') ? list : ['UTC', ...list];
}

/** The time zone this device is set to. */
export function deviceTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function initials(from: EmailAddress[]): string {
  const name = senderName(from).replace(/[^\p{L}\p{N} ]/gu, ' ').trim();
  const parts = name.split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1]![0] : '')).toUpperCase() || '?';
}

export function senderName(from: EmailAddress[]): string {
  const first = from[0];
  if (!first) return t('Unknown sender');
  return first.name || first.address;
}

/** A stretch of plain text: ordinary words, or something to make a link of. */
export interface TextPiece {
  text: string;
  /** Where the piece leads when it is a web or email address. */
  href?: string;
}

/**
 * Plain text cut into words and the web and email addresses among them. Only http, https and
 * www addresses become links; punctuation that ends a sentence is left outside the link.
 */
export function linkify(text: string, cleanLinks = false): TextPiece[] {
  const pieces: TextPiece[] = [];
  const pattern = /\b(?:https?:\/\/|www\.)[^\s<>"']+|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    let found = match[0];
    // "See https://example.com/a." ends the sentence, not the address; a closing bracket belongs to it only when it opened one.
    const unopened = (value: string) => value.split(')').length > value.split('(').length;
    while (/[.,;:!?'"]$/.test(found) || (found.endsWith(')') && unopened(found))) found = found.slice(0, -1);
    if (!found) continue;
    const start = match.index;
    if (start > last) pieces.push({ text: text.slice(last, start) });
    const href = found.includes('://') ? found : found.startsWith('www.') ? `https://${found}` : `mailto:${found}`;
    // The words stay as written; only where the link goes loses its tracking codes.
    pieces.push({ text: found, href: cleanLinks ? withoutTracking(href).href : href });
    last = start + found.length;
  }
  if (last < text.length) pieces.push({ text: text.slice(last) });
  return pieces;
}

/** "Firefox on Windows" from a browser's user agent; good enough to recognise a device, not to identify it. */
export function describeDevice(userAgent: string): string {
  if (!userAgent) return t('Unknown browser');
  // The Dakiya app says which phone it is on, so one that was lost can be told from the others and signed out.
  const app = /^Dakiya-Android(?: \((.+)\))?$/.exec(userAgent);
  if (app) return t('Dakiya app on {phone}', { phone: app[1] ?? 'Android' });
  const browser =
    ([
      [/Edg(e|A|iOS)?\//, 'Edge'],
      [/OPR\/|Opera/, 'Opera'],
      [/SamsungBrowser\//, 'Samsung Internet'],
      [/Firefox\/|FxiOS\//, 'Firefox'],
      [/Chrome\/|CriOS\//, 'Chrome'],
      [/Safari\//, 'Safari'],
    ].find(([pattern]) => (pattern as RegExp).test(userAgent))?.[1] as string | undefined) ?? t('A browser');
  const system =
    [
      [/iPhone|iPad|iPod/, 'iOS'],
      [/Android/, 'Android'],
      [/Windows/, 'Windows'],
      [/Mac OS X|Macintosh/, 'macOS'],
      [/CrOS/, 'ChromeOS'],
      [/Linux/, 'Linux'],
    ].find(([pattern]) => (pattern as RegExp).test(userAgent))?.[1] as string | undefined;
  return system ? t('{browser} on {system}', { browser, system }) : browser;
}

/** A mailbox size for people: "640 MB", "2.1 GB", "15 GB". */
export function storageSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb < 10 ? Math.round(mb * 10) / 10 : Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb < 100 ? Math.round(gb * 10) / 10 : Math.round(gb)} GB`;
}

/** "2.1 GB of 15 GB used", or "2.1 GB used" where the server sets no limit. */
export function storageText({ used, limit }: { used: number; limit?: number }): string {
  return limit ? t('{used} of {limit} used', { used: storageSize(used), limit: storageSize(limit) }) : `${storageSize(used)} used`;
}
