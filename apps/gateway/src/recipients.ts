import type { RecipientSuggestion } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from './auth.js';
import type { Sql } from './db.js';
import { likePattern } from './mail/search.js';
import { reaches } from './access.js';
import { pictureLinks } from './mail/sender-links.js';

const query = z.object({ q: z.string().trim().max(100).default('') });

/** How much more a person you have written to counts than one who has only written to you. */
const SENT_WEIGHT = 5;
const MAX_SUGGESTIONS = 8;

/**
 * Suggests addresses while a recipient is being typed. There is no address
 * book: suggestions come from the user's own mail, people they have written to
 * first, then people who have written to them.
 */
export function recipientRoutes(app: FastifyInstance, { sql }: { sql: Sql }): void {
  const auth = { onRequest: requireUser(sql) };

  /** People with their pictures as the message list would show them: their contact photo and the pictures of their domain, in the reader's order. */
  async function withPictures(userId: string, people: { address: string; name: string | null; photo: string | null }[]): Promise<RecipientSuggestion[]> {
    const { links, ranked } = await pictureLinks(sql, userId, people.map((p) => ({ address: p.address, domain: p.address.split('@')[1] })));
    return people.map((r, i) => {
      const found = [...(links[i] ?? []), ...(r.photo && ranked.includes('contact') ? [{ source: 'contact' as const, url: r.photo }] : [])];
      const pictures = found.sort((a, b) => ranked.indexOf(a.source) - ranked.indexOf(b.source)).map((l) => l.url);
      return { address: r.address, ...(r.name ? { name: r.name } : {}), ...(pictures.length ? { pictures } : {}) };
    });
  }

  /** A contact's photo, as a link, for a query that calls the contact `c`. */
  const photoOf = sql`CASE WHEN c.photo IS NOT NULL THEN '/api/contacts/' || c.id || '/photo?v=' || floor(extract(epoch FROM c.updated_at) * 1000)::bigint END`;

  /**
   * The people the reader writes to most these last months, for searching before anything is typed: by how many
   * messages went to them, the most recent first among equals.
   */
  app.get('/api/recipients/frequent', auth, async (request) => {
    const userId = request.user.id;
    const rows = await sql<{ address: string; name: string | null; photo: string | null }[]>`
      SELECT f.address, nullif(coalesce(nullif(c.name, ''), f.name), f.address) AS name, ${photoOf} AS photo
      FROM (
        SELECT lower(p->>'address') AS address,
          (array_agg(nullif(p->>'name', '') ORDER BY e.received_at DESC) FILTER (WHERE nullif(p->>'name', '') IS NOT NULL))[1] AS name,
          count(*) AS n, max(e.received_at) AS last
        FROM emails e
        JOIN accounts a ON a.id = e.account_id
        JOIN mailboxes m ON m.id = e.mailbox_id
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.to_addrs) = 'array' THEN e.to_addrs ELSE '[]'::jsonb END) AS p
        WHERE ${reaches(sql, userId)} AND m.role = 'sent' AND e.received_at > now() - interval '180 days' AND p->>'address' LIKE '%@%'
          -- Not the reader's own addresses, in any of their mailboxes: what they send themselves is not someone to look for.
          AND lower(p->>'address') NOT IN (
            SELECT lower(x.address) FROM account_access xa JOIN accounts x ON x.id = xa.account_id WHERE xa.user_id = ${userId}
            UNION SELECT lower(i.address) FROM account_access xa JOIN identities i ON i.account_id = xa.account_id WHERE xa.user_id = ${userId}
            UNION SELECT lower(u.email) FROM users u WHERE u.id = ${userId})
        GROUP BY 1
      ) f
      LEFT JOIN LATERAL (
        SELECT c.* FROM contacts c
        WHERE (c.user_id = ${userId} OR c.book_id IN (SELECT book_id FROM address_book_access WHERE user_id = ${userId}))
          AND (lower(c.email) = f.address OR c.more_emails ? f.address)
        LIMIT 1
      ) c ON true
      ORDER BY f.n DESC, f.last DESC LIMIT ${MAX_SUGGESTIONS}`;
    return { recipients: await withPictures(userId, rows) };
  });

  app.get('/api/recipients', auth, async (request) => {
    const parsed = query.safeParse(request.query);
    const term = parsed.success ? parsed.data.q : '';
    if (!term) return { recipients: [] };
    const pattern = likePattern(term);

    const rows = await sql<{ address: string; name: string | null }[]>`
      SELECT lower(p->>'address') AS address,
        -- The name most recently seen with the address.
        (array_agg(nullif(p->>'name', '') ORDER BY e.received_at DESC) FILTER (WHERE nullif(p->>'name', '') IS NOT NULL))[1] AS name
      FROM emails e
      JOIN accounts a ON a.id = e.account_id
      JOIN mailboxes m ON m.id = e.mailbox_id
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN m.role = 'sent' THEN e.to_addrs ELSE e.from_addrs END) AS p
      WHERE ${reaches(sql, request.user.id)}
        -- Junk and deleted mail must not put strangers in the list, and drafts are not real correspondence.
        AND m.role IS DISTINCT FROM 'junk' AND m.role IS DISTINCT FROM 'trash' AND m.role IS DISTINCT FROM 'drafts' AND NOT m.in_trash
        AND p->>'address' LIKE '%@%'
        AND (p->>'address' ILIKE ${pattern} OR p->>'name' ILIKE ${pattern})
        -- Addresses nobody reads are not worth suggesting unless the user wrote to them.
        AND (m.role = 'sent' OR p->>'address' !~* '^(no-?reply|do-?not-?reply|bounces?|mailer-daemon)')
      GROUP BY 1
      ORDER BY
        -- Something that starts with what was typed beats a match in the middle.
        bool_or(p->>'address' ILIKE ${term.replace(/[\\%_]/g, (ch) => `\\${ch}`) + '%'} OR p->>'name' ILIKE ${term.replace(/[\\%_]/g, (ch) => `\\${ch}`) + '%'}) DESC,
        sum(CASE WHEN m.role = 'sent' THEN ${SENT_WEIGHT} ELSE 1 END) DESC,
        max(e.received_at) DESC,
        1
      LIMIT ${MAX_SUGGESTIONS}`;

    // People in the address book come first, then people found in the mail.
    const contacts = await sql<{ address: string; name: string | null; photo: string | null }[]>`
      SELECT a.address, nullif(c.name, '') AS name, ${photoOf} AS photo
      FROM contacts c
      -- Each of a contact's addresses is its own suggestion, the main one first.
      CROSS JOIN LATERAL (
        SELECT c.email AS address, 0 AS place
        UNION ALL SELECT value, ordinality::int FROM jsonb_array_elements_text(c.more_emails) WITH ORDINALITY
      ) a
      WHERE (c.user_id = ${request.user.id} OR c.book_id IN (SELECT book_id FROM address_book_access WHERE user_id = ${request.user.id}))
        AND (a.address ILIKE ${pattern} OR c.name ILIKE ${pattern})
      ORDER BY lower(coalesce(nullif(c.name, ''), c.email)), a.place LIMIT ${MAX_SUGGESTIONS}`;
    // Groups whose name fits come first: choosing one writes in everyone in it.
    const groups = await sql<{ name: string; addresses: string[] }[]>`
      SELECT g.name, array_agg(c.email ORDER BY lower(coalesce(nullif(c.name, ''), c.email))) AS addresses
      FROM contact_groups g JOIN contact_group_members m ON m.group_id = g.id JOIN contacts c ON c.id = m.contact_id
      WHERE g.user_id = ${request.user.id} AND g.name ILIKE ${pattern} AND c.email <> ''
        AND (c.user_id = ${request.user.id} OR c.book_id IN (SELECT book_id FROM address_book_access WHERE user_id = ${request.user.id}))
      GROUP BY g.id, g.name ORDER BY lower(g.name) LIMIT 3`;
    const seen = new Set<string>();
    const people = [...contacts, ...rows.map((r) => ({ ...r, photo: null }))]
      .filter((r) => !seen.has(r.address.toLowerCase()) && seen.add(r.address.toLowerCase()))
      .slice(0, MAX_SUGGESTIONS);
    const recipients: RecipientSuggestion[] = [
      ...groups.map((g) => ({ address: g.addresses.join(', '), name: g.name, group: g.addresses.length })),
      ...(await withPictures(request.user.id, people)),
    ];
    return { recipients };
  });
}
