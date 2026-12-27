import { Directory, directoryRoutes } from './directory.js';
import { Smime } from './mail/smime.js';
import type { RevocationFetch } from './mail/revocation.js';
import { appReturn } from './app-return.js';
import { GoogleMail, googleMailRoutes } from './accounts/google-mail.js';
import { smimeRoutes } from './mail/smime-routes.js';
import { Gravatars, type GravatarDeps } from './mail/sender-sources.js';
import { readFileSync } from 'node:fs';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { allows, completePermissions, inQuietHours, type HealthResponse, type NotifySettings, type QuietHours } from '@dakiya/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { accountRoutes, verifyLogin, type AccountDeps } from './accounts/routes.js';
import { authRoutes } from './auth.js';
import { asLanguage, translated, tr, trn, type Language } from './i18n.js';
import { signInLimitStore } from './security.js';
import { MailHostRefused, trustedMailHosts, trustMailHosts } from './mail/hosts.js';
import type { MailCredentials, OutgoingMessage } from './mail/backend.js';
import { Invitations, invitationRoutes } from './invitations.js';
import { Reminders } from './reminders.js';
import { audience } from './access.js';
import { backupRoutes } from './backups.js';
import { adminRoutes } from './admin.js';
import { draftRoutes } from './drafts.js';
import { identityRoutes } from './identities.js';
import { recipientRoutes } from './recipients.js';
import { SenderGuard, senderRoutes } from './senders.js';
import { templateRoutes } from './templates.js';
import { Pusher, pushRoutes, type PusherDeps } from './push.js';
import { Firebase, firebaseRoutes } from './firebase.js';
import fastifyStatic from '@fastify/static';
import { resolve } from 'node:path';
import { contactRoutes } from './contacts.js';
import { calendarRoutes } from './calendar.js';
import { Importer, importRoutes } from './imports.js';
import { aiRoutes } from './ai.js';
import { Snoozer } from './mail/snooze.js';
import { AutoResponder, autoReplyRoutes } from './auto-reply.js';
import { RuleEngine, ruleRoutes } from './rules.js';
import type { Config } from './config.js';
import { PasswordsBusy, SecretBox } from './crypto.js';
import type { Sql } from './db.js';
import { ImapSession } from './mail/imap.js';
import { SessionPool } from './mail/pool.js';
import { organizeRoutes } from './mail/organize.js';
import { tagRoutes } from './mail/tags.js';
import { DraftMirror } from './mail/drafts-mirror.js';
import { FollowUps, followUpRoutes } from './mail/follow-ups.js';
import { savedSearchRoutes } from './mail/saved-searches.js';
import { mentionsMailbox, personalRoutes, readerJoins } from './mail/personal.js';
import { contactGroupRoutes } from './contact-groups.js';
import { appPasswordRoutes } from './app-passwords.js';
import { davRoutes } from './dav.js';
import { imageProxyRoutes } from './mail/image-proxy.js';
import { TrashKeeper } from './mail/trash.js';
import { Outbox } from './mail/outbox.js';
import { mailRoutes } from './mail/routes.js';
import { setTeamNotices, teamRoutes } from './mail/team.js';
import { Presence, presenceRoutes } from './mail/presence.js';
import { SiteIcons, type SiteIconsDeps } from './mail/site-icons.js';
import { BimiLogos, type BimiDeps } from './mail/bimi.js';
import { fail, requireUser } from './auth.js';
import { describeError, STALE_HOURS, SyncService, type SyncDeps } from './sync.js';
import { SearchIndex } from './mail/search-index.js';
import { securityHeaders } from './headers.js';
import { LinkKeeper, linkRoutes, linkSettings, protectMessage } from './links.js';
import { mcpRoutes } from './mcp.js';
import { CalendarFeeds } from './calendar-links.js';
import { ContactSync, contactSyncRoutes } from './contact-sync.js';
import { CalendarSync, calendarSyncRoutes } from './calendar-sync.js';
import type { requestPublic } from './mail/hosts.js';
import { mailcowRoutes } from './mailcow.js';
import { MicrosoftRegistration } from './accounts/microsoft-oauth.js';
import { microsoftRoutes, type MicrosoftDeps } from './accounts/microsoft-routes.js';
import { YahooRegistration } from './accounts/yahoo-oauth.js';
import { yahooRoutes } from './accounts/yahoo-routes.js';
import { CredentialStore, type AccountRow } from './credentials.js';
import { EventHub, WatchService, type WatchDeps } from './watch.js';

export const VERSION = '1.0.0';

export interface AppDeps {
  config: Config;
  sql: Sql;
  /** How often an open event stream is pinged and its sign-in checked again; shorter in tests. */
  streamPingMs?: number;
  /** Test seams for the mail server connections. */
  openSession?: SyncDeps['openSession'];
  /** Stands in for sending mail the server sends on its own account (reminders), in tests. */
  send?: (creds: MailCredentials, message: OutgoingMessage) => Promise<Buffer>;
  /** Stands in for the browsers' push services in tests. */
  push?: Pick<PusherDeps, 'vapid' | 'deliver'>;
  /** Stands in for Google's sign-in and Firebase Cloud Messaging, in tests. */
  firebaseFetch?: typeof fetch;
  /** Where S/MIME authorities' revocation answers come from, in place of the public internet. */
  revocationFetch?: RevocationFetch;
  verify?: AccountDeps['verify'];
  openWatch?: WatchDeps['openWatch'];
  /** Stands in for DNS and the web when looking up senders' logos (BIMI), in tests. */
  bimi?: Pick<BimiDeps, 'resolveTxt' | 'fetchLogo'>;
  /** Stands in for the web when looking up organisations' website icons, in tests. */
  siteIcons?: Pick<SiteIconsDeps, 'fetch'>;
  gravatars?: Pick<GravatarDeps, 'fetch'>;
  /** Stand-ins for Microsoft's sign-in service and mail servers. */
  microsoft?: { fetch?: typeof fetch; servers?: MicrosoftDeps['servers'] };
  /** Stands in for Yahoo's sign-in service in tests. */
  yahooFetch?: typeof fetch;
  /** How long after the last save a draft is copied to its mail server; shortened in tests. */
  draftMirrorDelayMs?: number;
  /** Stands in for the AI services, in tests. */
  aiFetch?: typeof fetch;
  /** Stands in for a mailcow server's API, in tests. */
  mailcowFetch?: typeof fetch;
  /** Stands in for address book servers and Google's sign-in, in tests. */
  contactFetch?: typeof fetch;
  /** Stands in for the web, for calendars kept from a link, in tests. */
  calendarFetch?: typeof requestPublic;
}

/** Network failures reaching a mail server, which the person who set up the account can do something about. */
const MAIL_NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'NoConnection', 'ETIMEOUT', 'EAUTH', 'ESOCKET', 'EENVELOPE', 'EMESSAGE']);

/**
 * A request as the log has it, without what its address must not leave there: links that open a file, a message or a
 * new password hold their secret in it, and a search holds its words.
 */
const loggedRequest = (request: { method: string; url: string; ip?: string }) => ({
  method: request.method,
  url: request.url.replace(/\?.*$/s, '?…').replace(/^\/(m|files)\/[^/?]+/, '/$1/…'),
  remoteAddress: request.ip ?? '',
});

export async function buildApp(
  deps: AppDeps,
): Promise<FastifyInstance & { sync: SyncService; watch: WatchService; events: EventHub; pusher: Pusher; outbox: Outbox; drafts: DraftMirror; snoozer: Snoozer; followUps: FollowUps; trash: TrashKeeper; links: LinkKeeper; feeds: CalendarFeeds; contactSync: ContactSync; calendarSync: CalendarSync; importer: Importer; reminders: Reminders; search: SearchIndex | undefined; directory: Directory; routeList: { method: string; url: string }[] }> {
  const { config, sql } = deps;
  trustMailHosts(trustedMailHosts(config.TRUST_MAIL_HOSTS));
  const app: FastifyInstance = Fastify({ logger: { level: config.LOG_LEVEL, serializers: { req: loggedRequest } }, trustProxy: config.TRUST_PROXY });
  // What went wrong inside the server stays in its log: a database or programming error can name tables,
  // columns and paths. What a person can act on goes back to them: a mail server's own answer, or a bad request.
  app.setErrorHandler((err: Error & { statusCode?: number; code?: string; responseText?: string; response?: string; serverResponseCode?: string }, request, reply) => {
    const status = err.statusCode ?? 500;
    if (status < 500) return fail(reply, status, err.code ?? 'invalid_request', err.message);
    if (err instanceof PasswordsBusy) return fail(reply.header('retry-after', '5'), 503, 'busy', 'Something went wrong on the server. Try again; if it keeps happening, tell an administrator.');
    if (err instanceof MailHostRefused || err.responseText !== undefined || err.serverResponseCode !== undefined || (err.code !== undefined && MAIL_NETWORK_CODES.has(err.code))) {
      request.log.warn({ err: describeError(err) }, 'mail server error');
      return fail(reply, 502, 'mail_server', 'The mail server said: {reason}', { reason: describeError(err) });
    }
    request.log.error({ err }, 'request failed');
    return fail(reply, 500, 'internal', 'Something went wrong on the server. Try again; if it keeps happening, tell an administrator.');
  });

  securityHeaders(app, { webDist: config.WEB_DIST && resolve(config.WEB_DIST), https: config.COOKIE_SECURE });
  // A change asked for by another site's page is refused, whatever its cookies: SameSite cookies already keep most
  // such requests out, and this keeps out the rest (an older browser, a sibling subdomain). The Android app and other
  // programs send no Origin, and are let through to their sign-in as before.
  const publicHost = config.PUBLIC_URL ? new URL(config.PUBLIC_URL).host : undefined;
  app.addHook('onRequest', async (request, reply) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;
    const origin = request.headers.origin;
    if (origin === undefined || /^\/(dav|mcp|\.well-known)(\/|$)/.test(request.routeOptions.url ?? '')) return;
    let host: string | undefined;
    try {
      host = new URL(origin).host;
    } catch {
      host = undefined;
    }
    // A default port is left out of an Origin, but may be in the Host header.
    const own = request.host.replace(/:(80|443)$/, '');
    if (host === undefined || (host !== own && host !== publicHost)) {
      return fail(reply, 403, 'cross_site', 'This request came from another site, so it was refused.');
    }
  });
  // Tells password managers and Android that the Dakiya app and this server are one, so a password saved for either fills both.
  app.get('/.well-known/assetlinks.json', async (_request, reply) =>
    reply.header('cache-control', 'public, max-age=3600').send(
      config.ANDROID_APP_FINGERPRINTS.length === 0
        ? []
        : [
            {
              relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
              target: { namespace: 'android_app', package_name: 'email.dakiya.android', sha256_cert_fingerprints: config.ANDROID_APP_FINGERPRINTS },
            },
          ],
    ),
  );

  // Every route as it is added, so the tests can check that each one's permission was decided.
  const routeList: { method: string; url: string }[] = [];
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) routeList.push({ method, url: route.url });
  });
  const secrets = new SecretBox(config.DAKIYA_SECRET_KEY);
  const smime = new Smime({ sql, secrets, ...(deps.revocationFetch ? { revocationFetch: deps.revocationFetch } : {}) });
  const microsoft = new MicrosoftRegistration({
    sql,
    fallback: config.MICROSOFT_CLIENT_ID ? { clientId: config.MICROSOFT_CLIENT_ID, tenant: config.MICROSOFT_TENANT } : undefined,
    fetch: deps.microsoft?.fetch,
  });
  const yahoo = new YahooRegistration({ sql, secrets, publicUrl: config.PUBLIC_URL, allowHttp: config.ALLOW_INSECURE_MAIL, fetch: deps.yahooFetch });
  const googleMail = new GoogleMail({ sql, secrets, config, ...(deps.contactFetch ? { fetch: deps.contactFetch } : {}) });
  const credentials = new CredentialStore({ sql, secrets, microsoft, yahoo, google: googleMail });
  const rules = new RuleEngine({ sql, credentials, log: app.log });
  // Phones running the Dakiya app, woken through the Firebase project an administrator set up.
  const firebase = new Firebase({ sql, secrets, fetch: deps.firebaseFetch });
  const pusher = new Pusher({
    sql,
    log: app.log,
    firebase,
    secrets,
    vapid:
      deps.push?.vapid ??
      (config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY
        ? { publicKey: config.VAPID_PUBLIC_KEY, privateKey: config.VAPID_PRIVATE_KEY, subject: config.VAPID_SUBJECT }
        : undefined),
    ...(deps.push?.deliver ? { deliver: deps.push.deliver } : {}),
  });
  // Made once the mail pool exists, further down; new mail only arrives after that.
  let invitations: Invitations;
  const guard = new SenderGuard({ sql, log: app.log });
  const responder = new AutoResponder({ sql, credentials, log: app.log });
  // Senders' logos (BIMI), looked up after syncs for the senders whose mail proved who sent it.
  const bimi = new BimiLogos({ sql, log: app.log, ...deps.bimi });
  // Their website's icon for those without one, once BIMI has had its say.
  const siteIcons = config.SENDER_SITE_ICONS ? new SiteIcons({ sql, log: app.log, ...deps.siteIcons }) : undefined;
  // Asked only for the senders of people who turned Gravatar on.
  const gravatars = new Gravatars({ sql, log: app.log, ...deps.gravatars });
  const sync = new SyncService({
    sql,
    credentials,
    onNewInboxMail: async (session, accountId, inbox, messages) => {
      // Mail from a blocked sender leaves first: it gets no away reply, no rule and no announcement.
      const blocked = new Set(await guard.blockNew(session, accountId, inbox, messages));
      const wanted = messages.filter((m) => !blocked.has(m.uid));
      // Away replies go out next, while every other new message is still in the inbox for the rules to move.
      // Old mail moved back into the inbox comes as new: nobody is answered, or sent a copy, about it now. Counted from
      // the last sync, so that mail which came while Dakiya was down is still new.
      const [{ since } = { since: null }] = await sql<{ since: Date | null }[]>`SELECT last_sync_at - interval '1 day' AS since FROM accounts WHERE id = ${accountId}`;
      const old = new Set(wanted.filter((m) => since && new Date(m.receivedAt) < since).map((m) => m.uid));
      await responder.onNewMail(session, accountId, inbox.path, wanted.filter((m) => !old.has(m.uid)));
      // Guests' answers to meetings organised from this mailbox are noted before any rule moves them away.
      await invitations.onNewMail(session, accountId, inbox.path, wanted);
      const sorted = await rules.onNewMail(session, accountId, inbox, wanted, old);
      await announce(accountId, inbox.id, wanted.map((m) => m.uid)).catch(() => {});
      return sorted || blocked.size > 0;
    },
    onNewJunkMail: async (session, accountId, junk, messages) => (await guard.rescueNew(session, accountId, junk, messages)).length > 0,
    initialLimit: config.INITIAL_SYNC_LIMIT,
    log: app.log,
    ...(deps.openSession ? { openSession: deps.openSession } : {}),
    onSignInRefused: (accountId) => void tellRefused(accountId).catch(() => {}),
    onStale: (accountId, error) => void tellStale(accountId, error).catch(() => {}),
    onSynced: (accountId) => {
      void bimi.refresh().catch(() => {}).then(() => siteIcons?.refresh()).catch(() => {}).then(() => gravatars.refresh()).catch(() => {});
      // Everyone who has the mailbox sees it refresh.
      void audience(sql, accountId)
        .then((userIds) => userIds.forEach((userId) => events.publish(userId, { type: 'synced', accountId })))
        .catch(() => {});
    },
  });
  const events = new EventHub();
  /** Whether someone is in their quiet hours, when nothing is pushed and nothing should make a sound. */
  async function quietFor(userId: string): Promise<boolean> {
    const [person] = await sql<{ quiet_hours: QuietHours | null; time_zone: string }[]>`SELECT quiet_hours, time_zone FROM users WHERE id = ${userId}`;
    return person ? inQuietHours(person.quiet_hours ?? undefined, new Date(), person.time_zone) : false;
  }
  /** The language a person's apps last said they use, for what is pushed to them. */
  async function languageOf(userId: string): Promise<Language> {
    const [person] = await sql<{ language: string | null }[]>`SELECT language FROM users WHERE id = ${userId}`;
    return asLanguage(person?.language);
  }
  /** Tells the owner's open tabs, browsers and phones about unread mail that has just arrived and is still in the inbox after the rules ran. */
  async function announce(accountId: string, inboxId: string, uids: number[]): Promise<void> {
    if (uids.length === 0) return;
    const [account] = await sql<{ address: string; user_id: string | null }[]>`SELECT address, user_id FROM accounts WHERE id = ${accountId}`;
    // Everyone who has the mailbox is told, in their open tabs and, for browsers and phones that are closed, by push; each of
    // them about what they want to hear of: nothing from an account they silenced or in a conversation they muted, and when
    // they chose so, only mail from their VIPs, mail that mentions them with @ and conversations they follow. In their quiet hours nothing is pushed or should make a sound.
    for (const userId of await audience(sql, accountId)) {
      const [person] = await sql<{ notify_mode: NotifySettings['mode']; quiet_hours: QuietHours | null; time_zone: string; muted_accounts: string[]; language: string | null; permissions: Record<string, unknown>; built_in: boolean }[]>`
        SELECT u.notify_mode, u.quiet_hours, u.time_zone, u.muted_accounts, u.language, r.permissions, r.built_in FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ${userId}`;
      // A role that no longer reads mail hears nothing of it.
      if (!person || !(person.built_in || allows(completePermissions(person.permissions), 'mail', 'view')) || person.notify_mode === 'none' || person.muted_accounts.includes(accountId)) continue;
      const rows = await sql<{ id: string; subject: string; preview: string; received_at: Date; from_addrs: { name?: string; address: string }[]; mentions_me: boolean }[]>`
        SELECT e.id, e.subject, e.preview, e.received_at, e.from_addrs, ${mentionsMailbox(sql)} AS mentions_me FROM emails e
        ${readerJoins(sql, userId)}
        LEFT JOIN followed_threads ft ON ft.user_id = ${userId} AND ft.account_id = e.account_id AND ft.thread_key = coalesce(tm.into_key, sp.key, e.thread_key)
        WHERE e.mailbox_id = ${inboxId} AND e.is_unread AND e.uid IN (SELECT (jsonb_array_elements_text(${sql.json(uids)}))::bigint)
          AND mt.thread_key IS NULL
          ${person.notify_mode === 'chosen' ? sql`AND (vp.value IS NOT NULL OR ft.thread_key IS NOT NULL OR ${mentionsMailbox(sql)})` : sql``}
        ORDER BY e.received_at DESC LIMIT 20`;
      if (rows.length === 0) continue;
      const quiet = inQuietHours(person.quiet_hours ?? undefined, new Date(), person.time_zone);
      // Left empty when there is no sender, for each app to say so in its own words.
      const messages = rows.map((r) => ({ id: r.id, from: r.from_addrs[0]?.name || r.from_addrs[0]?.address || '', subject: r.subject, ...(r.mentions_me ? { mentionsMe: true } : {}) }));
      const [first] = messages;
      const lang = asLanguage(person.language);
      const sender = (r: (typeof rows)[number]) => r.from_addrs[0]?.name || r.from_addrs[0]?.address || tr(lang, 'Unknown sender');
      const news =
        messages.length === 1 && first
          ? { title: rows[0]!.mentions_me ? tr(lang, '{from} mentioned you', { from: sender(rows[0]!) }) : tr(lang, 'New mail from {from}', { from: sender(rows[0]!) }), body: first.subject || tr(lang, '(no subject)') }
          : { title: trn(lang, messages.length, '{n} new message', '{n} new messages'), body: tr(lang, 'From {senders}', { senders: [...new Set(rows.map(sender))].slice(0, 3).join(', ') }) };
      // The sender's picture when it is all from one sender, as Sender pictures says.
      const oneSender = new Set(rows.map((r) => r.from_addrs[0]?.address?.toLowerCase())).size === 1;
      const icon = oneSender && first ? pusher.pictureLink(userId, first.id) : undefined;
      events.publish(userId, { type: 'new_mail', accountId, messages, ...(icon ? { icon } : {}), ...(quiet ? { quiet: true } : {}) });
      if (quiet) continue;
      void pusher.send(userId, {
        ...news,
        kind: 'mail',
        tag: 'dakiya-new-mail',
        ...(first ? { url: messages.length === 1 ? `/?open=${first.id}` : '/' } : {}),
        ...(oneSender && first ? { pictureOf: first.id } : {}),
        phone: {
          kind: 'mail',
          ...news,
          accountId,
          accountAddress: account?.address ?? '',
          messages: rows.map((r) => ({ id: r.id, from: r.from_addrs[0] ?? { address: '' }, subject: r.subject, preview: r.preview, receivedAt: r.received_at.toISOString() })),
        },
      });
    }
  }
  /** Tells whoever has an account, wherever they are, that it has not synced for hours and mail has stopped arriving. */
  async function tellStale(accountId: string, error: string): Promise<void> {
    const [account] = await sql<{ address: string }[]>`SELECT address FROM accounts WHERE id = ${accountId}`;
    if (!account) return;
    for (const userId of await audience(sql, accountId)) {
      const lang = await languageOf(userId);
      const title = tr(lang, '{address} has not synced for {hours} hours', { address: account.address, hours: STALE_HOURS });
      const body = tr(lang, 'No new mail arrives from it until Dakiya can reach its mail server. {reason}', { reason: translated(lang, error) });
      if (!(await quietFor(userId))) void pusher.send(userId, { title, body, kind: 'problem', tag: `stale-${accountId}`, phone: { kind: 'problem', title, body, accountId } });
    }
  }
  /** Tells whoever has an account, wherever they are, that its mail server stopped taking its password. */
  async function tellRefused(accountId: string): Promise<void> {
    const [account] = await sql<{ address: string }[]>`SELECT address FROM accounts WHERE id = ${accountId}`;
    if (!account) return;
    for (const userId of await audience(sql, accountId)) {
      const lang = await languageOf(userId);
      const title = tr(lang, 'Dakiya cannot sign in to {address}', { address: account.address });
      const body = tr(lang, 'Its mail server refused the password, so no new mail arrives. Open Dakiya to enter the new one.');
      if (!(await quietFor(userId))) void pusher.send(userId, { title, body, kind: 'problem', tag: `refused-${accountId}`, phone: { kind: 'problem', title, body, accountId } });
    }
  }
  const watch = new WatchService({
    sql,
    credentials,
    sync,
    log: app.log,
    ...(deps.openWatch ? { openWatch: deps.openWatch } : {}),
  });

  const openSession = deps.openSession ?? ImapSession.open;
  const pool = new SessionPool(async (accountId) => {
    const [account] = await sql<AccountRow[]>`SELECT * FROM accounts WHERE id = ${accountId}`;
    if (!account) throw new Error('Account no longer exists');
    return openSession(await credentials.of(account));
  });

  await app.register(cookie);
  // Limits are opt-in per route (the sign-in endpoints).
  await app.register(rateLimit, { global: false });

  // The web app being served, named by its main script, which is renamed by every build: a page can tell it is old.
  const build = config.WEB_DIST ? /\/assets\/index-[\w-]+\.js/.exec(readFileSync(resolve(config.WEB_DIST, 'index.html'), 'utf8'))?.[0] : undefined;
  app.get('/api/health', async (): Promise<HealthResponse> => ({ status: 'ok', ...(build ? { build } : {}) }));
  // Read by every sign-in, and changed from the console.
  const limits = signInLimitStore(sql);
  const directory = new Directory({
    sql,
    secrets,
    log: app.log,
    mailboxChanged: async (accountId, added) => {
      // Connections made with the old password are closed; the next use signs in afresh.
      if (!added) {
        await watch.unwatch(accountId);
        await pool.drop(accountId);
      }
      credentials.forget(accountId);
      void sync.syncAccount(accountId).catch(() => {});
      watch.watch(accountId);
    },
  });
  authRoutes(app, { sql, config, secrets, limits, credentials, send: deps.send, googleFetch: deps.contactFetch, directory });
  directoryRoutes(app, { sql, secrets, config, directory });
  accountRoutes(app, { sql, config, secrets, credentials, sync, pool, watch, microsoft, yahoo, google: googleMail, ...(deps.verify ? { verify: deps.verify } : {}) });
  // Sign-ins the phone app sends out to the browser come back to it, and it finishes them.
  const appReturns = appReturn(app, { sql, secrets, auth: { onRequest: requireUser(sql) }, limited: { config: { rateLimit: { max: 30, timeWindow: 60_000 } } } });
  yahooRoutes(app, { sql, secrets, credentials, sync, watch, yahoo, verify: deps.verify ?? verifyLogin, appReturn: appReturns });
  googleMailRoutes(app, { sql, secrets, credentials, sync, watch, verify: deps.verify ?? verifyLogin, google: googleMail, appReturn: appReturns });
  microsoftRoutes(app, {
    sql,
    secrets,
    credentials,
    sync,
    watch,
    microsoft,
    verify: deps.verify ?? verifyLogin,
    servers: deps.microsoft?.servers,
  });
  // Each draft also kept in its account's Drafts folder, for other mail apps to see.
  const drafts = new DraftMirror({ sql, pool, log: app.log, ...(deps.draftMirrorDelayMs !== undefined ? { delayMs: deps.draftMirrorDelayMs } : {}) });
  // Files sent as links and protected messages: both need to know the address people reach Dakiya at.
  const linkDeps = { sql, config, secrets, log: app.log };
  const links = new LinkKeeper(linkDeps);
  const outbox = new Outbox({
    sql,
    credentials,
    smime,
    pool,
    sync,
    events,
    log: app.log,
    drafts,
    onSendFailed: (userId, subject, reason, held) =>
      void Promise.all([quietFor(userId), languageOf(userId)])
        .then(([quiet, lang]) => {
          const named = { subject: subject || tr(lang, '(no subject)') };
          const title = held ? tr(lang, '"{subject}" was held back', named) : tr(lang, '"{subject}" could not be sent', named);
          const body = tr(lang, 'It is back in Drafts. {reason}', { reason: translated(lang, reason) });
          if (!quiet) void pusher.send(userId, { title, body, kind: 'problem', url: '/', phone: { kind: 'problem', title, body } });
        })
        .catch(() => {}),
    ...(linkSettings(config).protect
      ? {
          protect: async (userId: string, message: Parameters<typeof protectMessage>[2]) => protectMessage(linkDeps, userId, message),
          unprotect: async (id: string) => void (await sql`DELETE FROM protected_messages WHERE id = ${id}`),
        }
      : {}),
  });
  const snoozer = new Snoozer({ sql, events });
  const followUps = new FollowUps({ sql, events });
  const trash = new TrashKeeper({ sql, pool, log: app.log });
  followUpRoutes(app, { sql, followUps });
  savedSearchRoutes(app, { sql });
  contactGroupRoutes(app, { sql });
  appPasswordRoutes(app, { sql });
  davRoutes(app, { sql, limits });
  imageProxyRoutes(app, { sql });
  const reminders = new Reminders({
    sql,
    secrets,
    credentials,
    log: app.log,
    ...(deps.send ? { send: deps.send } : {}),
    notify: async (userId, reminder) => {
      if (await quietFor(userId)) return 0;
      const title = reminder.title || tr(await languageOf(userId), '(no title)');
      const body = reminder.location ? `${reminder.when} · ${reminder.location}` : reminder.when;
      return pusher.send(userId, { title, body, kind: 'reminder', tag: `reminder-${reminder.eventId}`, url: '/calendar', phone: { kind: 'reminder', title, body, eventId: reminder.eventId } });
    },
  });
  invitations = new Invitations({ sql, pool, outbox, log: app.log });
  const search = config.SEARCH_INDEX
    ? new SearchIndex({ path: config.SEARCH_INDEX, secret: config.DAKIYA_SECRET_KEY, sql, credentials, smime, log: app.log, ...(deps.openSession ? { openSession: deps.openSession } : {}) })
    : undefined;
  // Someone's own keys added or taken away: their encrypted mail is opened again for searching.
  if (search) smime.onKeysChanged((userId) => void search.keysChanged(userId).catch(() => {}));
  // A team's merge reaches everyone who has the mailbox at once.
  setTeamNotices({
    changed: (accountId) => {
      void audience(sql, accountId).then((people) => {
        for (const userId of people) events.publish(userId, { type: 'team', accountId });
      });
    },
  });
  mailRoutes(app, { sql, credentials, pool, sync, events, outbox, search, smime });
  smimeRoutes(app, { sql, smime });
  teamRoutes(app, { sql });
  // Who else has a team conversation open, held in memory and forgotten soon after they stop saying so.
  const presence = new Presence({ sql, events });
  presence.start();
  presenceRoutes(app, { sql, presence });
  personalRoutes(app, { sql });
  linkRoutes(app, linkDeps);
  mcpRoutes(app, { sql, config, version: VERSION });
  mailcowRoutes(app, { sql, secrets, config, ...(deps.mailcowFetch ? { fetch: deps.mailcowFetch } : {}) });
  organizeRoutes(app, { sql, pool, sync, events });
  tagRoutes(app, { sql, pool, events });
  draftRoutes(app, { sql, events, outbox, mirror: drafts });
  identityRoutes(app, { sql, credentials, log: app.log });
  recipientRoutes(app, { sql });
  senderRoutes(app, { sql });
  templateRoutes(app, { sql });
  const contactSync = new ContactSync({ sql, secrets, config, log: app.log, events, microsoft, credentials, ...(deps.contactFetch ? { fetch: deps.contactFetch } : {}) });
  contactRoutes(app, { sql, onSyncedChange: (userId) => contactSync.later(userId) });
  const calendarSync = new CalendarSync({ sql, secrets, config, contacts: contactSync, microsoft, credentials, events, log: app.log, ...(deps.contactFetch ? { fetch: deps.contactFetch } : {}) });
  const { googleGrant } = calendarSyncRoutes(app, { sql, secrets, config, contacts: contactSync, microsoft, sync: calendarSync, onMicrosoftAllowed: (userId) => contactSync.relink(userId), ...(deps.contactFetch ? { fetch: deps.contactFetch } : {}) });
  contactSyncRoutes(app, { sql, secrets, config, microsoft, sync: contactSync, appReturn: appReturns, calendarGrant: googleGrant, onMicrosoftAllowed: (userId) => calendarSync.relink(userId), ...(deps.contactFetch ? { fetch: deps.contactFetch } : {}) });
  const feeds = new CalendarFeeds({ sql, log: app.log, ...(deps.calendarFetch ? { fetch: deps.calendarFetch } : {}) });
  calendarRoutes(app, {
    sql, outbox, feeds, onChange: (userId) => calendarSync.later(userId),
    respondThere: (calendarId, href, response, sendResponse) => calendarSync.respond(calendarId, href, response, sendResponse),
    filesThere: calendarSync.files,
  });
  invitationRoutes(app, { sql, pool, outbox });
  const importer = new Importer({
    sql,
    sync,
    log: app.log,
    ...(config.IMPORT_DIR ? { dir: config.IMPORT_DIR } : {}),
    open: async (accountId) => {
      const [account] = await sql<AccountRow[]>`SELECT * FROM accounts WHERE id = ${accountId}`;
      if (!account) throw new Error('Account no longer exists');
      return openSession(await credentials.of(account));
    },
  });
  importRoutes(app, { sql, importer, maxBytes: config.IMPORT_MAX_MB * 1024 * 1024 });
  aiRoutes(app, { sql, pool, secrets, search, ...(deps.aiFetch ? { fetch: deps.aiFetch } : {}) });
  pushRoutes(app, { sql, pusher, firebase });
  firebaseRoutes(app, {
    sql,
    secrets,
    firebase,
    test: (userId) => pusher.send(userId, { kind: 'test', title: 'Dakiya notifications work', body: 'New mail, reminders and problems will show up here.' }),
  });
  backupRoutes(app, { sql, config });
  adminRoutes(app, { sql, config, secrets, credentials, pool, watch, limits });

  // The built web app, when this process is to serve it too. Anything that is not a file or an API call is the app itself.
  if (config.WEB_DIST) {
    await app.register(fastifyStatic, { root: resolve(config.WEB_DIST), wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (request.method !== 'GET' || request.url.startsWith('/api/')) return fail(reply, 404, 'not_found', 'Not found.');
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    });
  }
  ruleRoutes(app, { sql, pool, sync, engine: rules });
  autoReplyRoutes(app, { sql });

  /** A long-lived stream that tells the browser when to refetch, so new mail shows without polling. */
  const streams = new Set<() => void>();
  // How often an open event stream is pinged, and its sign-in checked again.
  const STREAM_PING_MS = deps.streamPingMs ?? 25_000;
  app.get('/api/events', { onRequest: requireUser(sql) }, (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // Tells nginx-style proxies not to hold events back.
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    const unsubscribe = events.subscribe(request.user.id, (event) => res.write(`data: ${JSON.stringify(event)}\n\n`));
    // A stream outlives the request that opened it: once its sign-in ends (signed out, out everywhere, a new
    // password, disabled), it ends too, at the next ping, rather than going on telling what arrives.
    const session = request.sessionHash;
    const userId = request.user.id;
    const ping = setInterval(() => {
      void (async () => {
        const [live] = session
          ? await sql`SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ${session} AND s.user_id = ${userId} AND s.expires_at > now() AND NOT u.disabled`
          : [];
        if (live) res.write(': ping\n\n');
        else end();
      })().catch(() => res.write(': ping\n\n'));
    }, STREAM_PING_MS);
    const end = () => {
      clearInterval(ping);
      unsubscribe();
      streams.delete(end);
      res.end();
    };
    streams.add(end);
    request.raw.on('close', end);
  });
  // Open streams would otherwise keep the server from shutting down.
  app.addHook('preClose', async () => {
    for (const end of [...streams]) end();
  });

  app.addHook('onClose', async () => {
    presence.stop();
    await outbox.stop();
    await drafts.stop();
    snoozer.stop();
    followUps.stop();
    trash.stop();
    links.stop();
    await feeds.stop();
    await contactSync.stop();
    await calendarSync.stop();
    await reminders.stop();
    pusher.stop();
    await watch.stop();
    await sync.stop();
    await search?.stop();
    await pool.closeAll();
  });
  return Object.assign(app, { sync, watch, events, pusher, outbox, drafts, snoozer, followUps, trash, links, feeds, contactSync, calendarSync, importer, reminders, search, directory, routeList });
}
