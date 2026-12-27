import type { SecurityActivity, SecurityEventKind, SignInLimits } from '@dakiya/shared';
import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { Sql } from './db.js';

/** How long a user's security record is kept. */
const KEEP_DAYS = 90;

export const DEFAULT_SIGN_IN_LIMITS: SignInLimits = { perAddress: { attempts: 10, minutes: 1 }, perUser: { attempts: 10, minutes: 15 } };

const minutes = z.number().int().min(1).max(1440);
export const signInLimitsSchema = z.object({
  perAddress: z.object({ attempts: z.number().int().min(3).max(1000), minutes }),
  perUser: z.object({ attempts: z.number().int().min(0).max(1000).refine((n) => n === 0 || n >= 3, 'must be 0 (off) or at least 3'), minutes }),
});

/**
 * The sign-in limits in force, read from the settings an administrator saved. Kept for a few seconds,
 * since every sign-in asks; `forget` makes a change apply at once.
 */
export function signInLimitStore(sql: Sql): { get(): Promise<SignInLimits>; forget(): void } {
  let cached: { at: number; limits: Promise<SignInLimits> } | undefined;
  const load = async (): Promise<SignInLimits> => {
    const [row] = await sql<{ value: unknown }[]>`SELECT value FROM settings WHERE key = 'sign_in_limits'`;
    const saved = signInLimitsSchema.safeParse(row?.value);
    return saved.success ? saved.data : DEFAULT_SIGN_IN_LIMITS;
  };
  return {
    get() {
      if (!cached || Date.now() - cached.at > 10_000) cached = { at: Date.now(), limits: load() };
      return cached.limits;
    },
    forget() {
      cached = undefined;
    },
  };
}

/**
 * Whether a user has had too many failed passwords or codes lately to be let try again yet. The count starts
 * again after they sign in, or an administrator gives them a new password or resets their two-step sign-in.
 */
export async function lockedOut(sql: Sql, userId: string, limit: SignInLimits['perUser']): Promise<boolean> {
  if (limit.attempts === 0) return false;
  const [row] = await sql<{ failures: number }[]>`
    SELECT count(*)::int AS failures FROM security_events
    WHERE user_id = ${userId} AND kind IN ('sign_in_failed', 'code_failed')
      AND at > now() - make_interval(mins => ${limit.minutes})
      AND at > coalesce((SELECT max(at) FROM security_events WHERE user_id = ${userId} AND kind IN ('sign_in', 'password_reset', 'two_step_reset')), '-infinity')`;
  return (row?.failures ?? 0) >= limit.attempts;
}

/**
 * Failed sign-ins for names Dakiya has nobody by: someone only the organisation's directory knows, whose password would
 * otherwise be guessed without end, or nobody at all. Held to the same limit as a user's, so being locked tells no
 * stranger who is here. Kept in memory: there is no one to write them down for.
 */
export class UnknownNames {
  private readonly failures = new Map<string, number[]>();

  locked(name: string, limit: SignInLimits['perUser']): boolean {
    if (limit.attempts === 0) return false;
    const since = Date.now() - limit.minutes * 60_000;
    return (this.failures.get(name) ?? []).filter((at) => at > since).length >= limit.attempts;
  }

  failed(name: string, limit: SignInLimits['perUser']): void {
    if (limit.attempts === 0) return;
    const since = Date.now() - limit.minutes * 60_000;
    const lately = [...(this.failures.get(name) ?? []).filter((at) => at > since), Date.now()].slice(-limit.attempts);
    // Put last, so that the names tried longest ago go first when there are too many to keep.
    this.failures.delete(name);
    this.failures.set(name, lately);
    if (this.failures.size > 20_000) this.failures.delete(this.failures.keys().next().value!);
  }

  forget(name: string): void {
    this.failures.delete(name);
  }
}

/** One visitor's address for counting: an IPv6 network (/64) is one, as whoever has it has every address in it. */
export function visitorOf(ip: string): string {
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head = '', tail] = ip.split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const full = tail === undefined ? start : [...start, ...Array.from({ length: Math.max(0, 8 - start.length - end.length) }, () => '0'), ...end];
  return full.slice(0, 4).map((part) => part.toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/** Where a request came from, as stored with a session or an event. Behind a proxy the address is only right with TRUST_PROXY set. */
export function origin(request: FastifyRequest | undefined): { ip: string; userAgent: string } {
  const agent = request?.headers['user-agent'];
  return { ip: request?.ip ?? '', userAgent: (typeof agent === 'string' ? agent : '').slice(0, 300) };
}

/** A user's live sessions, most recently used first, and their latest security events. `current` is the asker's session hash. */
export async function loadActivity(sql: Sql, userId: string, current: string): Promise<SecurityActivity> {
  const sessions = await sql<{ token_hash: string; created_at: Date; last_seen_at: Date; ip: string; user_agent: string }[]>`
    SELECT token_hash, created_at, last_seen_at, ip, user_agent FROM sessions
    WHERE user_id = ${userId} AND expires_at > now() ORDER BY last_seen_at DESC`;
  const events = await sql<{ id: string; at: Date; kind: SecurityEventKind; ip: string; user_agent: string }[]>`
    SELECT id::text, at, kind, ip, user_agent FROM security_events WHERE user_id = ${userId} ORDER BY at DESC, security_events.id DESC LIMIT 100`;
  return {
    // The hash, never the token: it names a session without being able to open one.
    sessions: sessions.map((s) => ({ id: s.token_hash, current: s.token_hash === current, createdAt: s.created_at.toISOString(), lastSeenAt: s.last_seen_at.toISOString(), ip: s.ip, userAgent: s.user_agent })),
    events: events.map((e) => ({ id: e.id, at: e.at.toISOString(), kind: e.kind, ip: e.ip, userAgent: e.user_agent })),
  };
}

/**
 * Adds to a user's own record of their sign-ins. `request` is whoever caused it; leave it out when that
 * was an administrator, whose address is not the user's business. Never put a password or code here.
 */
export async function securityEvent(sql: Sql, userId: string, kind: SecurityEventKind, request?: FastifyRequest): Promise<void> {
  const { ip, userAgent } = origin(request);
  await sql`INSERT INTO security_events (user_id, kind, ip, user_agent) VALUES (${userId}, ${kind}, ${ip}, ${userAgent})`;
  await sql`DELETE FROM security_events WHERE user_id = ${userId} AND at < now() - make_interval(days => ${KEEP_DAYS})`;
}
