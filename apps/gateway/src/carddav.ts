import { XMLParser } from 'fast-xml-parser';
import { fetchGuarded, MailHostRefused } from './mail/hosts.js';
import { filled, say } from './said.js';

/**
 * A CardDAV client (RFC 6352), for keeping an address book elsewhere in step with Dakiya's: iCloud, Yahoo, a mail
 * server's own (mailcow's SOGo), and Google's, which speaks CardDAV to whoever signs in with Google.
 */

export type DavAuth = { username: string; password: string } | { bearer: string };

/** One card on the server: where it is, its version, and the card itself when it was fetched. */
export interface RemoteCard {
  href: string;
  etag: string;
  card?: string;
}

export const davParser = new XMLParser({ removeNSPrefix: true, ignoreAttributes: true, isArray: (name) => name === 'response' || name === 'propstat' || name === 'href' });
export const escapeXml = (text: string) => text.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);

/** A multistatus answer's responses, each with its href and its properties (from the first propstat that says 200). */
export function responses(xml: string): { href: string; props: Record<string, unknown> }[] {
  const doc = davParser.parse(xml) as { multistatus?: { response?: { href?: string[]; propstat?: { prop?: Record<string, unknown>; status?: string }[] }[] } };
  return (doc.multistatus?.response ?? []).flatMap((r) => {
    const href = r.href?.[0];
    if (!href) return [];
    const ok = (r.propstat ?? []).filter((p) => !p.status || /\s200\s/.test(p.status));
    return [{ href: String(href), props: Object.assign({}, ...ok.map((p) => p.prop ?? {})) as Record<string, unknown> }];
  });
}

/** The href inside a property such as current-user-principal, which may come as text or as {href: [...]}. */
export const hrefIn = (value: unknown): string | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const href = (value as { href?: unknown }).href;
  return Array.isArray(href) ? String(href[0]) : typeof href === 'string' ? href : undefined;
};

/** A refusal of one change by the other side, as opposed to the account or the server being out of reach. */
export const refusedThere = (err: unknown) => err instanceof CardDavError && err.status !== undefined && err.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status);

export class CardDavError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export class CardDavClient {
  constructor(
    private readonly auth: DavAuth,
    private readonly opts: { allowHttp?: boolean; fetch?: typeof fetch; what?: string } = {},
  ) {}

  /** What the server keeps, as said in messages: "address book" or "calendar". */
  /** The message about an address book's server, or the same about a calendar's, as this client is for. */
  private said(book: string, calendar: string): string {
    return this.opts.what === 'calendar' ? calendar : book;
  }

  /** Sends a request, after making sure the server is one Dakiya may reach, as for mail servers. */
  async request(method: string, url: string, init: { body?: string; depth?: '0' | '1'; headers?: Record<string, string> } = {}): Promise<Response> {
    const target = new URL(url);
    if (target.protocol !== 'https:' && !(this.opts.allowHttp && target.protocol === 'http:')) throw new CardDavError(this.said(say('The address book\'s server is reached over https.'), say('The calendar\'s server is reached over https.')));
    const headers: Record<string, string> = {
      ...('bearer' in this.auth ? { authorization: `Bearer ${this.auth.bearer}` } : { authorization: `Basic ${Buffer.from(`${this.auth.username}:${this.auth.password}`).toString('base64')}` }),
      ...(init.body ? { 'content-type': init.body.startsWith('<?xml') ? 'application/xml; charset=utf-8' : init.body.startsWith('BEGIN:VCALENDAR') ? 'text/calendar; charset=utf-8' : 'text/vcard; charset=utf-8' } : {}),
      ...(init.depth ? { depth: init.depth } : {}),
      ...init.headers,
    };
    let response: Response;
    try {
      // Reached like a mail server: the public internet or what an administrator trusts, checked as each connection is
      // made and again for every redirect.
      response = await (this.opts.fetch ?? fetchGuarded)(url, { method, headers, ...(init.body ? { body: init.body } : {}), signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      if (err instanceof MailHostRefused) throw new CardDavError(err.message);
      const reason = err instanceof Error ? err.message : 'no answer';
      throw new CardDavError(filled(this.said(say('The address book\'s server could not be reached: {reason}.'), say('The calendar\'s server could not be reached: {reason}.')), { reason }));
    }
    if (response.status === 401) throw new CardDavError(this.said(say('The address book\'s server refused the sign-in. Check the user name and the app password.'), say('The calendar\'s server refused the sign-in. Check the user name and the app password.')), 401);
    return response;
  }

  async propfind(url: string, depth: '0' | '1', props: string): Promise<{ href: string; props: Record<string, unknown> }[]> {
    const response = await this.request('PROPFIND', url, {
      depth,
      body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ical="http://apple.com/ns/ical/"><d:prop>${props}</d:prop></d:propfind>`,
    });
    if (response.status !== 207) throw new CardDavError(filled(this.said(say('The address book\'s server answered {status}.'), say('The calendar\'s server answered {status}.')), { status: response.status }), response.status);
    return responses(await response.text());
  }

  /**
   * The address books an account has, from the server's address, its well-known address, or an address book's own
   * address: the account (current-user-principal), then its home for address books, then what is in it.
   */
  async discover(start: string): Promise<{ href: string; name: string }[]> {
    const base = new URL(start);
    const tries = base.pathname === '/' || base.pathname === '' ? [new URL('/.well-known/carddav', base).toString(), base.toString()] : [base.toString()];
    // Why the server could not be asked at all (not reached, not https, not on the public internet): said in place of
    // "none found" when no address there leads anywhere, as that is the reason.
    let unasked: CardDavError | undefined;
    for (const url of tries) {
      let found: { href: string; props: Record<string, unknown> }[];
      try {
        found = await this.propfind(url, '0', '<d:current-user-principal/><card:addressbook-home-set/><d:resourcetype/><d:displayname/>');
      } catch (err) {
        if (err instanceof CardDavError && err.status === 401) throw err;
        if (err instanceof CardDavError && err.status === undefined) unasked ??= err;
        continue;
      }
      const here = found[0];
      if (!here) continue;
      // Given an address book itself.
      if (here.props.resourcetype && typeof here.props.resourcetype === 'object' && 'addressbook' in (here.props.resourcetype as object)) {
        return [{ href: new URL(here.href, url).toString(), name: String(here.props.displayname ?? 'Contacts') }];
      }
      let home = hrefIn(here.props['addressbook-home-set']);
      if (!home) {
        const principal = hrefIn(here.props['current-user-principal']);
        if (!principal) continue;
        const [who] = await this.propfind(new URL(principal, url).toString(), '0', '<card:addressbook-home-set/>');
        home = hrefIn(who?.props['addressbook-home-set']);
      }
      if (!home) continue;
      const homeUrl = new URL(home, url).toString();
      const books = (await this.propfind(homeUrl, '1', '<d:resourcetype/><d:displayname/>')).filter(
        (r) => r.props.resourcetype && typeof r.props.resourcetype === 'object' && 'addressbook' in (r.props.resourcetype as object),
      );
      if (books.length > 0) return books.map((b) => ({ href: new URL(b.href, homeUrl).toString(), name: String(b.props.displayname || 'Contacts') }));
    }
    throw unasked ?? new CardDavError(say('No address book was found there. Check the server address.'));
  }

  /** Every card in an address book, by address, with its version. */
  async list(book: string): Promise<Map<string, string>> {
    const found = await this.propfind(book, '1', '<d:getetag/><d:resourcetype/>');
    const cards = new Map<string, string>();
    for (const r of found) {
      const url = new URL(r.href, book).toString();
      if (url.replace(/\/$/, '') === book.replace(/\/$/, '')) continue;
      if (r.props.resourcetype && typeof r.props.resourcetype === 'object' && 'collection' in (r.props.resourcetype as object)) continue;
      cards.set(url, String(r.props.getetag ?? ''));
    }
    return cards;
  }

  /** Some cards in full, fetched together (addressbook-multiget). */
  async fetch(book: string, hrefs: string[]): Promise<RemoteCard[]> {
    if (hrefs.length === 0) return [];
    const body =
      `<?xml version="1.0" encoding="utf-8"?><card:addressbook-multiget xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">` +
      `<d:prop><d:getetag/><card:address-data/></d:prop>${hrefs.map((h) => `<d:href>${escapeXml(new URL(h).pathname)}</d:href>`).join('')}</card:addressbook-multiget>`;
    const response = await this.request('REPORT', book, { depth: '1', body });
    if (response.status !== 207) throw new CardDavError(filled(say('The address book\'s server answered {status} when asked for contacts.'), { status: response.status }), response.status);
    return responses(await response.text()).flatMap((r) => {
      const card = r.props['address-data'];
      return typeof card === 'string' && card.includes('BEGIN:VCARD') ? [{ href: new URL(r.href, book).toString(), etag: String(r.props.getetag ?? ''), card }] : [];
    });
  }

  /**
   * Writes a card: over the version given (`etag`), or new (`create`), or regardless. Returns its new version (empty
   * when the server does not say), or 'conflict' when it changed there in the meantime.
   */
  async put(href: string, card: string, opts: { etag?: string; create?: boolean } = {}): Promise<string | 'conflict'> {
    const response = await this.request('PUT', href, {
      body: card,
      headers: opts.create ? { 'if-none-match': '*' } : opts.etag ? { 'if-match': opts.etag } : {},
    });
    if (response.status === 412) return 'conflict';
    if (response.status >= 300) throw new CardDavError(filled(say('The address book\'s server would not take the contact ({status}).'), { status: response.status }), response.status);
    return response.headers.get('etag') ?? '';
  }

  /** An address book's ctag or sync-token, which changes whenever anything in it does; undefined when it says neither. */
  async fingerprint(book: string): Promise<string | undefined> {
    try {
      const [here] = await this.propfind(book, '0', '<cs:getctag/><d:sync-token/>');
      const value = here?.props.getctag ?? here?.props['sync-token'];
      return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Deletes a card. One already gone counts as deleted. */
  async remove(href: string): Promise<void> {
    const response = await this.request('DELETE', href);
    if (response.status >= 300 && response.status !== 404 && response.status !== 410) throw new CardDavError(filled(say('The address book\'s server would not delete the contact ({status}).'), { status: response.status }), response.status);
  }
}
