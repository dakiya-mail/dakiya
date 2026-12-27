import { parseMessage } from './mail/message.js';
import type { AutoRepliesResponse, AutoReplyOptions, RuleCondition } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, loadUser, parseBody, requireUser } from './auth.js';
import { mailSendAllowed } from './permissions.js';
import type { AccountRow, CredentialStore } from './credentials.js';
import type { Sql } from './db.js';
import { autoReply, autoReplyBlocker, readMessage } from './mail/auto-actions.js';
import type { MailCredentials, MailSession, OutgoingMessage, RemoteEmail } from './mail/backend.js';
import { sendMessage } from './mail/imap.js';
import { conditionHolds } from './mail/rule-match.js';
import { condition } from './rules.js';
import { describeError } from './sync.js';
import { reaches } from './access.js';
import { say } from './said.js';

/** The most replies one sync of an account may send, so a burst of mail cannot turn into a burst of replies. */
const REPLY_LIMIT = 30;
const DEFAULT_INTERVAL_DAYS = 4;

const optionFields = {
  enabled: z.boolean(),
  message: z.string().max(5000).transform((text) => text.trim()),
  /** The period the reply is sent in. null on either side leaves that side open. */
  startsAt: z.string().datetime().nullable().default(null),
  endsAt: z.string().datetime().nullable().default(null),
  match: z.enum(['all', 'any']).default('all'),
  /** Only mail meeting these is answered; none means everyone. */
  conditions: z.array(condition).max(10).default([]),
  exceptions: z.array(condition).max(10).default([]),
  intervalDays: z.number().int().min(1).max(30).default(DEFAULT_INTERVAL_DAYS),
};

type Options = { enabled: boolean; message: string; startsAt: string | null; endsAt: string | null };
const consistent = <T extends z.ZodType<Options>>(schema: T) =>
  schema
    .refine((b) => !b.enabled || b.message.length > 0, say('Write the reply before turning it on.'))
    .refine((b) => !b.startsAt || !b.endsAt || new Date(b.endsAt) > new Date(b.startsAt), say('The end must be after the start.'));

const accountBody = consistent(z.object(optionFields));
const globalBody = consistent(z.object({ applyToAll: z.boolean(), ...optionFields }));

/** The columns shared by an account's reply and the one for every account. */
interface OptionsRow {
  enabled: boolean | null;
  message: string | null;
  starts_at: Date | null;
  ends_at: Date | null;
  match_mode: 'all' | 'any' | null;
  conditions: RuleCondition[] | null;
  exceptions: RuleCondition[] | null;
  interval_days: number | null;
}

const toOptions = (row: OptionsRow | undefined): AutoReplyOptions => ({
  enabled: row?.enabled ?? false,
  message: row?.message ?? '',
  ...(row?.starts_at ? { startsAt: row.starts_at.toISOString() } : {}),
  ...(row?.ends_at ? { endsAt: row.ends_at.toISOString() } : {}),
  match: row?.match_mode ?? 'all',
  conditions: row?.conditions ?? [],
  exceptions: row?.exceptions ?? [],
  intervalDays: row?.interval_days ?? DEFAULT_INTERVAL_DAYS,
});

/** Whether a reply with these options is in force right now. */
function inForce(row: OptionsRow, now = new Date()): boolean {
  return Boolean(row.enabled && row.message && (!row.starts_at || row.starts_at <= now) && (!row.ends_at || row.ends_at > now));
}

/**
 * Whether the reply's own conditions let this message be answered. Unlike a
 * rule, a reply with no conditions answers everyone.
 */
const REPLIES_A_DAY = 500;

function wanted(row: OptionsRow, message: RemoteEmail, accountId: string): boolean {
  const subject = { accountId, from: message.from, to: message.to, subject: message.subject, preview: message.preview, hasAttachment: message.hasAttachment, important: message.important, size: message.size };
  const conditions = row.conditions ?? [];
  const matched =
    conditions.length === 0 ||
    (row.match_mode === 'any' ? conditions.some((c) => conditionHolds(subject, c)) : conditions.every((c) => conditionHolds(subject, c)));
  return matched && !(row.exceptions ?? []).some((c) => conditionHolds(subject, c));
}

export interface AutoResponderDeps {
  sql: Sql;
  credentials: CredentialStore;
  log?: { warn: (obj: object, msg: string) => void };
  /** Replaced in tests. */
  send?: (creds: MailCredentials, message: OutgoingMessage) => Promise<unknown>;
}

/**
 * The "I am away" reply: while it is switched on, and within its dates, people
 * who write are told so, once every few days. It is set either once for every
 * account or separately for each.
 */
export class AutoResponder {
  constructor(private readonly deps: AutoResponderDeps) {}

  /** The reply that governs an account: the one for every account when that is switched on, else its own. */
  private async settingsFor(accountId: string): Promise<OptionsRow | undefined> {
    const { sql } = this.deps;
    const [shared] = await sql<OptionsRow[]>`
      SELECT g.* FROM auto_reply_global g JOIN accounts a ON a.user_id = g.user_id
      WHERE a.id = ${accountId} AND g.apply_to_all`;
    if (shared) return shared;
    const [own] = await sql<OptionsRow[]>`SELECT * FROM auto_replies WHERE account_id = ${accountId}`;
    return own;
  }

  /**
   * Called by sync for mail that has just arrived in an inbox, before any rule
   * moves it. Nothing here may fail the sync: every problem is logged and skipped.
   */
  async onNewMail(session: MailSession, accountId: string, inboxPath: string, messages: RemoteEmail[]): Promise<void> {
    const { sql, credentials, log } = this.deps;
    try {
      const settings = await this.settingsFor(accountId);
      if (!settings || !inForce(settings)) return;
      const candidates = messages.filter((m) => wanted(settings, m, accountId));
      if (candidates.length === 0) return;

      const [account] = await sql<(AccountRow & { user_id: string | null })[]>`SELECT * FROM accounts WHERE id = ${accountId}`;
      if (!account) return;
      // A mailbox someone connected answers for them: only while their role lets them send and their sign-in is on.
      // An organisation's mailbox answers for itself.
      if (account.user_id) {
        const owner = await loadUser(sql, account.user_id);
        const [state] = await sql<{ disabled: boolean }[]>`SELECT disabled FROM users WHERE id = ${account.user_id}`;
        if (!owner || !state || state.disabled || !mailSendAllowed(owner.permissions)) return;
      }
      const identities = await sql<{ address: string; display_name: string; is_default: boolean }[]>`
        SELECT address, display_name, is_default FROM identities WHERE account_id = ${accountId}`;
      const own = identities.map((i) => i.address);
      const interval = settings.interval_days ?? DEFAULT_INTERVAL_DAYS;

      let left = REPLY_LIMIT;
      for (const { uid } of candidates) {
        if (left <= 0) {
          log?.warn({ accountId }, 'automatic reply limit reached; no more are sent this round');
          break;
        }
        try {
          const raw = await session.fetchRaw(inboxPath, uid);
          if (!raw) continue;
          const message = await readMessage(raw);
          if (autoReplyBlocker(message, own)) continue;
          // Mail that failed its sender's checks is from someone else: the answer would go to a person who never wrote.
          if ((await parseMessage(raw)).forged) continue;
          // Whatever arrives, only so many leave a mailbox in a day.
          const [today] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM auto_reply_log WHERE account_id = ${accountId} AND sent_at > now() - interval '1 day'`;
          if (today!.n >= REPLIES_A_DAY) break;

          const sender = (message.replyTo ?? message.from)!.address.toLowerCase();
          // Claim the sender first: of two messages arriving together, only one is answered.
          const [claimed] = await sql`
            INSERT INTO auto_reply_log (account_id, sender) VALUES (${accountId}, ${sender})
            ON CONFLICT (account_id, sender) DO UPDATE SET sent_at = now()
            WHERE auto_reply_log.sent_at < now() - make_interval(days => ${interval})
            RETURNING 1`;
          if (!claimed) continue;

          // Answer from the address the message was sent to, as a person would.
          const received = new Set([...message.to, ...message.cc].map((a) => a.address.toLowerCase()));
          const identity = identities.find((i) => received.has(i.address.toLowerCase())) ?? identities.find((i) => i.is_default) ?? identities[0];
          if (!identity) continue;
          const from = { address: identity.address, ...(identity.display_name ? { name: identity.display_name } : {}) };
          left -= 1;
          await (this.deps.send ?? sendMessage)(await credentials.of(account), autoReply(message, from, settings.message!));
        } catch (err) {
          log?.warn({ accountId, err: describeError(err) }, 'automatic reply failed');
        }
      }
    } catch (err) {
      log?.warn({ accountId, err: describeError(err) }, 'automatic replies could not be prepared');
    }
  }
}

export function autoReplyRoutes(app: FastifyInstance, deps: { sql: Sql }): void {
  const { sql } = deps;
  const auth = { onRequest: requireUser(sql) };

  // One entry per account, whether or not it has ever been set up. Scoped by user_id.
  const selectAccounts = (userId: string, accountId?: string) => sql<(OptionsRow & { account_id: string })[]>`
    SELECT a.id AS account_id, r.enabled, r.message, r.starts_at, r.ends_at, r.match_mode, r.conditions, r.exceptions, r.interval_days
    FROM accounts a LEFT JOIN auto_replies r ON r.account_id = a.id
    WHERE ${reaches(sql, userId, 'full')} ${accountId ? sql`AND a.id = ${accountId}` : sql``}
    ORDER BY a.created_at`;

  async function everything(userId: string): Promise<AutoRepliesResponse> {
    const [shared] = await sql<(OptionsRow & { apply_to_all: boolean })[]>`SELECT * FROM auto_reply_global WHERE user_id = ${userId}`;
    return {
      all: { applyToAll: shared?.apply_to_all ?? false, ...toOptions(shared) },
      autoReplies: (await selectAccounts(userId)).map((row) => ({ accountId: row.account_id, ...toOptions(row) })),
    };
  }

  /** A condition on the account must name one of the user's own accounts. */
  async function foreignAccount(userId: string, lists: RuleCondition[][]): Promise<boolean> {
    const ids = [...new Set(lists.flat().filter((c) => c.field === 'account').map((c) => c.value))];
    if (ids.length === 0) return false;
    const mine = await sql<{ id: string }[]>`SELECT a.id FROM accounts a WHERE ${reaches(sql, userId)} AND a.id IN ${sql(ids)}`;
    return mine.length !== ids.length;
  }

  app.get('/api/auto-replies', auth, async (request) => everything(request.user.id));

  /** The one reply for every account, and the switch that puts it in charge. */
  app.put('/api/auto-replies/all', auth, async (request, reply) => {
    const body = parseBody(globalBody, request.body, reply);
    if (!body) return reply;
    if (await foreignAccount(request.user.id, [body.conditions, body.exceptions])) {
      return fail(reply, 400, 'invalid_request', 'A condition names an account that is not yours.');
    }
    await sql.begin(async (tx) => {
      await tx`
        INSERT INTO auto_reply_global (user_id, apply_to_all, enabled, message, starts_at, ends_at, match_mode, conditions, exceptions, interval_days)
        VALUES (${request.user.id}, ${body.applyToAll}, ${body.enabled}, ${body.message}, ${body.startsAt}, ${body.endsAt},
          ${body.match}, ${tx.json(body.conditions)}, ${tx.json(body.exceptions)}, ${body.intervalDays})
        ON CONFLICT (user_id) DO UPDATE SET
          apply_to_all = EXCLUDED.apply_to_all, enabled = EXCLUDED.enabled, message = EXCLUDED.message,
          starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, match_mode = EXCLUDED.match_mode,
          conditions = EXCLUDED.conditions, exceptions = EXCLUDED.exceptions, interval_days = EXCLUDED.interval_days, updated_at = now()`;
      // A saved change starts a fresh period for every account it governs.
      await tx`DELETE FROM auto_reply_log WHERE account_id IN (SELECT id FROM accounts WHERE user_id = ${request.user.id})`;
    });
    return everything(request.user.id);
  });

  app.put<{ Params: { accountId: string } }>('/api/auto-replies/:accountId', auth, async (request, reply) => {
    const body = parseBody(accountBody, request.body, reply);
    if (!body) return reply;
    const { accountId } = request.params;
    const [owned] = z.string().uuid().safeParse(accountId).success ? await selectAccounts(request.user.id, accountId) : [];
    if (!owned) return fail(reply, 404, 'not_found', 'Account not found.');
    if (await foreignAccount(request.user.id, [body.conditions, body.exceptions])) {
      return fail(reply, 400, 'invalid_request', 'A condition names an account that is not yours.');
    }

    await sql.begin(async (tx) => {
      await tx`
        INSERT INTO auto_replies (account_id, enabled, message, starts_at, ends_at, match_mode, conditions, exceptions, interval_days)
        VALUES (${accountId}, ${body.enabled}, ${body.message}, ${body.startsAt}, ${body.endsAt},
          ${body.match}, ${tx.json(body.conditions)}, ${tx.json(body.exceptions)}, ${body.intervalDays})
        ON CONFLICT (account_id) DO UPDATE SET
          enabled = EXCLUDED.enabled, message = EXCLUDED.message, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at,
          match_mode = EXCLUDED.match_mode, conditions = EXCLUDED.conditions, exceptions = EXCLUDED.exceptions,
          interval_days = EXCLUDED.interval_days, updated_at = now()`;
      // A saved change starts a fresh period: people answered during the last one are told again.
      await tx`DELETE FROM auto_reply_log WHERE account_id = ${accountId}`;
    });
    return everything(request.user.id);
  });
}
