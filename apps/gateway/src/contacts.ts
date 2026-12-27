import { hiddenContactFields, type AddressBook, type Contact, type ContactField, type User } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, parseBody, requireUser } from './auth.js';
import type { Sql } from './db.js';
import { say } from './said.js';
import { oneAtATime } from './limits.js';

/** A picture small enough to keep in the database: JPEG, PNG or WebP, about 256 KB at most. */
const PHOTO = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;
const MAX_PHOTO_CHARS = 350_000;
export const validPhoto = (value: string) => value.length <= MAX_PHOTO_CHARS && PHOTO.test(value);

export const contactBody = z.object({
  name: z.string().trim().max(200).default(''),
  email: z.string().trim().toLowerCase().email().max(254),
  phone: z.string().trim().max(60).default(''),
  company: z.string().trim().max(200).default(''),
  notes: z.string().trim().max(4000).default(''),
  jobTitle: z.string().trim().max(200).default(''),
  address: z.string().trim().max(500).default(''),
  website: z.string().trim().max(300).default(''),
  birthday: z.string().refine((v) => v === '' || /^\d{4}-\d{2}-\d{2}$/.test(v), say('Give the birthday as a date.')).default(''),
  moreEmails: z.array(z.string().trim().toLowerCase().email().max(254)).max(10).default([]),
  morePhones: z.array(z.string().trim().min(1).max(60)).max(10).default([]),
  emailLabels: z.array(z.string().trim().toLowerCase().max(30)).max(11).default([]),
  phoneLabels: z.array(z.string().trim().toLowerCase().max(30)).max(11).default([]),
  /** Absent leaves the picture as it is; null removes it. */
  photo: z.string().refine(validPhoto, say('The picture must be a JPEG, PNG or WebP of 250 KB or less.')).nullable().optional(),
});
export const MAX_CONTACTS = 5000;

/** A contact's further addresses with the main one and repeats taken out. */
export const others = (contact: { email: string; moreEmails: string[] }) => [...new Set(contact.moreEmails)].filter((address) => address !== contact.email);

/** The labels for a contact's addresses, kept in step with `others`: a repeat that was taken out takes its label with it. */
export function emailLabelsOf(contact: { email: string; moreEmails: string[]; emailLabels?: string[] | undefined }): string[] {
  const labels = contact.emailLabels ?? [];
  const kept = others(contact);
  const result = [labels[0] ?? '', ...kept.map((address) => labels[contact.moreEmails.indexOf(address) + 1] ?? '')];
  // Nothing at all is kept when there is no label to keep.
  return result.some(Boolean) ? result : [];
}

export const phoneLabelsOf = (contact: { phoneLabels?: string[] | undefined; morePhones: string[] }) => {
  const labels = (contact.phoneLabels ?? []).slice(0, contact.morePhones.length + 1);
  return labels.some(Boolean) ? labels : [];
};

export interface ContactRow {
  id: string;
  name: string;
  email: string;
  phone: string;
  company: string;
  notes: string;
  job_title: string;
  address: string;
  website: string;
  birthday: string;
  more_emails: string[];
  more_phones: string[];
  email_labels: string[];
  phone_labels: string[];
  book_id: string | null;
  /** Set for a contact kept in step with an address book elsewhere. */
  source_id?: string | null;
  uid?: string | null;
  dav_name?: string | null;
  updated_at: Date;
  /** Present on rows read whole; the list reads `has_photo` instead, to leave the pictures in the database. */
  photo?: string | null;
  has_photo?: boolean;
}

export const toContact = (row: ContactRow): Contact => ({
  id: row.id,
  name: row.name,
  email: row.email,
  phone: row.phone,
  company: row.company,
  notes: row.notes,
  jobTitle: row.job_title,
  address: row.address,
  website: row.website,
  birthday: row.birthday,
  moreEmails: row.more_emails,
  morePhones: row.more_phones,
  ...(row.email_labels?.length ? { emailLabels: row.email_labels } : {}),
  ...(row.phone_labels?.length ? { phoneLabels: row.phone_labels } : {}),
  // The time of the last change is in the address, so a browser can keep a picture until it is replaced.
  ...((row.has_photo ?? row.photo != null) ? { photoUrl: `/api/contacts/${row.id}/photo?v=${row.updated_at.getTime()}` } : {}),
  ...(row.book_id ? { bookId: row.book_id } : {}),
  ...(row.source_id ? { sourceId: row.source_id } : {}),
});

/**
 * A contact as someone may see it. In a shared address book, the details their role does not show are
 * left out before the contact leaves the server; a person's own contacts are theirs in full.
 */
export function seenBy(contact: Contact, hidden: ReadonlySet<ContactField>): Contact {
  if (!contact.bookId || hidden.size === 0) return contact;
  const { photoUrl, ...rest } = contact;
  return {
    ...rest,
    ...(hidden.has('phone') ? { phone: '', morePhones: [], phoneLabels: [] } : {}),
    ...(hidden.has('company') ? { company: '' } : {}),
    ...(hidden.has('jobTitle') ? { jobTitle: '' } : {}),
    ...(hidden.has('website') ? { website: '' } : {}),
    ...(hidden.has('address') ? { address: '' } : {}),
    ...(hidden.has('birthday') ? { birthday: '' } : {}),
    ...(hidden.has('notes') ? { notes: '' } : {}),
    ...(photoUrl && !hidden.has('photo') ? { photoUrl } : {}),
  };
}

type CardFields = z.input<typeof contactBody>;

const unescapeCard = (value: string) => value.replace(/\\([n,;\\])/gi, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c)).trim();
const escapeCard = (value: string) => value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');

/** A card's picture as a data: address, when it is embedded in the file, of a kind we keep, and small enough. */
function cardPhoto(value: string, params: string): string | undefined {
  let photo: string | undefined;
  if (/^data:image\//i.test(value)) photo = value.replace(/^data:image\/jpg/i, 'data:image/jpeg');
  else if (/ENCODING=(b|base64)/i.test(params) || /^(\/9j\/|iVBOR|UklGR)/.test(value)) {
    const data = value.replace(/\s+/g, '');
    const kind = data.startsWith('/9j/') ? 'jpeg' : data.startsWith('iVBOR') ? 'png' : data.startsWith('UklGR') ? 'webp' : undefined;
    if (kind) photo = `data:image/${kind};base64,${data}`;
  }
  return photo && validPhoto(photo) ? photo : undefined;
}

/** `1990-01-15`, `19900115` or a full timestamp, as YYYY-MM-DD. A birthday without a year is left out. */
function cardBirthday(value: string): string {
  const match = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(value.trim());
  return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
}

/** What a card's TYPE says an address or number is, as one of Dakiya's labels: TYPE=work, type=CELL,voice, or bare WORK. */
function cardLabel(params: string[]): string {
  const types = params.flatMap((p) => (p.includes('=') ? (/^type=/i.test(p) ? p.slice(5).split(',') : []) : [p])).map((t) => t.replace(/"/g, '').toLowerCase());
  if (types.some((t) => t === 'cell' || t === 'mobile' || t === 'iphone')) return 'mobile';
  if (types.includes('work')) return 'work';
  if (types.includes('home')) return 'home';
  if (types.includes('other')) return 'other';
  return '';
}

/** The TYPE a label is written with in a card, for those other address books know. */
const CARD_TYPES: Record<string, string> = { home: 'HOME', work: 'WORK', mobile: 'CELL', other: 'OTHER' };
const typed = (label: string | undefined) => (label && CARD_TYPES[label] ? `;TYPE=${CARD_TYPES[label]}` : '');

/**
 * The contacts in a vCard file, as other address books export them. Cards without an email address are left
 * out, unless `withoutEmail` asks for them (a phone syncing its whole address book); they then have none.
 */
export function parseVcards(text: string, opts: { withoutEmail?: boolean } = {}): (CardFields & { uid?: string })[] {
  // Long lines are folded onto continuation lines that start with a space.
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const cards: (CardFields & { uid?: string })[] = [];
  let card: Record<string, string> | undefined;
  // Every email address and phone number of the card being read, in the order given, each with what it is.
  let emails: string[] = [];
  let phones: string[] = [];
  let emailTypes: string[] = [];
  let phoneTypes: string[] = [];
  for (const line of lines) {
    if (/^BEGIN:VCARD$/i.test(line.trim())) {
      card = {};
      emails = [];
      phones = [];
      emailTypes = [];
      phoneTypes = [];
    }
    else if (/^END:VCARD$/i.test(line.trim())) {
      if (card && (card.email || (opts.withoutEmail && (card.fn || card.n || phones.length)))) {
        card.email ??= '';
        // "N" is family;given;…  It stands in when the card has no formatted name.
        const fromParts = (card.n ?? '').split(';').slice(0, 2).reverse().map(unescapeCard).filter(Boolean).join(' ');
        const photo = card.photo ? cardPhoto(card.photo, card['photo params'] ?? '') : undefined;
        const [phone = '', ...morePhones] = phones;
        const restEmails = emails.slice(1).map((e) => e.toLowerCase());
        const moreEmails = [...new Set(restEmails)].filter((e) => e !== card!.email!.toLowerCase()).slice(0, 10);
        cards.push({
          // Each further address with the label it was first written with.
          emailLabels: [emailTypes[0] ?? '', ...moreEmails.map((address) => emailTypes[restEmails.indexOf(address) + 1] ?? '')],
          phoneLabels: phoneTypes.slice(0, 11),
          name: unescapeCard(card.fn ?? '') || fromParts,
          email: card.email,
          phone,
          // The main address is not repeated, and one address is kept once.
          moreEmails,
          morePhones: morePhones.slice(0, 10),
          company: unescapeCard((card.org ?? '').split(/(?<!\\);/)[0] ?? ''),
          notes: unescapeCard(card.note ?? ''),
          jobTitle: unescapeCard(card.title ?? ''),
          // "ADR" is box;extended;street;city;region;postcode;country.
          address: (card.adr ?? '').split(/(?<!\\);/).map(unescapeCard).filter(Boolean).join(', '),
          website: unescapeCard(card.url ?? ''),
          birthday: cardBirthday(card.bday ?? ''),
          ...(photo ? { photo } : {}),
          ...(card.uid ? { uid: card.uid.slice(0, 300) } : {}),
        });
      }
      card = undefined;
    } else if (card) {
      const colon = line.indexOf(':');
      if (colon < 1) continue;
      // "item1.EMAIL;TYPE=work" → "email". The first of each kind is kept.
      const [name, ...params] = line.slice(0, colon).split(';');
      const key = name!.split('.').pop()!.toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (key === 'email' && value) {
        emails.push(value);
        emailTypes.push(cardLabel(params));
      }
      if (key === 'tel' && value) {
        phones.push(unescapeCard(value).slice(0, 60));
        phoneTypes.push(cardLabel(params));
      }
      if (key in card) continue;
      card[key] = key === 'n' || key === 'adr' ? line.slice(colon + 1) : line.slice(colon + 1).trim();
      if (key === 'photo') card['photo params'] = params.join(';');
    }
  }
  return cards;
}

/** Lines longer than 75 characters continue on the next line after a space, as the format asks. */
const fold = (line: string) => line.replace(/(.{75})(?=.)/g, '$1\r\n ');

export function toVcards(contacts: (Contact & { photo?: string | null; uid?: string | null | undefined })[]): string {
  return contacts
    .map((c) => {
      const photo = c.photo ? /^data:image\/(\w+);base64,(.+)$/.exec(c.photo) : null;
      return [
        'BEGIN:VCARD',
        'VERSION:3.0',
        ...(c.uid ? [`UID:${escapeCard(c.uid)}`] : []),
        `FN:${escapeCard(c.name || c.email || c.phone)}`,
        ...(c.email ? [`EMAIL${typed(c.emailLabels?.[0])}:${c.email}`] : []),
        ...c.moreEmails.map((email, i) => `EMAIL${typed(c.emailLabels?.[i + 1])}:${email}`),
        ...[c.phone, ...c.morePhones].flatMap((phone, i) => (phone ? [`TEL${typed(c.phoneLabels?.[i])}:${escapeCard(phone)}`] : [])),
        ...(c.company ? [`ORG:${escapeCard(c.company)}`] : []),
        ...(c.jobTitle ? [`TITLE:${escapeCard(c.jobTitle)}`] : []),
        ...(c.address ? [`ADR:;;${escapeCard(c.address)};;;;`] : []),
        ...(c.website ? [`URL:${escapeCard(c.website)}`] : []),
        ...(c.birthday ? [`BDAY:${c.birthday}`] : []),
        ...(c.notes ? [`NOTE:${escapeCard(c.notes)}`] : []),
        ...(photo ? [`PHOTO;ENCODING=b;TYPE=${photo[1]!.toUpperCase()}:${photo[2]}`] : []),
        'END:VCARD',
      ]
        .map(fold)
        .join('\r\n');
    })
    .join('\r\n');
}

/**
 * Address books: each user's own, and the shared ones they have been given.
 * Within one book there is one entry per email address.
 */
export function contactRoutes(app: FastifyInstance, { sql, onSyncedChange }: { sql: Sql; /** Told when a contact kept in step elsewhere changes here, so it goes there soon. */ onSyncedChange?: (userId: string) => void }): void {
  const auth = { onRequest: requireUser(sql) };
  type IdParams = { Params: { id: string } };
  const validId = (id: string) => z.string().uuid().safeParse(id).success;
  const taken = (reply: Parameters<typeof fail>[0]) => fail(reply, 409, 'exists', 'There is already a contact with that email address here.');
  const isDuplicate = (err: unknown) => (err as { code?: string }).code === '23505';
  const notFound = (reply: Parameters<typeof fail>[0]) => fail(reply, 404, 'not_found', 'Contact not found.');

  /** For a query on `contacts c`: the user's own, or in a shared book they have at this level. */
  const reaches = (userId: string, level: 'view' | 'edit' = 'view') => sql`(
    c.user_id = ${userId}
    OR c.book_id IN (SELECT book_id FROM address_book_access WHERE user_id = ${userId} ${level === 'edit' ? sql`AND level = 'edit'` : sql``}))`;
  const all = (userId: string, withPhotos = false) => sql<ContactRow[]>`
    SELECT c.id, c.name, c.email, c.phone, c.company, c.notes, c.job_title, c.address, c.website, c.birthday, c.more_emails, c.more_phones, c.email_labels, c.phone_labels, c.book_id, c.source_id, c.updated_at,
      (c.photo IS NOT NULL) AS has_photo ${withPhotos ? sql`, c.photo` : sql``}
    FROM contacts c WHERE ${reaches(userId)} ORDER BY lower(coalesce(nullif(c.name, ''), c.email)), c.email LIMIT 20000`;
  const books = (userId: string) => sql<AddressBook[]>`
    SELECT b.id, b.name, x.level AS access FROM address_books b JOIN address_book_access x ON x.book_id = b.id
    WHERE x.user_id = ${userId} ORDER BY lower(b.name)`;
  /** Where a new contact goes: the named shared book if the user may add to it, else their own. `false` when the book is not theirs to add to. */
  async function home(userId: string, bookId: string | undefined): Promise<{ user_id: string | null; book_id: string | null } | false> {
    if (bookId === undefined) return { user_id: userId, book_id: null };
    const [book] = await sql`SELECT 1 FROM address_book_access WHERE book_id = ${bookId} AND user_id = ${userId} AND level = 'edit'`;
    return book ? { user_id: null, book_id: bookId } : false;
  }
  const bookId = z.string().uuid().optional();
  const hiddenFrom = (user: User) => hiddenContactFields(user.permissions);

  /** Where the person's new contacts go when no address book is named: one kept in step, a shared book, or their own. */
  const defaultPlace = async (userId: string) => {
    const [row] = await sql<{ source_id: string | null; book_id: string | null }[]>`
      SELECT u.default_contact_source_id AS source_id,
        (SELECT x.book_id FROM address_book_access x WHERE x.book_id = u.default_address_book_id AND x.user_id = u.id AND x.level = 'edit') AS book_id
      FROM users u WHERE u.id = ${userId}`;
    return { ...(row?.source_id ? { sourceId: row.source_id } : {}), ...(row?.book_id ? { bookId: row.book_id } : {}) };
  };

  app.get('/api/contacts', auth, async (request) => ({
    contacts: (await all(request.user.id)).map((row) => seenBy(toContact(row), hiddenFrom(request.user))),
    books: await books(request.user.id),
    defaultPlace: await defaultPlace(request.user.id),
  }));

  /** Chooses where new contacts go when no address book is named. Neither given: the person's own, in Dakiya only. */
  app.put('/api/contacts/default', auth, async (request, reply) => {
    const body = parseBody(z.object({ sourceId: z.string().uuid().optional(), bookId: z.string().uuid().optional() }), request.body, reply);
    if (!body) return reply;
    if (body.sourceId && body.bookId) return fail(reply, 400, 'invalid_request', 'Choose one address book.');
    if (body.sourceId && !(await sql`SELECT 1 FROM contact_sources WHERE id = ${body.sourceId} AND user_id = ${request.user.id}`).length) {
      return fail(reply, 404, 'not_found', 'Address book not found among those you keep in step.');
    }
    if (body.bookId && !(await home(request.user.id, body.bookId))) return fail(reply, 404, 'not_found', 'Address book not found among those you can add to.');
    await sql`UPDATE users SET default_contact_source_id = ${body.sourceId ?? null}, default_address_book_id = ${body.bookId ?? null} WHERE id = ${request.user.id}`;
    return { defaultPlace: await defaultPlace(request.user.id) };
  });

  app.post('/api/contacts', auth, async (request, reply) => {
    const parsed = parseBody(contactBody.extend({ bookId, sourceId: z.string().uuid().optional(), local: z.boolean().optional() }), request.body, reply);
    if (!parsed) return reply;
    // No address book named (adding a sender from a message, say): the person's chosen default.
    const body = parsed.bookId || parsed.sourceId || parsed.local ? parsed : { ...parsed, ...(await defaultPlace(request.user.id)) };
    const where = await home(request.user.id, body.bookId);
    if (!where) return fail(reply, 404, 'not_found', 'Address book not found among those you can add to.');
    // Made in an address book kept in step elsewhere: it goes there at the next sync, which comes soon.
    const [source] = body.sourceId && !body.bookId
      ? await sql<{ id: string; book: string | null }[]>`SELECT id, books -> 0 ->> 'href' AS book FROM contact_sources WHERE id = ${body.sourceId} AND user_id = ${request.user.id}`
      : [];
    if (body.sourceId && !source?.book) return fail(reply, 404, 'not_found', 'Address book not found among those you keep in step.');
    // In a shared book, a detail the role does not show cannot be set either: it would be written blind.
    const hidden = where.book_id ? hiddenFrom(request.user) : new Set<ContactField>();
    const kept = <T>(field: ContactField, value: T, empty: T): T => (hidden.has(field) ? empty : value);
    try {
      // Counted and kept in one step per book (a shared one is filled by several people), so that contacts added at
      // once cannot pass the limit.
      const row = await oneAtATime(sql, 'contacts', where.book_id ?? where.user_id ?? '', async (tx) => {
        const [total] = await tx<{ count: number }[]>`
          SELECT count(*)::int AS count FROM contacts WHERE user_id IS NOT DISTINCT FROM ${where.user_id} AND book_id IS NOT DISTINCT FROM ${where.book_id}`;
        if ((total?.count ?? 0) >= MAX_CONTACTS) return undefined;
        const [made] = await tx<ContactRow[]>`
          INSERT INTO contacts (user_id, book_id, name, email, phone, company, notes, job_title, address, website, birthday, more_emails, more_phones, email_labels, phone_labels, photo,
            source_id, remote_book, dirty)
          VALUES (${where.user_id}, ${where.book_id}, ${body.name}, ${body.email}, ${kept('phone', body.phone, '')}, ${kept('company', body.company, '')}, ${kept('notes', body.notes, '')},
            ${kept('jobTitle', body.jobTitle, '')}, ${kept('address', body.address, '')}, ${kept('website', body.website, '')}, ${kept('birthday', body.birthday, '')},
            ${tx.json(others(body))}, ${tx.json(kept('phone', body.morePhones, []))}, ${tx.json(emailLabelsOf(body))}, ${tx.json(kept('phone', phoneLabelsOf(body), []))},
            ${kept('photo', body.photo ?? null, null)}, ${source?.id ?? null}, ${source?.book ?? null}, ${Boolean(source)}) RETURNING *`;
        return made;
      });
      if (!row) return fail(reply, 400, 'limit_reached', 'An address book holds 5,000 contacts at most.');
      if (source) onSyncedChange?.(request.user.id);
      return await reply.code(201).send({ contact: seenBy(toContact(row), hidden) });
    } catch (err) {
      if (isDuplicate(err)) return taken(reply);
      throw err;
    }
  });

  app.put<IdParams>('/api/contacts/:id', auth, async (request, reply) => {
    const body = parseBody(contactBody, request.body, reply);
    if (!body) return reply;
    if (!validId(request.params.id)) return notFound(reply);
    // In a shared book, a detail the role does not show stays as it is: the form never held it, so saving must not empty it.
    const hidden = hiddenFrom(request.user);
    const unless = (field: ContactField, column: string, value: Parameters<typeof sql>[1]) =>
      hidden.has(field) ? sql`CASE WHEN c.book_id IS NULL THEN ${value} ELSE c.${sql(column)} END` : sql`${value}`;
    try {
      const [row] = await sql<ContactRow[]>`
        UPDATE contacts c SET name = ${body.name}, email = ${body.email}, phone = ${unless('phone', 'phone', body.phone)}, company = ${unless('company', 'company', body.company)},
          notes = ${unless('notes', 'notes', body.notes)}, job_title = ${unless('jobTitle', 'job_title', body.jobTitle)}, address = ${unless('address', 'address', body.address)},
          website = ${unless('website', 'website', body.website)}, birthday = ${unless('birthday', 'birthday', body.birthday)},
          more_emails = ${sql.json(others(body))}, more_phones = ${unless('phone', 'more_phones', sql.json(body.morePhones))},
          email_labels = ${sql.json(emailLabelsOf(body))}, phone_labels = ${unless('phone', 'phone_labels', sql.json(phoneLabelsOf(body)))},
          photo = ${body.photo === undefined ? sql`c.photo` : unless('photo', 'photo', body.photo)}, updated_at = now()
        WHERE c.id = ${request.params.id} AND ${reaches(request.user.id, 'edit')} RETURNING c.*`;
      if (!row) return await notFound(reply);
      if (row.source_id) onSyncedChange?.(request.user.id);
      return { contact: seenBy(toContact(row), hidden) };
    } catch (err) {
      if (isDuplicate(err)) return taken(reply);
      throw err;
    }
  });

  app.delete<IdParams>('/api/contacts/:id', auth, async (request, reply) => {
    if (validId(request.params.id)) {
      const [gone] = await sql<{ source_id: string | null }[]>`DELETE FROM contacts c WHERE c.id = ${request.params.id} AND ${reaches(request.user.id, 'edit')} RETURNING c.source_id`;
      if (gone?.source_id) onSyncedChange?.(request.user.id);
    }
    return reply.code(204).send();
  });

  /** A contact's picture. Its address changes whenever the contact does, so browsers may keep it. */
  app.get<IdParams>('/api/contacts/:id/photo', auth, async (request, reply) => {
    const [row] = validId(request.params.id)
      ? await sql<{ photo: string | null }[]>`
          SELECT c.photo FROM contacts c WHERE c.id = ${request.params.id} AND ${reaches(request.user.id)}
            ${hiddenFrom(request.user).has('photo') ? sql`AND c.book_id IS NULL` : sql``}`
      : [];
    const match = row?.photo ? /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(row.photo) : null;
    if (!match) return notFound(reply);
    return reply
      .header('content-type', match[1]!)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=31536000, immutable')
      .send(Buffer.from(match[2]!, 'base64'));
  });

  /** Adds the contacts of a vCard file, to the user's own or to a shared book. Someone already there is left as they are. */
  app.post('/api/contacts/import', { ...auth, bodyLimit: 5 * 1024 * 1024 }, async (request, reply) => {
    const body = parseBody(z.object({ vcard: z.string().max(5 * 1024 * 1024), bookId }), request.body, reply);
    if (!body) return reply;
    const where = await home(request.user.id, body.bookId);
    if (!where) return fail(reply, 404, 'not_found', 'Address book not found among those you can add to.');
    const cards = parseVcards(body.vcard).flatMap((card) => {
      const parsed = contactBody.safeParse(card);
      return parsed.success ? [parsed.data] : [];
    });
    const [total] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM contacts WHERE user_id IS NOT DISTINCT FROM ${where.user_id} AND book_id IS NOT DISTINCT FROM ${where.book_id}`;
    const room = Math.max(0, MAX_CONTACTS - (total?.count ?? 0));
    let added = 0;
    for (const card of cards.slice(0, room)) {
      const inserted = await sql`
        INSERT INTO contacts (user_id, book_id, name, email, phone, company, notes, job_title, address, website, birthday, more_emails, more_phones, email_labels, phone_labels, photo)
        VALUES (${where.user_id}, ${where.book_id}, ${card.name}, ${card.email}, ${card.phone}, ${card.company}, ${card.notes},
          ${card.jobTitle}, ${card.address}, ${card.website}, ${card.birthday}, ${sql.json(others(card))}, ${sql.json(card.morePhones)},
          ${sql.json(emailLabelsOf(card))}, ${sql.json(phoneLabelsOf(card))}, ${card.photo ?? null})
        ON CONFLICT DO NOTHING RETURNING id`;
      added += inserted.length;
    }
    return { added, skipped: cards.length - added };
  });

  /** The user's own contacts as a vCard file, or with `bookId` those of a shared book they have. */
  app.get('/api/contacts/export', auth, async (request, reply) => {
    const query = z.object({ bookId }).safeParse(request.query);
    const wanted = query.success ? query.data.bookId : undefined;
    const hidden = hiddenFrom(request.user);
    const contacts = (await all(request.user.id, true))
      .map((row) => ({ ...seenBy(toContact(row), hidden), photo: row.book_id && hidden.has('photo') ? null : (row.photo ?? null) }))
      .filter((c) => c.bookId === wanted);
    return reply
      .header('content-type', 'text/vcard; charset=utf-8')
      .header('content-disposition', 'attachment; filename="dakiya-contacts.vcf"')
      .send(toVcards(contacts));
  });
}
