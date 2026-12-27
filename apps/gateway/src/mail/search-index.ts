import { hkdfSync } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { EmailAddress } from '@dakiya/shared';
import Database from 'better-sqlite3-multiple-ciphers';
import type { AccountRow, CredentialStore } from '../credentials.js';
import type { Sql } from '../db.js';
import { describeError } from '../sync.js';
import type { MailCredentials, MailSession } from './backend.js';
import { ImapSession } from './imap.js';
import { attachmentText, needsWhole, readerFor } from './attachment-text.js';
import PostalMime from 'postal-mime';
import { htmlToText, tidyPreview } from './preview.js';

/** What the file is laid out as. An index of any other version is thrown away and built again. */
const VERSION = '1';
/** How much of a message's text part is read from the mail server, and how much of its text is kept. */
const BODY_BYTES = 64 * 1024;
const BODY_CHARS = 32 * 1024;
/** How many messages of an account have their text read at a time, and the pause between, to go easy on its server. */
const BODY_BATCH = 100;
const BODY_PAUSE_MS = 200;
/** An account whose mail server could not be read is tried again after this long. */
const RETRY_MS = 10 * 60_000;
/** Mail that has just arrived or gone is taken in this soon after the database says so, as one change. */
const SETTLE_MS = 300;
/** Words shorter than this cannot be looked up in the index; it stores each run of three characters. */
export const SHORTEST_WORD = 3;
/** At most this many words of a search are looked up in the index, the longest; each costs time the whole server waits for. */
export const MOST_WORDS = 8;
/** Deleted mail is cleared out of the file this often, a few pages at a time with pauses between, so searches carry on. */
const PURGE_EVERY_MS = 3600_000;
const PURGE_PAGES = 32;
const PURGE_PAUSE_MS = 10;
/** A search takes at most this many of the newest matches from the index: many pages' worth. */
export const MATCH_LIMIT = 5000;
/** Searches sorted by how well they match give this many of the best. */
export const RANKED_LIMIT = 200;
/** Attachments are read for this many messages of an account at a time; each file up to this size, and this much of their words kept per message. */
const FILE_BATCH = 20;
const FILE_BYTES = 10 * 1024 * 1024;
const FILE_CHARS = 32 * 1024;
/** Encrypted mail is fetched whole to be opened: this many messages of an account at a time, none larger than this. */
const SEALED_BATCH = 10;
const SEALED_BYTES = 32 * 1024 * 1024;

export interface SearchIndexDeps {
  /** The index file. */
  path: string;
  /** Dakiya's secret key, DAKIYA_SECRET_KEY, from which the key the file is encrypted with is made. */
  secret: Buffer;
  sql: Sql;
  credentials: CredentialStore;
  /**
   * Opens encrypted mail with the keys of the people who have the account (S/MIME), saying whose keys opened it. Without
   * it, encrypted mail is found by its subject and sender only.
   */
  smime?: { openForSearch(raw: Buffer, accountId: string): Promise<{ raw: Buffer; fingerprints: string[] } | undefined> };
  /** Replaced in tests; opens a session to the account's mail server. */
  openSession?: (creds: MailCredentials) => Promise<MailSession>;
  log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
}

interface HeaderRow {
  id: string;
  mailbox_id: string;
  uid: string;
  received_at: Date;
  subject: string;
  from_addrs: EmailAddress[];
  to_addrs: EmailAddress[];
  preview: string;
  attachment_names: string[] | null;
}

interface Doc {
  rowid: number;
  email_id: string;
  mailbox_id: string;
  uid: number;
}

/**
 * The key the index file is encrypted with, made from Dakiya's secret key: the file holds the words of everyone's mail,
 * so a copy of it, in a backup of the disk or taken from the server, is of no use without the key as well.
 */
export function indexKey(secret: Buffer): string {
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'dakiya search index', 32)).toString('hex');
}

/** Opens the file with the key. Every page of it is encrypted, the files SQLite keeps beside it too. */
function openWith(path: string, key: string): Database.Database {
  const db = new Database(path);
  db.pragma("cipher = 'sqlcipher'");
  db.pragma(`hexkey = '${key}'`);
  return db;
}

/** True for an index written before indexes were encrypted: a plain SQLite file starts with these bytes. */
function isPlain(path: string): boolean {
  const head = Buffer.alloc(16);
  const file = openSync(path, 'r');
  try {
    return readSync(file, head, 0, 16, 0) === 16 && head.toString('latin1') === 'SQLite format 3\u0000';
  } finally {
    closeSync(file);
  }
}

/** Encrypts an index written before indexes were, in place; it can only be done without the log beside it. */
function encryptPlain(path: string, key: string): void {
  const db = new Database(path);
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.pragma('journal_mode = DELETE');
    db.pragma("cipher = 'sqlcipher'");
    db.pragma(`hexrekey = '${key}'`);
  } finally {
    db.close();
  }
}

/** Opens the index file, private to this user and encrypted, laying it out afresh when it is new or of another version. */
function openIndex(path: string, secret: Buffer): Database.Database {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Made private before anything is written to it; SQLite gives the files it keeps beside it the same permissions.
  const create = () => {
    closeSync(openSync(path, 'a', 0o600));
    chmodSync(path, 0o600);
  };
  create();
  const key = indexKey(secret);
  if (isPlain(path)) encryptPlain(path, key);
  let db = openWith(path, key);
  try {
    db.prepare('SELECT count(*) FROM sqlite_master').get();
  } catch {
    // Encrypted with another key, as when DAKIYA_SECRET_KEY was replaced: it cannot be read, so it is built again.
    db.close();
    for (const end of ['', '-wal', '-shm']) rmSync(path + end, { force: true });
    create();
    db = openWith(path, key);
  }
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  // Pages that held deleted mail are overwritten with zeros, not left in the file; scratch space is kept in memory, not in temporary files.
  db.pragma('secure_delete = ON');
  db.pragma('temp_store = MEMORY');
  // The log beside the file is cut back after each checkpoint, so it does not keep old pages either.
  db.pragma('journal_size_limit = 67108864');
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  if (db.prepare('SELECT value FROM meta WHERE key = ?').pluck().get('version') !== VERSION) {
    db.exec(`
      DROP TABLE IF EXISTS words;
      DROP TABLE IF EXISTS docs;
      -- One row per message kept in the database. body is 1 once its text has been read from the mail server.
      CREATE TABLE docs (
        rowid INTEGER PRIMARY KEY,
        email_id TEXT NOT NULL UNIQUE,
        account_id TEXT NOT NULL,
        mailbox_id TEXT NOT NULL,
        uid INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        body INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX docs_account_date ON docs (account_id, received_at);
      CREATE INDEX docs_unread_text ON docs (account_id, received_at) WHERE body = 0;
      -- The words of each message, by docs.rowid. Trigrams find any part of a word, as typed into the search box;
      -- the text itself is not kept, only what finds it.
      CREATE VIRTUAL TABLE words USING fts5(
        subject, people, extra, body,
        tokenize = 'trigram remove_diacritics 1', content = '', contentless_delete = 1
      );
    `);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('version', VERSION);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('secure', '1');
  }
  // The words inside attachments, added later: a table of their own, so the rest of the index is kept as it is.
  // docs.files is 0 until a message's attachments have been read, 1 after (or when it has none to read).
  if (!(db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all('docs') as string[]).includes('files')) {
    db.exec(`
      ALTER TABLE docs ADD COLUMN files INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX docs_unread_files ON docs (account_id, received_at) WHERE body = 1 AND files = 0;
    `);
  }
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS filewords USING fts5(text, tokenize = 'trigram remove_diacritics 1', content = '', contentless_delete = 1)`);
  // The words of encrypted mail, added later. docs.smime is 1 for a message wrapped in S/MIME (one with an smime.p7m),
  // and docs.opened 0 while it waits to be opened; sealed_for says by whose keys (their fingerprints) it was, as only
  // they may find it by these words.
  if (!(db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all('docs') as string[]).includes('smime')) {
    db.exec(`
      ALTER TABLE docs ADD COLUMN smime INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE docs ADD COLUMN opened INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX docs_unopened ON docs (account_id, received_at) WHERE smime = 1 AND opened = 0;
    `);
  }
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS sealedwords USING fts5(text, tokenize = 'trigram remove_diacritics 1', content = '', contentless_delete = 1);
    CREATE TABLE IF NOT EXISTS sealed_for (rowid INTEGER NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY (rowid, fingerprint)) WITHOUT ROWID;
  `);
  return db;
}

/**
 * An index written before deleted mail was cleared out of the file may still hold some, in pages it no longer uses.
 * Once, it is merged into one piece, dropping what was deleted, and the file rebuilt, leaving nothing of the old pages.
 * Returns whether that was done.
 */
function clearOldPages(db: Database.Database): boolean {
  const get = db.prepare('SELECT value FROM meta WHERE key = ?').pluck();
  if (get.get('secure') === '1') return false;
  db.exec("INSERT INTO words (words) VALUES ('optimize')");
  db.exec('VACUUM');
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('secure', '1');
  return true;
}

/** The queries the index runs, prepared once. */
function statements(db: Database.Database) {
  return {
    held: db.prepare<[string], { rowid: number; email_id: string }>('SELECT rowid, email_id FROM docs WHERE account_id = ?'),
    accounts: db.prepare('SELECT DISTINCT account_id FROM docs').pluck(),
    waiting: db.prepare('SELECT DISTINCT account_id FROM docs WHERE body = 0 OR files = 0 OR (smime = 1 AND opened = 0)').pluck(),
    unread: db.prepare<[string, number], Doc>('SELECT rowid, email_id, mailbox_id, uid FROM docs WHERE account_id = ? AND body = 0 ORDER BY received_at DESC LIMIT ?'),
    addDoc: db.prepare('INSERT OR IGNORE INTO docs (email_id, account_id, mailbox_id, uid, received_at, files, smime, opened) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    unopened: db.prepare<[string, number], Doc>('SELECT rowid, email_id, mailbox_id, uid FROM docs WHERE account_id = ? AND body = 1 AND smime = 1 AND opened = 0 ORDER BY received_at DESC LIMIT ?'),
    markOpened: db.prepare('UPDATE docs SET opened = 1 WHERE rowid = ?'),
    putSealed: db.prepare('INSERT OR REPLACE INTO sealedwords (rowid, text) VALUES (?, ?)'),
    dropSealed: db.prepare('DELETE FROM sealedwords WHERE rowid = ?'),
    sealFor: db.prepare('INSERT OR IGNORE INTO sealed_for (rowid, fingerprint) VALUES (?, ?)'),
    dropSealedFor: db.prepare('DELETE FROM sealed_for WHERE rowid = ?'),
    markSmime: db.prepare('UPDATE docs SET smime = 1, opened = 0 WHERE email_id = ?'),
    unreadFiles: db.prepare<[string, number], Doc>('SELECT rowid, email_id, mailbox_id, uid FROM docs WHERE account_id = ? AND body = 1 AND files = 0 ORDER BY received_at DESC LIMIT ?'),
    putFiles: db.prepare('INSERT OR REPLACE INTO filewords (rowid, text) VALUES (?, ?)'),
    dropFiles: db.prepare('DELETE FROM filewords WHERE rowid = ?'),
    markFiles: db.prepare('UPDATE docs SET files = 1 WHERE rowid = ?'),
    putWords: db.prepare('INSERT OR REPLACE INTO words (rowid, subject, people, extra, body) VALUES (?, ?, ?, ?, ?)'),
    dropDoc: db.prepare('DELETE FROM docs WHERE rowid = ?'),
    dropWords: db.prepare('DELETE FROM words WHERE rowid = ?'),
    markRead: db.prepare('UPDATE docs SET body = 1 WHERE rowid = ?'),
    counts: db.prepare<[], { messages: number; read: number; files: number }>('SELECT count(*) AS messages, coalesce(sum(body), 0) AS read, coalesce(sum(files), 0) AS files FROM docs'),
    meta: db.prepare('SELECT value FROM meta WHERE key = ?').pluck(),
    setMeta: db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
    // Merges a few pages of the index, dropping what was deleted from them; a step that changes nothing means it is done.
    merges: ['words', 'filewords', 'sealedwords'].map((table) => db.prepare(`INSERT INTO ${table} (${table}, rank) VALUES ('merge', ?)`)),
    changes: db.prepare('SELECT total_changes()').pluck(),
  };
}

/** The subject, the people, and the rest of what the database knows of a message, as the index takes them. */
function headerText(row: HeaderRow): [string, string, string] {
  const people = [...row.from_addrs, ...row.to_addrs].map((a) => (a.name ? `${a.name} ${a.address}` : a.address)).join(' ');
  return [row.subject, people, [row.preview, ...(row.attachment_names ?? [])].join(' ')];
}

/** A message wrapped in S/MIME, by the file its wrapping travels as. */
const wrapped = (names: string[] | null) => (names ?? []).some((name) => /\.p7m$/i.test(name));

/** The words of a message opened from its encryption: its text (or its formatting's), and what its attachments say. */
async function sealedText(raw: Buffer): Promise<string> {
  const mail = await PostalMime.parse(raw);
  const own = mail.text?.trim() ? mail.text : mail.html ? htmlToText(mail.html.replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)\b[^<>]*>/gi, '\n')) : '';
  const parts = [tidyPreview(own).slice(0, BODY_CHARS)];
  let left = FILE_CHARS;
  for (const file of mail.attachments) {
    if (left <= 0) break;
    const data = Buffer.from(typeof file.content === 'string' ? Buffer.from(file.content) : new Uint8Array(file.content));
    if (data.length > FILE_BYTES || !readerFor(file.filename ?? '', file.mimeType)) continue;
    const text = await attachmentText(file.filename ?? '', file.mimeType, data, left).catch(() => '');
    if (text) {
      parts.push(text);
      left -= text.length;
    }
  }
  return parts.filter(Boolean).join('\n');
}

/** Text worth finding: an encrypted message's text is not its words. */
const readable = (text: string) => (text.startsWith('-----BEGIN PGP MESSAGE-----') ? '' : text);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The search index: every message the database keeps, with its text read from the mail server, in an encrypted SQLite file.
 * The operating system keeps the file in memory while it is used, so a search costs a lookup, not a pass over all mail.
 *
 * The database stays the record of what mail there is. The index follows it, told by the database whenever an
 * account gains or loses mail, and can be thrown away and built again at any time. Headers are taken from the
 * database at once; message text is read from each account's mail server in the background, newest first.
 */
export class SearchIndex {
  private readonly db: Database.Database;
  /** True once every message in the database has been taken in, so a search can rely on the index. */
  private complete = false;
  private stopping = false;
  private listener: { unlisten: () => Promise<void> } | undefined;
  /** Changes to the index are made one after another, in this order. */
  private chain: Promise<void> = Promise.resolve();
  /** Accounts the database said have changed, waiting to be taken in. */
  private readonly changed = new Set<string>();
  private settle: NodeJS.Timeout | undefined;
  private sweep: NodeJS.Timeout | undefined;
  /** Accounts whose message text is being read, and those resting after their mail server failed, until when. */
  private readonly reading = new Map<string, Promise<void>>();
  private readonly resting = new Map<string, number>();
  private purging: Promise<void> | undefined;

  private readonly statements: ReturnType<typeof statements>;

  constructor(private readonly deps: SearchIndexDeps) {
    this.db = openIndex(deps.path, deps.secret);
    if (clearOldPages(this.db)) deps.log?.info({}, 'search index cleared of deleted mail');
    this.statements = statements(this.db);
  }

  /** Takes in all the mail the database keeps, then follows its changes and reads message text in the background. */
  async start(): Promise<void> {
    this.listener = await this.deps.sql.listen('emails_changed', (accountId) => this.noteChange(accountId));
    await this.queue(() => this.takeInAll());
    await this.queue(() => this.findSealed());
    this.complete = true;
    // A change missed, such as while the database connection was down, is caught up with once an hour, and mail deleted
    // since the last hour is cleared out of the file.
    this.sweep = setInterval(() => {
      // A failure is noted by the queue; the next hour catches up.
      void this.queue(() => this.takeInAll())
        .then(() => {
          this.readText();
          void this.purge();
        })
        .catch(() => {});
    }, PURGE_EVERY_MS);
    this.sweep.unref();
    this.readText();
    void this.purge();
    this.deps.log?.info(this.counts(), 'search index ready');
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.settle);
    clearInterval(this.sweep);
    await this.listener?.unlisten().catch(() => {});
    await Promise.allSettled([this.chain, ...this.reading.values(), this.purging]);
    this.db.close();
  }

  /**
   * Clears deleted mail out of the file: what a message held stays in the index, marked deleted, until the part of the
   * index holding it is merged. The whole index is merged a few pages at a time, then the log beside it emptied.
   * Nothing is done when nothing was deleted since the last time.
   */
  purge(): Promise<void> {
    this.purging ??= this.purgeNow()
      .catch((err: unknown) => this.deps.log?.warn({ err: describeError(err) }, 'search index could not clear deleted mail'))
      .finally(() => (this.purging = undefined));
    return this.purging;
  }

  private async purgeNow(): Promise<void> {
    const { meta, setMeta, merges, changes } = this.statements;
    const deleted = meta.get('deleted') ?? '0';
    if (deleted === (meta.get('purged') ?? '0')) return;
    // The words of each message, of its attachments and of what was encrypted, each merged in turn.
    for (const merge of merges) {
      for (;;) {
        if (this.stopping) return;
        const before = changes.get() as number;
        merge.run(-PURGE_PAGES);
        if ((changes.get() as number) - before < 2) break;
        await pause(PURGE_PAUSE_MS);
      }
    }
    this.db.pragma('wal_checkpoint(TRUNCATE)');
    // Whatever was deleted while this ran is cleared next time.
    setMeta.run('purged', deleted);
  }

  /** Resolves once nothing is waiting to be taken in or read. For tests. */
  async idle(): Promise<void> {
    while (!this.stopping) {
      if (this.settle) await pause(SETTLE_MS * 2);
      await this.chain;
      if (this.reading.size === 0 && !this.settle) return;
      await Promise.allSettled(this.reading.values());
    }
  }

  /** How many messages the index holds, of how many it has read the text, and of how many the attachments. */
  counts(): { messages: number; read: number; files: number } {
    return this.statements.counts.get()!;
  }

  /**
   * The messages in these accounts that hold every one of the words, anywhere in them, newest first, and received
   * before `before` when it is given. Undefined while the index is first being built: the database must be searched.
   */
  match(words: string[], accountIds: string[], opts: { before?: Date | undefined; limit?: number; rank?: boolean; keys?: string[] } = {}): string[] | undefined {
    if (!this.complete || this.stopping) return undefined;
    if (words.length === 0 || accountIds.length === 0) return [];
    // Each word is a quoted phrase, so nothing typed is read as an operator. A word may be in the message or in one
    // of its attachments, or, for whoever holds a key that opened it, in what was encrypted; every word must be in one.
    const phrase = (word: string) => `"${word.replaceAll('"', '""')}"`;
    const keys = opts.keys ?? [];
    const sealed = keys.length
      ? ` UNION SELECT rowid FROM sealedwords WHERE sealedwords MATCH ? AND rowid IN (SELECT rowid FROM sealed_for WHERE fingerprint IN (${keys.map(() => '?').join(', ')}))`
      : '';
    const anywhere = `d.rowid IN (SELECT rowid FROM words WHERE words MATCH ? UNION SELECT rowid FROM filewords WHERE filewords MATCH ?${sealed})`;
    const found = this.db
      .prepare<unknown[], { rowid: number; email_id: string }>(
        `SELECT d.rowid, d.email_id FROM docs d
         WHERE d.account_id IN (${accountIds.map(() => '?').join(', ')})
         ${words.map(() => `AND ${anywhere}`).join(' ')}
         ${opts.before && !opts.rank ? 'AND d.received_at < ?' : ''}
         ORDER BY d.received_at DESC LIMIT ?`,
      )
      .all(
        ...accountIds,
        ...words.flatMap((word) => [phrase(word), phrase(word), ...(keys.length ? [phrase(word), ...keys] : [])]),
        ...(opts.before && !opts.rank ? [opts.before.getTime()] : []),
        opts.limit ?? MATCH_LIMIT,
      );
    if (!opts.rank) return found.map((row) => row.email_id);

    // Best first: by how often and where the words are, a word in the subject counting most, then the people, then the
    // rest; in an attachment least. The newest goes first between equals, as the matches were found.
    const rowids = JSON.stringify(found.map((row) => row.rowid));
    const any = words.map(phrase).join(' OR ');
    const score = new Map<number, number>();
    for (const row of this.db
      .prepare<[string, string], { rowid: number; score: number }>('SELECT rowid, bm25(words, 10.0, 6.0, 2.0, 1.0) AS score FROM words WHERE words MATCH ? AND rowid IN (SELECT value FROM json_each(?))')
      .all(any, rowids)) {
      score.set(row.rowid, row.score);
    }
    for (const row of this.db
      .prepare<[string, string], { rowid: number; score: number }>('SELECT rowid, bm25(filewords) AS score FROM filewords WHERE filewords MATCH ? AND rowid IN (SELECT value FROM json_each(?))')
      .all(any, rowids)) {
      score.set(row.rowid, (score.get(row.rowid) ?? 0) + row.score * 0.5);
    }
    // What was encrypted counts as a message's own text does. Only matches already found, so only the searcher's own.
    if (keys.length) {
      for (const row of this.db
        .prepare<[string, string], { rowid: number; score: number }>('SELECT rowid, bm25(sealedwords) AS score FROM sealedwords WHERE sealedwords MATCH ? AND rowid IN (SELECT value FROM json_each(?))')
        .all(any, rowids)) {
        score.set(row.rowid, (score.get(row.rowid) ?? 0) + row.score);
      }
    }
    return found
      .map((row, at) => ({ row, at, score: score.get(row.rowid) ?? 0 }))
      .sort((a, b) => a.score - b.score || a.at - b.at)
      .slice(0, RANKED_LIMIT)
      .map(({ row }) => row.email_id);
  }

  private queue(work: () => Promise<void>): Promise<void> {
    const run = this.chain.then(work);
    this.chain = run.catch((err: unknown) => this.deps.log?.warn({ err: describeError(err) }, 'search index could not follow the mail'));
    return run;
  }

  private noteChange(accountId: string): void {
    if (this.stopping) return;
    this.changed.add(accountId);
    if (this.settle) return;
    this.settle = setTimeout(() => {
      this.settle = undefined;
      const accounts = [...this.changed];
      this.changed.clear();
      void this.queue(async () => {
        for (const accountId of accounts) await this.takeIn(accountId);
      })
        .then(() => this.readText())
        .catch(() => {});
    }, SETTLE_MS);
  }

  /** Every account the database or the index knows of. */
  private async takeInAll(): Promise<void> {
    const kept = await this.deps.sql<{ id: string }[]>`SELECT id FROM accounts`;
    const accounts = new Set([...kept.map((a) => a.id), ...(this.statements.accounts.all() as string[])]);
    for (const accountId of accounts) {
      if (this.stopping) return;
      await this.takeIn(accountId);
    }
  }

  /** Brings the index in line with the mail the database keeps for an account: what is new is added, what is gone dropped. */
  private async takeIn(accountId: string): Promise<void> {
    const { sql } = this.deps;
    const kept = new Set((await sql<{ id: string }[]>`SELECT id FROM emails WHERE account_id = ${accountId}`).map((e) => e.id));
    const held = this.statements.held.all(accountId);
    const gone = held.filter((doc) => !kept.has(doc.email_id)).map((doc) => doc.rowid);
    if (gone.length > 0) {
      this.db.transaction(() => {
        for (const rowid of gone) {
          this.statements.dropWords.run(rowid);
          this.statements.dropFiles.run(rowid);
          this.statements.dropSealed.run(rowid);
          this.statements.dropSealedFor.run(rowid);
          this.statements.dropDoc.run(rowid);
        }
        // Counted, so the next clearing of the file knows there is something to clear.
        this.statements.setMeta.run('deleted', String(Number(this.statements.meta.get('deleted') ?? 0) + 1));
      })();
    }
    const heldIds = new Set(held.map((doc) => doc.email_id));
    const added = [...kept].filter((id) => !heldIds.has(id));
    for (let i = 0; i < added.length && !this.stopping; i += 500) {
      const rows = await this.headers(added.slice(i, i + 500));
      this.db.transaction(() => {
        for (const row of rows) {
          // A message with no attachments has none to read.
          const smime = wrapped(row.attachment_names);
          const doc = this.statements.addDoc.run(row.id, accountId, row.mailbox_id, Number(row.uid), row.received_at.getTime(), (row.attachment_names ?? []).length > 0 ? 0 : 1, smime ? 1 : 0, smime ? 0 : 1);
          if (doc.changes === 1) this.statements.putWords.run(doc.lastInsertRowid, ...headerText(row), '');
        }
      })();
    }
  }

  private headers(ids: string[]): Promise<HeaderRow[]> {
    return this.deps.sql<HeaderRow[]>`
      SELECT id, mailbox_id, uid, received_at, subject, from_addrs, to_addrs, preview, attachment_names
      FROM emails WHERE id IN ${this.deps.sql(ids)}`;
  }

  /** Starts reading message text for each account that has some to read, unless that is under way or resting. */
  private readText(): void {
    if (this.stopping) return;
    for (const accountId of this.statements.waiting.all() as string[]) {
      if (this.reading.has(accountId) || (this.resting.get(accountId) ?? 0) > Date.now()) continue;
      const run = this.readAccount(accountId)
        .catch((err: unknown) => {
          this.resting.set(accountId, Date.now() + RETRY_MS);
          this.deps.log?.warn({ accountId, err: describeError(err) }, 'search index could not read message text');
        })
        .finally(() => this.reading.delete(accountId));
      this.reading.set(accountId, run);
    }
  }

  /** Reads the text of an account's messages from its mail server, newest first, on a connection of its own. */
  private async readAccount(accountId: string): Promise<void> {
    const { sql, credentials } = this.deps;
    const [account] = await sql<(AccountRow & { auth_failed: boolean })[]>`SELECT * FROM accounts WHERE id = ${accountId}`;
    // An account whose password was refused waits for a new one, as its sync does.
    if (!account || account.auth_failed) return;
    const session = await (this.deps.openSession ?? ImapSession.open)(await credentials.of(account));
    let read = 0;
    try {
      while (!this.stopping) {
        const batch = this.statements.unread.all(accountId, BODY_BATCH);
        if (batch.length === 0) break;
        const folders = [...new Set(batch.map((doc) => doc.mailbox_id))];
        const paths = new Map((await sql<{ id: string; path: string }[]>`SELECT id, path FROM mailboxes WHERE id IN ${sql(folders)}`).map((m) => [m.id, m.path]));
        const headers = new Map((await this.headers(batch.map((doc) => doc.email_id))).map((row) => [row.id, row]));
        const texts = new Map<number, string>();
        for (const folder of folders) {
          const path = paths.get(folder);
          if (!path) continue;
          const docs = batch.filter((doc) => doc.mailbox_id === folder);
          try {
            const found = await session.readBodies(path, docs.map((doc) => doc.uid), BODY_BYTES, BODY_CHARS);
            for (const doc of docs) texts.set(doc.rowid, readable(found.get(doc.uid) ?? ''));
          } catch (err) {
            // A folder that cannot be read, such as one deleted on the server, keeps its messages' headers; a lost connection stops the account.
            if (!session.alive) throw err;
          }
        }
        this.db.transaction(() => {
          for (const doc of batch) {
            // Gone from the index while the text was being read: nothing to add it to.
            if (this.statements.markRead.run(doc.rowid).changes === 0) continue;
            const row = headers.get(doc.email_id);
            const text = texts.get(doc.rowid);
            if (row && text) this.statements.putWords.run(doc.rowid, ...headerText(row), text);
          }
        })();
        read += batch.length;
        await pause(BODY_PAUSE_MS);
      }
      // Then the words inside attachments, a few messages at a time, once each message's own text is in.
      while (!this.stopping) {
        const batch = this.statements.unreadFiles.all(accountId, FILE_BATCH);
        if (batch.length === 0) break;
        await this.readFiles(session, batch);
        await pause(BODY_PAUSE_MS);
      }
      // Then encrypted mail, opened with the keys of those who have the account.
      while (!this.stopping && this.deps.smime) {
        const batch = this.statements.unopened.all(accountId, SEALED_BATCH);
        if (batch.length === 0) break;
        await this.readSealed(session, accountId, batch);
        await pause(BODY_PAUSE_MS);
      }
    } finally {
      await session.close();
    }
    if (read > 0) this.deps.log?.info({ accountId, batch: read, total: this.counts() }, 'search index read message text');
  }

  /** Reads the attachments of some messages and takes in their words. A file that cannot be read is passed over. */
  private async readFiles(session: MailSession, batch: Doc[]): Promise<void> {
    const { sql } = this.deps;
    const headers = new Map((await this.headers(batch.map((doc) => doc.email_id))).map((row) => [row.id, row]));
    const folders = [...new Set(batch.map((doc) => doc.mailbox_id))];
    const paths = new Map((await sql<{ id: string; path: string }[]>`SELECT id, path FROM mailboxes WHERE id IN ${sql(folders)}`).map((m) => [m.id, m.path]));
    const texts = new Map<number, string>();
    for (const folder of folders) {
      const path = paths.get(folder);
      // Only messages with attachments of a kind that has words are asked for.
      const docs = batch.filter((doc) => doc.mailbox_id === folder && (headers.get(doc.email_id)?.attachment_names ?? []).some((name) => readerFor(name, '')));
      if (!path || docs.length === 0) continue;
      try {
        const files = await session.readAttachments(path, docs.map((doc) => doc.uid), FILE_BYTES, (file) => {
          const reader = readerFor(file.filename, file.type);
          return reader ? (needsWhole(reader) ? 'whole' : 'start') : undefined;
        });
        for (const doc of docs) {
          const parts: string[] = [];
          for (const file of files.get(doc.uid) ?? []) {
            const left = FILE_CHARS - parts.join('\n').length;
            if (left <= 0 || this.stopping) break;
            const text = await attachmentText(file.filename, file.type, file.data, left);
            if (text) parts.push(text);
          }
          if (parts.length > 0) texts.set(doc.rowid, parts.join('\n'));
        }
      } catch (err) {
        if (!session.alive) throw err;
      }
    }
    this.db.transaction(() => {
      for (const doc of batch) {
        if (this.statements.markFiles.run(doc.rowid).changes === 0) continue;
        const text = texts.get(doc.rowid);
        if (text) this.statements.putFiles.run(doc.rowid, text);
      }
    })();
  }

  /**
   * Fetches encrypted messages whole, opens them with the keys of those who have the account, and takes in their words
   * for those whose keys opened them. One that no key opens, too large, or that cannot be read, is passed over.
   */
  private async readSealed(session: MailSession, accountId: string, batch: Doc[]): Promise<void> {
    const { sql } = this.deps;
    const folders = [...new Set(batch.map((doc) => doc.mailbox_id))];
    const paths = new Map((await sql<{ id: string; path: string }[]>`SELECT id, path FROM mailboxes WHERE id IN ${sql(folders)}`).map((m) => [m.id, m.path]));
    const sizes = new Map((await sql<{ id: string; size_bytes: number }[]>`SELECT id, size_bytes FROM emails WHERE id IN ${sql(batch.map((doc) => doc.email_id))}`).map((e) => [e.id, e.size_bytes]));
    const opened = new Map<number, { text: string; fingerprints: string[] }>();
    for (const doc of batch) {
      const path = paths.get(doc.mailbox_id);
      if (!path || (sizes.get(doc.email_id) ?? 0) > SEALED_BYTES || this.stopping) continue;
      let raw: Buffer | undefined;
      try {
        raw = await session.fetchRaw(path, doc.uid);
      } catch (err) {
        if (!session.alive) throw err;
      }
      if (!raw || raw.length > SEALED_BYTES) continue;
      const inside = await this.deps.smime!.openForSearch(raw, accountId).catch(() => undefined);
      if (!inside) continue;
      const text = await sealedText(inside.raw).catch(() => '');
      if (text) opened.set(doc.rowid, { text, fingerprints: inside.fingerprints });
    }
    let cleared = 0;
    this.db.transaction(() => {
      for (const doc of batch) {
        if (this.statements.markOpened.run(doc.rowid).changes === 0) continue;
        // Opened again (after keys changed): what it said before, and for whom, gives way to what it says now.
        cleared += this.statements.dropSealed.run(doc.rowid).changes;
        this.statements.dropSealedFor.run(doc.rowid);
        const found = opened.get(doc.rowid);
        if (!found) continue;
        this.statements.putSealed.run(doc.rowid, found.text);
        for (const fingerprint of found.fingerprints) this.statements.sealFor.run(doc.rowid, fingerprint);
      }
      // Counted, so the next clearing of the file clears what was replaced.
      if (cleared > 0) this.statements.setMeta.run('deleted', String(Number(this.statements.meta.get('deleted') ?? 0) + 1));
    })();
  }

  /**
   * Someone's own keys were added or taken away: the encrypted mail of the accounts they have is opened again, so a new
   * key's mail is found by its words, and a removed key's is no longer kept for it. (Searches stop finding mail by a
   * removed key's words at once: they look only at the keys the searcher holds.)
   */
  async keysChanged(userId: string): Promise<void> {
    if (this.stopping) return;
    const accounts = (await this.deps.sql<{ account_id: string }[]>`SELECT account_id FROM account_access WHERE user_id = ${userId}`).map((a) => a.account_id);
    if (accounts.length === 0) return;
    await this.queue(async () => {
      this.db.prepare(`UPDATE docs SET opened = 0 WHERE smime = 1 AND account_id IN (${accounts.map(() => '?').join(', ')})`).run(...accounts);
    });
    this.readText();
  }

  /** Marks the encrypted mail an index built before it could open such mail held, to be opened. Once. */
  private async findSealed(): Promise<void> {
    if (this.statements.meta.get('sealed') === '1') return;
    const rows = await this.deps.sql<{ id: string }[]>`
      SELECT id FROM emails WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(attachment_names) n WHERE lower(n) LIKE '%.p7m')`;
    this.db.transaction(() => {
      for (const row of rows) this.statements.markSmime.run(row.id);
      this.statements.setMeta.run('sealed', '1');
    })();
  }
}
