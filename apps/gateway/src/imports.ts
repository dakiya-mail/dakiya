import type { MailImport } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { fail, parseBody, requireUser } from './auth.js';
import type { Sql } from './db.js';
import type postgres from 'postgres';
import type { MailSession } from './mail/backend.js';
import { detectMailFile, openMailFile, type MailFileKind } from './mail/mail-files.js';
import { describeError, type SyncService } from './sync.js';
import { reaches } from './access.js';
import { say } from './said.js';

interface ImportRow {
  id: string;
  user_id: string;
  from_account: string | null;
  to_account: string;
  source_name: string | null;
  source_kind: MailFileKind | null;
  status: MailImport['status'];
  total: number;
  copied: number;
  skipped: number;
  failed: number;
  error: string | null;
  started_at: Date;
  finished_at: Date | null;
}

const toImport = (row: ImportRow): MailImport => ({
  id: row.id,
  ...(row.from_account ? { fromAccountId: row.from_account } : {}),
  ...(row.source_name && row.source_kind ? { file: { name: row.source_name, kind: row.source_kind } } : {}),
  toAccountId: row.to_account,
  status: row.status,
  total: row.total,
  copied: row.copied,
  skipped: row.skipped,
  failed: row.failed,
  ...(row.error ? { error: row.error } : {}),
  startedAt: row.started_at.toISOString(),
  ...(row.finished_at ? { finishedAt: row.finished_at.toISOString() } : {}),
});

/** Folders whose contents are not worth carrying over. */
const SKIPPED_ROLES = new Set(['junk', 'trash', 'drafts']);
const TOP_FOLDER = 'Imported';

export interface ImporterDeps {
  sql: Sql;
  /** Opens a connection of its own to an account, so a long copy does not hold up reading mail. */
  open: (accountId: string) => Promise<MailSession>;
  sync: SyncService;
  /** Where uploaded files wait while they are read. */
  dir?: string;
  log?: { warn: (obj: object, msg: string) => void };
}

/**
 * Copies every message of one account into another, under an "Imported"
 * folder there. The mail in the first account is only read, never changed.
 */
export class Importer {
  private readonly running = new Map<string, Promise<void>>();

  constructor(private readonly deps: ImporterDeps) {}

  /** Where uploaded files wait while they are read. */
  get dir(): string {
    return this.deps.dir ?? join(tmpdir(), 'dakiya-imports');
  }

  /** Imports that were under way when the server last stopped can no longer finish; say so, and clear away their files. */
  async markInterrupted(): Promise<void> {
    await this.deps.sql`UPDATE imports SET status = 'interrupted', finished_at = now() WHERE status = 'running'`;
    await rm(this.dir, { recursive: true, force: true }).catch(() => {});
  }

  start(row: ImportRow, file?: string): void {
    const work = file ? this.runFile(row, file).finally(() => rm(file, { force: true })) : this.run(row);
    const run = work
      .catch(async (err) => {
        this.deps.log?.warn({ importId: row.id, err: describeError(err) }, 'mail import failed');
        await this.deps.sql`UPDATE imports SET status = 'failed', error = ${describeError(err)}, finished_at = now() WHERE id = ${row.id} AND status = 'running'`;
      })
      .finally(() => this.running.delete(row.id));
    this.running.set(row.id, run);
  }

  /** Resolves when the import has stopped, for tests and shutdown. */
  async settled(id: string): Promise<void> {
    await this.running.get(id);
  }

  /** Makes folders on demand in the account being copied into, parents first: not every server creates them by itself. */
  private async folders(to: MailSession, joiner: string): Promise<(path: string) => Promise<void>> {
    const existing = new Set((await to.listMailboxes()).map((box) => box.path));
    return async (path: string) => {
      if (existing.has(path)) return;
      const parts = path.split(joiner);
      for (let depth = 1; depth <= parts.length; depth += 1) {
        const partial = parts.slice(0, depth).join(joiner);
        if (existing.has(partial)) continue;
        await to.createMailbox(partial).catch(() => {});
        existing.add(partial);
      }
    };
  }

  /** Writes progress down. False once the import has been cancelled. */
  private async save(id: string, tally: { copied: number; skipped: number; failed: number }): Promise<boolean> {
    const [state] = await this.deps.sql<{ status: string }[]>`
      UPDATE imports SET copied = ${tally.copied}, skipped = ${tally.skipped}, failed = ${tally.failed} WHERE id = ${id} RETURNING status`;
    return state?.status === 'running';
  }

  private async delimiter(accountId: string): Promise<string> {
    const [inbox] = await this.deps.sql<{ delimiter: string }[]>`SELECT delimiter FROM mailboxes WHERE account_id = ${accountId} AND role = 'inbox' LIMIT 1`;
    return inbox?.delimiter ?? '/';
  }

  /** Brings the mail in an uploaded file into an account, under Imported / the file's name. */
  private async runFile(row: ImportRow, file: string): Promise<void> {
    const { sql, open, sync } = this.deps;
    const joiner = await this.delimiter(row.to_account);
    const { total, messages } = await openMailFile(file, row.source_kind!);
    await sql`UPDATE imports SET total = ${total} WHERE id = ${row.id}`;
    const clean = (part: string) => part.split(joiner).join('-').trim() || 'Untitled';
    const base = [TOP_FOLDER, clean((row.source_name ?? 'File').replace(/\.(mbox|mbx|eml|pst)$/i, ''))];

    const to = await open(row.to_account);
    try {
      const ensure = await this.folders(to, joiner);
      const tally = { copied: 0, skipped: 0, failed: 0 };
      let sinceSave = 0;
      for await (const message of messages) {
        if ('skipped' in message) tally.skipped += 1;
        else {
          try {
            const [fresh] = await sql`
              INSERT INTO file_imported_messages (to_account, message_key) VALUES (${row.to_account}, ${message.key}) ON CONFLICT DO NOTHING RETURNING 1`;
            if (!fresh) tally.skipped += 1;
            else {
              const target = [...base, ...message.folder.map(clean)].join(joiner);
              await ensure(target);
              await to.append(target, message.raw, message.flags, message.date);
              tally.copied += 1;
            }
          } catch (err) {
            tally.failed += 1;
            await sql`DELETE FROM file_imported_messages WHERE to_account = ${row.to_account} AND message_key = ${message.key}`.catch(() => {});
            this.deps.log?.warn({ importId: row.id, err: describeError(err) }, 'a message could not be imported');
          }
        }
        sinceSave += 1;
        if (sinceSave >= 20) {
          sinceSave = 0;
          if (!(await this.save(row.id, tally))) return;
        }
      }
      if (await this.save(row.id, tally)) await sql`UPDATE imports SET status = 'done', finished_at = now() WHERE id = ${row.id} AND status = 'running'`;
    } finally {
      await to.close().catch(() => {});
      void sync.syncAccount(row.to_account).catch(() => {});
    }
  }

  private async run(row: ImportRow): Promise<void> {
    const { sql, open, sync } = this.deps;
    const [source] = await sql<{ address: string }[]>`SELECT address FROM accounts WHERE id = ${row.from_account}`;
    if (!source) throw new Error(say('The account to copy from no longer exists.'));
    const joiner = await this.delimiter(row.to_account);

    const from = await open(row.from_account!);
    const to = await open(row.to_account);
    try {
      // Gmail's All Mail repeats every message, so it is read last: by then most of it is already copied.
      const listed = await from.listMailboxes();
      // A folder inside Trash was deleted on the server, and is left behind with Trash itself.
      const bins = listed.filter((box) => box.role === 'trash').map((box) => box.path + box.delimiter);
      const folders = listed
        .filter((box) => !SKIPPED_ROLES.has(box.role ?? '') && !bins.some((bin) => box.path.startsWith(bin)))
        .sort((a, b) => Number(a.role === 'all') - Number(b.role === 'all'));
      const listings = [];
      for (const box of folders) listings.push({ box, messages: await from.listAll(box.path) });
      await sql`UPDATE imports SET total = ${listings.reduce((sum, l) => sum + l.messages.length, 0)} WHERE id = ${row.id}`;

      const ensure = await this.folders(to, joiner);
      const tally = { copied: 0, skipped: 0, failed: 0 };
      let sinceSave = 0;
      const save = async () => {
        sinceSave = 0;
        return this.save(row.id, tally);
      };

      for (const { box, messages } of listings) {
        if (messages.length === 0) continue;
        // The folder keeps its own name and place, under Imported / the old address.
        const segments = box.path.split(box.delimiter).map((part) => part.split(joiner).join('-'));
        const target = [TOP_FOLDER, source.address, ...segments].join(joiner);
        await ensure(target);

        for (const message of messages) {
          const key = message.messageId ?? `${box.path}:${message.uid}`;
          try {
            const [fresh] = await sql`
              INSERT INTO imported_messages (from_account, to_account, message_key) VALUES (${row.from_account!}, ${row.to_account}, ${key})
              ON CONFLICT DO NOTHING RETURNING 1`;
            if (!fresh) tally.skipped += 1;
            else {
              const raw = await from.fetchRaw(box.path, message.uid);
              if (!raw) throw new Error('message no longer on the server');
              await to.append(target, raw, message.flags.filter((flag) => flag === '\\Seen' || flag === '\\Flagged' || flag === '\\Answered'), message.date);
              tally.copied += 1;
            }
          } catch (err) {
            tally.failed += 1;
            // Not copied after all, so a later run may try it again.
            await sql`DELETE FROM imported_messages WHERE from_account = ${row.from_account} AND to_account = ${row.to_account} AND message_key = ${key}`.catch(() => {});
            this.deps.log?.warn({ importId: row.id, folder: box.path, err: describeError(err) }, 'a message could not be imported');
          }
          sinceSave += 1;
          // Progress is written every so often; that is also when a cancel is noticed.
          if (sinceSave >= 20 && !(await save())) return;
        }
      }
      if (await save()) await sql`UPDATE imports SET status = 'done', finished_at = now() WHERE id = ${row.id} AND status = 'running'`;
    } finally {
      await from.close().catch(() => {});
      await to.close().catch(() => {});
      void sync.syncAccount(row.to_account).catch(() => {});
    }
  }
}

const startBody = z.object({ fromAccountId: z.string().uuid(), toAccountId: z.string().uuid() });

/** Who is sending a file to import just now. */
const uploading = new Set<string>();

export function importRoutes(app: FastifyInstance, { sql, importer, maxBytes }: { sql: Sql; importer: Importer; maxBytes: number }): void {
  const auth = { onRequest: requireUser(sql) };

  app.get('/api/imports', auth, async (request) => {
    const rows = await sql<ImportRow[]>`SELECT * FROM imports WHERE user_id = ${request.user.id} ORDER BY started_at DESC LIMIT 20`;
    return { imports: rows.map(toImport) };
  });

  /**
   * Records a new import for a person unless one of theirs is already running, as one step: several asked for at
   * once (files still arriving pass the first check together) start one, and the rest are told one is running.
   */
  const claim = (userId: string, insert: (tx: postgres.TransactionSql) => Promise<ImportRow[]>): Promise<ImportRow | undefined> =>
    sql.begin(async (tx) => {
      await tx`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`;
      const [busy] = await tx`SELECT 1 FROM imports WHERE user_id = ${userId} AND status = 'running'`;
      return busy ? undefined : (await insert(tx))[0];
    });

  app.post('/api/imports', auth, async (request, reply) => {
    const body = parseBody(startBody, request.body, reply);
    if (!body) return reply;
    if (body.fromAccountId === body.toAccountId) return fail(reply, 400, 'invalid_request', 'Choose two different accounts.');
    // Copying reads all of one account and writes into the other, so both must be the user's in full.
    const owned = await sql`SELECT a.id FROM accounts a WHERE ${reaches(sql, request.user.id, 'full')} AND a.id IN ${sql([body.fromAccountId, body.toAccountId])}`;
    if (owned.length !== 2) return fail(reply, 404, 'not_found', 'Account not found.');
    const [busy] = await sql`SELECT 1 FROM imports WHERE user_id = ${request.user.id} AND status = 'running'`;
    if (busy) return fail(reply, 409, 'busy', 'An import is already running. Wait for it to finish, or cancel it.');

    const row = await claim(request.user.id, (tx) => tx<ImportRow[]>`
      INSERT INTO imports (user_id, from_account, to_account) VALUES (${request.user.id}, ${body.fromAccountId}, ${body.toAccountId}) RETURNING *`);
    if (!row) return fail(reply, 409, 'busy', 'An import is already running. Wait for it to finish, or cancel it.');
    importer.start(row);
    return reply.code(202).send({ import: toImport(row!) });
  });

  /**
   * Imports the mail in a file: an mbox (Gmail's Takeout, Thunderbird, Apple Mail), a single message (.eml) or an
   * Outlook data file (.pst). The file is the raw request body. It is kept on disk only while it is read.
   */
  void app.register(async (scope) => {
    // The file is passed on as it arrives rather than held in memory.
    scope.removeContentTypeParser('application/octet-stream');
    scope.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
    scope.post('/api/imports/file', auth, async (request, reply) => {
      const query = z.object({ accountId: z.string().uuid(), name: z.string().trim().min(1).max(200) }).safeParse(request.query);
      if (!query.success) return fail(reply, 400, 'invalid_request', 'Say which account to import into and the file name.');
      if (!(request.body && typeof (request.body as Readable).pipe === 'function')) return fail(reply, 415, 'unsupported', 'Send the file itself as the request body.');
      const body = request.body as Readable;
      const declared = Number(request.headers['content-length'] ?? 0);
      if (declared > maxBytes) return fail(reply, 413, 'too_large', 'That file is larger than this server accepts ({mb} MB).', { mb: Math.round(maxBytes / 1024 / 1024) });
      const [owned] = await sql`SELECT a.id FROM accounts a WHERE ${reaches(sql, request.user.id, 'full')} AND a.id = ${query.data.accountId}`;
      if (!owned) return fail(reply, 404, 'not_found', 'Account not found.');
      const [busy] = await sql`SELECT 1 FROM imports WHERE user_id = ${request.user.id} AND status = 'running'`;
      if (busy || uploading.has(request.user.id)) return fail(reply, 409, 'busy', 'An import is already running. Wait for it to finish, or cancel it.');
      // One file at a time from each person: held until this answer is over, however it ends.
      uploading.add(request.user.id);
      reply.raw.once('close', () => uploading.delete(request.user.id));

      await mkdir(importer.dir, { recursive: true, mode: 0o700 });
      const path = join(importer.dir, randomUUID());
      let size = 0;
      try {
        await pipeline(
          body,
          async function* (source: AsyncIterable<Buffer>) {
            for await (const chunk of source) {
              size += chunk.length;
              if (size > maxBytes) throw Object.assign(new Error('too large'), { tooLarge: true });
              yield chunk;
            }
          },
          createWriteStream(path, { mode: 0o600 }),
        );
      } catch (err) {
        await rm(path, { force: true });
        if ((err as { tooLarge?: boolean }).tooLarge) return fail(reply, 413, 'too_large', 'That file is larger than this server accepts ({mb} MB).', { mb: Math.round(maxBytes / 1024 / 1024) });
        throw err;
      }
      const kind = size === 0 ? undefined : await detectMailFile(path, query.data.name);
      if (!kind) {
        await rm(path, { force: true });
        return fail(reply, 400, 'unknown_file', 'That file is not one Dakiya can read. Choose an mbox file, a saved message (.eml) or an Outlook data file (.pst).');
      }
      const row = await claim(request.user.id, (tx) => tx<ImportRow[]>`
        INSERT INTO imports (user_id, to_account, source_name, source_kind) VALUES (${request.user.id}, ${query.data.accountId}, ${query.data.name}, ${kind}) RETURNING *`);
      if (!row) {
        await rm(path, { force: true });
        return fail(reply, 409, 'busy', 'An import is already running. Wait for it to finish, or cancel it.');
      }
      importer.start(row, path);
      return reply.code(202).send({ import: toImport(row!) });
    });
  });

  /** Stops a running import. What was already copied stays. */
  app.post<{ Params: { id: string } }>('/api/imports/:id/cancel', auth, async (request, reply) => {
    if (!z.string().uuid().safeParse(request.params.id).success) return fail(reply, 404, 'not_found', 'Import not found.');
    const [row] = await sql<ImportRow[]>`
      UPDATE imports SET status = 'cancelled', finished_at = now()
      WHERE id = ${request.params.id} AND user_id = ${request.user.id} AND status = 'running' RETURNING *`;
    if (!row) return fail(reply, 404, 'not_found', 'No running import to cancel.');
    return { import: toImport(row) };
  });
}
