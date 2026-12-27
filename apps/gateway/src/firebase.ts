import { createSign } from 'node:crypto';
import type { FirebaseSettings } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from './audit.js';
import { fail, parseBody, requireUser } from './auth.js';
import type { SecretBox } from './crypto.js';
import type { Sql } from './db.js';

/** What the phone app needs to start Firebase: none of it is secret, as it ships inside every Firebase app. */
export interface FirebaseClient {
  projectId: string;
  appId: string;
  apiKey: string;
  senderId: string;
}

/** As kept in settings under 'firebase': the service account's key sealed, the rest plain. */
interface Stored extends FirebaseClient {
  clientEmail: string;
  key: string;
}

interface ServiceAccount {
  clientEmail: string;
  privateKey: string;
  projectId: string;
}

export class FirebaseError extends Error {
  constructor(
    message: string,
    /** The device is gone (app removed, signed out, token replaced): forget its token. */
    readonly gone = false,
  ) {
    super(message);
  }
}

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** Reads a service account file as Firebase gives it, keeping only what signing needs. */
export function parseServiceAccount(text: string): ServiceAccount | undefined {
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    const { client_email: clientEmail, private_key: privateKey, project_id: projectId } = json;
    if (json.type !== 'service_account' || typeof clientEmail !== 'string' || typeof privateKey !== 'string' || typeof projectId !== 'string') return undefined;
    if (!privateKey.includes('PRIVATE KEY')) return undefined;
    return { clientEmail, privateKey, projectId };
  } catch {
    return undefined;
  }
}

/** The project number in an Android app ID ("1:1234567890:android:abc…"), which is its sender ID. */
export function senderIdOf(appId: string): string | undefined {
  return /^1:(\d+):android:[0-9a-f]+$/.exec(appId)?.[1];
}

const base64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');

/**
 * Wakes the Dakiya app on phones through Firebase Cloud Messaging, with the Firebase project an administrator set
 * up. Only an id travels through Google: the app fetches what to show from Dakiya itself.
 */
export class Firebase {
  private access: { token: string; until: number; for: string } | undefined;
  private readonly fetch: typeof fetch;

  constructor(private readonly deps: { sql: Sql; secrets: SecretBox; fetch?: typeof fetch | undefined }) {
    this.fetch = deps.fetch ?? fetch;
  }

  private async stored(): Promise<Stored | undefined> {
    const [row] = await this.deps.sql<{ value: Stored }[]>`SELECT value FROM settings WHERE key = 'firebase'`;
    return row?.value;
  }

  /** What the app starts Firebase with, while a project is set up. */
  async client(): Promise<FirebaseClient | undefined> {
    const stored = await this.stored();
    return stored ? { projectId: stored.projectId, appId: stored.appId, apiKey: stored.apiKey, senderId: stored.senderId } : undefined;
  }

  async settings(): Promise<FirebaseSettings> {
    const stored = await this.stored();
    const [{ count } = { count: 0 }] = await this.deps.sql<{ count: number }[]>`SELECT count(DISTINCT token)::int AS count FROM device_tokens`;
    return stored ? { projectId: stored.projectId, appId: stored.appId, apiKey: stored.apiKey, clientEmail: stored.clientEmail, devices: count } : { projectId: null, devices: count };
  }

  /** A Google access token for sending, made by signing a request with the service account's key. */
  private async token(account: ServiceAccount): Promise<string> {
    if (this.access && this.access.for === account.clientEmail && this.access.until > Date.now()) return this.access.token;
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify({ iss: account.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }))}`;
    let signature: string;
    try {
      signature = createSign('RSA-SHA256').update(unsigned).sign(account.privateKey, 'base64url');
    } catch {
      throw new FirebaseError("The service account's private key could not be read.");
    }
    const res = await this.fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
    if (!res.ok || !body.access_token) throw new FirebaseError(`Google refused the service account: ${body.error_description ?? `HTTP ${res.status}`}`);
    // Renewed a few minutes before Google's hour runs out.
    this.access = { token: body.access_token, until: Date.now() + ((body.expires_in ?? 3600) - 300) * 1000, for: account.clientEmail };
    return body.access_token;
  }

  private account(stored: Stored): ServiceAccount {
    return { clientEmail: stored.clientEmail, privateKey: this.deps.secrets.open(stored.key, 'firebase'), projectId: stored.projectId };
  }

  /** Checks a service account by asking Google for a token with it. Throws a FirebaseError saying what is wrong. */
  async check(account: ServiceAccount): Promise<void> {
    this.access = undefined;
    await this.token(account);
  }

  get configured(): Promise<boolean> {
    return this.stored().then(Boolean);
  }

  /** Sends one data message to one device, at high priority so a sleeping phone wakes for it. */
  async send(deviceToken: string, data: Record<string, string>): Promise<void> {
    const stored = await this.stored();
    if (!stored) return;
    const account = this.account(stored);
    const res = await this.fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(stored.projectId)}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.token(account)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: { token: deviceToken, data, android: { priority: 'high', ttl: '3600s' } } }),
    });
    if (res.ok) return;
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string; status?: string; details?: { errorCode?: string }[] } };
    const code = body.error?.details?.find((d) => d.errorCode)?.errorCode ?? body.error?.status;
    if (res.status === 401) this.access = undefined;
    throw new FirebaseError(body.error?.message ?? `HTTP ${res.status}`, res.status === 404 || code === 'UNREGISTERED' || (res.status === 400 && code === 'INVALID_ARGUMENT'));
  }
}

/** Administration › Phone notifications: the Firebase project the Dakiya app is woken through. */
export function firebaseRoutes(app: FastifyInstance, { sql, secrets, firebase, test }: { sql: Sql; secrets: SecretBox; firebase: Firebase; test: (userId: string) => Promise<number> }): void {
  const auth = { onRequest: requireUser(sql) };

  app.get('/api/admin/settings/firebase', auth, () => firebase.settings());

  app.put('/api/admin/settings/firebase', auth, async (request, reply) => {
    const body = parseBody(
      z.object({
        appId: z.string().trim().max(200).refine((v) => senderIdOf(v) !== undefined, 'is not an Android app ID such as 1:1234567890:android:0a1b2c…'),
        apiKey: z.string().trim().regex(/^AIza[\w-]{30,}$/, 'is not a Firebase API key (it starts with AIza)'),
        /** The service account file's text; left out to keep the saved one. */
        serviceAccount: z.string().max(20_000).optional(),
      }),
      request.body,
      reply,
    );
    if (!body) return reply;
    const before = (await sql<{ value: Stored }[]>`SELECT value FROM settings WHERE key = 'firebase'`)[0]?.value;
    let account: ServiceAccount | undefined;
    if (body.serviceAccount) {
      account = parseServiceAccount(body.serviceAccount);
      if (!account) return fail(reply, 400, 'invalid_request', 'That is not a Firebase service account\'s key file. It is the JSON file from Project settings, Service accounts, Generate new private key.');
    } else if (before) {
      account = { clientEmail: before.clientEmail, privateKey: secrets.open(before.key, 'firebase'), projectId: before.projectId };
    }
    if (!account) return fail(reply, 400, 'key_needed', 'Give the service account\'s key file.');
    try {
      await firebase.check(account);
    } catch (err) {
      return fail(reply, 400, 'refused', err instanceof FirebaseError ? err.message : 'Google could not be reached: {reason}', err instanceof FirebaseError ? undefined : { reason: String(err) });
    }
    const stored: Stored = {
      projectId: account.projectId,
      appId: body.appId,
      apiKey: body.apiKey,
      senderId: senderIdOf(body.appId)!,
      clientEmail: account.clientEmail,
      key: secrets.seal(account.privateKey, 'firebase'),
    };
    await sql`INSERT INTO settings (key, value) VALUES ('firebase', ${sql.json(stored as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await audit(sql, request.user, before ? 'firebase.changed' : 'firebase.set_up', account.projectId, { newKey: body.serviceAccount !== undefined });
    return firebase.settings();
  });

  app.delete('/api/admin/settings/firebase', auth, async (request) => {
    const removed = await sql`DELETE FROM settings WHERE key = 'firebase' RETURNING key`;
    if (removed.length > 0) {
      // Tokens belong to the project; another one would not know them.
      await sql`DELETE FROM device_tokens`;
      await audit(sql, request.user, 'firebase.removed');
    }
    return firebase.settings();
  });

  /** A notification to the administrator's own phones, to see that it all works. */
  app.post('/api/admin/settings/firebase/test', auth, async (request, reply) => {
    if (!(await firebase.configured)) return fail(reply, 400, 'unavailable', 'Set up Firebase first.');
    const sent = await test(request.user.id);
    if (sent === 0) return fail(reply, 400, 'no_devices', 'No phone is signed in to Dakiya as you with notifications allowed. Sign in to the app, allow notifications, then try again.');
    return { sent };
  });
}
