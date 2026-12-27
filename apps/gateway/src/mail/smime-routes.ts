import type { SmimeAdminOverview, SmimeCertificate, SmimeSignPolicy } from '@dakiya/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { reaches } from '../access.js';
import { audit } from '../audit.js';
import { fail, parseBody, requireUser } from '../auth.js';
import type { Sql } from '../db.js';
import { certInfo, SIGN_POLICIES, type Smime, type StoredRoot } from './smime.js';
import { oneAtATime } from '../limits.js';

/** A certificate given as PEM, or as DER in base64, as PEM. */
function asPem(given: string): string {
  const text = given.trim();
  if (text.includes('BEGIN CERTIFICATE')) return text;
  return `-----BEGIN CERTIFICATE-----\n${Buffer.from(text, 'base64').toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END CERTIFICATE-----\n`;
}

/** S/MIME settings: one's own certificates, others' learned or given, and what each sending address does by default. */
export function smimeRoutes(app: FastifyInstance, deps: { sql: Sql; smime: Smime }): void {
  const { sql, smime } = deps;
  const auth = { onRequest: requireUser(sql) };

  const overview = async (userId: string) => {
    const own = await sql<{ id: string; emails: string[]; subject: string; not_after: Date; fingerprint: string; in_browser: boolean }[]>`
      SELECT id, emails, subject, not_after, fingerprint, in_browser FROM smime_keys WHERE user_id = ${userId} ORDER BY not_after DESC`;
    const others = await sql<{ email: string; not_after: Date; fingerprint: string }[]>`
      SELECT email, not_after, fingerprint FROM smime_certs WHERE user_id = ${userId} ORDER BY email`;
    // As last learned from their authorities; nobody is asked for this page.
    const revoked = await smime.revocation.known([...own, ...others].map((c) => c.fingerprint));
    const identities = await sql<{ id: string; address: string; smime_sign: boolean; smime_encrypt: boolean }[]>`
      SELECT i.id, i.address, i.smime_sign, i.smime_encrypt FROM identities i JOIN accounts a ON a.id = i.account_id
      WHERE ${reaches(sql, userId, 'send')} ORDER BY i.address`;
    return {
      certificates: own.map((c): SmimeCertificate => ({ id: c.id, emails: c.emails, subject: c.subject, notAfter: c.not_after.toISOString(), fingerprint: c.fingerprint, ...(revoked.has(c.fingerprint) ? { revoked: true } : {}), ...(c.in_browser ? { inBrowser: true } : {}) })),
      contacts: others.map((c) => ({ email: c.email, notAfter: c.not_after.toISOString(), ...(revoked.has(c.fingerprint) ? { revoked: true } : {}) })),
      identities: identities.map((i) => ({ id: i.id, address: i.address, sign: i.smime_sign, encrypt: i.smime_encrypt })),
      policy: await smime.policy(),
    };
  };

  app.get('/api/smime', auth, async (request) => overview(request.user.id));

  /** One's own certificate and key, from a .p12 (PKCS #12) file and its password, as base64. */
  app.post('/api/smime/certificates', { ...auth, bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    const body = parseBody(z.object({ p12: z.string().max(1_500_000), password: z.string().max(500) }), request.body, reply);
    if (!body) return reply;
    const result = await smime.importPkcs12(request.user.id, Buffer.from(body.p12, 'base64'), body.password);
    if (!result.ok) return fail(reply, 400, 'invalid_certificate', result.problem);
    return overview(request.user.id);
  });

  /**
   * One's own certificate whose key stays in the browser: the browser read the .p12 file itself, and gives the
   * certificate and its chain (PEM), never the key.
   */
  app.post('/api/smime/certificates/browser', auth, async (request, reply) => {
    const body = parseBody(z.object({ certificate: z.string().max(200_000), chain: z.array(z.string().max(200_000)).max(10).default([]) }), request.body, reply);
    if (!body) return reply;
    const result = await smime.addBrowserKey(request.user.id, asPem(body.certificate), body.chain.map(asPem));
    if (!result.ok) return fail(reply, 400, 'invalid_certificate', result.problem);
    return overview(request.user.id);
  });

  app.delete<{ Params: { id: string } }>('/api/smime/certificates/:id', auth, async (request) => {
    if (z.string().uuid().safeParse(request.params.id).success) {
      const gone = await sql`DELETE FROM smime_keys WHERE id = ${request.params.id} AND user_id = ${request.user.id} RETURNING 1`;
      if (gone.length > 0) smime.keysChanged(request.user.id);
    }
    return overview(request.user.id);
  });

  /** Someone's certificate given by hand (PEM, or DER as base64), to encrypt to them. */
  app.post('/api/smime/contacts', auth, async (request, reply) => {
    const body = parseBody(z.object({ certificate: z.string().max(200_000) }), request.body, reply);
    if (!body) return reply;
    const pem = asPem(body.certificate);
    const info = await certInfo(pem);
    if (!info) return fail(reply, 400, 'invalid_certificate', 'That is not a certificate Dakiya can read.');
    if (info.notAfter.getTime() < Date.now()) return fail(reply, 400, 'expired', 'That certificate has run out.');
    if (info.emails.length === 0) return fail(reply, 400, 'no_address', 'That certificate names no email address.');
    if ((await smime.revocation.check(pem)) === 'revoked') return fail(reply, 400, 'revoked', 'That certificate has been revoked by the authority that issued it.');
    for (const email of info.emails) await smime.remember(request.user.id, email, pem, info);
    return overview(request.user.id);
  });

  app.delete<{ Params: { email: string } }>('/api/smime/contacts/:email', auth, async (request) => {
    await sql`DELETE FROM smime_certs WHERE user_id = ${request.user.id} AND email = ${request.params.email.toLowerCase()}`;
    return overview(request.user.id);
  });

  // ---- Set by an administrator ----

  const adminOverview = async (): Promise<SmimeAdminOverview> => {
    const rows = await sql<{ id: string; user_id: string; user_email: string; emails: string[]; subject: string; not_after: Date; fingerprint: string; in_browser: boolean }[]>`
      SELECT k.id, k.user_id, u.email AS user_email, k.emails, k.subject, k.not_after, k.fingerprint, k.in_browser FROM smime_keys k JOIN users u ON u.id = k.user_id
      ORDER BY k.not_after, u.email`;
    const revoked = await smime.revocation.known(rows.map((r) => r.fingerprint));
    return {
      policy: await smime.policy(),
      roots: (await smime.roots()).map(({ fingerprint, subject, notAfter }) => ({ fingerprint, subject, notAfter })),
      certificates: rows.map((r) => ({ id: r.id, userId: r.user_id, userEmail: r.user_email, emails: r.emails, subject: r.subject, notAfter: r.not_after.toISOString(), ...(revoked.has(r.fingerprint) ? { revoked: true } : {}), ...(r.in_browser ? { inBrowser: true } : {}) })),
    };
  };

  /** Who has a certificate, until when (never their keys); the signing rule; the extra trusted authorities. */
  app.get('/api/admin/smime', auth, async () => adminOverview());

  app.put('/api/admin/smime/policy', auth, async (request, reply) => {
    const body = parseBody(z.object({ policy: z.enum(SIGN_POLICIES as [SmimeSignPolicy, ...SmimeSignPolicy[]]) }), request.body, reply);
    if (!body) return reply;
    await sql`INSERT INTO settings (key, value) VALUES ('smime_policy', ${sql.json(body.policy)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await audit(sql, request.user, 'smime.policy', body.policy);
    return adminOverview();
  });

  /** A root certificate to trust for signatures, such as an organisation's own authority. */
  app.post('/api/admin/smime/roots', auth, async (request, reply) => {
    const body = parseBody(z.object({ certificate: z.string().max(200_000) }), request.body, reply);
    if (!body) return reply;
    const pem = asPem(body.certificate).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0];
    const info = pem ? await certInfo(pem) : undefined;
    if (!pem || !info) return fail(reply, 400, 'invalid_certificate', 'That is not a certificate Dakiya can read.');
    if (info.notAfter.getTime() < Date.now()) return fail(reply, 400, 'expired', 'That certificate has run out.');
    // The list is one setting, read and written again: one at a time, so that two added at once neither pass the
    // limit nor lose one of them.
    const outcome = await oneAtATime(sql, 'smime_roots', '', async (tx) => {
      const [row] = await tx<{ value: unknown }[]>`SELECT value FROM settings WHERE key = 'smime_roots'`;
      const roots = Array.isArray(row?.value) ? (row.value as StoredRoot[]) : [];
      if (roots.some((r) => r.fingerprint === info.fingerprint)) return 'known' as const;
      if (roots.length >= 20) return 'full' as const;
      const added: StoredRoot = { pem, fingerprint: info.fingerprint, subject: info.subject, notAfter: info.notAfter.toISOString() };
      await tx`INSERT INTO settings (key, value) VALUES ('smime_roots', ${tx.json([...roots, added] as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      return 'added' as const;
    });
    if (outcome === 'full') return fail(reply, 400, 'too_many', 'At most 20 authorities can be added. Remove one first.');
    if (outcome === 'added') await audit(sql, request.user, 'smime.root_added', info.subject, { fingerprint: info.fingerprint });
    return adminOverview();
  });

  /**
   * Removes someone's certificate and key, as after a key was lost or leaked. Mail encrypted to it can no longer be
   * opened here; the app says so before asking.
   */
  app.delete<{ Params: { id: string } }>('/api/admin/smime/certificates/:id', auth, async (request) => {
    if (z.string().uuid().safeParse(request.params.id).success) {
      const [gone] = await sql<{ email: string; subject: string; user_id: string }[]>`
        DELETE FROM smime_keys k USING users u WHERE k.id = ${request.params.id} AND u.id = k.user_id RETURNING u.email, k.subject, k.user_id`;
      if (gone) {
        smime.keysChanged(gone.user_id);
        await audit(sql, request.user, 'smime.certificate_removed', gone.email, { subject: gone.subject });
      }
    }
    return adminOverview();
  });

  app.delete<{ Params: { fingerprint: string } }>('/api/admin/smime/roots/:fingerprint', auth, async (request) => {
    const gone = await oneAtATime(sql, 'smime_roots', '', async (tx) => {
      const [row] = await tx<{ value: unknown }[]>`SELECT value FROM settings WHERE key = 'smime_roots'`;
      const roots = Array.isArray(row?.value) ? (row.value as StoredRoot[]) : [];
      const found = roots.find((r) => r.fingerprint === request.params.fingerprint);
      if (found) await tx`UPDATE settings SET value = ${tx.json(roots.filter((r) => r !== found) as never)} WHERE key = 'smime_roots'`;
      return found;
    });
    if (gone) {
      await audit(sql, request.user, 'smime.root_removed', gone.subject, { fingerprint: gone.fingerprint });
    }
    return adminOverview();
  });

  /** Whether an address signs and encrypts what it sends unless a message says otherwise. */
  app.put<{ Params: { id: string } }>('/api/smime/identities/:id', auth, async (request, reply) => {
    const body = parseBody(z.object({ sign: z.boolean(), encrypt: z.boolean() }), request.body, reply);
    if (!body) return reply;
    if (!z.string().uuid().safeParse(request.params.id).success) return fail(reply, 404, 'not_found', 'Sending address not found.');
    const updated = await sql`
      UPDATE identities i SET smime_sign = ${body.sign}, smime_encrypt = ${body.encrypt}
      FROM accounts a WHERE a.id = i.account_id AND i.id = ${request.params.id} AND ${reaches(sql, request.user.id, 'send')}
      RETURNING i.id`;
    if (updated.length === 0) return fail(reply, 404, 'not_found', 'Sending address not found.');
    return overview(request.user.id);
  });
}
