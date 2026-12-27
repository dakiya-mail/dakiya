import { createHash } from 'node:crypto';
import * as simpleIcons from 'simple-icons';
import type { SenderPictureSource } from '@dakiya/shared';
import type { Sql } from '../db.js';
import { organizational } from './bimi.js';
import { requestPublic } from './hosts.js';
import { pictureKind } from './site-icons.js';

/**
 * Where a sender's picture can come from, and in what order each person tries them. The contact photo is matched in
 * the app; every other source is matched here, and only for mail that passed DMARC for the sender's domain, so a
 * forged sender never borrows a trusted face.
 *
 * - domain: a picture the person set for a whole domain (example.com covers its subdomains too).
 * - bimi: the logo a domain publishes for its mail.
 * - website: the organisation's website icon (site-icons.ts).
 * - simpleicons: a brand mark from Simple Icons (CC0), bundled, matched by the organisation's name. No lookups.
 * - brandfetch: Brandfetch's logo, fetched by the reader's browser (Brandfetch's terms ask for that), so it learns
 *   the sender's domain and the reader's address. Off unless an administrator sets it up and the person turns it on.
 * - gravatar: the picture a person keeps at Gravatar, for their address. Fetched and kept by the server, so Gravatar
 *   learns only which addresses this server asks about. Off unless the person turns it on.
 */
export const SOURCES: readonly SenderPictureSource[] = ['contact', 'domain', 'bimi', 'website', 'simpleicons', 'brandfetch', 'gravatar'];
const OFF_AT_FIRST: ReadonlySet<SenderPictureSource> = new Set(['brandfetch', 'gravatar']);

export interface SourceChoice {
  id: SenderPictureSource;
  on: boolean;
}

export const DEFAULT_SOURCES: SourceChoice[] = SOURCES.map((id) => ({ id, on: !OFF_AT_FIRST.has(id) }));

/** A stored list made whole: every source once, in the stored order, new ones at the end as they start. */
export function normalizeSources(stored: unknown): SourceChoice[] {
  const list = Array.isArray(stored) ? (stored as Partial<SourceChoice>[]) : [];
  const seen = new Set<SenderPictureSource>();
  const out: SourceChoice[] = [];
  for (const item of list) {
    if (!item || !SOURCES.includes(item.id as SenderPictureSource) || seen.has(item.id as SenderPictureSource)) continue;
    seen.add(item.id as SenderPictureSource);
    out.push({ id: item.id as SenderPictureSource, on: Boolean(item.on) });
  }
  for (const choice of DEFAULT_SOURCES) if (!seen.has(choice.id)) out.push(choice);
  return out;
}

/** The older two settings, as the Android app before this still reads them: logos at all, and contact first or not. */
export function legacyChoice(sources: SourceChoice[]): { brandLogos: boolean; order: 'contact' | 'logo' } {
  // "Brand logos" were the company pictures; one's own domain pictures and Gravatar are not among them.
  const brand = (s: SourceChoice) => s.on && (s.id === 'bimi' || s.id === 'website' || s.id === 'simpleicons' || s.id === 'brandfetch');
  const contact = sources.findIndex((s) => s.id === 'contact');
  const firstBrand = sources.findIndex(brand);
  return { brandLogos: firstBrand >= 0, order: firstBrand >= 0 && firstBrand < contact ? 'logo' : 'contact' };
}

/** The organisation's own name, as Simple Icons would spell it: transunion for em.transunion.com. */
const nameOf = (domain: string) => organizational(domain).split('.')[0]!.toLowerCase();

let iconIndex: Map<string, { hex: string; svg: string }> | undefined;
function icons() {
  if (iconIndex) return iconIndex;
  iconIndex = new Map();
  for (const icon of Object.values(simpleIcons) as { slug?: string; title?: string; hex?: string; svg?: string }[]) {
    if (!icon?.slug || !icon.svg || !icon.hex) continue;
    const value = { hex: icon.hex, svg: icon.svg };
    iconIndex.set(icon.slug.toLowerCase(), value);
    // Also by title, squeezed: "American Express" answers americanexpress.com.
    const title = (icon.title ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (title && !iconIndex.has(title)) iconIndex.set(title, value);
  }
  return iconIndex;
}

/** Whether Simple Icons has a mark for this domain's organisation. */
export const hasSimpleIcon = (domain: string) => icons().has(nameOf(domain));

/** The organisation's mark from Simple Icons, in its brand colour on a square of its own. */
export function simpleIcon(domain: string): string | undefined {
  const icon = icons().get(nameOf(domain));
  if (!icon) return undefined;
  // The mark in its colour, centred with room around it; the app gives see-through pictures their backing.
  const inner = icon.svg.replace(/<title>[^<]*<\/title>/, '').replace(/^<svg[^>]*>|<\/svg>$/g, '');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-6 -6 36 36"><g fill="#${icon.hex}">${inner}</g></svg>`;
}

/** Brandfetch's logo address for a domain, hotlinked as its terms require; 404 when it has none, so the next source shows. */
export const brandfetchUrl = (domain: string, clientId: string) =>
  `https://cdn.brandfetch.io/${encodeURIComponent(organizational(domain))}/w/128/h/128/fallback/404/icon?c=${encodeURIComponent(clientId)}`;

export const gravatarHash = (address: string) => createHash('sha256').update(address.trim().toLowerCase()).digest('hex');

const FOUND_FOR_MS = 21 * 86_400_000;
const NONE_FOR_MS = 7 * 86_400_000;

export interface GravatarDeps {
  sql: Sql;
  fetch?: (url: string, maxBytes: number) => Promise<{ status: number; body: Buffer } | undefined>;
  log?: { warn: (obj: object, msg: string) => void };
}

/** Gravatar pictures for the senders of people who turned Gravatar on, kept a few weeks; none kept for a while too. */
export class Gravatars {
  constructor(private readonly deps: GravatarDeps) {}

  private async get(url: string) {
    try {
      if (this.deps.fetch) return await this.deps.fetch(url, 256 * 1024);
      const r = await requestPublic(url, { maxBytes: 256 * 1024, timeoutMs: 8000, redirects: 2 });
      return { status: r.status, body: r.body };
    } catch {
      return undefined;
    }
  }

  async lookup(hash: string): Promise<void> {
    const got = await this.get(`https://gravatar.com/avatar/${hash}?d=404&s=128`);
    const kind = got && got.status === 200 ? pictureKind(got.body) : undefined;
    const keep = kind && kind.type !== 'image/svg+xml' ? { type: kind.type, bytes: got!.body } : undefined;
    await this.deps.sql`
      INSERT INTO gravatars (hash, type, bytes, checked_at) VALUES (${hash}, ${keep?.type ?? null}, ${keep?.bytes ?? null}, now())
      ON CONFLICT (hash) DO UPDATE SET type = EXCLUDED.type, bytes = EXCLUDED.bytes, checked_at = now()`;
  }

  /** The verified senders of the last month, for people with Gravatar on, not yet asked or asked a while ago. */
  async refresh(limit = 30): Promise<void> {
    const { sql } = this.deps;
    const rows = await sql<{ address: string }[]>`
      SELECT DISTINCT lower(e.from_addrs->0->>'address') AS address
      FROM emails e
      JOIN account_access x ON x.account_id = e.account_id
      JOIN users u ON u.id = x.user_id
      WHERE e.verified_domain IS NOT NULL AND e.received_at > now() - interval '30 days'
        AND u.picture_sources @> '[{"id": "gravatar", "on": true}]'::jsonb
        AND split_part(lower(e.from_addrs->0->>'address'), '@', 2) = lower(e.verified_domain)
      LIMIT 2000`;
    const hashes = [...new Set(rows.map((r) => r.address).filter(Boolean).map(gravatarHash))];
    if (hashes.length === 0) return;
    const known = await sql<{ hash: string; found: boolean; checked_at: Date }[]>`
      SELECT hash, bytes IS NOT NULL AS found, checked_at FROM gravatars WHERE hash = ANY(${hashes})`;
    const fresh = new Set(known.filter((k) => Date.now() - k.checked_at.getTime() < (k.found ? FOUND_FOR_MS : NONE_FOR_MS)).map((k) => k.hash));
    const due = hashes.filter((h) => !fresh.has(h)).slice(0, limit);
    for (let i = 0; i < due.length; i += 4) {
      await Promise.all(due.slice(i, i + 4).map((h) => this.lookup(h).catch((err: unknown) => this.deps.log?.warn({ err: String(err) }, 'gravatar lookup failed'))));
    }
  }
}
