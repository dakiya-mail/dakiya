import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { LinkSettings, ProtectedMessage, SharedFile } from '@dakiya/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { fail, requireUser } from './auth.js';
import type { Config } from './config.js';
import { hashPassword, hashToken, newToken, verifyPassword, type SecretBox } from './crypto.js';
import type { Sql } from './db.js';
import { asLanguage, fromAcceptLanguage, localeOf, tr, type Language } from './i18n.js';

/**
 * Two ways of sending what should not travel inside a message itself, both kept on Dakiya and reached by a link
 * that stops working after a while: files too large to attach, and protected messages, which are read on Dakiya
 * (with a password, when the writer set one) instead of sitting in the recipient's mailbox.
 */

export interface LinkDeps {
  sql: Sql;
  config: Pick<Config, 'PUBLIC_URL' | 'LINK_FILES_DIR' | 'LINK_FILES_MAX_MB' | 'LINK_FILES_TOTAL_MB'>;
  secrets: SecretBox;
  log?: { warn: (obj: object, msg: string) => void };
}

/** Days a link may be asked to last. */
export const LINK_DAYS = { min: 1, max: 365 } as const;
/** Wrong passwords for one protected message before it refuses every try for a while, and for how long. */
const PASSWORD_TRIES = 5;
const LOCK_MINUTES = 15;

export function linkSettings(config: LinkDeps['config']): LinkSettings {
  return {
    files: Boolean(config.PUBLIC_URL && config.LINK_FILES_DIR),
    protect: Boolean(config.PUBLIC_URL),
    maxFileBytes: config.LINK_FILES_MAX_MB * 1024 * 1024,
  };
}

const base = (config: LinkDeps['config']) => config.PUBLIC_URL!.replace(/\/+$/, '');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Deletes files sent as links from the disk, by the names they are stored as. */
export async function removeLinkFiles(config: Pick<Config, 'LINK_FILES_DIR'>, storedAs: string[], log?: { warn: (obj: object, msg: string) => void }): Promise<void> {
  if (!config.LINK_FILES_DIR) return;
  for (const name of storedAs) {
    if (!UUID.test(name)) continue;
    await rm(join(config.LINK_FILES_DIR, name), { force: true }).catch((err: unknown) => log?.warn({ err: String(err) }, 'a file sent as a link could not be removed'));
  }
}

/** Deletes files and protected messages whose time is up, once an hour. */
export class LinkKeeper {
  private timer: NodeJS.Timeout | undefined;
  constructor(private readonly deps: LinkDeps) {}

  async sweep(): Promise<number> {
    const { sql, config, log } = this.deps;
    const files = await sql<{ stored_as: string }[]>`DELETE FROM shared_files WHERE expires_at <= now() RETURNING stored_as`;
    await removeLinkFiles(config, files.map((f) => f.stored_as), log);
    const messages = await sql`DELETE FROM protected_messages WHERE expires_at <= now()`;
    return files.length + messages.count + (await this.strays());
  }

  /**
   * Removes files on disk that no file sent as a link names any more: those of a user deleted, or of an upload cut
   * off when the server stopped. One still being written is left until it has been still for an hour.
   */
  private async strays(): Promise<number> {
    const { sql, config, log } = this.deps;
    if (!config.LINK_FILES_DIR) return 0;
    const names = (await readdir(config.LINK_FILES_DIR).catch(() => [] as string[])).filter((n) => UUID.test(n));
    if (names.length === 0) return 0;
    const known = new Set((await sql<{ stored_as: string }[]>`SELECT stored_as FROM shared_files WHERE stored_as IN ${sql(names)}`).map((r) => r.stored_as));
    const stray: string[] = [];
    for (const name of names.filter((n) => !known.has(n))) {
      const info = await stat(join(config.LINK_FILES_DIR, name)).catch(() => undefined);
      if (info?.isFile() && Date.now() - info.mtimeMs > 3_600_000) stray.push(name);
    }
    await removeLinkFiles(config, stray, log);
    return stray.length;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep().catch(() => {}), 3_600_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** What a protected message's recipients are sent in its place: who wrote, the link, and until when it works. */
export interface ProtectedNotice {
  /** The message kept, to take it back should the notice not go. */
  id: string;
  text: string;
  html: string;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const longDate = (lang: Language, date: Date) =>
  date.toLocaleString(lang === 'en' ? 'en-GB' : localeOf(lang), { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';

/**
 * Keeps a message on Dakiya to be read by following a link, and returns what is sent instead. The message's own
 * pictures that point at its draft are left out: the recipient could not reach them.
 */
export async function protectMessage(
  deps: LinkDeps,
  userId: string,
  message: { sender: string; recipients: string; subject: string; text: string; html?: string | undefined; days: number; password?: string | undefined },
): Promise<ProtectedNotice> {
  const { sql, config, secrets } = deps;
  const { token, hash } = newToken();
  const url = `${base(config)}/m/${token}`;
  const expires = new Date(Date.now() + message.days * 86_400_000);
  const html = message.html?.replace(/<img\b[^>]*\bsrc=["']\/api\/[^"']*["'][^>]*>/gi, '');
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO protected_messages (user_id, token_hash, sender, recipients, subject, body, body_html, password_hash, expires_at)
    VALUES (${userId}, ${hash}, ${message.sender}, ${message.recipients.slice(0, 1000)}, ${message.subject}, ${message.text}, ${html ?? null},
      ${message.password ? await hashPassword(message.password) : null}, ${expires})
    RETURNING id`;
  await sql`UPDATE protected_messages SET link_sealed = ${secrets.seal(url, `protected:${row!.id}`)} WHERE id = ${row!.id}`;
  // In the writer's language, as the message itself most likely is.
  const [writer] = await sql<{ language: string | null }[]>`SELECT language FROM users WHERE id = ${userId}`;
  const lang = asLanguage(writer?.language);
  const sent = tr(lang, '{sender} sent you a protected message. It is kept on their mail server and read there, rather than sent to your mailbox.', { sender: message.sender });
  const needs = tr(lang, 'You will need the password they gave you to open it. Ask them for it if you do not have it.');
  const until = tr(lang, 'The link stops working on {date}.', { date: longDate(lang, expires) });
  const lines = [sent, '', tr(lang, 'Read it here: {url}', { url }), '', ...(message.password ? [needs, ''] : []), until];
  return {
    id: row!.id,
    text: lines.join('\n'),
    html:
      `<p>${escapeHtml(sent)}</p>` +
      `<p><a href="${escapeHtml(url)}">${escapeHtml(tr(lang, 'Read the message'))}</a></p>` +
      (message.password ? `<p>${escapeHtml(needs)}</p>` : '') +
      `<p style="color:#666">${escapeHtml(until)}</p>`,
  };
}

/** A page of its own for the people a link was sent to: plain, with nothing that runs, and nothing fetched but the message's own pictures. */
function page(lang: Language, title: string, body: string): string {
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#f6f6f4;--panel:#fff;--fg:#1d1d1f;--muted:#6b6b70;--line:#e2e2df;--accent:#5b59d6}
@media (prefers-color-scheme:dark){:root{--bg:#161618;--panel:#1f1f22;--fg:#ececee;--muted:#9a9aa0;--line:#2f2f33;--accent:#9d9bf7}}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 16px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:22px}
h1{font-size:22px;line-height:1.25;margin:0 0 6px;letter-spacing:-.02em;overflow-wrap:anywhere}
.muted{color:var(--muted);font-size:13px}
form{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}
label{flex-basis:100%}
input{flex:1 1 220px;min-width:0;height:40px;border:1px solid var(--line);border-radius:10px;padding:0 12px;background:transparent;color:var(--fg);font:inherit}
button{height:40px;border:0;border-radius:10px;padding:0 16px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
iframe{display:block;width:100%;height:70vh;border:1px solid var(--line);border-radius:10px;background:#fff;margin-top:16px}
.text{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:16px}
.problem{color:#c0392b;margin:12px 0 0}
</style></head><body><main>${body}<p class="muted" style="margin-top:20px">${escapeHtml(tr(lang, 'Sent with Dakiya.'))}</p></main></body></html>`;
}

/** What a protected message's page may load: its own styles, and the message's pictures. Nothing runs, and it cannot be framed. */
const PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

function sendPage(reply: FastifyReply, lang: Language, status: number, title: string, body: string) {
  return reply
    .code(status)
    .header('content-type', 'text/html; charset=utf-8')
    .header('content-security-policy', PAGE_POLICY)
    .header('cache-control', 'no-store')
    .header('referrer-policy', 'no-referrer')
    .header('x-robots-tag', 'noindex')
    .header('content-language', lang)
    .header('vary', 'Accept-Language')
    .send(page(lang, title, body));
}

interface ProtectedRow {
  id: string;
  user_id: string;
  sender: string;
  recipients: string;
  subject: string;
  body: string;
  body_html: string | null;
  password_hash: string | null;
  failed_attempts: number;
  locked_until: Date | null;
  opened: number;
  created_at: Date;
  expires_at: Date;
  link_sealed: string | null;
}

interface FileRow {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: string;
  stored_as: string;
  downloads: number;
  created_at: Date;
  expires_at: Date;
  link_sealed: string | null;
}

/** Bytes of files on their way in, by person: written already, but not yet among those they keep. */
const arriving = new Map<string, number>();

export function linkRoutes(app: FastifyInstance, deps: LinkDeps): void {
  const { sql, config, secrets } = deps;
  const auth = { onRequest: requireUser(sql) };
  const settings = linkSettings(config);
  type IdParams = { Params: { id: string } };
  type TokenParams = { Params: { token: string } };

  const toFile = (row: FileRow): SharedFile => ({
    id: row.id,
    filename: row.filename,
    size: Number(row.size_bytes),
    url: row.link_sealed ? secrets.open(row.link_sealed, `file:${row.id}`) : '',
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    downloads: row.downloads,
  });
  const toProtected = (row: ProtectedRow): ProtectedMessage => ({
    id: row.id,
    subject: row.subject,
    to: row.recipients,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    hasPassword: row.password_hash !== null,
    opened: row.opened,
  });

  app.get('/api/links', auth, async (request) => {
    const files = await sql<FileRow[]>`SELECT * FROM shared_files WHERE user_id = ${request.user.id} AND expires_at > now() ORDER BY created_at DESC`;
    const messages = await sql<ProtectedRow[]>`SELECT * FROM protected_messages WHERE user_id = ${request.user.id} AND expires_at > now() ORDER BY created_at DESC`;
    return { settings, files: files.map(toFile), messages: messages.map(toProtected) };
  });

  /** Takes a file away before its time: the link stops working and the file is deleted. */
  app.delete<IdParams>('/api/links/files/:id', auth, async (request, reply) => {
    if (!z.string().uuid().safeParse(request.params.id).success) return fail(reply, 404, 'not_found', 'File not found.');
    const [gone] = await sql<{ stored_as: string }[]>`DELETE FROM shared_files WHERE id = ${request.params.id} AND user_id = ${request.user.id} RETURNING stored_as`;
    if (!gone) return fail(reply, 404, 'not_found', 'File not found.');
    if (config.LINK_FILES_DIR) await rm(join(config.LINK_FILES_DIR, gone.stored_as), { force: true });
    return reply.code(204).send();
  });

  /** Withdraws a protected message before its time: its link stops working and its text is deleted. */
  app.delete<IdParams>('/api/links/messages/:id', auth, async (request, reply) => {
    if (!z.string().uuid().safeParse(request.params.id).success) return fail(reply, 404, 'not_found', 'Message not found.');
    const gone = await sql`DELETE FROM protected_messages WHERE id = ${request.params.id} AND user_id = ${request.user.id}`;
    if (gone.count === 0) return fail(reply, 404, 'not_found', 'Message not found.');
    return reply.code(204).send();
  });

  /** Keeps a file to be sent as a link. The file is the raw request body, written to disk as it arrives. */
  void app.register(async (scope) => {
    scope.removeContentTypeParser('application/octet-stream');
    scope.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
    scope.post('/api/links/files', { ...auth, bodyLimit: settings.maxFileBytes }, async (request, reply) => {
      if (!settings.files) return fail(reply, 409, 'links_off', 'This server is not set up to send files as links.');
      const query = z
        .object({
          name: z.string().trim().min(1).max(200),
          type: z.string().trim().max(200).default('application/octet-stream'),
          days: z.coerce.number().int().min(LINK_DAYS.min).max(LINK_DAYS.max).default(30),
        })
        .safeParse(request.query);
      if (!query.success) return fail(reply, 400, 'invalid_request', 'Give the file name and how many days the link should last.');
      if (!(request.body && typeof (request.body as Readable).pipe === 'function')) return fail(reply, 415, 'unsupported', 'Send the file itself as the request body.');
      const declared = Number(request.headers['content-length'] ?? 0);
      const tooLarge = () => fail(reply, 413, 'too_large', 'Files sent as links can be {mb} MB at most.', { mb: Math.round(settings.maxFileBytes / 1024 / 1024) });
      if (declared > settings.maxFileBytes) return tooLarge();
      // What one person's files may take together, not yet expired: checked before the file is written, and again as
      // it is kept, so that files sent at once cannot together pass it.
      const totalBytes = config.LINK_FILES_TOTAL_MB * 1024 * 1024;
      const used = async () => Number((await sql<{ n: string }[]>`SELECT coalesce(sum(size_bytes), 0) AS n FROM shared_files WHERE user_id = ${request.user.id} AND expires_at > now()`)[0]!.n);
      const full = () => fail(reply, 413, 'links_full', 'Your files sent as links already take all the room there is for them. Take some back under Settings, Files and protected messages, and try again.');
      const before = await used();
      if (before + declared + (arriving.get(request.user.id) ?? 0) > totalBytes) return full();

      await mkdir(config.LINK_FILES_DIR!, { recursive: true, mode: 0o700 });
      const storedAs = randomUUID();
      const path = join(config.LINK_FILES_DIR!, storedAs);
      let size = 0;
      try {
        await pipeline(
          request.body as Readable,
          async function* (source: AsyncIterable<Buffer>) {
            for await (const chunk of source) {
              size += chunk.length;
              if (size > settings.maxFileBytes) throw Object.assign(new Error('too large'), { tooLarge: true });
              // Counted with the person's others on their way, so many at once cannot fill the disk before any is kept.
              const all = (arriving.get(request.user.id) ?? 0) + chunk.length;
              arriving.set(request.user.id, all);
              if (before + all > totalBytes) throw Object.assign(new Error('full'), { full: true });
              yield chunk;
            }
          },
          createWriteStream(path, { mode: 0o600 }),
        );
      } catch (err) {
        await rm(path, { force: true });
        if ((err as { tooLarge?: boolean }).tooLarge) return tooLarge();
        if ((err as { full?: boolean }).full) return full();
        throw err;
      } finally {
        const left = (arriving.get(request.user.id) ?? 0) - size;
        if (left > 0) arriving.set(request.user.id, left);
        else arriving.delete(request.user.id);
      }
      if (size === 0) {
        await rm(path, { force: true });
        return fail(reply, 400, 'empty', 'That file is empty.');
      }
      const { token, hash } = newToken();
      const row = await sql.begin(async (tx) => {
        await tx`SELECT 1 FROM users WHERE id = ${request.user.id} FOR UPDATE`;
        const [taken] = await tx<{ n: string }[]>`SELECT coalesce(sum(size_bytes), 0) AS n FROM shared_files WHERE user_id = ${request.user.id} AND expires_at > now()`;
        if (Number(taken!.n) + size > totalBytes) return undefined;
        const [kept] = await tx<FileRow[]>`
          INSERT INTO shared_files (user_id, token_hash, filename, mime_type, size_bytes, stored_as, expires_at)
          VALUES (${request.user.id}, ${hash}, ${query.data.name.replace(/[\u0000-\u001f\u007f/\\]/g, '_')}, ${query.data.type}, ${size}, ${storedAs},
            now() + make_interval(days => ${query.data.days}))
          RETURNING *`;
        return kept;
      });
      if (!row) {
        await rm(path, { force: true });
        return full();
      }
      const sealed = secrets.seal(`${base(config)}/files/${token}`, `file:${row!.id}`);
      await sql`UPDATE shared_files SET link_sealed = ${sealed} WHERE id = ${row!.id}`;
      return reply.code(201).send({ file: toFile({ ...row!, link_sealed: sealed }) });
    });
  });

  /** Anyone with a file's link downloads it, until the link expires. Always as a download, never shown as a page here. */
  app.get<TokenParams>('/files/:token', { config: { rateLimit: { max: 60, timeWindow: 60_000 } } }, async (request, reply) => {
    const [row] = await sql<FileRow[]>`
      UPDATE shared_files SET downloads = downloads + 1 WHERE token_hash = ${hashToken(request.params.token)} AND expires_at > now() RETURNING *`;
    if (!row || !config.LINK_FILES_DIR) {
      const lang = fromAcceptLanguage(request.headers['accept-language']);
      return sendPage(reply, lang, 404, tr(lang, 'Not found'), `<div class="card"><h1>${escapeHtml(tr(lang, 'This link does not work'))}</h1><p>${escapeHtml(tr(lang, 'The file may have expired or been taken away by whoever sent it.'))}</p></div>`);
    }
    return reply
      .header('content-type', 'application/octet-stream')
      .header('content-length', row.size_bytes)
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`)
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, no-store')
      .header('referrer-policy', 'no-referrer')
      .header('x-robots-tag', 'noindex')
      .send(createReadStream(join(config.LINK_FILES_DIR, row.stored_as)));
  });

  /** The page a protected message's link opens: the message itself, or first a box for its password. */
  void app.register(async (scope) => {
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 }, (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });
    const limited = { config: { rateLimit: { max: 30, timeWindow: 60_000 } } };

    // In the language the reader's browser asks for: they have no account here to have chosen one.
    async function show(token: string, password: string | undefined, lang: Language, reply: FastifyReply) {
      const [row] = await sql<ProtectedRow[]>`SELECT * FROM protected_messages WHERE token_hash = ${hashToken(token)}`;
      if (!row || row.expires_at <= new Date()) {
        return sendPage(reply, lang, row ? 410 : 404, tr(lang, 'Message not available'), `<div class="card"><h1>${escapeHtml(tr(lang, 'This message is not available'))}</h1><p>${escapeHtml(tr(lang, 'It may have expired, or been withdrawn by whoever sent it.'))}</p></div>`);
      }
      const heading =
        `<h1>${escapeHtml(row.subject || tr(lang, '(no subject)'))}</h1>` +
        `<p class="muted">${escapeHtml(tr(lang, 'From {sender}. Available until {date}.', { sender: row.sender, date: longDate(lang, row.expires_at) }))}</p>`;
      if (row.password_hash) {
        let locked = row.locked_until && row.locked_until > new Date();
        let problem = '';
        if (password !== undefined && !locked) {
          // Each try is counted before the password is checked, in one step, so that many sent at once are each counted;
          // the try that reaches the limit rests the message for a while, so it cannot be guessed at speed.
          const [counted] = await sql<{ tries: number }[]>`
            UPDATE protected_messages SET failed_attempts = failed_attempts + 1,
              locked_until = CASE WHEN failed_attempts + 1 >= ${PASSWORD_TRIES} THEN now() + make_interval(mins => ${LOCK_MINUTES}) END
            WHERE id = ${row.id} AND (locked_until IS NULL OR locked_until <= now()) RETURNING failed_attempts AS tries`;
          if (!counted) locked = true;
          else if (await verifyPassword(password, row.password_hash)) return open(row, heading, lang, reply);
          else if (counted.tries >= PASSWORD_TRIES) {
            await sql`UPDATE protected_messages SET failed_attempts = 0 WHERE id = ${row.id}`;
            problem = tr(lang, 'Too many wrong passwords. Try again in {minutes} minutes.', { minutes: LOCK_MINUTES });
          } else problem = tr(lang, 'That is not the password.');
        }
        if (locked) problem = tr(lang, 'Too many wrong passwords. Try again later.');
        return sendPage(
          reply,
          lang,
          problem ? 403 : 200,
          tr(lang, 'Protected message'),
          `<div class="card">${heading}<form method="post"><label for="password">${escapeHtml(tr(lang, 'This message needs the password its writer gave you.'))}</label>` +
            `<input id="password" name="password" type="password" autocomplete="off" required autofocus><button type="submit">${escapeHtml(tr(lang, 'Open'))}</button></form>` +
            (problem ? `<p class="problem" role="alert">${escapeHtml(problem)}</p>` : '') +
            '</div>',
        );
      }
      return open(row, heading, lang, reply);
    }

    async function open(row: ProtectedRow, heading: string, lang: Language, reply: FastifyReply) {
      await sql`UPDATE protected_messages SET opened = opened + 1, failed_attempts = 0, locked_until = NULL WHERE id = ${row.id}`;
      // The writer's own formatting, in a frame where nothing can run; links open in a new tab.
      const content = row.body_html
        ? `<iframe title="${escapeHtml(tr(lang, 'The message'))}" sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc="${escapeHtml(
            `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>body{margin:16px;color:#1d1d1f;font:15px/1.6 system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style></head><body>${row.body_html}</body></html>`,
          )}"></iframe>`
        : `<div class="text">${escapeHtml(row.body)}</div>`;
      return sendPage(reply, lang, 200, row.subject || tr(lang, 'Message'), `<div class="card">${heading}${content}</div>`);
    }

    const language = (request: { headers: { 'accept-language'?: string | undefined } }) => fromAcceptLanguage(request.headers['accept-language']);
    scope.get<TokenParams>('/m/:token', limited, async (request, reply) => show(request.params.token, undefined, language(request), reply));
    scope.post<TokenParams & { Body: { password?: string } }>('/m/:token', limited, async (request, reply) =>
      show(request.params.token, typeof request.body?.password === 'string' ? request.body.password.slice(0, 200) : '', language(request), reply),
    );
  });
}
