import { administratorPermissions, allows, completePermissions, hiddenContactFields, type Permissions } from '@dakiya/shared';
import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { appPasswordHash } from './app-passwords.js';
import { calendarFull, EVENT_COLUMNS, icsEventOf, type EventRow } from './calendar.js';
import { emailLabelsOf, others, parseVcards, phoneLabelsOf, seenBy, toContact, toVcards, type ContactRow } from './contacts.js';
import type { Sql } from './db.js';
import { buildCalendarFile } from './mail/ics.js';
import { decodeComponent, decodePath } from './uri.js';
import { parseCalendarFile } from './mail/invitation.js';
import { loadUser } from './auth.js';
import { lockedOut, securityEvent, visitorOf, type signInLimitStore } from './security.js';

/**
 * CalDAV and CardDAV (RFC 4791, RFC 6352): a phone, a desktop calendar or Thunderbird keeps the user's calendars
 * and contacts in step with Dakiya. Such an app signs in with an app password made under Security, as it cannot
 * do two-step sign-in. Everything is under /dav/; /.well-known/caldav and /.well-known/carddav lead there.
 *
 * What is served: the user's calendars (their own and those given to them; read-only where they may only look)
 * and address books (their own contacts, and shared books they have). Not served: scheduling (an event made on
 * a phone sends no invitations through Dakiya), creating calendars or books from the app, and sync-collection
 * (apps fall back to comparing ETags, which every one of them does).
 */

const NS =
  'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ical="http://apple.com/ns/ical/"';

/** The namespace prefix each property is written with. Properties not listed here are not served. */
const PROPS: Record<string, string> = {
  resourcetype: 'd',
  displayname: 'd',
  getetag: 'd',
  getcontenttype: 'd',
  'current-user-principal': 'd',
  'principal-URL': 'd',
  'principal-collection-set': 'd',
  owner: 'd',
  'current-user-privilege-set': 'd',
  'supported-report-set': 'd',
  'calendar-home-set': 'c',
  'calendar-user-address-set': 'c',
  'supported-calendar-component-set': 'c',
  'calendar-data': 'c',
  'calendar-description': 'c',
  'addressbook-home-set': 'card',
  'address-data': 'card',
  'addressbook-description': 'card',
  'supported-address-data': 'card',
  getctag: 'cs',
  'calendar-color': 'ical',
};
/** What an empty or `allprop` PROPFIND gets. */
const ALL = ['resourcetype', 'displayname', 'getetag', 'getcontenttype', 'getctag', 'current-user-principal'];

const parser = new XMLParser({ removeNSPrefix: true, ignoreAttributes: true, isArray: (name) => name === 'href' });
const escapeXml = (text: string) => text.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);
const md5 = (text: string) => createHash('md5').update(text).digest('hex');
const etagOf = (id: string, updated: Date) => `"${md5(`${id}:${updated.getTime()}`)}"`;

type Found = Record<string, string>;

/** One <response> of a multistatus: the properties found, and those asked for that this resource does not have. */
function response(href: string, found: Found, asked: string[]): string {
  const known = asked.filter((p) => p in found);
  const missing = asked.filter((p) => !(p in found) && PROPS[p]);
  const prop = (name: string, value: string) => `<${PROPS[name]}:${name}>${value}</${PROPS[name]}:${name}>`;
  return (
    `<d:response><d:href>${escapeXml(href)}</d:href>` +
    (known.length ? `<d:propstat><d:prop>${known.map((p) => prop(p, found[p]!)).join('')}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>` : '') +
    (missing.length ? `<d:propstat><d:prop>${missing.map((p) => `<${PROPS[p]}:${p}/>`).join('')}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>` : '') +
    '</d:response>'
  );
}

const multistatus = (responses: string[]) => `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus ${NS}>${responses.join('')}</d:multistatus>`;

/** The property names asked for in a PROPFIND or REPORT body; every known one for none or allprop. */
function askedProps(body: unknown, root: string): string[] {
  const top = (body as Record<string, Record<string, unknown>> | undefined)?.[root];
  const prop = top?.prop;
  if (!top || prop === undefined || 'allprop' in top) return ALL;
  return typeof prop === 'object' && prop !== null ? Object.keys(prop) : ALL;
}

interface Caller {
  id: string;
  email: string;
  permissions: Permissions;
  timeZone: string;
}

interface CalendarRow {
  id: string;
  name: string;
  color: string;
  writable: boolean;
}

interface BookRow {
  /** 'own' for the user's own contacts, else a shared book's id. */
  id: string;
  name: string;
  writable: boolean;
}

export function davRoutes(app: FastifyInstance, deps: { sql: Sql; limits: ReturnType<typeof signInLimitStore> }): void {
  const { sql } = deps;
  for (const method of ['PROPFIND', 'REPORT', 'PROPPATCH', 'MKCALENDAR', 'MKCOL']) app.addHttpMethod(method, { hasBody: true });
  // The bodies are XML, iCalendar or vCard text, and up to 5 MB (a contact with a picture).
  for (const type of ['application/xml', 'text/xml', 'text/calendar', 'text/vcard', 'text/x-vcard']) {
    app.addContentTypeParser(type, { parseAs: 'string', bodyLimit: 5 * 1024 * 1024 }, (_request, body, done) => done(null, body));
  }

  // Failed sign-ins from one address in the last minute: an app that is wrongly set up is slowed, not let try forever.
  const failures = new Map<string, { count: number; since: number }>();
  // Forgotten after their minute, so that the addresses that ever failed do not pile up for as long as the server runs.
  const forget = setInterval(() => {
    const now = Date.now();
    for (const [ip, seen] of failures) if (now - seen.since >= 60_000) failures.delete(ip);
  }, 60_000);
  forget.unref();
  app.addHook('onClose', async () => clearInterval(forget));

  /** The person an app signs in as: their Dakiya email and one of their app passwords. */
  async function signIn(request: FastifyRequest): Promise<Caller | 'locked' | undefined> {
    const header = request.headers.authorization ?? '';
    const match = /^Basic\s+(.+)$/i.exec(header);
    if (!match) return undefined;
    const now = Date.now();
    const visitor = visitorOf(request.ip);
    const seen = failures.get(visitor);
    if (seen && now - seen.since < 60_000 && seen.count >= 10) return 'locked';
    const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    const email = decoded.slice(0, colon).trim().toLowerCase();
    const password = decoded.slice(colon + 1);
    const [user] = await sql<{ id: string; email: string; role_built_in: boolean; role_permissions: Record<string, unknown>; time_zone: string; must_change_password: boolean }[]>`
      SELECT u.id, u.email, r.built_in AS role_built_in, r.permissions AS role_permissions, u.time_zone, u.must_change_password
      FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = ${email} AND NOT u.disabled`;
    if (user && (await lockedOut(sql, user.id, (await deps.limits.get()).perUser))) return 'locked';
    const [key] = user && colon > 0 ? await sql<{ id: string }[]>`SELECT id FROM app_passwords WHERE user_id = ${user.id} AND token_hash = ${appPasswordHash(password)}` : [];
    // Nor for someone who has yet to set up the two-step sign-in an administrator requires, as everywhere else.
    if (!user || !key || user.must_change_password || (await loadUser(sql, user.id))?.mustSetUpTwoStep) {
      failures.set(visitor, seen && now - seen.since < 60_000 ? { count: seen.count + 1, since: seen.since } : { count: 1, since: now });
      if (user) await securityEvent(sql, user.id, 'sign_in_failed', request);
      return undefined;
    }
    await sql`UPDATE app_passwords SET last_used_at = now() WHERE id = ${key.id} AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')`;
    return {
      id: user.id,
      email: user.email,
      permissions: user.role_built_in ? administratorPermissions() : completePermissions(user.role_permissions),
      timeZone: user.time_zone,
    };
  }

  const calendarsOf = (caller: Caller) =>
    sql<CalendarRow[]>`
      SELECT c.id, c.name, c.color,
        ((c.user_id = ${caller.id} AND c.source_url IS NULL AND c.remote_writable) OR EXISTS (SELECT 1 FROM calendar_access x WHERE x.calendar_id = c.id AND x.user_id = ${caller.id} AND x.level = 'edit')) AS writable
      FROM calendars c
      WHERE c.user_id = ${caller.id} OR EXISTS (SELECT 1 FROM calendar_access x WHERE x.calendar_id = c.id AND x.user_id = ${caller.id})
      ORDER BY c.user_id = ${caller.id} DESC, lower(c.name)`;
  const booksOf = async (caller: Caller): Promise<BookRow[]> => [
    { id: 'own', name: 'Contacts', writable: true },
    ...(await sql<BookRow[]>`
      SELECT b.id, b.name, x.level = 'edit' AS writable FROM address_books b JOIN address_book_access x ON x.book_id = b.id
      WHERE x.user_id = ${caller.id} ORDER BY lower(b.name)`),
  ];
  const eventsIn = (calendarId: string) => sql<(EventRow & { dav_name: string | null; updated_at: Date })[]>`SELECT ${sql.unsafe(EVENT_COLUMNS)} FROM events e WHERE e.calendar_id = ${calendarId} ORDER BY e.starts_at`;
  const contactsIn = (bookId: string, caller: Caller) =>
    sql<(ContactRow & { photo: string | null })[]>`
      SELECT * FROM contacts c WHERE ${bookId === 'own' ? sql`c.user_id = ${caller.id}` : sql`c.book_id = ${bookId}`} ORDER BY c.id`;
  const eventName = (row: { id: string; dav_name: string | null }) => row.dav_name ?? `${row.id}.ics`;
  const contactName = (row: { id: string; dav_name?: string | null }) => row.dav_name ?? `${row.id}.vcf`;
  const ctag = (rows: { id: string; updated_at: Date }[]) => md5(rows.map((r) => `${r.id}:${r.updated_at.getTime()}`).join(','));

  const calendarData = (row: EventRow, caller: Caller) => buildCalendarFile([icsEventOf(row, caller.timeZone)]);
  const cardData = (row: ContactRow & { photo: string | null }, caller: Caller) => {
    const hidden = row.book_id ? hiddenContactFields(caller.permissions) : new Set<never>();
    const contact = seenBy(toContact(row), hidden);
    return toVcards([{ ...contact, photo: row.book_id && hidden.has('photo' as never) ? null : row.photo, uid: row.uid ?? row.id }]) + '\r\n';
  };

  const privileges = (writable: boolean) =>
    `<d:privilege><d:read/></d:privilege>${writable ? '<d:privilege><d:write/></d:privilege><d:privilege><d:write-content/></d:privilege><d:privilege><d:bind/></d:privilege><d:privilege><d:unbind/></d:privilege>' : ''}`;
  const principal = '/dav/principals/me/';
  const homeProps = (caller: Caller): Found => ({
    'current-user-principal': `<d:href>${principal}</d:href>`,
    'principal-URL': `<d:href>${principal}</d:href>`,
    'principal-collection-set': '<d:href>/dav/principals/</d:href>',
    'calendar-home-set': '<d:href>/dav/calendars/</d:href>',
    'addressbook-home-set': '<d:href>/dav/addressbooks/</d:href>',
    'calendar-user-address-set': `<d:href>mailto:${escapeXml(caller.email)}</d:href>`,
    owner: `<d:href>${principal}</d:href>`,
  });

  const unauthorised = (reply: FastifyReply) => reply.code(401).header('www-authenticate', 'Basic realm="Dakiya", charset="UTF-8"').type('text/plain').send('Sign in with your Dakiya email and an app password.');
  const davHeaders = (reply: FastifyReply) => reply.header('dav', '1, 3, calendar-access, addressbook').header('allow', 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, REPORT');

  // Apps start from these well-known places and are sent on to /dav/.
  for (const kind of ['caldav', 'carddav']) {
    app.route({ method: ['GET', 'PROPFIND'], url: `/.well-known/${kind}`, bodyLimit: 64 * 1024, handler: (_request, reply) => reply.redirect('/dav/', 301) });
  }

  /** Who each request under way signed in as. */
  const callers = new WeakMap<FastifyRequest, Caller>();
  app.route({
    method: ['OPTIONS', 'GET', 'PUT', 'DELETE', 'PROPFIND', 'REPORT', 'PROPPATCH', 'MKCALENDAR', 'MKCOL'],
    url: '/dav/*',
    // Before the body is read, so that a stranger cannot have the server take in and parse one.
    onRequest: async (request, reply) => {
      davHeaders(reply);
      // Nothing here is ever a page, and nothing in it may run.
      reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'; sandbox");
      if (request.method === 'OPTIONS') return reply.code(200).send();
      const caller = await signIn(request);
      if (caller === 'locked') return reply.code(429).type('text/plain').send('Too many failed sign-ins. Wait a while, then check the app password.');
      if (!caller) return unauthorised(reply);
      callers.set(request, caller);
    },
    handler: async (request, reply) => {
      const caller = callers.get(request)!;
      const canCalendar = allows(caller.permissions, 'calendar', 'view');
      // Syncing a whole address book to a device is taking it away, as exporting is.
      const canContacts = allows(caller.permissions, 'contacts', 'view') && allows(caller.permissions, 'contacts_export', 'view');

      const path = decodePath(request.url.split('?')[0]!);
      if (path === undefined) return reply.code(400).type('text/plain').send('That address is not written correctly.');
      const parts = path.replace(/^\/dav\/?/, '').split('/').filter(Boolean);
      const depth = String(request.headers.depth ?? '1');
      const body = typeof request.body === 'string' && request.body.trim() ? (() => {
        try {
          return parser.parse(request.body as string) as unknown;
        } catch {
          return undefined;
        }
      })() : undefined;

      if (request.method === 'PROPPATCH') {
        // Names and colours are changed in Dakiya; the app is told no, politely, for each.
        const asked = askedProps(body && { propfind: { prop: (body as { propertyupdate?: { set?: { prop?: object } } }).propertyupdate?.set?.prop ?? {} } }, 'propfind');
        const refused = asked.filter((p) => PROPS[p]).map((p) => `<${PROPS[p]}:${p}/>`).join('');
        return reply.code(207).type('application/xml; charset=utf-8').send(multistatus([`<d:response><d:href>${escapeXml(path)}</d:href><d:propstat><d:prop>${refused}</d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat></d:response>`]));
      }
      if (request.method === 'MKCALENDAR' || request.method === 'MKCOL') return reply.code(403).type('text/plain').send('Calendars and address books are made in Dakiya.');

      // ---- The root, the principal, and the two homes ----
      if (parts.length === 0 || (parts[0] === 'principals' && parts.length <= 2)) {
        if (request.method !== 'PROPFIND') return reply.code(405).send();
        const asked = askedProps(body, 'propfind');
        const href = parts.length === 0 ? '/dav/' : principal;
        const found: Found = {
          ...homeProps(caller),
          resourcetype: parts.length === 0 ? '<d:collection/>' : '<d:collection/><d:principal/>',
          displayname: escapeXml(caller.email),
        };
        return reply.code(207).type('application/xml; charset=utf-8').send(multistatus([response(href, found, asked)]));
      }

      if (parts[0] === 'calendars') {
        if (!canCalendar) return reply.code(403).send();
        const calendars = await calendarsOf(caller);
        const collectionProps = async (calendar: CalendarRow): Promise<Found> => ({
          resourcetype: '<d:collection/><c:calendar/>',
          displayname: escapeXml(calendar.name),
          'calendar-color': `${calendar.color}FF`,
          getctag: ctag(await eventsIn(calendar.id)),
          'supported-calendar-component-set': '<c:comp name="VEVENT"/>',
          'supported-report-set': '<d:supported-report><d:report><c:calendar-multiget/></d:report></d:supported-report><d:supported-report><d:report><c:calendar-query/></d:report></d:supported-report>',
          'current-user-privilege-set': privileges(calendar.writable),
          owner: `<d:href>${principal}</d:href>`,
        });
        const objectProps = (row: EventRow & { updated_at: Date }, withData: boolean): Found => ({
          getetag: etagOf(row.id, row.updated_at),
          getcontenttype: 'text/calendar; charset=utf-8; component=vevent',
          resourcetype: '',
          ...(withData ? { 'calendar-data': escapeXml(calendarData(row, caller)) } : {}),
        });

        if (parts.length === 1) {
          if (request.method !== 'PROPFIND') return reply.code(405).send();
          const asked = askedProps(body, 'propfind');
          const responses = [response('/dav/calendars/', { ...homeProps(caller), resourcetype: '<d:collection/>', displayname: 'Calendars' }, asked)];
          if (depth !== '0') for (const calendar of calendars) responses.push(response(`/dav/calendars/${calendar.id}/`, await collectionProps(calendar), asked));
          return reply.code(207).type('application/xml; charset=utf-8').send(multistatus(responses));
        }

        const calendar = calendars.find((c) => c.id === parts[1]);
        if (!calendar) return reply.code(404).send();
        const base = `/dav/calendars/${calendar.id}/`;

        if (parts.length === 2) {
          if (request.method === 'PROPFIND') {
            const asked = askedProps(body, 'propfind');
            const responses = [response(base, await collectionProps(calendar), asked)];
            if (depth !== '0') for (const row of await eventsIn(calendar.id)) responses.push(response(base + encodeURIComponent(eventName(row)), objectProps(row, asked.includes('calendar-data')), asked));
            return reply.code(207).type('application/xml; charset=utf-8').send(multistatus(responses));
          }
          if (request.method === 'REPORT') {
            const report = body as Record<string, { href?: string[] }> | undefined;
            const kind = report && Object.keys(report).find((k) => k === 'calendar-multiget' || k === 'calendar-query');
            if (!kind) return reply.code(403).type('text/plain').send('That report is not offered here.');
            const asked = askedProps(report, kind);
            const rows = await eventsIn(calendar.id);
            const wanted = kind === 'calendar-multiget' ? new Set((report![kind]!.href ?? []).flatMap((h) => decodeComponent(String(h).split('/').pop() ?? '') ?? [])) : undefined;
            const responses = rows.filter((row) => !wanted || wanted.has(eventName(row))).map((row) => response(base + encodeURIComponent(eventName(row)), objectProps(row, true), asked));
            // Asked for by name and not here: said so, so the app forgets it.
            const there = new Set(rows.map((r) => eventName(r)));
            if (wanted) for (const name of wanted) if (!there.has(name)) responses.push(`<d:response><d:href>${escapeXml(base + encodeURIComponent(name))}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`);
            return reply.code(207).type('application/xml; charset=utf-8').send(multistatus(responses));
          }
          return reply.code(405).send();
        }

        // ---- One event ----
        const name = parts.slice(2).join('/');
        const [row] = await sql<(EventRow & { dav_name: string | null; updated_at: Date })[]>`
          SELECT ${sql.unsafe(EVENT_COLUMNS)} FROM events e WHERE e.calendar_id = ${calendar.id} AND (e.dav_name = ${name} OR (e.dav_name IS NULL AND e.id::text || '.ics' = ${name}))`;
        if (request.method === 'GET') {
          if (!row) return reply.code(404).send();
          return reply.header('etag', etagOf(row.id, row.updated_at)).type('text/calendar; charset=utf-8').send(calendarData(row, caller));
        }
        if (request.method === 'PROPFIND') {
          if (!row) return reply.code(404).send();
          const asked = askedProps(body, 'propfind');
          return reply.code(207).type('application/xml; charset=utf-8').send(multistatus([response(base + encodeURIComponent(name), objectProps(row, asked.includes('calendar-data')), asked)]));
        }
        if (!calendar.writable || !allows(caller.permissions, 'calendar', 'edit')) return reply.code(403).type('text/plain').send('This calendar can only be looked at.');
        if (request.method === 'DELETE') {
          if (!row) return reply.code(404).send();
          if (request.headers['if-match'] && request.headers['if-match'] !== etagOf(row.id, row.updated_at)) return reply.code(412).send();
          await sql`DELETE FROM events WHERE id = ${row.id}`;
          return reply.code(204).send();
        }
        if (request.method === 'PUT') {
          if (row && request.headers['if-none-match'] === '*') return reply.code(412).send();
          if (row && request.headers['if-match'] && request.headers['if-match'] !== etagOf(row.id, row.updated_at)) return reply.code(412).send();
          const parsed = typeof request.body === 'string' ? parseCalendarFile(request.body) : undefined;
          const event = parsed?.[0];
          if (!event) return reply.code(415).type('text/plain').send('Send one event as iCalendar.');
          const fields = {
            title: event.title.slice(0, 300) || 'Untitled',
            starts_at: new Date(event.start),
            ends_at: new Date(event.end),
            all_day: event.allDay,
            location: event.location.slice(0, 500),
            notes: event.notes.slice(0, 4000),
            repeat: event.repeat ? sql.json(event.repeat as never) : null,
            skipped: event.skipped.map((d) => new Date(d)),
            overrides: sql.json(event.overrides as never),
            reminder_minutes: event.reminderMinutes ?? null,
          };
          // The same event under another name (made in Dakiya, say) is that event, not a second one.
          const [same] = row ? [row] : await sql<{ id: string }[]>`SELECT id FROM events WHERE user_id = ${caller.id} AND uid = ${event.uid.slice(0, 500)} AND calendar_id = ${calendar.id}`;
          // A full calendar takes no more: 507, as CalDAV servers answer when out of room.
          if (!same && (await calendarFull(sql, calendar.id))) return reply.code(507).type('text/plain').send('This calendar is full.');
          let saved: { id: string; updated_at: Date } | undefined;
          try {
          [saved] = same
            ? await sql<{ id: string; updated_at: Date }[]>`
                UPDATE events SET title = ${fields.title}, starts_at = ${fields.starts_at}, ends_at = ${fields.ends_at}, all_day = ${fields.all_day},
                  location = ${fields.location}, notes = ${fields.notes}, repeat = ${fields.repeat}, skipped = ${fields.skipped}, overrides = ${fields.overrides},
                  reminder_minutes = ${fields.reminder_minutes}, dav_name = ${name}, updated_at = now()
                WHERE id = ${same.id} RETURNING id, updated_at`
            : await sql<{ id: string; updated_at: Date }[]>`
                INSERT INTO events (user_id, calendar_id, title, starts_at, ends_at, all_day, location, notes, repeat, skipped, overrides, reminder_minutes, uid, dav_name)
                VALUES (${caller.id}, ${calendar.id}, ${fields.title}, ${fields.starts_at}, ${fields.ends_at}, ${fields.all_day}, ${fields.location}, ${fields.notes},
                  ${fields.repeat}, ${fields.skipped}, ${fields.overrides}, ${fields.reminder_minutes}, ${event.uid.slice(0, 500)}, ${name})
                RETURNING id, updated_at`;
          } catch (err) {
            // The same event is already in another of the person's calendars.
            if ((err as { code?: string }).code === '23505') return reply.code(409).type('text/plain').send('This event is already in another of your calendars.');
            throw err;
          }
          return reply.code(same ? 204 : 201).header('etag', etagOf(saved!.id, saved!.updated_at)).send();
        }
        return reply.code(405).send();
      }

      if (parts[0] === 'addressbooks') {
        if (!canContacts) return reply.code(403).send();
        const books = await booksOf(caller);
        const collectionProps = async (book: BookRow): Promise<Found> => ({
          resourcetype: '<d:collection/><card:addressbook/>',
          displayname: escapeXml(book.name),
          getctag: ctag(await contactsIn(book.id, caller)),
          'supported-address-data': '<card:address-data-type content-type="text/vcard" version="3.0"/>',
          'supported-report-set': '<d:supported-report><d:report><card:addressbook-multiget/></d:report></d:supported-report><d:supported-report><d:report><card:addressbook-query/></d:report></d:supported-report>',
          'current-user-privilege-set': privileges(book.writable),
          owner: `<d:href>${principal}</d:href>`,
        });
        const objectProps = (row: ContactRow & { photo: string | null }, withData: boolean): Found => ({
          getetag: etagOf(row.id, row.updated_at),
          getcontenttype: 'text/vcard; charset=utf-8',
          resourcetype: '',
          ...(withData ? { 'address-data': escapeXml(cardData(row, caller)) } : {}),
        });

        if (parts.length === 1) {
          if (request.method !== 'PROPFIND') return reply.code(405).send();
          const asked = askedProps(body, 'propfind');
          const responses = [response('/dav/addressbooks/', { ...homeProps(caller), resourcetype: '<d:collection/>', displayname: 'Address books' }, asked)];
          if (depth !== '0') for (const book of books) responses.push(response(`/dav/addressbooks/${book.id}/`, await collectionProps(book), asked));
          return reply.code(207).type('application/xml; charset=utf-8').send(multistatus(responses));
        }

        const book = books.find((b) => b.id === parts[1]);
        if (!book) return reply.code(404).send();
        const base = `/dav/addressbooks/${book.id}/`;

        if (parts.length === 2) {
          if (request.method === 'PROPFIND') {
            const asked = askedProps(body, 'propfind');
            const responses = [response(base, await collectionProps(book), asked)];
            if (depth !== '0') for (const row of await contactsIn(book.id, caller)) responses.push(response(base + encodeURIComponent(contactName(row)), objectProps(row, asked.includes('address-data')), asked));
            return reply.code(207).type('application/xml; charset=utf-8').send(multistatus(responses));
          }
          if (request.method === 'REPORT') {
            const report = body as Record<string, { href?: string[] }> | undefined;
            const kind = report && Object.keys(report).find((k) => k === 'addressbook-multiget' || k === 'addressbook-query');
            if (!kind) return reply.code(403).type('text/plain').send('That report is not offered here.');
            const asked = askedProps(report, kind);
            const rows = await contactsIn(book.id, caller);
            const wanted = kind === 'addressbook-multiget' ? new Set((report![kind]!.href ?? []).flatMap((h) => decodeComponent(String(h).split('/').pop() ?? '') ?? [])) : undefined;
            const responses = rows.filter((row) => !wanted || wanted.has(contactName(row))).map((row) => response(base + encodeURIComponent(contactName(row)), objectProps(row, true), asked));
            const there = new Set(rows.map((r) => contactName(r)));
            if (wanted) for (const name of wanted) if (!there.has(name)) responses.push(`<d:response><d:href>${escapeXml(base + encodeURIComponent(name))}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`);
            return reply.code(207).type('application/xml; charset=utf-8').send(multistatus(responses));
          }
          return reply.code(405).send();
        }

        // ---- One contact ----
        const name = parts.slice(2).join('/');
        const [row] = await sql<(ContactRow & { photo: string | null })[]>`
          SELECT * FROM contacts c WHERE ${book.id === 'own' ? sql`c.user_id = ${caller.id}` : sql`c.book_id = ${book.id}`}
            AND (c.dav_name = ${name} OR (c.dav_name IS NULL AND c.id::text || '.vcf' = ${name}))`;
        if (request.method === 'GET') {
          if (!row) return reply.code(404).send();
          return reply.header('etag', etagOf(row.id, row.updated_at)).type('text/vcard; charset=utf-8').send(cardData(row, caller));
        }
        if (request.method === 'PROPFIND') {
          if (!row) return reply.code(404).send();
          const asked = askedProps(body, 'propfind');
          return reply.code(207).type('application/xml; charset=utf-8').send(multistatus([response(base + encodeURIComponent(name), objectProps(row, asked.includes('address-data')), asked)]));
        }
        if (!book.writable || !allows(caller.permissions, 'contacts', 'edit')) return reply.code(403).type('text/plain').send('This address book can only be looked at.');
        if (request.method === 'DELETE') {
          if (!row) return reply.code(404).send();
          if (request.headers['if-match'] && request.headers['if-match'] !== etagOf(row.id, row.updated_at)) return reply.code(412).send();
          await sql`DELETE FROM contacts WHERE id = ${row.id}`;
          return reply.code(204).send();
        }
        if (request.method === 'PUT') {
          if (row && request.headers['if-none-match'] === '*') return reply.code(412).send();
          if (row && request.headers['if-match'] && request.headers['if-match'] !== etagOf(row.id, row.updated_at)) return reply.code(412).send();
          const card = typeof request.body === 'string' ? parseVcards(request.body, { withoutEmail: true })[0] : undefined;
          if (!card) return reply.code(415).type('text/plain').send('Send one contact as a vCard.');
          // In a shared book, details the role does not show are not written from an app either.
          const hidden = book.id === 'own' ? new Set<string>() : (hiddenContactFields(caller.permissions) as Set<string>);
          const keep = <T>(field: string, value: T, column: string) => (hidden.has(field) ? sql`${sql(column)}` : sql`${value as never}`);
          const email = card.email.trim().toLowerCase().slice(0, 254);
          const values = {
            name: card.name?.slice(0, 200) ?? '',
            phone: (card.phone ?? '').slice(0, 60),
            company: (card.company ?? '').slice(0, 200),
            notes: (card.notes ?? '').slice(0, 4000),
            jobTitle: (card.jobTitle ?? '').slice(0, 200),
            address: (card.address ?? '').slice(0, 500),
            website: (card.website ?? '').slice(0, 300),
            birthday: card.birthday ?? '',
            moreEmails: others({ email, moreEmails: card.moreEmails ?? [] }),
            morePhones: (card.morePhones ?? []).slice(0, 10),
          };
          const labels = {
            emails: emailLabelsOf({ email, moreEmails: card.moreEmails ?? [], emailLabels: card.emailLabels }),
            phones: phoneLabelsOf({ morePhones: values.morePhones, phoneLabels: card.phoneLabels }),
          };
          try {
            const [saved] = row
              ? await sql<{ id: string; updated_at: Date }[]>`
                  UPDATE contacts SET name = ${values.name}, email = ${email}, phone = ${keep('phone', values.phone, 'phone')}, company = ${keep('company', values.company, 'company')},
                    notes = ${keep('notes', values.notes, 'notes')}, job_title = ${keep('jobTitle', values.jobTitle, 'job_title')}, address = ${keep('address', values.address, 'address')},
                    website = ${keep('website', values.website, 'website')}, birthday = ${keep('birthday', values.birthday, 'birthday')},
                    more_emails = ${sql.json(values.moreEmails)}, more_phones = ${keep('phone', sql.json(values.morePhones), 'more_phones')},
                    email_labels = ${sql.json(labels.emails)}, phone_labels = ${keep('phone', sql.json(labels.phones), 'phone_labels')},
                    photo = ${keep('photo', card.photo ?? null, 'photo')}, uid = ${card.uid ?? row.uid ?? null}, dav_name = ${name}, updated_at = now()
                  WHERE id = ${row.id} RETURNING id, updated_at`
              : await sql<{ id: string; updated_at: Date }[]>`
                  INSERT INTO contacts (user_id, book_id, name, email, phone, company, notes, job_title, address, website, birthday, more_emails, more_phones, email_labels, phone_labels, photo, uid, dav_name)
                  VALUES (${book.id === 'own' ? caller.id : null}, ${book.id === 'own' ? null : book.id}, ${values.name}, ${email},
                    ${hidden.has('phone') ? '' : values.phone}, ${hidden.has('company') ? '' : values.company}, ${hidden.has('notes') ? '' : values.notes},
                    ${hidden.has('jobTitle') ? '' : values.jobTitle}, ${hidden.has('address') ? '' : values.address}, ${hidden.has('website') ? '' : values.website},
                    ${hidden.has('birthday') ? '' : values.birthday}, ${sql.json(values.moreEmails)}, ${sql.json(hidden.has('phone') ? [] : values.morePhones)},
                    ${sql.json(labels.emails)}, ${sql.json(hidden.has('phone') ? [] : labels.phones)}, ${hidden.has('photo') ? null : (card.photo ?? null)}, ${card.uid ?? null}, ${name})
                  RETURNING id, updated_at`;
            return reply.code(row ? 204 : 201).header('etag', etagOf(saved!.id, saved!.updated_at)).send();
          } catch (err) {
            // Another contact here already has that address.
            if ((err as { code?: string }).code === '23505') return reply.code(409).type('text/plain').send('There is already a contact with that email address here.');
            throw err;
          }
        }
        return reply.code(405).send();
      }

      return reply.code(404).send();
    },
  });
}
