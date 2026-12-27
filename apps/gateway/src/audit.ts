import type { User } from '@dakiya/shared';
import type { Sql } from './db.js';

/**
 * Records something an administrator did. The actor's email is written down
 * as it was, so the record still reads properly after that person is removed.
 * Never put a password or the content of anyone's mail in `detail`.
 */
export async function audit(sql: Sql, actor: Pick<User, 'id' | 'email'>, action: string, target = '', detail: Record<string, string | number | boolean | null> = {}): Promise<void> {
  await sql`
    INSERT INTO audit_log (actor_id, actor_email, action, target, detail)
    VALUES (${actor.id}, ${actor.email}, ${action}, ${target}, ${sql.json(detail)})`;
}

/** How many days the audit log keeps its entries, as an administrator set it; null keeps them for ever. */
export async function auditKeepDays(sql: Sql): Promise<number | null> {
  const [row] = await sql<{ value: unknown }[]>`SELECT value FROM settings WHERE key = 'audit_keep_days'`;
  return typeof row?.value === 'number' ? row.value : null;
}

/** Removes entries older than the time the log is set to keep them. Returns how many went. */
export async function pruneAuditLog(sql: Sql): Promise<number> {
  const days = await auditKeepDays(sql);
  if (days === null) return 0;
  const gone = await sql`DELETE FROM audit_log WHERE at < now() - make_interval(days => ${days}) RETURNING 1`;
  return gone.length;
}
