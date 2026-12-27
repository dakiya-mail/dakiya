import { isIP } from 'node:net';
import { z } from 'zod';

const flag = (fallback: boolean) =>
  z
    .enum(['true', 'false'])
    .default(fallback ? 'true' : 'false')
    .transform((v) => v === 'true');

const schema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url(),
  /** 32 random bytes, base64. Encrypts stored mail credentials; losing it means re-adding accounts. */
  DAKIYA_SECRET_KEY: z
    .string()
    .transform((v) => Buffer.from(v, 'base64'))
    .refine((b) => b.length === 32, 'must be 32 bytes, base64-encoded'),
  /**
   * Whether people may create a user for themselves, until an administrator decides otherwise in the console.
   * Off unless set: users are added by an administrator.
   */
  ALLOW_SIGNUP: flag(false),
  /** Set to true when served over HTTPS so the session cookie is HTTPS-only. */
  COOKIE_SECURE: flag(false),
  /**
   * The reverse proxies whose X-Forwarded-For is believed, as a comma-separated list of addresses or
   * CIDR ranges such as `127.0.0.1` or `10.0.0.0/8,::1`. Without it every request behind a proxy seems
   * to come from the proxy, so all users share one sign-in rate limit. `false` (the default) trusts none.
   */
  TRUST_PROXY: z
    .string()
    .trim()
    .default('false')
    .transform((v) => (v === 'false' || v === '' ? false : v.split(',').map((a) => a.trim()).filter(Boolean)))
    .refine((v) => v === false || !v.includes('true'), 'list the proxy addresses rather than trusting every sender'),
  /**
   * Mail servers people may connect to although they are not on the public internet: a comma-separated
   * list of host names, addresses and CIDR ranges, such as `mail.lan,192.168.10.0/24`. Anything else on this
   * machine or the local network is refused, so mail account settings cannot be used to reach it.
   */
  TRUST_MAIL_HOSTS: z
    .string()
    .trim()
    .default('')
    .transform((v) => v.split(',').map((a) => a.trim()).filter(Boolean))
    .refine(
      (entries) =>
        entries.every((entry) => {
          const [address, prefix, extra] = entry.split('/');
          const family = isIP(address!);
          if (extra !== undefined) return false;
          if (prefix === undefined) return family !== 0 || /^[A-Za-z0-9.-]+$/.test(entry);
          return family !== 0 && /^\d+$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
        }),
      'list host names, addresses or CIDR ranges such as 192.168.10.0/24',
    ),
  /** Permit unencrypted IMAP/SMTP connections. For local testing only. */
  ALLOW_INSECURE_MAIL: flag(false),
  /**
   * Application (client) ID of a Microsoft Entra app registration. Enables
   * "Sign in with Microsoft" for Outlook.com, Hotmail, Live and Microsoft 365 mailboxes.
   */
  MICROSOFT_CLIENT_ID: z.string().trim().min(1).optional(),
  /** `common` accepts personal and work accounts; `consumers` personal only; or a tenant id. */
  MICROSOFT_TENANT: z.string().trim().min(1).default('common'),
  /** How often every account is re-synced. 0 turns the background sync off. */
  SYNC_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(120),
  /** How often scheduled messages are checked for sending. 0 turns scheduled sending off. */
  OUTBOX_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(20),
  /**
   * The key pair that identifies this server to browsers' push services, from
   * `npx web-push generate-vapid-keys`. Both are needed for notifications while Dakiya is closed.
   */
  VAPID_PUBLIC_KEY: z.string().trim().min(1).optional(),
  VAPID_PRIVATE_KEY: z.string().trim().min(1).optional(),
  /** A contact address the push services may use, as a mailto: or https: link. */
  VAPID_SUBJECT: z.string().trim().regex(/^(mailto:|https:\/\/)/).default('mailto:admin@localhost'),
  /** The folder holding the built web app (apps/web/dist). When set, the gateway serves it, so one process runs the whole of Dakiya. */
  WEB_DIST: z.string().trim().min(1).optional(),
  /** A file whose appearing has the system make a backup (dakiya-backup-asked.path). Set by the package; without it, Administration, Backups says none are made. */
  BACKUP_REQUEST_FILE: z.string().trim().min(1).optional(),
  /** Where people reach Dakiya, such as https://mail.example.com. Put in welcome messages when the browser does not say. */
  PUBLIC_URL: z.string().trim().url().optional(),
  /**
   * The SHA-256 fingerprints of the certificates the Dakiya Android app is signed with, comma-separated, as keytool
   * prints them. Served in /.well-known/assetlinks.json, so password managers know the app and this server are one.
   */
  ANDROID_APP_FINGERPRINTS: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v.split(',').map((f) => f.trim().toUpperCase()).filter(Boolean) : []))
    .refine((list) => list.every((f) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(f)), 'each a SHA-256 fingerprint such as 68:9C:…'),
  /** How many of the newest messages per folder the first sync loads. */
  INITIAL_SYNC_LIMIT: z.coerce.number().int().min(1).max(5000).default(500),
  /** The largest mail file (mbox, Outlook .pst) that may be uploaded for importing, in megabytes. It is kept on disk while it is read. */
  IMPORT_MAX_MB: z.coerce.number().int().min(1).default(2048),
  /** Where uploaded mail files wait while they are imported. Defaults to a folder in the system's temporary space. */
  IMPORT_DIR: z.string().trim().min(1).optional(),
  /**
   * The file that holds the search index: every message kept, its text included, so a search finds words anywhere
   * in a message at once. It is encrypted with a key made from DAKIYA_SECRET_KEY, and built again if that changes. It can be
   * deleted at any time and is built again from the database and the mail servers. Unset, a search looks only at
   * subjects, senders, recipients and previews.
   */
  SEARCH_INDEX: z.string().trim().min(1).optional(),
  /**
   * The password the first administrator ("admin") is made with on an installation with no users, written by the
   * package's setup as a random one and shown once. Unset, it is "password". Either way it opens nothing but the
   * screen that replaces it; read only while there are no users.
   */
  INITIAL_ADMIN_PASSWORD: z.string().min(12).optional(),
  /**
   * Whether verified senders without a BIMI logo get their organisation's website icon, which the server fetches
   * from the organisation's homepage. On unless set to false. Each person can still turn brand logos off for themselves.
   */
  SENDER_SITE_ICONS: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  /**
   * The folder holding files sent as links: files too large to attach, kept on Dakiya and downloaded by anyone with
   * the link until it expires. Unset, files cannot be sent as links. Needs PUBLIC_URL too, for the links themselves.
   */
  LINK_FILES_DIR: z.string().trim().min(1).optional(),
  /** The largest file that may be sent as a link, in megabytes. */
  LINK_FILES_MAX_MB: z.coerce.number().int().min(1).default(2048),
  /** The most one person's files sent as links, not yet expired, may take together, in megabytes. */
  LINK_FILES_TOTAL_MB: z.coerce.number().int().min(1).default(10240),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  return parsed.data;
}
