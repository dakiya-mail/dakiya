import forge from 'node-forge';
import { t } from './i18n';

/**
 * S/MIME in the browser, for a key its owner keeps here only (the server holds its certificate, never the key):
 * reading the .p12 file it comes in, opening mail encrypted to it, checking the signatures inside, and signing what is
 * sent. Loaded only when needed. Keys are RSA (node-forge does the RSA); signatures from others, RSA or elliptic-curve,
 * are checked with the browser's own WebCrypto. Whether a signer's certificate is from a trusted authority is asked of
 * the server, given the certificates only.
 */

/** A certificate and its key as read from a .p12 file. */
export interface KeyFile {
  certPem: string;
  chainPems: string[];
  /** The private key (PKCS #1 PEM). Kept sealed in this browser, never sent anywhere. */
  keyPem: string;
  emails: string[];
  /** SHA-256 of the certificate, hex, as the server writes it. */
  fingerprint: string;
  notAfter: string;
}

/** A key as it is used here: its certificate and the private key. */
export type HeldKey = Pick<KeyFile, 'certPem' | 'chainPems' | 'keyPem' | 'fingerprint' | 'emails'>;

/** Something a person should be told: the message is in their language already. */
export class SmimeProblem extends Error {}

const binary = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return out;
};
const fromBinary = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const base64 = (bytes: Uint8Array) => btoa(binary(bytes));
const fromBase64 = (text: string) => fromBinary(atob(text.replace(/[^A-Za-z0-9+/=]/g, '')));
const pem = (der: Uint8Array) => `-----BEGIN CERTIFICATE-----\n${base64(der).replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`;
/** A copy in an ArrayBuffer of its own, as WebCrypto wants. */
const buffer = (bytes: Uint8Array): ArrayBuffer => new Uint8Array(bytes).buffer;

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer(bytes))));
}

/** The addresses a certificate is for: its subject's emailAddress and the rfc822Names among its other names. */
function emailsOf(cert: forge.pki.Certificate): string[] {
  const found: string[] = [];
  const subject = cert.subject.getField('E') as { value?: string } | null;
  if (subject?.value) found.push(subject.value);
  const alt = cert.getExtension('subjectAltName') as { altNames?: { type: number; value: string }[] } | null;
  for (const name of alt?.altNames ?? []) if (name.type === 1) found.push(name.value);
  return [...new Set(found.map((e) => e.trim().toLowerCase()).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))];
}

/** Reads a .p12 (PKCS #12) file: the certificate with its RSA key, and the authorities' certificates with it. */
export async function readKeyFile(bytes: Uint8Array, password: string): Promise<KeyFile> {
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(binary(bytes)), password);
  } catch (err) {
    const said = err instanceof Error ? err.message : '';
    if (/invalid password|mac could not be verified/i.test(said)) throw new SmimeProblem(t('That password does not open the file.'));
    if (/not rsa|private key|public key/i.test(said)) throw new SmimeProblem(t('Only an RSA key can be kept in the browser, and this one is not. Keep it on the server instead.'));
    throw new SmimeProblem(t('That file could not be read as a .p12 file.'));
  }
  const bags = (type: string) => p12.getBags({ bagType: type })[type] ?? [];
  const key = [...bags(forge.pki.oids.pkcs8ShroudedKeyBag!), ...bags(forge.pki.oids.keyBag!)].map((b) => b.key).find(Boolean) as forge.pki.rsa.PrivateKey | undefined;
  const certs = bags(forge.pki.oids.certBag!).map((b) => b.cert).filter((c): c is forge.pki.Certificate => Boolean(c));
  if (!key) throw new SmimeProblem(t('That file holds no certificate with its private key. Export it from where it is kept as a .p12 with its key.'));
  // The certificate whose public key is the key's; the others are its authorities'.
  const own = certs.find((c) => (c.publicKey as forge.pki.rsa.PublicKey).n?.equals(key.n));
  if (!own) throw new SmimeProblem(t('That file holds no certificate with its private key. Export it from where it is kept as a .p12 with its key.'));
  const emails = emailsOf(own);
  if (emails.length === 0) throw new SmimeProblem(t('That certificate names no email address, so it cannot sign or open mail.'));
  if (own.validity.notAfter.getTime() < Date.now()) throw new SmimeProblem(t('That certificate has run out.'));
  const der = fromBinary(forge.asn1.toDer(forge.pki.certificateToAsn1(own)).getBytes());
  return {
    certPem: pem(der),
    chainPems: certs.filter((c) => c !== own).map((c) => forge.pki.certificateToPem(c)),
    keyPem: forge.pki.privateKeyToPem(key),
    emails,
    fingerprint: await sha256Hex(der),
    notAfter: own.validity.notAfter.toISOString(),
  };
}

/**
 * Signs content as S/MIME does (RFC 8551): a detached CMS signature with SHA-256, carrying the certificate and its
 * chain, over exactly these bytes. Gives the signature (DER).
 */
export function signDetached(key: Pick<HeldKey, 'certPem' | 'chainPems' | 'keyPem'>, content: Uint8Array): Uint8Array {
  const cert = forge.pki.certificateFromPem(key.certPem);
  const signed = forge.pkcs7.createSignedData();
  signed.content = forge.util.createBuffer(binary(content));
  signed.addCertificate(cert);
  for (const chain of key.chainPems) signed.addCertificate(chain);
  signed.addSigner({
    key: forge.pki.privateKeyFromPem(key.keyPem),
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256!,
    authenticatedAttributes: [{ type: forge.pki.oids.contentType!, value: forge.pki.oids.data! }, { type: forge.pki.oids.messageDigest! }, { type: forge.pki.oids.signingTime!, value: new Date() as unknown as string }],
  });
  signed.sign({ detached: true });
  return fromBinary(forge.asn1.toDer(signed.toAsn1()).getBytes());
}

// ---- Reading DER (and BER, as some mail apps send it) with every element's place, to check signatures exactly ----

interface Node {
  tag: number;
  /** Where the element starts, where its contents start, and where it ends, in the bytes it was read from. */
  start: number;
  inner: number;
  end: number;
  children: Node[];
}

function read(b: Uint8Array, at: number): Node {
  const tag = b[at]!;
  if ((tag & 0x1f) === 0x1f) throw new Error('long tags are not used here');
  let i = at + 1;
  let length = b[i++]!;
  let indefinite = false;
  if (length === 0x80) indefinite = true;
  else if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let k = 0; k < count; k++) length = length * 256 + b[i++]!;
  }
  const constructed = (tag & 0x20) !== 0;
  const children: Node[] = [];
  if (indefinite) {
    let p = i;
    while (!(b[p] === 0 && b[p + 1] === 0)) {
      const child = read(b, p);
      children.push(child);
      p = child.end;
      if (p >= b.length) throw new Error('unfinished element');
    }
    return { tag, start: at, inner: i, end: p + 2, children };
  }
  const end = i + length;
  if (end > b.length) throw new Error('element longer than its bytes');
  if (constructed) for (let p = i; p < end; ) {
    const child = read(b, p);
    children.push(child);
    p = child.end;
  }
  return { tag, start: at, inner: i, end, children };
}

/** The bytes an OCTET STRING holds, put together when it came in pieces. */
function octets(b: Uint8Array, n: Node): Uint8Array {
  if (n.tag === 0x04 || n.tag === 0x80 || (n.tag & 0x20) === 0) return b.subarray(n.inner, n.end);
  const parts = n.children.map((c) => octets(b, c));
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
const oid = (b: Uint8Array, n: Node) => forge.asn1.derToOid(forge.util.createBuffer(binary(b.subarray(n.inner, n.end))));
const same = (a: Uint8Array, c: Uint8Array) => a.length === c.length && a.every((x, i) => x === c[i]);

const DIGESTS: Record<string, string> = { '1.3.14.3.2.26': 'SHA-1', '2.16.840.1.101.3.4.2.1': 'SHA-256', '2.16.840.1.101.3.4.2.2': 'SHA-384', '2.16.840.1.101.3.4.2.3': 'SHA-512' };
const RSA_WITH: Record<string, string> = { '1.2.840.113549.1.1.5': 'SHA-1', '1.2.840.113549.1.1.11': 'SHA-256', '1.2.840.113549.1.1.12': 'SHA-384', '1.2.840.113549.1.1.13': 'SHA-512' };
const ECDSA_WITH: Record<string, string> = { '1.2.840.10045.4.1': 'SHA-1', '1.2.840.10045.4.3.2': 'SHA-256', '1.2.840.10045.4.3.3': 'SHA-384', '1.2.840.10045.4.3.4': 'SHA-512' };
const CURVES: Record<string, { name: string; size: number }> = { '1.2.840.10045.3.1.7': { name: 'P-256', size: 32 }, '1.3.132.0.34': { name: 'P-384', size: 48 }, '1.3.132.0.35': { name: 'P-521', size: 66 } };

/** A certificate's parts needed to find and use it: issuer and serial, key identifier, and public key. */
function certParts(b: Uint8Array, cert: Node) {
  const tbs = cert.children[0]!;
  const v = tbs.children[0]!.tag === 0xa0 ? 1 : 0;
  const serial = tbs.children[v]!;
  const issuer = tbs.children[v + 2]!;
  const spki = tbs.children[v + 5]!;
  let keyId: Uint8Array | undefined;
  const extensions = tbs.children.find((c) => c.tag === 0xa3)?.children[0]?.children ?? [];
  for (const ext of extensions) {
    if (oid(b, ext.children[0]!) !== '2.5.29.14') continue;
    const value = ext.children[ext.children.length - 1]!;
    const inner = read(b.subarray(value.inner, value.end), 0);
    keyId = b.subarray(value.inner + inner.inner, value.inner + inner.end);
  }
  return { serial: b.subarray(serial.inner, serial.end), issuer: b.subarray(issuer.start, issuer.end), spki, keyId };
}

/** ECDSA's DER signature (r, s) as WebCrypto takes it: r and s side by side, each of the curve's size. */
function rawEcdsa(b: Uint8Array, size: number): Uint8Array {
  const seq = read(b, 0);
  const out = new Uint8Array(size * 2);
  seq.children.slice(0, 2).forEach((n, i) => {
    let v = b.subarray(n.inner, n.end);
    while (v.length > size && v[0] === 0) v = v.subarray(1);
    out.set(v, i * size + (size - v.length));
  });
  return out;
}

/** Checks one signature with the signer's public key, as WebCrypto can. */
async function checkWith(b: Uint8Array, spki: Node, algorithm: string, digest: string, params: Node | undefined, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
  const keyDer = buffer(b.subarray(spki.start, spki.end));
  const keyAlg = oid(b, spki.children[0]!.children[0]!);
  if (keyAlg === '1.2.840.10045.2.1') {
    const curve = CURVES[oid(b, spki.children[0]!.children[1]!)];
    const hash = ECDSA_WITH[algorithm] ?? digest;
    if (!curve) return false;
    const key = await crypto.subtle.importKey('spki', keyDer, { name: 'ECDSA', namedCurve: curve.name }, false, ['verify']);
    return crypto.subtle.verify({ name: 'ECDSA', hash }, key, buffer(rawEcdsa(signature, curve.size)), buffer(data));
  }
  if (algorithm === '1.2.840.113549.1.1.10') {
    // RSASSA-PSS: its hash and salt length are in its parameters (SHA-1 and 20 when not said).
    let hash = 'SHA-1';
    let salt = 20;
    for (const p of params?.children ?? []) {
      if (p.tag === 0xa0) hash = DIGESTS[oid(b, p.children[0]!.children[0]!)] ?? hash;
      if (p.tag === 0xa2) salt = Number.parseInt(hex(b.subarray(p.children[0]!.inner, p.children[0]!.end)), 16);
    }
    const key = await crypto.subtle.importKey('spki', rsaKeyDer(b, spki), { name: 'RSA-PSS', hash }, false, ['verify']);
    return crypto.subtle.verify({ name: 'RSA-PSS', saltLength: salt }, key, buffer(signature), buffer(data));
  }
  const hash = RSA_WITH[algorithm] ?? digest;
  const key = await crypto.subtle.importKey('spki', rsaKeyDer(b, spki), { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify']);
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, buffer(signature), buffer(data));
}

/** An RSA public key as WebCrypto imports it: with the plain rsaEncryption algorithm, whatever the certificate says. */
function rsaKeyDer(b: Uint8Array, spki: Node): ArrayBuffer {
  if (oid(b, spki.children[0]!.children[0]!) === '1.2.840.113549.1.1.1') return buffer(b.subarray(spki.start, spki.end));
  const bits = spki.children[1]!;
  const asn1 = forge.asn1;
  const der = asn1.toDer(
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer('1.2.840.113549.1.1.1').getBytes()), asn1.create(asn1.Class.UNIVERSAL, asn1.Type.NULL, false, '')]),
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.BITSTRING, false, binary(b.subarray(bits.inner, bits.end))),
    ]),
  );
  return buffer(fromBinary(der.getBytes()));
}

/** What checking a signature found: whether it holds, the certificates it carried (the signer's first), what it signed. */
export interface SignatureCheck {
  holds: boolean;
  certificates: string[];
  /** For a signature carrying what it signs (opaque signing): that content. */
  content?: Uint8Array;
}

/**
 * Checks a CMS signature (DER): over `detached` when given, else over the content it carries. Holds when every
 * signer's signature checks with the certificate it names, and their digests match what was signed.
 */
export async function checkSignature(der: Uint8Array, detached?: Uint8Array): Promise<SignatureCheck> {
  let info: Node;
  try {
    info = read(der, 0);
  } catch {
    return { holds: false, certificates: [] };
  }
  const signedData = info.children[1]?.children[0];
  if (!signedData) return { holds: false, certificates: [] };
  const [, , encap, ...rest] = signedData.children;
  const certNodes = rest.find((n) => n.tag === 0xa0)?.children.filter((c) => c.tag === 0x30) ?? [];
  const signers = rest.find((n) => n.tag === 0x31)?.children ?? [];
  const carried = encap?.children[1]?.children[0];
  const content = detached ?? (carried ? octets(der, carried) : undefined);
  const certs = certNodes.map((n) => ({ node: n, der: der.subarray(n.start, n.end), ...certParts(der, n) }));
  let signerCert: (typeof certs)[number] | undefined;
  let holds = signers.length > 0 && content !== undefined;
  for (const signer of signers) {
    if (!holds) break;
    const [, sid, digestAlg, ...more] = signer.children;
    const attrs = more[0]?.tag === 0xa0 ? more.shift() : undefined;
    const [sigAlg, sigValue] = more;
    const digest = DIGESTS[oid(der, digestAlg!.children[0]!)];
    const cert =
      sid!.tag === 0x30
        ? certs.find((c) => same(c.issuer, der.subarray(sid!.children[0]!.start, sid!.children[0]!.end)) && same(c.serial, der.subarray(sid!.children[1]!.inner, sid!.children[1]!.end)))
        : certs.find((c) => c.keyId && same(c.keyId, der.subarray(sid!.inner, sid!.end)));
    if (!digest || !cert || !sigAlg || !sigValue) {
      holds = false;
      break;
    }
    signerCert ??= cert;
    const signature = der.subarray(sigValue.inner, sigValue.end);
    const algorithm = oid(der, sigAlg.children[0]!);
    let data = content!;
    if (attrs) {
      // What is signed is the attributes, which carry the content's digest.
      const want = attrs.children.find((a) => oid(der, a.children[0]!) === '1.2.840.113549.1.9.4');
      const value = want?.children[1]?.children[0];
      const actual = new Uint8Array(await crypto.subtle.digest(digest, buffer(content!)));
      if (!value || !same(der.subarray(value.inner, value.end), actual)) {
        holds = false;
        break;
      }
      data = new Uint8Array(der.subarray(attrs.start, attrs.end));
      data[0] = 0x31;
    }
    holds = await checkWith(der, cert.spki, algorithm, digest, sigAlg.children[1], signature, data).catch(() => false);
  }
  const ordered = signerCert ? [signerCert, ...certs.filter((c) => c !== signerCert)] : certs;
  return { holds, certificates: ordered.map((c) => pem(c.der)), ...(detached || !content ? {} : { content }) };
}

/**
 * Opens CMS EnvelopedData (DER) with whichever of these keys it was encrypted to. Undefined when it was encrypted to
 * none of them; a problem when it was encrypted in a way this browser cannot open (AES-GCM, or a key agreed by
 * elliptic curves).
 */
export function decrypt(der: Uint8Array, keys: Pick<HeldKey, 'certPem' | 'keyPem'>[]): Uint8Array | undefined {
  const asn1 = forge.asn1.fromDer(binary(der));
  const type = forge.asn1.derToOid((asn1.value as forge.asn1.Asn1[])[0]!.value as string);
  if (type === '1.2.840.113549.1.9.16.1.23') throw new SmimeProblem(t('This message is encrypted with AES-GCM, which Dakiya cannot open in the browser yet.'));
  // Only recipients a key was sent to with RSA, named by issuer and serial, are read: others (a key agreed by elliptic
  // curves, say, for someone else among the recipients) would stop node-forge reading the message at all.
  const enveloped = ((asn1.value as forge.asn1.Asn1[])[1]?.value as forge.asn1.Asn1[] | undefined)?.[0];
  const recipients = (enveloped?.value as forge.asn1.Asn1[] | undefined)?.find((n) => n.tagClass === forge.asn1.Class.UNIVERSAL && n.type === forge.asn1.Type.SET);
  if (recipients) {
    recipients.value = (recipients.value as forge.asn1.Asn1[]).filter((r) => r.tagClass === forge.asn1.Class.UNIVERSAL && r.type === forge.asn1.Type.SEQUENCE && (r.value as forge.asn1.Asn1[])[1]?.type === forge.asn1.Type.SEQUENCE);
    if (recipients.value.length === 0) return undefined;
  }
  let message: forge.pkcs7.PkcsEnvelopedData;
  try {
    message = forge.pkcs7.messageFromAsn1(asn1) as forge.pkcs7.PkcsEnvelopedData;
  } catch {
    throw new SmimeProblem(t('This message is encrypted in a way Dakiya cannot open in the browser.'));
  }
  for (const key of keys) {
    const recipient = message.findRecipient(forge.pki.certificateFromPem(key.certPem));
    if (!recipient) continue;
    const privateKey = forge.pki.privateKeyFromPem(key.keyPem);
    const transport = (recipient as unknown as { encryptedContent: { algorithm: string; content: string } }).encryptedContent;
    const envelope = message as unknown as { encryptedContent: { key?: forge.util.ByteStringBuffer }; decrypt(r?: unknown, k?: unknown): void; content: forge.util.ByteStringBuffer };
    if (transport.algorithm === forge.pki.oids.rsaEncryption) message.decrypt(recipient, privateKey);
    else if (transport.algorithm === '1.2.840.113549.1.1.7') {
      // RSA-OAEP: SHA-1 unless the sender chose otherwise; SHA-256 is the other in use.
      let opened: string | undefined;
      for (const md of [forge.md.sha1.create(), forge.md.sha256.create()]) {
        try {
          opened = privateKey.decrypt(transport.content, 'RSA-OAEP', { md, mgf1: { md: md.algorithm === 'sha1' ? forge.md.sha1.create() : forge.md.sha256.create() } });
          break;
        } catch {
          opened = undefined;
        }
      }
      if (opened === undefined) throw new SmimeProblem(t('This message is encrypted in a way Dakiya cannot open in the browser.'));
      envelope.encryptedContent.key = forge.util.createBuffer(opened);
      envelope.decrypt();
    } else throw new SmimeProblem(t('This message is encrypted in a way Dakiya cannot open in the browser.'));
    return fromBinary(envelope.content.getBytes());
  }
  return undefined;
}

// ---- The message around it ----

/** The header block and the body, split at the first empty line. */
function split(raw: Uint8Array): { head: string; body: Uint8Array } {
  const text = binary(raw.subarray(0, Math.min(raw.length, 256 * 1024)));
  const match = /\r?\n\r?\n/.exec(text);
  if (!match) return { head: binary(raw), body: new Uint8Array() };
  return { head: text.slice(0, match.index), body: raw.subarray(match.index + match[0].length) };
}
const CONTENT_HEADERS = /^(content-[\w-]+|mime-version)\s*:/i;
const headerLines = (head: string) => head.split(/\r?\n(?![ \t])/).filter(Boolean);
const header = (head: string, name: string) => headerLines(head).find((l) => l.toLowerCase().startsWith(`${name}:`))?.replace(/\s+/g, ' ').slice(name.length + 1).trim() ?? '';

/** What kind of S/MIME a message is, from its top Content-Type. */
export function smimeKind(raw: Uint8Array): 'signed' | 'enveloped' | 'opaque-signed' | undefined {
  const type = header(split(raw).head, 'content-type').toLowerCase();
  if (type.includes('multipart/signed') && /protocol="?application\/(x-)?pkcs7-signature/.test(type)) return 'signed';
  if (/application\/(x-)?pkcs7-mime/.test(type)) return /smime-type="?signed-data/.test(type) ? 'opaque-signed' : 'enveloped';
  return undefined;
}

/** The outer headers (From, To, Subject…) over an inner part's own content headers and body. */
function merge(outerHead: string, inner: Uint8Array): Uint8Array {
  const keep = headerLines(outerHead).filter((line) => !CONTENT_HEADERS.test(line));
  const { head, body } = split(inner);
  const content = headerLines(head).filter((line) => CONTENT_HEADERS.test(line) && !/^mime-version/i.test(line));
  const top = fromBinary([...keep, 'MIME-Version: 1.0', ...content].join('\r\n') + '\r\n\r\n');
  const out = new Uint8Array(top.length + body.length);
  out.set(top);
  out.set(body, top.length);
  return out;
}

/** A part's body as bytes, its transfer encoding undone. */
function decoded(head: string, body: Uint8Array): Uint8Array {
  return /base64/i.test(header(head, 'content-transfer-encoding')) ? fromBase64(binary(body)) : body;
}

/** The two parts of a multipart/signed message: what was signed, exactly, and the signature's part. */
function signedParts(raw: Uint8Array): { content: Uint8Array; signature: Uint8Array } | undefined {
  const { head, body } = split(raw);
  const boundary = /boundary="?([^";\r\n]+)"?/i.exec(header(head, 'content-type'))?.[1];
  if (!boundary) return undefined;
  const text = binary(body);
  const first = text.indexOf(`--${boundary}`);
  if (first < 0) return undefined;
  const start = text.indexOf('\n', first) + 1;
  const delimiter = new RegExp(`\\r?\\n--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'g');
  delimiter.lastIndex = start;
  const second = delimiter.exec(text);
  if (!second) return undefined;
  const afterSecond = text.indexOf('\n', second.index + second[0].length) + 1;
  const third = delimiter.exec(text);
  if (!third) return undefined;
  const part = body.subarray(afterSecond, third.index);
  const sig = split(part);
  return { content: body.subarray(start, second.index), signature: decoded(sig.head, sig.body) };
}

/** What opening a message in the browser came to. */
export interface Opened {
  /** The message as it was before it was wrapped, under its own headers. */
  raw: Uint8Array;
  encrypted: boolean;
  /** Encrypted to none of the keys here. */
  notForThese?: boolean;
  signature?: SignatureCheck;
}

/** Opens a message layer by layer, as the server does with keys it holds: decrypted with these keys, signatures checked. */
export async function openMessage(raw: Uint8Array, keys: Pick<HeldKey, 'certPem' | 'keyPem'>[]): Promise<Opened> {
  let current = raw;
  let encrypted = false;
  let signature: SignatureCheck | undefined;
  for (let layer = 0; layer < 4; layer++) {
    const kind = smimeKind(current);
    if (!kind) break;
    const { head, body } = split(current);
    if (kind === 'enveloped') {
      encrypted = true;
      const inner = decrypt(decoded(head, body), keys);
      if (!inner) return { raw: current, encrypted, notForThese: true };
      current = merge(head, inner);
      continue;
    }
    if (kind === 'signed') {
      const parts = signedParts(current);
      if (!parts) break;
      signature = await checkSignature(parts.signature, parts.content);
      current = merge(head, parts.content);
      continue;
    }
    signature = await checkSignature(decoded(head, body));
    if (!signature.content) break;
    current = merge(head, signature.content);
  }
  return { raw: current, encrypted, ...(signature ? { signature } : {}) };
}
