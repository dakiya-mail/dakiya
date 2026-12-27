import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkSignature, openMessage, readKeyFile, signDetached, SmimeProblem, type KeyFile } from './smime-core';

/**
 * The browser's S/MIME against OpenSSL, as the server and other mail apps use it: Ann keeps her RSA key in the
 * browser; Bob signs with an elliptic-curve key, as some authorities now issue.
 */
describe('S/MIME in the browser', () => {
  let dir: string;
  let ann: KeyFile;
  const ssl = (args: string[], input?: Buffer | string) => execFileSync('openssl', args, { cwd: dir, ...(input !== undefined ? { input } : {}), stdio: ['pipe', 'pipe', 'pipe'] });
  const entity = 'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nHello Ann, the quokka is ready.\r\n';
  const asMail = (smime: Buffer) => Buffer.concat([Buffer.from('From: bob@example.org\r\nTo: ann@example.com\r\nSubject: Sealed\r\n'), smime]);
  const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dakiya-web-smime-'));
    ssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '30', '-subj', '/CN=Test Authority']);
    const issue = (name: string, email: string, keyArgs: string[]) => {
      ssl([...keyArgs, '-out', `${name}.key`]);
      ssl(['req', '-new', '-key', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}/emailAddress=${email}`]);
      writeFileSync(join(dir, `${name}.ext`), `subjectAltName=email:${email}\nkeyUsage=digitalSignature,keyEncipherment,keyAgreement\nextendedKeyUsage=emailProtection\nsubjectKeyIdentifier=hash\n`);
      ssl(['x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${name}.pem`, '-days', '30', '-extfile', `${name}.ext`]);
    };
    issue('ann', 'ann@example.com', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048']);
    issue('bob', 'bob@example.org', ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256']);
    ssl(['pkcs12', '-export', '-inkey', 'ann.key', '-in', 'ann.pem', '-certfile', 'ca.pem', '-out', 'ann.p12', '-passout', 'pass:p12 secret']);
    ssl(['pkcs12', '-export', '-legacy', '-inkey', 'ann.key', '-in', 'ann.pem', '-out', 'ann-legacy.p12', '-passout', 'pass:p12 secret']);
    ssl(['pkcs12', '-export', '-inkey', 'bob.key', '-in', 'bob.pem', '-out', 'bob.p12', '-passout', 'pass:p12 secret']);
    writeFileSync(join(dir, 'entity.txt'), entity);
    ann = await readKeyFile(readFileSync(join(dir, 'ann.p12')), 'p12 secret');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads a .p12 file as OpenSSL writes it now and as older programs did, and says what is wrong with others', async () => {
    expect(ann.emails).toEqual(['ann@example.com']);
    expect(ann.chainPems).toHaveLength(1);
    expect(ann.keyPem).toContain('PRIVATE KEY');
    // The fingerprint is the server's: SHA-256 of the certificate.
    expect(ann.fingerprint).toBe(ssl(['x509', '-in', 'ann.pem', '-noout', '-fingerprint', '-sha256']).toString().split('=')[1]!.trim().replace(/:/g, '').toLowerCase());
    expect((await readKeyFile(readFileSync(join(dir, 'ann-legacy.p12')), 'p12 secret')).fingerprint).toBe(ann.fingerprint);
    await expect(readKeyFile(readFileSync(join(dir, 'ann.p12')), 'wrong')).rejects.toThrow('That password does not open the file.');
    await expect(readKeyFile(readFileSync(join(dir, 'bob.p12')), 'p12 secret')).rejects.toBeInstanceOf(SmimeProblem);
    await expect(readKeyFile(new Uint8Array([1, 2, 3]), 'x')).rejects.toBeInstanceOf(SmimeProblem);
  });

  it('signs so that OpenSSL finds the signature good, from the trusted authority, over exactly what was given', () => {
    const signature = signDetached(ann, Buffer.from(entity, 'latin1'));
    writeFileSync(join(dir, 'ann.sig'), signature);
    ssl(['cms', '-verify', '-binary', '-inform', 'DER', '-in', 'ann.sig', '-content', 'entity.txt', '-CAfile', 'ca.pem', '-purpose', 'smimesign', '-out', 'out.txt']);
    writeFileSync(join(dir, 'other.txt'), entity.replace('ready', 'gone'));
    expect(() => ssl(['cms', '-verify', '-binary', '-inform', 'DER', '-in', 'ann.sig', '-content', 'other.txt', '-noverify', '-out', 'out.txt'])).toThrow();
  });

  it('opens mail encrypted to the key and signed with an elliptic-curve key, and finds a changed one does not hold', async () => {
    const signed = ssl(['cms', '-sign', '-md', 'sha256', '-signer', 'bob.pem', '-inkey', 'bob.key', '-certfile', 'ca.pem', '-in', 'entity.txt', '-outform', 'SMIME', '-binary']);
    writeFileSync(join(dir, 'signed.txt'), signed);
    const sealed = asMail(ssl(['cms', '-encrypt', '-aes-256-cbc', '-in', 'signed.txt', '-outform', 'SMIME', 'ann.pem']));
    const opened = await openMessage(sealed, [ann]);
    expect(opened.encrypted).toBe(true);
    expect(opened.signature?.holds).toBe(true);
    expect(opened.signature?.certificates[0]).toBe(readFileSync(join(dir, 'bob.pem'), 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)![0] + '\n');
    expect(opened.signature?.certificates).toHaveLength(2);
    expect(text(opened.raw)).toContain('Subject: Sealed');
    expect(text(opened.raw)).toContain('the quokka is ready');

    // Changed after signing: the signature no longer holds.
    const changed = asMail(Buffer.from(signed.toString('latin1').replace('quokka is ready', 'quokka is lost!'), 'latin1'));
    expect((await openMessage(changed, [])).signature?.holds).toBe(false);
    // Encrypted to Ann and to Bob, whose key is agreed by elliptic curves: Ann's part is still read.
    expect(text((await openMessage(asMail(ssl(['cms', '-encrypt', '-aes-256-cbc', '-in', 'entity.txt', '-outform', 'SMIME', 'bob.pem', 'ann.pem'])), [ann])).raw)).toContain('the quokka is ready');
    // Encrypted to someone else: said, not opened.
    expect(await openMessage(asMail(ssl(['cms', '-encrypt', '-aes-256-cbc', '-in', 'entity.txt', '-outform', 'SMIME', 'bob.pem'])), [ann])).toMatchObject({ encrypted: true, notForThese: true });
  });

  it('opens what was encrypted with RSA-OAEP or 3DES, and signed with the content inside, and says AES-GCM cannot be opened here', async () => {
    const oaep = asMail(ssl(['cms', '-encrypt', '-aes-128-cbc', '-in', 'entity.txt', '-outform', 'SMIME', '-recip', 'ann.pem', '-keyopt', 'rsa_padding_mode:oaep']));
    expect(text((await openMessage(oaep, [ann])).raw)).toContain('the quokka is ready');
    const des = asMail(ssl(['cms', '-encrypt', '-des3', '-in', 'entity.txt', '-outform', 'SMIME', 'ann.pem']));
    expect(text((await openMessage(des, [ann])).raw)).toContain('the quokka is ready');
    const opaque = asMail(ssl(['cms', '-sign', '-nodetach', '-md', 'sha256', '-signer', 'ann.pem', '-inkey', 'ann.key', '-in', 'entity.txt', '-outform', 'SMIME', '-binary']));
    const opened = await openMessage(opaque, []);
    expect(opened.signature?.holds).toBe(true);
    expect(text(opened.raw)).toContain('the quokka is ready');
    const gcm = asMail(ssl(['cms', '-encrypt', '-aes-128-gcm', '-in', 'entity.txt', '-outform', 'SMIME', 'ann.pem']));
    await expect(openMessage(gcm, [ann])).rejects.toBeInstanceOf(SmimeProblem);
  });

  it('checks RSA-PSS signatures too, and refuses one whose signer is not among its certificates', async () => {
    const pss = ssl(['cms', '-sign', '-binary', '-md', 'sha256', '-signer', 'ann.pem', '-inkey', 'ann.key', '-keyopt', 'rsa_padding_mode:pss', '-in', 'entity.txt', '-outform', 'DER']);
    expect((await checkSignature(pss, Buffer.from(entity, 'latin1'))).holds).toBe(true);
    const bare = ssl(['cms', '-sign', '-binary', '-nocerts', '-md', 'sha256', '-signer', 'ann.pem', '-inkey', 'ann.key', '-in', 'entity.txt', '-outform', 'DER']);
    expect((await checkSignature(bare, Buffer.from(entity, 'latin1'))).holds).toBe(false);
  });
});
