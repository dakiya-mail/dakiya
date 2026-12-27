import type { ServerEvent } from '@dakiya/shared';
import type { AccountRow, CredentialStore } from './credentials.js';
import type { Sql } from './db.js';
import type { MailCredentials } from './mail/backend.js';
import { watchInbox, type InboxWatch } from './mail/imap.js';
import { describeError, type SyncService } from './sync.js';

/** Delivers server events to the browser tabs of the user they belong to. */
export class EventHub {
  private readonly listeners = new Map<string, Set<(event: ServerEvent) => void>>();

  subscribe(userId: string, listener: (event: ServerEvent) => void): () => void {
    const set = this.listeners.get(userId) ?? new Set();
    set.add(listener);
    this.listeners.set(userId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(userId);
    };
  }

  publish(userId: string, event: ServerEvent): void {
    for (const listener of this.listeners.get(userId) ?? []) listener(event);
  }
}

export interface WatchDeps {
  sql: Sql;
  credentials: CredentialStore;
  sync: SyncService;
  log?: { warn: (obj: object, msg: string) => void };
  /** Replaced in tests. */
  openWatch?: (creds: MailCredentials, onChange: () => void, onClose: () => void) => Promise<InboxWatch>;
}

const DEBOUNCE_MS = 400;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;

interface Entry {
  watch?: InboxWatch;
  debounce?: NodeJS.Timeout;
  retry?: NodeJS.Timeout;
  retryMs: number;
}

/**
 * Holds one idle connection per account on its inbox, so the server can say
 * "new mail" the moment it arrives. Each signal starts a sync; the timer-based
 * sync remains as the fallback for other folders and for dropped connections.
 */
export class WatchService {
  private readonly entries = new Map<string, Entry>();
  private stopped = false;

  constructor(private readonly deps: WatchDeps) {}

  async startAll(): Promise<void> {
    const accounts = await this.deps.sql<{ id: string }[]>`SELECT id FROM accounts WHERE NOT auth_failed`;
    for (const { id } of accounts) this.watch(id);
  }

  /** Starts watching an account. Safe to call again for one already watched. */
  watch(accountId: string): void {
    if (this.stopped || this.entries.has(accountId)) return;
    this.entries.set(accountId, { retryMs: RETRY_MIN_MS });
    void this.connect(accountId);
  }

  async unwatch(accountId: string): Promise<void> {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    this.entries.delete(accountId);
    clearTimeout(entry.debounce);
    clearTimeout(entry.retry);
    await entry.watch?.close().catch(() => {});
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.entries.keys()].map((id) => this.unwatch(id)));
  }

  private async connect(accountId: string): Promise<void> {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    let account: AccountRow | undefined;
    try {
      [account] = await this.deps.sql<AccountRow[]>`SELECT * FROM accounts WHERE id = ${accountId}`;
      if (!account) {
        this.entries.delete(accountId);
        return;
      }
      const watch = await (this.deps.openWatch ?? watchInbox)(
        await this.deps.credentials.of(account),
        () => this.changed(accountId),
        () => this.reconnect(accountId),
      );
      // The account may have been removed while the connection was opening.
      if (this.entries.get(accountId) !== entry) {
        await watch.close().catch(() => {});
        return;
      }
      entry.watch = watch;
      entry.retryMs = RETRY_MIN_MS;
      // Anything that arrived while the connection was down is picked up now.
      this.changed(accountId);
    } catch (err) {
      this.deps.log?.warn({ accountId, err: describeError(err) }, 'inbox watch could not connect');
      // A refused password is not retried: the watch starts again once a new one is entered.
      if (account && this.deps.credentials.refused(account, err)) {
        await this.deps.sync.refused(accountId, describeError(err)).catch(() => {});
        this.entries.delete(accountId);
        return;
      }
      this.reconnect(accountId);
    }
  }

  private reconnect(accountId: string): void {
    const entry = this.entries.get(accountId);
    if (!entry || this.stopped || entry.retry) return;
    delete entry.watch;
    entry.retry = setTimeout(() => {
      delete entry.retry;
      void this.connect(accountId);
    }, entry.retryMs);
    entry.retry.unref();
    entry.retryMs = Math.min(entry.retryMs * 2, RETRY_MAX_MS);
  }

  /** Several signals often arrive together (a batch of new mail); they become one sync. */
  private changed(accountId: string): void {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    clearTimeout(entry.debounce);
    entry.debounce = setTimeout(() => {
      void this.deps.sync.syncAccount(accountId).catch(() => {});
    }, DEBOUNCE_MS);
    entry.debounce.unref();
  }
}
