import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  administratorPermissions,
  ADMIN_AREAS,
  completePermissions,
  coversAdmin,
  isAdministrative,
  PERMISSION_AREAS,
  type AccessLevel,
  type AuditEntry,
  type SignInLimits,
  type Group,
  type ManagedUser,
  type OrgAddressBook,
  type OrgCalendar,
  type OrgMailbox,
  type Permissions,
  type PermissionLevel,
  type Role,
  type AccountKeep,
  type AccountKind,
  type Attribution,
  type ConnectionSecurity,
  type RoleAi,
} from '@dakiya/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { applyTeamMerges } from './mail/team.js';
import { audit, auditKeepDays, pruneAuditLog } from './audit.js';
import { currentHash, fail, parseBody, requireUser, showsStorage, signupOpen } from './auth.js';
import type { Config } from './config.js';
import { removeLinkFiles } from './links.js';
import { contactBody, MAX_CONTACTS, emailLabelsOf, others, phoneLabelsOf, parseVcards } from './contacts.js';
import { hashPassword, type SecretBox } from './crypto.js';
import type { CredentialStore } from './credentials.js';
import type { Sql } from './db.js';
import type { MailCredentials, OutgoingMessage } from './mail/backend.js';
import type { SessionPool } from './mail/pool.js';
import { loadActivity, securityEvent, signInLimitsSchema, type signInLimitStore } from './security.js';
import { canSendSystemMail, sendSystemMail, SYSTEM_SMTP_KEY, systemMailbox as systemMailboxOf, systemSmtp, systemSmtpCredentials } from './system-mail.js';
import { mailServerSchema } from './accounts/routes.js';
import { verifySmtp } from './mail/imap.js';
import { describeError } from './sync.js';
import { asLanguage, tr, type Language } from './i18n.js';
import { filled, say } from './said.js';
import { oneAtATime } from './limits.js';

const password = z.string().min(10, say('Choose a password of at least 10 characters.')).max(200);
const email = z.string().trim().toLowerCase().email().max(254);

/** One level per area, each a level that area offers. */
const permissions = z
  .record(z.string(), z.enum(['none', 'view', 'edit']))
  .refine((value) => PERMISSION_AREAS.every((area) => (area.levels as readonly PermissionLevel[]).includes(value[area.id] as PermissionLevel)), say('Choose a level for every area.'))
  .transform((value) => completePermissions(value));

/** A role's AI help: none, or a service with its own model and allowance; null for the one everyone has. */
const roleAi = z
  .object({
    provider: z.enum(['anthropic', 'openai', 'gemini', 'ollama']).nullable(),
    model: z.string().trim().min(1).max(100).regex(/^[\w.:/-]+$/, 'is not a model name').optional(),
    dailyLimit: z.number().int().min(1).max(10_000).optional(),
  })
  .nullable();
const roleBody = z.object({ name: z.string().trim().min(1).max(60), permissions, ai: roleAi.optional() });
const createUser = z
  .object({
    email,
    roleId: z.string().uuid(),
    /** Somewhere outside Dakiya to reach them. Needed to send the welcome message. */
    contactEmail: email.optional(),
    /** `password`: the administrator passes on a first password. `email`: one is made up and sent to the contact address. */
    delivery: z.enum(['password', 'email']).default('password'),
    password: password.optional(),
  })
  .refine((b) => (b.delivery === 'password' ? b.password !== undefined : b.contactEmail !== undefined), say('Give a first password, or an address to send one to.'));
const changeUser = z
  .object({ roleId: z.string().uuid().optional(), disabled: z.boolean().optional(), password: password.optional(), contactEmail: z.union([email, z.literal('')]).optional(), smimeOff: z.boolean().optional() })
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'nothing to change');
const accessBody = z.object({ level: z.enum(['read', 'send', 'full']) });

interface RoleRow {
  id: string;
  name: string;
  permissions: Record<string, unknown>;
  built_in: boolean;
  is_default: boolean;
  users: number;
  ai: RoleAi | null;
}

const rolePermissions = (row: Pick<RoleRow, 'built_in' | 'permissions'>): Permissions => (row.built_in ? administratorPermissions() : completePermissions(row.permissions));
const toRole = (row: RoleRow): Role => ({ id: row.id, name: row.name, permissions: rolePermissions(row), builtIn: row.built_in, isDefault: row.is_default, users: row.users, ai: row.built_in ? null : row.ai });

/** The least each area that is not administrative offers: what a role that runs Dakiya has of them. */
function holdsNoMail(p: Permissions): boolean {
  return PERMISSION_AREAS.every((area) => ADMIN_AREAS.includes(area.id) || p[area.id] === area.levels[0]);
}

export interface AdminDeps {
  sql: Sql;
  config: Config;
  secrets: SecretBox;
  credentials: CredentialStore;
  pool: SessionPool;
  watch: { unwatch(accountId: string): Promise<void> };
  limits: ReturnType<typeof signInLimitStore>;
  /** Replaced in tests. */
  send?: (creds: MailCredentials, message: OutgoingMessage) => Promise<Buffer>;
  verifySmtp?: (creds: MailCredentials) => Promise<void>;
}

/**
 * Running Dakiya: who uses it, what their roles allow, which mailboxes the
 * organisation has and who is given them. Nothing here reads anyone's mail,
 * contacts or calendar, and what is done here is written to the audit log.
 *
 * Nobody can hand out more administrative power than they hold: not by
 * assigning a role, not by creating one, and not by changing someone who has more.
 */
export function adminRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const { sql, config } = deps;
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };
  const validId = (id: string) => z.string().uuid().safeParse(id).success;
  const tooMuch = (reply: FastifyReply, what: 'user' | 'role' | 'change' | 'delete') =>
    what === 'user' ? fail(reply, 403, 'beyond_own_role', 'Changing this user would give more say over Dakiya than your own role has.')
    : what === 'role' ? fail(reply, 403, 'beyond_own_role', 'That role would give more say over Dakiya than your own role has.')
    : what === 'change' ? fail(reply, 403, 'beyond_own_role', 'That change would give more say over Dakiya than your own role has.')
    : fail(reply, 403, 'beyond_own_role', 'Deleting that role would give more say over Dakiya than your own role has.');

  const roles = async () =>
    (
      await sql<RoleRow[]>`
        SELECT r.*, (SELECT count(*)::int FROM users u WHERE u.role_id = r.id) AS users
        FROM roles r ORDER BY r.built_in DESC, lower(r.name)`
    ).map(toRole);

  const users = async () =>
    (
      await sql<
        { id: string; email: string; role_id: string; role_name: string; built_in: boolean; permissions: Record<string, unknown>; disabled: boolean; created_at: Date; last_sign_in_at: Date | null; accounts: number; must_change_password: boolean; contact_email: string | null; totp_enabled: boolean; passkeys: number; smime_off: boolean; directory_id: string | null; disabled_by_directory: boolean }[]
      >`
        SELECT u.id, u.email, u.role_id, r.name AS role_name, r.built_in, r.permissions, u.disabled, u.created_at, u.last_sign_in_at,
          u.must_change_password, u.contact_email, u.totp_enabled, u.smime_off, u.directory_id, u.disabled_by_directory,
          (SELECT count(*)::int FROM account_access x WHERE x.user_id = u.id) AS accounts,
          (SELECT count(*)::int FROM passkeys p WHERE p.user_id = u.id) AS passkeys
        FROM users u JOIN roles r ON r.id = u.role_id ORDER BY u.created_at`
    ).map(
      (row): ManagedUser => ({
        id: row.id,
        email: row.email,
        roleId: row.role_id,
        roleName: row.role_name,
        disabled: row.disabled,
        createdAt: row.created_at.toISOString(),
        ...(row.last_sign_in_at ? { lastSignInAt: row.last_sign_in_at.toISOString() } : {}),
        accounts: row.accounts,
        mustChangePassword: row.must_change_password,
        ...(row.contact_email ? { contactEmail: row.contact_email } : {}),
        administrative: isAdministrative(rolePermissions(row)),
        twoStep: row.totp_enabled,
        passkeys: row.passkeys,
        smimeOff: row.smime_off,
        directory: row.directory_id !== null,
        disabledByDirectory: row.disabled_by_directory,
      }),
    );

  /** Administrators who can still sign in, leaving one user out of the count. */
  async function otherAdmins(exceptUserId: string): Promise<number> {
    const [row] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM users u JOIN roles r ON r.id = u.role_id
      WHERE r.built_in AND NOT u.disabled AND u.id <> ${exceptUserId}`;
    return row?.count ?? 0;
  }
  const lastAdmin = (reply: FastifyReply) => fail(reply, 400, 'last_admin', 'This is the only administrator who can sign in. Make someone else an administrator first.');

  /** The user a route is about, when the caller's role reaches as far as theirs. Replies otherwise. */
  async function manageable(request: FastifyRequest<IdParams>, reply: FastifyReply): Promise<{ target: ManagedUser; role: Role; allRoles: Role[] } | undefined> {
    const allRoles = await roles();
    const target = validId(request.params.id) ? (await users()).find((u) => u.id === request.params.id) : undefined;
    if (!target) {
      await fail(reply, 404, 'not_found', 'User not found.');
      return undefined;
    }
    const role = allRoles.find((r) => r.id === target.roleId)!;
    if (!coversAdmin(request.user.permissions, role.permissions)) {
      await tooMuch(reply, 'user');
      return undefined;
    }
    return { target, role, allRoles };
  }

  const systemMailbox = () => systemMailboxOf(sql);
  /** Whether a directory is set up, which then keeps the password and email of the users it made. */
  const directoryOn = async () => (await sql`SELECT 1 FROM settings WHERE key = 'directory'`).length > 0;

  /** Sends someone their first password. Returns why it could not be sent, if it could not. */
  async function sendWelcome(to: string, signIn: string, firstPassword: string, origin: string, lang: Language): Promise<string | undefined> {
    const problem = await sendSystemMail(deps, {
      to,
      subject: tr(lang, 'Your Dakiya sign-in'),
      text:
        tr(lang, 'An account has been set up for you on Dakiya.') + '\n\n' +
        (origin ? tr(lang, 'Sign in at: {origin}', { origin }) + '\n' : '') +
        tr(lang, 'Email: {email}', { email: signIn }) + '\n' +
        tr(lang, 'First password: {password}', { password: firstPassword }) + '\n\n' +
        tr(lang, 'You will be asked to choose your own password the first time you sign in. Until you do, this one works only for that.') + '\n',
    });
    if (!problem || problem.startsWith('No mailbox')) return problem;
    return filled(say('The welcome message could not be sent: {reason}'), { reason: problem });
  }


  // ---- Users ----

  app.get('/api/admin/users', auth, async () => ({ users: await users() }));

  app.post('/api/admin/users', auth, async (request, reply) => {
    const body = parseBody(createUser, request.body, reply);
    if (!body) return reply;
    const role = (await roles()).find((r) => r.id === body.roleId);
    if (!role) return fail(reply, 404, 'not_found', 'Role not found.');
    if (!coversAdmin(request.user.permissions, role.permissions)) return tooMuch(reply, 'role');
    const [taken] = await sql`SELECT 1 FROM users WHERE email = ${body.email}`;
    if (taken) return fail(reply, 409, 'email_taken', 'There is already a user with this email.');

    // Either way the first password is one somebody else knows, so it must be replaced at the first sign-in.
    const first = body.delivery === 'email' ? randomBytes(9).toString('base64url') : body.password!;
    if (body.delivery === 'email') {
      // In the language of whoever made the sign-in: the new person has not said theirs yet.
      const [maker] = await sql<{ language: string | null }[]>`SELECT language FROM users WHERE id = ${request.user.id}`;
      const problem = await sendWelcome(body.contactEmail!, body.email, first, request.headers.origin ?? config.PUBLIC_URL ?? '', asLanguage(maker?.language));
      if (problem) return fail(reply, 400, 'welcome_not_sent', problem);
    }
    await sql`
      INSERT INTO users (email, password_hash, role_id, must_change_password, contact_email)
      VALUES (${body.email}, ${await hashPassword(first)}, ${role.id}, true, ${body.contactEmail ?? null})`;
    await audit(sql, request.user, 'user.created', body.email, { role: role.name, firstPassword: body.delivery === 'email' ? 'sent by email' : 'given by hand' });
    return reply.code(201).send({ users: await users() });
  });

  /** Changes a user's role or contact address, disables or enables them, or sets a new first password for them. */
  app.patch<IdParams>('/api/admin/users/:id', auth, async (request, reply) => {
    const body = parseBody(changeUser, request.body, reply);
    if (!body) return reply;
    const found = await manageable(request, reply);
    if (!found) return reply;
    const { target, role: current, allRoles } = found;

    const next = body.roleId === undefined ? current : allRoles.find((r) => r.id === body.roleId);
    if (!next) return fail(reply, 404, 'not_found', 'Role not found.');
    if (!coversAdmin(request.user.permissions, next.permissions)) return tooMuch(reply, 'role');
    const self = target.id === request.user.id;
    if (self && body.disabled) return fail(reply, 400, 'own_user', 'You cannot disable yourself.');
    if (self && body.password !== undefined) return fail(reply, 400, 'own_user', 'Change your own password under Password, where your current one is asked for.');
    if (body.password !== undefined && target.directory && (await directoryOn())) return fail(reply, 400, 'directory_user', 'This user signs in with the directory, which keeps their password and email.');
    // Whoever runs Dakiya holds no mail. Someone with mailboxes has to give them up before taking such a role.
    if (isAdministrative(next.permissions) && !isAdministrative(current.permissions) && target.accounts > 0) {
      return fail(reply, 400, 'has_mail', '{email} has mail accounts. An administrative role holds no mail: remove their accounts first, or give them a separate sign-in for administration.', { email: target.email });
    }
    const losesAdmin = current.builtIn && !target.disabled && (!next.builtIn || body.disabled === true);
    if (losesAdmin && (await otherAdmins(target.id)) === 0) return lastAdmin(reply);

    await sql`
      UPDATE users SET
        role_id = ${next.id},
        disabled = ${body.disabled ?? target.disabled},
        -- Disabled or enabled by hand, it is an administrator's choice from now on, not the directory's.
        disabled_by_directory = disabled_by_directory AND ${body.disabled === undefined},
        contact_email = ${body.contactEmail === undefined ? (target.contactEmail ?? null) : body.contactEmail || null},
        password_hash = coalesce(${body.password === undefined ? null : await hashPassword(body.password)}, password_hash),
        must_change_password = must_change_password OR ${body.password !== undefined},
        smime_off = ${body.smimeOff ?? target.smimeOff}
      WHERE id = ${target.id}`;
    // A disabled user, or one whose password was replaced, is signed out wherever they are.
    if (body.disabled || body.password !== undefined) {
      await sql`DELETE FROM sessions WHERE user_id = ${target.id}`;
      await sql`DELETE FROM trusted_browsers WHERE user_id = ${target.id}`;
    }
    // A link to choose a new password, already sent, would undo a password just set, and should not still work once
    // the address it went to is no longer theirs.
    if (body.disabled || body.password !== undefined || (body.contactEmail !== undefined && (body.contactEmail || null) !== (target.contactEmail ?? null))) {
      await sql`DELETE FROM password_resets WHERE user_id = ${target.id}`;
    }
    // A password replaced is often a sign-in someone else had: what they may have set up keeps no way in either.
    if (body.password !== undefined) await takeBackAppAccess(target.id);
    if (next.id !== current.id) await audit(sql, request.user, 'user.role_changed', target.email, { from: current.name, to: next.name });
    if (body.disabled !== undefined && body.disabled !== target.disabled) await audit(sql, request.user, body.disabled ? 'user.disabled' : 'user.enabled', target.email);
    if (body.smimeOff !== undefined && body.smimeOff !== target.smimeOff) await audit(sql, request.user, body.smimeOff ? 'user.smime_off' : 'user.smime_on', target.email);
    // Whoever can no longer answer the mailbox's mail gives back the conversations they had.
    // Whoever was just given a mailbox sees its conversations as its team merged them.
    await applyTeamMerges(sql);
    if (body.password !== undefined) {
      await audit(sql, request.user, 'user.password_reset', target.email);
      await securityEvent(sql, target.id, 'password_reset');
    }
    return { users: await users() };
  });

  /**
   * Changes the email a user signs in with. Its own permission, apart from the rest of managing users:
   * whoever can do this can redirect a sign-in, so not everyone who resets passwords should.
   */
  app.patch<IdParams>('/api/admin/users/:id/email', auth, async (request, reply) => {
    const body = parseBody(z.object({ email }), request.body, reply);
    if (!body) return reply;
    const found = await manageable(request, reply);
    if (!found) return reply;
    if (body.email === found.target.email) return { users: await users() };
    if (found.target.directory && (await directoryOn())) return fail(reply, 400, 'directory_user', 'This user signs in with the directory, which keeps their password and email.');
    const [taken] = await sql`SELECT 1 FROM users WHERE email = ${body.email}`;
    if (taken) return fail(reply, 409, 'email_taken', 'There is already a user with this email.');
    await sql`UPDATE users SET email = ${body.email} WHERE id = ${found.target.id}`;
    await audit(sql, request.user, 'user.email_changed', body.email, { was: found.target.email });
    return { users: await users() };
  });

  /** Turns off a user's two-step sign-in, for someone who lost their phone and their recovery codes. They are signed out. */
  app.post<IdParams>('/api/admin/users/:id/two-step/reset', auth, async (request, reply) => {
    const found = await manageable(request, reply);
    if (!found) return reply;
    if (found.target.id === request.user.id) return fail(reply, 400, 'own_user', 'Turn your own two-step sign-in off under Security, where your password is asked for.');
    await sql.begin(async (tx) => {
      await tx`UPDATE users SET totp_enabled = false, totp_secret_enc = NULL, totp_last_step = -1 WHERE id = ${found.target.id}`;
      await tx`DELETE FROM recovery_codes WHERE user_id = ${found.target.id}`;
      await tx`DELETE FROM sessions WHERE user_id = ${found.target.id}`;
      await tx`DELETE FROM trusted_browsers WHERE user_id = ${found.target.id}`;
    });
    await audit(sql, request.user, 'user.two_step_reset', found.target.email);
    await securityEvent(sql, found.target.id, 'two_step_reset');
    return { users: await users() };
  });

  /** A user's sign-ins: where they are signed in now, and their recent sign-ins and failed attempts. */
  app.get<IdParams>('/api/admin/users/:id/activity', auth, async (request, reply) => {
    const found = await manageable(request, reply);
    if (!found) return reply;
    return loadActivity(sql, found.target.id, currentHash(request));
  });

  /** Signs a user out of one browser, such as one left signed in on a shared computer. */
  app.delete<{ Params: { id: string; session: string } }>('/api/admin/users/:id/sessions/:session', auth, async (request, reply) => {
    const found = await manageable(request, reply);
    if (!found) return reply;
    if (request.params.session === currentHash(request)) return fail(reply, 400, 'current_session', 'This is the browser you are using. Sign out instead.');
    const ended = await sql`DELETE FROM sessions WHERE token_hash = ${request.params.session} AND user_id = ${found.target.id} RETURNING 1`;
    if (ended.length === 0) return fail(reply, 404, 'not_found', 'That sign-in has already ended.');
    await audit(sql, request.user, 'user.session_ended', found.target.email);
    await securityEvent(sql, found.target.id, 'signed_out_by_admin');
    return reply.code(204).send();
  });

  /**
   * Takes back the app passwords (calendar and contacts apps), AI agent keys, passkeys, linked Google account and unused
   * links to choose a new password of a user, which a browser's sign-out leaves working. Used when an administrator replaces a password or signs
   * someone out everywhere; a person changing their own password keeps their app passwords and keys, so that doing so
   * does not stop their phone.
   */
  async function takeBackAppAccess(userId: string): Promise<void> {
    await sql`DELETE FROM app_passwords WHERE user_id = ${userId}`;
    await sql`DELETE FROM agent_tokens WHERE user_id = ${userId}`;
    await sql`DELETE FROM passkeys WHERE user_id = ${userId}`;
    await sql`UPDATE users SET google_sub = NULL, google_email = NULL WHERE id = ${userId}`;
    await sql`DELETE FROM password_resets WHERE user_id = ${userId}`;
  }

  /** Signs a user out of every browser, and takes back their app passwords and agent keys. */
  app.post<IdParams>('/api/admin/users/:id/sign-out', auth, async (request, reply) => {
    const found = await manageable(request, reply);
    if (!found) return reply;
    await sql`DELETE FROM sessions WHERE user_id = ${found.target.id}`;
    await takeBackAppAccess(found.target.id);
    await audit(sql, request.user, 'user.signed_out', found.target.email);
    await securityEvent(sql, found.target.id, 'signed_out_by_admin');
    return reply.code(204).send();
  });

  /** Deletes a user and everything of theirs kept by Dakiya. Mail on the mail server, and organisation mailboxes, are not touched. */
  app.delete<IdParams>('/api/admin/users/:id', auth, async (request, reply) => {
    const found = await manageable(request, reply);
    if (!found) return reply;
    const { target, role } = found;
    if (target.id === request.user.id) return fail(reply, 400, 'own_user', 'You cannot delete yourself.');
    if (role.builtIn && !target.disabled && (await otherAdmins(target.id)) === 0) return lastAdmin(reply);
    // The connections to mailboxes they connected themselves go with them and must be closed.
    const personal = await sql<{ id: string }[]>`SELECT id FROM accounts WHERE user_id = ${target.id}`;
    const files = await sql<{ stored_as: string }[]>`SELECT stored_as FROM shared_files WHERE user_id = ${target.id}`;
    await sql`DELETE FROM users WHERE id = ${target.id}`;
    for (const { id } of personal) await release(id);
    // Their files sent as links go from the disk too, not only from the list.
    await removeLinkFiles(config, files.map((f) => f.stored_as), request.log);
    await audit(sql, request.user, 'user.deleted', target.email);
    return { users: await users() };
  });

  /** Stops everything running for a mailbox that no longer exists. */
  async function release(accountId: string): Promise<void> {
    await deps.watch.unwatch(accountId);
    deps.credentials.forget(accountId);
    await deps.pool.drop(accountId);
  }

  // ---- Organisation mailboxes ----

  const mailboxes = async (): Promise<OrgMailbox[]> => {
    const rows = await sql<{ id: string; address: string; display_name: string; color: string; keep: AccountKeep; auth_type: string; username: string; imap_host: string; imap_port: number; imap_security: ConnectionSecurity; smtp_host: string; smtp_port: number; smtp_security: ConnectionSecurity; last_sync_at: Date | null; last_error: string | null; empty_trash_days: number | null; kind: AccountKind; attribution: Attribution; attribution_template: string }[]>`
      SELECT id, address, display_name, color, keep, empty_trash_days, kind, attribution, attribution_template, auth_type, username, imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security, last_sync_at, last_error
      FROM accounts WHERE user_id IS NULL ORDER BY lower(address)`;
    const grants = await sql<{ account_id: string; user_id: string; email: string; level: AccessLevel }[]>`
      SELECT x.account_id, x.user_id, u.email, x.level FROM account_grants x JOIN users u ON u.id = x.user_id
      JOIN accounts a ON a.id = x.account_id WHERE a.user_id IS NULL ORDER BY u.email`;
    const groupGrants = await sql<{ account_id: string; group_id: string; name: string; level: AccessLevel }[]>`
      SELECT x.account_id, x.group_id, g.name, x.level FROM account_group_grants x JOIN groups g ON g.id = x.group_id ORDER BY lower(g.name)`;
    return rows.map((row) => ({
      id: row.id,
      address: row.address,
      displayName: row.display_name,
      color: row.color,
      keep: row.keep,
      ...(row.empty_trash_days ? { emptyTrashDays: row.empty_trash_days } : {}),
      ...(row.auth_type === 'password'
        ? {
            connection: {
              username: row.username,
              imap: { host: row.imap_host, port: row.imap_port, security: row.imap_security },
              smtp: { host: row.smtp_host, port: row.smtp_port, security: row.smtp_security },
            },
          }
        : {}),
      ...(row.last_sync_at ? { lastSyncAt: row.last_sync_at.toISOString() } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      access: grants.filter((g) => g.account_id === row.id).map((g) => ({ userId: g.user_id, email: g.email, level: g.level })),
      groups: groupGrants.filter((g) => g.account_id === row.id).map((g) => ({ groupId: g.group_id, name: g.name, level: g.level })),
      kind: row.kind,
      attribution: row.attribution,
      attributionTemplate: row.attribution_template,
    }));
  };
  const orgMailbox = async (id: string) => (validId(id) ? (await sql<{ id: string; address: string }[]>`SELECT id, address FROM accounts WHERE id = ${id} AND user_id IS NULL`)[0] : undefined);
  const noMailbox = (reply: FastifyReply) => fail(reply, 404, 'not_found', 'Mailbox not found.');

  /** The organisation's mailboxes and who has each. Connecting one is done by the account routes, under this same address. */
  app.get('/api/admin/mailboxes', auth, async () => ({ mailboxes: await mailboxes() }));

  /**
   * How a mailbox's replies say who sent them: a line at the top of its signature, the name they come from, both, or
   * not at all. The name follows a pattern of the mailbox's name and the sender's; it may not carry an address or a
   * domain, which would read as another sender. Microsoft mailboxes keep their own name whatever is set.
   */
  app.put<IdParams>('/api/admin/mailboxes/:id/attribution', auth, async (request, reply) => {
    const body = parseBody(
      z.object({
        attribution: z.enum(['off', 'signature', 'display_name', 'both']),
        template: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .refine((t) => t.includes('{name}'), 'must contain {name}')
          .refine((t) => !/[@\r\n]/.test(t) && !/[a-z0-9-]+\.[a-z]{2,}/i.test(t.replace(/\{(name|mailbox)\}/g, '')), 'must not contain an address or a domain')
          .optional(),
      }),
      request.body,
      reply,
    );
    if (!body) return reply;
    const mailbox = await orgMailbox(request.params.id);
    if (!mailbox) return noMailbox(reply);
    await sql`
      UPDATE accounts SET attribution = ${body.attribution}, attribution_template = coalesce(${body.template ?? null}, attribution_template)
      WHERE id = ${mailbox.id}`;
    await audit(sql, request.user, 'mailbox.attribution', mailbox.address, { attribution: body.attribution, template: body.template ?? null });
    return { mailboxes: await mailboxes() };
  });

  /** Removes a mailbox from Dakiya for everyone. The mailbox itself, on its mail server, is untouched. */
  app.delete<IdParams>('/api/admin/mailboxes/:id', auth, async (request, reply) => {
    const mailbox = await orgMailbox(request.params.id);
    if (!mailbox) return noMailbox(reply);
    await sql`DELETE FROM accounts WHERE id = ${mailbox.id}`;
    await release(mailbox.id);
    await audit(sql, request.user, 'mailbox.removed', mailbox.address);
    return { mailboxes: await mailboxes() };
  });

  /** Gives a user a mailbox, or changes how far they may use it. */
  app.put<{ Params: { id: string; userId: string } }>('/api/admin/mailboxes/:id/access/:userId', auth, async (request, reply) => {
    const body = parseBody(accessBody, request.body, reply);
    if (!body) return reply;
    const mailbox = await orgMailbox(request.params.id);
    if (!mailbox) return noMailbox(reply);
    const target = validId(request.params.userId) ? (await users()).find((u) => u.id === request.params.userId) : undefined;
    if (!target) return fail(reply, 404, 'not_found', 'User not found.');
    if (target.administrative) return fail(reply, 400, 'administrative', '{email} runs Dakiya, and such a sign-in holds no mail. Give the mailbox to an ordinary user.', { email: target.email });
    const [before] = await sql<{ level: AccessLevel }[]>`SELECT level FROM account_grants WHERE account_id = ${mailbox.id} AND user_id = ${target.id}`;
    await sql`
      INSERT INTO account_grants (account_id, user_id, level) VALUES (${mailbox.id}, ${target.id}, ${body.level})
      ON CONFLICT (account_id, user_id) DO UPDATE SET level = EXCLUDED.level`;
    if (before?.level !== body.level) await audit(sql, request.user, before ? 'mailbox.access_changed' : 'mailbox.access_given', mailbox.address, { user: target.email, level: body.level, ...(before ? { was: before.level } : {}) });
    // Whoever can no longer answer the mailbox's mail gives back the conversations they had.
    // Whoever was just given a mailbox sees its conversations as its team merged them.
    await applyTeamMerges(sql);
    return { mailboxes: await mailboxes() };
  });

  /** Takes a mailbox away from a user. Their drafts written from it stay with them, unsendable. */
  app.delete<{ Params: { id: string; userId: string } }>('/api/admin/mailboxes/:id/access/:userId', auth, async (request, reply) => {
    const mailbox = await orgMailbox(request.params.id);
    if (!mailbox) return noMailbox(reply);
    const removed = validId(request.params.userId)
      ? await sql<{ email: string }[]>`
          DELETE FROM account_grants x USING users u
          WHERE x.account_id = ${mailbox.id} AND x.user_id = ${request.params.userId} AND u.id = x.user_id RETURNING u.email`
      : [];
    if (removed[0]) await audit(sql, request.user, 'mailbox.access_removed', mailbox.address, { user: removed[0].email });
    // Whoever can no longer answer the mailbox's mail gives back the conversations they had.
    // Whoever was just given a mailbox sees its conversations as its team merged them.
    await applyTeamMerges(sql);
    return { mailboxes: await mailboxes() };
  });

  // ---- Organisation calendars ----

  const calendarBody = z.object({ name: z.string().trim().min(1).max(60), color: z.string().regex(/^#[0-9a-f]{6}$/i) });
  const orgCalendars = async (): Promise<OrgCalendar[]> => {
    const rows = await sql<{ id: string; name: string; color: string }[]>`SELECT id, name, color FROM calendars WHERE user_id IS NULL ORDER BY lower(name)`;
    const grants = await sql<{ calendar_id: string; user_id: string; email: string; level: 'view' | 'edit' }[]>`
      SELECT x.calendar_id, x.user_id, u.email, x.level FROM calendar_grants x JOIN users u ON u.id = x.user_id
      JOIN calendars c ON c.id = x.calendar_id WHERE c.user_id IS NULL ORDER BY u.email`;
    const groupGrants = await sql<{ calendar_id: string; group_id: string; name: string; level: 'view' | 'edit' }[]>`
      SELECT x.calendar_id, x.group_id, g.name, x.level FROM calendar_group_grants x JOIN groups g ON g.id = x.group_id ORDER BY lower(g.name)`;
    return rows.map((row) => ({
      ...row,
      access: grants.filter((g) => g.calendar_id === row.id).map((g) => ({ userId: g.user_id, email: g.email, level: g.level })),
      groups: groupGrants.filter((g) => g.calendar_id === row.id).map((g) => ({ groupId: g.group_id, name: g.name, level: g.level })),
    }));
  };
  const orgCalendar = async (id: string) => (validId(id) ? (await sql<{ id: string; name: string }[]>`SELECT id, name FROM calendars WHERE id = ${id} AND user_id IS NULL`)[0] : undefined);
  const noCalendar = (reply: FastifyReply) => fail(reply, 404, 'not_found', 'Calendar not found.');

  /** The organisation's calendars and who has each. Their events are not shown here. */
  app.get('/api/admin/calendars', auth, async () => ({ calendars: await orgCalendars() }));

  app.post('/api/admin/calendars', auth, async (request, reply) => {
    const body = parseBody(calendarBody, request.body, reply);
    if (!body) return reply;
    if ((await orgCalendars()).length >= 100) return fail(reply, 400, 'limit_reached', 'There can be 100 organisation calendars at most.');
    // Counted again as it is kept, one at a time, so that calendars made at once cannot pass the limit.
    const kept = await oneAtATime(sql, 'org_calendars', '', async (tx) => {
      const [held] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM calendars WHERE user_id IS NULL`;
      if ((held?.n ?? 0) >= 100) return false;
      await tx`INSERT INTO calendars (user_id, name, color) VALUES (NULL, ${body.name}, ${body.color.toLowerCase()})`;
      return true;
    });
    if (!kept) return fail(reply, 400, 'limit_reached', 'There can be 100 organisation calendars at most.');
    await audit(sql, request.user, 'calendar.created', body.name);
    return reply.code(201).send({ calendars: await orgCalendars() });
  });

  app.put<IdParams>('/api/admin/calendars/:id', auth, async (request, reply) => {
    const body = parseBody(calendarBody, request.body, reply);
    if (!body) return reply;
    const calendar = await orgCalendar(request.params.id);
    if (!calendar) return noCalendar(reply);
    await sql`UPDATE calendars SET name = ${body.name}, color = ${body.color.toLowerCase()} WHERE id = ${calendar.id}`;
    if (calendar.name !== body.name) await audit(sql, request.user, 'calendar.renamed', body.name, { was: calendar.name });
    return { calendars: await orgCalendars() };
  });

  /** Deletes a calendar and every event in it, for everyone. */
  app.delete<IdParams>('/api/admin/calendars/:id', auth, async (request, reply) => {
    const calendar = await orgCalendar(request.params.id);
    if (!calendar) return noCalendar(reply);
    await sql`DELETE FROM calendars WHERE id = ${calendar.id}`;
    await audit(sql, request.user, 'calendar.deleted', calendar.name);
    return { calendars: await orgCalendars() };
  });

  /** Gives a user a calendar, to see or to change, or alters which. */
  app.put<{ Params: { id: string; userId: string } }>('/api/admin/calendars/:id/access/:userId', auth, async (request, reply) => {
    const body = parseBody(z.object({ level: z.enum(['view', 'edit']) }), request.body, reply);
    if (!body) return reply;
    const calendar = await orgCalendar(request.params.id);
    if (!calendar) return noCalendar(reply);
    const target = validId(request.params.userId) ? (await users()).find((u) => u.id === request.params.userId) : undefined;
    if (!target) return fail(reply, 404, 'not_found', 'User not found.');
    if (target.administrative) return fail(reply, 400, 'administrative', '{email} runs Dakiya, and such a sign-in has no calendar. Give it to an ordinary user.', { email: target.email });
    const [before] = await sql<{ level: string }[]>`SELECT level FROM calendar_grants WHERE calendar_id = ${calendar.id} AND user_id = ${target.id}`;
    await sql`
      INSERT INTO calendar_grants (calendar_id, user_id, level) VALUES (${calendar.id}, ${target.id}, ${body.level})
      ON CONFLICT (calendar_id, user_id) DO UPDATE SET level = EXCLUDED.level`;
    if (before?.level !== body.level) await audit(sql, request.user, before ? 'calendar.access_changed' : 'calendar.access_given', calendar.name, { user: target.email, level: body.level, ...(before ? { was: before.level } : {}) });
    return { calendars: await orgCalendars() };
  });

  app.delete<{ Params: { id: string; userId: string } }>('/api/admin/calendars/:id/access/:userId', auth, async (request, reply) => {
    const calendar = await orgCalendar(request.params.id);
    if (!calendar) return noCalendar(reply);
    const removed = validId(request.params.userId)
      ? await sql<{ email: string }[]>`
          DELETE FROM calendar_grants x USING users u
          WHERE x.calendar_id = ${calendar.id} AND x.user_id = ${request.params.userId} AND u.id = x.user_id RETURNING u.email`
      : [];
    if (removed[0]) await audit(sql, request.user, 'calendar.access_removed', calendar.name, { user: removed[0].email });
    return { calendars: await orgCalendars() };
  });

  // ---- Groups ----

  const groups = async (): Promise<Group[]> => {
    const rows = await sql<{ id: string; name: string }[]>`SELECT id, name FROM groups ORDER BY lower(name)`;
    const members = await sql<{ group_id: string; user_id: string; email: string }[]>`
      SELECT m.group_id, m.user_id, u.email FROM group_members m JOIN users u ON u.id = m.user_id ORDER BY u.email`;
    return rows.map((row) => ({ ...row, members: members.filter((m) => m.group_id === row.id).map((m) => ({ userId: m.user_id, email: m.email })) }));
  };
  const group = async (id: string) => (validId(id) ? (await sql<{ id: string; name: string }[]>`SELECT id, name FROM groups WHERE id = ${id}`)[0] : undefined);
  const noGroup = (reply: FastifyReply) => fail(reply, 404, 'not_found', 'Group not found.');
  const groupBody = z.object({ name: z.string().trim().min(1).max(60) });
  const nameTaken = async (name: string, exceptId?: string) =>
    (await sql`SELECT 1 FROM groups WHERE lower(name) = ${name.toLowerCase()} ${exceptId ? sql`AND id <> ${exceptId}` : sql``}`).length > 0;

  app.get('/api/admin/groups', auth, async () => ({ groups: await groups() }));

  app.post('/api/admin/groups', auth, async (request, reply) => {
    const body = parseBody(groupBody, request.body, reply);
    if (!body) return reply;
    if (await nameTaken(body.name)) return fail(reply, 409, 'exists', 'There is already a group with that name.');
    await sql`INSERT INTO groups (name) VALUES (${body.name})`;
    await audit(sql, request.user, 'group.created', body.name);
    return reply.code(201).send({ groups: await groups() });
  });

  app.put<IdParams>('/api/admin/groups/:id', auth, async (request, reply) => {
    const body = parseBody(groupBody, request.body, reply);
    if (!body) return reply;
    const found = await group(request.params.id);
    if (!found) return noGroup(reply);
    if (await nameTaken(body.name, found.id)) return fail(reply, 409, 'exists', 'There is already a group with that name.');
    await sql`UPDATE groups SET name = ${body.name} WHERE id = ${found.id}`;
    if (found.name !== body.name) await audit(sql, request.user, 'group.renamed', body.name, { was: found.name });
    return { groups: await groups() };
  });

  /** Deletes a group. Its members lose whatever they had only through it. */
  app.delete<IdParams>('/api/admin/groups/:id', auth, async (request, reply) => {
    const found = await group(request.params.id);
    if (!found) return noGroup(reply);
    await sql`DELETE FROM groups WHERE id = ${found.id}`;
    await audit(sql, request.user, 'group.deleted', found.name);
    // Whoever can no longer answer the mailbox's mail gives back the conversations they had.
    // Whoever was just given a mailbox sees its conversations as its team merged them.
    await applyTeamMerges(sql);
    return { groups: await groups() };
  });

  /** Puts a user in a group. They gain everything given to it at once. */
  app.put<{ Params: { id: string; userId: string } }>('/api/admin/groups/:id/members/:userId', auth, async (request, reply) => {
    const found = await group(request.params.id);
    if (!found) return noGroup(reply);
    const target = validId(request.params.userId) ? (await users()).find((u) => u.id === request.params.userId) : undefined;
    if (!target) return fail(reply, 404, 'not_found', 'User not found.');
    // Groups are how mail and calendars are handed out, and whoever runs Dakiya holds neither.
    if (target.administrative) return fail(reply, 400, 'administrative', '{email} runs Dakiya, and such a sign-in holds no mail or calendar, so it cannot be in a group.', { email: target.email });
    const added = await sql`INSERT INTO group_members (group_id, user_id) VALUES (${found.id}, ${target.id}) ON CONFLICT DO NOTHING RETURNING 1`;
    if (added.length) await audit(sql, request.user, 'group.member_added', found.name, { user: target.email });
    return { groups: await groups() };
  });

  app.delete<{ Params: { id: string; userId: string } }>('/api/admin/groups/:id/members/:userId', auth, async (request, reply) => {
    const found = await group(request.params.id);
    if (!found) return noGroup(reply);
    const removed = validId(request.params.userId)
      ? await sql<{ email: string }[]>`
          DELETE FROM group_members m USING users u WHERE m.group_id = ${found.id} AND m.user_id = ${request.params.userId} AND u.id = m.user_id RETURNING u.email`
      : [];
    if (removed[0]) await audit(sql, request.user, 'group.member_removed', found.name, { user: removed[0].email });
    // Whoever can no longer answer the mailbox's mail gives back the conversations they had.
    // Whoever was just given a mailbox sees its conversations as its team merged them.
    await applyTeamMerges(sql);
    return { groups: await groups() };
  });

  /** Gives a mailbox to everyone in a group, or changes how far they may use it. */
  app.put<{ Params: { id: string; groupId: string } }>('/api/admin/mailboxes/:id/groups/:groupId', auth, async (request, reply) => {
    const body = parseBody(accessBody, request.body, reply);
    if (!body) return reply;
    const mailbox = await orgMailbox(request.params.id);
    if (!mailbox) return noMailbox(reply);
    const found = await group(request.params.groupId);
    if (!found) return noGroup(reply);
    const [before] = await sql<{ level: string }[]>`SELECT level FROM account_group_grants WHERE account_id = ${mailbox.id} AND group_id = ${found.id}`;
    await sql`
      INSERT INTO account_group_grants (account_id, group_id, level) VALUES (${mailbox.id}, ${found.id}, ${body.level})
      ON CONFLICT (account_id, group_id) DO UPDATE SET level = EXCLUDED.level`;
    if (before?.level !== body.level) await audit(sql, request.user, before ? 'mailbox.access_changed' : 'mailbox.access_given', mailbox.address, { group: found.name, level: body.level, ...(before ? { was: before.level } : {}) });
    // Whoever can no longer answer the mailbox's mail gives back the conversations they had.
    // Whoever was just given a mailbox sees its conversations as its team merged them.
    await applyTeamMerges(sql);
    return { mailboxes: await mailboxes() };
  });

  app.delete<{ Params: { id: string; groupId: string } }>('/api/admin/mailboxes/:id/groups/:groupId', auth, async (request, reply) => {
    const mailbox = await orgMailbox(request.params.id);
    if (!mailbox) return noMailbox(reply);
    const found = await group(request.params.groupId);
    const removed = found ? await sql`DELETE FROM account_group_grants WHERE account_id = ${mailbox.id} AND group_id = ${found.id} RETURNING 1` : [];
    if (found && removed.length) await audit(sql, request.user, 'mailbox.access_removed', mailbox.address, { group: found.name });
    // Whoever can no longer answer the mailbox's mail gives back the conversations they had.
    // Whoever was just given a mailbox sees its conversations as its team merged them.
    await applyTeamMerges(sql);
    return { mailboxes: await mailboxes() };
  });

  /** Gives a calendar to everyone in a group, to see or to change. */
  app.put<{ Params: { id: string; groupId: string } }>('/api/admin/calendars/:id/groups/:groupId', auth, async (request, reply) => {
    const body = parseBody(z.object({ level: z.enum(['view', 'edit']) }), request.body, reply);
    if (!body) return reply;
    const calendar = await orgCalendar(request.params.id);
    if (!calendar) return noCalendar(reply);
    const found = await group(request.params.groupId);
    if (!found) return noGroup(reply);
    const [before] = await sql<{ level: string }[]>`SELECT level FROM calendar_group_grants WHERE calendar_id = ${calendar.id} AND group_id = ${found.id}`;
    await sql`
      INSERT INTO calendar_group_grants (calendar_id, group_id, level) VALUES (${calendar.id}, ${found.id}, ${body.level})
      ON CONFLICT (calendar_id, group_id) DO UPDATE SET level = EXCLUDED.level`;
    if (before?.level !== body.level) await audit(sql, request.user, before ? 'calendar.access_changed' : 'calendar.access_given', calendar.name, { group: found.name, level: body.level, ...(before ? { was: before.level } : {}) });
    return { calendars: await orgCalendars() };
  });

  app.delete<{ Params: { id: string; groupId: string } }>('/api/admin/calendars/:id/groups/:groupId', auth, async (request, reply) => {
    const calendar = await orgCalendar(request.params.id);
    if (!calendar) return noCalendar(reply);
    const found = await group(request.params.groupId);
    const removed = found ? await sql`DELETE FROM calendar_group_grants WHERE calendar_id = ${calendar.id} AND group_id = ${found.id} RETURNING 1` : [];
    if (found && removed.length) await audit(sql, request.user, 'calendar.access_removed', calendar.name, { group: found.name });
    return { calendars: await orgCalendars() };
  });

  // ---- Organisation address books ----

  const bookBody = z.object({ name: z.string().trim().min(1).max(60) });
  const viewOrEdit = z.object({ level: z.enum(['view', 'edit']) });
  const addressBooks = async (): Promise<OrgAddressBook[]> => {
    const rows = await sql<{ id: string; name: string; contacts: number; directory: boolean }[]>`
      SELECT b.id, b.name, b.directory, (SELECT count(*)::int FROM contacts c WHERE c.book_id = b.id) AS contacts FROM address_books b ORDER BY lower(b.name)`;
    const grants = await sql<{ book_id: string; user_id: string; email: string; level: 'view' | 'edit' }[]>`
      SELECT x.book_id, x.user_id, u.email, x.level FROM address_book_grants x JOIN users u ON u.id = x.user_id ORDER BY u.email`;
    const groupGrants = await sql<{ book_id: string; group_id: string; name: string; level: 'view' | 'edit' }[]>`
      SELECT x.book_id, x.group_id, g.name, x.level FROM address_book_group_grants x JOIN groups g ON g.id = x.group_id ORDER BY lower(g.name)`;
    return rows.map((row) => ({
      ...row,
      access: grants.filter((g) => g.book_id === row.id).map((g) => ({ userId: g.user_id, email: g.email, level: g.level })),
      groups: groupGrants.filter((g) => g.book_id === row.id).map((g) => ({ groupId: g.group_id, name: g.name, level: g.level })),
    }));
  };
  const addressBook = async (id: string) => (validId(id) ? (await sql<{ id: string; name: string }[]>`SELECT id, name FROM address_books WHERE id = ${id}`)[0] : undefined);
  const noBook = (reply: FastifyReply) => fail(reply, 404, 'not_found', 'Address book not found.');
  const bookNameTaken = async (name: string, exceptId?: string) =>
    (await sql`SELECT 1 FROM address_books WHERE lower(name) = ${name.toLowerCase()} ${exceptId ? sql`AND id <> ${exceptId}` : sql``}`).length > 0;

  /** The shared address books and who has each. The contacts in them are not shown here. */
  app.get('/api/admin/address-books', auth, async () => ({ books: await addressBooks() }));

  app.post('/api/admin/address-books', auth, async (request, reply) => {
    const body = parseBody(bookBody, request.body, reply);
    if (!body) return reply;
    if (await bookNameTaken(body.name)) return fail(reply, 409, 'exists', 'There is already an address book with that name.');
    await sql`INSERT INTO address_books (name) VALUES (${body.name})`;
    await audit(sql, request.user, 'address_book.created', body.name);
    return reply.code(201).send({ books: await addressBooks() });
  });

  app.put<IdParams>('/api/admin/address-books/:id', auth, async (request, reply) => {
    const body = parseBody(bookBody, request.body, reply);
    if (!body) return reply;
    const book = await addressBook(request.params.id);
    if (!book) return noBook(reply);
    if (await bookNameTaken(body.name, book.id)) return fail(reply, 409, 'exists', 'There is already an address book with that name.');
    await sql`UPDATE address_books SET name = ${body.name} WHERE id = ${book.id}`;
    if (book.name !== body.name) await audit(sql, request.user, 'address_book.renamed', body.name, { was: book.name });
    return { books: await addressBooks() };
  });

  /** Deletes an address book and every contact in it, for everyone. */
  app.delete<IdParams>('/api/admin/address-books/:id', auth, async (request, reply) => {
    const book = await addressBook(request.params.id);
    if (!book) return noBook(reply);
    await sql`DELETE FROM address_books WHERE id = ${book.id}`;
    await audit(sql, request.user, 'address_book.deleted', book.name);
    return { books: await addressBooks() };
  });

  /**
   * Puts a starting list into a shared address book from a vCard file. An administrator can add to a book
   * this way without being able to read it: nothing already in the book is returned or changed.
   */
  app.post<IdParams>('/api/admin/address-books/:id/import', { ...auth, bodyLimit: 5 * 1024 * 1024 }, async (request, reply) => {
    const body = parseBody(z.object({ vcard: z.string().max(5 * 1024 * 1024) }), request.body, reply);
    if (!body) return reply;
    const book = await addressBook(request.params.id);
    if (book && (await sql`SELECT 1 FROM address_books WHERE id = ${book.id} AND directory`).length) return fail(reply, 400, 'directory_book', 'The directory keeps this address book: change its people there.');
    if (!book) return noBook(reply);
    const cards = parseVcards(body.vcard).flatMap((card) => {
      const parsed = contactBody.safeParse(card);
      return parsed.success ? [parsed.data] : [];
    });
    const [total] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM contacts WHERE book_id = ${book.id}`;
    const room = Math.max(0, MAX_CONTACTS - (total?.count ?? 0));
    let added = 0;
    for (const card of cards.slice(0, room)) {
      const inserted = await sql`
        INSERT INTO contacts (book_id, name, email, phone, company, notes, job_title, address, website, birthday, more_emails, more_phones, email_labels, phone_labels, photo)
        VALUES (${book.id}, ${card.name}, ${card.email}, ${card.phone}, ${card.company}, ${card.notes},
          ${card.jobTitle}, ${card.address}, ${card.website}, ${card.birthday}, ${sql.json(others(card))}, ${sql.json(card.morePhones)},
          ${sql.json(emailLabelsOf(card))}, ${sql.json(phoneLabelsOf(card))}, ${card.photo ?? null})
        ON CONFLICT DO NOTHING RETURNING id`;
      added += inserted.length;
    }
    if (added > 0) await audit(sql, request.user, 'address_book.imported', book.name, { added });
    return { added, skipped: cards.length - added, books: await addressBooks() };
  });

  app.put<{ Params: { id: string; userId: string } }>('/api/admin/address-books/:id/access/:userId', auth, async (request, reply) => {
    const body = parseBody(viewOrEdit, request.body, reply);
    if (!body) return reply;
    const book = await addressBook(request.params.id);
    if (!book) return noBook(reply);
    const target = validId(request.params.userId) ? (await users()).find((u) => u.id === request.params.userId) : undefined;
    if (!target) return fail(reply, 404, 'not_found', 'User not found.');
    if (target.administrative) return fail(reply, 400, 'administrative', '{email} runs Dakiya, and such a sign-in has no contacts. Give it to an ordinary user.', { email: target.email });
    const [before] = await sql<{ level: string }[]>`SELECT level FROM address_book_grants WHERE book_id = ${book.id} AND user_id = ${target.id}`;
    await sql`
      INSERT INTO address_book_grants (book_id, user_id, level) VALUES (${book.id}, ${target.id}, ${body.level})
      ON CONFLICT (book_id, user_id) DO UPDATE SET level = EXCLUDED.level`;
    if (before?.level !== body.level) await audit(sql, request.user, before ? 'address_book.access_changed' : 'address_book.access_given', book.name, { user: target.email, level: body.level, ...(before ? { was: before.level } : {}) });
    return { books: await addressBooks() };
  });

  app.delete<{ Params: { id: string; userId: string } }>('/api/admin/address-books/:id/access/:userId', auth, async (request, reply) => {
    const book = await addressBook(request.params.id);
    if (!book) return noBook(reply);
    const removed = validId(request.params.userId)
      ? await sql<{ email: string }[]>`
          DELETE FROM address_book_grants x USING users u WHERE x.book_id = ${book.id} AND x.user_id = ${request.params.userId} AND u.id = x.user_id RETURNING u.email`
      : [];
    if (removed[0]) await audit(sql, request.user, 'address_book.access_removed', book.name, { user: removed[0].email });
    return { books: await addressBooks() };
  });

  app.put<{ Params: { id: string; groupId: string } }>('/api/admin/address-books/:id/groups/:groupId', auth, async (request, reply) => {
    const body = parseBody(viewOrEdit, request.body, reply);
    if (!body) return reply;
    const book = await addressBook(request.params.id);
    if (!book) return noBook(reply);
    const found = await group(request.params.groupId);
    if (!found) return noGroup(reply);
    const [before] = await sql<{ level: string }[]>`SELECT level FROM address_book_group_grants WHERE book_id = ${book.id} AND group_id = ${found.id}`;
    await sql`
      INSERT INTO address_book_group_grants (book_id, group_id, level) VALUES (${book.id}, ${found.id}, ${body.level})
      ON CONFLICT (book_id, group_id) DO UPDATE SET level = EXCLUDED.level`;
    if (before?.level !== body.level) await audit(sql, request.user, before ? 'address_book.access_changed' : 'address_book.access_given', book.name, { group: found.name, level: body.level, ...(before ? { was: before.level } : {}) });
    return { books: await addressBooks() };
  });

  app.delete<{ Params: { id: string; groupId: string } }>('/api/admin/address-books/:id/groups/:groupId', auth, async (request, reply) => {
    const book = await addressBook(request.params.id);
    if (!book) return noBook(reply);
    const found = await group(request.params.groupId);
    const removed = found ? await sql`DELETE FROM address_book_group_grants WHERE book_id = ${book.id} AND group_id = ${found.id} RETURNING 1` : [];
    if (found && removed.length) await audit(sql, request.user, 'address_book.access_removed', book.name, { group: found.name });
    return { books: await addressBooks() };
  });

  // ---- Roles ----

  app.get('/api/admin/roles', auth, async () => ({ roles: await roles() }));

  /** Why a set of permissions cannot be a role, if it cannot. */
  const unfit = (p: Permissions): string | undefined =>
    isAdministrative(p) && !holdsNoMail(p)
      ? say('A role that runs Dakiya (users, roles, mailboxes or the audit log) holds no mail, contacts or calendar. Make two roles, and give the person a sign-in for each.')
      : undefined;

  app.post('/api/admin/roles', auth, async (request, reply) => {
    const body = parseBody(roleBody, request.body, reply);
    if (!body) return reply;
    const problem = unfit(body.permissions);
    if (problem) return fail(reply, 400, 'mixed_role', problem);
    if (!coversAdmin(request.user.permissions, body.permissions)) return tooMuch(reply, 'role');
    if ((await roles()).some((r) => r.name.toLowerCase() === body.name.toLowerCase())) return fail(reply, 409, 'exists', 'There is already a role with that name.');
    await sql`INSERT INTO roles (name, permissions, ai) VALUES (${body.name}, ${sql.json(body.permissions)}, ${body.ai ? sql.json(body.ai) : null})`;
    await audit(sql, request.user, 'role.created', body.name);
    return reply.code(201).send({ roles: await roles() });
  });

  app.put<IdParams>('/api/admin/roles/:id', auth, async (request, reply) => {
    const body = parseBody(roleBody, request.body, reply);
    if (!body) return reply;
    const all = await roles();
    const role = all.find((r) => r.id === request.params.id);
    if (!role) return fail(reply, 404, 'not_found', 'Role not found.');
    if (role.builtIn) return fail(reply, 400, 'built_in', 'The Administrator role always runs everything and cannot be changed.');
    const problem = unfit(body.permissions);
    if (problem) return fail(reply, 400, 'mixed_role', problem);
    // Neither what the role allowed nor what it would allow may exceed your own.
    if (!coversAdmin(request.user.permissions, role.permissions) || !coversAdmin(request.user.permissions, body.permissions)) return tooMuch(reply, 'change');
    if (all.some((r) => r.id !== role.id && r.name.toLowerCase() === body.name.toLowerCase())) return fail(reply, 409, 'exists', 'There is already a role with that name.');
    // Turning a role into one that runs Dakiya would leave its users holding mail they may no longer have.
    if (isAdministrative(body.permissions) && !isAdministrative(role.permissions)) {
      const [holder] = await sql`SELECT 1 FROM users u WHERE u.role_id = ${role.id} AND EXISTS (SELECT 1 FROM account_access x WHERE x.user_id = u.id)`;
      if (holder) return fail(reply, 400, 'has_mail', 'Some users with this role have mail accounts. A role that runs Dakiya holds no mail.');
    }
    if (role.isDefault && isAdministrative(body.permissions)) return fail(reply, 400, 'built_in', 'Newcomers cannot be given a role that runs Dakiya.');
    const ai: RoleAi | null = body.ai === undefined ? role.ai : (body.ai as RoleAi | null);
    await sql`UPDATE roles SET name = ${body.name}, permissions = ${sql.json(body.permissions)}, ai = ${ai ? sql.json(ai as never) : null} WHERE id = ${role.id}`;
    const describeAi = (value: RoleAi | null) => (value === null ? 'the one in use' : value.provider === null ? 'none' : `${value.provider} ${value.model ?? '(its model)'}${value.dailyLimit ? `, ${value.dailyLimit} a day` : ''}`);
    const changed = [
      ...PERMISSION_AREAS.filter((area) => role.permissions[area.id] !== body.permissions[area.id]).map((area) => `${area.label}: ${role.permissions[area.id]} to ${body.permissions[area.id]}`),
      ...(JSON.stringify(ai) !== JSON.stringify(role.ai) ? [`AI help: ${describeAi(role.ai)} to ${describeAi(ai)}`] : []),
    ];
    await audit(sql, request.user, 'role.changed', body.name, { ...(role.name !== body.name ? { was: role.name } : {}), changes: changed.join('; ') || 'none' });
    return { roles: await roles() };
  });

  /** Makes a role the one given to people who sign up by themselves. */
  app.post<IdParams>('/api/admin/roles/:id/default', auth, async (request, reply) => {
    const role = (await roles()).find((r) => r.id === request.params.id);
    if (!role) return fail(reply, 404, 'not_found', 'Role not found.');
    if (isAdministrative(role.permissions)) return fail(reply, 400, 'built_in', 'Newcomers cannot be given a role that runs Dakiya.');
    await sql.begin(async (tx) => {
      await tx`UPDATE roles SET is_default = false WHERE is_default`;
      await tx`UPDATE roles SET is_default = true WHERE id = ${role.id}`;
    });
    await audit(sql, request.user, 'role.made_default', role.name);
    return { roles: await roles() };
  });

  app.delete<IdParams>('/api/admin/roles/:id', auth, async (request, reply) => {
    const role = (await roles()).find((r) => r.id === request.params.id);
    if (!role) return fail(reply, 404, 'not_found', 'Role not found.');
    if (role.builtIn) return fail(reply, 400, 'built_in', 'The Administrator role cannot be deleted.');
    if (role.isDefault) return fail(reply, 400, 'default_role', 'This is the role newcomers get. Choose another for them first.');
    if (role.users > 0) return (role.users === 1
      ? fail(reply, 400, 'in_use', 'One user has this role. Give them another first.')
      : fail(reply, 400, 'in_use', '{n} users have this role. Give them another first.', { n: role.users }));
    if (!coversAdmin(request.user.permissions, role.permissions)) return tooMuch(reply, 'delete');
    await sql`DELETE FROM roles WHERE id = ${role.id}`;
    await audit(sql, request.user, 'role.deleted', role.name);
    return { roles: await roles() };
  });

  // ---- Settings ----

  const settings = async () => ({
    allowSignup: await signupOpen(sql, config),
    systemMailboxId: (await systemMailbox())?.id ?? null,
    systemSmtpFrom: (await systemSmtp(sql))?.from ?? null,
    canSendMail: await canSendSystemMail(sql),
    directoryOn: await directoryOn(),
    signInLimits: await deps.limits.get(),
    auditKeepDays: await auditKeepDays(sql),
    requireTwoStep: await requiredTwoStep(),
    showStorage: await showsStorage(sql),
  });
  const requiredTwoStep = async (): Promise<'none' | 'administrators' | 'everyone'> => {
    const [row] = await sql<{ value: unknown }[]>`SELECT value FROM settings WHERE key = 'require_two_step'`;
    return row?.value === 'administrators' || row?.value === 'everyone' ? row.value : 'none';
  };

  app.get('/api/admin/settings', auth, settings);

  app.put('/api/admin/settings', auth, async (request, reply) => {
    const body = parseBody(
      z
        .object({
          allowSignup: z.boolean().optional(),
          systemMailboxId: z.string().uuid().nullable().optional(),
          signInLimits: signInLimitsSchema.optional(),
          auditKeepDays: z.number().int().min(30).max(3650).nullable().optional(),
          requireTwoStep: z.enum(['none', 'administrators', 'everyone']).optional(),
          showStorage: z.boolean().optional(),
        })
        .refine((b) => Object.values(b).some((v) => v !== undefined), 'nothing to change'),
      request.body,
      reply,
    );
    if (!body) return reply;
    // Null (no mailbox to send from, the log kept for ever) is no setting at all, as before one was made: sql.json(null)
    // is SQL's NULL, which the table does not hold.
    const set = (key: string, value: boolean | string | number | null | SignInLimits) =>
      value === null
        ? sql`DELETE FROM settings WHERE key = ${key}`
        : sql`INSERT INTO settings (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    if (body.allowSignup !== undefined) {
      await set('allow_signup', body.allowSignup);
      await audit(sql, request.user, body.allowSignup ? 'signup.opened' : 'signup.closed');
    }
    if (body.systemMailboxId !== undefined) {
      const mailbox = body.systemMailboxId === null ? undefined : await orgMailbox(body.systemMailboxId);
      if (body.systemMailboxId !== null && !mailbox) return noMailbox(reply);
      // As for the SMTP server below: links to choose a new password go out from it.
      if (mailbox && !coversAdmin(request.user.permissions, administratorPermissions())) return tooMuch(reply, 'change');
      await set('system_mailbox', body.systemMailboxId);
      await audit(sql, request.user, 'system_mailbox.chosen', mailbox?.address ?? 'none');
    }
    if (body.signInLimits !== undefined) {
      const { perAddress, perUser } = body.signInLimits;
      await set('sign_in_limits', body.signInLimits);
      deps.limits.forget();
      await audit(sql, request.user, 'sign_in_limits.changed', '', {
        perAddress: `${perAddress.attempts} per ${perAddress.minutes} min`,
        perUser: perUser.attempts === 0 ? 'off' : `${perUser.attempts} failures per ${perUser.minutes} min`,
      });
    }
    if (body.requireTwoStep !== undefined) {
      await set('require_two_step', body.requireTwoStep);
      await audit(sql, request.user, 'two_step.required', '', { of: body.requireTwoStep });
    }
    if (body.showStorage !== undefined) {
      await set('show_storage', body.showStorage);
      await audit(sql, request.user, body.showStorage ? 'storage.shown' : 'storage.hidden');
    }
    if (body.auditKeepDays !== undefined) {
      await set('audit_keep_days', body.auditKeepDays);
      // Said before any entry is removed, so the change itself is on record.
      await audit(sql, request.user, 'audit.retention_changed', '', { keep: body.auditKeepDays === null ? 'for ever' : `${body.auditKeepDays} days` });
      await pruneAuditLog(sql);
    }
    return settings();
  });

  // ---- Dakiya's own SMTP server ----

  const smtpSettings = async () => {
    const smtp = await systemSmtp(sql);
    return { smtp: smtp ? { host: smtp.host, port: smtp.port, security: smtp.security, username: smtp.username, from: smtp.from } : null };
  };

  app.get('/api/admin/settings/smtp', auth, smtpSettings);

  /** Sets the SMTP server Dakiya sends its own messages through, once it has signed in to it with what was given. */
  app.put('/api/admin/settings/smtp', auth, async (request, reply) => {
    const body = parseBody(
      mailServerSchema.extend({
        // Empty, with no password: a relay that takes mail without signing in.
        username: z.string().trim().max(254).default(''),
        password: z.string().min(1).max(1000).optional(),
        from: email,
      }),
      request.body,
      reply,
    );
    if (!body) return reply;
    if (!config.ALLOW_INSECURE_MAIL && body.security === 'none') return fail(reply, 400, 'insecure_connection', 'Unencrypted mail connections are turned off on this server.');
    // Links to choose a new password go through this server, an administrator's among them: whoever sets it could read them.
    if (!coversAdmin(request.user.permissions, administratorPermissions())) return tooMuch(reply, 'change');
    const before = await systemSmtp(sql);
    // The kept password goes only to the server and sign-in it was given for: pointing it elsewhere needs it typed again.
    const keeps = before && before.host.toLowerCase() === body.host.toLowerCase() && before.port === body.port && before.username === body.username;
    const signsIn = body.username !== '';
    if (!signsIn && body.password !== undefined) return fail(reply, 400, 'username_needed', 'Enter the username that goes with the password, or leave both empty.');
    if (signsIn && body.password === undefined && !(keeps && before.secret)) return fail(reply, 400, 'secret_needed', 'Enter the password for this server.');
    const password = !signsIn ? '' : (body.password ?? deps.secrets.open(before!.secret, SYSTEM_SMTP_KEY));
    const smtp = { host: body.host, port: body.port, security: body.security, username: body.username, from: body.from };
    try {
      await (deps.verifySmtp ?? verifySmtp)(systemSmtpCredentials(smtp, password));
    } catch (err) {
      request.log.warn({ err: describeError(err) }, 'SMTP server for Dakiya refused');
      return signsIn
        ? fail(reply, 400, 'smtp_failed', 'Dakiya could not sign in to that SMTP server. Check its name, port, security, username and password.')
        : fail(reply, 400, 'smtp_failed', 'Dakiya could not reach that SMTP server. Check its name, port and security.');
    }
    await sql`
      INSERT INTO settings (key, value) VALUES (${SYSTEM_SMTP_KEY}, ${sql.json({ ...smtp, secret: signsIn ? deps.secrets.seal(password, SYSTEM_SMTP_KEY) : '' })})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await audit(sql, request.user, before ? 'system_smtp.changed' : 'system_smtp.set_up', `${body.host}:${body.port}`, { from: body.from, ...(signsIn ? { newPassword: body.password !== undefined } : { signIn: 'none' }) });
    return smtpSettings();
  });

  app.delete('/api/admin/settings/smtp', auth, async (request) => {
    const removed = await sql`DELETE FROM settings WHERE key = ${SYSTEM_SMTP_KEY} RETURNING key`;
    if (removed.length > 0) await audit(sql, request.user, 'system_smtp.removed');
    return smtpSettings();
  });

  /** Sends a test message the way Dakiya sends its own (a password reset link, say), to an address the administrator gives. */
  app.post('/api/admin/settings/smtp/test', { ...auth, config: { rateLimit: { max: 10, timeWindow: 3_600_000 } } }, async (request, reply) => {
    const body = parseBody(z.object({ to: email }), request.body, reply);
    if (!body) return reply;
    const [me] = await sql<{ language: string | null }[]>`SELECT language FROM users WHERE id = ${request.user.id}`;
    const lang = asLanguage(me?.language);
    const problem = await sendSystemMail(deps, {
      to: body.to,
      subject: tr(lang, 'A test from Dakiya'),
      text: tr(lang, 'This message shows that Dakiya can send its own mail, such as password reset links and welcome messages.') + '\n',
    });
    await audit(sql, request.user, 'system_smtp.tested', body.to, { sent: !problem });
    if (problem) return reply.code(502).send({ error: 'not_sent', message: problem });
    return { sent: true };
  });

  // ---- Audit log ----

  /**
   * The whole log as a CSV file, oldest first, for keeping elsewhere or reading in a spreadsheet. Taking it is recorded
   * too. It is sent as it is read, a thousand entries at a time up to the last there was when it began, so a long log
   * is never held whole in memory, and no connection to the database is kept while a slow download takes it in.
   */
  app.get('/api/admin/audit/export', auth, async (request, reply) => {
    await audit(sql, request.user, 'audit.exported');
    const [{ last } = { last: null }] = await sql<{ last: string | null }[]>`SELECT max(id)::text AS last FROM audit_log`;
    // A cell that starts with = + - or @ would be read as a formula by a spreadsheet; a quote mark in front stops that.
    const cell = (value: string) => {
      const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
      return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    async function* file(): AsyncGenerator<string> {
      yield '\ufefftime,administrator,action,target,detail\r\n';
      let after = '0';
      while (last) {
        const rows = await sql<{ id: string; at: Date; actor_email: string; action: string; target: string; detail: Record<string, unknown> }[]>`
          SELECT id::text AS id, at, actor_email, action, target, detail FROM audit_log
          -- By the number itself: "id" alone would be the text above, where 10000 comes before 9999 and entries were left out.
          WHERE id > ${after}::bigint AND id <= ${last}::bigint ORDER BY audit_log.id LIMIT 1000`;
        if (rows.length === 0) return;
        yield rows.map((r) => [r.at.toISOString(), r.actor_email, r.action, r.target, Object.keys(r.detail).length ? JSON.stringify(r.detail) : ''].map(cell).join(',') + '\r\n').join('');
        after = rows[rows.length - 1]!.id;
      }
    }
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="dakiya-audit-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(Readable.from(file()));
  });

  /** What administrators have done, newest first. `before` continues from an earlier page. */
  app.get('/api/admin/audit', auth, async (request) => {
    const query = z.object({ before: z.coerce.number().int().positive().optional() }).safeParse(request.query);
    const before = query.success ? query.data.before : undefined;
    const rows = await sql<{ id: string; at: Date; actor_email: string; action: string; target: string; detail: Record<string, unknown> }[]>`
      SELECT id, at, actor_email, action, target, detail FROM audit_log
      ${before ? sql`WHERE id < ${before}` : sql``} ORDER BY id DESC LIMIT 101`;
    const entries: AuditEntry[] = rows.slice(0, 100).map((row) => ({ id: String(row.id), at: row.at.toISOString(), actor: row.actor_email, action: row.action, target: row.target, detail: row.detail }));
    return { entries, ...(rows.length > 100 ? { nextBefore: entries[entries.length - 1]!.id } : {}) };
  });
}
