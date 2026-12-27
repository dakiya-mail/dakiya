import type { Sql } from '../db.js';
import { organizational, sanitizeSvg } from './bimi.js';
import { requestPublic } from './hosts.js';

/**
 * Senders' website icons: for a sender with no BIMI logo, the icon its organisation's own website shows (the
 * apple-touch-icon or a web app manifest's icon), so mail from most companies has a picture rather than initials.
 * Only for mail that passed DMARC for the sender's domain, and a domain at a time: the server visits the homepage of
 * the organisational domain (em.example.com → example.com) and nothing else; the reader's address and mail stay out of
 * it. The largest icon of at least 64 px is kept, checked to be a picture, for a few weeks.
 */

/** A picture smaller than this would look blurred beside a sender, so none is kept. */
export const MIN_ICON_PX = 64;
/** Found icons are looked at again after three weeks; a site without one, after a week. */
const FOUND_FOR_MS = 21 * 86_400_000;
const NONE_FOR_MS = 7 * 86_400_000;
const PAGE_BYTES = 512 * 1024;
const ICON_BYTES = 256 * 1024;

export interface IconCandidate {
  url: string;
  /** The largest side the page says it has, or 0 when it does not say. */
  size: number;
  from: 'apple-touch-icon' | 'icon' | 'manifest';
}

/** One HTML attribute of a tag, unquoted. */
function attribute(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? (m[2] ?? m[3] ?? m[4] ?? '').trim() : undefined;
}

/** The largest side in a sizes attribute ("180x180", "16x16 32x32", "any"); "any" counts as large. */
function largest(sizes: string | undefined): number {
  if (!sizes) return 0;
  if (/\bany\b/i.test(sizes)) return 512;
  return Math.max(0, ...[...sizes.slice(0, 300).matchAll(/(\d+)\s*x\s*(\d+)/gi)].map((m) => Math.min(Number(m[1]), Number(m[2]))));
}

/** The icons a homepage names, with where its manifest is, made absolute against the page's address. */
export function iconsInPage(html: string, base: string): { icons: IconCandidate[]; manifest?: string } {
  const head = html.slice(0, 200_000);
  const icons: IconCandidate[] = [];
  let manifest: string | undefined;
  for (const [tag] of head.matchAll(/<link\b[^<>]{0,2000}>/gi)) {
    const rel = (attribute(tag, 'rel') ?? '').toLowerCase().split(/\s+/);
    const href = attribute(tag, 'href');
    if (!href) continue;
    let url: string;
    try {
      url = new URL(href.replace(/&amp;/g, '&'), base).toString();
    } catch {
      continue;
    }
    if (rel.includes('manifest')) manifest ??= url;
    else if (rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed')) {
      // Without a size, Apple's own: 180 px.
      icons.push({ url, size: largest(attribute(tag, 'sizes')) || 180, from: 'apple-touch-icon' });
    } else if (rel.includes('icon')) {
      icons.push({ url, size: largest(attribute(tag, 'sizes')), from: 'icon' });
    }
  }
  return { icons, ...(manifest ? { manifest } : {}) };
}

/** The icons a web app manifest lists, made absolute against the manifest's own address. */
export function iconsInManifest(json: string, base: string): IconCandidate[] {
  try {
    const parsed = JSON.parse(json) as { icons?: { src?: unknown; sizes?: unknown; purpose?: unknown }[] };
    return (parsed.icons ?? []).flatMap((icon) => {
      if (typeof icon.src !== 'string') return [];
      // A monochrome icon is a silhouette meant to be tinted: not a picture of the brand.
      if (typeof icon.purpose === 'string' && /monochrome/i.test(icon.purpose) && !/any/i.test(icon.purpose)) return [];
      try {
        return [{ url: new URL(icon.src, base).toString(), size: largest(typeof icon.sizes === 'string' ? icon.sizes : undefined), from: 'manifest' as const }];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/**
 * The best to try first: the largest that says it is big enough; apple-touch-icon breaks ties (it is drawn for a
 * square tile, with its own background). Icons that say they are small, or say nothing and are not apple-touch-icons,
 * come last: their size is learned only once fetched.
 */
export function rankIcons(icons: IconCandidate[]): IconCandidate[] {
  const seen = new Set<string>();
  return icons
    .filter((i) => !seen.has(i.url) && seen.add(i.url) && !/\.ico(\?|$)/i.test(i.url))
    .sort((a, b) => {
      const big = (i: IconCandidate) => (i.size >= MIN_ICON_PX ? 1 : 0);
      return big(b) - big(a) || b.size - a.size || (a.from === 'apple-touch-icon' ? -1 : 0) - (b.from === 'apple-touch-icon' ? -1 : 0);
    });
}

/** What a fetched file is, by its first bytes, and how big when that can be read cheaply; undefined when not a picture. */
export function pictureKind(bytes: Buffer): { type: string; size?: number } | undefined {
  if (bytes.length > 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { type: 'image/png', size: Math.min(bytes.readUInt32BE(16), bytes.readUInt32BE(20)) };
  }
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { type: 'image/jpeg' };
  if (bytes.length > 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return { type: 'image/webp' };
  const start = bytes.subarray(0, 512).toString('utf8').trimStart();
  if (start.startsWith('<svg') || (start.startsWith('<?xml') && start.includes('<svg'))) return { type: 'image/svg+xml' };
  return undefined;
}

export interface SiteIconsDeps {
  sql: Sql;
  /** Fetches a page or a file; by default only from the public internet. Replaced in tests. */
  fetch?: (url: string, maxBytes: number) => Promise<{ status: number; type?: string; body: Buffer } | undefined>;
  log?: { warn: (obj: object, msg: string) => void };
}

async function defaultFetch(url: string, maxBytes: number) {
  const response = await requestPublic(url, { maxBytes, timeoutMs: 8000, redirects: 3, headers: { accept: 'text/html,application/json,image/*;q=0.9,*/*;q=0.5' } });
  const type = response.headers['content-type'];
  return { status: response.status, ...(typeof type === 'string' ? { type } : {}), body: response.body };
}

/** Finds, checks and keeps organisations' website icons, a domain at a time. */
export class SiteIcons {
  private readonly busy = new Map<string, Promise<void>>();

  constructor(private readonly deps: SiteIconsDeps) {}

  async lookup(org: string): Promise<void> {
    const running = this.busy.get(org);
    if (running) return running;
    const job = this.find(org).finally(() => this.busy.delete(org));
    this.busy.set(org, job);
    return job;
  }

  private async get(url: string, maxBytes: number) {
    try {
      const got = await (this.deps.fetch ?? defaultFetch)(url, maxBytes);
      return got && got.status === 200 ? got : undefined;
    } catch {
      return undefined;
    }
  }

  private async find(org: string): Promise<void> {
    let found: { type: string; bytes: Buffer; size: number | null } | undefined;
    let problem = 'no icon of at least 64 px';
    // The homepage, else www.: some organisations answer only there.
    let page: { html: string; base: string } | undefined;
    for (const base of [`https://${org}/`, `https://www.${org}/`]) {
      const got = await this.get(base, PAGE_BYTES);
      if (got) {
        page = { html: got.body.toString('utf8'), base };
        break;
      }
    }
    const candidates: IconCandidate[] = [];
    if (page) {
      const { icons, manifest } = iconsInPage(page.html, page.base);
      candidates.push(...icons);
      if (manifest) {
        const got = await this.get(manifest, 64 * 1024);
        if (got) candidates.push(...iconsInManifest(got.body.toString('utf8'), manifest));
      }
    } else problem = 'website could not be reached';
    // Where a site names nothing, the place Apple's devices look anyway.
    candidates.push({ url: `${page?.base ?? `https://${org}/`}apple-touch-icon.png`, size: 180, from: 'apple-touch-icon' });

    for (const icon of rankIcons(candidates).slice(0, 5)) {
      const got = await this.get(icon.url, ICON_BYTES);
      const kind = got ? pictureKind(got.body) : undefined;
      if (!got || !kind) continue;
      if (kind.type === 'image/svg+xml') {
        // Cleaned as a BIMI logo is: drawing only.
        const svg = sanitizeSvg(got.body.toString('utf8'));
        if (svg) {
          found = { type: kind.type, bytes: Buffer.from(svg), size: null };
          break;
        }
        continue;
      }
      // Where the size can be read, it must be big enough; otherwise what the page said is trusted.
      const size = kind.size ?? icon.size;
      if (size < MIN_ICON_PX) continue;
      found = { type: kind.type, bytes: got.body, size };
      break;
    }
    await this.deps.sql`
      INSERT INTO site_icons (domain, type, bytes, size, problem, checked_at)
      VALUES (${org}, ${found?.type ?? null}, ${found?.bytes ?? null}, ${found?.size ?? null}, ${found ? null : problem}, now())
      ON CONFLICT (domain) DO UPDATE SET type = EXCLUDED.type, bytes = EXCLUDED.bytes, size = EXCLUDED.size, problem = EXCLUDED.problem, checked_at = now()`;
  }

  /**
   * Looks up the organisations of verified senders that have no BIMI logo and are not known yet, or not checked
   * for a while, a few at a time: called after a sync, as BIMI's lookups are.
   */
  async refresh(limit = 30): Promise<void> {
    const { sql } = this.deps;
    const domains = await sql<{ domain: string }[]>`
      SELECT DISTINCT e.verified_domain AS domain FROM emails e
      LEFT JOIN bimi_logos b ON b.domain = e.verified_domain AND b.svg IS NOT NULL
      WHERE e.verified_domain IS NOT NULL AND b.domain IS NULL`;
    const orgs = [...new Set(domains.map((d) => organizational(d.domain)))];
    if (orgs.length === 0) return;
    const known = await sql<{ domain: string; found: boolean; checked_at: Date }[]>`
      SELECT domain, bytes IS NOT NULL AS found, checked_at FROM site_icons WHERE domain = ANY(${orgs})`;
    const fresh = new Set(known.filter((k) => Date.now() - k.checked_at.getTime() < (k.found ? FOUND_FOR_MS : NONE_FOR_MS)).map((k) => k.domain));
    const due = orgs.filter((o) => !fresh.has(o)).slice(0, limit);
    for (let i = 0; i < due.length; i += 4) {
      await Promise.all(due.slice(i, i + 4).map((org) => this.lookup(org).catch((err: unknown) => this.deps.log?.warn({ org, err: String(err) }, 'website icon lookup failed'))));
    }
  }
}
