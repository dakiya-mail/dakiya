import type { TransactionSql } from 'postgres';
import type { Sql } from '../db.js';

/**
 * The most mail accounts one person may add for themselves. Each is kept connected and synced, so the limit holds what
 * one person can ask of the server. Mailboxes an administrator adds for the organisation are not counted.
 */
export const MAX_ACCOUNTS = 50;

/**
 * Whether a person already has as many accounts as they may. An address they already have is never refused: signing in
 * to it again reconnects it. With `lock`, inside a transaction, others adding for the same person wait until it ends.
 */
export async function accountsFull(sql: Sql | TransactionSql, userId: string, options: { lock?: boolean; address?: string } = {}): Promise<boolean> {
  if (options.lock) await sql`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`;
  const [held] = await sql<{ n: number; known: boolean }[]>`
    SELECT count(*)::int AS n, coalesce(bool_or(lower(address) = lower(${options.address ?? ''})), false) AS known
    FROM accounts WHERE user_id = ${userId}`;
  return !held!.known && held!.n >= MAX_ACCOUNTS;
}
