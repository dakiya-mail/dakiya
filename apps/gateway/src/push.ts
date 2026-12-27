import type { PhoneNotification } from '@dakiya/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { sendNotification } from 'web-push';
import { z } from 'zod';
import { currentHash, fail, parseBody, requireUser } from './auth.js';
import type { SecretBox } from './crypto.js';
import type { Sql } from './db.js';
import { FirebaseError, type Firebase } from './firebase.js';
import { senderPicture, type Picture } from './sender-picture.js';
import { asLanguage, tr } from './i18n.js';
import { teamUnread } from './mail/personal.js';

export interface PushMessage {
  title: string;
  body: string;
  /** What it is about, so a phone files it under the right kind of notification. */
  kind?: PhoneNotification['kind'];
  /** A browser shows one notification per tag, the newest replacing the one before. */
  tag?: string;
  /** Where a browser goes when it is clicked. */
  url?: string;
  /** The message whose sender's picture the notification shows. */
  pictureOf?: string;
  /** What the app shows, when it is more than the title and body. */
  phone?: PhoneNotification;
}

interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PusherDeps {
  sql: Sql;
  /** The server's push identity. Without it, push is off. */
  vapid?: { publicKey: string; privateKey: string; subject: string } | undefined;
  log?: { warn: (obj: object, msg: string) => void };
  /** Replaced in tests. Throws an error with `statusCode` when the push service refuses. */
  deliver?: (subscription: Subscription, payload: string) => Promise<void>;
  /** Phones running the app, while an administrator has set up a Firebase project. */
  firebase?: Firebase;
  /** Signs the links to senders' pictures that browsers fetch without the sign-in. */
  secrets?: SecretBox;
}

/** How long a picture link in a browser's notification works. */
const PICTURE_LINK_MS = 86_400_000;

/**
 * The browser makers' push services. A subscription names the address the
 * server must post to, so only these are accepted: otherwise anyone signed in
 * could make the server send requests wherever they liked.
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /\.push\.apple\.com$/];

export function isPushEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && PUSH_HOSTS.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

/** SQL over `push_subscriptions p`: the sign-in they were turned on with has not ended, and the person is not disabled. */
const signedInStill = (sql: Sql) => sql`EXISTS (
  SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.token_hash = p.session_hash AND s.user_id = p.user_id AND s.expires_at > now() AND NOT u.disabled)`;

/** Sends notifications to browsers that asked for them, including while Dakiya is closed. */
export class Pusher {
  readonly publicKey: string | undefined;
  private readonly deliver: (subscription: Subscription, payload: string) => Promise<void>;

  constructor(private readonly deps: PusherDeps) {
    const vapid = deps.vapid;
    this.publicKey = vapid?.publicKey;
    this.deliver =
      deps.deliver ??
      (async (subscription, payload) => {
        if (!vapid) return;
        await sendNotification(
          { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
          payload,
          { vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey }, TTL: 3600 },
        );
      });
  }

  get enabled(): boolean {
    return this.publicKey !== undefined;
  }

  /** A link a browser can fetch the sender's picture from without the sign-in, which it may not send for an icon. */
  pictureLink(userId: string, emailId: string): string | undefined {
    const secrets = this.deps.secrets;
    if (!secrets) return undefined;
    const sealed = secrets.seal(JSON.stringify({ u: userId, e: emailId, x: Date.now() + PICTURE_LINK_MS }), 'push-picture');
    return `/api/push/picture?k=${Buffer.from(sealed).toString('base64url')}`;
  }

  /** Who and what a picture link names, while it works. */
  openPictureLink(token: string): { userId: string; emailId: string } | undefined {
    try {
      const { u, e, x } = JSON.parse(this.deps.secrets!.open(Buffer.from(token, 'base64url').toString(), 'push-picture')) as { u: string; e: string; x: number };
      return x > Date.now() ? { userId: u, emailId: e } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Notifies every browser the user subscribed and every phone they signed in to the app on. Never throws: a failed
   * push must not disturb mail. Returns how many phones were reached.
   */
  async send(userId: string, message: PushMessage): Promise<number> {
    const [, phones] = await Promise.all([this.sendToBrowsers(userId, message), this.sendToPhones(userId, message)]);
    return phones;
  }

  private async sendToBrowsers(userId: string, message: PushMessage): Promise<void> {
    if (!this.enabled) return;
    const { sql, log } = this.deps;
    try {
      const subscriptions = await sql<Subscription[]>`SELECT p.endpoint, p.p256dh, p.auth FROM push_subscriptions p WHERE p.user_id = ${userId} AND ${signedInStill(sql)}`;
      if (subscriptions.length === 0) return;
      const icon = message.pictureOf ? this.pictureLink(userId, message.pictureOf) : undefined;
      const payload = JSON.stringify({
        title: message.title.slice(0, 120),
        body: message.body.slice(0, 240),
        ...(message.tag ? { tag: message.tag } : {}),
        ...(message.url ? { url: message.url } : {}),
        ...(icon ? { icon } : {}),
      });
      await Promise.all(
        subscriptions.map(async (subscription) => {
          try {
            await this.deliver(subscription, payload);
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode;
            // The browser withdrew the subscription; forget it.
            if (status === 404 || status === 410) await sql`DELETE FROM push_subscriptions WHERE endpoint = ${subscription.endpoint}`;
            else log?.warn({ status }, 'a push notification could not be sent');
          }
        }),
      );
    } catch (err) {
      log?.warn({ err: String(err) }, 'push notifications could not be sent');
    }
  }

  private async sendToPhones(userId: string, message: PushMessage): Promise<number> {
    const { sql, log, firebase } = this.deps;
    if (!firebase) return 0;
    try {
      if (!(await this.hasPhones(userId))) return 0;
      // Written down for the app to fetch with its own sign-in: Google carries only the id.
      const body: PhoneNotification = message.phone ?? { kind: message.kind === 'problem' ? 'problem' : 'test', title: message.title, body: message.body };
      const [row] = await sql<{ id: string }[]>`INSERT INTO notifications (user_id, body) VALUES (${userId}, ${sql.json(body as never)}) RETURNING id`;
      await sql`DELETE FROM notifications WHERE created_at < now() - interval '1 day'`;
      // Remembered, so the notification can be taken back once the message is read or moved.
      if (body.kind === 'mail' && body.messages.length > 0) {
        await sql`INSERT INTO notified_emails ${sql(body.messages.map((m) => ({ user_id: userId, email_id: m.id })))} ON CONFLICT DO NOTHING`;
      }
      return await this.toPhones(userId, { notification: row!.id, kind: body.kind });
    } catch (err) {
      log?.warn({ err: String(err) }, 'phone notifications could not be sent');
      return 0;
    }
  }

  private async hasPhones(userId: string): Promise<boolean> {
    const { sql, firebase } = this.deps;
    return Boolean(firebase) && (await sql`SELECT 1 FROM device_tokens WHERE user_id = ${userId} LIMIT 1`).length > 0 && (await firebase!.configured);
  }

  /** One data message to each of the user's phones; a phone gone from Firebase is forgotten. Returns how many it reached. */
  private async toPhones(userId: string, data: Record<string, string>): Promise<number> {
    const { sql, log, firebase } = this.deps;
    const devices = await sql<{ token: string }[]>`SELECT token FROM device_tokens WHERE user_id = ${userId}`;
    let reached = 0;
    // Whose it is, as a phone may hold several people's sign-ins: the app fetches it as that person.
    data = { ...data, user: userId };
    await Promise.all(
      devices.map(async ({ token }) => {
        try {
          await firebase!.send(token, data);
          reached += 1;
        } catch (err) {
          if (err instanceof FirebaseError && err.gone) await sql`DELETE FROM device_tokens WHERE token = ${token}`;
          else log?.warn({ err: String(err) }, 'a phone notification could not be sent');
        }
      }),
    );
    return reached;
  }

  /**
   * Takes back phone notifications about messages that are no longer unread in an inbox for whoever was told: read
   * (in a team mailbox, by them), moved or deleted, in Dakiya or in any other mail app (once a sync has seen it). Only ids go to the phones. Returns how many were taken back.
   */
  async sweep(): Promise<number> {
    const { sql, log, firebase } = this.deps;
    if (!firebase) return 0;
    try {
      // A day on, a notification is left to whoever has it.
      await sql`DELETE FROM notified_emails WHERE created_at < now() - interval '1 day'`;
      const done = await sql<{ user_id: string; email_id: string }[]>`
        DELETE FROM notified_emails n WHERE NOT EXISTS (
          SELECT 1 FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id WHERE e.id = n.email_id AND ${teamUnread(sql, sql`n.user_id`)} AND m.role = 'inbox')
        RETURNING n.user_id, n.email_id`;
      const byUser = new Map<string, string[]>();
      for (const row of done) byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row.email_id]);
      for (const [userId, ids] of byUser) {
        // A data message holds 4 KB: fifty ids at a time.
        for (let i = 0; i < ids.length; i += 50) await this.toPhones(userId, { kind: 'clear', emails: ids.slice(i, i + 50).join(',') });
      }
      return done.length;
    } catch (err) {
      log?.warn({ err: String(err) }, 'phone notifications could not be taken back');
      return 0;
    }
  }

  private timer: NodeJS.Timeout | undefined;

  start(intervalSeconds: number): void {
    if (intervalSeconds <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.sweep(), intervalSeconds * 1000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Whether the user has anywhere a notification can go: a phone, or a browser that asked. */
  async reachable(userId: string): Promise<boolean> {
    if (await this.hasPhones(userId)) return true;
    return this.enabled && (await this.deps.sql`SELECT 1 FROM push_subscriptions p WHERE p.user_id = ${userId} AND ${signedInStill(this.deps.sql)} LIMIT 1`).length > 0;
  }
}

const subscribeBody = z.object({ refresh: z.boolean().optional(),
  endpoint: z.string().url().max(2000),
  keys: z.object({ p256dh: z.string().min(1).max(300), auth: z.string().min(1).max(100) }),
});
const MAX_SUBSCRIPTIONS = 20;

const MAX_DEVICES = 20;

function sendPicture(reply: FastifyReply, picture: Picture | undefined) {
  if (!picture) return fail(reply, 404, 'not_found', 'No picture for this sender.');
  return reply.header('content-type', picture.type).header('x-content-type-options', 'nosniff').header('cache-control', 'private, max-age=86400').send(picture.bytes);
}

export function pushRoutes(app: FastifyInstance, { sql, pusher, firebase }: { sql: Sql; pusher: Pusher; firebase?: Firebase | undefined }): void {
  const auth = { onRequest: requireUser(sql) };

  /** Whether this server can push, the key a browser needs to subscribe, and what the phone app starts Firebase with. */
  app.get('/api/push', auth, async () => {
    const phones = await firebase?.client();
    return { ...(pusher.publicKey ? { available: true, publicKey: pusher.publicKey } : { available: false }), ...(phones ? { firebase: phones } : {}) };
  });

  /** A phone's Firebase token, so the server can wake the app there. */
  app.post('/api/push/devices', auth, async (request, reply) => {
    const body = parseBody(z.object({ token: z.string().min(20).max(4096) }), request.body, reply);
    if (!body) return reply;
    if (!(await firebase?.configured)) return fail(reply, 400, 'unavailable', 'This server is not set up to send notifications to phones.');
    const [total] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM device_tokens WHERE user_id = ${request.user.id} AND token <> ${body.token}`;
    if ((total?.count ?? 0) >= MAX_DEVICES) {
      await sql`DELETE FROM device_tokens WHERE user_id = ${request.user.id} AND token = (SELECT token FROM device_tokens WHERE user_id = ${request.user.id} ORDER BY seen_at LIMIT 1)`;
    }
    // A phone holds a registration for each person signed in on it. Whoever's sign-in there has ended (signed out,
    // expired) is told nothing more on it; a token learned elsewhere adds only its registrant's own notifications,
    // which the phone cannot open without their sign-in.
    await sql`
      DELETE FROM device_tokens d WHERE d.token = ${body.token} AND d.user_id <> ${request.user.id} AND NOT EXISTS (
        SELECT 1 FROM sessions s WHERE s.token_hash = d.session_hash AND s.user_id = d.user_id AND s.expires_at > now())`;
    await sql`
      INSERT INTO device_tokens (token, user_id, session_hash) VALUES (${body.token}, ${request.user.id}, ${currentHash(request)})
      ON CONFLICT (token, user_id) DO UPDATE SET session_hash = EXCLUDED.session_hash, seen_at = now()`;
    return reply.code(201).send({ registered: true });
  });

  app.delete('/api/push/devices', auth, async (request, reply) => {
    const body = parseBody(z.object({ token: z.string().max(4096) }), request.body, reply);
    if (!body) return reply;
    await sql`DELETE FROM device_tokens WHERE token = ${body.token} AND user_id = ${request.user.id}`;
    return reply.code(204).send();
  });

  /** A test notification to the signed-in person's own phones and browsers, to see that it all works. */
  app.post('/api/push/test', auth, async (request, reply) => {
    if (!(await pusher.reachable(request.user.id))) {
      return fail(reply, 400, 'no_devices', 'Notifications are not on anywhere for you yet: allow them in the Dakiya app, or turn on "Notify me when Dakiya is closed" in this browser.');
    }
    const [me] = await sql<{ language: string | null }[]>`SELECT language FROM users WHERE id = ${request.user.id}`;
    const lang = asLanguage(me?.language);
    const phones = await pusher.send(request.user.id, { kind: 'test', title: tr(lang, 'Dakiya notifications work'), body: tr(lang, 'New mail, reminders and problems will show up here.'), tag: 'dakiya-test' });
    return { phones };
  });

  /** What a phone notification says, fetched by the app when Firebase wakes it with the id. */
  app.get<{ Params: { id: string } }>('/api/push/notifications/:id', auth, async (request, reply) => {
    const id = z.string().uuid().safeParse(request.params.id);
    const [row] = id.success ? await sql<{ body: PhoneNotification }[]>`SELECT body FROM notifications WHERE id = ${id.data} AND user_id = ${request.user.id}` : [];
    if (!row) return fail(reply, 404, 'not_found', 'That notification has gone.');
    return { notification: row.body };
  });

  /** The picture a notification shows for a message's sender, as Sender pictures says: contact photo or brand logo, as a PNG or photo. */
  app.get<{ Params: { emailId: string } }>('/api/push/pictures/:emailId', auth, async (request, reply) => {
    const id = z.string().uuid().safeParse(request.params.emailId);
    return sendPicture(reply, id.success ? await senderPicture(sql, request.user.id, id.data) : undefined);
  });

  /** The same, by a signed link that works for a day: a browser fetches a notification's icon without the sign-in. In the query, as it is longer than a path part may be. */
  app.get<{ Querystring: { k?: string } }>('/api/push/picture', async (request, reply) => {
    const token = request.query.k;
    const link = token && token.length < 2000 ? pusher.openPictureLink(token) : undefined;
    return sendPicture(reply, link ? await senderPicture(sql, link.userId, link.emailId) : undefined);
  });

  app.post('/api/push/subscriptions', auth, async (request, reply) => {
    if (!pusher.enabled) return fail(reply, 400, 'unavailable', 'This server is not set up to send push notifications.');
    const body = parseBody(subscribeBody, request.body, reply);
    if (!body) return reply;
    if (!isPushEndpoint(body.endpoint)) return fail(reply, 400, 'invalid_request', 'That is not a browser push service.');
    // Opened again in a browser that has them on: only whose sign-in they go with is brought up to date.
    if (body.refresh) {
      const kept = await sql`UPDATE push_subscriptions SET session_hash = ${currentHash(request)} WHERE endpoint = ${body.endpoint} AND user_id = ${request.user.id} RETURNING 1`;
      return { subscribed: kept.length > 0 };
    }
    const [total] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM push_subscriptions WHERE user_id = ${request.user.id}`;
    if ((total?.count ?? 0) >= MAX_SUBSCRIPTIONS) {
      // Old browsers and devices pile up; make room by dropping the oldest.
      await sql`DELETE FROM push_subscriptions WHERE endpoint = (SELECT endpoint FROM push_subscriptions WHERE user_id = ${request.user.id} ORDER BY created_at LIMIT 1)`;
    }
    // A browser's subscription belongs to whoever signed in on it last.
    await sql`
      INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, session_hash) VALUES (${body.endpoint}, ${request.user.id}, ${body.keys.p256dh}, ${body.keys.auth}, ${currentHash(request)})
      ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, session_hash = EXCLUDED.session_hash, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`;
    return reply.code(201).send({ subscribed: true });
  });

  app.delete('/api/push/subscriptions', auth, async (request, reply) => {
    const body = parseBody(z.object({ endpoint: z.string().max(2000) }), request.body, reply);
    if (!body) return reply;
    await sql`DELETE FROM push_subscriptions WHERE endpoint = ${body.endpoint} AND user_id = ${request.user.id}`;
    return reply.code(204).send();
  });
}
