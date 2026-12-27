import type { SenderPictureSource } from '@dakiya/shared';
import type { Sql } from '../db.js';
import { organizational } from './bimi.js';
import { brandfetchUrl, gravatarHash, hasSimpleIcon, normalizeSources } from './sender-sources.js';

/** Someone to find pictures for: their address, and the domain their mail proved it came from (or is to go to). */
export interface PictureAsk {
  address: string;
  domain: string | null | undefined;
}

export type PictureLink = { source: SenderPictureSource; url: string };

/**
 * The pictures found for each person but their contact photo, in the reader's order: a domain picture they set, the
 * BIMI logo, the website icon, a Simple Icons mark, Brandfetch's logo, Gravatar's picture, as each is on. Nothing is
 * fetched from outside here: only what is kept (and Brandfetch's link, when it is on).
 */
export async function pictureLinks(sql: Sql, userId: string, asks: PictureAsk[]): Promise<{ links: PictureLink[][]; ranked: SenderPictureSource[] }> {
  const [me] = await sql<{ picture_sources: unknown; brandfetch: { clientId: string } | null }[]>`
    SELECT picture_sources, (SELECT value FROM settings WHERE key = 'brandfetch') AS brandfetch FROM users WHERE id = ${userId}`;
  const sources = normalizeSources(me?.picture_sources).filter((s) => s.on);
  const order = sources.filter((s) => s.id !== 'contact').map((s) => s.id);
  const on = new Set(order);
  const domains = [...new Set(asks.map((a) => a.domain?.toLowerCase()).filter((d): d is string => Boolean(d)))];
  const orgs = [...new Set(domains.map(organizational))];
  const none = <T,>(): T[] => [];
  const [bimi, sites, own, gravs] = await Promise.all([
    on.has('bimi') && domains.length
      ? sql<{ domain: string; at: number }[]>`SELECT domain, extract(epoch FROM checked_at)::bigint AS at FROM bimi_logos WHERE domain = ANY(${domains}) AND svg IS NOT NULL`
      : none<{ domain: string; at: number }>(),
    on.has('website') && orgs.length
      ? sql<{ domain: string; at: number }[]>`SELECT domain, extract(epoch FROM checked_at)::bigint AS at FROM site_icons WHERE domain = ANY(${orgs}) AND bytes IS NOT NULL`
      : none<{ domain: string; at: number }>(),
    on.has('domain') && domains.length
      ? sql<{ domain: string; at: number }[]>`SELECT domain, extract(epoch FROM updated_at)::bigint AS at FROM domain_pictures WHERE user_id = ${userId}`
      : none<{ domain: string; at: number }>(),
    on.has('gravatar') && domains.length
      ? sql<{ hash: string; at: number }[]>`SELECT hash, extract(epoch FROM checked_at)::bigint AS at FROM gravatars WHERE bytes IS NOT NULL AND hash = ANY(${asks.map((a) => gravatarHash(a.address))})`
      : none<{ hash: string; at: number }>(),
  ]);
  const bimiAt = new Map(bimi.map((f) => [f.domain, f.at]));
  const siteAt = new Map(sites.map((f) => [f.domain, f.at]));
  const ownAt = new Map(own.map((f) => [f.domain, f.at]));
  const gravAt = new Map(gravs.map((f) => [f.hash, f.at]));
  const clientId = me?.brandfetch?.clientId;
  const links = asks.map(({ address: raw, domain: given }) => {
    const domain = given?.toLowerCase();
    if (!domain) return [];
    const org = organizational(domain);
    const address = raw.toLowerCase();
    const found: PictureLink[] = [];
    for (const source of order) {
      if (source === 'domain') {
        // The domain itself, else the nearest parent the person set a picture for.
        const parts = domain.split('.');
        const match = parts.map((_, i) => parts.slice(i).join('.')).find((d) => ownAt.has(d));
        if (match) found.push({ source, url: `/api/sender-pictures/domains/${encodeURIComponent(match)}/picture?v=${ownAt.get(match)}` });
      } else if (source === 'bimi' && bimiAt.has(domain)) found.push({ source, url: `/api/senders/logo/${encodeURIComponent(domain)}?v=${bimiAt.get(domain)}` });
      else if (source === 'website' && siteAt.has(org)) found.push({ source, url: `/api/senders/icon/${encodeURIComponent(org)}?v=${siteAt.get(org)}` });
      else if (source === 'simpleicons' && hasSimpleIcon(org)) found.push({ source, url: `/api/sender-pictures/simple-icons/${encodeURIComponent(org)}` });
      else if (source === 'brandfetch' && clientId) found.push({ source, url: brandfetchUrl(org, clientId) });
      else if (source === 'gravatar' && address.split('@')[1] === domain) {
        const hash = gravatarHash(address);
        if (gravAt.has(hash)) found.push({ source, url: `/api/sender-pictures/gravatar/${hash}?v=${gravAt.get(hash)}` });
      }
    }
    return found;
  });
  // Every source turned on, contact photo included, in the reader's order: where to put a contact photo among them.
  return { links, ranked: sources.map((s) => s.id) };
}
