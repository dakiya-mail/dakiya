import type { Sql } from '../db.js';
import { describeError } from '../sync.js';
import type { SessionPool } from './pool.js';

/** Messages are deleted from the mail server this many at a time. */
const BATCH = 500;

/**
 * Deletes messages in a Trash or Spam folder for good, on the mail server and here. With `olderThanDays`, only
 * those Dakiya has held in that folder for longer; without it, everything in the folder, loaded or not.
 * Returns how many were deleted.
 */
export async function emptyFolder(deps: { sql: Sql; pool: SessionPool }, box: { id: string; account_id: string; path: string }, olderThanDays?: number): Promise<number> {
  const { sql, pool } = deps;
  const uids =
    olderThanDays === undefined
      ? (await pool.use(box.account_id, (session) => session.listAll(box.path))).map((m) => m.uid)
      : (await sql<{ uid: string }[]>`
          SELECT uid::text AS uid FROM emails WHERE mailbox_id = ${box.id} AND seen_at < now() - make_interval(days => ${olderThanDays})`).map((row) => Number(row.uid));
  for (let i = 0; i < uids.length; i += BATCH) {
    const batch = uids.slice(i, i + BATCH);
    await pool.use(box.account_id, (session) => session.expunge(box.path, batch));
    await sql`DELETE FROM emails WHERE mailbox_id = ${box.id} AND uid IN ${sql(batch)}`;
  }
  if (uids.length > 0) {
    await sql`
      UPDATE mailboxes SET
        total_emails = greatest(0, total_emails - ${uids.length}),
        unread_emails = (SELECT count(*)::int FROM emails WHERE mailbox_id = ${box.id} AND is_unread)
      WHERE id = ${box.id}`;
  }
  return uids.length;
}

/** Empties each account's Trash and Spam of messages older than the account's chosen number of days. */
export class TrashKeeper {
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: { sql: Sql; pool: SessionPool; log?: { warn: (obj: object, msg: string) => void } | undefined }) {}

  async run(): Promise<number> {
    const { sql, log } = this.deps;
    // An account whose password is refused waits for a new one, as everywhere else.
    const boxes = await sql<{ id: string; account_id: string; path: string; days: number }[]>`
      SELECT m.id, m.account_id, m.path, a.empty_trash_days AS days FROM mailboxes m JOIN accounts a ON a.id = m.account_id
      WHERE a.empty_trash_days IS NOT NULL AND NOT a.auth_failed AND (m.role IN ('trash', 'junk') OR m.in_trash)`;
    let removed = 0;
    for (const box of boxes) {
      try {
        removed += await emptyFolder(this.deps, box, box.days);
      } catch (err) {
        log?.warn({ accountId: box.account_id, folder: box.path, err: describeError(err) }, 'trash could not be emptied');
      }
    }
    return removed;
  }

  start(intervalSeconds: number): void {
    if (intervalSeconds <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.run().catch(() => {}), intervalSeconds * 1000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
