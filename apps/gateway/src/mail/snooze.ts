import type { EmailAddress } from '@dakiya/shared';
import type { Sql } from '../db.js';
import type { EventHub } from '../watch.js';

/**
 * Brings snoozed messages back when their time comes. Snoozing is kept by
 * Dakiya alone, and is each person's own: the message never leaves its
 * folder on the mail server, it is only left out of that person's lists until it is due.
 */
export class Snoozer {
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: { sql: Sql; events: EventHub }) {}

  /** Returns every message whose snooze has run out to its list, at the top. Returns how many came back. */
  async wakeDue(): Promise<number> {
    const { sql, events } = this.deps;
    const woken = await sql<{ id: string; user_id: string; subject: string; from_addrs: EmailAddress[]; theirs: boolean }[]>`
      UPDATE snoozes z SET until = NULL, woke_at = now()
      FROM emails e
      WHERE e.id = z.email_id AND z.until <= now()
      RETURNING e.id, z.user_id, e.subject, e.from_addrs,
        EXISTS (SELECT 1 FROM account_access x JOIN users u ON u.id = x.user_id WHERE x.user_id = z.user_id AND x.account_id = e.account_id AND NOT u.disabled) AS theirs`;

    const byUser = new Map<string, { id: string; from: string; subject: string }[]>();
    for (const row of woken) {
      // Their mailbox no longer: nothing is said of it.
      if (!row.theirs) continue;
      const sender = row.from_addrs[0];
      const list = byUser.get(row.user_id) ?? [];
      list.push({ id: row.id, from: sender?.name || sender?.address || 'Unknown sender', subject: row.subject });
      byUser.set(row.user_id, list);
    }
    for (const [userId, messages] of byUser) events.publish(userId, { type: 'snooze_over', messages });
    return woken.length;
  }

  start(intervalSeconds: number): void {
    if (intervalSeconds <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.wakeDue().catch(() => {}), intervalSeconds * 1000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
