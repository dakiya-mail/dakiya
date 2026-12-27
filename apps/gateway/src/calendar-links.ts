import type { Sql } from './db.js';
import { requestPublic } from './mail/hosts.js';
import { parseCalendarFile } from './mail/invitation.js';
import { describeError } from './sync.js';
import { filled, say } from './said.js';

/**
 * Calendars kept in step with ones published elsewhere, by their link: Google Calendar's "secret address in iCal
 * format" or public address, a shared iCloud calendar, Outlook's published calendar, or any .ics address. The link
 * is fetched every so many minutes and the calendar made to match it: events added, changed and removed. Nothing
 * goes back; such a calendar can only be looked at in Dakiya.
 */

/** The largest calendar file fetched, and how many of its events are kept. */
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_EVENTS = 5000;
/** How often a calendar may ask to be fetched, in minutes: from every quarter of an hour to once a day. */
export const REFRESH_MINUTES = { min: 15, max: 1440, default: 60 } as const;

/**
 * The address to fetch for a link as people share it. `webcal:` is https; a Google Calendar page that names a public
 * calendar (…?cid=… or embed?src=…) becomes that calendar's public .ics address. Undefined for anything else that is
 * not a web address.
 */
export function feedAddress(link: string): string | undefined {
  let url: URL;
  try {
    url = new URL(link.trim().replace(/^webcals?:\/\//i, 'https://'));
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  if (url.hostname === 'calendar.google.com' && !url.pathname.includes('/ical/')) {
    const cid = url.searchParams.get('cid');
    const src = url.searchParams.get('src');
    let id = src ?? undefined;
    if (!id && cid) {
      // The cid of a sharing link is the calendar's id in base64; a plain id is used as it is.
      const decoded = Buffer.from(cid.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      id = /^[\w.+-]+@[\w.-]+$/.test(decoded) ? decoded : cid;
    }
    if (id) return `https://calendar.google.com/calendar/ical/${encodeURIComponent(id)}/public/basic.ics`;
  }
  return url.toString();
}

/** What fetching a calendar's link brought. */
export type FeedResult = { changed: false } | { changed: true; added: number; updated: number; removed: number };

export class CalendarFeeds {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(private readonly deps: { sql: Sql; log?: { warn: (obj: object, msg: string) => void }; fetch?: typeof requestPublic }) {}

  /** Reads a link once, without keeping anything: undefined when it is a calendar, else why not. */
  async check(url: string): Promise<string | undefined> {
    try {
      const body = await this.download(url);
      return body !== undefined && parseCalendarFile(body) ? undefined : say('That link does not lead to a calendar (.ics) file.');
    } catch (err) {
      return describeError(err);
    }
  }

  private async download(url: string, etag?: string | null): Promise<string | undefined> {
    const response = await (this.deps.fetch ?? requestPublic)(url, {
      maxBytes: MAX_BYTES,
      timeoutMs: 20_000,
      redirects: 3,
      protocols: ['https:', 'http:'],
      headers: { accept: 'text/calendar, */*;q=0.5', ...(etag ? { 'if-none-match': etag } : {}) },
    });
    if (response.status === 304) return undefined;
    if (response.status === 404 || response.status === 410) throw new Error(say('The calendar is no longer at that link (it may have been unshared or its link reset).'));
    if (response.status === 401 || response.status === 403) throw new Error(say('The calendar is not shared at that link any more.'));
    if (response.status < 200 || response.status >= 300) throw new Error(filled(say('The calendar\'s server answered {status}.'), { status: response.status }));
    this.lastEtag = typeof response.headers.etag === 'string' ? response.headers.etag : undefined;
    return response.body.toString('utf8');
  }
  private lastEtag: string | undefined;

  /** Fetches one calendar's link and makes the calendar match it. A failure is kept on the calendar to show. */
  async refresh(calendarId: string): Promise<FeedResult> {
    const { sql } = this.deps;
    const [calendar] = await sql<{ id: string; source_url: string; source_etag: string | null }[]>`
      SELECT id, source_url, source_etag FROM calendars WHERE id = ${calendarId} AND source_url IS NOT NULL`;
    if (!calendar) return { changed: false };
    try {
      this.lastEtag = undefined;
      const body = await this.download(calendar.source_url, calendar.source_etag);
      if (body === undefined) {
        await sql`UPDATE calendars SET source_synced_at = now(), source_error = NULL WHERE id = ${calendar.id}`;
        return { changed: false };
      }
      const parsed = parseCalendarFile(body);
      if (!parsed) throw new Error(say('What is at the link is not a calendar (.ics) file.'));
      const result = await this.apply(calendar.id, parsed.slice(0, MAX_EVENTS));
      await sql`UPDATE calendars SET source_synced_at = now(), source_error = NULL, source_etag = ${this.lastEtag ?? null} WHERE id = ${calendar.id}`;
      return { changed: true, ...result };
    } catch (err) {
      const message = describeError(err);
      this.deps.log?.warn({ calendarId, err: message }, 'calendar link could not be read');
      await sql`UPDATE calendars SET source_synced_at = now(), source_error = ${message} WHERE id = ${calendar.id}`;
      throw err;
    }
  }

  /**
   * Makes a calendar's events those of the file: matched by UID, so an event keeps its place (and the reminders already
   * sent for it) from one fetch to the next. The events belong to nobody in particular: they are the link's.
   */
  private async apply(calendarId: string, events: NonNullable<ReturnType<typeof parseCalendarFile>>) {
    const { sql } = this.deps;
    return sql.begin(async (tx) => {
      const held = new Map((await tx<{ id: string; uid: string }[]>`SELECT id, uid FROM events WHERE calendar_id = ${calendarId} AND uid IS NOT NULL`).map((row) => [row.uid, row.id]));
      let added = 0;
      let updated = 0;
      const seen = new Set<string>();
      for (const event of events) {
        const uid = event.uid.slice(0, 500);
        if (seen.has(uid)) continue;
        seen.add(uid);
        const values = {
          title: event.title.slice(0, 300) || '(no title)',
          starts_at: event.start,
          ends_at: event.end,
          all_day: event.allDay,
          location: event.location.slice(0, 500),
          notes: event.notes.slice(0, 4000),
          repeat: event.repeat ? tx.json(event.repeat as never) : null,
          skipped: event.skipped,
          overrides: tx.json(event.overrides as never),
          reminder_minutes: event.reminderMinutes ?? null,
        };
        const id = held.get(uid);
        if (id) {
          await tx`UPDATE events SET ${tx(values)}, updated_at = now() WHERE id = ${id}`;
          updated += 1;
        } else {
          await tx`INSERT INTO events ${tx({ ...values, user_id: null, calendar_id: calendarId, uid })}`;
          added += 1;
        }
      }
      const gone = [...held].filter(([uid]) => !seen.has(uid)).map(([, id]) => id);
      if (gone.length > 0) await tx`DELETE FROM events WHERE id IN ${tx(gone)}`;
      return { added, updated, removed: gone.length };
    });
  }

  /** Refreshes every calendar whose time has come, one after another. */
  refreshDue(): Promise<void> {
    this.running ??= (async () => {
      const due = await this.deps.sql<{ id: string }[]>`
        SELECT id FROM calendars WHERE source_url IS NOT NULL
          AND (source_synced_at IS NULL OR source_synced_at < now() - make_interval(mins => coalesce(source_refresh_minutes, ${REFRESH_MINUTES.default})))
        ORDER BY source_synced_at NULLS FIRST LIMIT 50`;
      for (const { id } of due) await this.refresh(id).catch(() => {});
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.refreshDue().catch(() => {}), 60_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => {});
  }
}
