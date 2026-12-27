import { randomUUID } from 'node:crypto';
import type { MicrosoftPollResponse, MicrosoftSettings, MicrosoftStartResponse, ServerSettings } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit.js';
import { fail, parseBody, requireUser } from '../auth.js';
import type { CredentialStore } from '../credentials.js';
import type { SecretBox } from '../crypto.js';
import type { Sql } from '../db.js';
import type { MailCredentials } from '../mail/backend.js';
import type { SyncService } from '../sync.js';
import { MICROSOFT_SERVERS, type MicrosoftRegistration } from './microsoft-oauth.js';
import { MicrosoftDeviceSignIns } from './microsoft-device.js';
import type { AccountDeps } from './routes.js';
import { accountsFull } from './room.js';
import { filled, say } from '../said.js';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const registrationBody = z.object({
  clientId: z.string().trim().toLowerCase().regex(GUID, say('The application ID looks like 00000000-0000-0000-0000-000000000000.')),
  /** One of Microsoft's three shared directories, or an organisation's directory ID or domain. */
  tenant: z
    .string()
    .trim()
    .toLowerCase()
    .max(253)
    .regex(/^(common|organizations|consumers|[0-9a-f-]{36}|([a-z0-9-]+\.)+[a-z]{2,})$/, say('Choose who may sign in, or give a directory ID or domain.'))
    .default('common'),
});

const startBody = z.object({
  address: z.string().trim().toLowerCase().email().max(254),
  displayName: z.string().trim().max(120).default(''),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex colour'),
});

export interface MicrosoftDeps {
  sql: Sql;
  secrets: SecretBox;
  credentials: CredentialStore;
  sync: SyncService;
  watch: AccountDeps['watch'];
  microsoft: MicrosoftRegistration;
  verify: NonNullable<AccountDeps['verify']>;
  /** Replaced in tests. */
  servers?: { imap: ServerSettings; smtp: ServerSettings } | undefined;
}

export function microsoftRoutes(app: FastifyInstance, deps: MicrosoftDeps): void {
  const { sql, secrets, credentials, sync, watch } = deps;
  const servers = deps.servers ?? MICROSOFT_SERVERS;
  const auth = { onRequest: requireUser(sql) };
  // Each sign-in kept with the mailbox it is to add.
  const signIns = new MicrosoftDeviceSignIns<z.infer<typeof startBody>>(deps.microsoft);

  app.post('/api/accounts/microsoft/start', auth, async (request, reply): Promise<MicrosoftStartResponse | typeof reply> => {
    const microsoft = await signIns.client(reply);
    if (!microsoft) return reply;
    const body = parseBody(startBody, request.body, reply);
    if (!body) return reply;
    if (await accountsFull(sql, request.user.id, { address: body.address })) return fail(reply, 400, 'limit_reached', 'You can add 50 mail accounts at most. Remove one first.');
    return signIns.start(reply, microsoft, request.user.id, body);
  });

  /** Called repeatedly by the browser while the user signs in on Microsoft's page. */
  app.post('/api/accounts/microsoft/poll', auth, async (request, reply): Promise<MicrosoftPollResponse | typeof reply> => {
    const body = parseBody(z.object({ flowId: z.string().uuid() }), request.body, reply);
    if (!body) return reply;
    const went = await signIns.poll(reply, request.user.id, body.flowId);
    if (!went) return reply;
    if (went.status !== 'signed_in') return went;
    const { tokens } = went;
    const flow = { userId: request.user.id, ...went.for };
    if (!tokens.refreshToken) {
      return { status: 'failed', message: 'Microsoft did not grant ongoing access. Check that the app registration allows offline access.' };
    }

    // The person may have signed in as a different Microsoft account than the address they typed.
    const creds: MailCredentials = { username: flow.address, auth: { type: 'oauth', accessToken: tokens.accessToken }, ...servers };
    const check = await deps.verify(creds);
    if (!check.ok) {
      const vars = { address: flow.address, reason: check.reason };
      return {
        status: 'failed',
        message: filled(
          check.step === 'imap'
            ? say('Signed in to Microsoft, but its incoming (IMAP) server refused {address}: {reason}. Make sure you signed in as that address and that IMAP is enabled for the mailbox.')
            : say('Signed in to Microsoft, but its outgoing (SMTP) server refused {address}: {reason}. Make sure you signed in as that address and that IMAP is enabled for the mailbox.'),
          vars,
        ),
      };
    }

    // Signing in again for an address that is already added reconnects it.
    const [existing] = await sql<{ id: string }[]>`
      SELECT id FROM accounts WHERE user_id = ${flow.userId} AND address = ${flow.address}`;
    const id = existing?.id ?? randomUUID();
    const kept = await sql.begin(async (tx) => {
      if (!existing && (await accountsFull(tx, flow.userId, { lock: true }))) return false;
      await tx`
        INSERT INTO accounts (id, user_id, kind, address, display_name, color, username, auth_type, secret_enc,
          imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security)
        VALUES (${id}, ${flow.userId}, 'microsoft', ${flow.address}, ${flow.displayName}, ${flow.color}, ${flow.address},
          'oauth_microsoft', ${secrets.seal(tokens.refreshToken!, id)},
          ${servers.imap.host}, ${servers.imap.port}, ${servers.imap.security},
          ${servers.smtp.host}, ${servers.smtp.port}, ${servers.smtp.security})
        ON CONFLICT (id) DO UPDATE SET
          kind = 'microsoft', auth_type = 'oauth_microsoft', username = EXCLUDED.username,
          secret_enc = EXCLUDED.secret_enc, last_error = NULL, auth_failed = false,
          imap_host = EXCLUDED.imap_host, imap_port = EXCLUDED.imap_port, imap_security = EXCLUDED.imap_security,
          smtp_host = EXCLUDED.smtp_host, smtp_port = EXCLUDED.smtp_port, smtp_security = EXCLUDED.smtp_security`;
      await tx`
        INSERT INTO identities (account_id, address, display_name, is_default)
        VALUES (${id}, ${flow.address}, ${flow.displayName}, true)
        ON CONFLICT (account_id, address) DO NOTHING`;
      await tx`INSERT INTO account_grants (account_id, user_id, level) VALUES (${id}, ${flow.userId}, 'full') ON CONFLICT DO NOTHING`;
      return true;
    });
    if (!kept) return { status: 'failed', message: 'You can add 50 mail accounts at most. Remove one first.' };
    credentials.remember(id, tokens.accessToken, tokens.expiresIn);

    void sync.syncAccount(id).catch(() => {});
    watch.watch(id);
    return { status: 'done', accountId: id };
  });

  // ---- The app registration, set by an administrator ----

  const registration = async (): Promise<MicrosoftSettings> => {
    const values = await deps.microsoft.values();
    const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM accounts WHERE auth_type = 'oauth_microsoft'`;
    return { clientId: values?.clientId ?? null, tenant: values?.tenant ?? 'common', source: values?.source ?? 'none', mailboxes: count };
  };

  app.get('/api/admin/settings/microsoft', auth, registration);

  app.put('/api/admin/settings/microsoft', auth, async (request, reply) => {
    const body = parseBody(registrationBody, request.body, reply);
    if (!body) return reply;
    const before = await deps.microsoft.values();
    await sql`INSERT INTO settings (key, value) VALUES ('microsoft', ${sql.json(body)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    // The application ID is not a secret, so the record can say exactly what was set.
    await audit(sql, request.user, before ? 'microsoft.changed' : 'microsoft.set_up', body.clientId, { tenant: body.tenant });
    return registration();
  });

  /** Forgets what was entered in the console; the server's environment file, if it names a registration, applies again. */
  app.delete('/api/admin/settings/microsoft', auth, async (request) => {
    const removed = await sql`DELETE FROM settings WHERE key = 'microsoft' RETURNING key`;
    if (removed.length > 0) await audit(sql, request.user, 'microsoft.removed');
    return registration();
  });

  /**
   * Asks Microsoft whether it knows the registration, before or after saving it.
   * This proves the application ID and directory; whether the registration allows
   * public client flows and mail access only shows when someone signs in.
   */
  app.post('/api/admin/settings/microsoft/check', auth, async (request, reply) => {
    const body = parseBody(registrationBody, request.body, reply);
    if (!body) return reply;
    try {
      await deps.microsoft.for(body).start();
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : say('Microsoft sign-in failed.') };
    }
  });
}
