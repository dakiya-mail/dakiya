import type { TransactionSql } from 'postgres';
import type { Sql } from './db.js';

/**
 * Runs `step` in a transaction that holds a lock for one list of one owner (a person's tags, an account's sending
 * addresses), so that counting the list and adding to it are one step: requests sent at once take turns, and none finds
 * room that another is about to fill. A route may count before slow work too, to refuse early; the count inside holds.
 *
 * The lock is Postgres's advisory lock in its two-key form, whose keys never meet the one-key lock migrations take.
 */
export function oneAtATime<T>(sql: Sql, list: string, owner: string, step: (tx: TransactionSql) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${list}), hashtext(${owner}))`;
    return step(tx);
  }) as Promise<T>;
}
