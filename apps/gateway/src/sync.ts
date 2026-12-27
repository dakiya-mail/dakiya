import type { AccountRow, CredentialStore } from './credentials.js';
import type { TransactionSql } from 'postgres';
import type { Sql } from './db.js';
import type { MailCredentials, MailSession, RemoteEmail, RemoteMailbox } from './mail/backend.js';
import { ImapSession } from './mail/imap.js';
import { placeInConversations } from './mail/conversations.js';

export interface SyncDeps {
  sql: Sql;
  credentials: CredentialStore;
  initialLimit: number;
  /** Replaced in tests; opens a session to the account's mail server. */
  openSession?: (creds: MailCredentials) => Promise<MailSession>;
  log?: { warn: (obj: object, msg: string) => void };
  /** Called after each successful sync. */
  onSynced?: (accountId: string) => void;
  /** Told when an account's mail server first refuses its password, so whoever has it hears. */
  onSignInRefused?: (accountId: string) => void;
  /** Told once when an account has failed to sync for STALE_HOURS (a mail server that cannot be reached), until it syncs again. */
  onStale?: (accountId: string, error: string) => void;
  /** Sorts mail that has just arrived in an inbox. Returns true when it moved something. */
  onNewInboxMail?: (
    session: MailSession,
    accountId: string,
    inbox: { id: string; path: string },
    messages: (RemoteEmail & { uid: number })[],
  ) => Promise<boolean>;
  /** Looks over mail the server has just filed as spam. Returns true when it moved something. */
  onNewJunkMail?: (session: MailSession, accountId: string, junk: { id: string; path: string }, messages: RemoteEmail[]) => Promise<boolean>;
}

interface MailboxRow {
  id: string;
  path: string;
  uid_validity: string | null;
  uid_next: string | null;
  highest_modseq: string | null;
  total_emails: number;
  importance_checked: boolean;
  attachments_checked: boolean;
  keywords_checked: boolean;
}

/** Sync failures shown to the user must not leak server banners verbatim at length. */
export function describeError(err: unknown): string {
  const e = err as { responseText?: string; response?: string; message?: string; code?: string };
  const text = e.responseText ?? e.response ?? e.message ?? 'Unknown error';
  return (e.code ? `${text} (${e.code})` : text).slice(0, 300);
}

/** Whether a mail server refused the account's password or sign-in, as opposed to any other failure. */
export function isAuthFailure(err: unknown): boolean {
  const e = err as { authenticationFailed?: boolean; serverResponseCode?: string; code?: string; responseCode?: number; responseText?: string; response?: string; message?: string };
  // A server whose own sign-in service is down for a moment says so, and the same password works again shortly:
  // IMAP's [UNAVAILABLE] (Dovecot: "Temporary authentication failure", while mailcow restarts, say), SMTP's 4xx
  // (454 4.7.0). The mail library calls those failed sign-ins too; taken as a refused password, the account stopped
  // until someone typed the password it already had.
  if (e.serverResponseCode === 'UNAVAILABLE' || (typeof e.responseCode === 'number' && e.responseCode >= 400 && e.responseCode < 500)) return false;
  if (/temporary authentication failure|\[UNAVAILABLE\]|try again later/i.test(`${e.responseText ?? ''} ${e.response ?? ''} ${e.message ?? ''}`)) return false;
  if (e.authenticationFailed === true || e.serverResponseCode === 'AUTHENTICATIONFAILED' || e.code === 'EAUTH') return true;
  const text = `${e.responseText ?? ''} ${e.response ?? ''} ${e.message ?? ''}`;
  return /AUTHENTICATIONFAILED|invalid credentials|authentication failed|login failed|incorrect password|username and password not accepted|LOGIN failed|\b535\b/i.test(text);
}

/** Adds messages read from the mail server to what is kept of a folder. One already there is left as it is. */
export async function storeEmails(sql: Sql | TransactionSql, accountId: string, mailboxId: string, emails: RemoteEmail[]): Promise<void> {
  // Batches keep each statement well under Postgres's parameter limit.
  for (let i = 0; i < emails.length; i += 500) {
    const rows = emails.slice(i, i + 500).map((m) => ({
      account_id: accountId,
      mailbox_id: mailboxId,
      uid: m.uid,
      message_id: m.messageId ?? null,
      thread_key: m.threadKey,
      refs: m.refs ?? [],
      message_key: m.messageKey ?? m.messageId ?? null,
      original_message_id: m.originalMessageId ?? null,
      from_addrs: sql.json(m.from as never),
      to_addrs: sql.json(m.to as never),
      subject: m.subject,
      preview: m.preview,
      received_at: m.receivedAt,
      is_unread: m.unread,
      is_flagged: m.flagged,
      keywords: m.keywords,
      has_attachment: m.hasAttachment,
      attachment_names: sql.json(m.attachmentNames),
      is_important: m.important,
      category: m.category ?? null,
      verified_domain: m.verifiedDomain ?? null,
      mentioned: m.mentioned ?? [],
      size_bytes: m.size,
    }));
    await sql`INSERT INTO emails ${sql(rows)} ON CONFLICT (mailbox_id, uid) DO NOTHING`;
  }
  // In a mailbox of the organisation's, each message is placed in its conversation.
  await placeInConversations(sql, accountId, emails);
}

/** How many older messages the background loader takes from a folder at a time. */
const FILL_BATCH = 500;
const YEAR_MS = 365 * 86_400_000;

/** How long an account may fail to sync before whoever has it is told. */
export const STALE_HOURS = 3;

export class SyncService {
  private readonly running = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, Promise<void>>();
  /** Accounts whose older mail is being loaded in the background. */
  private readonly filling = new Map<string, Promise<void>>();
  private stopping = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: SyncDeps) {}

  /** Notes that an account's mail server refused its password, telling whoever has it the first time. */
  async refused(accountId: string, message: string): Promise<void> {
    const [row] = await this.deps.sql<{ was: boolean }[]>`
      UPDATE accounts a SET last_error = ${message}, auth_failed = true
      FROM (SELECT id, auth_failed AS was FROM accounts WHERE id = ${accountId}) old
      WHERE a.id = old.id RETURNING old.was`;
    if (row && !row.was) this.deps.onSignInRefused?.(accountId);
  }

  /**
   * Syncs one account. The returned run always starts after this call, so it
   * sees whatever prompted the call: if a sync is already under way, one more
   * is queued behind it and shared by everyone who asks in the meantime.
   */
  syncAccount(accountId: string): Promise<void> {
    const current = this.running.get(accountId);
    if (!current) return this.begin(accountId);

    let next = this.queued.get(accountId);
    if (!next) {
      next = current
        .catch(() => {})
        .then(() => {
          this.queued.delete(accountId);
          return this.begin(accountId);
        });
      this.queued.set(accountId, next);
    }
    return next;
  }

  private begin(accountId: string): Promise<void> {
    const run = this.run(accountId).finally(() => {
      if (this.running.get(accountId) === run) this.running.delete(accountId);
    });
    this.running.set(accountId, run);
    return run;
  }

  start(intervalSeconds: number): void {
    if (intervalSeconds <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.syncAll().catch((err: unknown) => this.deps.log?.warn({ err: describeError(err) }, 'accounts could not be synced')), intervalSeconds * 1000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    this.stopping = true;
    await Promise.allSettled([...this.queued.values(), ...this.running.values(), ...this.filling.values()]);
  }

  private async syncAll(): Promise<void> {
    // An account whose password was refused waits for a new one; asking again would only risk a lockout.
    const accounts = await this.deps.sql<{ id: string }[]>`SELECT id FROM accounts WHERE NOT auth_failed ORDER BY last_sync_at NULLS FIRST`;
    for (const { id } of accounts) await this.syncAccount(id).catch(() => {});
  }

  private async run(accountId: string): Promise<void> {
    const { sql, credentials } = this.deps;
    const [account] = await sql<AccountRow[]>`SELECT * FROM accounts WHERE id = ${accountId}`;
    if (!account) return;

    let session: MailSession | undefined;
    try {
      const creds = await credentials.of(account);
      session = await (this.deps.openSession ?? ImapSession.open)(creds);
      const remote = (await session.listMailboxes()).filter((m) => m.selectable);

      await sql`
        DELETE FROM mailboxes WHERE account_id = ${accountId}
          AND path NOT IN (SELECT jsonb_array_elements_text(${sql.json(remote.map((m) => m.path))}))`;
      let sorted = false;
      for (const box of remote) sorted = (await this.syncMailbox(session, accountId, box)) || sorted;
      // A folder moved into Trash on the server has been deleted there; one taken back out is in use again.
      await sql`
        UPDATE mailboxes m SET in_trash = (m.role IS NULL AND EXISTS (
          SELECT 1 FROM mailboxes t WHERE t.account_id = m.account_id AND t.role = 'trash' AND starts_with(m.path, t.path || t.delimiter)))
        WHERE m.account_id = ${accountId}`;
      // Rules moved mail between folders after those folders were read; look once more so it shows where it went.
      if (sorted) void this.syncAccount(accountId).catch(() => {});

      await sql`UPDATE accounts SET last_sync_at = now(), last_error = NULL, auth_failed = false, stale_told = false WHERE id = ${accountId}`;
      this.deps.onSynced?.(accountId);
      // An account set to keep more than the newest mail goes on loading the rest, out of the way of this sync.
      const keep = (account as AccountRow & { keep?: 'recent' | 'year' | 'all' }).keep ?? 'recent';
      if (keep !== 'recent') this.fill(accountId, keep);
    } catch (err) {
      const message = describeError(err);
      this.deps.log?.warn({ accountId, err: message }, 'account sync failed');
      if (credentials.refused(account, err)) await this.refused(accountId, message);
      else {
        // A server out of reach for long is worth telling, once: mail has stopped arriving and nothing else says so.
        const [row] = await sql<{ stale: boolean }[]>`
          UPDATE accounts a SET last_error = ${message}, auth_failed = false,
            stale_told = a.stale_told OR coalesce(a.last_sync_at, a.created_at) < now() - make_interval(hours => ${STALE_HOURS})
          FROM (SELECT id, stale_told AS was FROM accounts WHERE id = ${accountId}) old
          WHERE a.id = old.id RETURNING (a.stale_told AND NOT old.was) AS stale`;
        if (row?.stale) this.deps.onStale?.(accountId, message);
      }
      throw err;
    } finally {
      await session?.close();
    }
  }

  /** Starts loading an account's older mail in the background, unless that is already under way. */
  private fill(accountId: string, keep: 'year' | 'all'): void {
    if (this.filling.has(accountId) || this.stopping) return;
    const run = this.backfill(accountId, keep)
      .catch((err: unknown) => this.deps.log?.warn({ accountId, err: describeError(err) }, 'loading older mail stopped'))
      .finally(() => this.filling.delete(accountId));
    this.filling.set(accountId, run);
  }

  /**
   * Loads older mail folder by folder, a batch at a time, until every folder is whole or reaches back a
   * year. It has a connection of its own, so the regular sync and whatever the user is doing carry on.
   * Stopped part-way (a restart, a dropped connection), the next sync picks it up where it left off.
   */
  private async backfill(accountId: string, keep: 'year' | 'all'): Promise<void> {
    const { sql, credentials } = this.deps;
    const [account] = await sql<AccountRow[]>`SELECT * FROM accounts WHERE id = ${accountId}`;
    if (!account) return;
    const cutoff = keep === 'year' ? new Date(Date.now() - YEAR_MS) : null;
    // Folders with nothing more to give this time round, so one that miscounts cannot be asked for ever.
    const finished = new Set<string>();
    const session = await (this.deps.openSession ?? ImapSession.open)(await credentials.of(account));
    try {
      while (!this.stopping) {
        const behind = await sql<{ id: string; path: string; oldest: string }[]>`
          SELECT m.id, m.path, c.oldest
          FROM mailboxes m
          CROSS JOIN LATERAL (SELECT count(*)::int AS held, min(uid)::text AS oldest, min(received_at) AS oldest_at FROM emails e WHERE e.mailbox_id = m.id) c
          WHERE m.account_id = ${accountId} AND (m.role IS NULL AND NOT m.in_trash OR m.role NOT IN ('trash', 'junk'))
            AND c.held > 0 AND m.total_emails > c.held AND c.oldest::bigint > 1
            ${cutoff ? sql`AND c.oldest_at >= ${cutoff}` : sql``}
          ORDER BY (m.role = 'inbox') DESC NULLS LAST, m.path`;
        const todo = behind.filter((box) => !finished.has(box.id));
        if (todo.length === 0) break;
        for (const box of todo) {
          if (this.stopping) break;
          const batch = await session.readOlder(box.path, Number(box.oldest), FILL_BATCH);
          await storeEmails(sql, accountId, box.id, batch.added);
          if (batch.added.length === 0 || !batch.more) finished.add(box.id);
        }
        // Lists that are open show the older mail as it arrives.
        this.deps.onSynced?.(accountId);
      }
    } finally {
      await session.close();
    }
  }

  /** Returns true when rules moved newly arrived mail out of this folder. */
  private async syncMailbox(session: MailSession, accountId: string, box: RemoteMailbox): Promise<boolean> {
    const { sql } = this.deps;
    const [row] = await sql<MailboxRow[]>`
      INSERT INTO mailboxes (account_id, path, name, role, delimiter, in_trash)
      VALUES (${accountId}, ${box.path}, ${box.name}, ${box.role ?? null}, ${box.delimiter}, ${!box.role} AND EXISTS (
        SELECT 1 FROM mailboxes t WHERE t.account_id = ${accountId} AND t.role = 'trash' AND starts_with(${box.path}, t.path || t.delimiter)))
      ON CONFLICT (account_id, path) DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role, delimiter = EXCLUDED.delimiter, in_trash = EXCLUDED.in_trash
      RETURNING id, path, uid_validity, uid_next, highest_modseq, total_emails, importance_checked, attachments_checked, keywords_checked`;
    if (!row) return false;
    let sorted = false;

    const validity = box.uidValidity?.toString() ?? null;
    if (row.uid_validity !== null && row.uid_validity !== validity) {
      // The server renumbered the folder; everything cached for it is stale.
      await sql`DELETE FROM emails WHERE mailbox_id = ${row.id}`;
    }

    // False the first time a folder is read, and when the server renumbered it: what is fetched then is not new mail.
    // A folder that was empty last time still counts as seen, so the first message into it is treated as new.
    const seenBefore = row.uid_validity !== null && row.uid_validity === validity;

    const unchanged =
      row.importance_checked &&
      row.attachments_checked &&
      row.keywords_checked &&
      box.highestModseq !== undefined &&
      row.highest_modseq === box.highestModseq.toString() &&
      row.uid_validity === validity &&
      row.uid_next === (box.uidNext?.toString() ?? null) &&
      row.total_emails === box.total;

    // What the folder held when it was read; the count it reported beforehand can already be out of date.
    let total = box.total;
    if (!unchanged) {
      const [range] = await sql<{ min: string | null; max: string | null }[]>`
        SELECT min(uid) AS min, max(uid) AS max FROM emails WHERE mailbox_id = ${row.id}`;
      const snapshot = await session.readMailbox(box.path, {
        afterUid: Number(range?.max ?? 0),
        initialLimit: this.deps.initialLimit,
        flagsFromUid: Number(range?.min ?? 0),
        // A server that counts changes is asked only for what changed since the folder was last read. Once per folder,
        // mail cached before tags were kept has all its flags read instead, for the keywords on it.
        changedSince: seenBefore && row.keywords_checked && row.highest_modseq !== null && box.highestModseq !== undefined ? row.highest_modseq : undefined,
        knownTotal: row.total_emails,
        // Once per folder: mail cached before importance was recorded has its headers read.
        recheckImportance: !row.importance_checked,
        // Likewise once per folder: mail loaded before attachment names were kept has them read.
        recheckAttachments: !row.attachments_checked,
        // New mail, as it arrives, is looked through for mentions; what was loaded before is not fetched again for it.
        mentions: Boolean(range?.max) && !['sent', 'drafts', 'junk', 'trash', 'all'].includes(box.role ?? ''),
      });

      total = snapshot.total;
      await sql.begin(async (tx) => {
        if (range?.min) {
          if (snapshot.existing) {
            await tx`
              DELETE FROM emails WHERE mailbox_id = ${row.id}
                -- Only what was looked at: older mail loaded in the meantime is not in the comparison, and must not be taken for deleted.
                AND uid >= ${range.min}
                AND uid NOT IN (SELECT value::bigint FROM jsonb_array_elements_text(${tx.json(snapshot.existing)}))`;
          }
          if (snapshot.flags.size > 0) {
            const current = tx.json([...snapshot.flags].map(([uid, f]) => ({ uid, ...f })));
            await tx`
              UPDATE emails e SET is_unread = f.unread, is_flagged = f.flagged, keywords = ARRAY(SELECT jsonb_array_elements_text(f.keywords))
              FROM jsonb_to_recordset(${current}) AS f(uid bigint, unread boolean, flagged boolean, keywords jsonb)
              WHERE e.mailbox_id = ${row.id} AND e.uid = f.uid
                -- Keywords compared as sets: how the database sorts them must not make every row look changed.
                AND (e.is_unread <> f.unread OR e.is_flagged <> f.flagged
                  OR NOT (e.keywords @> ARRAY(SELECT jsonb_array_elements_text(f.keywords)) AND ARRAY(SELECT jsonb_array_elements_text(f.keywords)) @> e.keywords))`;
          }
          if (snapshot.attachments?.size) {
            const names = tx.json([...snapshot.attachments].map(([uid, list]) => ({ uid, names: list })));
            await tx`
              UPDATE emails e SET attachment_names = f.names
              FROM jsonb_to_recordset(${names}) AS f(uid bigint, names jsonb)
              WHERE e.mailbox_id = ${row.id} AND e.uid = f.uid`;
          }
          if (snapshot.categories?.size) {
            const categories = tx.json([...snapshot.categories].map(([uid, category]) => ({ uid, category })));
            await tx`
              UPDATE emails e SET category = f.category
              FROM jsonb_to_recordset(${categories}) AS f(uid bigint, category text)
              WHERE e.mailbox_id = ${row.id} AND e.uid = f.uid`;
          }
          if (snapshot.verified?.size) {
            const verified = tx.json([...snapshot.verified].map(([uid, domain]) => ({ uid, domain })));
            await tx`
              UPDATE emails e SET verified_domain = f.domain
              FROM jsonb_to_recordset(${verified}) AS f(uid bigint, domain text)
              WHERE e.mailbox_id = ${row.id} AND e.uid = f.uid AND e.verified_domain IS DISTINCT FROM f.domain`;
          }
          if (snapshot.important) {
            const important = tx.json(snapshot.important);
            await tx`
              UPDATE emails SET is_important = true WHERE mailbox_id = ${row.id}
                AND uid IN (SELECT value::bigint FROM jsonb_array_elements_text(${important}))`;
          }
        }
        await storeEmails(tx, accountId, row.id, snapshot.added);
      });

      // With nothing kept of the folder (all of it filed away since), the newest messages there are read as at first:
      // those the server had numbered by the last look are older mail coming into view, not mail that just arrived.
      const nextBefore = range?.max || row.uid_next === null ? 0 : Number(row.uid_next);
      const arrived = snapshot.added.filter((m) => m.uid >= nextBefore);

      // Rules sort mail as it arrives. The first sync of a folder is skipped, so adding an
      // account never reshuffles the mail that was already in its inbox.
      if (box.role === 'inbox' && seenBefore && arrived.length > 0 && this.deps.onNewInboxMail) {
        sorted = await this.deps.onNewInboxMail(session, accountId, { id: row.id, path: box.path }, arrived);
      }
      if (box.role === 'junk' && seenBefore && arrived.length > 0 && this.deps.onNewJunkMail) {
        sorted = await this.deps.onNewJunkMail(session, accountId, { id: row.id, path: box.path }, arrived);
      }
    }

    await sql`
      UPDATE mailboxes SET
        uid_validity = ${validity},
        uid_next = ${box.uidNext ?? null},
        highest_modseq = ${box.highestModseq?.toString() ?? null},
        total_emails = ${total},
        unread_emails = ${box.unread},
        importance_checked = true,
        attachments_checked = true,
        keywords_checked = true
      WHERE id = ${row.id}`;
    return sorted;
  }
}
