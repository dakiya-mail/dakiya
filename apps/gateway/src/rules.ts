import type { EmailAddress, Permissions, Rule, RuleCondition, RuleDestination, RuleExport, RuleRunResponse, RuleSnooze, RuleTestResult } from '@dakiya/shared';
import { wallTime, zonedInstant } from './calendar-time.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, loadUser, parseBody, requireUser } from './auth.js';
import { DELETE_NOT_ALLOWED, mailDeleteAllowed, mailSendAllowed } from './permissions.js';
import type { Sql } from './db.js';
import type { AccountRow, CredentialStore } from './credentials.js';
import { forward, isOwnAutoMail, readMessage } from './mail/auto-actions.js';
import type { MailCredentials, MailSession, OutgoingMessage } from './mail/backend.js';
import { sendMessage } from './mail/imap.js';
import { findFolder, normalizeFolderName, serverPathFor, type FolderRef } from './mail/folder-paths.js';
import type { SessionPool } from './mail/pool.js';
import { ruleMatches, rulesFor, type Matchable } from './mail/rule-match.js';
import { describeError, type SyncService } from './sync.js';
import { reaches } from './access.js';
import { keywordSchema, nameOf } from './mail/tags.js';
import { say } from './said.js';
import { oneAtATime } from './limits.js';

const uuid = z.string().uuid();

const TEXT_OPS = ['contains', 'not_contains', 'equals', 'not_equals', 'starts_with', 'ends_with'];

/** Each kind of condition accepts only the comparisons and values that make sense for it. */
/** Rules one person can make: each is tried on every message that arrives. */
const MAX_RULES = 200;

export const condition = z
  .object({
    field: z.enum(['from', 'to', 'subject', 'text', 'account', 'attachment', 'size', 'importance']),
    op: z.enum(['contains', 'not_contains', 'equals', 'not_equals', 'starts_with', 'ends_with', 'greater', 'less']),
    value: z.string().trim().min(1, 'cannot be empty').max(200),
  })
  .superRefine((c, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (c.field === 'account') {
      if (c.op !== 'equals' && c.op !== 'not_equals') bad('an account condition is "is" or "is not"');
      if (!uuid.safeParse(c.value).success) bad('choose an account');
    } else if (c.field === 'attachment') {
      if (c.op !== 'equals' || (c.value !== 'yes' && c.value !== 'no')) bad('an attachment condition is yes or no');
    } else if (c.field === 'importance') {
      if (c.op !== 'equals' || (c.value !== 'yes' && c.value !== 'no')) bad('an importance condition is yes or no');
    } else if (c.field === 'size') {
      if (c.op !== 'greater' && c.op !== 'less') bad('a size condition is "larger than" or "smaller than"');
      const megabytes = Number(c.value);
      if (!Number.isFinite(megabytes) || megabytes <= 0 || megabytes > 1000) bad('give a size in megabytes, up to 1000');
    } else if (!TEXT_OPS.includes(c.op)) {
      bad('this comparison does not apply to text');
    }
  });

const destination = z.union([
  z.object({ role: z.enum(['archive', 'junk', 'trash']) }),
  z.object({
    folder: z
      .string()
      .max(200)
      .regex(/^[^\u0000-\u001f\u007f]+$/, 'cannot contain control characters')
      .transform(normalizeFolderName)
      .refine((name) => name.length > 0, 'cannot be empty')
      .refine((name) => name.toUpperCase() !== 'INBOX', 'cannot be the inbox'),
  }),
]);

const snoozeChoice = z.union([
  z.object({ hours: z.number().int().min(1).max(24 * 60) }).strict(),
  z.object({ next: z.enum(['evening', 'tomorrow', 'weekend', 'monday']) }).strict(),
]);

/**
 * When a rule's snooze ends, from `now`, in the owner's time zone: so many hours on, or 18:00 this evening (tomorrow's
 * once it is past 17:00), 8:00 tomorrow, 8:00 on the coming Saturday, or 8:00 on the coming Monday.
 */
export function snoozeUntil(choice: RuleSnooze, now: Date, timeZone: string): Date {
  if ('hours' in choice) return new Date(now.getTime() + choice.hours * 3_600_000);
  const today = wallTime(now, timeZone);
  const weekday = new Date(Date.UTC(today.year, today.month, today.day)).getUTCDay();
  const at = (daysAhead: number, hour: number) => {
    const day = new Date(Date.UTC(today.year, today.month, today.day + daysAhead));
    return zonedInstant(timeZone, day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour);
  };
  switch (choice.next) {
    case 'evening':
      return at(today.hour < 17 ? 0 : 1, 18);
    case 'tomorrow':
      return at(1, 8);
    case 'weekend':
      return at((6 - weekday + 7) % 7 || 7, 8);
    case 'monday':
      return at((1 - weekday + 7) % 7 || 7, 8);
  }
}

const ruleFields = {
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  match: z.enum(['all', 'any']),
  conditions: z.array(condition).min(1, say('Add at least one condition.')).max(10),
  exceptions: z.array(condition).max(10),
  stopProcessing: z.boolean(),
  /** Where matching mail is moved; null for a rule that only marks mail. */
  moveTo: destination.nullable(),
  markRead: z.boolean(),
  star: z.boolean(),
  forwardTo: z.array(z.string().trim().toLowerCase().email().max(254)).max(5),
  /** Snoozes matching mail that stays in the inbox; null for no snooze. */
  snooze: snoozeChoice.nullable(),
  /** Tags put on matching mail, by keyword. */
  tags: z.array(keywordSchema).max(10),
};

export const createBody = z.object({
  ...ruleFields,
  /** An organisation mailbox the rule is for, instead of the user's own accounts. */
  accountId: uuid.optional(),
  enabled: ruleFields.enabled.default(true),
  match: ruleFields.match.default('all'),
  exceptions: ruleFields.exceptions.default([]),
  stopProcessing: ruleFields.stopProcessing.default(true),
  moveTo: ruleFields.moveTo.default(null),
  markRead: ruleFields.markRead.default(false),
  star: ruleFields.star.default(false),
  forwardTo: ruleFields.forwardTo.default([]),
  snooze: ruleFields.snooze.default(null),
  tags: ruleFields.tags.default([]),
});

const updateBody = z.object(ruleFields).partial().refine((b) => Object.keys(b).length > 0, 'nothing to change');

interface RuleRow {
  id: string;
  user_id: string;
  name: string;
  position: number;
  enabled: boolean;
  match_mode: 'all' | 'any';
  conditions: RuleCondition[];
  exceptions: RuleCondition[];
  stop_processing: boolean;
  /** A well-known folder every account has its own copy of. */
  move_to_role: 'archive' | 'junk' | 'trash' | null;
  /** A folder by the name people see. Each account has, or is given, its own folder of that name. */
  move_to_folder: string | null;
  mark_read: boolean;
  star: boolean;
  forward_to: string[];
  snooze: RuleSnooze | null;
  tags: string[];
  /** Set for a rule that belongs to one organisation mailbox. */
  mailbox_account_id: string | null;
}

const toRule = (row: RuleRow): Rule => ({
  id: row.id,
  name: row.name,
  enabled: row.enabled,
  match: row.match_mode,
  conditions: row.conditions,
  exceptions: row.exceptions,
  stopProcessing: row.stop_processing,
  ...(row.move_to_role ? { moveTo: { role: row.move_to_role } } : row.move_to_folder ? { moveTo: { folder: row.move_to_folder } } : {}),
  markRead: row.mark_read,
  star: row.star,
  forwardTo: row.forward_to,
  ...(row.snooze ? { snooze: row.snooze } : {}),
  tags: row.tags,
  ...(row.mailbox_account_id ? { accountId: row.mailbox_account_id } : {}),
});

/** Why a role may not keep a rule that does this: forwarding is sending, filing in Trash is deleting. */
function ruleRefusal(permissions: Permissions, toTrash: boolean, forwards: boolean): string | undefined {
  if (forwards && !mailSendAllowed(permissions)) return say('Your role does not allow sending mail, so a rule cannot forward it.');
  if (!mailDeleteAllowed(permissions, toTrash)) return DELETE_NOT_ALLOWED;
  return undefined;
}

/** One message a rule may act on, as known from the folder listing. The account is supplied by the caller. */
export interface RuleTarget extends Omit<Matchable, 'accountId'> {
  uid: number;
  unread: boolean;
  flagged: boolean;
}

export interface RuleOutcome {
  /** UIDs that left the inbox. */
  moved: number[];
  markedRead: number[];
  starred: number[];
  /** Messages that stayed in the inbox and are snoozed for a rule's owner. */
  snoozed: { uid: number; userId: string; until: Date }[];
  /** Messages given tags, and whether the inbox's server keeps them (else they are kept here). */
  tagged: { uid: number; keywords: string[] }[];
  tagsOnServer: boolean;
}

/**
 * Applies the reader's rules to mail in an inbox: as it arrives (called from
 * sync) and on request for mail already there. Rules belong to the person, not
 * to one account, so the same rules sort every account's inbox.
 */
/** The most forwards one pass over an inbox may send, so a mistaken rule cannot flood anyone. */
const AUTO_MAIL_LIMIT = 30;

export interface RuleEngineDeps {
  sql: Sql;
  credentials: CredentialStore;
  log?: { warn: (obj: object, msg: string) => void };
  /** Replaced in tests. */
  send?: (creds: MailCredentials, message: OutgoingMessage) => Promise<unknown>;
}

export class RuleEngine {
  constructor(private readonly deps: RuleEngineDeps) {}

  /**
   * Forwards one newly arrived message for the rules that ask for it. Runs
   * before the message is moved, while it can still be fetched from the inbox.
   * Nothing here may fail the sync: every problem is logged and skipped.
   */
  private async forwardCopies(
    session: MailSession,
    accountId: string,
    inboxPath: string,
    uid: number,
    rules: RuleRow[],
    budget: { left: number },
  ): Promise<void> {
    const { sql, credentials, log } = this.deps;
    try {
      const raw = await session.fetchRaw(inboxPath, uid);
      if (!raw) return;
      const message = await readMessage(raw);
      // Mail a rule sent is never forwarded again: that is what stops two rules forwarding to each other forever.
      if (isOwnAutoMail(message)) return;

      const [account] = await sql<AccountRow[]>`SELECT * FROM accounts WHERE id = ${accountId}`;
      if (!account) return;
      const identities = await sql<{ address: string; display_name: string; is_default: boolean }[]>`
        SELECT address, display_name, is_default FROM identities WHERE account_id = ${accountId}`;
      const own = identities.map((i) => i.address.toLowerCase());
      // Send from the address the message was sent to, as a person forwarding it would.
      const received = new Set([...message.to, ...message.cc].map((a) => a.address.toLowerCase()));
      const identity = identities.find((i) => received.has(i.address.toLowerCase())) ?? identities.find((i) => i.is_default) ?? identities[0];
      if (!identity) return;
      const from = { address: identity.address, ...(identity.display_name ? { name: identity.display_name } : {}) };

      for (const rule of rules) {
        // Forwarding a message back to the account it arrived in would only duplicate it.
        const targets = rule.forward_to.filter((address) => !own.includes(address));
        if (targets.length === 0) continue;
        if (budget.left <= 0) return log?.warn({ accountId }, 'rule forwarding limit reached; nothing more is sent this round');
        budget.left -= 1;
        await (this.deps.send ?? sendMessage)(await credentials.of(account), forward(message, from, targets)).catch((err) =>
          log?.warn({ accountId, rule: rule.id, err: describeError(err) }, 'rule forward failed'),
        );
      }
    } catch (err) {
      log?.warn({ accountId, err: describeError(err) }, 'rule forward could not be prepared');
    }
  }

  /**
   * Runs the owner's enabled rules, in order, over the given inbox messages of
   * one account. The first rule that matches a message decides what happens to it.
   * Changes are made on the mail server; the caller updates its own cache.
   */
  async apply(
    session: MailSession,
    accountId: string,
    inboxPath: string,
    messages: RuleTarget[],
    opts: { onlyRuleId?: string; /** True for mail that has just arrived: only then is anything forwarded. */ arrival?: boolean; /** Of those, old mail put back in the inbox: filed like the rest, not forwarded. */ old?: ReadonlySet<number> } = {},
  ): Promise<RuleOutcome> {
    const { onlyRuleId } = opts;
    const outcome: RuleOutcome = { moved: [], markedRead: [], starred: [], snoozed: [], tagged: [], tagsOnServer: true };
    if (messages.length === 0) return outcome;
    const { sql } = this.deps;

    const saved = await sql<(RuleRow & { time_zone: string })[]>`
      SELECT r.*, u.time_zone FROM rules r JOIN users u ON u.id = r.user_id JOIN accounts a
        -- A mailbox someone connected follows that person's own rules; an organisation's follows the rules made for it.
        ON (r.mailbox_account_id IS NULL AND a.user_id = r.user_id) OR r.mailbox_account_id = a.id
      WHERE a.id = ${accountId} AND ${onlyRuleId ? sql`r.id = ${onlyRuleId}` : sql`r.enabled`}
        -- An organisation's rule acts for whoever made it, and only while they still have the mailbox in full and may
        -- sign in: someone who left, or was moved off it, leaves nothing behind still filing or forwarding its mail.
        AND (r.mailbox_account_id IS NULL OR (NOT u.disabled AND EXISTS (
          SELECT 1 FROM account_access x WHERE x.account_id = r.mailbox_account_id AND x.user_id = r.user_id AND x.level = 'full')))
      ORDER BY r.position, r.created_at`;
    if (saved.length === 0) return outcome;
    // A role can change after a rule was saved: what it no longer allows, the rule no longer does.
    // Someone whose sign-in was turned off sends nothing more, by a rule's forwarding either.
    const owners = new Map<string, Permissions>();
    const turnedOff = new Set((await sql<{ id: string }[]>`SELECT id FROM users WHERE id IN ${sql([...new Set(saved.map((r) => r.user_id))])} AND disabled`).map((r) => r.id));
    for (const id of new Set(saved.map((r) => r.user_id))) owners.set(id, (await loadUser(sql, id))?.permissions ?? ({} as Permissions));
    const rules = saved.map((rule) => {
      const permissions = owners.get(rule.user_id)!;
      return {
        ...rule,
        forward_to: mailSendAllowed(permissions) && !turnedOff.has(rule.user_id) ? rule.forward_to : [],
        move_to_role: rule.move_to_role === 'trash' && !mailDeleteAllowed(permissions, true) ? null : rule.move_to_role,
      };
    });
    const folders = await sql<FolderRef[]>`SELECT path, role, delimiter FROM mailboxes WHERE account_id = ${accountId}`;

    // Where each rule files mail in this account, worked out once and only if the rule matches something.
    const targets = new Map<string, string | undefined>();
    const targetOf = async (rule: RuleRow): Promise<string | undefined> => {
      if (targets.has(rule.id)) return targets.get(rule.id);
      let path: string | undefined;
      if (rule.move_to_role) {
        path = folders.find((box) => box.role === rule.move_to_role)?.path;
      } else if (rule.move_to_folder) {
        path = findFolder(folders, rule.move_to_folder)?.path;
        if (!path) {
          // This account has no folder of that name yet: a rule for every account makes one.
          const created = serverPathFor(folders, rule.move_to_folder);
          try {
            await session.createMailbox(created);
            folders.push({ path: created, role: null, delimiter: folders[0]?.delimiter ?? '/' });
            path = created;
          } catch (err) {
            this.deps.log?.warn({ accountId, folder: rule.move_to_folder, err: describeError(err) }, 'rule folder could not be created');
          }
        }
      }
      targets.set(rule.id, path);
      return path;
    };

    const moves = new Map<string, number[]>();
    const budget = { left: AUTO_MAIL_LIMIT };
    const candidates = rules.map((r) => ({ ...r, match: r.match_mode, stopProcessing: r.stop_processing }));
    for (const message of messages) {
      const applied = rulesFor({ ...message, accountId }, candidates);
      if (applied.length === 0) continue;
      const forwarding = applied.filter((r) => r.forward_to.length > 0);
      if (opts.arrival && !opts.old?.has(message.uid) && forwarding.length > 0) await this.forwardCopies(session, accountId, inboxPath, message.uid, forwarding, budget);
      if (message.unread && applied.some((r) => r.mark_read)) outcome.markedRead.push(message.uid);
      if (!message.flagged && applied.some((r) => r.star)) outcome.starred.push(message.uid);
      const keywords = [...new Set(applied.flatMap((r) => r.tags))];
      if (keywords.length) outcome.tagged.push({ uid: message.uid, keywords });
      // A message can only go to one place: the first applied rule that names a usable folder decides.
      let moved = false;
      for (const rule of applied) {
        const target = await targetOf(rule);
        if (target && target !== inboxPath) {
          moves.set(target, [...(moves.get(target) ?? []), message.uid]);
          moved = true;
          break;
        }
      }
      // A message that stays in the inbox can be snoozed, for whoever made the rule: the first such rule decides until when.
      const snoozing = moved ? undefined : applied.find((r) => r.snooze);
      if (snoozing?.snooze) outcome.snoozed.push({ uid: message.uid, userId: snoozing.user_id, until: snoozeUntil(snoozing.snooze, new Date(), snoozing.time_zone) });
    }

    // What the mail server refuses is left as it was. For new mail that is noted and the rest goes on: its forwards are
    // already sent, and one refusal must not undo the others. Run by hand, whoever asked is told.
    const attempt = async (work: () => Promise<void>): Promise<boolean> => {
      try {
        await work();
        return true;
      } catch (err) {
        if (!opts.arrival) throw err;
        this.deps.log?.warn({ accountId, err: describeError(err) }, 'the mail server refused what a rule asked');
        return false;
      }
    };
    // Flags first: they travel with a message when it is moved.
    if (outcome.markedRead.length && !(await attempt(() => session.setFlags(inboxPath, outcome.markedRead, { unread: false })))) outcome.markedRead = [];
    if (outcome.starred.length && !(await attempt(() => session.setFlags(inboxPath, outcome.starred, { flagged: true })))) outcome.starred = [];
    for (const keyword of new Set(outcome.tagged.flatMap((t) => t.keywords))) {
      const uids = outcome.tagged.filter((t) => t.keywords.includes(keyword)).map((t) => t.uid);
      outcome.tagsOnServer = (await session.setKeywords(inboxPath, uids, [keyword], [])) && outcome.tagsOnServer;
    }
    for (const [target, uids] of moves) {
      if (await attempt(() => session.move(inboxPath, uids, target))) outcome.moved.push(...uids);
    }
    return outcome;
  }

  /** Brings the cached inbox in line with what `apply` did on the server. */
  async record(inboxId: string, outcome: RuleOutcome): Promise<void> {
    const { sql } = this.deps;
    const among = (uids: number[]) => sql`mailbox_id = ${inboxId} AND uid IN (SELECT (jsonb_array_elements_text(${sql.json(uids)}))::bigint)`;
    if (outcome.markedRead.length) {
      await sql`UPDATE emails SET is_unread = false WHERE ${among(outcome.markedRead)}`;
      // In a mailbox of the organisation's, read for everyone, as if it had come read.
      await sql`
        UPDATE conversation_messages cm SET arrived_unread = false FROM emails e
        WHERE ${among(outcome.markedRead)} AND cm.account_id = e.account_id AND cm.message_key = e.message_key`;
    }
    if (outcome.starred.length) await sql`UPDATE emails SET is_flagged = true WHERE ${among(outcome.starred)}`;
    for (const { uid, keywords } of outcome.tagged) {
      // Tags a server would not keep are kept here, by Message-ID, so they follow the message wherever the rule files it.
      if (outcome.tagsOnServer) {
        await sql`
          UPDATE emails SET keywords = ARRAY(SELECT DISTINCT k COLLATE "C" FROM unnest(keywords || ${keywords}::text[]) AS k ORDER BY 1)
          WHERE mailbox_id = ${inboxId} AND uid = ${uid}`;
      } else {
        await sql`
          INSERT INTO email_tags (account_id, message_key, keyword)
          SELECT e.account_id, coalesce(e.message_id, e.id::text), k FROM emails e, unnest(${keywords}::text[]) AS k
          WHERE e.mailbox_id = ${inboxId} AND e.uid = ${uid}
          ON CONFLICT DO NOTHING`;
      }
    }
    if (outcome.moved.length) await sql`DELETE FROM emails WHERE ${among(outcome.moved)}`;
    for (const { uid, userId, until } of outcome.snoozed) {
      await sql`
        INSERT INTO snoozes (user_id, email_id, until)
        SELECT ${userId}, id, ${until} FROM emails WHERE mailbox_id = ${inboxId} AND uid = ${uid}
        ON CONFLICT (user_id, email_id) DO UPDATE SET until = EXCLUDED.until, woke_at = NULL`;
    }
  }

  /**
   * Called by sync for mail that has just arrived in an inbox. A failing rule
   * must never stop mail from syncing, so problems are logged and swallowed.
   * Returns true when something was moved and the folders need another look.
   */
  async onNewMail(session: MailSession, accountId: string, inbox: { id: string; path: string }, messages: RuleTarget[], old?: ReadonlySet<number>): Promise<boolean> {
    try {
      const outcome = await this.apply(session, accountId, inbox.path, messages, { arrival: true, ...(old ? { old } : {}) });
      await this.record(inbox.id, outcome);
      return outcome.moved.length > 0;
    } catch (err) {
      this.deps.log?.warn({ accountId, err: describeError(err) }, 'rules could not be applied to new mail');
      return false;
    }
  }
}

export interface RuleDeps {
  sql: Sql;
  pool: SessionPool;
  sync: SyncService;
  engine: RuleEngine;
}

export function ruleRoutes(app: FastifyInstance, deps: RuleDeps): void {
  const { sql, pool, sync, engine } = deps;
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };

  // Every query is scoped by user_id.
  // A user's rules are their own, plus those of any organisation mailbox they manage in full.
  const within = (userId: string) => sql`(
    (r.mailbox_account_id IS NULL AND r.user_id = ${userId})
    OR r.mailbox_account_id IN (SELECT account_id FROM account_access WHERE user_id = ${userId} AND level = 'full'))`;
  const select = (userId: string) => sql<RuleRow[]>`SELECT r.* FROM rules r WHERE ${within(userId)} ORDER BY r.position, r.created_at`;
  const owned = async (userId: string, ruleId: string) =>
    uuid.safeParse(ruleId).success ? (await sql<RuleRow[]>`SELECT r.* FROM rules r WHERE r.id = ${ruleId} AND ${within(userId)}`)[0] : undefined;

  /** Whether every keyword is one of the user's tags. */
  async function ownTags(userId: string, keywords: string[]): Promise<boolean> {
    if (keywords.length === 0) return true;
    const mine = await sql`SELECT 1 FROM tags WHERE user_id = ${userId} AND keyword IN ${sql(keywords)}`;
    return mine.length === new Set(keywords).size;
  }

  /** An account condition must name one of the user's own accounts. */
  async function foreignAccount(userId: string, lists: RuleCondition[][]): Promise<boolean> {
    const ids = [...new Set(lists.flat().filter((c) => c.field === 'account').map((c) => c.value))];
    if (ids.length === 0) return false;
    const mine = await sql<{ id: string }[]>`SELECT a.id FROM accounts a WHERE ${reaches(sql, userId)} AND a.id IN ${sql(ids)}`;
    return mine.length !== ids.length;
  }

  const columns = (moveTo: RuleDestination | null) => ({
    move_to_role: moveTo && 'role' in moveTo ? moveTo.role : null,
    move_to_folder: moveTo && 'folder' in moveTo ? moveTo.folder : null,
  });

  app.get('/api/rules', auth, async (request) => ({ rules: (await select(request.user.id)).map(toRule) }));

  app.post('/api/rules', auth, async (request, reply) => {
    const body = parseBody(createBody, request.body, reply);
    if (!body) return reply;
    if (!body.moveTo && !body.markRead && !body.star && body.forwardTo.length === 0 && !body.snooze && body.tags.length === 0) {
      return fail(reply, 400, 'no_action', 'Choose what the rule should do with matching mail.');
    }
    const [made] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM rules WHERE user_id = ${request.user.id}`;
    if ((made?.count ?? 0) >= MAX_RULES) return fail(reply, 400, 'limit_reached', 'You can have 200 rules at most.');
    if (!(await ownTags(request.user.id, body.tags))) return fail(reply, 400, 'invalid_request', 'A rule can only put on tags you have made.');
    const refused = ruleRefusal(request.user.permissions, columns(body.moveTo).move_to_role === 'trash', body.forwardTo.length > 0);
    if (refused) return fail(reply, 403, 'forbidden', refused);
    if (await foreignAccount(request.user.id, [body.conditions, body.exceptions])) {
      return fail(reply, 400, 'invalid_request', 'A condition names an account that is not yours.');
    }
    // A rule for an organisation mailbox needs that mailbox in full; it then acts for everyone who uses it.
    if (body.accountId) {
      const [mailbox] = await sql`SELECT 1 FROM accounts a WHERE a.id = ${body.accountId} AND a.user_id IS NULL AND ${reaches(sql, request.user.id, 'full')}`;
      if (!mailbox) return fail(reply, 404, 'not_found', 'Mailbox not found among those you manage.');
    }
    const target = columns(body.moveTo);
    // Counted again as it is kept, one at a time per person, so that rules made at once cannot pass the limit.
    const row = await oneAtATime(sql, 'rules', request.user.id, async (tx) => {
      const [held] = await tx<{ count: number }[]>`SELECT count(*)::int AS count FROM rules WHERE user_id = ${request.user.id}`;
      if ((held?.count ?? 0) >= MAX_RULES) return undefined;
      const [made] = await tx<RuleRow[]>`
        INSERT INTO rules (user_id, mailbox_account_id, name, enabled, match_mode, conditions, exceptions, stop_processing, move_to_role, move_to_folder, mark_read, star, forward_to, snooze, tags, position)
        VALUES (${request.user.id}, ${body.accountId ?? null}, ${body.name}, ${body.enabled}, ${body.match}, ${tx.json(body.conditions)},
          ${tx.json(body.exceptions)}, ${body.stopProcessing},
          ${target.move_to_role}, ${target.move_to_folder}, ${body.markRead}, ${body.star}, ${tx.json(body.forwardTo)}, ${body.snooze ? tx.json(body.snooze) : null},
          ${tx.json(body.tags)},
          (SELECT coalesce(max(position), 0) + 1 FROM rules WHERE user_id = ${request.user.id}))
        RETURNING *`;
      return made;
    });
    if (!row) return fail(reply, 400, 'limit_reached', 'You can have 200 rules at most.');
    return reply.code(201).send({ rule: toRule(row) });
  });

  app.patch<IdParams>('/api/rules/:id', auth, async (request, reply) => {
    const body = parseBody(updateBody, request.body, reply);
    if (!body) return reply;
    const current = await owned(request.user.id, request.params.id);
    if (!current) return fail(reply, 404, 'not_found', 'Rule not found.');

    const target =
      body.moveTo === undefined ? { move_to_role: current.move_to_role, move_to_folder: current.move_to_folder } : columns(body.moveTo);
    // Only what this change adds is checked: a rule saved when the role allowed more can still be renamed or turned off.
    const refused = ruleRefusal(
      request.user.permissions,
      body.moveTo !== undefined && target.move_to_role === 'trash',
      body.forwardTo !== undefined && body.forwardTo.length > 0,
    );
    if (refused) return fail(reply, 403, 'forbidden', refused);
    const markRead = body.markRead ?? current.mark_read;
    const star = body.star ?? current.star;
    if (await foreignAccount(request.user.id, [body.conditions ?? [], body.exceptions ?? []])) {
      return fail(reply, 400, 'invalid_request', 'A condition names an account that is not yours.');
    }
    const forwardTo = body.forwardTo ?? current.forward_to;
    const snooze = body.snooze === undefined ? current.snooze : body.snooze;
    const tags = body.tags ?? current.tags;
    if (!target.move_to_role && !target.move_to_folder && !markRead && !star && forwardTo.length === 0 && !snooze && tags.length === 0) {
      return fail(reply, 400, 'no_action', 'Choose what the rule should do with matching mail.');
    }
    if (body.tags && !(await ownTags(request.user.id, body.tags))) return fail(reply, 400, 'invalid_request', 'A rule can only put on tags you have made.');

    const [row] = await sql<RuleRow[]>`
      UPDATE rules SET
        name = ${body.name ?? current.name},
        enabled = ${body.enabled ?? current.enabled},
        match_mode = ${body.match ?? current.match_mode},
        conditions = ${sql.json((body.conditions ?? current.conditions) as never)},
        exceptions = ${sql.json((body.exceptions ?? current.exceptions) as never)},
        stop_processing = ${body.stopProcessing ?? current.stop_processing},
        move_to_role = ${target.move_to_role},
        move_to_folder = ${target.move_to_folder},
        mark_read = ${markRead},
        star = ${star},
        forward_to = ${sql.json(forwardTo)},
        snooze = ${snooze ? sql.json(snooze) : null},
        tags = ${sql.json(tags)}
      WHERE id = ${current.id}
      RETURNING *`;
    return { rule: toRule(row!) };
  });

  app.delete<IdParams>('/api/rules/:id', auth, async (request, reply) => {
    const current = await owned(request.user.id, request.params.id);
    if (!current) return fail(reply, 404, 'not_found', 'Rule not found.');
    await sql`DELETE FROM rules WHERE id = ${current.id}`;
    return reply.code(204).send();
  });

  /** Sets the order rules are tried in. */
  app.post('/api/rules/reorder', auth, async (request, reply) => {
    const body = parseBody(z.object({ ids: z.array(uuid).min(1).max(200) }), request.body, reply);
    if (!body) return reply;
    const mine = new Set((await select(request.user.id)).map((r) => r.id));
    if (!body.ids.every((id) => mine.has(id))) return fail(reply, 404, 'not_found', 'Rule not found.');
    await sql.begin(async (tx) => {
      for (const [index, id] of body.ids.entries()) await tx`UPDATE rules SET position = ${index + 1} WHERE id = ${id}`;
    });
    return { rules: (await select(request.user.id)).map(toRule) };
  });

  /** How many of the newest inbox messages a rule is tried on when it is tested. */
  // How much inbox mail a test looks through: the newest, or, asked to look further back, many more (matched here, not in SQL).
  const TEST_SAMPLE = 500;
  const TEST_FURTHER = 10_000;

  /**
   * Tries conditions on recent inbox mail, doing nothing to it: how much of the newest mail in the inboxes the rule
   * would cover matches, with the newest few as examples. Given `emailId`, also whether that one message matches.
   */
  app.post('/api/rules/test', auth, async (request, reply) => {
    const body = parseBody(
      z.object({
        match: ruleFields.match.default('all'),
        conditions: ruleFields.conditions,
        exceptions: ruleFields.exceptions.default([]),
        accountId: uuid.optional(),
        emailId: uuid.optional(),
        further: z.boolean().default(false),
      }),
      request.body,
      reply,
    );
    if (!body) return reply;
    if (await foreignAccount(request.user.id, [body.conditions, body.exceptions])) {
      return fail(reply, 400, 'invalid_request', 'A condition names an account that is not yours.');
    }
    type Row = { id: string; account_id: string; from_addrs: EmailAddress[]; to_addrs: EmailAddress[]; subject: string; preview: string; has_attachment: boolean; is_important: boolean; size_bytes: number; received_at: Date };
    const asMatchable = (r: Row): Matchable => ({ accountId: r.account_id, from: r.from_addrs, to: r.to_addrs, subject: r.subject, preview: r.preview, hasAttachment: r.has_attachment, important: r.is_important, size: r.size_bytes });
    const rule = { match: body.match, conditions: body.conditions, exceptions: body.exceptions, stopProcessing: true };
    // The same inboxes the rule would sort: the mailbox it is for, or the accounts the person connected themselves.
    const rows = await sql<Row[]>`
      SELECT e.id, e.account_id, e.from_addrs, e.to_addrs, e.subject, e.preview, e.has_attachment, e.is_important, e.size_bytes, e.received_at
      FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id JOIN accounts a ON a.id = e.account_id
      WHERE m.role = 'inbox' AND ${body.accountId ? sql`a.id = ${body.accountId} AND ${reaches(sql, request.user.id, 'full')}` : sql`a.user_id = ${request.user.id}`}
      ORDER BY e.received_at DESC LIMIT ${(body.further ? TEST_FURTHER : TEST_SAMPLE) + 1}`;
    // One more than looked at is fetched, to say whether older mail was left out.
    const more = rows.length > (body.further ? TEST_FURTHER : TEST_SAMPLE);
    if (more) rows.pop();
    const hits = rows.filter((r) => ruleMatches(asMatchable(r), rule));
    const result: RuleTestResult = {
      checked: rows.length,
      matched: hits.length,
      more,
      examples: hits.slice(0, 20).map((r) => ({ id: r.id, subject: r.subject, from: r.from_addrs[0]?.name || r.from_addrs[0]?.address || '', receivedAt: r.received_at.toISOString() })),
    };
    if (body.emailId) {
      const [one] = await sql<Row[]>`
        SELECT e.id, e.account_id, e.from_addrs, e.to_addrs, e.subject, e.preview, e.has_attachment, e.is_important, e.size_bytes, e.received_at
        FROM emails e JOIN accounts a ON a.id = e.account_id WHERE e.id = ${body.emailId} AND ${reaches(sql, request.user.id)}`;
      if (!one) return fail(reply, 404, 'not_found', 'Message not found.');
      result.matches = ruleMatches(asMatchable(one), rule);
    }
    return result;
  });

  /** Every rule the person has, as a file to keep or to bring to another Dakiya. Accounts are named by address. */
  app.get('/api/rules/export', auth, async (request, reply) => {
    const rules = await select(request.user.id);
    const accounts = await sql<{ id: string; address: string }[]>`SELECT a.id, a.address FROM accounts a WHERE ${reaches(sql, request.user.id)}`;
    const addressOf = (id: string) => accounts.find((a) => a.id === id)?.address ?? id;
    const named = (list: RuleCondition[]) => list.map((c) => (c.field === 'account' ? { ...c, value: addressOf(c.value) } : c));
    const exported: RuleExport[] = rules.map(toRule).map((rule) => ({
      name: rule.name,
      enabled: rule.enabled,
      match: rule.match,
      conditions: named(rule.conditions),
      exceptions: named(rule.exceptions),
      stopProcessing: rule.stopProcessing,
      moveTo: rule.moveTo ?? null,
      markRead: rule.markRead,
      star: rule.star,
      forwardTo: rule.forwardTo,
      snooze: rule.snooze ?? null,
      tags: rule.tags,
      ...(rule.accountId ? { mailbox: addressOf(rule.accountId) } : {}),
    }));
    return reply
      .header('content-disposition', 'attachment; filename="dakiya-rules.json"')
      .send({ dakiya: 'rules', version: 1, rules: exported });
  });

  /**
   * Adds rules from a file made by exporting, after the ones already there. Accounts are matched by address; a rule
   * that names an account or mailbox this person does not have is left out and said so. Nothing replaces existing rules.
   */
  app.post('/api/rules/import', { ...auth, bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    const body = parseBody(z.object({ rules: z.array(z.record(z.string(), z.unknown())).min(1).max(200) }), request.body, reply);
    if (!body) return reply;
    const accounts = await sql<{ id: string; address: string; user_id: string | null; level: string }[]>`
      SELECT a.id, a.address, a.user_id, x.level FROM accounts a JOIN account_access x ON x.account_id = a.id AND x.user_id = ${request.user.id}`;
    const [made] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM rules WHERE user_id = ${request.user.id}`;
    const room = MAX_RULES - (made?.count ?? 0);
    const idOf = (address: unknown) => accounts.find((a) => a.address.toLowerCase() === String(address).toLowerCase())?.id;
    let added = 0;
    const skipped: { name: string; reason: string }[] = [];
    for (const entry of body.rules) {
      const name = typeof entry.name === 'string' ? entry.name : '(no name)';
      const unknown: string[] = [];
      const ids = (list: unknown) =>
        Array.isArray(list)
          ? list.map((c: Record<string, unknown>) => {
              if (c?.field !== 'account') return c;
              const id = idOf(c.value);
              if (!id) unknown.push(String(c.value));
              return { ...c, value: id ?? String(c.value) };
            })
          : list;
      let mailbox: string | undefined;
      if (entry.mailbox !== undefined) {
        const found = accounts.find((a) => a.address.toLowerCase() === String(entry.mailbox).toLowerCase() && a.user_id === null && a.level === 'full');
        if (!found) {
          skipped.push({ name, reason: `it is for the mailbox ${String(entry.mailbox)}, which you do not manage here` });
          continue;
        }
        mailbox = found.id;
      }
      const parsed = createBody.safeParse({ ...entry, conditions: ids(entry.conditions), exceptions: ids(entry.exceptions), accountId: mailbox });
      if (unknown.length > 0) {
        skipped.push({ name, reason: `it names ${unknown.join(', ')}, which is not one of your accounts here` });
        continue;
      }
      if (!parsed.success) {
        skipped.push({ name, reason: parsed.error.issues[0]?.message ?? 'it is not a rule Dakiya can read' });
        continue;
      }
      const rule = parsed.data;
      if (!rule.moveTo && !rule.markRead && !rule.star && rule.forwardTo.length === 0 && !rule.snooze && rule.tags.length === 0) {
        skipped.push({ name, reason: 'it does nothing to the mail it matches' });
        continue;
      }
      if (added >= room) {
        skipped.push({ name, reason: `you have ${MAX_RULES} rules, the most you can` });
        continue;
      }
      const target = columns(rule.moveTo);
      const refused = ruleRefusal(request.user.permissions, target.move_to_role === 'trash', rule.forwardTo.length > 0);
      if (refused) {
        skipped.push({ name, reason: target.move_to_role === 'trash' && !mailDeleteAllowed(request.user.permissions, true) ? 'it moves mail to Trash, which your role does not allow' : 'it forwards mail, which your role does not allow' });
        continue;
      }
      // Tags the file's rule puts on that this person does not have yet are made for them, named as another mail app would show them.
      for (const keyword of rule.tags) {
        await sql`
          INSERT INTO tags (user_id, name, keyword, color) VALUES (${request.user.id}, ${nameOf(keyword)}, ${keyword}, '#64748b')
          ON CONFLICT (user_id, keyword) DO NOTHING`;
      }
      await sql`
        INSERT INTO rules (user_id, mailbox_account_id, name, enabled, match_mode, conditions, exceptions, stop_processing, move_to_role, move_to_folder, mark_read, star, forward_to, snooze, tags, position)
        VALUES (${request.user.id}, ${rule.accountId ?? null}, ${rule.name}, ${rule.enabled}, ${rule.match}, ${sql.json(rule.conditions)},
          ${sql.json(rule.exceptions)}, ${rule.stopProcessing}, ${target.move_to_role}, ${target.move_to_folder}, ${rule.markRead}, ${rule.star},
          ${sql.json(rule.forwardTo)}, ${rule.snooze ? sql.json(rule.snooze) : null}, ${sql.json(rule.tags)},
          (SELECT coalesce(max(position), 0) + 1 FROM rules WHERE user_id = ${request.user.id}))`;
      added += 1;
    }
    return { added, skipped };
  });

  /** Applies one rule to the mail already in the inbox of every account. */
  app.post<IdParams>('/api/rules/:id/run', auth, async (request, reply) => {
    const rule = await owned(request.user.id, request.params.id);
    if (!rule) return fail(reply, 404, 'not_found', 'Rule not found.');
    const inboxes = await sql<{ id: string; path: string; account_id: string; address: string }[]>`
      SELECT m.id, m.path, m.account_id, a.address FROM mailboxes m JOIN accounts a ON a.id = m.account_id
      WHERE m.role = 'inbox' AND ${rule.mailbox_account_id ? sql`a.id = ${rule.mailbox_account_id}` : sql`a.user_id = ${request.user.id}`}
      ORDER BY a.created_at`;

    const response: RuleRunResponse = { matched: 0, moved: 0, failed: [] };
    for (const inbox of inboxes) {
      const rows = await sql<{ uid: string; from_addrs: EmailAddress[]; to_addrs: EmailAddress[]; subject: string; preview: string; is_unread: boolean; is_flagged: boolean; has_attachment: boolean; is_important: boolean; size_bytes: number }[]>`
        SELECT uid, from_addrs, to_addrs, subject, preview, is_unread, is_flagged, has_attachment, is_important, size_bytes FROM emails WHERE mailbox_id = ${inbox.id}`;
      const messages = rows.map((r) => ({
        uid: Number(r.uid),
        from: r.from_addrs,
        to: r.to_addrs,
        subject: r.subject,
        preview: r.preview,
        hasAttachment: r.has_attachment,
        important: r.is_important,
        size: r.size_bytes,
        unread: r.is_unread,
        flagged: r.is_flagged,
      }));
      try {
        // One account's mail server being down must not stop the rule running on the others.
        const outcome = await pool.use(inbox.account_id, (session) => engine.apply(session, inbox.account_id, inbox.path, messages, { onlyRuleId: rule.id }));
        await engine.record(inbox.id, outcome);
        response.matched += new Set([...outcome.moved, ...outcome.markedRead, ...outcome.starred, ...outcome.snoozed.map((s) => s.uid), ...outcome.tagged.map((t) => t.uid)]).size;
        response.moved += outcome.moved.length;
        // Moved mail shows up in its new folder once the account has been looked at again.
        if (outcome.moved.length) await sync.syncAccount(inbox.account_id).catch(() => {});
      } catch (err) {
        response.failed.push(`${inbox.address}: ${describeError(err)}`);
      }
    }
    return response;
  });
}
