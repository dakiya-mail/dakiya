import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { CALENDAR_PROVIDERS, FOLDER_COLORS, type CalendarProvider, type CalendarSource } from '@dakiya/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { MicrosoftRegistration } from './accounts/microsoft-oauth.js';
import { MicrosoftAuthError } from './accounts/microsoft-oauth.js';
import { MicrosoftDeviceSignIns, signedInAs } from './accounts/microsoft-device.js';
import { fail, parseBody, requireUser } from './auth.js';
import { icsEventOf, type EventRow } from './calendar.js';
import type { IcsEvent } from './mail/ics.js';
import { CalDavRemote, type CalendarRemote, type Outgoing, type RemoteEvent } from './caldav.js';
import { CardDavError, refusedThere } from './carddav.js';
import type { Config } from './config.js';
import type { CredentialStore } from './credentials.js';
import { GOOGLE, type ContactSync } from './contact-sync.js';
import type { SecretBox } from './crypto.js';
import type { Sql } from './db.js';
import { MailHostRefused } from './mail/hosts.js';
import { buildCalendarFile } from './mail/ics.js';
import type { FileAttachment, FileEvent } from './mail/invitation.js';
import { MicrosoftCalendarRemote, MICROSOFT_CALENDAR_SCOPE, MICROSOFT_GRAPH_SCOPE } from './microsoft-calendar.js';
import { describeError } from './sync.js';
import { say } from './said.js';
import { oneAtATime } from './limits.js';

/**
 * Calendar accounts elsewhere kept in step with Dakiya, both ways. Every calendar of the account becomes one of the
 * person's own calendars here; what changes there comes here, and what changes here (in the app, from a phone over
 * Dakiya's CalDAV, by import) goes back. Over CalDAV with a password (iCloud, Yahoo, a mail server's own such as
 * mailcow's SOGo), Google's signed in with Google, and Microsoft's through its calendar API. When an event changed on
 * both sides between two syncs, the newer change wins; one deleted on either side is deleted on the other.
 */

/**
 * Every quarter of an hour in full; every minute a cheap check of whether anything changed there; a few seconds after a
 * change here; and, for Microsoft where Dakiya has a public https address, a few seconds after Microsoft says so.
 */
const SYNC_EVERY_MS = 15 * 60_000;
const CHECK_EVERY_MS = 60_000;
const SOON_MS = 5_000;
const NOTICE_MS = 2_000;
/** Microsoft allows a subscription to calendar events under three days; it is renewed when less than a day is left. */
const PUSH_FOR_MS = 2.5 * 86_400_000;
const PUSH_RENEW_MS = 86_400_000;
const MAX_PER_CALENDAR = 5000;
const MAX_CALENDARS_PER_SOURCE = 20;
const MAX_SOURCES = 10;
const FETCH_BATCH = 50;
const GRAPH = 'https://graph.microsoft.com/v1.0';

const GOOGLE_CALENDAR_SCOPE = 'openid email https://www.googleapis.com/auth/calendar';
const googleCalDav = (email: string) => `https://apidata.googleusercontent.com/caldav/v2/${encodeURIComponent(email)}/user`;

interface SourceRow {
  id: string;
  user_id: string;
  kind: 'caldav' | 'google' | 'microsoft';
  name: string;
  server_url: string;
  username: string;
  secret_sealed: string;
  last_sync_at: Date | null;
  last_error: string | null;
}

interface KeptCalendar {
  id: string;
  remote_href: string;
  remote_writable: boolean;
  remote_ctag?: string | null;
}

interface KeptEvent extends EventRow {
  remote_href: string | null;
  remote_etag: string | null;
  remote_data: string | null;
  dirty: boolean;
  updated_at: Date;
  attachments_read: boolean;
  /** Which writing of the row this is (its xmin): another once anything about it is changed. */
  version: string;
}

/**
 * An event of Dakiya's as it is written there. Guests are left out: Dakiya sends invitations itself, and a calendar
 * server given guests may send its own as well. Those an event already has there stay as they are.
 */
/** Compares a secret in the same time whatever it holds, so how long a wrong guess takes tells nothing. */
function sameSecret(given: string, kept: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(kept).digest();
  return timingSafeEqual(a, b);
}

export function outgoingOf(row: EventRow, timeZone: string, attachments: IcsEvent['attachments'] = [], keepAttachments = false): Outgoing {
  const own = { ...row, attendees: [], organizer: null };
  const event: FileEvent = {
    uid: row.uid ?? `${row.id}@dakiya`,
    title: row.title,
    start: row.starts_at.toISOString(),
    end: row.ends_at.toISOString(),
    allDay: row.all_day,
    location: row.location,
    notes: row.notes,
    ...(row.repeat ? { repeat: row.repeat } : {}),
    ...(row.reminder_minutes !== null ? { reminderMinutes: row.reminder_minutes } : {}),
    skipped: row.skipped.map((d) => d.toISOString()),
    overrides: row.overrides,
    simplified: false,
  };
  return { ics: buildCalendarFile([icsEventOf(own, timeZone, attachments)]), event, timeZone, keepAttachments };
}

export interface CalendarSyncDeps {
  sql: Sql;
  secrets: SecretBox;
  config: Pick<Config, 'ALLOW_INSECURE_MAIL' | 'PUBLIC_URL'>;
  /** Google sign-in, as set up for contacts; the same OAuth client serves both. */
  contacts: ContactSync;
  microsoft?: MicrosoftRegistration | undefined;
  /** After the person allowed Microsoft, so their mailboxes' contacts are tried at once too. */
  onMicrosoftAllowed?: (userId: string) => Promise<void>;
  /** Microsoft mailboxes' sign-ins, whose calendars are connected from them. */
  credentials?: CredentialStore | undefined;
  log?: { warn: (obj: object, msg: string) => void };
  /** Tells the person's open tabs when events came in from elsewhere. */
  events?: { publish: (userId: string, event: { type: 'calendar' }) => void };
  /** Stands in for the calendars' servers in tests. */
  fetch?: typeof fetch;
}

export class CalendarSync {
  private timer: NodeJS.Timeout | undefined;
  private checker: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  /** Sources Microsoft just told of a change, waiting a moment in case more changes follow. */
  private readonly noticed = new Map<string, NodeJS.Timeout>();
  /** Microsoft calendars whose subscription could not be made, and when that was last tried; tried again after an hour. */
  private readonly pushFailed = new Map<string, number>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly soon = new Map<string, NodeJS.Timeout>();
  /** Microsoft access tokens, kept until they run out. */
  private readonly tokens = new Map<string, { token: string; until: number }>();
  /** Microsoft mailboxes whose sign-in was last tried for their calendar, and when; and those Microsoft said need permission. */
  private readonly linkTried = new Map<string, number>();
  private readonly needsPermission = new Set<string>();

  constructor(private readonly deps: CalendarSyncDeps) {}

  /** Makes a source and syncs it the first time. One whose first sync fails is kept, with the reason, to correct. */
  /**
   * Connects a calendar account and syncs it once. Counted with the person's others as it is kept, one at a time, so
   * that accounts connected at once cannot pass the limit: nothing is kept, and `undefined` returned, when they are full.
   */
  async add(userId: string, kind: SourceRow['kind'], name: string, serverUrl: string, username: string, secret: string): Promise<string | undefined> {
    const id = randomUUID();
    const kept = await oneAtATime(this.deps.sql, 'calendar_sources', userId, async (tx) => {
      const [held] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM calendar_sources WHERE user_id = ${userId}`;
      if ((held?.n ?? 0) >= MAX_SOURCES) return false;
      await tx`
        INSERT INTO calendar_sources (id, user_id, kind, name, server_url, username, secret_sealed)
        VALUES (${id}, ${userId}, ${kind}, ${name}, ${serverUrl}, ${username}, ${this.deps.secrets.seal(secret, `calendars:${id}`)})`;
      return true;
    });
    if (!kept) return undefined;
    await this.sync(id).catch(() => {});
    if (kind === 'microsoft') await this.keepPush(id).catch(() => {});
    return id;
  }

  /** A person's own Microsoft mailboxes whose calendar is not connected, and not turned off. */
  private unlinked(userId?: string) {
    return this.deps.sql<{ id: string; user_id: string; address: string }[]>`
      SELECT a.id, a.user_id, lower(a.address) AS address FROM accounts a
      JOIN users u ON u.id = a.user_id JOIN roles r ON r.id = u.role_id
      WHERE a.kind = 'microsoft' AND a.auth_type = 'oauth_microsoft' AND NOT a.calendar_off AND NOT a.auth_failed
        -- Only for someone whose role lets them connect calendars.
        AND NOT r.built_in AND r.permissions ->> 'calendar_accounts' = 'edit'
        ${userId ? this.deps.sql`AND a.user_id = ${userId}` : this.deps.sql``}
        AND NOT EXISTS (SELECT 1 FROM calendar_sources s WHERE s.user_id = a.user_id AND s.kind = 'microsoft' AND s.username = lower(a.address))`;
  }

  /**
   * Connects the calendar of each Microsoft mailbox from the mailbox's own sign-in, where Microsoft allows it. Where it
   * wants the person's permission first, the mailbox is noted, to ask them. Each is tried at most every half hour.
   */
  async linkMicrosoftMail(userId?: string): Promise<void> {
    if (!this.deps.credentials || !(await this.deps.microsoft?.client())) return;
    for (const mailbox of await this.unlinked(userId)) {
      if ((this.linkTried.get(mailbox.id) ?? 0) > Date.now() - 30 * 60_000) continue;
      this.linkTried.set(mailbox.id, Date.now());
      try {
        const tokens = await this.deps.credentials.exchange(mailbox.id, MICROSOFT_CALENDAR_SCOPE);
        this.needsPermission.delete(mailbox.id);
        const id = randomUUID();
        this.tokens.set(id, { token: tokens.accessToken, until: Date.now() + tokens.expiresIn * 1000 });
        await this.deps.sql`
          INSERT INTO calendar_sources (id, user_id, kind, name, server_url, username, secret_sealed)
          VALUES (${id}, ${mailbox.user_id}, 'microsoft', 'Microsoft', ${GRAPH}, ${mailbox.address}, ${this.deps.secrets.seal(tokens.refreshToken, `calendars:${id}`)})`;
        await this.sync(id).catch(() => {});
      } catch (err) {
        if (err instanceof MicrosoftAuthError && ['invalid_grant', 'consent_required', 'interaction_required'].includes(err.code)) this.needsPermission.add(mailbox.id);
        else this.deps.log?.warn({ accountId: mailbox.id, err: describeError(err) }, "a Microsoft mailbox's calendar could not be connected");
      }
    }
  }

  /** After the person allowed Microsoft again: their mailboxes are tried at once rather than at the next half hour. */
  async relink(userId: string): Promise<void> {
    for (const mailbox of await this.unlinked(userId)) this.linkTried.delete(mailbox.id);
    await this.linkMicrosoftMail(userId);
  }

  /** The person's Microsoft mailboxes whose calendar Microsoft wants their permission for. */
  async awaitingPermission(userId: string): Promise<{ accountId: string; address: string }[]> {
    return (await this.unlinked(userId)).filter((m) => this.needsPermission.has(m.id)).map((m) => ({ accountId: m.id, address: m.address }));
  }

  /** The person connected a Microsoft calendar by signing in: a mailbox of that address may connect by itself again. */
  async microsoftConnected(userId: string, address: string): Promise<void> {
    await this.deps.sql`UPDATE accounts SET calendar_off = false WHERE user_id = ${userId} AND kind = 'microsoft' AND lower(address) = ${address}`;
  }

  /**
   * Answers an invitation in a calendar of Microsoft's through Microsoft itself, which tells the organiser. False for
   * a calendar of any other kind: the answer is then for Dakiya to send by mail.
   */
  async respond(calendarId: string, href: string, response: 'accepted' | 'declined' | 'tentative', sendResponse: boolean): Promise<boolean> {
    const [source] = await this.deps.sql<SourceRow[]>`SELECT s.* FROM calendar_sources s JOIN calendars c ON c.sync_source_id = s.id WHERE c.id = ${calendarId}`;
    if (source?.kind !== 'microsoft') return false;
    await ((await this.remoteOf(source)) as MicrosoftCalendarRemote).respond(href, response, sendResponse);
    void this.sync(source.id).catch(() => {});
    return true;
  }

  /** A calendar's Microsoft account, when it is one of Microsoft's. */
  private async microsoftOf(calendarId: string): Promise<MicrosoftCalendarRemote | undefined> {
    const [source] = await this.deps.sql<SourceRow[]>`SELECT s.* FROM calendar_sources s JOIN calendars c ON c.sync_source_id = s.id WHERE c.id = ${calendarId}`;
    return source?.kind === 'microsoft' ? ((await this.remoteOf(source)) as MicrosoftCalendarRemote) : undefined;
  }

  /** Files on events in calendars of Microsoft's, which keeps them through calls of their own. */
  readonly files = {
    handles: async (calendarId: string) => (await this.microsoftOf(calendarId)) !== undefined,
    add: async (calendarId: string, href: string, file: { name: string; contentType: string; content: Buffer }) => (await this.microsoftOf(calendarId))!.addAttachment(href, file),
    remove: async (calendarId: string, href: string, remoteId: string) => (await this.microsoftOf(calendarId))!.removeAttachment(href, remoteId),
    content: async (calendarId: string, href: string, remoteId: string) => (await this.microsoftOf(calendarId))!.attachmentContent(href, remoteId),
  };

  /** How to reach a source's calendars. */
  async remoteOf(source: SourceRow): Promise<CalendarRemote> {
    const secret = this.deps.secrets.open(source.secret_sealed, `calendars:${source.id}`);
    const opts = { allowHttp: this.deps.config.ALLOW_INSECURE_MAIL, ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}) };
    if (source.kind === 'caldav') return new CalDavRemote({ username: source.username, password: secret }, source.server_url, opts);
    if (source.kind === 'google') {
      const token = await this.deps.contacts.googleToken(`calendar:${source.id}`, secret, 'calendar');
      return new CalDavRemote({ bearer: token }, source.server_url, opts);
    }
    return new MicrosoftCalendarRemote(() => this.microsoftToken(source.id), this.deps.fetch);
  }

  /** A Microsoft access token from the source's refresh token. Microsoft may hand out a new refresh token; it is kept. */
  private async microsoftToken(sourceId: string): Promise<string> {
    const held = this.tokens.get(sourceId);
    if (held && held.until > Date.now() + 60_000) return held.token;
    const client = await this.deps.microsoft?.client();
    if (!client) throw new CardDavError(say('Microsoft sign-in is not set up on this server any more.'));
    const [row] = await this.deps.sql<{ secret_sealed: string }[]>`SELECT secret_sealed FROM calendar_sources WHERE id = ${sourceId}`;
    if (!row) throw new CardDavError(say('The calendar account is gone.'));
    let tokens;
    try {
      tokens = await client.refresh(this.deps.secrets.open(row.secret_sealed, `calendars:${sourceId}`), MICROSOFT_CALENDAR_SCOPE);
    } catch (err) {
      throw new CardDavError(err instanceof MicrosoftAuthError && err.code === 'invalid_grant' ? say('Microsoft no longer lets Dakiya in: sign in with Microsoft again.') : describeError(err), 401);
    }
    if (tokens.refreshToken) await this.deps.sql`UPDATE calendar_sources SET secret_sealed = ${this.deps.secrets.seal(tokens.refreshToken, `calendars:${sourceId}`)} WHERE id = ${sourceId}`;
    this.tokens.set(sourceId, { token: tokens.accessToken, until: Date.now() + tokens.expiresIn * 1000 });
    return tokens.accessToken;
  }

  /** Syncs one source, unless it is already being synced, in which case that sync is waited for. */
  sync(sourceId: string): Promise<void> {
    const current = this.running.get(sourceId);
    if (current) return current;
    const run = this.syncNow(sourceId).finally(() => this.running.delete(sourceId));
    this.running.set(sourceId, run);
    return run;
  }

  /** Syncs a person's calendar accounts a few seconds from now, once, after changes here. */
  later(userId: string): void {
    clearTimeout(this.soon.get(userId));
    const timer = setTimeout(() => {
      this.soon.delete(userId);
      // One already under way may have read things before they were changed: it is let finish, and another made.
      void this.deps.sql<{ id: string }[]>`SELECT id FROM calendar_sources WHERE user_id = ${userId}`
        .then((rows) => Promise.all(rows.map(async (r) => {
          await this.running.get(r.id)?.catch(() => {});
          await this.sync(r.id).catch(() => {});
        })))
        .catch(() => {});
    }, SOON_MS);
    timer.unref();
    this.soon.set(userId, timer);
  }

  /** Changes made in the sync itself are its own: the database is told, so they are not noted as changes made here. */
  private quietly<T>(work: (tx: Sql) => Promise<T>): Promise<T> {
    return this.deps.sql.begin(async (tx) => {
      await tx`SELECT set_config('dakiya.syncing', 'on', true)`;
      return work(tx as unknown as Sql);
    }) as Promise<T>;
  }

  private async syncNow(sourceId: string): Promise<void> {
    const { sql } = this.deps;
    const [source] = await sql<SourceRow[]>`SELECT * FROM calendar_sources WHERE id = ${sourceId}`;
    if (!source) return;
    try {
      const remote = await this.remoteOf(source);
      const found = (await remote.discover()).slice(0, MAX_CALENDARS_PER_SOURCE);
      const kept = await sql<KeptCalendar[]>`SELECT id, remote_href, remote_writable FROM calendars WHERE sync_source_id = ${source.id}`;
      // Calendars added there are added here; those gone there go here, with their events.
      for (const [index, calendar] of found.entries()) {
        const here = kept.find((k) => k.remote_href === calendar.href);
        if (here) {
          if (here.remote_writable !== calendar.writable) await sql`UPDATE calendars SET remote_writable = ${calendar.writable} WHERE id = ${here.id}`;
          continue;
        }
        const color = calendar.color ?? FOLDER_COLORS[index % FOLDER_COLORS.length]!;
        await sql`
          INSERT INTO calendars (user_id, name, color, sync_source_id, remote_href, remote_writable)
          VALUES (${source.user_id}, ${calendar.name}, ${color}, ${source.id}, ${calendar.href}, ${calendar.writable})
          ON CONFLICT (sync_source_id, remote_href) WHERE sync_source_id IS NOT NULL DO NOTHING`;
      }
      const gone = kept.filter((k) => !found.some((c) => c.href === k.remote_href)).map((k) => k.id);
      if (gone.length > 0) await this.quietly((tx) => tx`DELETE FROM calendars WHERE id IN ${tx(gone)}`);

      // Deleted here: deleted there. One changed there since is deleted all the same; deleting it was the later wish.
      for (const tomb of await sql<{ href: string }[]>`SELECT href FROM event_tombstones WHERE source_id = ${source.id}`) {
        await remote.remove(tomb.href);
        await sql`DELETE FROM event_tombstones WHERE source_id = ${source.id} AND href = ${tomb.href}`;
      }

      const [owner] = await sql<{ time_zone: string }[]>`SELECT time_zone FROM users WHERE id = ${source.user_id}`;
      const timeZone = owner?.time_zone || 'UTC';
      // One calendar that fails does not keep the others from syncing; the first failure is what is shown.
      let problem: unknown;
      let changed = gone.length > 0;
      for (const calendar of await sql<KeptCalendar[]>`SELECT id, remote_href, remote_writable FROM calendars WHERE sync_source_id = ${source.id} ORDER BY created_at`) {
        try {
          if (await this.syncCalendar(remote, calendar, timeZone, source.username)) changed = true;
        } catch (err) {
          problem ??= err;
        }
      }
      if (changed) this.deps.events?.publish(source.user_id, { type: 'calendar' });
      if (problem) throw problem;
      await sql`UPDATE calendar_sources SET last_sync_at = now(), last_error = NULL WHERE id = ${source.id}`;
    } catch (err) {
      const message = err instanceof CardDavError || err instanceof MailHostRefused ? err.message : describeError(err);
      this.deps.log?.warn({ sourceId, err: message }, 'calendars could not be synced');
      await sql`UPDATE calendar_sources SET last_sync_at = now(), last_error = ${message} WHERE id = ${source.id}`;
      throw err;
    }
  }

  /** Brings one calendar in step. Returns whether anything here changed. */
  private async syncCalendar(remote: CalendarRemote, calendar: KeptCalendar, timeZone: string, account: string): Promise<boolean> {
    const { sql } = this.deps;
    let listed = await remote.list(calendar.remote_href);
    // Only events changed here are read whole: they are the ones written back, with what is kept of them there.
    const local = await sql<KeptEvent[]>`SELECT *, xmin::text AS version FROM events WHERE calendar_id = ${calendar.id} AND dirty`;

    // What changed here goes there first, where the account may change it.
    let relist = false;
    for (const row of calendar.remote_writable ? local.filter((r) => r.dirty) : []) {
      // Microsoft's attachments are its own calls, made when a file is added; a calendar file carries them inline.
      const files = remote instanceof MicrosoftCalendarRemote
        ? []
        : await sql<{ name: string; contentType: string; content: Buffer | null; url: string | null }[]>`
            SELECT name, content_type AS "contentType", content, url FROM event_attachments WHERE event_id = ${row.id} ORDER BY created_at, id`;
      const outgoing = outgoingOf(row, timeZone, files, !row.attachments_read);
      const there = row.remote_href && listed.has(row.remote_href) ? { href: row.remote_href, etag: row.remote_etag, data: row.remote_data } : undefined;
      let written: Awaited<ReturnType<CalendarRemote['put']>>;
      try {
        written = await remote.put(calendar.remote_href, outgoing, there);
        if (written === 'conflict' && there) {
          // Changed on both sides: the newer change wins.
          const [theirs] = await remote.fetch(calendar.remote_href, [there.href]);
          if (theirs && theirs.changedAt && theirs.changedAt > row.updated_at) {
            await this.quietly((tx) => this.take(tx, calendar.id, theirs, row.id, account));
            continue;
          }
          written = await remote.put(calendar.remote_href, outgoing, theirs ? { href: theirs.href, etag: theirs.etag, data: theirs.data } : { ...there, etag: null });
        }
      } catch (err) {
        // The other side refuses this one change (a meeting someone else organises, say): it goes back to how it is
        // there, or stays in Dakiya only if it is new, so the rest of the calendar keeps syncing.
        if (!refusedThere(err)) throw err;
        this.deps.log?.warn({ eventId: row.id, err: describeError(err) }, 'a change to an event was refused by its calendar');
        const [theirs] = there ? await remote.fetch(calendar.remote_href, [there.href]) : [];
        await this.quietly(async (tx) => {
          if (theirs) await this.take(tx, calendar.id, theirs, row.id, account);
          else await tx`UPDATE events SET dirty = false WHERE id = ${row.id}`;
        });
        continue;
      }
      if (written === 'conflict') continue;
      const { href, etag, data } = written;
      if (!etag) relist = true;
      // Changed here again while it was being written there: that change is still to go.
      const noted = await this.quietly(
        (tx) => tx`
          UPDATE events SET dirty = (xmin::text <> ${row.version}), remote_href = ${href}, remote_etag = ${etag || null}, remote_data = ${data}, uid = coalesce(uid, ${outgoing.event.uid})
          WHERE id = ${row.id}`,
      );
      if (noted.count === 0) {
        // Deleted here meanwhile, before it had a place there to be deleted from: it goes from there too, not back here.
        await remote.remove(href);
        listed.delete(href);
        continue;
      }
      listed.set(href, etag);
    }
    if (relist) listed = await remote.list(calendar.remote_href);

    // Then what changed there comes here.
    const fresh = await sql<Pick<KeptEvent, 'id' | 'remote_href' | 'remote_etag' | 'dirty'>[]>`SELECT id, remote_href, remote_etag, dirty FROM events WHERE calendar_id = ${calendar.id}`;
    const byHref = new Map(fresh.filter((r) => r.remote_href).map((r) => [r.remote_href!, r]));
    const wanted = [...listed].filter(([href, etag]) => byHref.get(href)?.remote_etag !== etag || !etag).map(([href]) => href);
    const room = Math.max(0, MAX_PER_CALENDAR - fresh.length);
    const fetchable = wanted.filter((href) => byHref.has(href) && !byHref.get(href)!.dirty).concat(wanted.filter((href) => !byHref.has(href)).slice(0, room));
    for (let i = 0; i < fetchable.length; i += FETCH_BATCH) {
      const events = await remote.fetch(calendar.remote_href, fetchable.slice(i, i + FETCH_BATCH));
      await this.quietly(async (tx) => {
        for (const event of events) await this.take(tx, calendar.id, event, byHref.get(event.href)?.id, account);
      });
    }
    // Deleted there: deleted here, unless it was changed here since (then it was made there again above).
    const gone = fresh.filter((r) => r.remote_href && !listed.has(r.remote_href) && !r.dirty).map((r) => r.id);
    if (gone.length > 0) await this.quietly((tx) => tx`DELETE FROM events WHERE id IN ${tx(gone)}`);
    // What the calendar says of itself now, everything here and there being the same, for the checks every minute.
    await sql`UPDATE calendars SET remote_ctag = ${(await remote.fingerprint(calendar.remote_href)) ?? null} WHERE id = ${calendar.id}`;
    return fetchable.length > 0 || gone.length > 0;
  }

  /**
   * The check every minute: asks each calendar of each account whether it changed since the last sync, and syncs the
   * account when one did. An account whose last sync failed waits for the quarter-hourly one.
   */
  checkAll(): Promise<void> {
    this.checking ??= (async () => {
      const sources = await this.deps.sql<SourceRow[]>`SELECT * FROM calendar_sources WHERE last_error IS NULL AND last_sync_at IS NOT NULL ORDER BY last_sync_at`;
      for (const source of sources) {
        if (this.running.has(source.id)) continue;
        try {
          const remote = await this.remoteOf(source);
          const calendars = await this.deps.sql<KeptCalendar[]>`SELECT id, remote_href, remote_writable, remote_ctag FROM calendars WHERE sync_source_id = ${source.id}`;
          for (const calendar of calendars) {
            const now = await remote.fingerprint(calendar.remote_href);
            if (now !== undefined && now !== calendar.remote_ctag) {
              await this.sync(source.id).catch(() => {});
              break;
            }
          }
        } catch {
          // Tried again in a minute, and synced in full within the quarter hour.
        }
      }
      await this.keepPush().catch(() => {});
    })().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  /** Where Microsoft sends its notices: only with a public https address, which Microsoft must be able to reach. */
  private get noticeUrl(): string | undefined {
    const base = this.deps.config.PUBLIC_URL?.replace(/\/+$/, '');
    return base?.startsWith('https://') ? `${base}/api/calendar-sources/microsoft/notify` : undefined;
  }

  /**
   * Keeps a Microsoft subscription on each Microsoft calendar, so Microsoft tells Dakiya of a change the moment it
   * happens: made where there is none, renewed when less than a day is left, made again when Microsoft lost it.
   */
  async keepPush(sourceId?: string): Promise<void> {
    const url = this.noticeUrl;
    if (!url) return;
    const { sql } = this.deps;
    const rows = await sql<(KeptCalendar & { source_id: string; push_id: string | null; push_expires: Date | null })[]>`
      SELECT c.id, c.remote_href, c.remote_writable, c.sync_source_id AS source_id, c.push_id, c.push_expires
      FROM calendars c JOIN calendar_sources s ON s.id = c.sync_source_id
      WHERE s.kind = 'microsoft' AND s.last_error IS NULL ${sourceId ? sql`AND s.id = ${sourceId}` : sql``}
        AND (c.push_id IS NULL OR c.push_expires < ${new Date(Date.now() + PUSH_RENEW_MS)})`;
    for (const row of rows) {
      if ((this.pushFailed.get(row.id) ?? 0) > Date.now() - 60 * 60_000) continue;
      const [source] = await sql<SourceRow[]>`SELECT * FROM calendar_sources WHERE id = ${row.source_id}`;
      if (!source) continue;
      const remote = (await this.remoteOf(source)) as MicrosoftCalendarRemote;
      const until = new Date(Date.now() + PUSH_FOR_MS);
      try {
        const renewed = row.push_id ? await remote.renew(row.push_id, until) : undefined;
        if (renewed) {
          await sql`UPDATE calendars SET push_expires = ${renewed} WHERE id = ${row.id}`;
          continue;
        }
        const secret = randomBytes(24).toString('base64url');
        const made = await remote.subscribe(row.remote_href, url, secret, until);
        await sql`UPDATE calendars SET push_id = ${made.id}, push_secret = ${secret}, push_expires = ${made.expires} WHERE id = ${row.id}`;
        this.pushFailed.delete(row.id);
      } catch (err) {
        this.pushFailed.set(row.id, Date.now());
        this.deps.log?.warn({ calendarId: row.id, err: describeError(err) }, 'Microsoft would not tell Dakiya of calendar changes; the checks every minute go on');
      }
    }
  }

  /**
   * A notice from Microsoft: a calendar changed (sync its account in a moment, once, however many notices come), or
   * the subscription itself needs attention. A notice whose secret does not match is ignored.
   */
  async notice(item: { subscriptionId?: string; clientState?: string; lifecycleEvent?: string }): Promise<void> {
    if (typeof item.subscriptionId !== 'string' || !item.subscriptionId || item.subscriptionId.length > 200 || typeof item.clientState !== 'string') return;
    const [calendar] = await this.deps.sql<{ id: string; source_id: string; push_secret: string | null }[]>`
      SELECT id, sync_source_id AS source_id, push_secret FROM calendars WHERE push_id = ${item.subscriptionId}`;
    if (!calendar || !calendar.push_secret || !sameSecret(item.clientState, calendar.push_secret)) return;
    if (item.lifecycleEvent === 'subscriptionRemoved') {
      await this.deps.sql`UPDATE calendars SET push_id = NULL, push_secret = NULL, push_expires = NULL WHERE id = ${calendar.id}`;
      return void this.keepPush(calendar.source_id).catch(() => {});
    }
    if (item.lifecycleEvent === 'reauthorizationRequired') {
      await this.deps.sql`UPDATE calendars SET push_expires = now() WHERE id = ${calendar.id}`;
      return void this.keepPush(calendar.source_id).catch(() => {});
    }
    clearTimeout(this.noticed.get(calendar.source_id));
    const timer = setTimeout(() => {
      this.noticed.delete(calendar.source_id);
      void this.sync(calendar.source_id).catch(() => {});
    }, NOTICE_MS);
    timer.unref();
    this.noticed.set(calendar.source_id, timer);
  }

  /** Ends Microsoft's subscriptions on a source's calendars, before it is disconnected. */
  async endPush(sourceId: string): Promise<void> {
    const rows = await this.deps.sql<{ push_id: string }[]>`SELECT push_id FROM calendars WHERE sync_source_id = ${sourceId} AND push_id IS NOT NULL`;
    if (rows.length === 0) return;
    const [source] = await this.deps.sql<SourceRow[]>`SELECT * FROM calendar_sources WHERE id = ${sourceId}`;
    if (!source || source.kind !== 'microsoft') return;
    const remote = (await this.remoteOf(source)) as MicrosoftCalendarRemote;
    for (const row of rows) await remote.unsubscribe(row.push_id);
  }

  /** Keeps an event from there: as the one it was, or as a new one. It belongs to the calendar, not to a person. */
  private async take(tx: Sql, calendarId: string, remote: RemoteEvent, id: string | undefined, account: string): Promise<void> {
    const event = remote.event;
    const values = {
      title: event.title.slice(0, 300) || '(no title)',
      starts_at: new Date(event.start),
      ends_at: new Date(event.end),
      all_day: event.allDay,
      location: event.location.slice(0, 500),
      notes: event.notes.slice(0, 4000),
      repeat: event.repeat ? tx.json(event.repeat as never) : null,
      skipped: event.skipped.map((d) => new Date(d)),
      overrides: tx.json(event.overrides as never),
      reminder_minutes: event.reminderMinutes ?? null,
      // The guests as kept there; with an organiser set, Dakiya leaves them alone and sends no invitations of its own.
      attendees: tx.json((event.attendees ?? []) as never),
      // One that does not say who organised it is taken to be the account's own.
      organizer: event.attendees?.length ? (event.organizer ?? account.toLowerCase()) : null,
      remote_etag: remote.etag || null,
      remote_data: remote.data,
      dirty: false,
    };
    // One's own answer: as the server gives it, else read from one's own entry among the guests of someone else's event.
    const organizer = values.organizer;
    const own = account.toLowerCase();
    const mine = event.myStatus ?? (organizer && organizer !== own ? event.attendees?.find((a) => a.email === own)?.status : undefined) ?? null;
    let eventId = id;
    if (id) {
      // An answer given from Dakiya and sent by mail stays, while the copy there still says it waits for one.
      await tx`
        UPDATE events SET ${tx(values)},
          my_status = CASE WHEN ${mine}::text IS NULL OR ${mine}::text = 'needs-action' THEN CASE WHEN my_status IN ('accepted', 'declined', 'tentative') THEN my_status ELSE ${mine}::text END ELSE ${mine}::text END,
          updated_at = now()
        WHERE id = ${id}`;
    } else {
      const [made] = await tx<{ id: string }[]>`
        INSERT INTO events ${tx({ ...values, my_status: mine, user_id: null, calendar_id: calendarId, uid: event.uid.slice(0, 500), remote_href: remote.href })}
        ON CONFLICT (calendar_id, remote_href) WHERE remote_href IS NOT NULL DO NOTHING RETURNING id`;
      eventId = made?.id;
    }
    if (eventId && event.attachments) await this.takeAttachments(tx, eventId, event.attachments);
  }

  /**
   * The attachments an event has there, kept here. Microsoft's are known by its ids and keep the bytes already fetched;
   * a calendar file's are its own copies, taken afresh.
   */
  private async takeAttachments(tx: Sql, eventId: string, files: FileAttachment[]): Promise<void> {
    const ids = files.flatMap((f) => (f.remoteId ? [f.remoteId] : []));
    await tx`DELETE FROM event_attachments WHERE event_id = ${eventId} AND (remote_id IS NULL OR remote_id <> ALL(${ids}))`;
    const kept = new Set((await tx<{ remote_id: string }[]>`SELECT remote_id FROM event_attachments WHERE event_id = ${eventId} AND remote_id IS NOT NULL`).map((r) => r.remote_id));
    for (const f of files) {
      if (f.remoteId && kept.has(f.remoteId)) continue;
      await tx`
        INSERT INTO event_attachments (event_id, name, content_type, size, content, url, remote_id)
        VALUES (${eventId}, ${f.name}, ${f.contentType}, ${f.size}, ${f.content ?? null}, ${f.url ?? null}, ${f.remoteId ?? null})`;
    }
    await tx`UPDATE events SET attachments_read = true WHERE id = ${eventId}`;
  }

  /** Syncs every source, one after another, after connecting the calendars of Microsoft mailboxes that can be. */
  async syncAll(): Promise<void> {
    await this.linkMicrosoftMail().catch(() => {});
    for (const { id } of await this.deps.sql<{ id: string }[]>`SELECT id FROM calendar_sources ORDER BY last_sync_at NULLS FIRST`) await this.sync(id).catch(() => {});
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.syncAll().catch(() => {}), SYNC_EVERY_MS);
    this.timer.unref();
    this.checker = setInterval(() => void this.checkAll().catch(() => {}), CHECK_EVERY_MS);
    this.checker.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    clearInterval(this.checker);
    this.timer = undefined;
    this.checker = undefined;
    for (const timer of [...this.soon.values(), ...this.noticed.values()]) clearTimeout(timer);
    await this.checking?.catch(() => {});
    await Promise.allSettled(this.running.values());
  }
}

const toSource = (row: SourceRow & { calendars: number; events: number }): CalendarSource => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  account: row.username,
  serverUrl: row.server_url,
  calendars: row.calendars,
  events: row.events,
  ...(row.last_sync_at ? { lastSyncAt: row.last_sync_at.toISOString() } : {}),
  ...(row.last_error ? { lastError: row.last_error } : {}),
});

export function calendarSyncRoutes(app: FastifyInstance, deps: CalendarSyncDeps & { sync: CalendarSync }): { googleGrant: (userId: string, grant: { refreshToken: string; email: string; scope: string }) => Promise<string> } {
  const { sql, secrets, sync } = deps;
  const doFetch = deps.fetch ?? fetch;
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };

  const list = async (userId: string) =>
    (
      await sql<(SourceRow & { calendars: number; events: number })[]>`
        SELECT s.*,
          (SELECT count(*)::int FROM calendars c WHERE c.sync_source_id = s.id) AS calendars,
          (SELECT count(*)::int FROM events e JOIN calendars c ON c.id = e.calendar_id WHERE c.sync_source_id = s.id) AS events
        FROM calendar_sources s WHERE s.user_id = ${userId} ORDER BY s.created_at`
    ).map(toSource);
  const one = async (userId: string, id: string) => (await list(userId)).find((s) => s.id === id);
  const owned = async (userId: string, id: string) =>
    z.string().uuid().safeParse(id).success ? (await sql<SourceRow[]>`SELECT * FROM calendar_sources WHERE id = ${id} AND user_id = ${userId}`)[0] : undefined;
  const notFound = (reply: FastifyReply) => fail(reply, 404, 'not_found', 'Calendar account not found among those you keep in step.');
  const problem = (err: unknown) => (err instanceof CardDavError || err instanceof MailHostRefused ? err.message : describeError(err));
  const atLimit = async (userId: string) => ((await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM calendar_sources WHERE user_id = ${userId}`)[0]?.n ?? 0) >= MAX_SOURCES;

  const create = (...args: Parameters<CalendarSync['add']>) => sync.add(...args);

  /** The person's calendar accounts. Their Microsoft mailboxes' calendars are connected first, where they can be. */
  app.get('/api/calendar-sources', auth, async (request) => {
    await sync.linkMicrosoftMail(request.user.id).catch(() => {});
    return {
      sources: await list(request.user.id),
      google: Boolean(await deps.contacts.google()),
      microsoft: Boolean(await deps.microsoft?.client()),
      awaitingPermission: await sync.awaitingPermission(request.user.id),
    };
  });

  /** Connects a calendar account over CalDAV: its calendars are found, and everything synced once. */
  app.post('/api/calendar-sources', auth, async (request, reply) => {
    const body = parseBody(
      z.object({
        provider: z.enum(Object.keys(CALENDAR_PROVIDERS) as [CalendarProvider, ...CalendarProvider[]]),
        name: z.string().trim().max(60).optional(),
        serverUrl: z.string().trim().url().max(500).optional(),
        username: z.string().trim().min(1).max(254),
        password: z.string().min(1).max(500),
      }),
      request.body,
      reply,
    );
    if (!body) return reply;
    const provider = CALENDAR_PROVIDERS[body.provider];
    const serverUrl = provider.url || body.serverUrl;
    if (!serverUrl) return fail(reply, 400, 'invalid_request', 'Give the address of the calendar\'s server.');
    if (await atLimit(request.user.id)) return fail(reply, 400, 'limit_reached', 'You can keep 10 calendar accounts in step at most.');
    try {
      await new CalDavRemote({ username: body.username, password: body.password }, serverUrl, { allowHttp: deps.config.ALLOW_INSECURE_MAIL, ...(deps.fetch ? { fetch: deps.fetch } : {}) }).discover();
    } catch (err) {
      return fail(reply, 502, 'caldav_failed', problem(err));
    }
    const id = await create(request.user.id, 'caldav', body.name || provider.label, serverUrl, body.username, body.password);
    if (!id) return fail(reply, 400, 'limit_reached', 'You can keep 10 calendar accounts in step at most.');
    return reply.code(201).send({ source: await one(request.user.id, id) });
  });

  /** Renames a source, or gives it a new password after the old one stopped working. */
  app.patch<IdParams>('/api/calendar-sources/:id', auth, async (request, reply) => {
    const body = parseBody(z.object({ name: z.string().trim().min(1).max(60).optional(), password: z.string().min(1).max(500).optional() }), request.body, reply);
    if (!body) return reply;
    const source = await owned(request.user.id, request.params.id);
    if (!source) return notFound(reply);
    if (body.password) {
      if (source.kind !== 'caldav') return fail(reply, 400, 'invalid_request', 'This calendar account is connected again by signing in with {service}.', { service: source.kind === 'google' ? 'Google' : 'Microsoft' });
      try {
        await new CalDavRemote({ username: source.username, password: body.password }, source.server_url, { allowHttp: deps.config.ALLOW_INSECURE_MAIL, ...(deps.fetch ? { fetch: deps.fetch } : {}) }).discover();
      } catch (err) {
        return fail(reply, 502, 'caldav_failed', problem(err));
      }
    }
    await sql`
      UPDATE calendar_sources SET name = ${body.name ?? source.name},
        secret_sealed = ${body.password ? secrets.seal(body.password, `calendars:${source.id}`) : source.secret_sealed}
      WHERE id = ${source.id}`;
    if (body.password) await sync.sync(source.id).catch(() => {});
    return { source: await one(request.user.id, source.id) };
  });

  app.post<IdParams>('/api/calendar-sources/:id/sync', auth, async (request, reply) => {
    const source = await owned(request.user.id, request.params.id);
    if (!source) return notFound(reply);
    try {
      await sync.sync(source.id);
    } catch (err) {
      return fail(reply, 502, 'caldav_failed', problem(err));
    }
    return { source: await one(request.user.id, source.id) };
  });

  /** Stops keeping an account in step. Its calendars and events go from Dakiya; nothing is deleted there. */
  app.delete<IdParams>('/api/calendar-sources/:id', auth, async (request, reply) => {
    const source = await owned(request.user.id, request.params.id);
    if (!source) return notFound(reply);
    await sync.endPush(source.id).catch(() => {});
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('dakiya.syncing', 'on', true)`;
      await tx`DELETE FROM events WHERE calendar_id IN (SELECT id FROM calendars WHERE sync_source_id = ${source.id})`;
      await tx`DELETE FROM calendar_sources WHERE id = ${source.id}`;
      // A Microsoft mailbox's calendar disconnected on purpose is not connected again by itself.
      if (source.kind === 'microsoft') await tx`UPDATE accounts SET calendar_off = true WHERE user_id = ${request.user.id} AND kind = 'microsoft' AND lower(address) = ${source.username}`;
    });
    return reply.code(204).send();
  });

  // ---- Google: signed in with Google, then its CalDAV ----

  /** Connects (or connects again) the Google calendar Google just let Dakiya into. Returns how it went. */
  async function googleGrant(userId: string, grant: { refreshToken: string; email: string; scope: string }): Promise<string> {
    if (!grant.scope.includes('auth/calendar')) return 'no_calendar';
    const [existing] = await sql<{ id: string }[]>`SELECT id FROM calendar_sources WHERE user_id = ${userId} AND kind = 'google' AND username = ${grant.email}`;
    if (existing) {
      await sql`UPDATE calendar_sources SET secret_sealed = ${secrets.seal(grant.refreshToken, `calendars:${existing.id}`)}, last_error = NULL WHERE id = ${existing.id}`;
      await sync.sync(existing.id).catch(() => {});
    } else {
      if (!(await create(userId, 'google', 'Google', googleCalDav(grant.email), grant.email, grant.refreshToken))) return 'failed';
    }
    return 'connected';
  }

  /** Where to send the browser to sign in with Google and allow Dakiya its calendars. */
  app.post('/api/calendar-sources/google/start', auth, async (request, reply) => {
    const body = parseBody(z.object({ app: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional() }), request.body ?? {}, reply);
    if (!body) return reply;
    const google = await deps.contacts.google();
    if (!google) return fail(reply, 409, 'google_off', 'Google calendars are not set up on this server. An administrator sets up Google sign-in, and the server needs its https address.');
    const state = randomBytes(24).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    await sql`DELETE FROM oauth_states WHERE expires_at < now()`;
    await sql`INSERT INTO oauth_states (state, user_id, verifier, expires_at, purpose, data) VALUES (${state}, ${request.user.id}, ${verifier}, now() + interval '10 minutes', 'calendar', ${sql.json(body.app ? { app: body.app } : {})})`;
    const params = new URLSearchParams({
      client_id: google.clientId,
      redirect_uri: google.redirect,
      response_type: 'code',
      scope: GOOGLE_CALENDAR_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    return { url: `${GOOGLE.auth}?${params}` };
  });

  // ---- Microsoft: a code typed on Microsoft's page, then its calendar API ----

  const signIns = new MicrosoftDeviceSignIns(deps.microsoft, MICROSOFT_GRAPH_SCOPE);

  app.post('/api/calendar-sources/microsoft/start', auth, async (request, reply) => {
    const microsoft = await signIns.client(reply);
    if (!microsoft) return reply;
    if (await atLimit(request.user.id)) return fail(reply, 400, 'limit_reached', 'You can keep 10 calendar accounts in step at most.');
    // Calendars and contacts are allowed together, so a Microsoft account is signed in to once for both.
    return signIns.start(reply, microsoft, request.user.id, undefined);
  });

  /** Called again and again by the browser while the person signs in on Microsoft's page. */
  app.post('/api/calendar-sources/microsoft/poll', auth, async (request, reply) => {
    const body = parseBody(z.object({ flowId: z.string().uuid() }), request.body, reply);
    if (!body) return reply;
    const went = await signIns.poll(reply, request.user.id, body.flowId);
    if (!went) return reply;
    if (went.status !== 'signed_in') return went;
    const { tokens } = went;
    if (!tokens.refreshToken) return { status: 'failed', message: 'Microsoft did not let Dakiya stay signed in. Try again.' };
    // Whose calendar it is, from Microsoft itself.
    const account = await signedInAs(doFetch, GRAPH, tokens.accessToken);
    await sync.microsoftConnected(request.user.id, account);
    // The same permission covers the account's contacts: they connect too, from the mailbox of that address.
    void deps.onMicrosoftAllowed?.(request.user.id).catch(() => {});
    const [existing] = await sql<{ id: string }[]>`SELECT id FROM calendar_sources WHERE user_id = ${request.user.id} AND kind = 'microsoft' AND username = ${account}`;
    let id = existing?.id;
    if (existing) {
      await sql`UPDATE calendar_sources SET secret_sealed = ${secrets.seal(tokens.refreshToken, `calendars:${existing.id}`)}, last_error = NULL WHERE id = ${existing.id}`;
      await sync.sync(existing.id).catch(() => {});
    } else {
      id = await create(request.user.id, 'microsoft', 'Microsoft', GRAPH, account, tokens.refreshToken);
      if (!id) return { status: 'failed', message: 'You can keep 10 calendar accounts in step at most.' };
    }
    return { status: 'connected', source: await one(request.user.id, id!) };
  });

  /**
   * Where Microsoft says a calendar changed. Not signed in: each notice is trusted only by the secret Dakiya gave
   * Microsoft for that subscription. Microsoft first checks the address by sending a token to say back.
   */
  // Open to anyone, as it must be; flooding it from one address is cut off.
  app.post('/api/calendar-sources/microsoft/notify', { bodyLimit: 1024 * 1024, config: { rateLimit: { max: 600, timeWindow: 60_000 } } }, async (request, reply) => {
    const token = (request.query as { validationToken?: string }).validationToken;
    if (typeof token === 'string') return reply.code(200).type('text/plain').send(token.slice(0, 1000));
    const items = (request.body as { value?: unknown[] } | undefined)?.value;
    if (Array.isArray(items)) for (const item of items.slice(0, 100)) void sync.notice(item as never).catch(() => {});
    return reply.code(202).send();
  });

  return { googleGrant };
}
