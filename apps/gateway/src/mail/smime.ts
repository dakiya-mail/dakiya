import { spawn } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { administratorPermissions, allows, completePermissions, type SmimeRoot, type SmimeSignPolicy, type SmimeStatus } from '@dakiya/shared';
import type { SecretBox } from '../crypto.js';
import type { Sql } from '../db.js';
import { RevocationChecker, type RevocationFetch } from './revocation.js';
import { say } from '../said.js';

/**
 * S/MIME: reading signed and encrypted mail, and signing and encrypting what is sent, with certificates.
 *
 * Done by OpenSSL's cms command, which every server Dakiya runs on has. A person's own certificate and private key come
 * from a .p12 file they give; the key is kept sealed with the server's secret (as mail passwords are), so whoever holds
 * the server and its secret could use it; this is what lets mail be opened on the phone as in the browser. A person may
 * instead keep their key in a browser only (`in_browser`): the server then holds its certificate alone, the browser
 * opens mail encrypted to it and signs what is sent from it, and the server encrypts, checks signers' certificates
 * and sends. Others' certificates are learned from the signed mail they send, or given by hand.
 */

const CA_FILES = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/cert.pem'];
const caFile = () => CA_FILES.find((f) => existsSync(f));

/** This machine's trusted authorities, read once. */
let systemRoots: string | undefined;
export const systemCas = () => {
  if (systemRoots === undefined) {
    const file = caFile();
    systemRoots = file ? readFileSync(file, 'utf8') : '';
  }
  return systemRoots;
};

/** A root an administrator added, as it is kept in the settings. */
export interface StoredRoot extends SmimeRoot {
  pem: string;
}

export const SIGN_POLICIES: readonly SmimeSignPolicy[] = ['off', 'available', 'required'];

interface Run {
  code: number;
  out: Buffer;
  err: string;
}

/** Runs openssl with these arguments and this input; never through a shell. */
export function openssl(args: string[], input?: Buffer, env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn('openssl', args, { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8') });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? Buffer.alloc(0));
  });
}

/** A working folder only this process can read, for the few files openssl needs by name, gone afterwards. */
export async function withFiles<T>(files: Record<string, string | Buffer>, work: (path: (name: string) => string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'dakiya-smime-'));
  try {
    for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body, { mode: 0o600 });
    return await work((name) => join(dir, name));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const PEM_CERTS = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
export const certsIn = (pem: string) => pem.match(PEM_CERTS) ?? [];

export interface CertInfo {
  emails: string[];
  subject: string;
  notAfter: Date;
  fingerprint: string;
}

/** The addresses a certificate is for, who it names, when it ends, and its fingerprint. */
export async function certInfo(pem: string): Promise<CertInfo | undefined> {
  const run = await openssl(['x509', '-noout', '-subject', '-email', '-nameopt', 'RFC2253'], Buffer.from(pem));
  if (run.code !== 0) return undefined;
  const text = run.out.toString('utf8');
  // Read from the certificate itself: in openssl's words, the subject comes first and could say another's fingerprint.
  let read: X509Certificate;
  try {
    read = new X509Certificate(pem);
  } catch {
    return undefined;
  }
  const notAfter = new Date(read.validTo);
  const fingerprint = read.fingerprint256.replace(/:/g, '').toLowerCase();
  const subject = /subject=(.+)/.exec(text)?.[1]?.trim() ?? '';
  // -email lists the subject's emailAddress and every rfc822Name in subjectAltName, a line each.
  const emails = [...new Set(text.split('\n').map((l) => l.trim().toLowerCase()).filter((l) => /^[^\s=@]+@[^\s=@]+\.[^\s=@]+$/.test(l)))];
  if (Number.isNaN(notAfter.getTime()) || !fingerprint) return undefined;
  return { emails, subject, notAfter, fingerprint };
}

/** The header block and the body of a message, split at the first empty line. */
function splitMessage(raw: Buffer): { head: string; body: Buffer } {
  const text = raw.toString('latin1');
  const at = text.search(/\r?\n\r?\n/);
  if (at < 0) return { head: text, body: Buffer.alloc(0) };
  const gap = /\r?\n\r?\n/.exec(text.slice(at))![0].length;
  return { head: text.slice(0, at), body: raw.subarray(at + gap) };
}

const CONTENT_HEADERS = /^(content-[\w-]+|mime-version)\s*:/i;
/** The header lines, each with its folded continuation. */
const headerLines = (head: string) => head.split(/\r?\n(?![ \t])/).filter(Boolean);

/** The outer headers (From, To, Subject…) on top of an inner MIME entity's own content headers and body. */
function merge(outerHead: string, inner: Buffer): Buffer {
  const keep = headerLines(outerHead).filter((line) => !CONTENT_HEADERS.test(line));
  const { head, body } = splitMessage(inner);
  const content = headerLines(head).filter((line) => CONTENT_HEADERS.test(line) && !/^mime-version/i.test(line));
  return Buffer.concat([Buffer.from([...keep, 'MIME-Version: 1.0', ...content].join('\r\n') + '\r\n\r\n', 'latin1'), body]);
}

/** What kind of S/MIME a message is, from its top Content-Type. */
export function smimeKind(raw: Buffer): 'signed' | 'enveloped' | 'opaque-signed' | undefined {
  const { head } = splitMessage(raw.subarray(0, 64 * 1024));
  const type = headerLines(head).find((l) => /^content-type\s*:/i.test(l))?.replace(/\s+/g, ' ').toLowerCase() ?? '';
  if (type.includes('multipart/signed') && /protocol="?application\/(x-)?pkcs7-signature/.test(type)) return 'signed';
  if (/application\/(x-)?pkcs7-mime/.test(type)) return /smime-type="?signed-data/.test(type) ? 'opaque-signed' : 'enveloped';
  return undefined;
}

export interface SmimeDeps {
  sql: Sql;
  secrets: SecretBox;
  /** Where authorities' revocation answers are fetched; the public internet only, unless a test stands in. */
  revocationFetch?: RevocationFetch;
}

interface OwnKey {
  id: string;
  cert_pem: string;
  chain_pem: string;
  /** Empty for a key kept in a browser only. */
  key_sealed: string;
  emails: string[];
  fingerprint: string;
  in_browser: boolean;
}

/** A signer's certificate as checked: whether it chains to a trusted authority, has been revoked, and whom it names. */
interface Checked {
  status: 'valid' | 'untrusted' | 'invalid' | 'revoked';
  emails: string[];
  cert?: string;
  fingerprint?: string;
}

/** What wrapping a message for sending came to: the message, or why not. */
export type Wrapped =
  | { raw: Buffer }
  | { problem: 'no_key' | 'no_cert' | 'own_revoked' | 'revoked' | 'bad_signature'; missing?: string[] }
  /** Signed with a key kept in a browser: what the browser is to sign, exactly, before it is sent again. */
  | { problem: 'sign_in_browser'; entity: Buffer };

/** A key's public half, as openssl writes it from the key or from its certificate. */
async function publicHalf(args: string[], pem: string): Promise<string | undefined> {
  const run = await openssl(args, Buffer.from(pem));
  return run.code === 0 ? run.out.toString('utf8').trim() || undefined : undefined;
}

export class Smime {
  /** Whether certificates have been revoked, asked of the authorities that issued them. */
  readonly revocation: RevocationChecker;

  /** Told when someone's own keys are added or taken away: the search index opens their encrypted mail again. */
  private readonly listeners: ((userId: string) => void)[] = [];

  onKeysChanged(listener: (userId: string) => void): void {
    this.listeners.push(listener);
  }

  keysChanged(userId: string): void {
    for (const listener of this.listeners) listener(userId);
  }

  constructor(private readonly deps: SmimeDeps) {
    this.revocation = new RevocationChecker({ sql: deps.sql, trusted: async () => [systemCas(), ...(await this.roots()).map((r) => r.pem)].join('\n'), ...(deps.revocationFetch ? { fetch: deps.revocationFetch } : {}) });
  }

  /** Takes in a .p12 file: the person's certificate, its chain, and its key, which is kept sealed. */
  async importPkcs12(userId: string, p12: Buffer, password: string): Promise<{ ok: true; info: CertInfo } | { ok: false; problem: string }> {
    const read = async (args: string[]) => {
      for (const legacy of [[], ['-legacy']]) {
        const run = await openssl(['pkcs12', '-passin', 'env:P12_PASSWORD', ...legacy, ...args], p12, { P12_PASSWORD: password });
        if (run.code === 0) return run.out.toString('utf8');
        if (/mac verify failure|invalid password/i.test(run.err)) return null;
      }
      return undefined;
    };
    const leaf = await read(['-nokeys', '-clcerts']);
    if (leaf === null) return { ok: false, problem: say('That password does not open the file.') };
    const key = await read(['-nocerts', '-nodes']);
    const chain = (await read(['-nokeys', '-cacerts'])) ?? '';
    const keyPem = key?.match(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/)?.[0];
    // The certificate the key is for: a file can be made to hold a key beside someone else's certificate, which is public,
    // and would then pass for them here.
    const half = keyPem ? await publicHalf(['pkey', '-pubout'], keyPem) : undefined;
    let cert: string | undefined;
    for (const candidate of half && leaf ? certsIn(leaf) : []) if ((await publicHalf(['x509', '-noout', '-pubkey'], candidate)) === half) { cert = candidate; break; }
    if (!cert || !keyPem) return { ok: false, problem: say('That file holds no certificate with its private key. Export it from where it is kept as a .p12 with its key.') };
    const info = await certInfo(cert);
    if (!info) return { ok: false, problem: say('The certificate in that file could not be read.') };
    if (info.emails.length === 0) return { ok: false, problem: say('That certificate names no email address, so it cannot sign or open mail.') };
    if ((await this.revocation.check(cert, certsIn(chain))) === 'revoked') return { ok: false, problem: say('That certificate has been revoked by the authority that issued it. Ask it for a new one.') };
    await this.deps.sql`
      INSERT INTO smime_keys (user_id, emails, subject, cert_pem, chain_pem, key_sealed, not_after, fingerprint)
      VALUES (${userId}, ${info.emails}, ${info.subject}, ${cert}, ${certsIn(chain).join('\n')}, ${this.deps.secrets.seal(keyPem, 'smime')}, ${info.notAfter}, ${info.fingerprint})
      ON CONFLICT (user_id, fingerprint) DO UPDATE SET key_sealed = EXCLUDED.key_sealed, chain_pem = EXCLUDED.chain_pem, in_browser = false`;
    // One's own certificate is also how one's Sent copy is encrypted to oneself.
    for (const email of info.emails) await this.remember(userId, email, cert, info);
    this.keysChanged(userId);
    return { ok: true, info };
  }

  /**
   * One's own certificate whose key is kept in a browser only, as that browser read it from the .p12 file: the server
   * keeps the certificate and its chain, never the key. The same certificate kept here with its key before is kept
   * from now on without it.
   */
  async addBrowserKey(userId: string, certPem: string, chainPems: string[]): Promise<{ ok: true; info: CertInfo } | { ok: false; problem: string }> {
    const cert = certsIn(certPem)[0];
    const chain = chainPems.flatMap(certsIn);
    const info = cert ? await certInfo(cert) : undefined;
    if (!cert || !info) return { ok: false, problem: say('The certificate in that file could not be read.') };
    if (info.emails.length === 0) return { ok: false, problem: say('That certificate names no email address, so it cannot sign or open mail.') };
    if (info.notAfter.getTime() < Date.now()) return { ok: false, problem: say('That certificate has run out.') };
    if ((await this.revocation.check(cert, chain)) === 'revoked') return { ok: false, problem: say('That certificate has been revoked by the authority that issued it. Ask it for a new one.') };
    await this.deps.sql`
      INSERT INTO smime_keys (user_id, emails, subject, cert_pem, chain_pem, key_sealed, not_after, fingerprint, in_browser)
      VALUES (${userId}, ${info.emails}, ${info.subject}, ${cert}, ${chain.join('\n')}, '', ${info.notAfter}, ${info.fingerprint}, true)
      ON CONFLICT (user_id, fingerprint) DO UPDATE SET key_sealed = '', chain_pem = EXCLUDED.chain_pem, in_browser = true`;
    for (const email of info.emails) await this.remember(userId, email, cert, info);
    this.keysChanged(userId);
    return { ok: true, info };
  }

  /**
   * Keeps a certificate for someone, to encrypt to them; a newer one for the same address replaces it, unless
   * `replace` is false (a certificate anyone could have made, which never takes the place of one already kept).
   */
  async remember(userId: string, email: string, pem: string, known?: CertInfo, replace = true): Promise<void> {
    const info = known ?? (await certInfo(pem));
    if (!info || info.notAfter.getTime() < Date.now()) return;
    await this.deps.sql`
      INSERT INTO smime_certs (user_id, email, cert_pem, not_after, fingerprint) VALUES (${userId}, ${email.toLowerCase()}, ${pem}, ${info.notAfter}, ${info.fingerprint})
      ON CONFLICT (user_id, email) DO UPDATE SET cert_pem = EXCLUDED.cert_pem, not_after = EXCLUDED.not_after, fingerprint = EXCLUDED.fingerprint, updated_at = now()
      WHERE ${replace} AND smime_certs.not_after <= EXCLUDED.not_after`;
  }

  /** What an administrator set for signing. */
  async policy(): Promise<SmimeSignPolicy> {
    const [row] = await this.deps.sql<{ value: unknown }[]>`SELECT value FROM settings WHERE key = 'smime_policy'`;
    return SIGN_POLICIES.includes(row?.value as SmimeSignPolicy) ? (row!.value as SmimeSignPolicy) : 'off';
  }

  /** The roots an administrator added, trusted for signatures besides this machine's own. */
  async roots(): Promise<StoredRoot[]> {
    const [row] = await this.deps.sql<{ value: unknown }[]>`SELECT value FROM settings WHERE key = 'smime_roots'`;
    return Array.isArray(row?.value) ? (row.value as StoredRoot[]) : [];
  }

  /** Whether someone's role lets them sign and encrypt, and what the administrator set for signing. */
  async rules(userId: string): Promise<{ allowed: boolean; policy: SmimeSignPolicy }> {
    const [row] = await this.deps.sql<{ built_in: boolean; permissions: Record<string, unknown>; smime_off: boolean }[]>`
      SELECT r.built_in, r.permissions, u.smime_off FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ${userId}`;
    const permissions = row ? (row.built_in ? administratorPermissions() : completePermissions(row.permissions)) : undefined;
    return { allowed: permissions && !row!.smime_off ? allows(permissions, 'smime', 'edit') : false, policy: await this.policy() };
  }

  /** Whether someone keeps any key of theirs in a browser only; given an address, whether the key that signs for it is. */
  async signsInBrowser(userId: string, address?: string): Promise<boolean> {
    const keys = await this.keys(userId);
    if (address === undefined) return keys.some((k) => k.in_browser);
    return keys.find((k) => k.emails.includes(address.toLowerCase()))?.in_browser ?? false;
  }

  /** Whether someone has a certificate and key of their own for this address. */
  async hasKey(userId: string, address: string): Promise<boolean> {
    return (await this.keys(userId)).some((k) => k.emails.includes(address.toLowerCase()));
  }

  private async keys(userId: string): Promise<OwnKey[]> {
    return this.deps.sql<OwnKey[]>`
      SELECT id, cert_pem, chain_pem, key_sealed, emails, fingerprint, in_browser FROM smime_keys WHERE user_id = ${userId} ORDER BY not_after DESC`;
  }

  /**
   * Opens a message for reading: decrypted with the person's own key when it is encrypted, its signature checked when
   * it is signed, layer by layer. The result is the message as it was before it was wrapped, under its own headers,
   * with what was found; mail without S/MIME comes back as it was. `fromVerified` says the sender's domain passed DMARC.
   */
  async open(raw: Buffer, userId: string, fromAddress?: string, fromVerified = false): Promise<{ raw: Buffer; status?: SmimeStatus }> {
    let current = raw;
    const status: SmimeStatus = { encrypted: false };
    for (let layer = 0; layer < 4; layer++) {
      const kind = smimeKind(current);
      if (!kind) break;
      const { head } = splitMessage(current);
      if (kind === 'enveloped') {
        status.encrypted = true;
        const inner = await this.decrypt(current, userId);
        // Not opened here: perhaps by a key its reader keeps in a browser, which opens it there.
        if (!inner) return { raw: current, status: { ...status, problem: (await this.keys(userId)).some((k) => k.in_browser) ? 'in_browser' : 'not_for_you' } };
        current = merge(head, inner);
        continue;
      }
      const checked = await this.verify(current, kind === 'opaque-signed');
      status.signed = { status: checked.status, ...(checked.signer ? { signer: checked.signer } : {}), matchesSender: Boolean(fromAddress && checked.emails.includes(fromAddress.toLowerCase())) };
      await this.learn(userId, checked, fromAddress, fromVerified);
      if (!checked.content) break;
      current = merge(head, checked.content);
    }
    return status.encrypted || status.signed || status.problem ? { raw: current, status } : { raw };
  }

  /**
   * Learns a signer's certificate, to encrypt to them. One from a trusted authority is for the addresses it names,
   * whoever sent it. One anyone could have made (untrusted) could name anyone's address, and would have mail meant for
   * them encrypted to whoever made it: it is kept only for the sender's own address, only when DMARC shows the mail is
   * from that domain, and never in place of a certificate already kept.
   */
  private async learn(userId: string, checked: Checked, fromAddress: string | undefined, fromVerified: boolean): Promise<void> {
    const from = fromAddress?.toLowerCase();
    if (checked.cert && checked.status === 'valid') for (const email of checked.emails) await this.remember(userId, email, checked.cert);
    if (checked.cert && checked.status === 'untrusted' && from && fromVerified && checked.emails.includes(from)) await this.remember(userId, from, checked.cert, undefined, false);
    // A revoked certificate is not encrypted to again, though it was learned before.
    if (checked.status === 'revoked' && checked.fingerprint) await this.deps.sql`DELETE FROM smime_certs WHERE user_id = ${userId} AND fingerprint = ${checked.fingerprint}`;
  }

  /**
   * The certificate of whoever signed a message opened in a browser (with a key kept there): the browser has checked
   * that the signature holds, and gives the certificates it carried, the signer's first; never the message. Says
   * whether it is from an authority this server trusts and has not been revoked, and learns it as signed mail opened
   * here teaches it.
   */
  async checkSigner(userId: string, certificates: string[], fromAddress?: string, fromVerified = false): Promise<NonNullable<SmimeStatus['signed']>> {
    const [cert, ...carried] = certificates.flatMap(certsIn);
    const info = cert ? await certInfo(cert) : undefined;
    if (!cert || !info) return { status: 'invalid', matchesSender: false };
    const added = (await this.roots()).map((r) => r.pem);
    const trusted = await withFiles({ 'signer.pem': cert, 'carried.pem': carried.join('\n'), ...(added.length ? { 'ca.pem': [systemCas(), ...added].join('\n') } : {}) }, (path) => {
      const ca = added.length ? path('ca.pem') : caFile();
      return openssl(['verify', '-purpose', 'smimesign', ...(ca ? ['-CAfile', ca] : []), ...(carried.length ? ['-untrusted', path('carried.pem')] : []), path('signer.pem')]);
    });
    let status: Checked['status'] = trusted.code === 0 ? 'valid' : 'untrusted';
    if (status === 'valid' && (await this.revocation.check(cert, carried)) === 'revoked') status = 'revoked';
    await this.learn(userId, { status, emails: info.emails, cert, fingerprint: info.fingerprint }, fromAddress, fromVerified);
    return { status, ...(info.emails[0] ? { signer: info.emails[0] } : {}), matchesSender: Boolean(fromAddress && info.emails.includes(fromAddress.toLowerCase())) };
  }

  private async decrypt(raw: Buffer, userId: string): Promise<Buffer | undefined> {
    for (const key of await this.keys(userId)) {
      if (key.in_browser) continue;
      const out = await this.decryptWith(key, raw);
      if (out) return out;
    }
    return undefined;
  }

  /** Decrypts with one key; undefined when the message was not encrypted to it, or its seal cannot be opened. */
  private async decryptWith(key: Pick<OwnKey, 'cert_pem' | 'key_sealed'>, raw: Buffer): Promise<Buffer | undefined> {
    let keyPem: string;
    try {
      keyPem = this.deps.secrets.open(key.key_sealed, 'smime');
    } catch {
      return undefined;
    }
    const out = await withFiles({ 'key.pem': keyPem, 'cert.pem': key.cert_pem }, (path) =>
      openssl(['cms', '-decrypt', '-inform', 'SMIME', '-inkey', path('key.pem'), '-recip', path('cert.pem')], raw),
    );
    return out.code === 0 ? out.out : undefined;
  }

  /**
   * Opens encrypted mail for the search index: decrypted with every key of the people who have the account, to find
   * whose keys open it (by fingerprint), so its words are found only by them. Nothing else is done: signatures are
   * unwrapped, not checked, so no certificate is learned or asked about. Undefined when it is not encrypted, or no
   * key of theirs opens it.
   */
  async openForSearch(raw: Buffer, accountId: string): Promise<{ raw: Buffer; fingerprints: string[] } | undefined> {
    const held = await this.deps.sql<(Pick<OwnKey, 'cert_pem' | 'key_sealed'> & { fingerprint: string })[]>`
      SELECT k.cert_pem, k.key_sealed, k.fingerprint FROM smime_keys k
      WHERE k.user_id IN (SELECT user_id FROM account_access WHERE account_id = ${accountId}) AND NOT k.in_browser`;
    // The same key may be held by two people: tried once.
    const keys = [...new Map(held.map((key) => [key.fingerprint, key])).values()];
    if (keys.length === 0) return undefined;
    let current = raw;
    let opened: string[] | undefined;
    for (let layer = 0; layer < 4; layer++) {
      const kind = smimeKind(current);
      if (!kind) break;
      const { head, body } = splitMessage(current);
      if (kind === 'enveloped') {
        let inner: Buffer | undefined;
        const by: string[] = [];
        for (const key of keys) {
          const out = await this.decryptWith(key, current);
          if (!out) continue;
          by.push(key.fingerprint);
          inner ??= out;
        }
        if (!inner) return undefined;
        // Encrypted twice over: found by those whose keys open every layer.
        opened = opened ? opened.filter((fingerprint) => by.includes(fingerprint)) : by;
        current = merge(head, inner);
        continue;
      }
      const content =
        kind === 'opaque-signed'
          ? await openssl(['cms', '-verify', '-inform', 'SMIME', '-noverify'], current).then((out) => (out.code === 0 ? out.out : undefined))
          : firstPart(current, body);
      if (!content) break;
      current = merge(head, content);
    }
    return opened?.length ? { raw: current, fingerprints: opened } : undefined;
  }

  /** Checks a signature: the content as signed, whether it holds and chains to a trusted authority, and who signed. */
  private async verify(raw: Buffer, opaque: boolean): Promise<Checked & { content?: Buffer; signer?: string }> {
    // This machine's authorities, and any an administrator added (an organisation's own, say).
    const added = (await this.roots()).map((r) => r.pem);
    return withFiles(added.length ? { 'ca.pem': [systemCas(), ...added].join('\n') } : {}, async (path) => {
      const ca = added.length ? path('ca.pem') : caFile();
      const trusted = await openssl(['cms', '-verify', '-inform', 'SMIME', ...(ca ? ['-CAfile', ca] : []), '-purpose', 'smimesign', '-signer', path('signer.pem'), '-certsout', path('carried.pem')], raw);
      let status: 'valid' | 'untrusted' | 'invalid' | 'revoked' = 'valid';
      let content = trusted.code === 0 ? trusted.out : undefined;
      if (trusted.code !== 0) {
        // Whole and unchanged, but not from an authority this server trusts (a self-made certificate), or broken.
        const intact = await openssl(['cms', '-verify', '-inform', 'SMIME', '-noverify', '-signer', path('signer.pem')], raw);
        status = intact.code === 0 ? 'untrusted' : 'invalid';
        content = intact.code === 0 ? intact.out : undefined;
      }
      if (!content && !opaque) {
        // A detached signature that does not hold: the message is still readable from its first part.
        const { body } = splitMessage(raw);
        content = firstPart(raw, body);
      }
      let cert: string | undefined;
      try {
        cert = certsIn(await readFile(path('signer.pem'), 'utf8'))[0];
      } catch {
        cert = undefined;
      }
      const info = cert ? await certInfo(cert) : undefined;
      // From a trusted authority: whether it has revoked the certificate since. Only such authorities' answers can be checked.
      if (status === 'valid' && cert) {
        const carried = certsIn(await readFile(path('carried.pem'), 'utf8').catch(() => ''));
        if ((await this.revocation.check(cert, carried)) === 'revoked') status = 'revoked';
      }
      return { status, ...(content ? { content } : {}), ...(info?.emails[0] ? { signer: info.emails[0] } : {}), emails: info?.emails ?? [], ...(cert ? { cert } : {}), ...(info ? { fingerprint: info.fingerprint } : {}) };
    });
  }

  /**
   * Wraps a message about to be sent: signed with the sender's own certificate, encrypted to every recipient (and to
   * the sender, so the Sent copy can be read), or both: signed first, then encrypted. Says who has no certificate
   * when encrypting is asked for, rather than sending without it.
   *
   * A key kept in a browser signs there: asked without `signed`, this gives back what is to be signed; asked again
   * with that and the browser's signature (detached, DER), the signature is checked against it and the sender's
   * certificate and sent with it, whatever this build of the message came to.
   */
  async wrap(
    raw: Buffer,
    userId: string,
    from: string,
    recipients: string[],
    want: { sign: boolean; encrypt: boolean },
    signed?: { entity: Buffer; signature: Buffer },
  ): Promise<Wrapped> {
    const { head, body } = splitMessage(raw);
    // In canonical form (RFC 8551): every line ending CRLF. A plain-text part keeps the bare line feeds it was written
    // with, which the mail server turns into CRLF on the way: signed as they were, the signature would hold for
    // nobody who receives it.
    let entity: Buffer = canonical(Buffer.concat([Buffer.from(headerLines(head).filter((l) => CONTENT_HEADERS.test(l) && !/^mime-version/i.test(l)).join('\r\n') + '\r\n\r\n', 'latin1'), body]));
    const outer = headerLines(head).filter((l) => !CONTENT_HEADERS.test(l)).join('\r\n');
    if (want.sign) {
      const key = (await this.keys(userId)).find((k) => k.emails.includes(from.toLowerCase()));
      if (!key) return { problem: 'no_key' };
      if ((await this.revocation.check(key.cert_pem, certsIn(key.chain_pem ?? ''))) === 'revoked') return { problem: 'own_revoked' };
      if (key.in_browser) {
        if (!signed) return { problem: 'sign_in_browser', entity };
        if (!(await signedBy(signed, key.fingerprint))) return { problem: 'bad_signature' };
        entity = multipartSigned(signed.entity, signed.signature);
      } else {
        const made = await withFiles({ 'key.pem': this.deps.secrets.open(key.key_sealed, 'smime'), 'cert.pem': key.cert_pem, 'chain.pem': key.chain_pem || '' }, (path) =>
          openssl(['cms', '-sign', '-md', 'sha256', '-signer', path('cert.pem'), '-inkey', path('key.pem'), ...(key.chain_pem ? ['-certfile', path('chain.pem')] : []), '-outform', 'SMIME', '-binary'], entity),
        );
        if (made.code !== 0) throw new Error(`signing failed: ${made.err.trim().split('\n')[0]}`);
        entity = stripMimeVersion(made.out);
      }
    }
    if (want.encrypt) {
      const wanted = [...new Set([...recipients, from].map((r) => r.toLowerCase()))];
      const rows = await this.deps.sql<{ email: string; cert_pem: string }[]>`
        SELECT email, cert_pem FROM smime_certs WHERE user_id = ${userId} AND email = ANY(${wanted}) AND not_after > now()`;
      const missing = wanted.filter((w) => !rows.some((r) => r.email === w));
      if (missing.length) return { problem: 'no_cert', missing };
      // Never to a certificate its authority has revoked (its key lost or stolen, say); it is forgotten.
      const revoked: string[] = [];
      for (const row of rows) if ((await this.revocation.check(row.cert_pem)) === 'revoked') revoked.push(row.email);
      if (revoked.length) {
        await this.deps.sql`DELETE FROM smime_certs WHERE user_id = ${userId} AND email = ANY(${revoked})`;
        return { problem: 'revoked', missing: revoked };
      }
      const files = Object.fromEntries(rows.map((r, i) => [`r${i}.pem`, r.cert_pem]));
      const encrypted = await withFiles(files, (path) => openssl(['cms', '-encrypt', '-aes-256-cbc', '-outform', 'SMIME', ...rows.map((_, i) => path(`r${i}.pem`))], entity));
      if (encrypted.code !== 0) throw new Error(`encrypting failed: ${encrypted.err.trim().split('\n')[0]}`);
      entity = stripMimeVersion(encrypted.out);
    }
    return { raw: Buffer.concat([Buffer.from(outer + '\r\nMIME-Version: 1.0\r\n', 'latin1'), entity]) };
  }
}

/** Bytes with every line ending CRLF, as S/MIME signs and as SMTP carries them. */
function canonical(bytes: Buffer): Buffer {
  return Buffer.from(bytes.toString('latin1').replace(/\r\n|\r|\n/g, '\r\n'), 'latin1');
}

/** Whether a detached signature (DER) holds for these bytes and was made by the certificate with this fingerprint. */
async function signedBy(signed: { entity: Buffer; signature: Buffer }, fingerprint: string): Promise<boolean> {
  return withFiles({ 'entity.bin': signed.entity, 'signature.der': signed.signature }, async (path) => {
    const run = await openssl(['cms', '-verify', '-binary', '-noverify', '-inform', 'DER', '-in', path('signature.der'), '-content', path('entity.bin'), '-signer', path('signer.pem'), '-out', path('out.bin')]);
    if (run.code !== 0) return false;
    const cert = certsIn(await readFile(path('signer.pem'), 'utf8').catch(() => ''))[0];
    return Boolean(cert && (await certInfo(cert))?.fingerprint === fingerprint);
  });
}

/** A signed message (RFC 8551) from the content and a detached signature made elsewhere: the content as it was signed. */
function multipartSigned(entity: Buffer, signature: Buffer): Buffer {
  const boundary = `----=_Signed_${randomUUID().replace(/-/g, '')}`;
  const lines = signature.toString('base64').replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
  return Buffer.concat([
    Buffer.from(`Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg="sha-256"; boundary="${boundary}"\r\n\r\nThis is a signed message in MIME format.\r\n\r\n--${boundary}\r\n`, 'latin1'),
    entity,
    Buffer.from(
      `\r\n--${boundary}\r\nContent-Type: application/pkcs7-signature; name="smime.p7s"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="smime.p7s"\r\n\r\n${lines}\r\n\r\n--${boundary}--\r\n`,
      'latin1',
    ),
  ]);
}

/** openssl's output starts with its own MIME-Version line; the outer headers carry one already. */
function stripMimeVersion(out: Buffer): Buffer {
  const text = out.toString('latin1');
  return Buffer.from(text.replace(/^MIME-Version: 1\.0\r?\n/i, ''), 'latin1');
}

/** The first part of a multipart/signed message, as it stands, for when its signature cannot be checked. */
function firstPart(raw: Buffer, body: Buffer): Buffer | undefined {
  const { head } = splitMessage(raw);
  const boundary = /boundary="?([^";\r\n]+)"?/i.exec(head)?.[1];
  if (!boundary) return undefined;
  const text = body.toString('latin1');
  const start = text.indexOf(`--${boundary}`);
  const next = text.indexOf(`\r\n--${boundary}`, start + 2) >= 0 ? text.indexOf(`\r\n--${boundary}`, start + 2) : text.indexOf(`\n--${boundary}`, start + 2);
  if (start < 0 || next < 0) return undefined;
  const part = text.slice(start + boundary.length + 2, next).replace(/^\r?\n/, '');
  return Buffer.from(part, 'latin1');
}
