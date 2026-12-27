import { FOLDER_COLORS, type Tag, type TagsResponse } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from '../auth.js';
import type { Sql } from '../db.js';
import { reaches } from '../access.js';
import type { EventHub } from '../watch.js';
import type { SessionPool } from './pool.js';
import { oneAtATime } from '../limits.js';

/**
 * Tags: several to a message, each a name and a colour the reader chose. On the mail server a tag is an IMAP keyword
 * (RFC 3501 2.3.2), made from its name as Thunderbird makes one, so the two show the same tags. A folder whose server
 * keeps no keywords of its own (PERMANENTFLAGS without \*) has its tags kept here instead, by account and Message-ID.
 */

/** Thunderbird's five tags of old, which it keeps under these keywords whatever they are called. */
const THUNDERBIRD: Record<string, { name: string; color: string }> = {
  $label1: { name: 'Important', color: '#ff0000' },
  $label2: { name: 'Work', color: '#ff9900' },
  $label3: { name: 'Personal', color: '#009900' },
  $label4: { name: 'To Do', color: '#3333ff' },
  $label5: { name: 'Later', color: '#993399' },
};

/** Keywords mail apps and servers set for their own purposes (junk scores, forwarded, MDN sent), not tags. */
const NOT_TAGS = new Set(['junk', 'nonjunk', 'notjunk', 'forwarded', 'redirected', 'old', 'unseen', 'phishing', 'notphishing']);

/** Characters an IMAP keyword cannot hold, besides controls and anything beyond ASCII. */
const NOT_IN_ATOM = /[\s(){%*"\\\]]/g;

/** What a message's flags say about its tags: its keywords, in lower case, without those that are not tags. */
export function tagKeywords(flags: Iterable<string> | undefined): string[] {
  const found = new Set<string>();
  for (const flag of flags ?? []) {
    const keyword = flag.toLowerCase();
    if (keyword.startsWith('\\') || NOT_TAGS.has(keyword)) continue;
    // `$` marks a keyword a standard or a mail app gave a meaning to ($Forwarded, $MDNSent, $Junk); only Thunderbird's tags are tags.
    if (keyword.startsWith('$') && !(keyword in THUNDERBIRD)) continue;
    found.add(keyword);
  }
  return [...found].sort();
}

/** Text in IMAP's modified UTF-7 (RFC 3501 5.1.3): ASCII as it is, anything else as base64 of UTF-16 between & and -. */
function toUtf7(text: string): string {
  return text.replace(/&|[^\x20-\x7e]+/g, (run) => {
    if (run === '&') return '&-';
    const utf16 = Buffer.alloc(run.length * 2);
    for (let i = 0; i < run.length; i++) utf16.writeUInt16BE(run.charCodeAt(i), i * 2);
    return `&${utf16.toString('base64').replace(/=+$/, '').replace(/\//g, ',')}-`;
  });
}

function fromUtf7(text: string): string {
  return text.replace(/&([^-]*)-/g, (_, run: string) => {
    if (!run) return '&';
    const bytes = Buffer.from(run.replace(/,/g, '/'), 'base64');
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.readUInt16BE(i));
    return out;
  });
}

/** The keyword for a tag of this name, as Thunderbird makes it: in lower case, non-ASCII in modified UTF-7, spaces and the like as _. */
export function keywordFor(name: string): string {
  const keyword = toUtf7(name.trim().toLowerCase()).replace(NOT_IN_ATOM, '_').slice(0, 100);
  // A leading $ or \ would read as a flag with a meaning of its own.
  return keyword.replace(/^[$\\]/, '_') || '_';
}

/** The name a keyword found on mail is shown by, until the reader makes it one of their tags: its _ read as spaces again. */
export function nameOf(keyword: string): string {
  return THUNDERBIRD[keyword]?.name ?? fromUtf7(keyword).replace(/_/g, ' ').trim();
}

/** A keyword as given to the API: one a mail server could hold, that is not a system flag. */
export const keywordSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[^\x00-\x20\x7f-\uffff(){%*"\\\]]+$/, 'not a keyword')
  .transform((k) => k.toLowerCase())
  .refine((k) => tagKeywords([k]).length === 1, 'not a tag');

/** A message to tag, with where it is. */
export interface TagTarget {
  id: string;
  account_id: string;
  mailbox_id: string;
  uid: string;
  path: string;
  message_id: string | null;
}

/**
 * Puts tags on messages and takes them off: on the mail server, one command per folder, or here for a folder whose
 * server keeps no keywords. A tag taken off goes from both, wherever it was kept.
 */
export async function applyTags(sql: Sql, pool: SessionPool, rows: TagTarget[], add: string[], remove: string[]): Promise<void> {
  const byFolder = new Map<string, TagTarget[]>();
  for (const row of rows) byFolder.set(row.mailbox_id, [...(byFolder.get(row.mailbox_id) ?? []), row]);
  // A thousand at a time keeps each statement well under Postgres's parameter limit.
  const groups = [...byFolder.values()].flatMap((all) => Array.from({ length: Math.ceil(all.length / 1000) }, (_, i) => all.slice(i * 1000, i * 1000 + 1000)));
  for (const group of groups) {
    const first = group[0]!;
    const ids = group.map((r) => r.id);
    const onServer = await pool.use(first.account_id, (s) => s.setKeywords(first.path, group.map((r) => Number(r.uid)), add, remove));
    await sql.begin(async (tx) => {
      if (onServer) {
        await tx`
          UPDATE emails SET keywords = ARRAY(
            SELECT DISTINCT k COLLATE "C" FROM unnest(keywords || ${add}::text[]) AS k WHERE k <> ALL(${remove}::text[]) ORDER BY 1)
          WHERE id IN ${tx(ids)}`;
      } else if (add.length > 0) {
        const kept = group.flatMap((r) => add.map((keyword) => ({ account_id: r.account_id, message_key: r.message_id ?? r.id, keyword })));
        await tx`INSERT INTO email_tags ${tx(kept)} ON CONFLICT DO NOTHING`;
      }
      if (remove.length > 0) {
        await tx`
          DELETE FROM email_tags WHERE account_id = ${first.account_id} AND keyword IN ${tx(remove)}
            AND message_key IN ${tx(group.map((r) => r.message_id ?? r.id))}`;
      }
    });
  }
}

/** Messages that carry a tag, on the server or here. Written for a message called `e`. */
export const taggedWith = (sql: Sql, keyword: string) => sql`(
  e.keywords @> ARRAY[${keyword}]::text[]
  OR EXISTS (SELECT 1 FROM email_tags t WHERE t.account_id = e.account_id AND t.message_key = coalesce(e.message_id, e.id::text) AND t.keyword = ${keyword}))`;

interface TagRow {
  id: string;
  name: string;
  keyword: string;
  color: string;
}

const toTag = (row: TagRow): Tag => ({ id: row.id, name: row.name, keyword: row.keyword, color: row.color });

const uuid = z.string().uuid();
const tagName = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'cannot contain control characters');
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a hex colour').transform((c) => c.toLowerCase());

/** Colours a new tag is given in turn, when none is chosen: the folders' colours, a step apart so neighbours differ. */
const COLORS = [0, 9, 4, 13, 2, 7, 11, 5].map((i) => FOLDER_COLORS[i]!);

export interface TagDeps {
  sql: Sql;
  pool: SessionPool;
  events: EventHub;
}

export function tagRoutes(app: FastifyInstance, deps: TagDeps): void {
  const { sql, pool, events } = deps;
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };

  const list = async (userId: string) =>
    (await sql<TagRow[]>`SELECT id, name, keyword, color FROM tags WHERE user_id = ${userId} ORDER BY lower(name), id`).map(toTag);

  /** The user's tags; with `found=1`, also the keywords on their mail that are not yet among them. */
  app.get('/api/tags', auth, async (request) => {
    const tags = await list(request.user.id);
    const response: TagsResponse = { tags };
    if ((request.query as { found?: string }).found === '1') {
      const mine = new Set(tags.map((t) => t.keyword));
      const rows = await sql<{ keyword: string }[]>`
        SELECT DISTINCT k.keyword FROM (
          SELECT unnest(e.keywords) AS keyword FROM emails e JOIN accounts a ON a.id = e.account_id
          WHERE ${reaches(sql, request.user.id)} AND e.keywords <> '{}'
          UNION
          SELECT t.keyword FROM email_tags t JOIN accounts a ON a.id = t.account_id WHERE ${reaches(sql, request.user.id)}
        ) k ORDER BY k.keyword LIMIT 200`;
      response.found = rows.filter((r) => !mine.has(r.keyword)).map((r) => ({ keyword: r.keyword, name: nameOf(r.keyword) }));
    }
    return response;
  });

  /** Makes a tag. With `keyword`, it takes up one already on mail, from another mail app or someone sharing the mailbox. */
  app.post('/api/tags', auth, async (request, reply) => {
    const body = parseBody(z.object({ name: tagName, color: color.optional(), keyword: keywordSchema.optional() }), request.body, reply);
    if (!body) return reply;
    const userId = request.user.id;
    // Looked over and kept in one step per person, so that tags made at once cannot pass the limit or take one name.
    const made = await oneAtATime(sql, 'tags', userId, async (tx) => {
      const taken = await tx<{ name: string; keyword: string }[]>`SELECT name, keyword FROM tags WHERE user_id = ${userId}`;
      if (taken.some((t) => t.name.toLowerCase() === body.name.toLowerCase())) return 'name_taken' as const;
      if (taken.length >= 200) return 'full' as const;
      let keyword = body.keyword ?? keywordFor(body.name);
      if (taken.some((t) => t.keyword === keyword)) {
        if (body.keyword) return 'keyword_taken' as const;
        // Two names can make the same keyword ("To do" and "to-do" do not, "A B" and "a_b" do): the later is numbered.
        let n = 2;
        while (taken.some((t) => t.keyword === `${keyword}_${n}`)) n += 1;
        keyword = `${keyword}_${n}`;
      }
      const chosen = body.color ?? THUNDERBIRD[keyword]?.color ?? COLORS[taken.length % COLORS.length]!;
      const [row] = await tx<TagRow[]>`
        INSERT INTO tags (user_id, name, keyword, color) VALUES (${userId}, ${body.name}, ${keyword}, ${chosen})
        RETURNING id, name, keyword, color`;
      return row!;
    });
    if (made === 'name_taken') return fail(reply, 409, 'exists', 'You already have a tag called {name}.', { name: body.name });
    if (made === 'full') return fail(reply, 400, 'too_many', 'You can have 200 tags at most.');
    if (made === 'keyword_taken') return fail(reply, 409, 'exists', 'That keyword is already one of your tags.');
    return { tag: toTag(made) };
  });

  /** Renames a tag or changes its colour. The keyword on the mail stays as it is, as Thunderbird keeps it. */
  app.patch<IdParams>('/api/tags/:id', auth, async (request, reply) => {
    const body = parseBody(
      z.object({ name: tagName.optional(), color: color.optional() }).refine((b) => b.name !== undefined || b.color !== undefined, 'nothing to change'),
      request.body,
      reply,
    );
    if (!body) return reply;
    if (!uuid.safeParse(request.params.id).success) return fail(reply, 404, 'not_found', 'Tag not found.');
    const userId = request.user.id;
    if (body.name) {
      const [clash] = await sql`SELECT 1 FROM tags WHERE user_id = ${userId} AND lower(name) = ${body.name.toLowerCase()} AND id <> ${request.params.id}`;
      if (clash) return fail(reply, 409, 'exists', 'You already have a tag called {name}.', { name: body.name });
    }
    const [row] = await sql<TagRow[]>`
      UPDATE tags SET name = coalesce(${body.name ?? null}, name), color = coalesce(${body.color ?? null}, color)
      WHERE id = ${request.params.id} AND user_id = ${userId}
      RETURNING id, name, keyword, color`;
    if (!row) return fail(reply, 404, 'not_found', 'Tag not found.');
    return { tag: toTag(row) };
  });

  /**
   * Deletes a tag, and takes it off the mail it is on in the mailboxes the user may change. Where they may only
   * read, it stays on the mail for the others who have the mailbox.
   */
  app.delete<IdParams>('/api/tags/:id', auth, async (request, reply) => {
    if (!uuid.safeParse(request.params.id).success) return fail(reply, 404, 'not_found', 'Tag not found.');
    const userId = request.user.id;
    const [tag] = await sql<TagRow[]>`DELETE FROM tags WHERE id = ${request.params.id} AND user_id = ${userId} RETURNING id, name, keyword, color`;
    if (!tag) return fail(reply, 404, 'not_found', 'Tag not found.');
    // Their rules stop putting it on.
    await sql`UPDATE rules SET tags = tags - ${tag.keyword}::text WHERE user_id = ${userId} AND tags ? ${tag.keyword}`;
    const rows = await sql<TagTarget[]>`
      SELECT e.id, e.account_id, e.mailbox_id, e.uid, e.message_id, m.path FROM emails e
      JOIN mailboxes m ON m.id = e.mailbox_id JOIN accounts a ON a.id = e.account_id
      WHERE ${reaches(sql, userId, 'send')} AND ${taggedWith(sql, tag.keyword)}`;
    // A mail server that cannot be reached now keeps the tag on its mail; it shows again only if the tag is made again.
    const byAccount = new Map<string, TagTarget[]>();
    for (const row of rows) byAccount.set(row.account_id, [...(byAccount.get(row.account_id) ?? []), row]);
    await Promise.all([...byAccount.values()].map((group) => applyTags(sql, pool, group, [], [tag.keyword]).catch(() => {})));
    for (const accountId of byAccount.keys()) events.publish(userId, { type: 'synced', accountId });
    return reply.code(204).send();
  });
}
