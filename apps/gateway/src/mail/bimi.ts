import { resolveTxt as dnsResolveTxt } from 'node:dns/promises';
import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import type { Sql } from '../db.js';
import { requestPublic } from './hosts.js';

/**
 * BIMI (Brand Indicators for Message Identification): a sender's logo, published in DNS, shown beside mail that
 * provably came from them. Dakiya shows it only for mail the user's own mail server found to pass DMARC, from a
 * domain whose DMARC policy turns away mail that fails (quarantine or reject, for all of it). Certificates of the
 * logo's trademark (VMC) are not checked: any domain that meets those rules may show its logo.
 */

/** The part of a domain that is registered, near enough: its last two labels, or three for names like example.co.uk. */
export function organizational(domain: string): string {
  const labels = domain.toLowerCase().split('.');
  const twoPartEnding = labels.length >= 3 && labels[labels.length - 1]!.length === 2 && labels[labels.length - 2]!.length <= 3;
  return labels.slice(twoPartEnding ? -3 : -2).join('.');
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** The first value of a header among those fetched with a message, or undefined. The topmost is the newest. */
export function firstHeader(raw: Buffer | undefined, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const line of (raw?.toString() ?? '').replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === wanted) return line.slice(colon + 1).trim();
  }
  return undefined;
}

/** What of the header is read: real ones are a few hundred characters. */
const MAX_AUTH_RESULTS = 8192;

/**
 * An Authentication-Results header without its comments and quoted words. Both may repeat what the sender wrote (the
 * envelope's address, say), which must not be read as the server's own verdict. One never closed hides the rest.
 */
export function plainAuthResults(header: string): string {
  let plain = '';
  let quoted = false;
  let depth = 0;
  const text = header.slice(0, MAX_AUTH_RESULTS);
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === '\\' && (quoted || depth > 0)) i += 1;
    else if (quoted) quoted = c !== '"';
    else if (c === '"' && depth === 0) quoted = true;
    else if (c === '(') depth += 1;
    else if (c === ')' && depth > 0) depth -= 1;
    else if (depth === 0) plain += c;
    if (c === ')' && depth === 0) plain += ' ';
  }
  return plain;
}

/**
 * The sender's domain when the user's mail server says the message passed DMARC for it, else undefined. Only the
 * topmost Authentication-Results counts: the server adds its own above any the sender wrote.
 */
export function verifiedSender(authResults: string | undefined, fromAddress: string | undefined): string | undefined {
  const domain = fromAddress?.slice(fromAddress.lastIndexOf('@') + 1).toLowerCase().replace(/\.$/, '');
  if (!authResults || !domain || !DOMAIN.test(domain)) return undefined;
  const dmarc = /(?:^|[;\s])dmarc=([a-z]+)([^;]*)/i.exec(plainAuthResults(authResults));
  if (!dmarc || dmarc[1]!.toLowerCase() !== 'pass') return undefined;
  // Where the server names the domain it checked, it must be the one the reader sees.
  const checked = /header\.from=([^\s;)]+)/i.exec(dmarc[2] ?? '')?.[1]?.toLowerCase().replace(/\.$/, '');
  if (checked && checked !== domain) return undefined;
  return domain;
}

/** The tags of a DNS record written as "v=BIMI1; l=https://..." or "v=DMARC1; p=reject". */
function tags(record: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const part of record.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) found.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
  }
  return found;
}

/** The logo's address from a BIMI record, when it is one and gives an https SVG; an empty l= means "no logo". */
export function bimiLocation(record: string): string | undefined {
  const t = tags(record);
  if (t.get('v')?.toUpperCase() !== 'BIMI1') return undefined;
  const location = t.get('l');
  if (!location) return undefined;
  try {
    const url = new URL(location);
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a DMARC record turns away all mail that fails it, for the domain itself or, with `sub`, its subdomains. */
export function dmarcEnforced(record: string, sub: boolean): boolean {
  const t = tags(record);
  if (t.get('v')?.toUpperCase() !== 'DMARC1') return false;
  const policy = ((sub ? t.get('sp') : undefined) ?? t.get('p') ?? '').toLowerCase();
  const pct = t.get('pct');
  return (policy === 'quarantine' || policy === 'reject') && (pct === undefined || Number(pct) === 100);
}

// ---- Cleaning the logo ----

/** SVG Tiny PS, the profile BIMI logos are drawn in, and nothing that can run, link out or load anything. */
const ELEMENTS = new Set([
  'svg', 'g', 'defs', 'title', 'desc', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'linearGradient', 'radialGradient', 'stop', 'text', 'tspan', 'use', 'clipPath', 'mask', 'symbol',
]);
const ATTRIBUTES = new Set([
  'id', 'class', 'version', 'baseProfile', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
  'fx', 'fy', 'd', 'points', 'transform', 'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset', 'opacity', 'offset',
  'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform', 'spreadMethod', 'clip-path', 'clip-rule', 'clipPathUnits',
  'mask', 'maskUnits', 'font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor', 'letter-spacing', 'display',
  'visibility', 'preserveAspectRatio', 'xmlns', 'xmlns:xlink', 'href', 'xlink:href', 'style', 'color',
]);

/** A value pointing anywhere but inside the logo itself (url(#id) and #id are allowed). */
const outside = (value: string) => /url\(\s*['"]?(?!#)/i.test(value) || /javascript:|data:|@import|expression\(/i.test(value);

type Node = Record<string, unknown>;

/**
 * Within a mask or a clip path nothing may be masked, clipped or drawn again: each inside the next, a few lines multiply
 * into more work than any browser or phone finishes.
 */
function clean(nodes: Node[], within = false): Node[] {
  const kept: Node[] = [];
  for (const node of nodes) {
    if ('#text' in node) {
      kept.push(node);
      continue;
    }
    const name = Object.keys(node).find((k) => k !== ':@');
    if (!name || !ELEMENTS.has(name)) continue;
    if (within && name === 'use') continue;
    const inside = within || name === 'mask' || name === 'clipPath';
    const attrs = (node[':@'] ?? {}) as Record<string, string>;
    const safe: Record<string, string> = {};
    for (const [key, value] of Object.entries(attrs)) {
      const attr = key.replace(/^@_/, '');
      if (!ATTRIBUTES.has(attr) || /^on/i.test(attr)) continue;
      const text = String(value);
      if ((attr === 'href' || attr === 'xlink:href') && !text.startsWith('#')) continue;
      if (outside(text)) continue;
      if (inside && (attr === 'mask' || attr === 'clip-path' || (attr === 'style' && /mask|clip/i.test(text)))) continue;
      safe[key] = text;
    }
    const children = Array.isArray(node[name]) ? clean(node[name] as Node[], inside) : [];
    kept.push({ [name]: children, ...(Object.keys(safe).length ? { ':@': safe } : {}) });
  }
  return kept;
}

/** The logo with everything but drawing taken out, or undefined when it is not an SVG Dakiya can show. */
export function sanitizeSvg(svg: string): string | undefined {
  if (svg.length > 64 * 1024 || /<!ENTITY|<!DOCTYPE[^<>[]*\[/i.test(svg)) return undefined;
  let tree: Node[];
  try {
    tree = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_', processEntities: false, ignoreDeclaration: true, ignorePiTags: true, commentPropName: '#comment' }).parse(svg) as Node[];
  } catch {
    return undefined;
  }
  const roots = clean(tree.filter((n) => !('#comment' in n)));
  if (roots.length !== 1 || !('svg' in roots[0]!)) return undefined;
  const out = new XMLBuilder({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_', suppressEmptyNode: true, processEntities: false }).build(roots) as string;
  return out.includes('<svg') ? out : undefined;
}

// ---- Looking logos up ----

type TxtResolver = (name: string) => Promise<string[][]>;

/** How long a logo, or the finding that a domain has none, is trusted before asking DNS again. */
const FOUND_FOR_MS = 7 * 86_400_000;
const NONE_FOR_MS = 86_400_000;

export interface BimiDeps {
  sql: Sql;
  resolveTxt?: TxtResolver;
  /** Fetches the logo; by default only from the public internet, as any address a sender chose. */
  fetchLogo?: (url: string) => Promise<string | undefined>;
  log?: { warn: (obj: object, msg: string) => void };
}

async function txt(resolve: TxtResolver, name: string, prefix: string): Promise<string | undefined> {
  try {
    const records = (await resolve(name)).map((parts) => parts.join(''));
    const matching = records.filter((r) => r.trim().toUpperCase().startsWith(prefix));
    // More than one record of the kind is a mistake in the domain's DNS: none counts.
    return matching.length === 1 ? matching[0] : undefined;
  } catch {
    return undefined;
  }
}

async function defaultFetch(url: string): Promise<string | undefined> {
  const response = await requestPublic(url, { maxBytes: 64 * 1024, timeoutMs: 8000, redirects: 2 });
  if (response.status !== 200) return undefined;
  return response.body.toString('utf8');
}

/** Finds, checks, cleans and keeps senders' logos, a domain at a time. */
export class BimiLogos {
  private readonly busy = new Map<string, Promise<void>>();

  constructor(private readonly deps: BimiDeps) {}

  /** Looks a domain up afresh: its DMARC policy, its BIMI record, and the logo it names. */
  async lookup(domain: string): Promise<void> {
    const running = this.busy.get(domain);
    if (running) return running;
    const job = this.find(domain).finally(() => this.busy.delete(domain));
    this.busy.set(domain, job);
    return job;
  }

  private async find(domain: string): Promise<void> {
    const resolve = this.deps.resolveTxt ?? dnsResolveTxt;
    const org = organizational(domain);
    let svg: string | null = null;
    let problem: string | null = null;
    // DMARC: the domain's own record, else its organization's, whose sp= then governs subdomains.
    const own = await txt(resolve, `_dmarc.${domain}`, 'V=DMARC1');
    const dmarc = own ?? (org !== domain ? await txt(resolve, `_dmarc.${org}`, 'V=DMARC1') : undefined);
    if (!dmarc || !dmarcEnforced(dmarc, !own && org !== domain)) {
      problem = 'DMARC policy does not turn away failing mail';
    } else {
      const record = (await txt(resolve, `default._bimi.${domain}`, 'V=BIMI1')) ?? (org !== domain ? await txt(resolve, `default._bimi.${org}`, 'V=BIMI1') : undefined);
      const location = record ? bimiLocation(record) : undefined;
      if (!location) problem = 'no BIMI logo';
      else {
        try {
          const raw = await (this.deps.fetchLogo ?? defaultFetch)(location);
          svg = raw ? (sanitizeSvg(raw) ?? null) : null;
          if (!svg) problem = 'logo could not be used';
        } catch (err) {
          problem = `logo could not be fetched: ${err instanceof Error ? err.message : 'error'}`.slice(0, 200);
        }
      }
    }
    await this.deps.sql`
      INSERT INTO bimi_logos (domain, svg, problem, checked_at) VALUES (${domain}, ${svg}, ${problem}, now())
      ON CONFLICT (domain) DO UPDATE SET svg = EXCLUDED.svg, problem = EXCLUDED.problem, checked_at = now()`;
  }

  /**
   * Looks up the senders not known yet, or not checked for a while, a few at a time: called after a sync, so new
   * mail from a sender with a logo shows it soon after.
   */
  async refresh(limit = 40): Promise<void> {
    const { sql } = this.deps;
    const due = await sql<{ domain: string }[]>`
      SELECT d.domain FROM (SELECT DISTINCT verified_domain AS domain FROM emails WHERE verified_domain IS NOT NULL) d
      LEFT JOIN bimi_logos b ON b.domain = d.domain
      WHERE b.domain IS NULL
        OR (b.svg IS NOT NULL AND b.checked_at < ${new Date(Date.now() - FOUND_FOR_MS)})
        OR (b.svg IS NULL AND b.checked_at < ${new Date(Date.now() - NONE_FOR_MS)})
      LIMIT ${limit}`;
    for (let i = 0; i < due.length; i += 4) {
      await Promise.all(due.slice(i, i + 4).map(({ domain }) => this.lookup(domain).catch((err: unknown) => this.deps.log?.warn({ domain, err: String(err) }, 'BIMI lookup failed'))));
    }
  }
}
