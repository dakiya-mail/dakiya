import { lookup as dnsLookup } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { filled, say } from '../said.js';

/**
 * Keeps people from using their mail account settings to reach machines the server can see but they
 * should not: this host itself, the local network, cloud metadata services. A mail server must be on
 * the public internet unless an administrator names it in TRUST_MAIL_HOSTS.
 */

const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv6');
}

/** The eight 16-bit groups of an IPv6 address, however it is written (shortened, in full, or ending in dotted IPv4). */
function ipv6Groups(address: string): number[] | undefined {
  let text = address.toLowerCase().replace(/%.*$/, '');
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = text.slice(0, dotted.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::') as [string, string | undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return groups.length === 8 ? groups.map((g) => parseInt(g, 16)) : undefined;
}

const ipv4Of = (high: number, low: number) => [high >> 8, high & 255, low >> 8, low & 255].join('.');

/**
 * How an IPv6 address is to be judged: by the IPv4 address it carries, where it carries one that a gateway would
 * reach (mapped ::ffff:a.b.c.d, NAT64 64:ff9b::a.b.c.d, 6to4 2002:aabb:ccdd::), or refused outright when it is a
 * form that is no longer used (IPv4-compatible ::a.b.c.d, SIIT ::ffff:0:a.b.c.d, site-local fec0::/10). These are
 * read from the groups, so writing an address out in full, or in capitals, changes nothing.
 */
function judgedAs(address: string): { v4: string } | 'refused' | undefined {
  const g = ipv6Groups(address);
  if (!g) return 'refused';
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 5) && g[5] === 0xffff) return { v4: ipv4Of(g[6]!, g[7]!) };
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return { v4: ipv4Of(g[6]!, g[7]!) };
  if (g[0] === 0x2002) return { v4: ipv4Of(g[1]!, g[2]!) };
  if (zeros(0, 6) && !(g[6] === 0 && g[7]! <= 1)) return 'refused';
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return 'refused';
  if ((g[0]! & 0xffc0) === 0xfec0) return 'refused';
  return undefined;
}

/**
 * This machine's addresses, as the kernel lists them. For where asking the system is not allowed: the service's sandbox
 * (RestrictAddressFamilies) refuses the kind of connection os.networkInterfaces() makes, and it then throws.
 */
export function addressesFromProc(read: (path: string) => string = (path) => readFileSync(path, 'utf8')): string[] {
  const listed = (path: string) => {
    try {
      return read(path);
    } catch {
      return '';
    }
  };
  // Each address of its own is a leaf ("|-- 192.0.2.1") followed by "/32 host LOCAL".
  const v4 = [...listed('/proc/net/fib_trie').matchAll(/\|-- (\d+\.\d+\.\d+\.\d+)\n\s+\/32 host LOCAL/g)].map((m) => m[1]!);
  const v6 = [...listed('/proc/net/if_inet6').matchAll(/^([0-9a-f]{32}) /gm)].map((m) => m[1]!.match(/.{4}/g)!.join(':'));
  return [...new Set([...v4, ...v6])];
}

/** This machine's own addresses: on a server with a public one, it would otherwise lead back in, past the firewall. */
function isOwn(address: string): boolean {
  let addresses: string[];
  try {
    addresses = Object.values(networkInterfaces()).flat().map((each) => each!.address.replace(/%.*$/, ''));
  } catch {
    addresses = addressesFromProc();
  }
  const own = new BlockList();
  for (const each of addresses) own.addAddress(each, isIP(each) === 6 ? 'ipv6' : 'ipv4');
  return own.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === 6) {
    const judged = judgedAs(address);
    if (judged === 'refused') return false;
    if (judged) return !NOT_PUBLIC.check(judged.v4, 'ipv4') && !isOwn(judged.v4);
  }
  return !NOT_PUBLIC.check(address, family === 4 ? 'ipv4' : 'ipv6') && !isOwn(address);
}

/** The hosts and networks an administrator allows although they are not public, from TRUST_MAIL_HOSTS. */
export interface TrustedMailHosts {
  names: Set<string>;
  networks: BlockList;
}

/** Reads a comma-separated list of host names, addresses and CIDR ranges, such as `mail.lan, 192.168.10.0/24`. */
export function trustedMailHosts(list: string[]): TrustedMailHosts {
  const names = new Set<string>();
  const networks = new BlockList();
  for (const entry of list) {
    const [address, prefix] = entry.split('/');
    const family = isIP(address!);
    if (family === 0) {
      names.add(entry.toLowerCase().replace(/\.$/, ''));
    } else if (prefix === undefined) {
      networks.addAddress(address!, family === 4 ? 'ipv4' : 'ipv6');
    } else {
      networks.addSubnet(address!, Number(prefix), family === 4 ? 'ipv4' : 'ipv6');
    }
  }
  return { names, networks };
}

const NOBODY: TrustedMailHosts = { names: new Set(), networks: new BlockList() };
let trusted = NOBODY;

/** Set once at start-up from the configuration. */
export function trustMailHosts(hosts: TrustedMailHosts): void {
  trusted = hosts;
}

export class MailHostRefused extends Error {}

const allowed = (address: string) => isPublicAddress(address) || trusted.networks.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');

/**
 * Where to connect for a mail server named `host`: its address, looked up once and checked, so a name
 * that changes what it points to between the check and the connection cannot slip through. `servername`
 * keeps the name for TLS, so the server's certificate is still checked against it.
 */
export async function mailServerAddress(host: string): Promise<{ host: string; servername?: string }> {
  const name = host.replace(/^\[(.*)\]$/, '$1').toLowerCase().replace(/\.$/, '');
  if (trusted.names.has(name)) return { host: name };
  if (isIP(name)) {
    if (!allowed(name)) throw refused(host);
    return { host: name };
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookup(name, { all: true });
  } catch {
    throw new Error(`The mail server ${host} could not be found.`);
  }
  // Every address must pass: otherwise the name could point at one public and one private address.
  if (addresses.length === 0 || !addresses.every((a) => allowed(a.address))) throw refused(host);
  return { host: addresses[0]!.address, servername: name };
}

function refused(host: string): MailHostRefused {
  // Says nothing about what the name points to: that would itself tell an outsider about the network.
  return new MailHostRefused(filled(say('Dakiya does not connect to {host}: it is not on the public internet. An administrator can allow it with TRUST_MAIL_HOSTS.'), { host }));
}

/** What a guarded request brought back. */
export interface PublicResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** Connects only to addresses on the public internet: every address a name leads to must be public. */
const publicLookup = (hostname: string, options: object, callback: (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void) => {
  dnsLookup(hostname, { all: true }, (err, found) => {
    if (err) return callback(err, '', 0);
    if (found.length === 0 || !found.every((a) => isPublicAddress(a.address))) return callback(refused(hostname), '', 0);
    if ((options as { all?: boolean }).all) return callback(null, found);
    callback(null, found[0]!.address, found[0]!.family);
  });
};

/**
 * A request to an address someone else chose (a sender's picture, their unsubscribe link). It goes only to
 * the public internet, checked as the connection is made, never to this machine or the local network, which
 * also holds for every redirect followed. No cookie, referrer or anything of the reader is sent.
 */
export function requestPublic(
  address: string,
  opts: { method?: 'GET' | 'POST'; body?: string | Buffer; headers?: Record<string, string>; maxBytes?: number; timeoutMs?: number; redirects?: number; protocols?: ('http:' | 'https:')[] } = {},
): Promise<PublicResponse> {
  const url = new URL(address);
  const protocols = opts.protocols ?? ['https:'];
  if (!protocols.includes(url.protocol as 'http:' | 'https:')) return Promise.reject(new Error(`Only ${protocols.map((p) => p.slice(0, -1)).join(' and ')} addresses are used.`));
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (isIP(host) && !isPublicAddress(host)) return Promise.reject(refused(url.hostname));
  const maxBytes = opts.maxBytes ?? 1024 * 1024;
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;

  return new Promise<PublicResponse>((resolveAll, rejectAll) => {
    // A whole-answer limit as well: the timeout below is for silence, and a server sending a byte now and then is never silent.
    const deadline = setTimeout(() => request.destroy(new Error(say('The server did not answer in time.'))), (opts.timeoutMs ?? 10_000) * 3);
    const resolve = (value: PublicResponse | Promise<PublicResponse>) => (clearTimeout(deadline), resolveAll(value));
    const reject = (err: unknown) => (clearTimeout(deadline), rejectAll(err));
    const request = send(
      url,
      {
        method: opts.method ?? 'GET',
        headers: { 'user-agent': 'Dakiya', ...(opts.body !== undefined ? { 'content-length': Buffer.byteLength(opts.body) } : {}), ...opts.headers },
        timeout: opts.timeoutMs ?? 10_000,
        lookup: publicLookup as never,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        if (status >= 300 && status < 400 && location && (opts.redirects ?? 0) > 0) {
          response.resume();
          // Each hop is checked like the first. An address that is not one is a failed request: thrown here, outside the
          // promise, it would end the whole server.
          try {
            resolve(requestPublic(new URL(location, url).toString(), { ...opts, method: 'GET', body: undefined as never, redirects: (opts.redirects ?? 0) - 1 }));
          } catch (err) {
            reject(err);
          }
          return;
        }
        readBounded(request, response, maxBytes, say('The file is too large.')).then((body) => resolve({ status, headers: response.headers, body }), reject);
      },
    );
    request.on('timeout', () => request.destroy(new Error(say('The server did not answer in time.'))));
    request.on('error', reject);
    request.end(opts.body);
  });
}

/** A response's body, up to maxBytes; past that the request is ended with the given reason. */
function readBounded(request: ClientRequest, response: IncomingMessage, maxBytes: number, tooLarge: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) return request.destroy(new Error(tooLarge));
      chunks.push(chunk);
    });
    response.on('end', () => resolve(Buffer.concat(chunks)));
    response.on('error', reject);
    request.on('error', reject);
  });
}

/** Providers known to send people on between their own servers, under these domains. */
const SIGN_IN_DOMAINS = ['icloud.com', 'me.com'];

/** Whether a redirect from one host to another may carry the sign-in with it. */
export function signInMayFollow(from: string, to: string): boolean {
  const a = from.toLowerCase().replace(/\.$/, '');
  const b = to.toLowerCase().replace(/\.$/, '');
  if (a === b) return true;
  const within = (host: string, domain: string) => host === domain || host.endsWith('.' + domain);
  return SIGN_IN_DOMAINS.some((domain) => within(a, domain) && within(b, domain));
}

/** Like publicLookup, but also lets through what an administrator trusts (TRUST_MAIL_HOSTS), as for mail servers. */
const trustedLookup = (hostname: string, options: object, callback: (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void) => {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  dnsLookup(hostname, { all: true }, (err, found) => {
    if (err) return callback(err, '', 0);
    if (found.length === 0 || (!trusted.names.has(name) && !found.every((a) => allowed(a.address)))) return callback(refused(hostname), '', 0);
    if ((options as { all?: boolean }).all) return callback(null, found);
    callback(null, found[0]!.address, found[0]!.family);
  });
};

/**
 * A fetch() for servers a person names (an address book's or a calendar's): the same reach as their mail servers, the
 * public internet and what an administrator trusts, checked as each connection is made (so a name cannot point
 * somewhere else between a check and the connection), and again for every redirect, which is followed with the
 * same method and body, as CalDAV and CardDAV servers expect (iCloud sends people on to their own server).
 */
export async function fetchGuarded(input: string | URL, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}, redirects = 5): Promise<Response> {
  const url = new URL(input);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(say('Only http and https addresses are used.'));
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (isIP(host) && !allowed(host)) throw refused(url.hostname);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const { status, headers, body } = await new Promise<{ status: number; headers: Headers; body: Buffer }>((resolve, reject) => {
    const request = send(
      url,
      {
        method: init.method ?? 'GET',
        headers: { 'user-agent': 'Dakiya', ...(init.body !== undefined ? { 'content-length': String(Buffer.byteLength(init.body)) } : {}), ...init.headers },
        lookup: trustedLookup as never,
        ...(init.signal ? { signal: init.signal } : {}),
      },
      (response) => {
        // An address book or calendar of thousands of entries fits well within this; anything larger is refused.
        readBounded(request, response, 64 * 1024 * 1024, say('The server sent more than Dakiya reads in one answer.')).then((body) => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(response.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
          resolve({ status: response.statusCode ?? 0, headers, body });
        }, reject);
      },
    );
    request.on('error', reject);
    request.end(init.body);
  });
  const location = headers.get('location');
  if ([301, 302, 303, 307, 308].includes(status) && location) {
    if (redirects <= 0) throw new Error(say('The server sent Dakiya round too many redirects.'));
    const next = new URL(location, url);
    // Never from https down to http, which would send the sign-in in the clear.
    if (url.protocol === 'https:' && next.protocol !== 'https:') throw new Error(say('The server redirected to an address that is not https.'));
    const { body: _body, ...withoutBody } = init;
    const keep = status === 303 ? { ...withoutBody, method: 'GET' } : init;
    // The sign-in goes on only to the same server, or between a provider's own servers (iCloud sends
    // contacts.icloud.com on to p42-contacts.icloud.com); never to some other host a server names, even one under the
    // same domain, which on shared hosting (herokuapp.com, github.io) is someone else's.
    const headersOnward = signInMayFollow(url.hostname, next.hostname) ? keep.headers : Object.fromEntries(Object.entries(keep.headers ?? {}).filter(([k]) => k.toLowerCase() !== 'authorization'));
    return fetchGuarded(next, { ...keep, ...(headersOnward ? { headers: headersOnward } : {}) }, redirects - 1);
  }
  return new Response([101, 204, 205, 304].includes(status) ? null : body, { status, headers });
}

/**
 * Sends a sender's one-click unsubscribe (RFC 8058): a POST to an address the sender chose. The address
 * must be https and on the public internet. Redirects are not followed. Resolves with the HTTP status.
 */
export async function postOneClickUnsubscribe(address: string, timeoutMs = 10_000): Promise<number> {
  const response = await requestPublic(address, {
    method: 'POST',
    body: 'List-Unsubscribe=One-Click',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    timeoutMs,
    maxBytes: 64 * 1024,
  });
  return response.status;
}
