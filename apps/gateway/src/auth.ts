import { administratorPermissions, allows, completePermissions, isAdministrative, PERMISSION_AREAS, type ApiError, type NotifySettings, type QuietHours, type User } from '@dakiya/shared';
import { audit } from './audit.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Config } from './config.js';
import { hashPassword, hashToken, newToken, verifyPassword, type SecretBox } from './crypto.js';
import { newRecoveryCode, newTotpSecret, normalizeRecoveryCode, totpUri, verifyTotp } from './totp.js';
import { validPhoto } from './contacts.js';
import type { Sql } from './db.js';
import { requirementFor } from './permissions.js';
import { loadActivity, lockedOut, origin, securityEvent, type signInLimitStore, UnknownNames } from './security.js';
import { canSendSystemMail, sendSystemMail } from './system-mail.js';
import { DirectoryUnavailable, type Directory, type DirectoryPerson, type DirectorySettings } from './directory.js';
import { passkeyRoutes } from './passkeys.js';
import { googleClient, googleSignInRoutes } from './google-sign-in.js';
import type { CredentialStore } from './credentials.js';
import type { MailCredentials, OutgoingMessage } from './mail/backend.js';
import { describeError } from './sync.js';
import { filled, isSaid, say } from './said.js';
import { legacyChoice, normalizeSources } from './mail/sender-sources.js';
import { asLanguage, tr } from './i18n.js';

const COOKIE = 'dk_session';
/**
 * A browser may hold a few sign-ins at once (an administrator's and their mail, say), each a token in the one cookie,
 * joined by dots. Each request says which it is for: the `x-dakiya-as` header, or `as` in the address for pictures,
 * files and live updates; else the first sign-in allowed to do what is asked.
 */
const MAX_SIGN_INS = 4;
const AS_HEADER = 'x-dakiya-as';
const tokensOf = (request: FastifyRequest): string[] => (request.cookies[COOKIE] ?? '').split('.').filter(Boolean).slice(0, MAX_SIGN_INS);
/** Which signed-in user a request asks for, if it says. */
function askedFor(request: FastifyRequest): string | undefined {
  const header = request.headers[AS_HEADER];
  const query = (request.query as { as?: unknown } | undefined)?.as;
  const asked = typeof header === 'string' ? header : typeof query === 'string' ? query : undefined;
  return asked && /^[0-9a-f-]{36}$/i.test(asked) ? asked : undefined;
}
/** A browser trusted after a two-step code, which then skips the code (never the password) for a while. */
const TRUSTED_COOKIE = 'dk_trusted';
const TRUSTED_DAYS = 30;

/** Forgets every browser a user trusted: after anything that changes how they sign in. */
export async function forgetTrustedBrowsers(sql: Sql, userId: string): Promise<void> {
  await sql`DELETE FROM trusted_browsers WHERE user_id = ${userId}`;
}
/**
 * Adding a way to sign in, or to reach one's things, that a new password would not end. Not open to someone still on a
 * password handed over by someone else, who may not be the one it was meant for.
 */
const addsWayIn = (method: string, route: string) => method === 'POST' && /^\/api\/auth\/(passkeys|app-passwords|agents|google\/link)(\/|$)/.test(route);
const SESSION_DAYS = 30;
/** A sign-in not kept: gone when the browser closes, and on the server after a day whatever the browser does. */
const SHORT_SESSION_MS = 86_400_000;
/** How stale a session's "last used" may get before a request refreshes it; saves a write on every request. */
const SEEN_EVERY_MINUTES = 5;

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by `requireUser`. */
    user: User;
    /** The hash of the sign-in the request was made with, of those this browser holds. Set by `requireUser`. */
    sessionHash?: string;
  }
}

const credentials = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(10, say('Choose a password of at least 10 characters.')).max(200),
});

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  /** Set for someone who signs in with the organisation's directory, which keeps their password. */
  directory_id: string | null;
  disabled: boolean;
  role_id: string;
  role_name: string;
  role_built_in: boolean;
  role_permissions: Record<string, unknown>;
  must_change_password: boolean;
  needs_split: boolean;
  passkey_count: number;
  two_step_policy: unknown;
  totp_enabled: boolean;
  email_reminders: boolean;
  notify_mode: NotifySettings['mode'];
  quiet_hours: QuietHours | null;
  muted_accounts: string[];
  reply_name: string | null;
  /** Their main account, while they may still send from it. */
  main_account_id: string | null;
  brand_logos: boolean;
  picture_order: 'contact' | 'logo';
  picture_sources: unknown;
  language: string | null;
  brandfetch_ready: boolean;
  google_email: string | null;
  smime_off: boolean;
  photo_at: Date | null;
  photo_locked: boolean;
  photo_fallback: boolean;
}

/** Their directory sets their picture, which they cannot change: SQL over `users u`. */
const PHOTO_LOCKED = `(u.directory_id IS NOT NULL AND (SELECT value->>'pictures' FROM settings WHERE key = 'directory') = 'locked')`;
/** The picture shown for `users u`: their own unless the directory's is locked, else the directory's (kept only while used). */
const SHOWN_PHOTO = `SELECT p.photo, p.updated_at FROM user_photos p WHERE p.user_id = u.id AND (p.source = 'directory' OR NOT ${PHOTO_LOCKED})
  ORDER BY (p.source = 'own') DESC LIMIT 1`;

/** The columns `toUser` needs, for a query that joins `users u` to `roles r`. */
const USER_COLUMNS = `u.id, u.email, u.disabled, u.role_id, r.name AS role_name, r.built_in AS role_built_in, r.permissions AS role_permissions,
  u.totp_enabled, u.email_reminders, u.notify_mode, u.quiet_hours, u.muted_accounts, u.reply_name, u.must_change_password, u.brand_logos, u.picture_order, u.picture_sources, u.language, u.google_email, u.smime_off, u.directory_id, (r.built_in AND EXISTS (SELECT 1 FROM account_access x WHERE x.user_id = u.id)) AS needs_split,
  (SELECT count(*)::int FROM passkeys p WHERE p.user_id = u.id) AS passkey_count,
  (SELECT value FROM settings WHERE key = 'require_two_step') AS two_step_policy,
  EXISTS (SELECT 1 FROM settings WHERE key = 'brandfetch') AS brandfetch_ready,
  (SELECT shown.updated_at FROM (${SHOWN_PHOTO}) shown) AS photo_at, ${PHOTO_LOCKED} AS photo_locked,
  (u.directory_id IS NOT NULL AND coalesce((SELECT coalesce(value->>'pictures', 'fallback') = 'fallback' FROM settings WHERE key = 'directory'), false)) AS photo_fallback,
  (SELECT x.account_id FROM account_access x WHERE x.user_id = u.id AND x.account_id = u.main_account_id AND x.level IN ('send', 'full')) AS main_account_id`;

/** Whether an administrator requires two-step sign-in of this person and they have no way to give it yet. */
function twoStepMissing(row: Omit<UserRow, 'password_hash'>): boolean {
  if (row.totp_enabled || row.passkey_count > 0) return false;
  const permissions = row.role_built_in ? administratorPermissions() : completePermissions(row.role_permissions);
  return row.two_step_policy === 'everyone' || (row.two_step_policy === 'administrators' && isAdministrative(permissions));
}

const toUser = (row: Omit<UserRow, 'password_hash'>): User => ({
  id: row.id,
  email: row.email,
  isAdmin: row.role_built_in,
  role: { id: row.role_id, name: row.role_name },
  // The Administrator role runs everything about Dakiya, including areas added later, and holds no mail. S/MIME an
  // administrator turned off for one person is off whatever their role allows.
  permissions: { ...(row.role_built_in ? administratorPermissions() : completePermissions(row.role_permissions)), ...(row.smime_off ? { smime: 'none' as const } : {}) },
  twoStep: row.totp_enabled,
  passkeys: row.passkey_count,
  ...(row.google_email ? { google: { email: row.google_email } } : {}),
  ...(row.directory_id ? { directory: true } : {}),
  ...(twoStepMissing(row) ? { mustSetUpTwoStep: true } : {}),
  emailReminders: row.email_reminders,
  notify: {
    mode: row.notify_mode,
    ...(row.quiet_hours ? { quietHours: row.quiet_hours } : {}),
    ...(row.muted_accounts.length > 0 ? { mutedAccounts: row.muted_accounts } : {}),
  },
  language: asLanguage(row.language),
  senderPictures: (() => {
    const sources = normalizeSources(row.picture_sources);
    return { ...legacyChoice(sources), sources, brandfetchReady: row.brandfetch_ready };
  })(),
  ...(row.must_change_password ? { mustChangePassword: true } : {}),
  ...(row.needs_split ? { needsSplit: true } : {}),
  ...(row.main_account_id ? { mainAccountId: row.main_account_id } : {}),
  ...(row.reply_name ? { replyName: row.reply_name } : {}),
  ...(row.photo_at ? { photoUrl: photoUrlOf(row.id, row.photo_at) } : {}),
  ...(row.photo_locked ? { photoLocked: true } : {}),
  ...(row.photo_fallback ? { photoFromDirectory: true } : {}),
});

/** Where a person's own picture is fetched: any tab of a browser signed in as them may show it. */
const photoUrlOf = (id: string, at: Date) => `/api/auth/sign-ins/${id}/photo?v=${at.getTime()}`;

/** Someone as the rest of the server sees them, outside a request; undefined when they are gone. */
export async function loadUser(sql: Sql, id: string): Promise<User | undefined> {
  const [row] = await sql<UserRow[]>`SELECT ${sql.unsafe(USER_COLUMNS)} FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ${id}`;
  return row ? toUser(row) : undefined;
}

/** What a fresh installation's administrator signs in with. They are made to replace the password at once. */
export const DEFAULT_ADMIN = { name: 'admin', password: 'password' } as const;

/**
 * Gives an installation with no users at all its first administrator, so there is a way in, with the password
 * given (the package's setup makes a random one) or else the one everyone who read the manual knows. Either way it
 * opens nothing but the screen that replaces it. Returns true when the administrator was made.
 */
export async function ensureDefaultAdmin(sql: Sql, password?: string): Promise<boolean> {
  const hash = await hashPassword(password ?? DEFAULT_ADMIN.password);
  // One statement, so two servers starting together cannot both decide the table is empty.
  const made = await sql`
    INSERT INTO users (email, password_hash, role_id, must_change_password)
    SELECT ${DEFAULT_ADMIN.name}, ${hash}, (SELECT id FROM roles WHERE built_in LIMIT 1), true
    WHERE NOT EXISTS (SELECT 1 FROM users)
    ON CONFLICT (email) DO NOTHING RETURNING id`;
  if (made.length === 0) return false;
  // Set up from the package, which may well be on the internet by evening: everyone signs in with two steps from the
  // start. An administrator can choose otherwise under Administration, Sign-in. An installation in use is left as it is.
  if (password) await sql`INSERT INTO settings (key, value) VALUES ('require_two_step', ${sql.json('everyone')}) ON CONFLICT (key) DO NOTHING`;
  return true;
}

/** Whether the administrator a fresh installation starts with still has "password", the one everyone knows. */
export async function defaultPasswordInUse(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE email = ${DEFAULT_ADMIN.name} AND must_change_password AND NOT disabled`;
  return row !== undefined && (await verifyPassword(DEFAULT_ADMIN.password, row.password_hash));
}

/** Whether people see how full their mailboxes are. On unless an administrator turned it off. */
export async function showsStorage(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ value: unknown }[]>`SELECT value FROM settings WHERE key = 'show_storage'`;
  return row?.value !== false;
}

/** Whether people may create a user for themselves: the admin screen's choice, else the server's configuration. */
export async function signupOpen(sql: Sql, config: Config): Promise<boolean> {
  const [row] = await sql<{ value: boolean }[]>`SELECT value FROM settings WHERE key = 'allow_signup'`;
  return typeof row?.value === 'boolean' ? row.value : config.ALLOW_SIGNUP;
}

/**
 * Answers with an error. A message with `{name}` in it is given `vars` to fill: the apps translate it as written, with
 * the names in place, and fill it after; `message` holds it filled in English.
 */
export function fail(reply: FastifyReply, status: number, error: string, message: string, vars?: Record<string, string | number>, more: Pick<ApiError, 'passwordRefused'> = {}): FastifyReply {
  if (!vars) return reply.code(status).send({ error, message } satisfies ApiError);
  const values = Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, String(value)]));
  return reply.code(status).send({ error, message: filled(message, values), template: message, vars: values, ...more } satisfies ApiError);
}

/** Parses a request body, replying 400 with the first problem when it is invalid. */
export function parseBody<T>(schema: z.ZodType<T>, body: unknown, reply: FastifyReply): T | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  // A message written for people (marked with say()) is sent alone, to be translated; a check the apps make before
  // sending anyway says which field it was.
  if (issue && isSaid(issue.message)) fail(reply, 400, 'invalid_request', issue.message);
  else fail(reply, 400, 'invalid_request', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid request');
  return undefined;
}

export function authRoutes(
  app: FastifyInstance,
  deps: { sql: Sql; config: Config; secrets: SecretBox; limits: ReturnType<typeof signInLimitStore>; credentials: CredentialStore; send?: ((creds: MailCredentials, message: OutgoingMessage) => Promise<Buffer>) | undefined; googleFetch?: typeof fetch | undefined; directory?: Directory | undefined },
): void {
  const { sql, config, secrets, limits } = deps;
  // Slows password guessing from any one address; successful logins are cheap enough not to matter. An administrator sets how much.
  const limited = {
    config: {
      rateLimit: {
        max: async () => (await limits.get()).perAddress.attempts,
        timeWindow: async () => (await limits.get()).perAddress.minutes * 60_000,
      },
    },
  };
  // Verified when the email is unknown so both failures take the same time.
  const dummyHash = hashPassword('dakiya-timing-equaliser');

  const userById = async (id: string): Promise<User> => (await loadUser(sql, id))!;

  /**
   * Checks of one person's password or code, taken one after another: each failure is written down before the next
   * check counts them, so a burst of guesses sent together meets the limit on failed sign-ins like guesses one by one.
   * They wait their turn, in memory, rather than being turned away, which would tell a stranger the person exists.
   */
  const unknownNames = new UnknownNames();
  const checking = new Map<string, Promise<unknown>>();
  function oneAtATime<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const run = (checking.get(userId) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    checking.set(userId, tail);
    void tail.then(() => {
      if (checking.get(userId) === tail) checking.delete(userId);
    });
    return run;
  }

  /**
   * Signs someone in in this browser, keeping the sign-ins it already holds for other people (an administrator and
   * their mail, say), whether or not it was asked to add one: a sign-in page left open in another tab, used later,
   * once signed out whoever else was signed in here, without a word. Kept (the default) it lasts 30 days; not kept,
   * a day at most, and its cookie goes when the browser closes unless another sign-in here is kept.
   */
  async function startSession(request: FastifyRequest, reply: FastifyReply, userId: string, keep = true): Promise<void> {
    const { token, hash } = newToken();
    const expires = new Date(Date.now() + (keep ? SESSION_DAYS * 86_400_000 : SHORT_SESSION_MS));
    const { ip, userAgent } = origin(request);
    await sql`INSERT INTO sessions (token_hash, user_id, expires_at, ip, user_agent) VALUES (${hash}, ${userId}, ${expires}, ${ip}, ${userAgent})`;
    await securityEvent(sql, userId, 'sign_in', request);
    const held = tokensOf(request);
    const live = held.length
      ? await sql<{ token_hash: string; user_id: string; kept: boolean }[]>`
          SELECT token_hash, user_id, expires_at > now() + make_interval(secs => ${SHORT_SESSION_MS / 1000}) AS kept
          FROM sessions WHERE token_hash = ANY(${held.map(hashToken)}) AND expires_at > now()`
      : [];
    // The same person signing in again replaces their older sign-in here; the rest stay, up to the most a browser holds.
    const kept = held.filter((t) => live.some((l) => l.token_hash === hashToken(t) && l.user_id !== userId)).slice(-(MAX_SIGN_INS - 1));
    const replaced = held.map(hashToken).filter((h) => live.some((l) => l.token_hash === h && l.user_id === userId));
    if (replaced.length) await sql`DELETE FROM sessions WHERE token_hash = ANY(${replaced})`;
    const lasting = keep || live.some((l) => l.kept && kept.some((t) => hashToken(t) === l.token_hash));
    setSessionCookie(reply, [...kept, token], lasting);
  }

  /** The cookie of this browser's sign-ins: lasting 30 days, or going when the browser closes. */
  function setSessionCookie(reply: FastifyReply, tokens: string[], lasting: boolean): void {
    reply.setCookie(COOKIE, tokens.join('.'), {
      path: '/',
      httpOnly: true,
      // Lax, not Strict: Google and Yahoo send the browser back here after signing in, a navigation from another site,
      // and a Strict cookie would not come with it. Lax still keeps it off any request another site sends in the
      // background or by form, and the only things a page load changes (finishing those sign-ins) check that the same
      // person started them.
      sameSite: 'lax',
      secure: config.COOKIE_SECURE,
      ...(lasting ? { expires: new Date(Date.now() + SESSION_DAYS * 86_400_000) } : {}),
    });
  }

  /**
   * With two-step sign-in on, the first step alone (a password, or Google) is not enough: a code from the app, or one
   * of the codes kept on paper. A browser trusted after an earlier code skips it, until it is forgotten or runs out.
   * False when it was refused, and the reply already says why.
   */
  async function secondStep(request: FastifyRequest, reply: FastifyReply, row: { id: string; totp_enabled: boolean }, code: string | undefined, remember: boolean | undefined): Promise<boolean> {
    if (!row.totp_enabled) return true;
    const trustedToken = request.cookies[TRUSTED_COOKIE];
    const trusted = trustedToken
      ? (await sql`SELECT 1 FROM trusted_browsers WHERE token_hash = ${hashToken(trustedToken)} AND user_id = ${row.id} AND expires_at > now()`).length > 0
      : false;
    if (trusted) return true;
    if (!code) {
      await fail(reply, 401, 'code_required', 'Enter the code from your authenticator app.');
      return false;
    }
    const { perUser } = await limits.get();
    const outcome = await oneAtATime(row.id, async () => {
      // Whoever reached this step has the first (a password, or the person's Google account), so the limit on failed
      // sign-ins holds here too, for guessing codes.
      if (await lockedOut(sql, row.id, perUser)) return 'locked' as const;
      const [secret] = await sql<{ totp_secret_enc: string; totp_last_step: string }[]>`SELECT totp_secret_enc, totp_last_step FROM users WHERE id = ${row.id}`;
      const step = verifyTotp(secrets.open(secret!.totp_secret_enc, row.id), code, new Date(), Number(secret!.totp_last_step));
      // A code works once: marked used in the same step that checks it was not, so the same code sent twice at once
      // does not sign in twice.
      if (step !== undefined && (await sql`UPDATE users SET totp_last_step = ${step} WHERE id = ${row.id} AND totp_last_step < ${step} RETURNING 1`).length > 0) return 'ok' as const;
      // A recovery code works once.
      const used = await sql`DELETE FROM recovery_codes WHERE user_id = ${row.id} AND code_hash = ${hashToken(normalizeRecoveryCode(code))} RETURNING 1`;
      if (used.length > 0) return 'ok' as const;
      // The first step was right, so this one matters most: someone may know the password.
      await securityEvent(sql, row.id, 'code_failed', request);
      return 'wrong' as const;
    });
    if (outcome === 'locked') {
      await (perUser.minutes === 1
        ? fail(reply, 429, 'too_many_attempts', 'Too many failed sign-ins for this user. Try again in a minute, or ask an administrator.')
        : fail(reply, 429, 'too_many_attempts', 'Too many failed sign-ins for this user. Try again in {minutes} minutes, or ask an administrator.', { minutes: perUser.minutes }));
      return false;
    }
    if (outcome === 'wrong') {
      await fail(reply, 401, 'invalid_code', 'That code is not right. Codes change every half minute; try the one showing now.');
      return false;
    }
    // Asked to remember this browser, after a code was given here: the next sign-in here needs only the first step.
    if (remember) {
      const { token, hash } = newToken();
      const expires = new Date(Date.now() + TRUSTED_DAYS * 86_400_000);
      await sql`INSERT INTO trusted_browsers (token_hash, user_id, expires_at, user_agent) VALUES (${hash}, ${row.id}, ${expires}, ${origin(request).userAgent})`;
      reply.setCookie(TRUSTED_COOKIE, token, { path: '/api/auth/', httpOnly: true, sameSite: 'strict', secure: config.COOKIE_SECURE, expires });
      await securityEvent(sql, row.id, 'browser_trusted', request);
    }
    return true;
  }

  app.post('/api/auth/signup', limited, async (request, reply) => {
    const body = parseBody(credentials, request.body, reply);
    if (!body) return reply;

    const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM users`;
    if (count > 0 && !(await signupOpen(sql, config))) {
      return fail(reply, 403, 'signup_closed', 'Sign-up is turned off on this server.');
    }

    // The very first user runs the place; everyone after gets the role set aside for newcomers.
    const passwordHash = await hashPassword(body.password);
    const [created] = await sql<{ id: string }[]>`
      INSERT INTO users (email, password_hash, role_id, last_sign_in_at)
      VALUES (${body.email}, ${passwordHash}, (SELECT id FROM roles WHERE ${count === 0 ? sql`built_in` : sql`is_default`} LIMIT 1), now())
      ON CONFLICT (email) DO NOTHING
      RETURNING id`;
    if (!created) return fail(reply, 409, 'email_taken', 'An account with this email already exists.');

    await startSession(request, reply, created.id);
    return reply.code(201).send({ user: await userById(created.id) });
  });

  /** What the sign-in page needs to know before anyone has signed in. */
  app.get('/api/auth/options', async () => ({ allowSignup: await signupOpen(sql, config), google: Boolean(await googleClient(sql, secrets, config)) }));

  /** Whether the password is the person's own: Dakiya's, or the directory's for someone who signs in with it. */
  async function passwordIsTheirs(userId: string, password: string): Promise<boolean> {
    const [row] = await sql<{ password_hash: string; directory_id: string | null; directory_dn: string | null }[]>`
      SELECT password_hash, directory_id, directory_dn FROM users WHERE id = ${userId}`;
    if (!row) return false;
    const s: DirectorySettings | undefined = row.directory_id && deps.directory ? await deps.directory.settings() : undefined;
    if (!s || !row.directory_id) return verifyPassword(password, row.password_hash);
    const person = await deps.directory!.findById(row.directory_id, s);
    return person ? deps.directory!.passwordIsTheirs(person, password, s) : false;
  }

  app.post('/api/auth/login', limited, async (request, reply) => {
    // The name is not required to look like an email here: the first administrator signs in as plain "admin".
    const body = parseBody(
      z.object({ email: z.string().trim().toLowerCase().min(1).max(254), password: z.string().max(200), code: z.string().trim().max(40).optional(), remember: z.boolean().optional(), add: z.boolean().optional(), keep: z.boolean().optional() }),
      request.body,
      reply,
    );
    if (!body) return reply;

    const userBy = async (where: ReturnType<typeof sql>) =>
      (await sql<UserRow[]>`SELECT ${sql.unsafe(USER_COLUMNS)}, u.password_hash FROM users u JOIN roles r ON r.id = u.role_id WHERE ${where}`)[0];
    let row = await userBy(sql`u.email = ${body.email}`);
    // Guessing spread over many addresses is still stopped here, before the password is even looked at.
    const { perUser } = await limits.get();
    const tooMany = () => (perUser.minutes === 1
        ? fail(reply, 429, 'too_many_attempts', 'Too many failed sign-ins for this user. Try again in a minute, or ask an administrator.')
        : fail(reply, 429, 'too_many_attempts', 'Too many failed sign-ins for this user. Try again in {minutes} minutes, or ask an administrator.', { minutes: perUser.minutes }));
    // A failure is recorded (only for a user who exists, so they can see someone trying their password) as it is checked, below.
    const wrong = () => fail(reply, 401, 'invalid_login', 'Email or password is incorrect.');

    // Someone Dakiya does not know by this name, or who is the directory's: the organisation's directory decides.
    const directory = deps.directory ? await deps.directory.settings() : undefined;
    // Signed in with the directory: their mailbox is connected with the same password, once both steps are passed.
    let mailboxOf: DirectoryPerson | undefined;
    if (directory && (!row || row.directory_id)) {
      let person: DirectoryPerson | undefined;
      try {
        person = await deps.directory!.find(body.email, directory);
        const known = person ? await userBy(sql`u.directory_id = ${person.id}`) : row;
        const check = async () => {
          if (known ? await lockedOut(sql, known.id, perUser) : unknownNames.locked(body.email, perUser)) return 'locked' as const;
          // Nobody by that name takes about as long to say as a wrong password, so the time tells nobody who is there.
          if (!person) await verifyPassword(body.password, await dummyHash);
          if (person && (await deps.directory!.passwordIsTheirs(person, body.password, directory))) return 'ok' as const;
          if (known) await securityEvent(sql, known.id, 'sign_in_failed', request);
          else unknownNames.failed(body.email, perUser);
          return 'wrong' as const;
        };
        const outcome = await oneAtATime(known?.id ?? body.email, check);
        if (outcome === 'locked') return tooMany();
        if (outcome === 'wrong' || !person) return wrong();
      } catch (err) {
        if (!(err instanceof DirectoryUnavailable)) throw err;
        request.log.warn({ err: err.message }, 'directory could not be reached to sign in');
        return fail(reply, 503, 'directory_unavailable', 'The directory could not be reached to check your password. Try again in a while, or ask an administrator.');
      }
      const made = await deps.directory!.provision(person, directory);
      if ('problem' in made) {
        return made.problem === 'no_email'
          ? fail(reply, 403, 'directory_no_email', 'Your entry in the directory has no email address, which Dakiya needs. Ask an administrator.')
          : fail(reply, 409, 'directory_conflict', 'A Dakiya user with this email already exists and is not linked to the directory. Ask an administrator.');
      }
      row = (await userBy(sql`u.id = ${made.userId}`))!;
      mailboxOf = person;
    } else {
      const known = row;
      const outcome = known
        ? await oneAtATime(known.id, async () => {
            if (await lockedOut(sql, known.id, perUser)) return 'locked' as const;
            if (await verifyPassword(body.password, known.password_hash)) return 'ok' as const;
            await securityEvent(sql, known.id, 'sign_in_failed', request);
            return 'wrong' as const;
          })
        : await oneAtATime(body.email, async () => {
            if (unknownNames.locked(body.email, perUser)) return 'locked' as const;
            await verifyPassword(body.password, await dummyHash);
            unknownNames.failed(body.email, perUser);
            return 'wrong' as const;
          });
      if (outcome === 'locked') return tooMany();
      if (outcome === 'wrong' || !row) return wrong();
    }
    unknownNames.forget(body.email);
    // Said only after the password checked out, so it tells a stranger nothing.
    if (row.disabled) return fail(reply, 403, 'disabled', 'This user has been disabled. Ask an administrator.');

    if (!(await secondStep(request, reply, row, body.code, body.remember))) return reply;

    if (mailboxOf && directory?.mailbox) {
      const userId = row.id;
      void deps.directory!.connectMailbox(userId, mailboxOf, body.email, body.password, directory).catch((err: unknown) =>
        request.log.warn({ err: err instanceof Error ? err.message : String(err), userId }, 'directory mailbox not connected'),
      );
    }
    await sql`UPDATE users SET last_sign_in_at = now() WHERE id = ${row.id}`;
    await startSession(request, reply, row.id, body.keep !== false);
    return { user: toUser(row) };
  });

  /** Changes the signed-in user's own password, and signs them out everywhere else. */
  /**
   * Checks a password the signed-in person re-enters — to change it, or to turn two-step off — under the same
   * per-account lockout and failed-attempt log as a fresh sign-in, so a borrowed or stolen session cannot be used
   * to guess it. Returns 'ok' or 'wrong'; on a lockout or an unreachable directory it sends the 429/503 answer and
   * returns 'sent', after which the caller returns at once.
   */
  async function reCheckPassword(userId: string, request: FastifyRequest, reply: FastifyReply, verify: () => Promise<boolean>): Promise<'ok' | 'wrong' | 'sent'> {
    const { perUser } = await limits.get();
    let outcome: 'ok' | 'wrong' | 'locked';
    try {
      outcome = await oneAtATime(userId, async () => {
        if (await lockedOut(sql, userId, perUser)) return 'locked' as const;
        if (await verify()) return 'ok' as const;
        await securityEvent(sql, userId, 'sign_in_failed', request);
        return 'wrong' as const;
      });
    } catch (err) {
      if (!(err instanceof DirectoryUnavailable)) throw err;
      await fail(reply, 503, 'directory_unavailable', 'The directory could not be reached to check your password. Try again in a while, or ask an administrator.');
      return 'sent';
    }
    if (outcome === 'locked') {
      await (perUser.minutes === 1
        ? fail(reply, 429, 'too_many_attempts', 'Too many failed sign-ins for this user. Try again in a minute, or ask an administrator.')
        : fail(reply, 429, 'too_many_attempts', 'Too many failed sign-ins for this user. Try again in {minutes} minutes, or ask an administrator.', { minutes: perUser.minutes }));
      return 'sent';
    }
    return outcome;
  }

  app.post('/api/auth/password', { ...limited, onRequest: requireUser(sql) }, async (request, reply) => {
    const body = parseBody(z.object({ current: z.string().max(200), password: credentials.shape.password }), request.body, reply);
    if (!body) return reply;
    const [row] = await sql<{ password_hash: string; directory_id: string | null }[]>`SELECT password_hash, directory_id FROM users WHERE id = ${request.user.id}`;
    if (row?.directory_id) return fail(reply, 400, 'directory_password', 'Your password is kept by your organisation\'s directory. Change it there.');
    if (!row) return fail(reply, 400, 'wrong_password', 'Your current password is not right.');
    const checked = await reCheckPassword(request.user.id, request, reply, () => verifyPassword(body.current, row.password_hash));
    if (checked === 'sent') return reply;
    if (checked === 'wrong') return fail(reply, 400, 'wrong_password', 'Your current password is not right.');
    if (body.password === body.current) return fail(reply, 400, 'same_password', 'Choose a password different from the one you were given.');
    await sql`UPDATE users SET password_hash = ${await hashPassword(body.password)}, must_change_password = false WHERE id = ${request.user.id}`;
    await sql`DELETE FROM sessions WHERE user_id = ${request.user.id} AND token_hash <> ${currentHash(request)}`;
    await sql`DELETE FROM password_resets WHERE user_id = ${request.user.id}`;
    await forgetTrustedBrowsers(sql, request.user.id);
    await securityEvent(sql, request.user.id, 'password_changed', request);
    return reply.code(204).send();
  });

  // ---- Forgotten passwords ----

  /**
   * Sends a link to choose a new password to the person's contact address, the one an administrator noted for
   * reaching them outside Dakiya. The answer is the same whether or not anyone has that sign-in, and it comes at
   * once, before any email goes, so neither what is said nor how long it takes tells a stranger anything.
   */
  app.post('/api/auth/forgot', limited, async (request, reply) => {
    const body = parseBody(z.object({ email: z.string().trim().toLowerCase().min(1).max(254) }), request.body, reply);
    if (!body) return reply;
    void (async () => {
      const [user] = await sql<{ id: string; contact_email: string | null; language: string | null }[]>`
        SELECT id, contact_email, language FROM users WHERE email = ${body.email} AND NOT disabled AND directory_id IS NULL`;
      if (!user) return;
      // Anyone may ask, for anyone: one sent moments ago still works and is not replaced, and there are only so many a day,
      // so nobody can be sent a stream of them, or have the link they are about to open taken back.
      const [lately] = await sql<{ fresh: boolean; today: number }[]>`
        SELECT EXISTS (SELECT 1 FROM password_resets WHERE user_id = ${user.id} AND expires_at > now() + interval '55 minutes') AS fresh,
          (SELECT count(*)::int FROM security_events WHERE user_id = ${user.id} AND kind = 'password_reset_requested' AND at > now() - interval '1 day') AS today`;
      if (lately!.fresh || lately!.today >= 10) return;
      await securityEvent(sql, user.id, 'password_reset_requested', request);
      // The link is only ever built from the address set for this server: one built from the request could be
      // pointed at someone else's site by whoever asked, and the person's real link would be sent there.
      if (!user.contact_email || !config.PUBLIC_URL) return;
      const { token, hash } = newToken();
      await sql`DELETE FROM password_resets WHERE user_id = ${user.id}`;
      await sql`INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (${hash}, ${user.id}, now() + interval '1 hour')`;
      const link = `${config.PUBLIC_URL.replace(/\/+$/, '')}/reset?token=${encodeURIComponent(token)}`;
      const problem = await sendSystemMail(deps, {
        to: user.contact_email,
        subject: tr(asLanguage(user.language), 'Choose a new Dakiya password'),
        text:
          tr(asLanguage(user.language), 'Someone, hopefully you, asked to choose a new password for the Dakiya sign-in {email}.', { email: body.email }) + '\n\n' +
          tr(asLanguage(user.language), 'To choose one, open this link within an hour:') + `\n${link}\n\n` +
          tr(asLanguage(user.language), 'It works once. If you did not ask for this, ignore this message: your password stays as it is.') + '\n',
      });
      if (problem) {
        // One that never went does not keep the next from being sent.
        await sql`DELETE FROM password_resets WHERE token_hash = ${hash}`;
        request.log.warn({ userId: user.id, err: problem }, 'password reset link could not be sent');
      }
    })().catch((err: unknown) => request.log.warn({ err: describeError(err) }, 'password reset failed'));
    return reply.code(202).send({ status: 'sent_if_known' });
  });

  /** Sets a new password with a link from that email. The link works once, and every browser is signed out. */
  app.post('/api/auth/reset', limited, async (request, reply) => {
    const body = parseBody(z.object({ token: z.string().min(10).max(200), password: credentials.shape.password }), request.body, reply);
    if (!body) return reply;
    const [reset] = await sql<{ user_id: string }[]>`
      DELETE FROM password_resets r USING users u
      WHERE r.token_hash = ${hashToken(body.token)} AND r.expires_at > now() AND u.id = r.user_id AND u.directory_id IS NULL RETURNING r.user_id`;
    if (!reset) return fail(reply, 400, 'invalid_link', 'This link has expired or has already been used. Ask for a new one.');
    await sql.begin(async (tx) => {
      await tx`UPDATE users SET password_hash = ${await hashPassword(body.password)}, must_change_password = false WHERE id = ${reset.user_id}`;
      await tx`DELETE FROM password_resets WHERE user_id = ${reset.user_id}`;
      await tx`DELETE FROM sessions WHERE user_id = ${reset.user_id}`;
      await tx`DELETE FROM trusted_browsers WHERE user_id = ${reset.user_id}`;
    });
    await securityEvent(sql, reset.user_id, 'password_reset_by_link', request);
    return reply.code(204).send();
  });

  /** What the sign-in page needs to know about resetting: whether a link can be sent at all. */
  app.get('/api/auth/forgot', async () => ({ available: Boolean(config.PUBLIC_URL) && (await canSendSystemMail(sql)) }));

  // ---- Two-step sign-in ----

  const auth = { onRequest: requireUser(sql) };

  /**
   * The password again, before a new way in is added: a browser left open, or a sign-in someone took, must not become
   * one that lasts. Held to the limit on failed sign-ins, so it cannot be used to guess it either.
   */
  app.post('/api/auth/confirm', { ...limited, ...auth }, async (request, reply) => {
    const body = parseBody(z.object({ password: z.string().max(200) }), request.body, reply);
    if (!body) return reply;
    const { perUser } = await limits.get();
    let outcome: 'ok' | 'wrong' | 'locked';
    try {
      outcome = await oneAtATime(request.user.id, async () => {
        if (await lockedOut(sql, request.user.id, perUser)) return 'locked' as const;
        if (await passwordIsTheirs(request.user.id, body.password)) return 'ok' as const;
        await securityEvent(sql, request.user.id, 'sign_in_failed', request);
        return 'wrong' as const;
      });
    } catch (err) {
      if (!(err instanceof DirectoryUnavailable)) throw err;
      return fail(reply, 503, 'directory_unavailable', 'The directory could not be reached to check your password. Try again in a while, or ask an administrator.');
    }
    if (outcome === 'locked')
      return perUser.minutes === 1
        ? fail(reply, 429, 'too_many_attempts', 'Too many failed sign-ins for this user. Try again in a minute, or ask an administrator.')
        : fail(reply, 429, 'too_many_attempts', 'Too many failed sign-ins for this user. Try again in {minutes} minutes, or ask an administrator.', { minutes: perUser.minutes });
    if (outcome === 'wrong') return fail(reply, 400, 'wrong_password', 'Your password is not right.');
    await sql`UPDATE sessions SET confirmed_at = now() WHERE token_hash = ${currentHash(request)}`;
    return reply.code(204).send();
  });

  /** Begins setting it up: makes a secret for the authenticator app. Nothing changes about signing in until a code confirms it. */
  app.post('/api/auth/two-step/start', { onRequest: [requireUser(sql), justConfirmed(sql)] }, async (request, reply) => {
    if (request.user.twoStep) return fail(reply, 400, 'already_on', 'Two-step sign-in is already on.');
    const secret = newTotpSecret();
    await sql`UPDATE users SET totp_secret_enc = ${secrets.seal(secret, request.user.id)}, totp_last_step = -1 WHERE id = ${request.user.id}`;
    return { secret, uri: totpUri(secret, request.user.email) };
  });

  /** Finishes setting it up with a code from the app, and hands over the recovery codes, once. */
  app.post('/api/auth/two-step/confirm', { ...limited, ...auth }, async (request, reply) => {
    const body = parseBody(z.object({ code: z.string().trim().max(20) }), request.body, reply);
    if (!body) return reply;
    const [row] = await sql<{ totp_secret_enc: string | null; totp_enabled: boolean }[]>`SELECT totp_secret_enc, totp_enabled FROM users WHERE id = ${request.user.id}`;
    if (!row?.totp_secret_enc || row.totp_enabled) return fail(reply, 400, 'not_started', 'Start setting up two-step sign-in first.');
    const step = verifyTotp(secrets.open(row.totp_secret_enc, request.user.id), body.code, new Date());
    if (step === undefined) return fail(reply, 400, 'invalid_code', 'That code is not right. Check the time on your phone is correct, and try the code showing now.');
    const codes = Array.from({ length: 10 }, newRecoveryCode);
    await sql.begin(async (tx) => {
      await tx`UPDATE users SET totp_enabled = true, totp_last_step = ${step} WHERE id = ${request.user.id}`;
      await tx`DELETE FROM recovery_codes WHERE user_id = ${request.user.id}`;
      await tx`INSERT INTO recovery_codes ${tx(codes.map((code) => ({ user_id: request.user.id, code_hash: hashToken(normalizeRecoveryCode(code)) })))}`;
    });
    await securityEvent(sql, request.user.id, 'two_step_on', request);
    return { recoveryCodes: codes };
  });

  /** Turns it off. The password is asked for again, so a browser left open is not enough. */
  app.post('/api/auth/two-step/disable', { ...limited, ...auth }, async (request, reply) => {
    const body = parseBody(z.object({ password: z.string().max(200) }), request.body, reply);
    if (!body) return reply;
    const checked = await reCheckPassword(request.user.id, request, reply, () => passwordIsTheirs(request.user.id, body.password));
    if (checked === 'sent') return reply;
    if (checked === 'wrong') return fail(reply, 400, 'wrong_password', 'Your password is not right.');
    await sql.begin(async (tx) => {
      await tx`UPDATE users SET totp_enabled = false, totp_secret_enc = NULL, totp_last_step = -1 WHERE id = ${request.user.id}`;
      await tx`DELETE FROM recovery_codes WHERE user_id = ${request.user.id}`;
    });
    await forgetTrustedBrowsers(sql, request.user.id);
    await securityEvent(sql, request.user.id, 'two_step_off', request);
    return reply.code(204).send();
  });

  /** Things about the signed-in user that their browser tells the server, or that they choose for themselves. */
  app.put('/api/auth/me', auth, async (request, reply) => {
    const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time such as 22:00');
    const body = parseBody(
      z.object({
        timeZone: z.string().max(64).optional(),
        emailReminders: z.boolean().optional(),
        notifyMode: z.enum(['all', 'chosen', 'none']).optional(),
        /** null turns quiet hours off. */
        quietHours: z.object({ start: clock, end: clock, days: z.array(z.number().int().min(0).max(6)).max(7) }).nullable().optional(),
        /** Mail accounts nothing is announced from. */
        mutedAccounts: z.array(z.string().uuid()).max(500).optional(),
        /** The name on team replies that say who sent them; null or empty for the start of their address. */
        replyName: z
          .string()
          .trim()
          .max(60)
          .refine((name) => !name.includes('@'), 'a name, not an address')
          .nullable()
          .optional(),
        /** The account new mail goes out from; null for none in particular. */
        mainAccountId: z.string().uuid().nullable().optional(),
        /** Brand logos (BIMI) beside senders, and which comes first when there is also a contact photo. */
        brandLogos: z.boolean().optional(),
        pictureOrder: z.enum(['contact', 'logo']).optional(),
        language: z.enum(['en', 'fr', 'hi', 'pa']).optional(),
        pictureSources: z.array(z.object({ id: z.enum(['contact', 'domain', 'bimi', 'website', 'simpleicons', 'brandfetch', 'gravatar']), on: z.boolean() })).max(20).optional(),
      }),
      request.body,
      reply,
    );
    if (!body) return reply;
    if (body.timeZone !== undefined) {
      // Only a zone this server knows; anything else would make every reminder time wrong.
      try {
        new Intl.DateTimeFormat('en', { timeZone: body.timeZone });
      } catch {
        return fail(reply, 400, 'invalid_request', 'That is not a time zone.');
      }
      await sql`UPDATE users SET time_zone = ${body.timeZone} WHERE id = ${request.user.id}`;
    }
    if (body.emailReminders !== undefined) await sql`UPDATE users SET email_reminders = ${body.emailReminders} WHERE id = ${request.user.id}`;
    if (body.notifyMode !== undefined) await sql`UPDATE users SET notify_mode = ${body.notifyMode} WHERE id = ${request.user.id}`;
    if (body.brandLogos !== undefined) await sql`UPDATE users SET brand_logos = ${body.brandLogos} WHERE id = ${request.user.id}`;
    if (body.pictureOrder !== undefined) await sql`UPDATE users SET picture_order = ${body.pictureOrder} WHERE id = ${request.user.id}`;
    // The older two settings, from an older app, said again in the new list: brand sources on or off, contact first or not.
    if ((body.brandLogos !== undefined || body.pictureOrder !== undefined) && body.pictureSources === undefined) {
      const [row] = await sql<{ picture_sources: unknown }[]>`SELECT picture_sources FROM users WHERE id = ${request.user.id}`;
      let list = normalizeSources(row?.picture_sources);
      if (body.brandLogos !== undefined) list = list.map((s) => (s.id === 'bimi' || s.id === 'website' || s.id === 'simpleicons' ? { ...s, on: body.brandLogos! } : s));
      if (body.pictureOrder !== undefined) {
        const contact = list.find((s) => s.id === 'contact')!;
        const rest = list.filter((s) => s.id !== 'contact');
        list = body.pictureOrder === 'contact' ? [contact, ...rest] : [...rest, contact];
      }
      await sql`UPDATE users SET picture_sources = ${sql.json(list.map((c) => ({ id: c.id, on: c.on })))} WHERE id = ${request.user.id}`;
    }
    if (body.language !== undefined) await sql`UPDATE users SET language = ${body.language} WHERE id = ${request.user.id}`;
    if (body.pictureSources !== undefined) await sql`UPDATE users SET picture_sources = ${sql.json(normalizeSources(body.pictureSources).map((c) => ({ id: c.id, on: c.on })))} WHERE id = ${request.user.id}`;
    if (body.quietHours !== undefined) {
      const quiet = body.quietHours ? { ...body.quietHours, days: [...new Set(body.quietHours.days)].sort() } : null;
      await sql`UPDATE users SET quiet_hours = ${quiet ? sql.json(quiet) : null} WHERE id = ${request.user.id}`;
    }
    if (body.mutedAccounts !== undefined) {
      // Only accounts they have; one taken away from them drops out.
      const muted = await sql<{ account_id: string }[]>`
        SELECT account_id FROM account_access WHERE user_id = ${request.user.id} AND account_id IN ${sql(body.mutedAccounts.length ? body.mutedAccounts : ['00000000-0000-0000-0000-000000000000'])}`;
      await sql`UPDATE users SET muted_accounts = ${sql.json(muted.map((m) => m.account_id))} WHERE id = ${request.user.id}`;
    }
    if (body.replyName !== undefined) await sql`UPDATE users SET reply_name = ${body.replyName || null} WHERE id = ${request.user.id}`;
    if (body.mainAccountId !== undefined) {
      // Only an account they may send from.
      if (body.mainAccountId && !(await sql`SELECT 1 FROM account_access WHERE user_id = ${request.user.id} AND account_id = ${body.mainAccountId} AND level IN ('send', 'full')`).length) {
        return fail(reply, 404, 'not_found', 'Account not found among those you can send from.');
      }
      await sql`UPDATE users SET main_account_id = ${body.mainAccountId} WHERE id = ${request.user.id}`;
    }
    return { user: await userById(request.user.id) };
  });

  /**
   * For an administrator from before administrators stopped holding mail. Their sign-in keeps the mail and
   * becomes an ordinary user; a new sign-in is made to run Dakiya with.
   */
  app.post('/api/auth/split', { ...limited, onRequest: requireUser(sql) }, async (request, reply) => {
    const body = parseBody(credentials, request.body, reply);
    if (!body) return reply;
    if (!request.user.needsSplit) return fail(reply, 400, 'not_needed', 'This sign-in does not need to be split.');
    const [taken] = await sql`SELECT 1 FROM users WHERE email = ${body.email}`;
    if (taken) return fail(reply, 409, 'email_taken', 'There is already a user with this email.');
    const passwordHash = await hashPassword(body.password);
    await sql.begin(async (tx) => {
      await tx`INSERT INTO users (email, password_hash, role_id) VALUES (${body.email}, ${passwordHash}, (SELECT id FROM roles WHERE built_in LIMIT 1))`;
      await tx`UPDATE users SET role_id = (SELECT id FROM roles WHERE is_default LIMIT 1) WHERE id = ${request.user.id}`;
    });
    await audit(sql, request.user, 'administrator.split', body.email, { mailKeptBy: request.user.email });
    return { user: await userById(request.user.id) };
  });

  /**
   * Signs out: the sign-in the request is for, leaving any others this browser holds; or, with `all`, every one of
   * them. Without saying which, all of them, as before there could be more than one.
   */
  app.post('/api/auth/logout', async (request, reply) => {
    const all = (request.body as { all?: unknown } | undefined)?.all === true;
    const held = tokensOf(request);
    const asked = askedFor(request);
    let leaving = held;
    if (!all && asked && held.length > 0) {
      const mine = await sql<{ token_hash: string }[]>`SELECT token_hash FROM sessions WHERE token_hash = ANY(${held.map(hashToken)}) AND user_id = ${asked}`;
      leaving = held.filter((t) => mine.some((m) => m.token_hash === hashToken(t)));
    }
    if (leaving.length) await sql`DELETE FROM sessions WHERE token_hash = ANY(${leaving.map(hashToken)})`;
    const staying = held.filter((t) => !leaving.includes(t));
    if (staying.length) {
      const [lasting] = await sql<{ any: boolean }[]>`
        SELECT count(*) > 0 AS any FROM sessions WHERE token_hash = ANY(${staying.map(hashToken)}) AND expires_at > now() + make_interval(secs => ${SHORT_SESSION_MS / 1000})`;
      setSessionCookie(reply, staying, lasting?.any ?? false);
    }
    else reply.clearCookie(COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  /** Everyone signed in in this browser, to switch between them. */
  app.get('/api/auth/sign-ins', async (request) => {
    const held = tokensOf(request);
    const rows = held.length
      ? await sql<(UserRow & { token_hash: string })[]>`
          SELECT ${sql.unsafe(USER_COLUMNS)}, s.token_hash FROM sessions s JOIN users u ON u.id = s.user_id JOIN roles r ON r.id = u.role_id
          WHERE s.token_hash = ANY(${held.map(hashToken)}) AND s.expires_at > now() AND NOT u.disabled`
      : [];
    // In the order they were added.
    const ordered = held.map((t) => rows.find((r) => r.token_hash === hashToken(t))).filter((r): r is NonNullable<typeof r> => Boolean(r));
    return {
      signIns: ordered.map((row) => ({ id: row.id, email: row.email, administrative: isAdministrative(toUser(row).permissions), ...(row.photo_at ? { photoUrl: photoUrlOf(row.id, row.photo_at) } : {}) })),
    };
  });

  /** The picture of someone this browser is signed in as (so the menu of sign-ins can show each one's). */
  app.get<{ Params: { id: string } }>('/api/auth/sign-ins/:id/photo', async (request, reply) => {
    const held = tokensOf(request);
    const [row] = held.length && /^[0-9a-f-]{36}$/i.test(request.params.id)
      ? await sql<{ photo: string }[]>`
          SELECT p.photo FROM users u JOIN sessions s ON s.user_id = u.id JOIN LATERAL (${sql.unsafe(SHOWN_PHOTO)}) p ON true
          WHERE u.id = ${request.params.id} AND s.token_hash = ANY(${held.map(hashToken)}) AND s.expires_at > now() AND NOT u.disabled LIMIT 1`
      : [];
    const match = row ? /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(row.photo) : null;
    if (!match) return fail(reply, 404, 'not_found', 'No picture.');
    return reply
      .header('content-type', match[1]!)
      .header('cache-control', 'private, max-age=31536000, immutable')
      .header('x-content-type-options', 'nosniff')
      .send(Buffer.from(match[2]!, 'base64'));
  });

  /** Sets the person's own picture, as a data: address; null takes it away. */
  app.put('/api/auth/photo', { ...auth, bodyLimit: 512 * 1024 }, async (request, reply) => {
    const body = parseBody(z.object({ photo: z.string().refine(validPhoto, say('The picture must be a JPEG, PNG or WebP of 250 KB or less.')).nullable() }), request.body, reply);
    if (!body) return;
    if (request.user.photoLocked) return fail(reply, 403, 'photo_locked', 'Your organisation sets your picture, in its directory.');
    // Theirs only: the directory's, kept beside it, shows again when theirs is taken away (unless pictures are theirs only).
    if (body.photo === null) await sql`DELETE FROM user_photos WHERE user_id = ${request.user.id} AND source = 'own'`;
    else
      await sql`
        INSERT INTO user_photos (user_id, source, photo) VALUES (${request.user.id}, 'own', ${body.photo})
        ON CONFLICT (user_id, source) DO UPDATE SET photo = EXCLUDED.photo, updated_at = now()`;
    return { user: await userById(request.user.id) };
  });

  app.get('/api/auth/me', { onRequest: requireUser(sql) }, async (request) => ({ user: request.user }));

  passkeyRoutes(app, { sql, config, auth, limited, startSession, userById });
  googleSignInRoutes(app, { sql, config, secrets, auth, limited, startSession, secondStep, ...(deps.googleFetch ? { fetch: deps.googleFetch } : {}) });

  // ---- Activity: the browsers signed in, and what has happened to the sign-in lately ----


  app.get('/api/auth/activity', auth, (request) => loadActivity(sql, request.user.id, currentHash(request)));

  /** Signs one of the user's other browsers out. This one is left by signing out. */
  app.delete<{ Params: { id: string } }>('/api/auth/sessions/:id', auth, async (request, reply) => {
    if (request.params.id === currentHash(request)) return fail(reply, 400, 'current_session', 'This is the browser you are using. Sign out instead.');
    const ended = await sql`DELETE FROM sessions WHERE token_hash = ${request.params.id} AND user_id = ${request.user.id} RETURNING 1`;
    if (ended.length === 0) return fail(reply, 404, 'not_found', 'That sign-in has already ended.');
    await securityEvent(sql, request.user.id, 'signed_out_elsewhere', request);
    return reply.code(204).send();
  });

  /** Signs the user out of every browser but this one. */
  app.post('/api/auth/sessions/sign-out-others', auth, async (request, reply) => {
    const ended = await sql`DELETE FROM sessions WHERE user_id = ${request.user.id} AND token_hash <> ${currentHash(request)} RETURNING 1`;
    if (ended.length > 0) await securityEvent(sql, request.user.id, 'signed_out_elsewhere', request);
    return reply.code(204).send();
  });
}

/** How long after signing in, or giving the password again, a new way in may be added. */
const CONFIRMED_MINUTES = 10;

/**
 * After `requireUser`: refuses, asking for the password (POST /api/auth/confirm), unless it was given in this sign-in
 * moments ago. The apps ask for it and send the request again.
 */
export function justConfirmed(sql: Sql) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (reply.sent) return;
    const [fresh] = await sql`SELECT 1 FROM sessions WHERE token_hash = ${currentHash(request)} AND confirmed_at > now() - make_interval(mins => ${CONFIRMED_MINUTES})`;
    if (!fresh) await fail(reply, 403, 'confirm_password', 'Sign in to continue.');
  };
}

/** The hash naming the session a request was made with, as `sessions.token_hash` holds it. */
export function currentHash(request: FastifyRequest): string {
  return request.sessionHash ?? hashToken(tokensOf(request)[0] ?? '');
}

/**
 * Rejects the request unless it carries a live session and the user's role
 * allows what the route does; sets `request.user`.
 */
/**
 * A secret this process alone knows. Dakiya's MCP server calls the API on an agent's behalf from inside the process,
 * as the agent's owner, by giving it; nothing outside the process can, since it is made afresh each start.
 */
const INTERNAL_SECRET = randomBytes(32);
export const internalCaller = (userId: string) => ({ 'x-dakiya-internal': INTERNAL_SECRET.toString('hex'), 'x-dakiya-user': userId });
function fromInside(request: FastifyRequest): string | undefined {
  const given = request.headers['x-dakiya-internal'];
  const user = request.headers['x-dakiya-user'];
  if (typeof given !== 'string' || typeof user !== 'string' || !/^[0-9a-f]{64}$/.test(given)) return undefined;
  return timingSafeEqual(Buffer.from(given, 'hex'), INTERNAL_SECRET) ? user : undefined;
}

/**
 * Lets only someone signed in, and allowed to, reach a route. Given as the route's `onRequest`, which comes before its body
 * is read: as a `preHandler`, anyone at all could have the server take in and parse a body of the route's full size.
 */
export function requireUser(sql: Sql) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const inside = fromInside(request);
    const hashes = tokensOf(request).map(hashToken);
    const rows = inside
      ? await sql<(UserRow & { stale: boolean; token_hash: string })[]>`
          SELECT ${sql.unsafe(USER_COLUMNS)}, false AS stale, '' AS token_hash FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ${inside} AND NOT u.disabled`
      : hashes.length
      ? await sql<(UserRow & { stale: boolean; token_hash: string })[]>`
          SELECT ${sql.unsafe(USER_COLUMNS)}, s.last_seen_at < now() - make_interval(mins => ${SEEN_EVERY_MINUTES}) AS stale, s.token_hash
          FROM sessions s JOIN users u ON u.id = s.user_id JOIN roles r ON r.id = u.role_id
          WHERE s.token_hash = ANY(${hashes}) AND s.expires_at > now() AND NOT u.disabled`
      : [];
    // Of the sign-ins this browser holds: the one asked for; else the first (in the order added) allowed to do this.
    const ordered = inside ? rows : hashes.map((h) => rows.find((r) => r.token_hash === h)).filter((r): r is NonNullable<typeof r> => Boolean(r));
    const asked = inside ? undefined : askedFor(request);
    const needed = requirementFor(request.method, request.routeOptions.url ?? '');
    const row = asked
      ? ordered.find((r) => r.id === asked)
      : (ordered.find((r) => !needed || allows(toUser(r).permissions, needed.area, needed.level)) ?? ordered[0]);
    const hash = row?.token_hash ?? '';
    if (row && !inside) request.sessionHash = hash;
    if (!row) {
      await fail(reply, 401, 'not_signed_in', 'Sign in to continue.');
      return;
    }
    request.user = toUser(row);
    if (row.stale) {
      const { ip, userAgent } = origin(request);
      await sql`UPDATE sessions SET last_seen_at = now(), ip = ${ip}, user_agent = ${userAgent} WHERE token_hash = ${hash}`;
    }

    const route = request.routeOptions.url ?? '';
    // A password handed over by someone else opens nothing but the way to replace it.
    if (row.must_change_password && (!route.startsWith('/api/auth/') || addsWayIn(request.method, route))) {
      await fail(reply, 403, 'password_change_required', 'Choose your own password before going on.');
      return;
    }
    // Required to use two-step sign-in and not yet set up: nothing opens but the way to set it up.
    if (request.user.mustSetUpTwoStep && (!route.startsWith('/api/auth/') || route.startsWith('/api/auth/app-passwords'))) {
      await fail(reply, 403, 'two_step_required', 'Set up two-step sign-in before going on: an administrator requires it.');
      return;
    }

    if (needed && !allows(request.user.permissions, needed.area, needed.level)) {
      const area = PERMISSION_AREAS.find((a) => a.id === needed.area)!.label;
      await (needed.level === 'edit'
        ? fail(reply, 403, 'not_allowed', 'Your role ({role}) does not allow changing this: {area}.', { role: request.user.role.name, area })
        : fail(reply, 403, 'not_allowed', 'Your role ({role}) does not allow seeing this: {area}.', { role: request.user.role.name, area }));
    }
  };
}
