import type { MailcowAlias, MailcowQuarantineItem, MailcowSettings } from '@dakiya/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { audit } from './audit.js';
import { fail, parseBody, requireUser } from './auth.js';
import type { Config } from './config.js';
import type { SecretBox } from './crypto.js';
import type { Sql } from './db.js';
import { MailHostRefused, mailServerAddress } from './mail/hosts.js';
import { reaches } from './access.js';
import type { AccessLevel } from '@dakiya/shared';
import { filled, say } from './said.js';

/**
 * Dakiya and a mailcow server it is used with: mail held in mailcow's quarantine, to look at and let through or
 * delete, and temporary addresses (mailcow's "time-limited aliases") that deliver to a mailbox until they expire,
 * for giving out where a real address would be kept. An administrator gives Dakiya mailcow's address and an API key
 * that may read and write; people then reach only what belongs to the mailboxes they have.
 */

interface Stored {
  url: string;
  /** Sealed with the server's secret key. */
  key: string;
  keyHint: string;
}

/** How long a temporary address may be asked to last, in hours: an hour to a year. */
const VALIDITY = { min: 1, max: 24 * 365 };

export interface MailcowDeps {
  sql: Sql;
  secrets: SecretBox;
  config: Pick<Config, 'ALLOW_INSECURE_MAIL'>;
  /** Stands in for mailcow in tests. */
  fetch?: typeof fetch;
}

class MailcowError extends Error {}

/**
 * Whether two host names are the same server: the same name. Not one that leads to the same address: whoever owns a
 * name decides where it leads, so an account checked against their own server could be pointed at mailcow afterwards.
 */
function sameServer(a: string, b: string): boolean {
  const name = (host: string) => host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  return name(a) === name(b);
}

export function mailcowRoutes(app: FastifyInstance, deps: MailcowDeps): void {
  const { sql, secrets, config } = deps;
  const doFetch = deps.fetch ?? fetch;
  const auth = { onRequest: requireUser(sql) };

  async function stored(): Promise<Stored | undefined> {
    const [row] = await sql<{ value: Stored }[]>`SELECT value FROM settings WHERE key = 'mailcow'`;
    return row?.value;
  }
  const toSettings = (value: Stored | undefined): MailcowSettings => (value ? { url: value.url, keySet: true, keyHint: value.keyHint } : { url: null, keySet: false });

  /** mailcow's address must be one Dakiya may reach, as for mail servers: the public internet, or a host listed as trusted. */
  async function checkedUrl(raw: string): Promise<string> {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && !(config.ALLOW_INSECURE_MAIL && url.protocol === 'http:')) throw new MailcowError(say('mailcow is reached over https.'));
    await mailServerAddress(url.hostname);
    return url.origin + url.pathname.replace(/\/+$/, '');
  }

  /** Calls mailcow's API. Throws with what mailcow said when it refuses. */
  async function call<T>(settings: { url: string; key: string }, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const base = await checkedUrl(settings.url);
    let response: Response;
    try {
      response = await doFetch(`${base}/api/v1/${path}`, {
        method,
        signal: AbortSignal.timeout(15_000),
        headers: { 'x-api-key': settings.key, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
      });
    } catch (err) {
      throw new MailcowError(filled(say('mailcow could not be reached: {reason}.'), { reason: err instanceof Error ? err.message : 'no answer' }));
    }
    const data = (await response.json().catch(() => null)) as T | { type?: string; msg?: unknown } | null;
    if (response.status === 401 || response.status === 403) throw new MailcowError(say('mailcow refused the API key. It must be a read-write key, and Dakiya\'s address allowed to use it.'));
    if (!response.ok) throw new MailcowError(filled(say('mailcow answered {status}.'), { status: response.status }));
    // mailcow says how a change went in a list of {type, msg}; an error among them is its refusal.
    const outcomes = Array.isArray(data) ? data : [data];
    const refused = outcomes.find((o) => ['error', 'danger'].includes(String((o as { type?: string } | null)?.type)));
    if (refused) throw new MailcowError(`mailcow said: ${JSON.stringify((refused as { msg?: unknown }).msg ?? 'it could not be done')}`.slice(0, 300));
    return data as T;
  }

  async function settingsOrFail(reply: FastifyReply): Promise<{ url: string; key: string } | undefined> {
    const value = await stored();
    if (!value) {
      await fail(reply, 404, 'mailcow_off', 'This Dakiya is not connected to a mailcow server.');
      return undefined;
    }
    return { url: value.url, key: secrets.open(value.key, 'mailcow') };
  }

  const answer = (reply: FastifyReply, err: unknown) => {
    if (err instanceof MailcowError || err instanceof MailHostRefused) return fail(reply, 502, 'mailcow_failed', err.message);
    throw err;
  };

  // ---- Set up by an administrator ----

  const settingsBody = z.object({ url: z.string().trim().url().max(300), apiKey: z.string().trim().min(10).max(200).optional() });

  app.get('/api/admin/settings/mailcow', auth, async () => toSettings(await stored()));

  app.put('/api/admin/settings/mailcow', auth, async (request, reply) => {
    const body = parseBody(settingsBody, request.body, reply);
    if (!body) return reply;
    const before = await stored();
    let key: string | undefined;
    let url: string;
    try {
      url = await checkedUrl(body.url);
      // The kept key goes only to the server it was given for: pointed elsewhere, it is asked for again.
      key = body.apiKey ?? (before && new URL(before.url).origin === new URL(url).origin ? secrets.open(before.key, 'mailcow') : undefined);
      if (!key) return fail(reply, 400, 'key_needed', 'Enter mailcow\'s API key.');
      // Saved only once mailcow answers to the key.
      await call({ url, key }, 'GET', 'get/status/version');
    } catch (err) {
      return answer(reply, err);
    }
    const value: Stored = { url, key: secrets.seal(key, 'mailcow'), keyHint: key.slice(-4) };
    await sql`INSERT INTO settings (key, value) VALUES ('mailcow', ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await audit(sql, request.user, before ? 'mailcow.changed' : 'mailcow.connected', url, { newKey: body.apiKey !== undefined });
    return toSettings(value);
  });

  app.delete('/api/admin/settings/mailcow', auth, async (request) => {
    const removed = await sql`DELETE FROM settings WHERE key = 'mailcow' RETURNING key`;
    if (removed.length > 0) await audit(sql, request.user, 'mailcow.disconnected');
    return toSettings(undefined);
  });

  // ---- Used by everyone, for their own mailboxes ----

  /**
   * The mailcow mailboxes of the accounts a user has at a level, with the account each is. Only what mailcow itself
   * checked counts: an account's address and its sending addresses are whatever was typed, and anyone could type a
   * colleague's, so a person's own account counts as the mailbox it signs in to, when it signs in to mailcow's own
   * server, by its own name, with a mailbox address and a password mailcow still takes. An organisation's mailbox was connected by an administrator, who is trusted with it.
   */
  async function mailboxes(userId: string, level: AccessLevel, settings: { url: string }): Promise<Map<string, string>> {
    const rows = await sql<{ id: string; user_id: string | null; address: string; username: string | null; imap_host: string | null; auth_type: string; auth_failed: boolean }[]>`
      SELECT a.id, a.user_id, a.address, a.username, a.imap_host, a.auth_type, a.auth_failed FROM accounts a WHERE ${reaches(sql, userId, level)}`;
    const host = new URL(settings.url).hostname;
    const found = new Map<string, string>();
    for (const row of rows) {
      if (row.user_id === null) {
        found.set(row.address.toLowerCase(), row.id);
        continue;
      }
      const login = (row.username ?? '').trim().toLowerCase();
      if (/^[^\s@]+@[^\s@]+$/.test(login) && row.imap_host && row.auth_type === 'password' && !row.auth_failed && sameServer(row.imap_host, host)) found.set(login, row.id);
    }
    return found;
  }

  /** The addresses mail for those mailboxes arrives at: each mailbox, and mailcow's aliases that deliver to it. */
  async function addressesOf(settings: { url: string; key: string }, boxes: Map<string, string>): Promise<Map<string, string>> {
    const found = new Map(boxes);
    if (boxes.size === 0) return found;
    const all = await call<{ address?: string; goto?: string; active?: number | string }[] | Record<string, never>>(settings, 'GET', 'get/alias/all');
    for (const alias of Array.isArray(all) ? all : []) {
      if (!alias.address || String(alias.active ?? '1') === '0') continue;
      const to = String(alias.goto ?? '').toLowerCase().split(',').map((t) => t.trim());
      // An alias delivering to more than one mailbox is shared: shown to none of them alone.
      const owners = [...new Set(to.flatMap((t) => (boxes.has(t) ? [boxes.get(t)!] : [])))];
      if (owners.length === 1 && to.length === 1) found.set(alias.address.toLowerCase(), owners[0]!);
    }
    return found;
  }

  app.get('/api/mailcow', auth, async () => ({ available: Boolean(await stored()) }));

  interface RawItem {
    id: number | string;
    subject?: string;
    sender?: string;
    rcpt?: string;
    score?: number | string;
    virus_flag?: number | string;
    created?: number | string;
    action?: string;
  }
  const toItem = (raw: RawItem, accountId: string): MailcowQuarantineItem => ({
    id: String(raw.id),
    accountId,
    subject: raw.subject ?? '',
    sender: raw.sender ?? '',
    recipient: raw.rcpt ?? '',
    ...(raw.score !== undefined && raw.score !== null && raw.score !== '' ? { score: Number(raw.score) } : {}),
    virus: Number(raw.virus_flag ?? 0) === 1,
    at: new Date(Number(raw.created ?? 0) * 1000).toISOString(),
  });
  const quarantine = async (settings: { url: string; key: string }) => {
    const all = await call<RawItem[] | Record<string, never>>(settings, 'GET', 'get/quarantine/all');
    return Array.isArray(all) ? all : [];
  };

  /** Mail mailcow is holding back for the user's mailboxes, newest first. */
  app.get('/api/mailcow/quarantine', auth, async (request, reply) => {
    const settings = await settingsOrFail(reply);
    if (!settings) return reply;
    try {
      const mine = await addressesOf(settings, await mailboxes(request.user.id, 'read', settings));
      const items = (await quarantine(settings)).flatMap((raw) => {
        const accountId = mine.get((raw.rcpt ?? '').toLowerCase());
        return accountId ? [toItem(raw, accountId)] : [];
      });
      items.sort((a, b) => b.at.localeCompare(a.at));
      return { items };
    } catch (err) {
      return answer(reply, err);
    }
  });

  /** Lets one held message through to its mailbox, or with `DELETE` deletes it. Either needs the right to send from that mailbox. */
  const actOn = async (userId: string, id: string, reply: FastifyReply, what: 'release' | 'delete') => {
    const settings = await settingsOrFail(reply);
    if (!settings) return reply;
    try {
      const mine = await addressesOf(settings, await mailboxes(userId, 'send', settings));
      const item = (await quarantine(settings)).find((raw) => String(raw.id) === id);
      if (!item || !mine.has((item.rcpt ?? '').toLowerCase())) return fail(reply, 404, 'not_found', 'That message is not held for a mailbox you look after.');
      if (what === 'release') await call(settings, 'POST', 'edit/qitem', { items: [id], attr: { action: 'release' } });
      else await call(settings, 'POST', 'delete/qitem', [id]);
      return reply.code(204).send();
    } catch (err) {
      return answer(reply, err);
    }
  };
  app.post<{ Params: { id: string } }>('/api/mailcow/quarantine/:id/release', auth, async (request, reply) => actOn(request.user.id, request.params.id, reply, 'release'));
  app.delete<{ Params: { id: string } }>('/api/mailcow/quarantine/:id', auth, async (request, reply) => actOn(request.user.id, request.params.id, reply, 'delete'));

  /** A mailbox the user manages, by account id, as mailcow knows it (see `mailboxes`). */
  async function managedMailbox(userId: string, accountId: string): Promise<string | undefined> {
    if (!z.string().uuid().safeParse(accountId).success) return undefined;
    const value = await stored();
    if (!value) return undefined;
    for (const [mailbox, id] of await mailboxes(userId, 'full', value)) if (id === accountId) return mailbox;
    return undefined;
  }

  interface RawAlias {
    address: string;
    goto?: string;
    validity?: number | string;
    created?: string;
    description?: string;
  }
  const toAlias = (raw: RawAlias): MailcowAlias => ({
    address: raw.address,
    ...(raw.description ? { description: raw.description } : {}),
    expiresAt: new Date(Number(raw.validity ?? 0) * 1000).toISOString(),
  });

  app.get<{ Querystring: { accountId?: string } }>('/api/mailcow/aliases', auth, async (request, reply) => {
    const mailbox = await managedMailbox(request.user.id, request.query.accountId ?? '');
    if (!mailbox) return fail(reply, 404, 'not_found', 'Account not found among those you manage.');
    const settings = await settingsOrFail(reply);
    if (!settings) return reply;
    try {
      const list = await call<RawAlias[] | Record<string, never>>(settings, 'GET', `get/time_limited_aliases/${encodeURIComponent(mailbox)}`);
      return { aliases: (Array.isArray(list) ? list : []).map(toAlias).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt)) };
    } catch (err) {
      return answer(reply, err);
    }
  });

  /** Makes a temporary address that delivers to the mailbox until it expires. mailcow chooses the address. */
  app.post('/api/mailcow/aliases', auth, async (request, reply) => {
    const body = parseBody(
      z.object({ accountId: z.string().uuid(), hours: z.number().int().min(VALIDITY.min).max(VALIDITY.max), description: z.string().trim().max(100).default('') }),
      request.body,
      reply,
    );
    if (!body) return reply;
    const mailbox = await managedMailbox(request.user.id, body.accountId);
    if (!mailbox) return fail(reply, 404, 'not_found', 'Account not found among those you manage.');
    const settings = await settingsOrFail(reply);
    if (!settings) return reply;
    try {
      await call(settings, 'POST', 'add/time_limited_alias', {
        username: mailbox,
        domain: mailbox.slice(mailbox.lastIndexOf('@') + 1),
        validity: body.hours,
        description: body.description || 'Made in Dakiya',
      });
      const list = await call<RawAlias[] | Record<string, never>>(settings, 'GET', `get/time_limited_aliases/${encodeURIComponent(mailbox)}`);
      return reply.code(201).send({ aliases: (Array.isArray(list) ? list : []).map(toAlias).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt)) });
    } catch (err) {
      return answer(reply, err);
    }
  });

  /** Ends a temporary address now. It must be one of the mailbox's own. */
  app.delete('/api/mailcow/aliases', auth, async (request, reply) => {
    const body = parseBody(z.object({ accountId: z.string().uuid(), address: z.string().trim().toLowerCase().email() }), request.body, reply);
    if (!body) return reply;
    const mailbox = await managedMailbox(request.user.id, body.accountId);
    if (!mailbox) return fail(reply, 404, 'not_found', 'Account not found among those you manage.');
    const settings = await settingsOrFail(reply);
    if (!settings) return reply;
    try {
      const list = await call<RawAlias[] | Record<string, never>>(settings, 'GET', `get/time_limited_aliases/${encodeURIComponent(mailbox)}`);
      if (!(Array.isArray(list) ? list : []).some((a) => a.address.toLowerCase() === body.address)) return fail(reply, 404, 'not_found', 'That is not one of this mailbox\'s temporary addresses.');
      await call(settings, 'POST', 'delete/time_limited_alias', [body.address]);
      return reply.code(204).send();
    } catch (err) {
      return answer(reply, err);
    }
  });
}
