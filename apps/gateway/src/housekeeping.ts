import type { Sql } from './db.js';

/**
 * Takes away what has run out and is never asked for again: sign-ins, remembered browsers, password-reset links,
 * passkey challenges and the states of half-finished sign-ins with Google or Microsoft; and AI use counted per day,
 * of which only today's is read. Each is also refused once it is out of date, so this only keeps the tables small.
 */
export async function pruneExpired(sql: Sql): Promise<Record<string, number>> {
  const gone = async (table: string, query: PromiseLike<{ length: number }>) => [table, (await query).length] as const;
  return Object.fromEntries(
    await Promise.all([
      gone('sessions', sql`DELETE FROM sessions WHERE expires_at < now() RETURNING 1`),
      gone('trusted_browsers', sql`DELETE FROM trusted_browsers WHERE expires_at < now() RETURNING 1`),
      gone('password_resets', sql`DELETE FROM password_resets WHERE expires_at < now() RETURNING 1`),
      gone('webauthn_challenges', sql`DELETE FROM webauthn_challenges WHERE expires_at < now() RETURNING 1`),
      gone('oauth_states', sql`DELETE FROM oauth_states WHERE expires_at < now() RETURNING 1`),
      gone('ai_usage', sql`DELETE FROM ai_usage WHERE day < current_date - 31 RETURNING 1`),
    ]),
  );
}
