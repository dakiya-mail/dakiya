import { X509Certificate } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { Sql } from '../db.js';
import { requestPublic } from './hosts.js';
import { certInfo, certsIn, openssl, withFiles } from './smime.js';

/**
 * Whether an S/MIME certificate has been revoked by the authority that issued it: asked of the authority's OCSP
 * responder when the certificate names one, else read from its revocation list (CRL). The answer must be signed by
 * the authority (or a responder it names), checked against the authorities this server trusts, or it counts for
 * nothing. Kept until the authority says it may change, at most a day; "could not tell" for an hour.
 *
 * The addresses come from the certificate, which came in someone's mail, so they are reached only on the public
 * internet (never this machine or the local network), with nothing of the reader sent. An authority that cannot be
 * reached leaves the certificate as it was, as browsers do: a revocation that cannot be learned is not one.
 */

export type Revocation = 'good' | 'revoked' | 'unknown';

/** Fetches what an authority publishes; in tests, a stand-in. */
export type RevocationFetch = (url: string, opts: { method: 'GET' | 'POST'; body?: Buffer; headers?: Record<string, string>; maxBytes: number }) => Promise<{ status: number; body: Buffer }>;

export const publicRevocationFetch: RevocationFetch = (url, opts) =>
  requestPublic(url, { ...opts, protocols: ['http:', 'https:'], timeoutMs: 6000, redirects: 2 });

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Revocation lists of large authorities run to several megabytes. */
const CRL_MAX = 20 * 1024 * 1024;

/** The http(s) addresses after a label in openssl's text of an extension ("OCSP - URI:", "CA Issuers - URI:", "URI:"). */
function urisAfter(text: string, label: RegExp): string[] {
  return [...text.matchAll(new RegExp(label.source + String.raw`\s*(https?://\S+)`, 'gi'))].map((m) => m[1]!);
}

/** DER or PEM, as PEM: certificates and lists are published either way. */
async function asPem(kind: 'x509' | 'crl', bytes: Buffer): Promise<string | undefined> {
  const text = bytes.toString('latin1');
  if (/-----BEGIN (X509 CRL|CERTIFICATE)-----/.test(text)) return text;
  const run = await openssl([kind, '-inform', 'DER', '-outform', 'PEM'], bytes);
  return run.code === 0 ? run.out.toString('latin1') : undefined;
}

/** An openssl date ("Nov  4 03:35:04 2026 GMT") as a time, when it is one. */
const dateOf = (text: string | undefined) => {
  const at = text ? new Date(text.trim()).getTime() : NaN;
  return Number.isNaN(at) ? undefined : at;
};

export class RevocationChecker {
  constructor(
    private readonly deps: {
      sql: Sql;
      /** This machine's authorities and those an administrator added, as one PEM file's text. */
      trusted: () => Promise<string>;
      fetch?: RevocationFetch;
    },
  ) {}

  private get fetch() {
    return this.deps.fetch ?? publicRevocationFetch;
  }

  /** What is known of these certificates (by fingerprint) without asking anyone: for showing in settings. */
  async known(fingerprints: string[]): Promise<Set<string>> {
    if (fingerprints.length === 0) return new Set();
    const rows = await this.deps.sql<{ fingerprint: string }[]>`SELECT fingerprint FROM smime_revocation WHERE fingerprint = ANY(${fingerprints}) AND status = 'revoked'`;
    return new Set(rows.map((r) => r.fingerprint));
  }

  /**
   * Whether [cert] (PEM) is revoked. [chain] is any other certificates at hand that may include its issuer (those a
   * signed message carried, a .p12's chain); otherwise the issuer is looked for among the trusted authorities and at
   * the address the certificate gives for it.
   */
  async check(cert: string, chain: string[] = []): Promise<Revocation> {
    const info = await certInfo(cert);
    if (!info) return 'unknown';
    const [cached] = await this.deps.sql<{ status: Revocation }[]>`SELECT status FROM smime_revocation WHERE fingerprint = ${info.fingerprint} AND recheck_at > now()`;
    if (cached) return cached.status;
    let found: { status: Revocation; until?: number; how?: string };
    try {
      found = await this.ask(cert, chain);
    } catch {
      found = { status: 'unknown' };
    }
    // Once revoked, always: a revocation is never undone.
    const until = found.status === 'revoked' ? Date.now() + 3650 * DAY : found.status === 'good' ? Math.min(Math.max(found.until ?? 0, Date.now() + HOUR), Date.now() + DAY) : Date.now() + HOUR;
    await this.deps.sql`
      INSERT INTO smime_revocation (fingerprint, status, how, recheck_at) VALUES (${info.fingerprint}, ${found.status}, ${found.how ?? null}, ${new Date(until)})
      ON CONFLICT (fingerprint) DO UPDATE SET status = EXCLUDED.status, how = EXCLUDED.how, checked_at = now(), recheck_at = EXCLUDED.recheck_at
      WHERE smime_revocation.status <> 'revoked'`;
    return found.status;
  }

  private async ask(cert: string, chain: string[]): Promise<{ status: Revocation; until?: number; how?: string }> {
    const text = (await openssl(['x509', '-noout', '-text'], Buffer.from(cert))).out.toString('latin1');
    const ocsp = urisAfter(text, /OCSP - URI:/);
    const crls = urisAfter(text.split(/X509v3 CRL Distribution Points:/)[1]?.split(/X509v3 |Signature Algorithm/)[0] ?? '', /URI:/);
    if (ocsp.length === 0 && crls.length === 0) return { status: 'unknown' };
    const trusted = await this.deps.trusted();
    const issuer = await this.issuerOf(cert, text, chain, trusted);
    if (issuer && ocsp[0]) {
      const answer = await this.askOcsp(cert, issuer, chain, ocsp[0], trusted).catch(() => undefined);
      if (answer && answer.status !== 'unknown') return answer;
    }
    for (const url of crls.slice(0, 2)) {
      const answer = await this.readCrl(cert, issuer, chain, url, trusted).catch(() => undefined);
      if (answer && answer.status !== 'unknown') return answer;
    }
    return { status: 'unknown' };
  }

  /** The certificate that issued [cert]: among those at hand, the trusted authorities, or where the certificate says. */
  private async issuerOf(cert: string, text: string, chain: string[], trusted: string): Promise<string | undefined> {
    const leaf = new X509Certificate(cert);
    // Issued it: named as its issuer, and its key made the certificate's signature.
    const issued = (pem: string) => {
      try {
        const candidate = new X509Certificate(pem);
        return !candidate.publicKey.equals(leaf.publicKey) && leaf.checkIssued(candidate) && leaf.verify(candidate.publicKey);
      } catch {
        return false;
      }
    };
    const near = [...chain, ...certsIn(trusted)].find(issued);
    if (near) return near;
    const at = urisAfter(text, /CA Issuers - URI:/)[0];
    if (!at) return undefined;
    const response = await this.fetch(at, { method: 'GET', maxBytes: 256 * 1024 });
    const pem = response.status === 200 ? certsIn((await asPem('x509', response.body)) ?? '')[0] : undefined;
    return pem && issued(pem) ? pem : undefined;
  }

  /** Asks the authority's OCSP responder, as RFC 6960 has it; its answer is checked against the trusted authorities. */
  private async askOcsp(cert: string, issuer: string, chain: string[], url: string, trusted: string): Promise<{ status: Revocation; until?: number; how: string }> {
    return withFiles({ 'cert.pem': cert, 'issuer.pem': issuer, 'ca.pem': trusted, 'chain.pem': [issuer, ...chain].join('\n') }, async (path) => {
      // Only an authority trusted here is asked: openssl itself believes whoever issued the certificate, so anyone could
      // make an authority and have it say what they like. An ended certificate is still asked about.
      const trustedHere = await openssl(['verify', '-no_check_time', '-purpose', 'any', '-CAfile', path('ca.pem'), '-untrusted', path('chain.pem'), path('cert.pem')]);
      if (trustedHere.code !== 0) return { status: 'unknown', how: 'ocsp' };
      const request = await openssl(['ocsp', '-issuer', path('issuer.pem'), '-cert', path('cert.pem'), '-no_nonce', '-reqout', path('req.der')]);
      if (request.code !== 0) return { status: 'unknown', how: 'ocsp' };
      const response = await this.fetch(url, { method: 'POST', body: await readFile(path('req.der')), headers: { 'content-type': 'application/ocsp-request', accept: 'application/ocsp-response' }, maxBytes: 64 * 1024 });
      if (response.status !== 200) return { status: 'unknown', how: 'ocsp' };
      await writeFile(path('resp.der'), response.body);
      const read = await openssl(['ocsp', '-respin', path('resp.der'), '-issuer', path('issuer.pem'), '-cert', path('cert.pem'), '-CAfile', path('ca.pem'), '-no_nonce']);
      const out = read.out.toString('latin1');
      // Only an answer whose signature holds counts.
      if (read.code !== 0 || !/Response verify OK/i.test(read.err)) return { status: 'unknown', how: 'ocsp' };
      const status = /:\s*revoked/i.test(out) ? 'revoked' : /:\s*good/i.test(out) ? 'good' : 'unknown';
      const next = dateOf(/Next Update:\s*(.+)/i.exec(out)?.[1]);
      return { status, ...(next ? { until: next } : {}), how: 'ocsp' };
    });
  }

  /** Reads the authority's revocation list; the list's signature, and the certificate's chain, are checked with it. */
  private async readCrl(cert: string, issuer: string | undefined, chain: string[], url: string, trusted: string): Promise<{ status: Revocation; until?: number; how: string }> {
    const response = await this.fetch(url, { method: 'GET', maxBytes: CRL_MAX });
    const crl = response.status === 200 ? await asPem('crl', response.body) : undefined;
    if (!crl) return { status: 'unknown', how: 'crl' };
    const untrusted = [...chain, ...(issuer ? [issuer] : [])].join('\n');
    return withFiles({ 'cert.pem': cert, 'crl.pem': crl, 'ca.pem': trusted, 'chain.pem': untrusted || cert }, async (path) => {
      const run = await openssl(['verify', '-crl_check', '-CAfile', path('ca.pem'), '-untrusted', path('chain.pem'), '-CRLfile', path('crl.pem'), '-purpose', 'smimesign', path('cert.pem')]);
      const said = run.out.toString('latin1') + run.err;
      const next = dateOf(/nextUpdate=(.+)/.exec((await openssl(['crl', '-noout', '-nextupdate'], Buffer.from(crl))).out.toString('latin1'))?.[1]);
      if (run.code === 0) return { status: 'good', ...(next ? { until: next } : {}), how: 'crl' };
      if (/certificate revoked/i.test(said)) return { status: 'revoked', how: 'crl' };
      return { status: 'unknown', how: 'crl' };
    });
  }
}
