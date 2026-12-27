import type { BulkResponse, Mailbox, MailboxRole } from '@dakiya/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from '../auth.js';
import { DELETE_NOT_ALLOWED, mailDeleteAllowed } from '../permissions.js';
import type { Sql } from '../db.js';
import { describeError, type SyncService } from '../sync.js';
import { visibleName } from './folder-paths.js';
import { emptyFolder } from './trash.js';
import type { SessionPool } from './pool.js';
import { reaches } from '../access.js';
import type { EventHub } from '../watch.js';
import { applyTags, keywordSchema } from './tags.js';
import { markForReader } from './personal.js';

const uuid = z.string().uuid();
const flagsShape = z.object({ unread: z.boolean().optional(), flagged: z.boolean().optional() });

const bulkBody = z
  .object({
    ids: z.array(uuid).min(1).max(500),
    /** A well-known folder of each message's own account, or one specific folder. */
    move: z.union([z.object({ to: z.enum(['archive', 'trash', 'junk', 'inbox']) }), z.object({ mailboxId: uuid })]).optional(),
    flags: flagsShape.refine((f) => f.unread !== undefined || f.flagged !== undefined, 'nothing to change').optional(),
    tags: z
      .object({ add: z.array(keywordSchema).max(20).default([]), remove: z.array(keywordSchema).max(200).default([]) })
      .refine((t) => t.add.length + t.remove.length > 0, 'nothing to change')
      .optional(),
  })
  .refine((b) => (b.move ? 1 : 0) + (b.flags ? 1 : 0) + (b.tags ? 1 : 0) === 1, 'give one of move, flags or tags');

const folderName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'cannot contain control characters');

const createFolderBody = z.object({ accountId: uuid, name: folderName, parentId: uuid.optional() });
/** Renames a folder, gives it a colour (null removes the colour), or both. */
const updateFolderBody = z
  .object({ name: folderName.optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex colour').nullable().optional() })
  .refine((b) => b.name !== undefined || b.color !== undefined, 'nothing to change');

interface Row {
  id: string;
  account_id: string;
  mailbox_id: string;
  uid: string;
  message_id: string | null;
  is_unread: boolean;
  is_flagged: boolean;
  path: string;
  role: MailboxRole | null;
  message_key: string | null;
  /** In a mailbox of the organisation's, placed in its conversation: read or unread is each reader's own. */
  team: boolean;
  /** The reader may answer the mailbox, and so change its mail on the mail server. */
  may_send: boolean;
}

interface MailboxRow {
  id: string;
  account_id: string;
  path: string;
  name: string;
  role: MailboxRole | null;
  delimiter: string;
  color: string | null;
  total_emails: number;
  unread_emails: number;
}

export const toMailbox = (row: MailboxRow): Mailbox => ({
  id: row.id,
  accountId: row.account_id,
  path: row.path,
  name: row.name,
  ...(row.role ? { role: row.role } : {}),
  delimiter: row.delimiter,
  ...(row.color ? { color: row.color } : {}),
  totalEmails: row.total_emails,
  unreadEmails: row.unread_emails,
});

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

export interface OrganizeDeps {
  sql: Sql;
  pool: SessionPool;
  sync: SyncService;
  events: EventHub;
}

/** Acting on many messages at once, and managing folders. Everything here is applied on the mail server. */
export function organizeRoutes(app: FastifyInstance, deps: OrganizeDeps): void {
  const { sql, pool, sync, events } = deps;
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };

  /**
   * Marks messages read or unread, flagged or not, and returns how many could be. In a mailbox of the organisation's,
   * read or unread is the reader's own; the mail server's mark, which other mail apps show, is read once anyone has
   * read it, and is changed (as flags are) only by someone who may answer the mailbox. One IMAP command per folder.
   */
  async function setFlags(userId: string, rows: Row[], flags: { unread?: boolean | undefined; flagged?: boolean | undefined }): Promise<number> {
    const own = flags.unread !== undefined ? rows.filter((r) => r.team) : [];
    await markForReader(sql, userId, own.map((r) => ({ account_id: r.account_id, message_key: r.message_key! })), flags.unread!);
    const allowed = rows.filter((r) => r.may_send || (r.team && flags.flagged === undefined));
    const onServer: (Row & { change: { unread?: boolean; flagged?: boolean } })[] = [];
    for (const r of allowed) {
      if (!r.may_send) continue;
      const unread = flags.unread === undefined ? undefined : !r.team ? flags.unread : flags.unread === false && r.is_unread ? false : undefined;
      const change = { ...(unread !== undefined ? { unread } : {}), ...(flags.flagged !== undefined ? { flagged: flags.flagged } : {}) };
      if (Object.keys(change).length > 0) onServer.push({ ...r, change });
    }
    for (const group of groupBy(onServer, (r) => `${r.mailbox_id}\u0000${JSON.stringify(r.change)}`).values()) {
      const first = group[0]!;
      const change = first.change;
      await pool.use(first.account_id, (s) => s.setFlags(first.path, group.map((r) => Number(r.uid)), change));

      const ids = group.map((r) => r.id);
      const unreadDelta =
        change.unread === undefined ? 0 : group.filter((r) => r.is_unread !== change.unread).length * (change.unread ? 1 : -1);
      await sql.begin(async (tx) => {
        await tx`
          UPDATE emails SET
            is_unread = coalesce(${change.unread ?? null}::boolean, is_unread),
            is_flagged = coalesce(${change.flagged ?? null}::boolean, is_flagged)
          WHERE id IN ${tx(ids)}`;
        // Keep the folder's badge right without waiting for the next sync.
        if (unreadDelta !== 0) {
          await tx`UPDATE mailboxes SET unread_emails = greatest(0, unread_emails + ${unreadDelta}) WHERE id = ${first.mailbox_id}`;
        }
      });
    }
    return allowed.length;
  }

  const resync = (accountIds: Iterable<string>) => {
    for (const id of new Set(accountIds)) void sync.syncAccount(id).catch(() => {});
  };

  app.post('/api/emails/bulk', auth, async (request, reply) => {
    const body = parseBody(bulkBody, request.body, reply);
    if (!body) return reply;

    // Scoped by user_id: ids belonging to anyone else simply are not found.
    const rows = await sql<Row[]>`
      SELECT e.id, e.account_id, e.mailbox_id, e.uid, e.message_id, e.is_unread, e.is_flagged, m.path, m.role, e.message_key,
        a.user_id IS NULL AND EXISTS (
          SELECT 1 FROM conversation_messages cm WHERE cm.account_id = e.account_id AND cm.message_key = e.message_key AND NOT cm.placeholder) AS team,
        ${reaches(sql, request.user.id, 'send')} AS may_send
      FROM emails e JOIN mailboxes m ON m.id = e.mailbox_id JOIN accounts a ON a.id = e.account_id
      -- Marking read or unread is open to whoever has a mailbox of the organisation's; the rest takes the right to answer it.
      WHERE ${reaches(sql, request.user.id, body.flags ? 'read' : 'send')} AND e.id IN ${sql(body.ids)}`;
    const response: BulkResponse = { done: 0, skipped: body.ids.length - rows.length };

    if (body.flags) {
      response.done = await setFlags(request.user.id, rows, body.flags);
      response.skipped = body.ids.length - response.done;
      return response;
    }

    if (body.tags) {
      // Only the reader's own tags are put on mail; any tag, theirs or not, can be taken off.
      const { add, remove } = body.tags;
      if (add.length > 0) {
        const mine = await sql<{ keyword: string }[]>`SELECT keyword FROM tags WHERE user_id = ${request.user.id} AND keyword IN ${sql(add)}`;
        if (mine.length !== new Set(add).size) return fail(reply, 400, 'invalid_request', 'Make the tag first, in Settings, under Tags.');
      }
      try {
        await applyTags(sql, pool, rows, add, remove);
      } catch (err) {
        return fail(reply, 502, 'mail_server_failed', 'The mail server could not be changed: {reason}', { reason: describeError(err) });
      }
      response.done = rows.length;
      // The reader's other devices show the change at once.
      for (const accountId of new Set(rows.map((r) => r.account_id))) events.publish(request.user.id, { type: 'synced', accountId });
      return response;
    }

    const move = body.move!;
    const explicit =
      'mailboxId' in move
        ? (
            await sql<MailboxRow[]>`
              SELECT m.* FROM mailboxes m JOIN accounts a ON a.id = m.account_id
              WHERE m.id = ${move.mailboxId} AND ${reaches(sql, request.user.id, 'send')}`
          )[0]
        : undefined;
    if ('mailboxId' in move && !explicit) return fail(reply, 404, 'not_found', 'Folder not found.');
    if (!mailDeleteAllowed(request.user.permissions, 'to' in move ? move.to === 'trash' : explicit?.role === 'trash')) return fail(reply, 403, 'forbidden', DELETE_NOT_ALLOWED);

    for (const group of groupBy(rows, (r) => r.mailbox_id).values()) {
      const first = group[0]!;
      const uids = group.map((r) => Number(r.uid));
      const purge = 'to' in move && move.to === 'trash' && first.role === 'trash';

      let target: { id: string; path: string } | undefined = explicit;
      if ('to' in move && !purge) {
        // Gmail has no Archive folder; taking a message out of the inbox leaves it in All Mail.
        const roles = move.to === 'archive' ? ['archive', 'all'] : [move.to];
        [target] = await sql<{ id: string; path: string }[]>`
          SELECT id, path FROM mailboxes
          WHERE account_id = ${first.account_id} AND role IN ${sql(roles)}
          ORDER BY (role = 'all') LIMIT 1`;
      }
      // A folder belongs to one account; mail cannot be moved into another account's folder.
      const reachable = purge || (target && (!explicit || explicit.account_id === first.account_id) && target.id !== first.mailbox_id);
      if (!reachable) {
        response.skipped += group.length;
        continue;
      }

      await pool.use(first.account_id, (s) => (purge ? s.expunge(first.path, uids) : s.move(first.path, uids, target!.path)));
      await sql.begin(async (tx) => {
        await tx`DELETE FROM emails WHERE id IN ${tx(group.map((r) => r.id))}`;
        await tx`
          UPDATE mailboxes SET total_emails = greatest(0, total_emails - ${group.length}),
            unread_emails = greatest(0, unread_emails - ${group.filter((r) => r.is_unread).length})
          WHERE id = ${first.mailbox_id}`;
      });
      response.done += group.length;
    }
    resync(rows.map((r) => r.account_id));
    return response;
  });

  // ---- Folders ----

  async function ownedMailbox(userId: string, id: string): Promise<MailboxRow | undefined> {
    if (!uuid.safeParse(id).success) return undefined;
    const [row] = await sql<MailboxRow[]>`
      SELECT m.* FROM mailboxes m JOIN accounts a ON a.id = m.account_id
      WHERE m.id = ${id} AND ${reaches(sql, userId, 'full')}`;
    return row;
  }

  /** Runs a folder change on the server, then re-reads the account so the cache matches. */
  async function changeFolders(reply: FastifyReply, accountId: string, change: () => Promise<void>): Promise<boolean> {
    try {
      await change();
    } catch (err) {
      await fail(reply, 422, 'folder_failed', 'The mail server refused: {reason}', { reason: describeError(err) });
      return false;
    }
    await sync.syncAccount(accountId).catch(() => {});
    return true;
  }

  const byPath = async (accountId: string, path: string) =>
    (await sql<MailboxRow[]>`SELECT * FROM mailboxes WHERE account_id = ${accountId} AND path = ${path}`)[0];

  app.post('/api/mailboxes', auth, async (request, reply) => {
    const body = parseBody(createFolderBody, request.body, reply);
    if (!body) return reply;
    const existing = await sql<MailboxRow[]>`
      SELECT m.* FROM mailboxes m JOIN accounts a ON a.id = m.account_id
      WHERE a.id = ${body.accountId} AND ${reaches(sql, request.user.id, 'full')}`;
    const [account] = await sql`SELECT 1 FROM accounts a WHERE a.id = ${body.accountId} AND ${reaches(sql, request.user.id, 'full')}`;
    if (!account) return fail(reply, 404, 'not_found', 'Account not found.');

    const parent = body.parentId ? existing.find((m) => m.id === body.parentId) : undefined;
    if (body.parentId && !parent) return fail(reply, 404, 'not_found', 'Parent folder not found.');
    const delimiter = parent?.delimiter ?? existing[0]?.delimiter ?? '/';
    if (body.name.includes(delimiter)) return fail(reply, 400, 'invalid_request', 'A folder name cannot contain "{character}".', { character: delimiter });

    // Some servers keep every folder inside INBOX; follow whatever the existing folders do.
    const others = existing.filter((m) => m.role !== 'inbox');
    const insideInbox = others.length > 0 && others.every((m) => m.path.startsWith(`INBOX${delimiter}`));
    const prefix = parent ? `${parent.path}${delimiter}` : insideInbox ? `INBOX${delimiter}` : '';
    const path = `${prefix}${body.name}`;
    if (existing.some((m) => m.path === path)) return fail(reply, 409, 'folder_exists', 'A folder with this name already exists.');

    if (!(await changeFolders(reply, body.accountId, () => pool.use(body.accountId, (s) => s.createMailbox(path))))) return reply;
    const created = await byPath(body.accountId, path);
    if (!created) return fail(reply, 502, 'folder_failed', 'The folder was created but did not appear on the server.');
    return reply.code(201).send({ mailbox: toMailbox(created) });
  });

  app.patch<IdParams>('/api/mailboxes/:id', auth, async (request, reply) => {
    const body = parseBody(updateFolderBody, request.body, reply);
    if (!body) return reply;
    const box = await ownedMailbox(request.user.id, request.params.id);
    if (!box) return fail(reply, 404, 'not_found', 'Folder not found.');

    // The colour lives only in Dakiya, so it needs no trip to the mail server.
    const color = body.color === undefined ? box.color : body.color;
    if (color !== box.color) await sql`UPDATE mailboxes SET color = ${color} WHERE id = ${box.id}`;
    const cut = box.path.lastIndexOf(box.delimiter);
    const path = body.name === undefined ? box.path : `${cut === -1 ? '' : box.path.slice(0, cut + 1)}${body.name}`;
    if (path === box.path) return { mailbox: toMailbox({ ...box, color }) };

    if (box.role) return fail(reply, 409, 'system_folder', 'This folder is used by the mail server and cannot be renamed.');
    if (body.name!.includes(box.delimiter)) return fail(reply, 400, 'invalid_request', 'A folder name cannot contain "{character}".', { character: box.delimiter });
    if (await byPath(box.account_id, path)) return fail(reply, 409, 'folder_exists', 'A folder with this name already exists.');

    if (!(await changeFolders(reply, box.account_id, () => pool.use(box.account_id, (s) => s.renameMailbox(box.path, path))))) return reply;
    // Rules that file mail into a folder of this name follow it to its new name.
    await sql`
      UPDATE rules SET move_to_folder = ${visibleName({ ...box, path })}
      WHERE user_id = ${request.user.id} AND lower(move_to_folder) = ${visibleName(box).toLowerCase()}`;
    // To the mail server a renamed folder is a new one, so its colour is carried over by hand.
    if (color) await sql`UPDATE mailboxes SET color = ${color} WHERE account_id = ${box.account_id} AND path = ${path}`;
    const renamed = await byPath(box.account_id, path);
    if (!renamed) return fail(reply, 502, 'folder_failed', 'The folder was renamed but did not appear on the server.');
    return { mailbox: toMailbox(renamed) };
  });

  /** Deletes a folder and the mail in it, on the server. */
  /** Deletes everything in a Trash or Spam folder for good, on the mail server too. Only those two may be emptied. */
  app.post<IdParams>('/api/mailboxes/:id/empty', auth, async (request, reply) => {
    const box = await ownedMailbox(request.user.id, request.params.id);
    if (!box) return fail(reply, 404, 'not_found', 'Folder not found.');
    if (box.role !== 'trash' && box.role !== 'junk') return fail(reply, 409, 'not_trash', 'Only Trash and Spam can be emptied.');
    let removed: number;
    try {
      removed = await emptyFolder({ sql, pool }, box);
    } catch (err) {
      return fail(reply, 502, 'folder_failed', 'The mail server refused: {reason}', { reason: describeError(err) });
    }
    void sync.syncAccount(box.account_id).catch(() => {});
    return { removed };
  });

  app.delete<IdParams>('/api/mailboxes/:id', auth, async (request, reply) => {
    const box = await ownedMailbox(request.user.id, request.params.id);
    if (!box) return fail(reply, 404, 'not_found', 'Folder not found.');
    if (box.role) return fail(reply, 409, 'system_folder', 'This folder is used by the mail server and cannot be deleted.');
    const [child] = await sql`
      SELECT 1 FROM mailboxes WHERE account_id = ${box.account_id} AND starts_with(path, ${box.path + box.delimiter}) LIMIT 1`;
    if (child) return fail(reply, 409, 'has_subfolders', 'Delete or move the folders inside this one first.');
    // A folder goes with the mail in it: with mail still there, that is deleting mail. The server says, not the
    // cached count, which a move made a moment ago has not reached yet.
    const mayDelete = mailDeleteAllowed(request.user.permissions, true);
    let holdsMail = false;
    const done = await changeFolders(reply, box.account_id, () =>
      pool.use(box.account_id, async (s) => {
        if (!mayDelete && (await s.listAll(box.path)).length > 0) holdsMail = true;
        else await s.deleteMailbox(box.path);
      }),
    );
    if (!done) return reply;
    if (holdsMail) return fail(reply, 403, 'forbidden', 'Your role does not allow deleting mail, and this folder still holds some. Move the mail out first.');
    return reply.code(204).send();
  });
}
