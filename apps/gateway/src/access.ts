import type { AccessLevel } from '@dakiya/shared';
import type { Sql } from './db.js';

const AT_LEAST: Record<AccessLevel, AccessLevel[]> = { read: ['read', 'send', 'full'], send: ['send', 'full'], full: ['full'] };

/**
 * A SQL condition for a query whose mail account is aliased `a`: true when the
 * user has been given the account at this level or above. Everything that
 * touches mail goes through this, since the gateway holds everyone's.
 *
 * A mailbox someone connected themselves is theirs in full; one that belongs to
 * the organisation is reached only through a grant.
 */
export const reaches = (sql: Sql, userId: string, level: AccessLevel = 'read') =>
  sql`EXISTS (SELECT 1 FROM account_access x WHERE x.account_id = a.id AND x.user_id = ${userId} AND x.level IN ${sql(AT_LEAST[level])})`;

/** Everyone who should hear about something happening in an account: all who have it and may sign in. */
export async function audience(sql: Sql, accountId: string): Promise<string[]> {
  const rows = await sql<{ user_id: string }[]>`SELECT x.user_id FROM account_access x JOIN users u ON u.id = x.user_id WHERE x.account_id = ${accountId} AND NOT u.disabled`;
  return rows.map((r) => r.user_id);
}
