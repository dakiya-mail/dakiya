import { randomBytes, randomUUID } from 'node:crypto';
import { ACCOUNT_COLORS, administratorPermissions, allows, completePermissions, coversAdmin, isAdministrative, type ServerSettings } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { Client, InvalidCredentialsError, type Entry } from 'ldapts';
import { z } from 'zod';
import { audit } from './audit.js';
import { fail, parseBody, requireUser } from './auth.js';
import type { Config } from './config.js';
import { hashPassword, type SecretBox } from './crypto.js';
import { validPhoto } from './contacts.js';
import type { Sql } from './db.js';
import { applyTeamMerges } from './mail/team.js';
import { describeError } from './sync.js';
import { say } from './said.js';
import { mailServerSchema } from './accounts/routes.js';

/**
 * Signing in with an organisation's directory (LDAP: OpenLDAP, FreeIPA, Active Directory…). Dakiya finds the person
 * with a read-only service account, then asks the directory whether the password they typed is theirs by signing in
 * to it as them; it keeps that password only to connect their mailbox, where an administrator asks it to (below). The first time, a Dakiya user is made for them; each time, and every
 * quarter of an hour, their name, role, groups and whether the directory still lets them in are brought up to date.
 * People made in Dakiya itself, the first administrator among them, keep signing in as before, so a directory that
 * cannot be reached locks out nobody who runs Dakiya.
 */

export const DIRECTORY_KEY = 'directory';

/** A directory group, and the role and Dakiya group its members are given. */
export interface DirectoryMapping {
  group: string;
  roleId?: string | undefined;
  groupId?: string | undefined;
}

export interface DirectorySettings {
  /** ldaps://host:636, or ldap://host:389 with startTls. */
  url: string;
  startTls: boolean;
  /** The read-only account Dakiya looks people up with. */
  bindDn: string;
  /** Its password, sealed with the server's secret. */
  bindSecret: string;
  /** Where people are looked for, and everything under it. */
  baseDn: string;
  /** How a person is found from what they typed, which stands in for {login}, escaped. */
  userFilter: string;
  emailAttribute: string;
  nameAttribute: string;
  /** What names an entry for good, through renames and moves: entryUUID, objectGUID, ipaUniqueID… */
  idAttribute: string;
  /** Where groups are looked for by their members; empty to read the person's memberOf instead. */
  groupBaseDn: string;
  mappings: DirectoryMapping[];
  /** The role of someone no mapping gives one to, when they are first made; null for the role for newcomers. */
  defaultRoleId: string | null;
  /** Whether a Dakiya user already there with the same email becomes the directory's on their first sign-in. */
  linkExisting: boolean;
  /** An authority to trust for the directory's certificate besides this machine's, as PEM; empty for none. */
  caCert: string;
  /** The shared address book the directory keeps of its people; null for none. */
  addressBookId?: string | null;
  /** Who goes in it: everyone under the base this filter finds (with an email). */
  peopleFilter?: string;
  /**
   * The picture beside each of its people's sign-ins: the directory's, which they cannot change ("locked"); the
   * directory's until they choose their own ("fallback", and when not set); or only their own ("own").
   */
  pictures?: DirectoryPictures;
  /**
   * Where the mail server that uses the directory too is, to connect each person's mailbox with the password they sign
   * in with; null or absent for none. `username` says what the mail server knows them by: their email, or what they
   * typed to sign in.
   */
  mailbox?: DirectoryMailbox | null;
}

export interface DirectoryMailbox {
  imap: ServerSettings;
  smtp: ServerSettings;
  username: 'email' | 'login';
}

export type DirectoryPictures = 'locked' | 'fallback' | 'own';

/** Someone in the directory's address book. */
interface Listed {
  id: string;
  name: string;
  email: string;
  phone: string;
  mobile: string;
  title: string;
  company: string;
  /** Their picture as a data: address, or null for none (or one too large to keep). */
  photo: string | null;
}

/** The directory's pictures, smallest first: Active Directory's thumbnail, then inetOrgPerson's JPEG. */
const PHOTO_ATTRIBUTES = ['thumbnailPhoto', 'jpegPhoto'];

/** A picture's bytes as a data: address, when they are a JPEG, PNG or WebP small enough to keep as a contact's. */
export function photoOf(entry: Entry): string | null {
  for (const attribute of PHOTO_ATTRIBUTES) {
    const raw = firstOf(entry[attribute]);
    if (!Buffer.isBuffer(raw) || raw.length < 12) continue;
    const kind =
      raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff ? 'jpeg'
      : raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'png'
      : raw.subarray(0, 4).toString('latin1') === 'RIFF' && raw.subarray(8, 12).toString('latin1') === 'WEBP' ? 'webp'
      : undefined;
    if (!kind) continue;
    const photo = `data:image/${kind};base64,${raw.toString('base64')}`;
    if (validPhoto(photo)) return photo;
  }
  return null;
}

/** Someone as the directory has them. */
export interface DirectoryPerson {
  id: string;
  dn: string;
  email: string;
  name: string;
  /** The groups they are in, as the directory names them (their DNs). */
  groups: string[];
  /** The directory no longer lets them sign in (disabled or locked there). */
  disabled: boolean;
  /** Their picture there, as a data: address; null for none, or one Dakiya cannot keep. */
  photo: string | null;
}

/** The directory could not be reached or would not answer; nothing about the person can be said. */
export class DirectoryUnavailable extends Error {}

/** A value made safe to stand in a search filter (RFC 4515): what would change the filter is written as \xx. */
export function escapeFilter(value: string): string {
  return value.replace(/[\\*()\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

/** Bytes written as a filter matches them: each as \xx (for objectGUID, which is binary). */
const escapeBytes = (bytes: Buffer) => [...bytes].map((b) => `\\${b.toString(16).padStart(2, '0')}`).join('');

/** DNs compared as the directory does: case and spaces around , and = do not matter. */
export const sameDn = (a: string, b: string) => normalDn(a) === normalDn(b);
const normalDn = (dn: string) => dn.trim().toLowerCase().replace(/\s*([,=+])\s*/g, '$1');

const binary = (attribute: string) => attribute.toLowerCase() === 'objectguid';
const firstOf = (value: Entry[string] | undefined): string | Buffer | undefined => (Array.isArray(value) ? value[0] : value);
const textOf = (value: Entry[string] | undefined): string => {
  const v = firstOf(value);
  return v === undefined ? '' : Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
};
const allOf = (value: Entry[string] | undefined): string[] => (value === undefined ? [] : (Array.isArray(value) ? value : [value]).map((v) => (Buffer.isBuffer(v) ? v.toString('utf8') : String(v))));

/** Common starting points for the settings, per kind of directory. */
export const DIRECTORY_PRESETS = {
  openldap: { userFilter: '(&(objectClass=inetOrgPerson)(|(uid={login})(mail={login})))', peopleFilter: '(&(objectClass=inetOrgPerson)(mail=*))', emailAttribute: 'mail', nameAttribute: 'cn', idAttribute: 'entryUUID' },
  freeipa: { userFilter: '(&(objectClass=person)(|(uid={login})(mail={login})))', peopleFilter: '(&(objectClass=person)(mail=*)(!(nsAccountLock=TRUE)))', emailAttribute: 'mail', nameAttribute: 'displayName', idAttribute: 'ipaUniqueID' },
  'active-directory': {
    userFilter: '(&(objectCategory=person)(objectClass=user)(|(sAMAccountName={login})(userPrincipalName={login})(mail={login})))',
    peopleFilter: '(&(objectCategory=person)(objectClass=user)(mail=*)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))',
    emailAttribute: 'mail',
    nameAttribute: 'displayName',
    idAttribute: 'objectGUID',
  },
} as const;

export class Directory {
  constructor(
    private readonly deps: {
      sql: Sql;
      secrets: SecretBox;
      log?: { warn: (obj: object, msg: string) => void };
      /** A mailbox it connected (`added`) or gave a new password or servers: synced and watched, its old connections closed. */
      mailboxChanged?: (accountId: string, added: boolean) => Promise<void>;
    },
  ) {}

  /**
   * Connects someone's mailbox on the mail server that uses the directory too, with the password they just signed in
   * with (sealed, as any mailbox's), or brings the one connected before up to date: a password changed in the directory
   * reaches it at their next sign-in. Nothing is done when no mail server is set, or they removed the mailbox before.
   * A mailbox they added themselves at that address is taken over. Not checked first: its sync says how it went.
   */
  async connectMailbox(userId: string, person: Pick<DirectoryPerson, 'email' | 'name'>, login: string, password: string, s: DirectorySettings): Promise<void> {
    const { sql, secrets } = this.deps;
    const box = s.mailbox;
    if (!box || !person.email) return;
    const [user] = await sql<{ directory_mailbox_off: boolean }[]>`SELECT directory_mailbox_off FROM users WHERE id = ${userId}`;
    if (!user || user.directory_mailbox_off) return;
    const username = box.username === 'login' ? login : person.email;
    const [had] = await sql<{ id: string; auth_type: string; username: string; secret_enc: string; auth_failed: boolean; imap_host: string; imap_port: number; imap_security: string; smtp_host: string; smtp_port: number; smtp_security: string }[]>`
      SELECT id, auth_type, username, secret_enc, auth_failed, imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security
      FROM accounts WHERE user_id = ${userId} AND (directory_mailbox OR lower(address) = ${person.email.toLowerCase()})
      ORDER BY directory_mailbox DESC LIMIT 1`;
    if (had) {
      // One connected through Microsoft, Google or Yahoo at that address is theirs to keep as it is.
      if (had.auth_type !== 'password') return;
      let same = false;
      try {
        same = secrets.open(had.secret_enc, had.id) === password;
      } catch {
        same = false;
      }
      const servers = `${had.imap_host}:${had.imap_port}:${had.imap_security} ${had.smtp_host}:${had.smtp_port}:${had.smtp_security}`;
      const wanted = `${box.imap.host}:${box.imap.port}:${box.imap.security} ${box.smtp.host}:${box.smtp.port}:${box.smtp.security}`;
      if (same && servers === wanted && had.username === username && !had.auth_failed) {
        await sql`UPDATE accounts SET directory_mailbox = true WHERE id = ${had.id} AND NOT directory_mailbox`;
        return;
      }
      await sql`
        UPDATE accounts SET directory_mailbox = true, username = ${username}, secret_enc = ${secrets.seal(password, had.id)},
          imap_host = ${box.imap.host}, imap_port = ${box.imap.port}, imap_security = ${box.imap.security},
          smtp_host = ${box.smtp.host}, smtp_port = ${box.smtp.port}, smtp_security = ${box.smtp.security},
          last_error = NULL, auth_failed = false
        WHERE id = ${had.id}`;
      await this.deps.mailboxChanged?.(had.id, false);
      return;
    }
    const id = randomUUID();
    const added = await sql.begin(async (tx) => {
      // Not counted against the 50 a person may add: an administrator chose to connect it.
      const [made] = await tx<{ id: string }[]>`
        INSERT INTO accounts (id, user_id, kind, address, display_name, color, username, secret_enc,
          imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security, directory_mailbox)
        VALUES (${id}, ${userId}, 'imap', ${person.email}, ${person.name}, ${ACCOUNT_COLORS[0]}, ${username}, ${secrets.seal(password, id)},
          ${box.imap.host}, ${box.imap.port}, ${box.imap.security}, ${box.smtp.host}, ${box.smtp.port}, ${box.smtp.security}, true)
        ON CONFLICT DO NOTHING RETURNING id`;
      if (!made) return false;
      await tx`INSERT INTO identities (account_id, address, display_name, is_default) VALUES (${id}, ${person.email}, ${person.name}, true)`;
      await tx`INSERT INTO account_grants (account_id, user_id, level) VALUES (${id}, ${userId}, 'full')`;
      return true;
    });
    if (added) await this.deps.mailboxChanged?.(id, true);
  }

  async settings(): Promise<DirectorySettings | undefined> {
    const [row] = await this.deps.sql<{ value: DirectorySettings }[]>`SELECT value FROM settings WHERE key = ${DIRECTORY_KEY}`;
    return row?.value;
  }

  /** A connection, over TLS unless the server allows otherwise, not yet signed in. */
  private async connect(s: DirectorySettings): Promise<Client> {
    const tls = { minVersion: 'TLSv1.2' as const, ...(s.caCert ? { ca: [s.caCert] } : {}) };
    const client = new Client({ url: s.url, timeout: 10_000, connectTimeout: 8_000, tlsOptions: tls });
    try {
      if (s.startTls) await client.startTLS(tls);
    } catch (err) {
      await client.unbind().catch(() => {});
      throw new DirectoryUnavailable(describeError(err));
    }
    return client;
  }

  /** Signed in as the service account. */
  private async service(s: DirectorySettings, password?: string): Promise<Client> {
    const client = await this.connect(s);
    try {
      await client.bind(s.bindDn, password ?? this.deps.secrets.open(s.bindSecret, DIRECTORY_KEY));
      return client;
    } catch (err) {
      await client.unbind().catch(() => {});
      throw new DirectoryUnavailable(err instanceof InvalidCredentialsError ? say('The directory refused the service account and its password.') : describeError(err));
    }
  }

  /** Runs `use` with a service connection, closed afterwards whatever happens. */
  private async withService<T>(s: DirectorySettings, use: (client: Client) => Promise<T>, password?: string): Promise<T> {
    const client = await this.service(s, password);
    try {
      return await use(client);
    } catch (err) {
      if (err instanceof DirectoryUnavailable) throw err;
      throw new DirectoryUnavailable(describeError(err));
    } finally {
      await client.unbind().catch(() => {});
    }
  }

  /** Checks the settings work: the service account signs in and the base is there. Throws DirectoryUnavailable if not. */
  async check(s: DirectorySettings, password: string): Promise<void> {
    await this.withService(s, async (client) => {
      await client.search(s.baseDn, { scope: 'base', filter: '(objectClass=*)', attributes: ['dn'], sizeLimit: 1 });
    }, password);
  }

  private attributes(s: DirectorySettings) {
    return [s.emailAttribute, s.nameAttribute, s.idAttribute, 'uid', 'memberOf', 'userAccountControl', 'nsAccountLock', 'pwdAccountLockedTime', ...(s.pictures === 'own' ? [] : PHOTO_ATTRIBUTES)];
  }

  /** One person by a filter; undefined when there is none, or more than one (which would be a guess). */
  private async one(client: Client, s: DirectorySettings, filter: string): Promise<DirectoryPerson | undefined> {
    const { searchEntries } = await client.search(s.baseDn, { scope: 'sub', filter, attributes: this.attributes(s), sizeLimit: 2, explicitBufferAttributes: [...PHOTO_ATTRIBUTES, ...(binary(s.idAttribute) ? [s.idAttribute] : [])] }).catch((err: unknown) => {
      // Two or more found is the directory saying "more than you asked for": not this person, whoever they are.
      if (err instanceof Error && /size ?limit/i.test(err.message)) return { searchEntries: [{}, {}] as Entry[] };
      throw err;
    });
    if (searchEntries.length !== 1) return undefined;
    const entry = searchEntries[0]!;
    const rawId = firstOf(entry[s.idAttribute]);
    const id = rawId === undefined ? '' : Buffer.isBuffer(rawId) ? rawId.toString('base64') : String(rawId);
    if (!id) return undefined;
    return {
      id,
      dn: entry.dn,
      email: textOf(entry[s.emailAttribute]).trim().toLowerCase(),
      name: textOf(entry[s.nameAttribute]).trim(),
      groups: s.groupBaseDn ? await this.groupsOf(client, s, entry) : allOf(entry.memberOf),
      disabled:
        (Number(textOf(entry.userAccountControl)) & 2) === 2 || textOf(entry.nsAccountLock).toLowerCase() === 'true' || textOf(entry.pwdAccountLockedTime) !== '',
      photo: s.pictures === 'own' ? null : photoOf(entry),
    };
  }

  /** Groups that name the person as a member, for directories without memberOf. */
  private async groupsOf(client: Client, s: DirectorySettings, entry: Entry): Promise<string[]> {
    const dn = escapeFilter(entry.dn);
    const uid = textOf(entry.uid);
    const filter = `(|(member=${dn})(uniqueMember=${dn})${uid ? `(memberUid=${escapeFilter(uid)})` : ''})`;
    const { searchEntries } = await client.search(s.groupBaseDn, { scope: 'sub', filter, attributes: ['dn'], sizeLimit: 500 });
    return searchEntries.map((g) => g.dn);
  }

  /** The person what they typed names, or undefined. Throws DirectoryUnavailable when the directory cannot say. */
  async find(login: string, s: DirectorySettings): Promise<DirectoryPerson | undefined> {
    if (!login.trim()) return undefined;
    return this.withService(s, (client) => this.one(client, s, s.userFilter.split('{login}').join(escapeFilter(login.trim()))));
  }

  /** The person with this lasting id, wherever they are now. */
  async findById(id: string, s: DirectorySettings, client?: Client): Promise<DirectoryPerson | undefined> {
    const value = binary(s.idAttribute) ? escapeBytes(Buffer.from(id, 'base64')) : escapeFilter(id);
    const filter = `(${s.idAttribute}=${value})`;
    return client ? this.one(client, s, filter) : this.withService(s, (c) => this.one(c, s, filter));
  }

  /**
   * Whether the password is the person's, by signing in to the directory as them. An empty one is never tried: many
   * directories take an empty password as signing in anonymously, and say yes.
   */
  async passwordIsTheirs(person: Pick<DirectoryPerson, 'dn'>, password: string, s: DirectorySettings): Promise<boolean> {
    if (!password) return false;
    const client = await this.connect(s);
    try {
      await client.bind(person.dn, password);
      return true;
    } catch (err) {
      if (err instanceof InvalidCredentialsError) return false;
      throw new DirectoryUnavailable(describeError(err));
    } finally {
      await client.unbind().catch(() => {});
    }
  }

  /** The role mappings give the person: the first mapping, in order, that names one of their groups. */
  roleFor(person: Pick<DirectoryPerson, 'groups'>, s: DirectorySettings): string | undefined {
    return s.mappings.find((m) => m.roleId && person.groups.some((g) => sameDn(g, m.group)))?.roleId;
  }

  /** The Dakiya groups mappings put the person in. */
  groupsFor(person: Pick<DirectoryPerson, 'groups'>, s: DirectorySettings): string[] {
    return [...new Set(s.mappings.filter((m) => m.groupId && person.groups.some((g) => sameDn(g, m.group))).map((m) => m.groupId!))];
  }

  /**
   * Makes or brings up to date the Dakiya user for someone the directory has. Returns their id, or why there is none:
   * no email in the directory, or a Dakiya user with that email who is not the directory's.
   */
  async provision(person: DirectoryPerson, s: DirectorySettings): Promise<{ userId: string } | { problem: 'no_email' | 'conflict' }> {
    const { sql } = this.deps;
    if (!person.email || !/^[^\s@]+@[^\s@]+$/.test(person.email)) return { problem: 'no_email' };
    const mappedRole = this.roleFor(person, s);
    const [known] = await sql<{ id: string; email: string }[]>`SELECT id, email FROM users WHERE directory_id = ${person.id}`;
    let userId = known?.id;
    if (!userId) {
      const [same] = await sql<{ id: string; built_in: boolean; permissions: Record<string, unknown>; directory_id: string | null }[]>`
        SELECT u.id, r.built_in, r.permissions, u.directory_id FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = ${person.email}`;
      if (same) {
        // Never an administrator's own sign-in, which must keep working without the directory; never one already another entry's.
        if (!s.linkExisting || same.built_in || isAdministrative(completePermissions(same.permissions)) || same.directory_id) return { problem: 'conflict' };
        // Whoever made that user is not known to be this person (anyone may sign up with any address, where that is
        // open): every way in it had ends, and the directory's is the only one from here on.
        const unusable = await hashPassword(randomBytes(32).toString('base64url'));
        await sql.begin(async (tx) => {
          await tx`
            UPDATE users SET directory_id = ${person.id}, password_hash = ${unusable}, google_sub = NULL, google_email = NULL,
              totp_enabled = false, totp_secret_enc = NULL, totp_last_step = -1 WHERE id = ${same.id}`;
          for (const table of ['sessions', 'trusted_browsers', 'passkeys', 'recovery_codes', 'app_passwords', 'agent_tokens', 'password_resets', 'push_subscriptions', 'device_tokens']) {
            await tx`DELETE FROM ${tx(table)} WHERE user_id = ${same.id}`;
          }
        });
        userId = same.id;
      } else {
        // A password nobody knows: the directory's is the only way in.
        const unusable = await hashPassword(randomBytes(32).toString('base64url'));
        const [made] = await sql<{ id: string }[]>`
          INSERT INTO users (email, password_hash, role_id, directory_id, directory_dn)
          VALUES (${person.email}, ${unusable},
            coalesce(${mappedRole ?? s.defaultRoleId ?? null}::uuid, (SELECT id FROM roles WHERE is_default LIMIT 1)),
            ${person.id}, ${person.dn})
          ON CONFLICT DO NOTHING
          RETURNING id`;
        if (!made) return { problem: 'conflict' };
        userId = made.id;
      }
    }
    // A new email from the directory follows, unless another user already has it.
    if (known && known.email !== person.email) {
      const [taken] = await sql`SELECT 1 FROM users WHERE email = ${person.email} AND id <> ${userId}`;
      if (!taken) await sql`UPDATE users SET email = ${person.email} WHERE id = ${userId}`;
    }
    // A role the mappings give is the directory's to set; with none, an administrator's choice stands.
    if (mappedRole && (await sql`SELECT 1 FROM roles WHERE id = ${mappedRole}`).length) await sql`UPDATE users SET role_id = ${mappedRole} WHERE id = ${userId}`;
    await sql`UPDATE users SET directory_dn = ${person.dn} WHERE id = ${userId}`;
    await this.followDisabled(userId, person.disabled);
    await this.syncGroups(userId, person, s);
    await this.followPhoto(userId, person.photo);
    return { userId };
  }

  /**
   * Keeps the directory's picture of them beside any they chose, so taking theirs away shows the directory's at once.
   * Which of the two is shown is the settings' choice, made where pictures are read.
   */
  private async followPhoto(userId: string, photo: string | null): Promise<void> {
    const { sql } = this.deps;
    if (!photo) {
      await sql`DELETE FROM user_photos WHERE user_id = ${userId} AND source = 'directory'`;
      return;
    }
    await sql`
      INSERT INTO user_photos (user_id, source, photo) VALUES (${userId}, 'directory', ${photo})
      ON CONFLICT (user_id, source) DO UPDATE SET photo = EXCLUDED.photo, updated_at = now() WHERE user_photos.photo IS DISTINCT FROM EXCLUDED.photo`;
  }

  /** Disabled, or enabled again, as the directory says; one an administrator disabled stays so. */
  private async followDisabled(userId: string, disabled: boolean): Promise<void> {
    const { sql } = this.deps;
    if (disabled) {
      const changed = await sql`UPDATE users SET disabled = true, disabled_by_directory = true WHERE id = ${userId} AND NOT disabled RETURNING 1`;
      if (changed.length) await sql`DELETE FROM sessions WHERE user_id = ${userId}`;
    } else {
      await sql`UPDATE users SET disabled = false, disabled_by_directory = false WHERE id = ${userId} AND disabled_by_directory`;
    }
  }

  /** Puts the person in the Dakiya groups their directory groups map to, and takes back what the directory gave before. */
  private async syncGroups(userId: string, person: DirectoryPerson, s: DirectorySettings): Promise<void> {
    const { sql } = this.deps;
    const [role] = await sql<{ built_in: boolean; permissions: Record<string, unknown> }[]>`
      SELECT r.built_in, r.permissions FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ${userId}`;
    // Whoever runs Dakiya holds no mail or calendar, so is in no group.
    const runsDakiya = !role || role.built_in || isAdministrative(completePermissions(role.permissions as never));
    const wanted = runsDakiya ? [] : this.groupsFor(person, s);
    const existing = wanted.length ? (await sql<{ id: string }[]>`SELECT id FROM groups WHERE id IN ${sql(wanted)}`).map((g) => g.id) : [];
    const added = existing.length
      ? await sql`INSERT INTO group_members (group_id, user_id, from_directory) SELECT g, ${userId}, true FROM unnest(${existing}::uuid[]) AS g ON CONFLICT DO NOTHING RETURNING 1`
      : [];
    const removed = await sql`
      DELETE FROM group_members WHERE user_id = ${userId} AND from_directory
        AND NOT (group_id = ANY(${existing}::uuid[])) RETURNING 1`;
    if (added.length || removed.length) await applyTeamMerges(sql);
  }

  /** Everyone the people filter finds, read a page at a time; at most 20,000. */
  private async everyone(client: Client, s: DirectorySettings): Promise<Listed[]> {
    const { searchEntries } = await client.search(s.baseDn, {
      scope: 'sub',
      filter: s.peopleFilter || '(mail=*)',
      attributes: [s.idAttribute, s.nameAttribute, s.emailAttribute, 'givenName', 'sn', 'telephoneNumber', 'mobile', 'title', 'company', 'o', 'department', 'ou', ...PHOTO_ATTRIBUTES],
      paged: { pageSize: 500 },
      sizeLimit: 20_000,
      explicitBufferAttributes: [...PHOTO_ATTRIBUTES, ...(binary(s.idAttribute) ? [s.idAttribute] : [])],
    });
    return searchEntries.flatMap((entry) => {
      const rawId = firstOf(entry[s.idAttribute]);
      const id = rawId === undefined ? '' : Buffer.isBuffer(rawId) ? rawId.toString('base64') : String(rawId);
      const email = textOf(entry[s.emailAttribute]).trim().toLowerCase();
      if (!id || !/^[^\s@]+@[^\s@]+$/.test(email)) return [];
      const name = textOf(entry[s.nameAttribute]).trim() || [textOf(entry.givenName), textOf(entry.sn)].filter(Boolean).join(' ');
      const company = textOf(entry.company) || textOf(entry.o);
      const department = textOf(entry.department) || textOf(entry.ou);
      return [{
        id,
        email,
        name: name.slice(0, 200),
        phone: textOf(entry.telephoneNumber).trim().slice(0, 60),
        mobile: textOf(entry.mobile).trim().slice(0, 60),
        title: textOf(entry.title).trim().slice(0, 200),
        company: [company, department].map((x) => x.trim()).filter(Boolean).join(' · ').slice(0, 200),
        photo: photoOf(entry),
      }];
    });
  }

  /**
   * Brings the directory's address book into step: its people added or changed, those gone taken out. Contacts
   * that did not change are left as they were, so phones syncing over CardDAV fetch only what changed. Returns how
   * many it holds; undefined when there is no such book.
   */
  private async syncAddressBook(client: Client, s: DirectorySettings): Promise<number | undefined> {
    const { sql } = this.deps;
    if (!s.addressBookId) return undefined;
    const [book] = await sql<{ id: string }[]>`SELECT id FROM address_books WHERE id = ${s.addressBookId} AND directory`;
    if (!book) return undefined;
    const seen = new Set<string>();
    // One contact per email in a book: the first entry with it.
    const people = (await this.everyone(client, s)).filter((p) => !seen.has(p.email) && (seen.add(p.email), true));
    const ids = people.map((p) => p.id);
    await sql`DELETE FROM contacts WHERE book_id = ${book.id} AND (directory_id IS NULL OR NOT (directory_id = ANY(${ids}::text[])))`;
    for (const p of people) {
      const phones = p.phone ? [p.phone, ...(p.mobile ? [p.mobile] : [])] : p.mobile ? [p.mobile] : [];
      const labels = p.phone ? ['work', ...(p.mobile ? ['cell'] : [])] : p.mobile ? ['cell'] : [];
      const more = phones.slice(1);
      try {
        await sql`
          INSERT INTO contacts (book_id, directory_id, name, email, phone, more_phones, phone_labels, job_title, company, photo)
          VALUES (${book.id}, ${p.id}, ${p.name}, ${p.email}, ${phones[0] ?? ''}, ${sql.json(more)}, ${sql.json(labels)}, ${p.title}, ${p.company}, ${p.photo})
          ON CONFLICT (book_id, directory_id) WHERE directory_id IS NOT NULL DO UPDATE SET
            name = EXCLUDED.name, email = EXCLUDED.email, phone = EXCLUDED.phone, more_phones = EXCLUDED.more_phones,
            phone_labels = EXCLUDED.phone_labels, job_title = EXCLUDED.job_title, company = EXCLUDED.company, photo = EXCLUDED.photo, updated_at = now()
          WHERE (contacts.name, contacts.email, contacts.phone, contacts.more_phones, contacts.phone_labels, contacts.job_title, contacts.company, contacts.photo)
            IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.email, EXCLUDED.phone, EXCLUDED.more_phones, EXCLUDED.phone_labels, EXCLUDED.job_title, EXCLUDED.company, EXCLUDED.photo)`;
      } catch (err) {
        // Two entries trading emails between checks: the other is put right at the next one.
        this.deps.log?.warn({ err: describeError(err) }, 'directory contact could not be kept');
      }
    }
    const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM contacts WHERE book_id = ${book.id}`;
    return count;
  }

  /** The address book alone, brought into step now (after its settings change). */
  async syncAddressBookNow(s: DirectorySettings): Promise<number | undefined> {
    return this.withService(s, (client) => this.syncAddressBook(client, s));
  }

  /**
   * Checks everyone who signs in with the directory against it: gone or disabled there, they are disabled here and
   * signed out; otherwise their email, role and groups follow it. Nothing changes while the directory cannot be reached.
   */
  async syncAll(): Promise<{ checked: number; disabled: number; contacts?: number } | { unavailable: string } | undefined> {
    const s = await this.settings();
    if (!s) return undefined;
    const { sql } = this.deps;
    const people = await sql<{ id: string; directory_id: string; disabled: boolean }[]>`SELECT id, directory_id, disabled FROM users WHERE directory_id IS NOT NULL`;
    let disabled = 0;
    let contacts: number | undefined;
    try {
      await this.withService(s, async (client) => {
        contacts = await this.syncAddressBook(client, s);
        for (const user of people) {
          const person = await this.findById(user.directory_id, s, client);
          if (!person) {
            await this.followDisabled(user.id, true);
          } else {
            const done = await this.provision(person, s);
            if ('problem' in done) this.deps.log?.warn({ userId: user.id, problem: done.problem }, 'directory user could not be brought up to date');
          }
          const [now] = await sql<{ disabled: boolean }[]>`SELECT disabled FROM users WHERE id = ${user.id}`;
          if (now?.disabled && !user.disabled) disabled += 1;
        }
      });
    } catch (err) {
      const why = err instanceof DirectoryUnavailable ? err.message : describeError(err);
      this.deps.log?.warn({ err: why }, 'directory could not be checked');
      return { unavailable: why };
    }
    return { checked: people.length, disabled, ...(contacts !== undefined ? { contacts } : {}) };
  }

  private timer: NodeJS.Timeout | undefined;

  start(intervalSeconds: number): void {
    if (intervalSeconds <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.syncAll().catch(() => {}), intervalSeconds * 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

const dn = z.string().trim().min(3).max(1000).regex(/=/, 'must be a DN, such as ou=people,dc=example,dc=com');
const attribute = z.string().trim().min(1).max(100).regex(/^[A-Za-z][A-Za-z0-9-]*$/, 'must be an attribute name');

/** Administration › Sign-in services › Directory. */
export function directoryRoutes(app: FastifyInstance, deps: { sql: Sql; secrets: SecretBox; config: Pick<Config, 'ALLOW_INSECURE_MAIL'>; directory: Directory }): void {
  const { sql, secrets, directory } = deps;
  const auth = { onRequest: requireUser(sql) };

  const view = async () => {
    const s = await directory.settings();
    const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM users WHERE directory_id IS NOT NULL`;
    if (!s) return { directory: null, addressBook: null, users: count };
    const { bindSecret: _secret, addressBookId, ...shown } = s;
    const [book] = addressBookId
      ? await sql<{ id: string; name: string; contacts: number }[]>`
          SELECT b.id, b.name, (SELECT count(*)::int FROM contacts c WHERE c.book_id = b.id) AS contacts FROM address_books b WHERE b.id = ${addressBookId} AND b.directory`
      : [];
    const [{ mailboxes } = { mailboxes: 0 }] = await sql<{ mailboxes: number }[]>`SELECT count(*)::int AS mailboxes FROM accounts WHERE directory_mailbox`;
    return { directory: { ...shown, peopleFilter: s.peopleFilter ?? '', pictures: s.pictures ?? 'fallback', mailbox: s.mailbox ?? null }, addressBook: book ?? null, users: count, mailboxes };
  };

  app.get('/api/admin/settings/directory', auth, view);

  /** A shared address book of its own, named "Directory" (or "Directory 2"… if that is taken). */
  async function newDirectoryBook(): Promise<string> {
    for (let n = 1; ; n += 1) {
      const name = n === 1 ? 'Directory' : `Directory ${n}`;
      const [made] = await sql<{ id: string }[]>`
        INSERT INTO address_books (name, directory) SELECT ${name}, true WHERE NOT EXISTS (SELECT 1 FROM address_books WHERE lower(name) = ${name.toLowerCase()}) RETURNING id`;
      if (made) return made.id;
    }
  }

  app.put('/api/admin/settings/directory', auth, async (request, reply) => {
    const body = parseBody(
      z.object({
        url: z.string().trim().max(300).regex(/^ldaps?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/?$|^ldaps?:\/\/\[[0-9A-Fa-f:]+\](:\d{1,5})?\/?$/, 'must be ldap://host or ldaps://host, with a port if need be'),
        startTls: z.boolean().default(false),
        bindDn: dn,
        bindPassword: z.string().min(1).max(1000).optional(),
        baseDn: dn,
        userFilter: z.string().trim().min(3).max(1000).refine((f) => f.includes('{login}') && f.startsWith('(') && f.endsWith(')'), 'must be a filter in brackets with {login} where what people type goes'),
        emailAttribute: attribute,
        nameAttribute: attribute,
        idAttribute: attribute,
        groupBaseDn: z.union([dn, z.literal('')]).default(''),
        mappings: z.array(z.object({ group: dn, roleId: z.string().uuid().optional(), groupId: z.string().uuid().optional() })).max(200).default([]),
        defaultRoleId: z.string().uuid().nullable().default(null),
        linkExisting: z.boolean().default(false),
        caCert: z.union([z.string().trim().max(20_000).regex(/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/, 'must be a PEM certificate'), z.literal('')]).default(''),
        /** Keep a shared address book of the directory's people. */
        addressBook: z.boolean().default(false),
        peopleFilter: z.union([z.string().trim().max(1000).refine((f) => f.startsWith('(') && f.endsWith(')'), 'must be a filter in brackets'), z.literal('')]).default(''),
        pictures: z.enum(['locked', 'fallback', 'own']).default('fallback'),
        /** The mail server that uses the directory too, to connect each person's mailbox; null for none. */
        mailbox: z.object({ imap: mailServerSchema, smtp: mailServerSchema, username: z.enum(['email', 'login']) }).nullable().default(null),
      }),
      request.body,
      reply,
    );
    if (!body) return reply;
    if (!deps.config.ALLOW_INSECURE_MAIL && body.url.startsWith('ldap://') && !body.startTls) return fail(reply, 400, 'insecure_connection', 'Use ldaps://, or turn on StartTLS: passwords would otherwise cross the network unencrypted.');
    if (!deps.config.ALLOW_INSECURE_MAIL && body.mailbox && (body.mailbox.imap.security === 'none' || body.mailbox.smtp.security === 'none')) {
      return fail(reply, 400, 'insecure_connection', 'Unencrypted mail connections are turned off on this server.');
    }
    const before = await directory.settings();
    // The kept password goes only to the server and account it was given for: pointed elsewhere, it is asked again.
    const keeps = before && before.url === body.url && before.bindDn === body.bindDn;
    if (body.bindPassword === undefined && !keeps) return fail(reply, 400, 'secret_needed', 'Enter the password of the service account.');
    const password = body.bindPassword ?? secrets.open(before!.bindSecret, DIRECTORY_KEY);
    const roleIds = [...new Set([...body.mappings.map((m) => m.roleId), body.defaultRoleId].filter((x): x is string => Boolean(x)))];
    const found = roleIds.length ? await sql<{ id: string; built_in: boolean; permissions: Record<string, unknown> }[]>`SELECT id, built_in, permissions FROM roles WHERE id IN ${sql(roleIds)}` : [];
    if (found.length !== roleIds.length) return fail(reply, 400, 'invalid_request', 'Role not found.');
    // The directory hands out the roles it maps to, so, as anywhere else, nobody may set it to give more say over Dakiya
    // than their own role has. What it already gave, to the same group and by the same directory, is left to whoever set
    // it: another server, or another way of finding people in it, could say anyone is anyone, and is told what they type.
    const source = (s: Omit<DirectorySettings, 'bindSecret' | 'addressBookId'>) =>
      JSON.stringify([s.url, s.startTls, s.caCert, s.baseDn, s.userFilter, s.idAttribute, s.emailAttribute, s.groupBaseDn, s.mailbox && [s.mailbox.imap, s.mailbox.smtp].map((m) => [m.host, m.port, m.security])]);
    const sameSource = before !== undefined && source(before) === source(body);
    const pair = (m: { group: string; roleId?: string | undefined }) => `${m.group.toLowerCase()}\n${m.roleId}`;
    const had = new Set((before?.mappings ?? []).map(pair));
    const fresh = new Set([...body.mappings.filter((m) => !sameSource || !had.has(pair(m))).map((m) => m.roleId), !sameSource || body.defaultRoleId !== before.defaultRoleId ? body.defaultRoleId : null]);
    const tooMuch = (r: { built_in: boolean; permissions: Record<string, unknown> }) => !coversAdmin(request.user.permissions, r.built_in ? administratorPermissions() : completePermissions(r.permissions));
    // Those who already sign in with the directory hold their roles whatever it maps.
    const holders = sameSource ? [] : await sql<{ built_in: boolean; permissions: Record<string, unknown> }[]>`SELECT DISTINCT r.id, r.built_in, r.permissions FROM users u JOIN roles r ON r.id = u.role_id WHERE u.directory_id IS NOT NULL`;
    if (found.some((r) => fresh.has(r.id) && tooMuch(r)) || holders.some(tooMuch)) return fail(reply, 403, 'beyond_own_role', 'That role would give more say over Dakiya than your own role has.');
    const groupIds = [...new Set(body.mappings.map((m) => m.groupId).filter((x): x is string => Boolean(x)))];
    if (groupIds.length && (await sql`SELECT id FROM groups WHERE id IN ${sql(groupIds)}`).length !== groupIds.length) return fail(reply, 400, 'invalid_request', 'Group not found.');
    // A group gives its mailboxes and calendars: mapping one is for whoever may put people in groups.
    const inGroup = (m: { group: string; groupId?: string | undefined }) => `${m.group.toLowerCase()}\n${m.groupId}`;
    const mapped = new Set((before?.mappings ?? []).filter((m) => m.groupId).map(inGroup));
    if (!allows(request.user.permissions, 'groups', 'edit') && body.mappings.some((m) => m.groupId && (!sameSource || !mapped.has(inGroup(m))))) return fail(reply, 403, 'beyond_own_role', 'That role would give more say over Dakiya than your own role has.');
    const { bindPassword: _p, addressBook, ...rest } = body;
    const settings: DirectorySettings = { ...rest, bindSecret: secrets.seal(password, DIRECTORY_KEY), addressBookId: null };
    try {
      await directory.check(settings, password);
    } catch (err) {
      request.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'directory settings refused');
      return fail(reply, 400, 'directory_failed', 'Dakiya could not sign in to the directory with the service account, or find the base DN. Check the address, the account, its password and the base.');
    }
    // Its address book: kept on (made the first time), or left as an ordinary book anyone given "edit" can change.
    const [kept] = before?.addressBookId ? await sql<{ id: string }[]>`SELECT id FROM address_books WHERE id = ${before.addressBookId} AND directory` : [];
    if (addressBook) {
      settings.addressBookId = kept?.id ?? (await newDirectoryBook());
      if (!kept) await audit(sql, request.user, 'address_book.created', 'Directory');
    } else if (kept) {
      await sql`UPDATE address_books SET directory = false WHERE id = ${kept.id}`;
    }
    await sql`INSERT INTO settings (key, value) VALUES (${DIRECTORY_KEY}, ${sql.json(settings as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    // Only their own pictures: the directory's are let go. Otherwise they come at each sign-in and check.
    if (settings.pictures === 'own') await sql`DELETE FROM user_photos WHERE source = 'directory'`;
    if (settings.addressBookId) {
      await directory.syncAddressBookNow(settings).catch((err: unknown) => request.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'directory address book not filled'));
    }
    await audit(sql, request.user, before ? 'directory.changed' : 'directory.set_up', body.url, { base: body.baseDn, mappings: body.mappings.length, newPassword: body.bindPassword !== undefined, mailbox: body.mailbox?.imap.host ?? null });
    return view();
  });

  app.delete('/api/admin/settings/directory', auth, async (request) => {
    // Its address book stays, as an ordinary one.
    await sql`UPDATE address_books SET directory = false WHERE directory`;
    await sql`DELETE FROM user_photos WHERE source = 'directory'`;
    const removed = await sql`DELETE FROM settings WHERE key = ${DIRECTORY_KEY} RETURNING key`;
    if (removed.length) await audit(sql, request.user, 'directory.removed');
    return view();
  });

  /** What the directory says of someone, and what Dakiya would make of it, without their password and changing nothing. */
  app.post('/api/admin/settings/directory/test', auth, async (request, reply) => {
    const body = parseBody(z.object({ login: z.string().trim().min(1).max(254) }), request.body, reply);
    if (!body) return reply;
    const s = await directory.settings();
    if (!s) return fail(reply, 409, 'directory_off', 'No directory is set up.');
    let person: DirectoryPerson | undefined;
    try {
      person = await directory.find(body.login, s);
    } catch (err) {
      return reply.code(502).send({ error: 'directory_unavailable', message: err instanceof Error ? err.message : String(err) });
    }
    if (!person) return { found: false };
    const roleId = directory.roleFor(person, s) ?? null;
    const groupIds = directory.groupsFor(person, s);
    const [user] = await sql<{ id: string; directory_id: string | null }[]>`SELECT id, directory_id FROM users WHERE directory_id = ${person.id} OR email = ${person.email} ORDER BY (directory_id = ${person.id}) DESC LIMIT 1`;
    return {
      found: true,
      person: { dn: person.dn, email: person.email, name: person.name, groups: person.groups, disabled: person.disabled },
      roleId,
      groupIds,
      user: user ? (user.directory_id === person.id ? 'linked' : 'same_email') : 'new',
    };
  });

  /** Checks everyone who signs in with the directory now, as is done every quarter of an hour. */
  app.post('/api/admin/settings/directory/sync', auth, async (request, reply) => {
    const done = await directory.syncAll();
    if (!done) return fail(reply, 409, 'directory_off', 'No directory is set up.');
    if ('unavailable' in done) return reply.code(502).send({ error: 'directory_unavailable', message: done.unavailable });
    await audit(sql, request.user, 'directory.synced', '', done);
    return done;
  });
}
