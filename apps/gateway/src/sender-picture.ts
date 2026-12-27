import type { SenderPictureSource } from '@dakiya/shared';
import { gravatarHash, simpleIcon } from './mail/sender-sources.js';
import { hiddenContactFields } from '@dakiya/shared';
import { runApart } from './mail/apart.js';
import { reaches } from './access.js';
import { loadUser } from './auth.js';
import type { Sql } from './db.js';
import { organizational } from './mail/bimi.js';

export interface Picture {
  type: string;
  bytes: Buffer;
}

/** Notification icons are drawn this many pixels across; phones and browsers shrink them from there. */
const SIZE = 192;
/** Each `<use>` can hold others, so what is drawn grows with a power of how many there are. */
const MAX_REUSES = 12;

/** A BIMI logo drawn as a PNG, on white as such logos are meant to be shown. Notifications take no SVG. */
export async function drawLogo(svg: string, size = SIZE): Promise<Buffer | undefined> {
  // Drawn in a process of its own, as a small drawing can be made to take hours or all the memory there is. One that
  // repeats itself many times over is not begun, nor one far from square (a logo is square), which at this width would
  // be endlessly tall.
  if ((svg.match(/<(?:\w+:)?use\b/gi)?.length ?? 0) > MAX_REUSES) return undefined;
  const drawn = await runApart(
    '@resvg/resvg-js',
    `const drawing = new (lib.Resvg ?? lib.default.Resvg)(input.toString('utf8'), { fitTo: { mode: 'width', value: ${size} }, background: 'white', font: { loadSystemFonts: false } });
    const ratio = drawing.width / drawing.height;
    return ratio >= 0.25 && ratio <= 4 ? drawing.render().asPng() : '';`,
    Buffer.from(svg),
    { timeoutMs: 5_000, memoryMb: 256 },
  );
  return drawn?.length ? drawn : undefined;
}

/**
 * The picture a notification about this message shows for its sender: their photo in the person's contacts and
 * their brand's logo (BIMI, only for mail that proved who sent it), in the order the person chose under Sender
 * pictures, the logo only while brand logos are on. The same choice the mail list makes. Undefined leaves Dakiya's own.
 */
export async function senderPicture(sql: Sql, userId: string, emailId: string): Promise<Picture | undefined> {
  const user = await loadUser(sql, userId);
  if (!user) return undefined;
  const [email] = await sql<{ from_addrs: { address?: string }[]; verified_domain: string | null }[]>`
    SELECT e.from_addrs, e.verified_domain FROM emails e JOIN accounts a ON a.id = e.account_id
    WHERE e.id = ${emailId} AND ${reaches(sql, userId)}`;
  if (!email) return undefined;
  const address = email.from_addrs[0]?.address?.toLowerCase();

  const photo = async (): Promise<Picture | undefined> => {
    if (!address) return undefined;
    // Photos in shared address books stay hidden from a role that may not see them, as in Contacts.
    const ownOnly = hiddenContactFields(user.permissions).has('photo');
    const [row] = await sql<{ photo: string }[]>`
      SELECT c.photo FROM contacts c
      WHERE c.photo IS NOT NULL AND (lower(c.email) = ${address} OR c.more_emails ? ${address})
        AND (c.user_id = ${userId} ${ownOnly ? sql`` : sql`OR c.book_id IN (SELECT book_id FROM address_book_access WHERE user_id = ${userId})`})
      ORDER BY (c.user_id IS NULL), c.updated_at DESC LIMIT 1`;
    const match = row ? /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(row.photo) : null;
    return match ? { type: match[1]!, bytes: Buffer.from(match[2]!, 'base64') } : undefined;
  };
  const domain = email.verified_domain;
  const svg = async (text: string): Promise<Picture | undefined> => {
    const drawn = await drawLogo(text);
    return drawn ? { type: 'image/png', bytes: drawn } : undefined;
  };
  // Each source as the app has it, but only those the server holds: Brandfetch is fetched by the reader's app alone.
  const from: Partial<Record<SenderPictureSource, () => Promise<Picture | undefined>>> = {
    contact: photo,
    domain: async () => {
      if (!domain) return undefined;
      const parts = domain.toLowerCase().split('.');
      const [row] = await sql<{ type: string; bytes: Buffer }[]>`
        SELECT type, bytes FROM domain_pictures WHERE user_id = ${userId} AND domain = ANY(${parts.map((_, i) => parts.slice(i).join('.'))})
        ORDER BY length(domain) DESC LIMIT 1`;
      return row && (row.type === 'image/png' || row.type === 'image/jpeg') ? { type: row.type, bytes: row.bytes } : undefined;
    },
    bimi: async () => {
      if (!domain) return undefined;
      const [row] = await sql<{ svg: string | null }[]>`SELECT svg FROM bimi_logos WHERE domain = ${domain}`;
      return row?.svg ? svg(row.svg) : undefined;
    },
    website: async () => {
      if (!domain) return undefined;
      // A PNG or JPEG as it is, an SVG drawn as the BIMI logos are.
      const [site] = await sql<{ type: string | null; bytes: Buffer | null }[]>`SELECT type, bytes FROM site_icons WHERE domain = ${organizational(domain)}`;
      if (!site?.bytes || !site.type) return undefined;
      if (site.type === 'image/svg+xml') return svg(site.bytes.toString('utf8'));
      return site.type === 'image/png' || site.type === 'image/jpeg' ? { type: site.type, bytes: site.bytes } : undefined;
    },
    simpleicons: async () => {
      const mark = domain ? simpleIcon(domain) : undefined;
      return mark ? svg(mark) : undefined;
    },
    gravatar: async () => {
      if (!domain || !address || address.split('@')[1] !== domain.toLowerCase()) return undefined;
      const [row] = await sql<{ type: string | null; bytes: Buffer | null }[]>`SELECT type, bytes FROM gravatars WHERE hash = ${gravatarHash(address)}`;
      return row?.bytes && (row.type === 'image/png' || row.type === 'image/jpeg') ? { type: row.type, bytes: row.bytes } : undefined;
    },
  };
  for (const source of user.senderPictures.sources) {
    if (!source.on) continue;
    // Every source but the contact photo needs the mail to have proved who sent it.
    if (source.id !== 'contact' && !domain) continue;
    const found = await from[source.id]?.();
    if (found) return found;
  }
  return undefined;
}
