import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { allows, CONTACT_PROVIDERS, type Contact, type ContactProvider, type ContactSource } from '@dakiya/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { APP_KEY, type AppReturn } from './app-return.js';
import { audit } from './audit.js';
import { fail, parseBody, requireUser } from './auth.js';
import { GOOGLE_CALLBACK, googleClient, SIGN_IN_STATE } from './google-sign-in.js';
import { MicrosoftAuthError, type MicrosoftRegistration } from './accounts/microsoft-oauth.js';
import { MicrosoftDeviceSignIns, signedInAs } from './accounts/microsoft-device.js';
import { CardDavClient, CardDavError, refusedThere, type DavAuth, type RemoteCard } from './carddav.js';
import type { CredentialStore } from './credentials.js';
import { MICROSOFT_CONTACTS_SCOPE, MICROSOFT_GRAPH_SCOPE } from './microsoft-calendar.js';
import { MicrosoftContactsRemote } from './microsoft-contacts.js';
import type { Config } from './config.js';
import { emailLabelsOf, others, parseVcards, phoneLabelsOf, toContact, toVcards, type ContactRow } from './contacts.js';
import type { SecretBox } from './crypto.js';
import type { Sql } from './db.js';
import { MailHostRefused } from './mail/hosts.js';
import { describeError } from './sync.js';
import { filled, say } from './said.js';
import { oneAtATime } from './limits.js';

/**
 * Address books elsewhere kept in step with a person's own contacts, both ways: what changes there comes here, and
 * what changes here (in the app, from a phone over Dakiya's CardDAV, by import) goes back. Over CardDAV with a
 * password (iCloud, Yahoo, a mail server's own), or Google's, signed in with Google. When a contact changed on both
 * sides between two syncs, the newer change wins; a contact deleted on either side is deleted on the other.
 */

/** Every quarter of an hour in full; every minute a cheap check of whether anything changed there; and a few seconds after a change here. */
const SYNC_EVERY_MS = 15 * 60_000;
const CHECK_EVERY_MS = 60_000;
const SOON_MS = 5_000;
/** The most contacts kept from one source, and fetched from it at a time. */
const MAX_PER_SOURCE = 5000;
const FETCH_BATCH = 50;

export const GOOGLE = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  scope: 'openid email https://www.googleapis.com/auth/carddav',
  carddav: (email: string) => `https://www.googleapis.com/carddav/v1/principals/${encodeURIComponent(email)}/lists/default/`,
};

interface SourceRow {
  id: string;
  user_id: string;
  kind: 'carddav' | 'google' | 'microsoft';
  name: string;
  server_url: string;
  username: string;
  secret_sealed: string;
  books: { href: string; name: string }[];
  last_sync_at: Date | null;
  last_error: string | null;
  /** What each address book said of itself at the last sync (its ctag or sync-token), by address. */
  ctags: Record<string, string>;
}

interface SyncedRow extends ContactRow {
  photo: string | null;
  source_id: string;
  remote_book: string;
  remote_href: string | null;
  remote_etag: string | null;
  remote_card: string | null;
  dirty: boolean;
  /** Which writing of the row this is (its xmin): another once anything about it is changed. */
  version: string;
}

/** Properties of a card that Dakiya shows and writes; everything else on a card is kept as it was. */
const MANAGED = new Set(['FN', 'N', 'EMAIL', 'TEL', 'ORG', 'TITLE', 'ADR', 'URL', 'BDAY', 'NOTE', 'PHOTO', 'REV']);
const fold = (line: string) => line.replace(/(.{75})(?=.)/g, '$1\r\n ');
const unfold = (card: string) => card.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n').filter((line) => line.trim());
const escapeCard = (value: string) => value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');

/**
 * A contact as a card to write back. Over the card as it was, only what was changed in Dakiya is replaced: Dakiya keeps
 * less than a card may hold (one address, a small picture, no department), and what it could not keep must not be lost
 * for a changed phone number. Groups of lines it replaced (iCloud's labels for an address, item1.X-ABLabel) go with
 * them, and everything else stays.
 */
export function cardFor(contact: Contact & { photo?: string | null }, uid: string, original: string | null): string {
  const same = original ? unchangedIn(contact, original) : new Set<string>();
  const ours = unfold(toVcards([{ ...contact, uid }])).filter((line) => !/^(BEGIN|END|VERSION|UID)[:;]/i.test(line) && !same.has(/^[^:;]*/.exec(line)![0].split('.').pop()!.toUpperCase()));
  // The family name is taken to be the last word, as most address books guess too.
  const words = contact.name.trim().split(/\s+/).filter(Boolean);
  const n = `N:${escapeCard(words.length > 1 ? words[words.length - 1]! : (words[0] ?? ''))};${escapeCard(words.slice(0, -1).join(' '))};;;`;
  const rev = `REV:${new Date().toISOString().replace(/\.\d{3}/, '')}`;
  if (!original) return ['BEGIN:VCARD', 'VERSION:3.0', `UID:${uid}`, ...ours, n, rev, 'END:VCARD'].map(fold).join('\r\n') + '\r\n';
  const lines = unfold(original);
  const dropped = new Set<string>();
  const nameOf = (line: string) => line.slice(0, Math.min(...[line.indexOf(':'), line.indexOf(';')].filter((i) => i >= 0))).toUpperCase();
  const kept: string[] = [];
  const keepN = lines.find((line) => nameOf(line).split('.').pop() === 'N');
  const sameName = lines.some((line) => nameOf(line).split('.').pop() === 'FN' && line.slice(line.indexOf(':') + 1).trim() === escapeCard(contact.name));
  for (const line of lines) {
    const [group, property] = nameOf(line).includes('.') ? nameOf(line).split('.') : [undefined, nameOf(line)];
    if (/^(BEGIN|END):VCARD$/i.test(line.trim())) continue;
    if (MANAGED.has(property!) && !same.has(property!)) {
      if (group) dropped.add(group);
      continue;
    }
    kept.push(line);
  }
  const rest = kept.filter((line) => {
    const name = nameOf(line);
    return !(name.includes('.') && dropped.has(name.split('.')[0]!));
  });
  return ['BEGIN:VCARD', ...rest, ...ours, ...(same.has('N') && keepN ? [] : [sameName && keepN ? keepN : n]), rev, 'END:VCARD'].map(fold).join('\r\n') + '\r\n';
}

/** The properties of a card that say what the contact still says: what Dakiya made of them when it read them is unchanged. */
function unchangedIn(contact: Contact & { photo?: string | null }, original: string): Set<string> {
  const was = columnsOf(original);
  if (!was) return new Set();
  const list = (values: string[] | undefined) => (values ?? []).join('\n').replace(/\n+$/, '');
  const text = (value: string | undefined) => (value ?? '').trim();
  const same = new Set<string>();
  // A name is in two properties; the parts of it (N) only stay with the whole.
  if (text(contact.name) === text(was.name)) for (const property of ['FN', 'N']) if (new RegExp(`^(?:[^:;]*\\.)?${property}[;:]`, 'im').test(original)) same.add(property);
  if (text(contact.email).toLowerCase() === was.email && list(contact.moreEmails) === list(was.more_emails) && list(contact.emailLabels) === list(was.email_labels)) same.add('EMAIL');
  if (text(contact.phone) === text(was.phone) && list(contact.morePhones) === list(was.more_phones) && list(contact.phoneLabels) === list(was.phone_labels)) same.add('TEL');
  if (text(contact.company) === text(was.company)) same.add('ORG');
  if (text(contact.jobTitle) === text(was.job_title)) same.add('TITLE');
  if (text(contact.address) === text(was.address)) same.add('ADR');
  if (text(contact.website) === text(was.website)) same.add('URL');
  if (text(contact.birthday) === text(was.birthday)) same.add('BDAY');
  if (text(contact.notes) === text(was.notes)) same.add('NOTE');
  if ((contact.photo ?? null) === was.photo) same.add('PHOTO');
  return same;
}

/** When a card says it last changed, from its REV, or undefined. */
function revOf(card: string): Date | undefined {
  const value = /^REV(?:;[^:]*)?:(.+)$/im.exec(card.replace(/\r\n?/g, '\n'))?.[1]?.trim();
  if (!value) return undefined;
  const iso = value.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/, '$1-$2-$3T$4:$5:$6$7');
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** A card as the columns of a contact, cut to what Dakiya keeps. */
function columnsOf(card: string) {
  const parsed = parseVcards(card, { withoutEmail: true })[0];
  if (!parsed) return undefined;
  const email = (parsed.email ?? '').trim().toLowerCase().slice(0, 254);
  const moreEmails = others({ email, moreEmails: parsed.moreEmails ?? [] });
  const morePhones = (parsed.morePhones ?? []).slice(0, 10);
  return {
    name: (parsed.name ?? '').slice(0, 200),
    email,
    phone: (parsed.phone ?? '').slice(0, 60),
    company: (parsed.company ?? '').slice(0, 200),
    notes: (parsed.notes ?? '').slice(0, 4000),
    job_title: (parsed.jobTitle ?? '').slice(0, 200),
    address: (parsed.address ?? '').slice(0, 500),
    website: (parsed.website ?? '').slice(0, 300),
    birthday: parsed.birthday ?? '',
    more_emails: moreEmails,
    more_phones: morePhones,
    email_labels: emailLabelsOf({ email, moreEmails: parsed.moreEmails ?? [], emailLabels: parsed.emailLabels }),
    phone_labels: phoneLabelsOf({ morePhones, phoneLabels: parsed.phoneLabels }),
    photo: parsed.photo ?? null,
    uid: parsed.uid ?? null,
  };
}

/** An address book elsewhere, as the sync reaches it: a CardDAV server, or Microsoft's contacts. */
export interface BookRemote {
  discover(start: string): Promise<{ href: string; name: string }[]>;
  list(book: string): Promise<Map<string, string>>;
  fetch(book: string, hrefs: string[]): Promise<RemoteCard[]>;
  put(href: string, card: string, opts?: { etag?: string; create?: boolean }): Promise<string | 'conflict'>;
  remove(href: string): Promise<void>;
  /** For a server that chooses where a new contact lives (Microsoft). */
  create?(book: string, card: string): Promise<{ href: string; etag: string }>;
  fingerprint(book: string): Promise<string | undefined>;
}

const GRAPH = 'https://graph.microsoft.com/v1.0';

export interface ContactSyncDeps {
  sql: Sql;
  secrets: SecretBox;
  config: Pick<Config, 'PUBLIC_URL' | 'ALLOW_INSECURE_MAIL'>;
  log?: { warn: (obj: object, msg: string) => void };
  /** Microsoft sign-in, and Microsoft mailboxes' own sign-ins, whose contacts are connected from them. */
  microsoft?: MicrosoftRegistration | undefined;
  credentials?: CredentialStore | undefined;
  /** Tells the person's open tabs when contacts came in from elsewhere. */
  events?: { publish: (userId: string, event: { type: 'contacts' }) => void };
  /** Stands in for the address books' servers, and Google's sign-in, in tests. */
  fetch?: typeof fetch;
}

export class ContactSync {
  private timer: NodeJS.Timeout | undefined;
  private checker: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  private readonly running = new Map<string, Promise<void>>();
  private readonly soon = new Map<string, NodeJS.Timeout>();
  /** Google access tokens, kept until they run out. */
  private readonly tokens = new Map<string, { token: string; until: number }>();

  constructor(private readonly deps: ContactSyncDeps) {}

  private get doFetch() {
    return this.deps.fetch ?? fetch;
  }

  /** Google sign-in as set up by an administrator, when it can be used: it needs the server's own https address. */
  google(): Promise<{ clientId: string; clientSecret: string; redirect: string } | undefined> {
    return googleClient(this.deps.sql, this.deps.secrets, this.deps.config);
  }

  /** What the source signs in with: its password, or for Google an access token from its refresh token. */
  async authOf(source: Pick<SourceRow, 'id' | 'kind' | 'username' | 'secret_sealed'>): Promise<DavAuth> {
    const secret = this.deps.secrets.open(source.secret_sealed, `contacts:${source.id}`);
    if (source.kind === 'carddav') return { username: source.username, password: secret };
    return { bearer: await this.googleToken(source.id, secret, 'contacts') };
  }

  /** How to reach a source's address books. */
  async remoteOf(source: SourceRow): Promise<BookRemote> {
    if (source.kind === 'microsoft') return new MicrosoftContactsRemote(() => this.microsoftToken(source.id), this.deps.fetch);
    return this.client(await this.authOf(source));
  }

  /** Microsoft access tokens, kept until they run out. */
  private readonly microsoftTokens = new Map<string, { token: string; until: number }>();

  /** A Microsoft access token from the source's refresh token. Microsoft may hand out a new refresh token; it is kept. */
  private async microsoftToken(sourceId: string): Promise<string> {
    const held = this.microsoftTokens.get(sourceId);
    if (held && held.until > Date.now() + 60_000) return held.token;
    const client = await this.deps.microsoft?.client();
    if (!client) throw new CardDavError(say('Microsoft sign-in is not set up on this server any more.'));
    const [row] = await this.deps.sql<{ secret_sealed: string }[]>`SELECT secret_sealed FROM contact_sources WHERE id = ${sourceId}`;
    if (!row) throw new CardDavError(say('The address book is gone.'));
    let tokens;
    try {
      tokens = await client.refresh(this.deps.secrets.open(row.secret_sealed, `contacts:${sourceId}`), MICROSOFT_CONTACTS_SCOPE);
    } catch (err) {
      throw new CardDavError(err instanceof MicrosoftAuthError && err.code === 'invalid_grant' ? say('Microsoft no longer lets Dakiya in: allow it again under Contact accounts.') : describeError(err), 401);
    }
    if (tokens.refreshToken) await this.deps.sql`UPDATE contact_sources SET secret_sealed = ${this.deps.secrets.seal(tokens.refreshToken, `contacts:${sourceId}`)} WHERE id = ${sourceId}`;
    this.microsoftTokens.set(sourceId, { token: tokens.accessToken, until: Date.now() + tokens.expiresIn * 1000 });
    return tokens.accessToken;
  }

  /** Microsoft mailboxes whose sign-in was last tried for their contacts, and when; and those Microsoft said need permission. */
  private readonly linkTried = new Map<string, number>();
  private readonly needsPermission = new Set<string>();

  /** A person's own Microsoft mailboxes whose contacts are not connected, and not turned off. */
  private unlinked(userId?: string) {
    return this.deps.sql<{ id: string; user_id: string; address: string }[]>`
      SELECT a.id, a.user_id, lower(a.address) AS address FROM accounts a
      JOIN users u ON u.id = a.user_id JOIN roles r ON r.id = u.role_id
      WHERE a.kind = 'microsoft' AND a.auth_type = 'oauth_microsoft' AND NOT a.contacts_off AND NOT a.auth_failed
        -- Only for someone whose role lets them connect address books.
        AND NOT r.built_in AND r.permissions ->> 'contact_accounts' = 'edit'
        ${userId ? this.deps.sql`AND a.user_id = ${userId}` : this.deps.sql``}
        AND NOT EXISTS (SELECT 1 FROM contact_sources s WHERE s.user_id = a.user_id AND s.kind = 'microsoft' AND s.username = lower(a.address))`;
  }

  /**
   * Connects the contacts of each Microsoft mailbox from the mailbox's own sign-in, where Microsoft allows it. Where it
   * wants the person's permission first, the mailbox is noted, to ask them. Each is tried at most every half hour.
   */
  async linkMicrosoftMail(userId?: string): Promise<void> {
    if (!this.deps.credentials || !(await this.deps.microsoft?.client())) return;
    for (const mailbox of await this.unlinked(userId)) {
      if ((this.linkTried.get(mailbox.id) ?? 0) > Date.now() - 30 * 60_000) continue;
      this.linkTried.set(mailbox.id, Date.now());
      try {
        const tokens = await this.deps.credentials.exchange(mailbox.id, MICROSOFT_CONTACTS_SCOPE);
        this.needsPermission.delete(mailbox.id);
        const id = randomUUID();
        this.microsoftTokens.set(id, { token: tokens.accessToken, until: Date.now() + tokens.expiresIn * 1000 });
        await this.deps.sql`
          INSERT INTO contact_sources (id, user_id, kind, name, server_url, username, secret_sealed, books)
          VALUES (${id}, ${mailbox.user_id}, 'microsoft', 'Microsoft', ${GRAPH}, ${mailbox.address}, ${this.deps.secrets.seal(tokens.refreshToken, `contacts:${id}`)}, '[]')`;
        await this.sync(id).catch(() => {});
      } catch (err) {
        if (err instanceof MicrosoftAuthError && ['invalid_grant', 'consent_required', 'interaction_required'].includes(err.code)) this.needsPermission.add(mailbox.id);
        else this.deps.log?.warn({ accountId: mailbox.id, err: describeError(err) }, "a Microsoft mailbox's contacts could not be connected");
      }
    }
  }

  /** After the person allowed Microsoft again: their mailboxes are tried at once rather than at the next half hour. */
  async relink(userId: string): Promise<void> {
    for (const mailbox of await this.unlinked(userId)) this.linkTried.delete(mailbox.id);
    await this.linkMicrosoftMail(userId);
  }

  /** The person's Microsoft mailboxes whose contacts Microsoft wants their permission for. */
  async awaitingPermission(userId: string): Promise<{ accountId: string; address: string }[]> {
    return (await this.unlinked(userId)).filter((m) => this.needsPermission.has(m.id)).map((m) => ({ accountId: m.id, address: m.address }));
  }

  /** An access token for Google from a refresh token, kept until it runs out. `what` is what to connect again when Google says no. */
  async googleToken(key: string, refreshToken: string, what: 'contacts' | 'calendar'): Promise<string> {
    const held = this.tokens.get(key);
    if (held && held.until > Date.now() + 60_000) return held.token;
    const google = await this.google();
    if (!google) throw new CardDavError(say('Google sign-in is not set up on this server any more.'));
    const response = await this.doFetch(GOOGLE.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: google.clientId, client_secret: google.clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!data.access_token) {
      throw new CardDavError(
        data.error === 'invalid_grant'
          ? what === 'contacts' ? say('Google no longer lets Dakiya in: connect Google contacts again.') : say('Google no longer lets Dakiya in: connect the Google calendar again.')
          : filled(say('Google refused: {reason}.'), { reason: data.error ?? String(response.status) }),
        401,
      );
    }
    this.tokens.set(key, { token: data.access_token, until: Date.now() + (data.expires_in ?? 3600) * 1000 });
    return data.access_token;
  }

  client(auth: DavAuth): CardDavClient {
    return new CardDavClient(auth, { allowHttp: this.deps.config.ALLOW_INSECURE_MAIL, ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}) });
  }

  /** Syncs one source, unless it is already being synced, in which case that sync is waited for. */
  sync(sourceId: string): Promise<void> {
    const current = this.running.get(sourceId);
    if (current) return current;
    const run = this.syncNow(sourceId).finally(() => this.running.delete(sourceId));
    this.running.set(sourceId, run);
    return run;
  }

  /** Syncs a person's sources a few seconds from now, once, after changes here. */
  later(userId: string): void {
    clearTimeout(this.soon.get(userId));
    const timer = setTimeout(() => {
      this.soon.delete(userId);
      // One already under way may have read things before they were changed: it is let finish, and another made.
      void this.deps.sql<{ id: string }[]>`SELECT id FROM contact_sources WHERE user_id = ${userId}`
        .then((rows) => Promise.all(rows.map(async (r) => {
          await this.running.get(r.id)?.catch(() => {});
          await this.sync(r.id).catch(() => {});
        })))
        .catch(() => {});
    }, SOON_MS);
    timer.unref();
    this.soon.set(userId, timer);
  }

  private async syncNow(sourceId: string): Promise<void> {
    const { sql } = this.deps;
    const [source] = await sql<SourceRow[]>`SELECT * FROM contact_sources WHERE id = ${sourceId}`;
    if (!source) return;
    try {
      const dav = await this.remoteOf(source);
      let books = source.books;
      if (books.length === 0) {
        books = await dav.discover(source.server_url);
        await sql`UPDATE contact_sources SET books = ${sql.json(books)} WHERE id = ${source.id}`;
      }
      // Deleted here: deleted there. A contact changed there since is deleted all the same; deleting it was the later wish.
      for (const gone of await sql<{ href: string }[]>`SELECT href FROM contact_tombstones WHERE source_id = ${source.id}`) {
        await dav.remove(gone.href);
        await sql`DELETE FROM contact_tombstones WHERE source_id = ${source.id} AND href = ${gone.href}`;
      }
      let changed = false;
      const ctags: Record<string, string> = {};
      for (const book of books) {
        if (await this.syncBook(source, dav, book.href)) changed = true;
        const ctag = await this.fingerprint(dav, book.href);
        if (ctag) ctags[book.href] = ctag;
      }
      await sql`UPDATE contact_sources SET last_sync_at = now(), last_error = NULL, ctags = ${sql.json(ctags)} WHERE id = ${source.id}`;
      if (changed) this.deps.events?.publish(source.user_id, { type: 'contacts' });
    } catch (err) {
      const message = err instanceof CardDavError || err instanceof MailHostRefused ? err.message : describeError(err);
      this.deps.log?.warn({ sourceId, err: message }, 'contacts could not be synced');
      await sql`UPDATE contact_sources SET last_sync_at = now(), last_error = ${message} WHERE id = ${source.id}`;
      throw err;
    }
  }

  /** Changes made in the sync itself are its own: the database is told, so they are not noted as changes made here. */
  private quietly<T>(work: (tx: Sql) => Promise<T>): Promise<T> {
    return this.deps.sql.begin(async (tx) => {
      await tx`SELECT set_config('dakiya.syncing', 'on', true)`;
      return work(tx as unknown as Sql);
    }) as Promise<T>;
  }

  /** What an address book says of itself, which changes whenever anything in it does; undefined when it says nothing. */
  private fingerprint(dav: BookRemote, book: string): Promise<string | undefined> {
    return dav.fingerprint(book).catch(() => undefined);
  }

  /**
   * The check every minute: asks each address book whether it changed since the last sync, and syncs its source when
   * one did. A source whose last sync failed waits for the quarter-hourly one.
   */
  checkAll(): Promise<void> {
    this.checking ??= (async () => {
      for (const source of await this.deps.sql<SourceRow[]>`SELECT * FROM contact_sources WHERE last_error IS NULL AND last_sync_at IS NOT NULL ORDER BY last_sync_at`) {
        if (this.running.has(source.id)) continue;
        try {
          const dav = await this.remoteOf(source);
          for (const book of source.books) {
            const now = await this.fingerprint(dav, book.href);
            if (now !== undefined && now !== source.ctags[book.href]) {
              await this.sync(source.id).catch(() => {});
              break;
            }
          }
        } catch {
          // Tried again in a minute, and synced in full within the quarter hour.
        }
      }
    })().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  /** Brings one address book in step. Returns whether anything here changed. */
  private async syncBook(source: SourceRow, dav: BookRemote, book: string): Promise<boolean> {
    const { sql } = this.deps;
    let remote = await dav.list(book);
    // Only contacts changed here are read whole (with their picture and card): they are the ones written back.
    const local = await sql<SyncedRow[]>`SELECT *, xmin::text AS version FROM contacts WHERE source_id = ${source.id} AND remote_book = ${book} AND dirty`;

    // What changed here goes there first.
    let pushed = false;
    for (const row of local.filter((r) => r.dirty)) {
      try {
        const contact = { ...toContact(row), photo: row.photo };
        if (row.remote_href && remote.has(row.remote_href)) {
          const uid = row.uid ?? randomUUID();
          let card = cardFor(contact, uid, row.remote_card);
          let etag = await dav.put(row.remote_href, card, row.remote_etag ? { etag: row.remote_etag } : {});
          if (etag === 'conflict') {
            // Changed on both sides: the newer change wins.
            const [theirs] = await dav.fetch(book, [row.remote_href]);
            const theirTime = theirs?.card ? revOf(theirs.card) : undefined;
            if (theirs?.card && theirTime && theirTime > row.updated_at) {
              await this.quietly((tx) => this.take(tx, source, book, theirs, row.id));
              continue;
            }
            card = cardFor(contact, uid, theirs?.card ?? row.remote_card);
            etag = await dav.put(row.remote_href, card);
          }
          // Changed here again while it was being written there: that change is still to go.
          await this.quietly((tx) => tx`UPDATE contacts SET dirty = (xmin::text <> ${row.version}), remote_etag = ${etag || null}, remote_card = ${card}, uid = ${uid} WHERE id = ${row.id}`);
        } else {
          // New here, or deleted there while it was being changed here: it is made there (again). Where the server
          // chooses where a contact lives (Microsoft), it says; otherwise Dakiya chooses.
          const uid = row.uid ?? randomUUID();
          const card = cardFor(contact, uid, row.remote_card);
          let href: string;
          let etag: string | 'conflict';
          if (dav.create) ({ href, etag } = await dav.create(book, card));
          else {
            href = row.remote_href ?? new URL(`${randomUUID()}.vcf`, book.endsWith('/') ? book : `${book}/`).toString();
            etag = await dav.put(href, card, { create: true });
          }
          const noted = await this.quietly((tx) => tx`UPDATE contacts SET dirty = (xmin::text <> ${row.version}), remote_href = ${href}, remote_etag = ${etag === 'conflict' ? null : etag || null}, remote_card = ${card}, uid = ${uid} WHERE id = ${row.id}`);
          // Deleted here meanwhile, before it had a place there to be deleted from: it goes from there too, not back here.
          if (noted.count === 0) await dav.remove(href);
        }
      } catch (err) {
        // The other side refuses this one change: the contact goes back to how it is there, or stays in Dakiya only if
        // it is new, so the rest of the address book keeps syncing.
        if (!refusedThere(err)) throw err;
        this.deps.log?.warn({ contactId: row.id, err: describeError(err) }, 'a change to a contact was refused by its address book');
        const [theirs] = row.remote_href && remote.has(row.remote_href) ? await dav.fetch(book, [row.remote_href]) : [];
        await this.quietly(async (tx) => {
          if (theirs) await this.take(tx, source, book, theirs, row.id);
          else await tx`UPDATE contacts SET dirty = false WHERE id = ${row.id}`;
        });
        continue;
      }
      pushed = true;
    }
    if (pushed) remote = await dav.list(book);

    // Then what changed there comes here.
    const fresh = await sql<Pick<SyncedRow, 'id' | 'remote_href' | 'remote_etag' | 'dirty'>[]>`
      SELECT id, remote_href, remote_etag, dirty FROM contacts WHERE source_id = ${source.id} AND remote_book = ${book}`;
    const byHref = new Map(fresh.filter((r) => r.remote_href).map((r) => [r.remote_href!, r]));
    const wanted = [...remote].filter(([href, etag]) => byHref.get(href)?.remote_etag !== etag || !etag).map(([href]) => href);
    const room = Math.max(0, MAX_PER_SOURCE - fresh.length);
    const fetchable = wanted.filter((href) => byHref.has(href)).concat(wanted.filter((href) => !byHref.has(href)).slice(0, room));
    for (let i = 0; i < fetchable.length; i += FETCH_BATCH) {
      const cards = await dav.fetch(book, fetchable.slice(i, i + FETCH_BATCH));
      await this.quietly(async (tx) => {
        for (const card of cards) await this.take(tx, source, book, card, byHref.get(card.href)?.id);
      });
    }
    // Deleted there: deleted here, unless it was changed here since (then it was made there again above).
    const gone = fresh.filter((r) => r.remote_href && !remote.has(r.remote_href) && !r.dirty).map((r) => r.id);
    if (gone.length > 0) await this.quietly((tx) => tx`DELETE FROM contacts WHERE id IN ${tx(gone)}`);
    return fetchable.length > 0 || gone.length > 0;
  }

  /** Keeps a card from the source as a contact: the one it was, or a new one. */
  private async take(tx: Sql, source: SourceRow, book: string, remote: { href: string; etag: string; card?: string }, id: string | undefined): Promise<void> {
    if (!remote.card) return;
    const columns = columnsOf(remote.card);
    if (!columns) return;
    const values = { ...columns, more_emails: tx.json(columns.more_emails), more_phones: tx.json(columns.more_phones), email_labels: tx.json(columns.email_labels), phone_labels: tx.json(columns.phone_labels) };
    if (id) {
      await tx`UPDATE contacts SET ${tx(values)}, remote_etag = ${remote.etag || null}, remote_card = ${remote.card}, dirty = false, updated_at = now() WHERE id = ${id}`;
    } else {
      await tx`
        INSERT INTO contacts ${tx({ ...values, user_id: source.user_id, source_id: source.id, remote_book: book, remote_href: remote.href, remote_etag: remote.etag || null, remote_card: remote.card })}
        ON CONFLICT (source_id, remote_href) WHERE remote_href IS NOT NULL DO NOTHING`;
    }
  }

  /** Syncs every source, one after another, after connecting the contacts of Microsoft mailboxes that can be. */
  async syncAll(): Promise<void> {
    await this.linkMicrosoftMail().catch(() => {});
    for (const { id } of await this.deps.sql<{ id: string }[]>`SELECT id FROM contact_sources ORDER BY last_sync_at NULLS FIRST`) await this.sync(id).catch(() => {});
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
    await this.checking?.catch(() => {});
    for (const timer of this.soon.values()) clearTimeout(timer);
    await Promise.allSettled(this.running.values());
  }
}

const toSource = (row: SourceRow & { contacts: number }): ContactSource => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  account: row.username,
  serverUrl: row.server_url,
  books: row.books,
  contacts: row.contacts,
  ...(row.last_sync_at ? { lastSyncAt: row.last_sync_at.toISOString() } : {}),
  ...(row.last_error ? { lastError: row.last_error } : {}),
});

const MAX_SOURCES = 10;

/** A sign-in with Google for calendars, handed on from the shared callback; returns how it went, for the calendar page. */
export type GoogleCalendarGrant = (userId: string, grant: { refreshToken: string; email: string; scope: string }) => Promise<string>;

export function contactSyncRoutes(
  app: FastifyInstance,
  deps: ContactSyncDeps & { sync: ContactSync; appReturn: AppReturn; calendarGrant?: GoogleCalendarGrant; /** After the person allowed Microsoft, so their calendars are tried at once too. */ onMicrosoftAllowed?: (userId: string) => Promise<void> },
): void {
  const { sql, secrets, sync } = deps;
  const doFetch = deps.fetch ?? fetch;
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };

  const list = async (userId: string) =>
    (
      await sql<(SourceRow & { contacts: number })[]>`
        SELECT s.*, (SELECT count(*)::int FROM contacts c WHERE c.source_id = s.id) AS contacts FROM contact_sources s WHERE s.user_id = ${userId} ORDER BY s.created_at`
    ).map(toSource);
  const owned = async (userId: string, id: string) =>
    z.string().uuid().safeParse(id).success ? (await sql<SourceRow[]>`SELECT * FROM contact_sources WHERE id = ${id} AND user_id = ${userId}`)[0] : undefined;
  const notFound = (reply: FastifyReply) => fail(reply, 404, 'not_found', 'Address book not found among those you keep in step.');
  const problem = (err: unknown) => (err instanceof CardDavError || err instanceof MailHostRefused ? err.message : describeError(err));

  /** Makes a source and syncs it the first time. A source whose first sync fails is kept, with the reason, to correct. */
  /**
   * Connects an address book and syncs it once. Counted with the person's others as it is kept, one at a time, so that
   * books connected at once cannot pass the limit: nothing is kept, and `undefined` returned, when they are full.
   */
  async function create(userId: string, kind: SourceRow['kind'], name: string, serverUrl: string, username: string, secret: string, books: { href: string; name: string }[]) {
    const id = randomUUID();
    const kept = await oneAtATime(sql, 'contact_sources', userId, async (tx) => {
      const [held] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM contact_sources WHERE user_id = ${userId}`;
      if ((held?.n ?? 0) >= MAX_SOURCES) return false;
      await tx`
        INSERT INTO contact_sources (id, user_id, kind, name, server_url, username, secret_sealed, books)
        VALUES (${id}, ${userId}, ${kind}, ${name}, ${serverUrl}, ${username}, ${secrets.seal(secret, `contacts:${id}`)}, ${tx.json(books)})`;
      return true;
    });
    if (!kept) return undefined;
    await sync.sync(id).catch(() => {});
    return id;
  }

  /** The person's address books kept in step. Their Microsoft mailboxes' contacts are connected first, where they can be. */
  app.get('/api/contact-sources', auth, async (request) => {
    await sync.linkMicrosoftMail(request.user.id).catch(() => {});
    return {
      sources: await list(request.user.id),
      google: Boolean(await sync.google()),
      microsoft: Boolean(await deps.microsoft?.client()),
      awaitingPermission: await sync.awaitingPermission(request.user.id),
    };
  });

  /** Connects an address book over CardDAV: the server is found, the address books listed, and everything synced once. */
  app.post('/api/contact-sources', auth, async (request, reply) => {
    const body = parseBody(
      z.object({
        provider: z.enum(Object.keys(CONTACT_PROVIDERS) as [ContactProvider, ...ContactProvider[]]),
        name: z.string().trim().max(60).optional(),
        serverUrl: z.string().trim().url().max(500).optional(),
        username: z.string().trim().min(1).max(254),
        password: z.string().min(1).max(500),
      }),
      request.body,
      reply,
    );
    if (!body) return reply;
    const provider = CONTACT_PROVIDERS[body.provider];
    const serverUrl = provider.url || body.serverUrl;
    if (!serverUrl) return fail(reply, 400, 'invalid_request', 'Give the address of the address book\'s server.');
    const [count] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM contact_sources WHERE user_id = ${request.user.id}`;
    if ((count?.n ?? 0) >= MAX_SOURCES) return fail(reply, 400, 'limit_reached', 'You can keep 10 address books in step at most.');
    let books: { href: string; name: string }[];
    try {
      books = await sync.client({ username: body.username, password: body.password }).discover(serverUrl);
    } catch (err) {
      return fail(reply, 502, 'carddav_failed', problem(err));
    }
    const id = await create(request.user.id, 'carddav', body.name || provider.label, serverUrl, body.username, body.password, books);
    if (!id) return fail(reply, 400, 'limit_reached', 'You can keep 10 address books in step at most.');
    return reply.code(201).send({ source: (await list(request.user.id)).find((s) => s.id === id) });
  });

  /** Renames a source, or gives it a new password after the old one stopped working. */
  app.patch<IdParams>('/api/contact-sources/:id', auth, async (request, reply) => {
    const body = parseBody(z.object({ name: z.string().trim().min(1).max(60).optional(), password: z.string().min(1).max(500).optional() }), request.body, reply);
    if (!body) return reply;
    const source = await owned(request.user.id, request.params.id);
    if (!source) return notFound(reply);
    if (body.password) {
      if (source.kind !== 'carddav') return fail(reply, 400, 'invalid_request', 'These contacts are connected again by signing in with {service}.', { service: source.kind === 'google' ? 'Google' : 'Microsoft' });
      try {
        await sync.client({ username: source.username, password: body.password }).discover(source.server_url);
      } catch (err) {
        return fail(reply, 502, 'carddav_failed', problem(err));
      }
    }
    await sql`
      UPDATE contact_sources SET name = ${body.name ?? source.name},
        secret_sealed = ${body.password ? secrets.seal(body.password, `contacts:${source.id}`) : source.secret_sealed}
      WHERE id = ${source.id}`;
    if (body.password) await sync.sync(source.id).catch(() => {});
    return { source: (await list(request.user.id)).find((s) => s.id === source.id) };
  });

  app.post<IdParams>('/api/contact-sources/:id/sync', auth, async (request, reply) => {
    const source = await owned(request.user.id, request.params.id);
    if (!source) return notFound(reply);
    try {
      await sync.sync(source.id);
    } catch (err) {
      return fail(reply, 502, 'carddav_failed', problem(err));
    }
    return { source: (await list(request.user.id)).find((s) => s.id === source.id) };
  });

  /** Stops keeping an address book in step. Its contacts go from Dakiya; nothing is deleted there. */
  app.delete<IdParams>('/api/contact-sources/:id', auth, async (request, reply) => {
    const source = await owned(request.user.id, request.params.id);
    if (!source) return notFound(reply);
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('dakiya.syncing', 'on', true)`;
      await tx`DELETE FROM contacts WHERE source_id = ${source.id}`;
      await tx`DELETE FROM contact_sources WHERE id = ${source.id}`;
      // A Microsoft mailbox's contacts disconnected on purpose are not connected again by themselves.
      if (source.kind === 'microsoft') await tx`UPDATE accounts SET contacts_off = true WHERE user_id = ${request.user.id} AND kind = 'microsoft' AND lower(address) = ${source.username}`;
    });
    return reply.code(204).send();
  });

  // ---- Microsoft: a code typed on Microsoft's page, then its own API ----

  const signIns = new MicrosoftDeviceSignIns(deps.microsoft, MICROSOFT_GRAPH_SCOPE);

  /** Starts a sign-in with Microsoft that allows Dakiya the account's contacts, and its calendars with them. */
  app.post('/api/contact-sources/microsoft/start', auth, async (request, reply) => {
    const microsoft = await signIns.client(reply);
    if (!microsoft) return reply;
    return signIns.start(reply, microsoft, request.user.id, undefined);
  });

  /** Called again and again by the browser while the person signs in on Microsoft's page. */
  app.post('/api/contact-sources/microsoft/poll', auth, async (request, reply) => {
    const body = parseBody(z.object({ flowId: z.string().uuid() }), request.body, reply);
    if (!body) return reply;
    const went = await signIns.poll(reply, request.user.id, body.flowId);
    if (!went) return reply;
    if (went.status !== 'signed_in') return went;
    const { tokens } = went;
    if (!tokens.refreshToken) return { status: 'failed', message: 'Microsoft did not let Dakiya stay signed in. Try again.' };
    const account = await signedInAs(doFetch, GRAPH, tokens.accessToken);
    await sql`UPDATE accounts SET contacts_off = false WHERE user_id = ${request.user.id} AND kind = 'microsoft' AND lower(address) = ${account}`;
    const [existing] = await sql<{ id: string }[]>`SELECT id FROM contact_sources WHERE user_id = ${request.user.id} AND kind = 'microsoft' AND username = ${account}`;
    let id = existing?.id;
    if (existing) {
      await sql`UPDATE contact_sources SET secret_sealed = ${secrets.seal(tokens.refreshToken, `contacts:${existing.id}`)}, last_error = NULL WHERE id = ${existing.id}`;
      await sync.sync(existing.id).catch(() => {});
    } else {
      id = await create(request.user.id, 'microsoft', 'Microsoft', GRAPH, account, tokens.refreshToken, []);
      if (!id) return { status: 'failed', message: 'You can keep 10 address books in step at most.' };
    }
    // The same permission covers the account's calendars: they connect too.
    void deps.onMicrosoftAllowed?.(request.user.id).catch(() => {});
    return { status: 'connected', source: (await list(request.user.id)).find((s) => s.id === id) };
  });

  // ---- Google: signed in with Google, then its CardDAV ----

  /** Where to send the browser to sign in with Google and allow Dakiya its contacts. */
  app.post('/api/contact-sources/google/start', auth, async (request, reply) => {
    const body = parseBody(z.object({ app: z.string().regex(APP_KEY).optional() }), request.body ?? {}, reply);
    if (!body) return reply;
    const google = await sync.google();
    if (!google) return fail(reply, 409, 'google_off', 'Google contacts are not set up on this server. An administrator sets them up, and the server needs its https address.');
    const state = randomBytes(24).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    await sql`DELETE FROM oauth_states WHERE expires_at < now()`;
    await sql`INSERT INTO oauth_states (state, user_id, verifier, expires_at, data) VALUES (${state}, ${request.user.id}, ${verifier}, now() + interval '10 minutes', ${sql.json(body.app ? { app: body.app } : {})})`;
    const params = new URLSearchParams({
      client_id: google.clientId,
      redirect_uri: google.redirect,
      response_type: 'code',
      scope: GOOGLE.scope,
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    return { url: `${GOOGLE.auth}?${params}` };
  });

  /** Keeps Google's address book (or, for calendars, its calendars) with the token Google gave: how it went. */
  async function connectGoogle(userId: string, forCalendar: boolean, given: { refreshToken: string; email: string; scope: string }): Promise<string> {
    if (forCalendar) return deps.calendarGrant!(userId, given);
    if (!given.scope.includes('carddav')) return 'no_contacts';
    const [existing] = await sql<{ id: string }[]>`SELECT id FROM contact_sources WHERE user_id = ${userId} AND kind = 'google' AND username = ${given.email}`;
    if (existing) {
      // Connected again: the new permission replaces the old.
      await sql`UPDATE contact_sources SET secret_sealed = ${secrets.seal(given.refreshToken, `contacts:${existing.id}`)}, last_error = NULL WHERE id = ${existing.id}`;
      await sync.sync(existing.id).catch(() => {});
    } else {
      if (!(await create(userId, 'google', 'Google', GOOGLE.carddav(given.email), given.email, given.refreshToken, [{ href: GOOGLE.carddav(given.email), name: 'Google contacts' }]))) return 'failed';
    }
    return 'connected';
  }

  /**
   * Where Google sends the browser back, for contacts, calendars and Gmail alike (one address is registered with
   * Google). On the web the page it was begun from opens again, saying how it went; begun in the phone app, the
   * browser goes back to the app, which finishes it (see app-return.ts).
   */
  app.get('/api/contact-sources/google/callback', async (request, reply) => {
    const query = request.query as { code?: string; state?: string; error?: string };
    // Signing in to Dakiya with Google comes back to this same address, registered with Google once: passed on.
    if (query.state?.startsWith(SIGN_IN_STATE)) return reply.redirect(`/api/auth/google/return?${new URLSearchParams(query as Record<string, string>)}`);
    const [found] = query.state
      ? await sql<{ user_id: string; purpose: string | null; data: { app?: string } | null }[]>`SELECT user_id, purpose, data FROM oauth_states WHERE state = ${query.state} AND expires_at > now()`
      : [];
    // So does adding a Gmail mailbox.
    if (found?.purpose === 'gmail-mail') return reply.redirect(`/api/accounts/google/return?${new URLSearchParams(query as Record<string, string>)}`);
    const forApp = found?.data?.app;
    if (!forApp) {
      await auth.onRequest(request, reply);
      if (reply.sent) return reply;
    }
    // On the web, only by the person who began it, in their own browser.
    const [pending] = found && (forApp || found.user_id === request.user.id)
      ? await sql<{ user_id: string; verifier: string; purpose: string | null }[]>`DELETE FROM oauth_states WHERE state = ${query.state!} RETURNING user_id, verifier, purpose`
      : [];
    // One address is registered with Google for both: a sign-in for calendars goes back to the calendar.
    const forCalendar = Boolean(pending?.purpose === 'calendar' && deps.calendarGrant);
    const appPurpose = forCalendar ? 'google-calendar' : 'google-contacts';
    const back = (outcome: string) =>
      forApp ? deps.appReturn.backToApp(reply, appPurpose, outcome) : reply.redirect(`/${forCalendar ? 'calendar' : 'contacts'}?${new URLSearchParams({ google: outcome })}`);
    // Open to anyone signed in, as it serves both: whether their role lets them connect what it was for is checked here (or when the app finishes).
    if (!forApp && !allows(request.user.permissions, forCalendar ? 'calendar_accounts' : 'contact_accounts', 'edit')) return back('failed');
    if (query.error) return back(query.error === 'access_denied' ? 'declined' : 'failed');
    const google = await sync.google();
    if (!pending || !query.code || !google) return back('failed');
    const response = await doFetch(GOOGLE.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: query.code, client_id: google.clientId, client_secret: google.clientSecret, redirect_uri: google.redirect, grant_type: 'authorization_code', code_verifier: pending.verifier }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await response.json().catch(() => ({}))) as { refresh_token?: string; id_token?: string; scope?: string };
    // The address is in the token Google itself just handed over, straight from its own server.
    const email = (() => {
      try {
        return (JSON.parse(Buffer.from(data.id_token!.split('.')[1]!, 'base64url').toString('utf8')) as { email?: string }).email?.toLowerCase();
      } catch {
        return undefined;
      }
    })();
    if (!data.refresh_token || !email) return back('failed');
    const given = { refreshToken: data.refresh_token, email, scope: data.scope ?? '' };
    if (forApp) return deps.appReturn.park(reply, appPurpose, pending.user_id, forApp, given);
    return back(await connectGoogle(request.user.id, forCalendar, given));
  });

  for (const [purpose, forCalendar] of [['google-contacts', false], ['google-calendar', true]] as const) {
    deps.appReturn.on(purpose, async (request, _reply, payload) => {
      if (!allows(request.user.permissions, forCalendar ? 'calendar_accounts' : 'contact_accounts', 'edit') || (forCalendar && !deps.calendarGrant)) return 'failed';
      return connectGoogle(request.user.id, forCalendar, payload as { refreshToken: string; email: string; scope: string });
    });
  }

  // ---- Set up by an administrator ----

  app.get('/api/admin/settings/google', auth, async () => {
    const [row] = await sql<{ value: { clientId: string } }[]>`SELECT value FROM settings WHERE key = 'google'`;
    const base = deps.config.PUBLIC_URL?.replace(/\/+$/, '');
    return { clientId: row?.value.clientId ?? null, redirect: base ? `${base}${GOOGLE_CALLBACK}` : null, httpsReady: Boolean(base?.startsWith('https://')) };
  });

  app.put('/api/admin/settings/google', auth, async (request, reply) => {
    const body = parseBody(
      z.object({ clientId: z.string().trim().regex(/^[\w.-]+\.apps\.googleusercontent\.com$/, 'is not a Google OAuth client ID'), clientSecret: z.string().trim().min(10).max(200).optional() }),
      request.body,
      reply,
    );
    if (!body) return reply;
    const [before] = await sql<{ value: { clientId: string; secret: string } }[]>`SELECT value FROM settings WHERE key = 'google'`;
    const secret = body.clientSecret ? secrets.seal(body.clientSecret, 'google') : before?.value.secret;
    if (!secret) return fail(reply, 400, 'secret_needed', 'Enter the client\'s secret.');
    await sql`INSERT INTO settings (key, value) VALUES ('google', ${sql.json({ clientId: body.clientId, secret })}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await audit(sql, request.user, before ? 'google.changed' : 'google.set_up', body.clientId, { newSecret: body.clientSecret !== undefined });
    return { clientId: body.clientId };
  });

  app.delete('/api/admin/settings/google', auth, async (request) => {
    const removed = await sql`DELETE FROM settings WHERE key = 'google' RETURNING key`;
    if (removed.length > 0) await audit(sql, request.user, 'google.removed');
    return { clientId: null };
  });
}
