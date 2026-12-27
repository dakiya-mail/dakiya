import type { MailSession } from './backend.js';

/**
 * Keeps one mail-server connection per account open for a short while, so
 * opening several messages in a row does not log in each time. Work for an
 * account runs one piece at a time; IMAP connections cannot interleave commands.
 */
export class SessionPool {
  private readonly sessions = new Map<string, MailSession>();
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly open: (accountId: string) => Promise<MailSession>,
    private readonly idleMs = 60_000,
  ) {}

  use<T>(accountId: string, fn: (session: MailSession) => Promise<T>): Promise<T> {
    const previous = this.tails.get(accountId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.exec(accountId, fn));
    this.tails.set(accountId, run);
    // Drop the chain once it drains so idle accounts hold no memory.
    void run.catch(() => {}).finally(() => {
      if (this.tails.get(accountId) === run) this.tails.delete(accountId);
    });
    return run;
  }

  private async exec<T>(accountId: string, fn: (session: MailSession) => Promise<T>): Promise<T> {
    clearTimeout(this.timers.get(accountId));
    let session = this.sessions.get(accountId);
    if (session && !session.alive) {
      await this.drop(accountId);
      session = undefined;
    }
    if (!session) {
      session = await this.open(accountId);
      this.sessions.set(accountId, session);
    }
    try {
      return await fn(session);
    } catch (err) {
      // The connection may be in an unknown state after a failure; start fresh next time.
      await this.drop(accountId);
      throw err;
    } finally {
      if (this.sessions.has(accountId)) {
        const timer = setTimeout(() => void this.drop(accountId), this.idleMs);
        timer.unref();
        this.timers.set(accountId, timer);
      }
    }
  }

  /** Closes an account's connection, for example when the account is removed. */
  async drop(accountId: string): Promise<void> {
    clearTimeout(this.timers.get(accountId));
    this.timers.delete(accountId);
    const session = this.sessions.get(accountId);
    this.sessions.delete(accountId);
    await session?.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.tails.values()]);
    await Promise.all([...this.sessions.keys()].map((id) => this.drop(id)));
  }
}
