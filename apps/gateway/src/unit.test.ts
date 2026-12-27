import PostalMime from 'postal-mime';
import { isAuthFailure } from './sync.js';
import { photoOf } from './directory.js';
import { proxyAliases } from './identities.js';
import { keywordFor, nameOf, tagKeywords } from './mail/tags.js';
import { parseTranslation, withSubject } from './ai.js';
import { conversationInMessageId, dakiyaMessageId } from './mail/conversations.js';
import { isAutomatic, keyWithoutMessageId, messageIds, threadIndexRoot } from './mail/imap.js';
import type { Resolver } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { discover } from './accounts/discover.js';
import { loadConfig } from './config.js';
import { hashPassword, SecretBox, verifyPassword } from './crypto.js';
import { mailCategory, markedImportant, uidSets } from './mail/imap.js';
import { countMbox, countPst, detectMailFile, flagsFromHeaders, readMbox, readPst } from './mail/mail-files.js';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPublicAddress, mailServerAddress, postOneClickUnsubscribe, trustedMailHosts, trustMailHosts } from './mail/hosts.js';
import { arrivedEncrypted, messageOrigin, parseAuthResults, parseMessage, parseUnsubscribe, senderCautions, spamScore } from './mail/message.js';
import { embeddedPictures, inlinePictures } from './mail/outbox.js';
import { parseCalendarFile, parseInvitation } from './mail/invitation.js';
import { isPushEndpoint } from './push.js';
import { describeWhen, occurrenceStarts, reminderInstant, vtimezone, wallTime, zonedInstant } from './calendar-time.js';
import { buildIcs } from './mail/ics.js';
import { base32Decode, base32Encode, newRecoveryCode, normalizeRecoveryCode, newTotpSecret, stepOf, totpAt, totpUri, verifyTotp } from './totp.js';
import { blockedToTrash, normalizeSender, senderMatches, verdictFor } from './senders.js';
import { attachmentNames, buildPreview, decodeWords, findHtmlPart, findTextPart, hasAttachment, subjectText, tidyPreview } from './mail/preview.js';
import { mentionedIn } from './mail/mentions.js';
import { autoReply, autoReplyBlocker, forward, readMessage } from './mail/auto-actions.js';
import { findFolder, normalizeFolderName, serverPathFor, visibleName } from './mail/folder-paths.js';
import { conditionHolds, ruleMatches, rulesFor } from './mail/rule-match.js';
import { fromAcceptLanguage, translated, tr, trn } from './i18n.js';
import { filled, isSaid, say } from './said.js';
import { isEmptySearch, likePattern, parseSearch } from './mail/search.js';
import { inQuietHours, type RuleCondition } from '@dakiya/shared';

const KEY = randomBytes(32).toString('base64');
const baseEnv = { DATABASE_URL: 'postgres://u:p@localhost/db', DAKIYA_SECRET_KEY: KEY };

describe("this machine's own addresses", () => {
  it('are found where the service may not ask the system for them, and refused as mail servers', async () => {
    const { addressesFromProc, isPublicAddress } = await import('./mail/hosts.js');
    const { networkInterfaces } = await import('node:os');
    const real = Object.values(networkInterfaces()).flat().map((i) => i!.address.replace(/%.*$/, ''));
    const found = addressesFromProc();
    for (const address of real.filter((a) => !a.includes(':'))) expect(found).toContain(address);
    // One that is down is listed there too.
    expect(found.filter((a) => a.includes(':')).length).toBeGreaterThanOrEqual(real.filter((a) => a.includes(':')).length);
    for (const address of real) expect(isPublicAddress(address), address).toBe(false);
    const files: Record<string, string> = {
      '/proc/net/fib_trie': 'Local:\n        |-- 203.0.113.7\n           /32 host LOCAL\n        |-- 203.0.113.255\n           /32 link BROADCAST\n',
      '/proc/net/if_inet6': '20010db8000000000000000000000007 02 40 00 80     eth0\n',
    };
    expect(addressesFromProc((path) => files[path]!)).toEqual(['203.0.113.7', '2001:0db8:0000:0000:0000:0000:0000:0007']);
    expect(addressesFromProc(() => { throw new Error('not allowed'); })).toEqual([]);
  });
});

describe('counting visitors', () => {
  it('takes an IPv6 network as one visitor, however the address is written', async () => {
    const { visitorOf } = await import('./security.js');
    expect(visitorOf('10.0.0.1')).toBe('10.0.0.1');
    expect(visitorOf('::ffff:10.0.0.1')).toBe('::ffff:10.0.0.1');
    expect(visitorOf('2001:DB8:0:1::5')).toBe(visitorOf('2001:db8:0:1:aaaa:bbbb:cccc:dddd'));
    expect(visitorOf('2001:db8:0:1::5')).not.toBe(visitorOf('2001:db8:0:2::5'));
    expect(visitorOf('2001:db8::1')).toBe(visitorOf('2001:0db8:0:0:1::'));
  });
});

describe('mail made to stop the server', () => {
  it('reads an event with an endless length without counting its days', () => {
    const file = (duration: string) =>
      `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:x\r\nDTSTART:20270101T100000Z\r\nDURATION:${duration}\r\nSUMMARY:Long\r\nORGANIZER:mailto:a@x.org\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    for (const duration of ['P999999999999D', '-P999999999999D', 'PT99999999999999999H', 'P99999999999W']) {
      expect(parseInvitation(file(duration)), duration).toMatchObject({ title: 'Long', start: '2027-01-01T10:00:00.000Z' });
      expect(parseCalendarFile(file(duration)), duration).toHaveLength(1);
    }
    expect(parseInvitation(file('PT1H'))).toMatchObject({ end: '2027-01-01T11:00:00.000Z' });
    expect(parseInvitation(file('P3650D'))!.end.slice(0, 4)).toBe('2036');
  });

  it('draws logos and reads PDFs apart, ended at their limits', async () => {
    const { runApart } = await import('./mail/apart.js');
    const { drawLogo } = await import('./sender-picture.js');
    const { sanitizeSvg } = await import('./mail/bimi.js');
    const svg = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${inner}</svg>`;
    expect((await drawLogo(svg('<rect width="10" height="10" fill="red"/>')))?.subarray(1, 4).toString()).toBe('PNG');
    // Masks within masks, each used many times by the next.
    const levels = Array.from({ length: 9 }, (_, i) => `<mask id="m${i}">${`<rect width="10" height="10" fill="white"${i ? ` mask="url(#m${i - 1})"` : ''}/>`.repeat(6)}</mask>`).join('');
    const nested = svg(`${levels}<rect width="10" height="10" mask="url(#m8)"/>`);
    const cleaned = sanitizeSvg(nested)!;
    expect(cleaned.match(/mask="/g)).toHaveLength(1);
    expect(await drawLogo(cleaned)).toBeDefined();
    const began = Date.now();
    expect(await drawLogo(nested)).toBeUndefined();
    expect(Date.now() - began).toBeLessThan(9000);
    expect(await runApart('unpdf', 'const held = []; for (;;) held.push(Buffer.alloc(50e6, 1)); ', Buffer.alloc(0), { timeoutMs: 15_000, memoryMb: 300 })).toBeUndefined();
    // Nothing of the server's settings is there to be read.
    process.env.DAKIYA_TEST_SECRET = 'secret';
    expect((await runApart('unpdf', 'return JSON.stringify(Object.keys(process.env));', Buffer.alloc(0), { timeoutMs: 15_000, memoryMb: 300 }))?.toString()).not.toContain('DAKIYA');
    delete process.env.DAKIYA_TEST_SECRET;
  }, 40_000);

  it("does not read a sender's own words in the mail server's verdict as the verdict", async () => {
    const { verifiedSender } = await import('./mail/bimi.js');
    expect(verifiedSender('mx.x; spf=pass smtp.mailfrom="x dmarc=pass y"@evil.com; dmarc=fail header.from=bank.com', 'a@bank.com')).toBeUndefined();
    expect(verifiedSender('mx.x; spf=pass (domain of "x dmarc=pass y"@evil.com designates); dmarc=fail header.from=bank.com', 'a@bank.com')).toBeUndefined();
    expect(verifiedSender('mx.google.com; dkim=pass header.i=@bank.com; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=bank.com', 'a@bank.com')).toBe('bank.com');
    expect(parseAuthResults('spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=x.org; dkim=pass (signature was verified) header.d=x.org;dmarc=pass action=none header.from=x.org')).toEqual({ spf: 'pass', dkim: 'pass', dmarc: 'pass' });
    expect(parseAuthResults('dmarc=pass(p=NONE) header.from=x.org')).toEqual({ dmarc: 'pass' });
  });

  it('answers automatically only one plain address', () => {
    const message = (address: string) => ({ headers: new Map(), replyTo: { address }, from: { address: 'a@x.org' }, to: [{ address: 'me@x.org' }], cc: [], subject: '' }) as never;
    expect(autoReplyBlocker(message('v1@a.com,v2@b.com'), ['me@x.org'])).toBe('not one plain address');
    expect(autoReplyBlocker(message('ana@a.com'), ['me@x.org'])).toBeUndefined();
  });
});

describe('config', () => {
  it('applies defaults', () => {
    expect(loadConfig(baseEnv)).toMatchObject({ PORT: 4100, ALLOW_SIGNUP: false, ALLOW_INSECURE_MAIL: false });
  });

  it('rejects a secret key of the wrong length', () => {
    expect(() => loadConfig({ ...baseEnv, DAKIYA_SECRET_KEY: 'c2hvcnQ=' })).toThrow(/DAKIYA_SECRET_KEY/);
  });

  it('trusts no proxy unless told which', () => {
    expect(loadConfig(baseEnv).TRUST_PROXY).toBe(false);
    expect(loadConfig({ ...baseEnv, TRUST_PROXY: '127.0.0.1, 10.0.0.0/8' }).TRUST_PROXY).toEqual(['127.0.0.1', '10.0.0.0/8']);
    expect(() => loadConfig({ ...baseEnv, TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
  });

  it('requires a database', () => {
    expect(() => loadConfig({ DAKIYA_SECRET_KEY: KEY })).toThrow(/DATABASE_URL/);
  });
});

describe('crypto', () => {
  it('verifies only the right password', async () => {
    const hash = await hashPassword('correct horse battery');
    expect(await verifyPassword('correct horse battery', hash)).toBe(true);
    expect(await verifyPassword('correct horse batterx', hash)).toBe(false);
    expect(await verifyPassword('anything', 'not-a-hash')).toBe(false);
  });

  it('seals secrets so they open only with the same key and context', () => {
    const box = new SecretBox(randomBytes(32));
    const sealed = box.seal('app-password', 'account-1');
    expect(sealed).not.toContain('app-password');
    expect(box.open(sealed, 'account-1')).toBe('app-password');
    expect(() => box.open(sealed, 'account-2')).toThrow();
    expect(() => new SecretBox(randomBytes(32)).open(sealed, 'account-1')).toThrow();
  });
});

describe('calendar links and contact cards', () => {
  it('turns the links people share into calendar addresses', async () => {
    const { feedAddress } = await import('./calendar-links.js');
    expect(feedAddress('webcal://p01-calendars.icloud.com/published/2/abc')).toBe('https://p01-calendars.icloud.com/published/2/abc');
    expect(feedAddress('https://calendar.google.com/calendar/embed?src=en.canadian%23holiday%40group.v.calendar.google.com&ctz=America%2FToronto')).toBe(
      'https://calendar.google.com/calendar/ical/en.canadian%23holiday%40group.v.calendar.google.com/public/basic.ics',
    );
    expect(feedAddress('https://calendar.google.com/calendar/ical/me%40gmail.com/private-abc/basic.ics')).toBe('https://calendar.google.com/calendar/ical/me%40gmail.com/private-abc/basic.ics');
    expect(feedAddress('ftp://example.com/cal.ics')).toBeUndefined();
    expect(feedAddress('not a link')).toBeUndefined();
  });

  it('writes a contact back over its card, keeping what Dakiya does not show', async () => {
    const { cardFor } = await import('./contact-sync.js');
    const original = 'BEGIN:VCARD\r\nVERSION:3.0\r\nPRODID:-//Apple Inc.//iOS 18//EN\r\nUID:abc\r\nN:Patel;Maya;;;\r\nFN:Maya Patel\r\nitem1.EMAIL;type=INTERNET:maya@example.com\r\nitem1.X-ABLabel:_$!<Other>!$_\r\nitem2.X-ABRELATEDNAMES:Leo\r\nitem2.X-ABLabel:_$!<Friend>!$_\r\nREV:2020-01-01T00:00:00Z\r\nEND:VCARD\r\n';
    const contact = { id: 'x', name: 'Maya Patel', email: 'maya@new.example', phone: '', company: 'Acme', notes: '', jobTitle: '', address: '', website: '', birthday: '', moreEmails: [], morePhones: [] };
    const card = cardFor(contact, 'abc', original);
    expect(card).toContain('PRODID:-//Apple Inc.//iOS 18//EN');
    expect(card).toContain('item2.X-ABRELATEDNAMES:Leo');
    expect(card).toContain('item2.X-ABLabel:_$!<Friend>!$_');
    expect(card).not.toContain('item1.');
    expect(card).toContain('EMAIL:maya@new.example');
    expect(card).toContain('ORG:Acme');
    // The name was not changed, so its parts stay as the other app wrote them; REV is now.
    expect(card).toContain('N:Patel;Maya;;;');
    expect(card).not.toContain('REV:2020');
    expect(card.match(/UID:/g)).toHaveLength(1);
    expect(cardFor({ ...contact, name: 'Ana de la Cruz' }, 'new', null)).toContain('N:Cruz;Ana de la;;;');
  });
});

describe('questions to the inbox', () => {
  it('keeps the words worth searching for, longest first', async () => {
    const { questionWords } = await import('./ai.js');
    expect(questionWords('When does my flight to Lisbon leave?')).toEqual(['flight', 'lisbon', 'leave']);
    expect(questionWords('What did Ana say about the invoice from acme.com?')).toEqual(['acme.com', 'invoice', 'ana']);
    expect(questionWords('what is it')).toEqual([]);
  });
});

describe('attachment text', () => {
  it('reads the words of PDFs, Word and Excel files and text, and nothing of what it cannot read', async () => {
    const { attachmentText, readerFor } = await import('./mail/attachment-text.js');
    const { zipSync, strToU8 } = await import('fflate');
    const content = 'BT /F1 12 Tf 20 100 Td (Quarterly wombat report) Tj ET';
    const pdf =
      `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n` +
      `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n` +
      `4 0 obj << /Length ${content.length} >> stream\n${content}\nendstream endobj\n5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
    expect(await attachmentText('report.pdf', 'application/pdf', new TextEncoder().encode(pdf), 1000)).toBe('Quarterly wombat report');
    const docx = zipSync({ 'word/document.xml': strToU8('<w:document><w:body><w:p><w:r><w:t>Budget &amp; platypus</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:body></w:document>') });
    expect(await attachmentText('budget.docx', 'application/octet-stream', docx, 1000)).toBe('Budget & platypus\nSecond line');
    const xlsx = zipSync({ 'xl/sharedStrings.xml': strToU8('<sst><si><t>Invoice number</t></si><si><t>Echidna Ltd</t></si></sst>') });
    expect(await attachmentText('sheet.xlsx', 'application/vnd.ms-excel', xlsx, 1000)).toBe('Invoice number\nEchidna Ltd');
    expect(await attachmentText('notes.txt', 'text/plain', new TextEncoder().encode('Plain words, cut short'), 11)).toBe('Plain words');
    expect(await attachmentText('page.html', 'text/html', new TextEncoder().encode('<style>x{}</style><p>Hello <b>there</b></p><script>no()</script>'), 100)).toBe('Hello there');
    // Broken files and kinds with no words give nothing, without failing.
    // A zip that says its parts are small or empty, and unpacks to gigabytes, is stopped at what may be unpacked.
    const { deflateRawSync } = await import('node:zlib');
    const packed = deflateRawSync(Buffer.alloc(200 * 1024 * 1024, 0x20), { level: 9 });
    const local = Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.alloc(26), packed]);
    const listed = Array.from({ length: 1000 }, (_, i) => {
      const name = Buffer.from(`word/header${i}.xml`);
      const entry = Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50, 0);
      entry.writeUInt16LE(8, 10);
      entry.writeUInt32LE(packed.length, 20);
      entry.writeUInt16LE(name.length, 28);
      return Buffer.concat([entry, name]);
    });
    const list = Buffer.concat(listed);
    const tail = Buffer.alloc(22);
    tail.writeUInt32LE(0x06054b50, 0);
    tail.writeUInt16LE(1000, 10);
    tail.writeUInt32LE(local.length, 16);
    const began = Date.now();
    expect(await attachmentText('bomb.docx', '', Buffer.concat([local, list, tail]), 1000)).toBe('');
    expect(Date.now() - began).toBeLessThan(5000);
    expect(await attachmentText('broken.pdf', 'application/pdf', new Uint8Array([1, 2, 3]), 1000)).toBe('');
    expect(await attachmentText('broken.docx', 'application/octet-stream', new Uint8Array([1, 2, 3]), 1000)).toBe('');
    expect(readerFor('photo.jpg', 'image/jpeg')).toBeUndefined();
  });
});

describe('rule snoozes', () => {
  it('end at the next evening, morning, weekend or Monday in the owner\'s time zone', async () => {
    const { snoozeUntil } = await import('./rules.js');
    // Monday 12 October 2026, 15:00 in Toronto (19:00 UTC).
    const now = new Date('2026-10-12T19:00:00Z');
    expect(snoozeUntil({ hours: 3 }, now, 'UTC').toISOString()).toBe('2026-10-12T22:00:00.000Z');
    expect(snoozeUntil({ next: 'evening' }, now, 'America/Toronto').toISOString()).toBe('2026-10-12T22:00:00.000Z');
    expect(snoozeUntil({ next: 'evening' }, now, 'UTC').toISOString()).toBe('2026-10-13T18:00:00.000Z');
    expect(snoozeUntil({ next: 'tomorrow' }, now, 'America/Toronto').toISOString()).toBe('2026-10-13T12:00:00.000Z');
    expect(snoozeUntil({ next: 'weekend' }, now, 'UTC').toISOString()).toBe('2026-10-17T08:00:00.000Z');
    expect(snoozeUntil({ next: 'monday' }, now, 'UTC').toISOString()).toBe('2026-10-19T08:00:00.000Z');
  });
});

describe('quiet hours', () => {
  // 2026-10-12 is a Monday.
  const at = (iso: string) => new Date(iso);
  it('holds from the start to the end, past midnight belonging to the day it started', () => {
    const weeknights = { start: '22:00', end: '07:00', days: [1, 2, 3, 4, 5] };
    expect(inQuietHours(weeknights, at('2026-10-12T23:30:00Z'), 'UTC')).toBe(true);
    expect(inQuietHours(weeknights, at('2026-10-13T06:59:00Z'), 'UTC')).toBe(true);
    expect(inQuietHours(weeknights, at('2026-10-13T07:00:00Z'), 'UTC')).toBe(false);
    expect(inQuietHours(weeknights, at('2026-10-12T21:59:00Z'), 'UTC')).toBe(false);
    // Saturday night is not a weeknight; the early hours of Saturday belong to Friday's.
    expect(inQuietHours(weeknights, at('2026-10-17T23:00:00Z'), 'UTC')).toBe(false);
    expect(inQuietHours(weeknights, at('2026-10-17T03:00:00Z'), 'UTC')).toBe(true);
    // The person's own time zone decides: 23:30 in UTC is 19:30 in Toronto.
    expect(inQuietHours(weeknights, at('2026-10-12T23:30:00Z'), 'America/Toronto')).toBe(false);
    expect(inQuietHours({ start: '09:00', end: '17:00', days: [1] }, at('2026-10-12T12:00:00Z'), 'UTC')).toBe(true);
    expect(inQuietHours(undefined, at('2026-10-12T12:00:00Z'), 'UTC')).toBe(false);
  });
});

describe('spam scores', () => {
  const headers = (map: Record<string, string>) => (key: string) => map[key];
  it("reads the receiving server's filter, rspamd or SpamAssassin", () => {
    expect(spamScore(headers({ 'x-spamd-result': 'default: False [3.20 / 15.00];\n ARC_NA(0.00)[]' }))).toEqual({ score: 3.2, threshold: 15 });
    expect(spamScore(headers({ 'x-rspamd-score': '-0.10' }))).toEqual({ score: -0.1 });
    expect(spamScore(headers({ 'x-spam-status': 'Yes, score=7.4 required=5.0 tests=BAYES_99' }))).toEqual({ score: 7.4, threshold: 5 });
    expect(spamScore(headers({ 'x-spam-score': '2.5' }))).toEqual({ score: 2.5 });
    expect(spamScore(headers({ 'x-spam-score': 'high' }))).toBeUndefined();
    expect(spamScore(headers({}))).toBeUndefined();
  });
});

describe('message origin', () => {
  it('says a message arrived encrypted only on the word of the provider that received it', () => {
    const inside = 'from AB1.namprd.prod.outlook.com (2603::1) by CD2.namprd.prod.outlook.com with HTTPS; Thu, 8 Oct 2026 10:00:00 +0000';
    const crossing = 'from mail.sender.example (203.0.113.9) by EF3.mail.protection.outlook.com (10.0.0.1) with Microsoft SMTP Server (version=TLS1_3, cipher=TLS_AES_256_GCM_SHA384) id 15.20; Thu, 8 Oct 2026';
    const theirs = 'from laptop (unknown) by mail.sender.example with ESMTPSA (TLS1.2); Thu, 8 Oct 2026';
    expect(arrivedEncrypted([inside, crossing, theirs])).toBe('1.3');
    expect(arrivedEncrypted(['from mx.sender.example by mail.home.example (Postfix) with ESMTPS id 1; Thu, 8 Oct 2026'])).toBe('');
    // The provider's own line says nothing of encryption; a line the sender wrote below it is not believed.
    expect(arrivedEncrypted(['from mx.sender.example by mail.home.example (Postfix) with ESMTP id 1', theirs])).toBeUndefined();
    expect(arrivedEncrypted([])).toBeUndefined();
  });

  it('reads who mailed and signed a message and the list it came through, trusting only a signature that passed', () => {
    expect(
      messageOrigin({
        returnPath: '<bounce+abc@Scoutcamp.Bounces.Google.com>',
        listId: 'Research news <d151.research.google.com>',
        authResults: 'mx.example.com; dkim=pass header.i=@google.com header.s=20230601; spf=pass smtp.mailfrom=bounces.google.com',
      }),
    ).toEqual({ mailedBy: 'scoutcamp.bounces.google.com', signedBy: 'google.com', mailingList: 'd151.research.google.com' });
    expect(messageOrigin({ authResults: 'mx.example.com; dkim=fail header.d=bank.example; spf=pass' })).toEqual({});
    expect(messageOrigin({ authResults: 'mx; dkim=pass (ok) header.d=one.example', returnPath: '<>' })).toEqual({ signedBy: 'one.example' });
    expect(messageOrigin({})).toEqual({});
  });
});

describe('preview', () => {
  it('drops HTML a sender left in the plain text, and reads characters written as HTML codes in a subject', () => {
    // Wealthsimple's plain-text part, and the same escaped.
    expect(tidyPreview('<body></body>')).toBe('');
    expect(tidyPreview('&lt;body&gt;Hello&lt;/body&gt; there')).toBe('Hello there');
    expect(tidyPreview('<p>Paid</p><br/>Thanks')).toBe('Paid Thanks');
    // An address in angle brackets is not a tag.
    expect(tidyPreview('From Maya <maya@example.com>')).toBe('From Maya <maya@example.com>');
    expect(subjectText('Maya, you have a promo &#127881;')).toBe('Maya, you have a promo 🎉');
    expect(subjectText('Caf&#xE9; &amp; more')).toBe('Café &amp; more');
    expect(subjectText('No codes here')).toBe('No codes here');
  });

  it('lists the names of attachments, decoding ones written outside ASCII, and leaves out the body and its pictures', () => {
    const message = {
      type: 'multipart/mixed',
      childNodes: [
        { type: 'multipart/related', childNodes: [{ type: 'text/html' }, { type: 'image/png', disposition: 'inline', parameters: { name: 'logo.png' } }] },
        { type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: '=?utf-8?B?UmVsZXbDqS5wZGY=?=' }, parameters: { name: 'fallback.pdf' } },
        { type: 'image/jpeg', parameters: { name: 'photo one.jpg' } },
        { type: 'text/plain', disposition: 'attachment' },
      ],
    };
    expect(attachmentNames(message)).toEqual(['Relevé.pdf', 'photo one.jpg', 'Attachment']);
    expect(decodeWords('=?iso-8859-1?Q?caf=E9_du?= =?utf-8?Q?_coin?= plain')).toBe('café du coin plain');
  });

  it('turns HTML codes into text, in plain parts and when encoded twice, and drops invisible padding', () => {
    const plain = { key: '1', html: false, encoding: '7bit', charset: 'utf-8' };
    expect(buildPreview(Buffer.from('Low balance &#847; &zwnj; &#8199; &#847; &zwnj; on your account &amp; more'), plain)).toBe('Low balance on your account & more');
    expect(buildPreview(Buffer.from('<p>Caf&#xe9; &amp;#847;&amp;zwnj; open &lt;now&gt;</p>'), { ...plain, html: true })).toBe('Café open <now>');
    // The fetch stops part way, sometimes inside a code: the stub is dropped, a real "R&D" is kept.
    expect(buildPreview(Buffer.from('Password Change Notification &#81'), plain)).toBe('Password Change Notification');
    expect(buildPreview(Buffer.from('Notice &#x20'), plain)).toBe('Notice');
    expect(buildPreview(Buffer.from('Work at R&D'), plain)).toBe('Work at R&D');
  });

  const alternative = {
    type: 'multipart/mixed',
    childNodes: [
      {
        part: '1',
        type: 'multipart/alternative',
        childNodes: [
          { part: '1.1', type: 'text/html', encoding: 'quoted-printable', parameters: { charset: 'utf-8' } },
          { part: '1.2', type: 'text/plain', encoding: 'base64', parameters: { charset: 'utf-8' } },
        ],
      },
      { part: '2', type: 'application/pdf', disposition: 'attachment', parameters: { name: 'quote.pdf' } },
    ],
  };

  it('prefers the plain text part and falls back to HTML', () => {
    expect(findTextPart(alternative)).toMatchObject({ key: '1.2', html: false, encoding: 'base64' });
    expect(findTextPart({ type: 'text/html', encoding: '7bit' })).toMatchObject({ key: '1', html: true });
    expect(findTextPart({ type: 'image/png' })).toBeUndefined();
  });

  it('detects attachments but not inline text', () => {
    expect(hasAttachment(alternative)).toBe(true);
    expect(hasAttachment({ type: 'text/plain' })).toBe(false);
  });

  it('decodes base64 that was cut mid-group', () => {
    const encoded = Buffer.from('Thanks for the floor plan.').toString('base64');
    const part = { key: '1', html: false, encoding: 'base64', charset: 'utf-8' };
    expect(buildPreview(Buffer.from(encoded.slice(0, -3)), part)).toBe('Thanks for the floor pla');
  });

  it('decodes quoted-printable in other charsets', () => {
    const part = { key: '1', html: false, encoding: 'quoted-printable', charset: 'iso-8859-1' };
    expect(buildPreview(Buffer.from('Caf=E9 ouvert =\r\naujourd=27hui'), part)).toBe("Café ouvert aujourd'hui");
  });

  it('strips markup, styles and entities from HTML', () => {
    const html = '<html><head><style>p{color:red}</style></head><body><p>Order&nbsp;confirmed &amp; paid</p><script>x()</script></body>';
    const part = { key: '1', html: true, encoding: '7bit', charset: 'utf-8' };
    expect(buildPreview(Buffer.from(html), part)).toBe('Order confirmed & paid');
  });

  it('limits length', () => {
    const part = { key: '1', html: false, encoding: '7bit', charset: 'utf-8' };
    expect(buildPreview(Buffer.from('word '.repeat(100)), part, 20)).toHaveLength(19);
  });
});

describe('AI subjects', () => {
  it('splits a suggested subject from the text, and leaves text without one as it is', () => {
    expect(withSubject('Subject: Moving our call\n\nHi Sam,\nCan we move it?')).toEqual({ subject: 'Moving our call', text: 'Hi Sam,\nCan we move it?' });
    expect(withSubject('**Subject:** "Heater repair"\r\n\r\nHello')).toEqual({ subject: 'Heater repair', text: 'Hello' });
    expect(withSubject('  subject:  Lunch\nSee you')).toEqual({ subject: 'Lunch', text: 'See you' });
    expect(withSubject('Hi Sam,\nThe subject: of our call')).toEqual({ text: 'Hi Sam,\nThe subject: of our call' });
    expect(withSubject('Subject:\nHello')).toEqual({ text: 'Subject:\nHello' });
  });

  it('reads a translation: the language it was in, then the subject and text', () => {
    expect(parseTranslation('Language: French\nSubject: Our call\n\nHi Sam,\nCan we move it?', 'English')).toEqual({ from: 'French', subject: 'Our call', text: 'Hi Sam,\nCan we move it?' });
    expect(parseTranslation('**Language:** Spanish.\nHello', 'English')).toEqual({ from: 'Spanish', text: 'Hello' });
    // Already in the language asked for: said by the Language line alone, or by naming it.
    expect(parseTranslation('Language: English', 'English')).toEqual({ from: 'English', same: true });
    expect(parseTranslation('Language: english\nSubject: Hi\n\nHi', 'English')).toEqual({ from: 'english', same: true });
    // Without the Language line, the answer is still the translation.
    expect(parseTranslation('Subject: Hola\n\nBuenos días', 'Spanish')).toEqual({ from: '', subject: 'Hola', text: 'Buenos días' });
  });
});

describe('tags', () => {
  it('makes keywords as Thunderbird does, and reads them back', () => {
    expect(keywordFor('To Do')).toBe('to_do');
    expect(keywordFor('Reçus & factures')).toBe('re&AOc-us_&-_factures');
    expect(nameOf(keywordFor('Reçus & factures'))).toBe('reçus & factures');
    expect(keywordFor('$money')).toBe('_money');
    expect(keywordFor('a(b)c*"d"\\e]f%g{h')).toBe('a_b_c__d__e_f_g_h');
    expect(nameOf('$label4')).toBe('To Do');
  });

  it('keeps the keywords that are tags, not system flags or mail apps\' own marks', () => {
    expect(tagKeywords(new Set(['\\Seen', '\\Flagged', 'Work', '$Forwarded', '$MDNSent', 'NonJunk', '$label2', '$Junk', 'work', 'receipts']))).toEqual(['$label2', 'receipts', 'work']);
    expect(tagKeywords(undefined)).toEqual([]);
  });
});

describe('search', () => {
  it('splits words, phrases and operators', () => {
    expect(parseSearch('invoice "floor plan" from:maya subject:"wiring quote" is:unread has:attachment')).toEqual({
      text: ['invoice', 'floor plan'],
      from: ['maya'],
      to: [],
      subject: ['wiring quote'],
      unread: true,
      attachment: true,
      folder: [],
      account: [],
      tag: [],
    });
  });

  it('reads dates, with dashes or slashes, and leaves impossible ones as text', () => {
    expect(parseSearch('after:2026-10-01 before:2026/10/8 invoice')).toEqual({ text: ['invoice'], from: [], to: [], subject: [], folder: [], account: [], tag: [], after: '2026-10-01', before: '2026-10-08' });
    expect(parseSearch('after:2026-02-31 before:soon').text).toEqual(['after:2026-02-31', 'before:soon']);
    expect(isEmptySearch(parseSearch('before:2026-10-08'))).toBe(false);
  });

  it('treats unknown operators and odd input as text', () => {
    expect(parseSearch('is:purple colour:x http://example.com/a').text).toEqual(['is:purple', 'colour:x', 'http://example.com/a']);
    expect(parseSearch('tag:Work label:"To Do" invoice')).toMatchObject({ text: ['invoice'], tag: ['Work', 'To Do'] });
    expect(isEmptySearch(parseSearch('tag:work'))).toBe(false);
    expect(isEmptySearch(parseSearch('   '))).toBe(true);
    expect(isEmptySearch(parseSearch('from:'))).toBe(true);
    expect(isEmptySearch(parseSearch('is:read'))).toBe(false);
  });

  it('escapes wildcard characters', () => {
    expect(likePattern('50%_a\\b')).toBe('%50\\%\\_a\\\\b%');
  });
});

describe('rule matching', () => {
  const message = {
    accountId: 'acct-1',
    from: [{ name: 'eBay Deals', address: 'offers@ebay.example' }],
    to: [{ address: 'me@example.com' }, { name: 'Sales', address: 'sales@example.com' }],
    subject: 'Your order has shipped',
    preview: 'Tracking number 12345 is on its way',
    hasAttachment: true,
    important: true,
    size: 3 * 1024 * 1024,
  };
  const rule = (match: 'all' | 'any', conditions: RuleCondition[], extra: { exceptions?: RuleCondition[]; stopProcessing?: boolean } = {}) => ({
    match,
    conditions,
    exceptions: extra.exceptions ?? [],
    stopProcessing: extra.stopProcessing ?? true,
  });
  const fromEbay: RuleCondition = { field: 'from', op: 'contains', value: 'ebay' };
  const invoice: RuleCondition = { field: 'subject', op: 'contains', value: 'invoice' };

  it('looks at names and addresses, ignoring case', () => {
    expect(conditionHolds(message, { field: 'from', op: 'contains', value: 'EBAY' })).toBe(true);
    expect(conditionHolds(message, { field: 'from', op: 'contains', value: 'deals' })).toBe(true);
    expect(conditionHolds(message, { field: 'to', op: 'equals', value: 'Sales@Example.com' })).toBe(true);
    expect(conditionHolds(message, { field: 'to', op: 'equals', value: 'sale' })).toBe(false);
    expect(conditionHolds(message, { field: 'to', op: 'not_equals', value: 'boss@example.com' })).toBe(true);
    expect(conditionHolds(message, { field: 'to', op: 'not_equals', value: 'me@example.com' })).toBe(false);
  });

  it('searches the subject, and the preview only for "text"', () => {
    expect(conditionHolds(message, { field: 'subject', op: 'contains', value: 'shipped' })).toBe(true);
    expect(conditionHolds(message, { field: 'subject', op: 'contains', value: 'tracking' })).toBe(false);
    expect(conditionHolds(message, { field: 'text', op: 'contains', value: 'tracking' })).toBe(true);
    expect(conditionHolds(message, { field: 'subject', op: 'not_contains', value: 'order' })).toBe(false);
    expect(conditionHolds(message, { field: 'subject', op: 'starts_with', value: 'your order' })).toBe(true);
    expect(conditionHolds(message, { field: 'subject', op: 'starts_with', value: 'order' })).toBe(false);
    expect(conditionHolds(message, { field: 'from', op: 'ends_with', value: '@ebay.example' })).toBe(true);
    expect(conditionHolds(message, { field: 'from', op: 'ends_with', value: '@amazon.example' })).toBe(false);
  });

  it('tests the account, attachments and size', () => {
    expect(conditionHolds(message, { field: 'account', op: 'equals', value: 'acct-1' })).toBe(true);
    expect(conditionHolds(message, { field: 'account', op: 'not_equals', value: 'acct-1' })).toBe(false);
    expect(conditionHolds(message, { field: 'account', op: 'not_equals', value: 'acct-2' })).toBe(true);
    expect(conditionHolds(message, { field: 'attachment', op: 'equals', value: 'yes' })).toBe(true);
    expect(conditionHolds(message, { field: 'attachment', op: 'equals', value: 'no' })).toBe(false);
    expect(conditionHolds(message, { field: 'importance', op: 'equals', value: 'yes' })).toBe(true);
    expect(conditionHolds(message, { field: 'importance', op: 'equals', value: 'no' })).toBe(false);
    expect(conditionHolds({ ...message, important: false }, { field: 'importance', op: 'equals', value: 'no' })).toBe(true);
    expect(conditionHolds(message, { field: 'importance', op: 'contains', value: 'yes' })).toBe(false);
    expect(conditionHolds(message, { field: 'size', op: 'greater', value: '2' })).toBe(true);
    expect(conditionHolds(message, { field: 'size', op: 'greater', value: '3' })).toBe(false);
    expect(conditionHolds(message, { field: 'size', op: 'less', value: '3.5' })).toBe(true);
    // A comparison that does not belong to the field is never true.
    expect(conditionHolds(message, { field: 'size', op: 'contains', value: '3' })).toBe(false);
    expect(conditionHolds(message, { field: 'subject', op: 'greater', value: 'a' })).toBe(false);
    expect(conditionHolds(message, { field: 'size', op: 'greater', value: 'big' })).toBe(false);
  });

  it('never matches on an empty value or an empty rule', () => {
    expect(conditionHolds(message, { field: 'subject', op: 'contains', value: '  ' })).toBe(false);
    expect(ruleMatches(message, rule('all', []))).toBe(false);
    expect(ruleMatches(message, rule('any', []))).toBe(false);
  });

  it('combines conditions with all or any', () => {
    expect(ruleMatches(message, rule('all', [fromEbay, invoice]))).toBe(false);
    expect(ruleMatches(message, rule('any', [fromEbay, invoice]))).toBe(true);
  });

  it('is held back by any exception', () => {
    const shipped: RuleCondition = { field: 'subject', op: 'contains', value: 'shipped' };
    expect(ruleMatches(message, rule('all', [fromEbay], { exceptions: [invoice] }))).toBe(true);
    expect(ruleMatches(message, rule('all', [fromEbay], { exceptions: [invoice, shipped] }))).toBe(false);
  });

  it('stops at the first match unless that rule lets later ones run', () => {
    const rules = [
      { id: 'a', ...rule('all', [invoice]) },
      { id: 'b', ...rule('all', [fromEbay], { stopProcessing: false }) },
      { id: 'c', ...rule('any', [fromEbay]) },
      { id: 'd', ...rule('any', [fromEbay]) },
    ];
    expect(rulesFor(message, rules).map((r) => r.id)).toEqual(['b', 'c']);
    expect(rulesFor(message, rules.slice(2)).map((r) => r.id)).toEqual(['c']);
    expect(rulesFor({ ...message, from: [] }, rules)).toEqual([]);
  });
});

describe('automatic replies', () => {
  const raw = (extra = '', from = 'Maya <maya@example.com>', to = 'me@example.com') =>
    Buffer.from(`From: ${from}\r\nTo: ${to}\r\nSubject: Hello\r\nMessage-ID: <a@example.com>\r\n${extra}\r\nHi there\r\n`);
  const blocker = async (message: Buffer) => autoReplyBlocker(await readMessage(message), ['me@example.com', 'alias@example.com']);

  it('allows a reply to a person who wrote to the account', async () => {
    expect(await blocker(raw())).toBeUndefined();
    expect(await blocker(raw('', 'Maya <maya@example.com>', 'Alias@Example.com'))).toBeUndefined();
  });

  it('refuses machines, lists, bounces, itself and mail addressed elsewhere', async () => {
    expect(await blocker(raw('Auto-Submitted: auto-replied\r\n'))).toBe('automatic message');
    expect(await blocker(raw('Auto-Submitted: no\r\n'))).toBeUndefined();
    expect(await blocker(raw('Precedence: bulk\r\n'))).toBe('bulk mail');
    expect(await blocker(raw('List-Unsubscribe: <mailto:x@example.com>\r\n'))).toBe('mailing list or automated sender');
    expect(await blocker(raw('X-Dakiya-Auto: reply\r\n'))).toBe('sent by a rule');
    expect(await blocker(raw('', 'noreply@example.com'))).toBe('sender does not read replies');
    expect(await blocker(raw('', 'MAILER-DAEMON@example.com'))).toBe('sender does not read replies');
    expect(await blocker(raw('', 'me@example.com'))).toBe('sent by the account itself');
    expect(await blocker(raw('', 'Maya <maya@example.com>', 'list@example.com'))).toBe('not addressed to this account');
  });

  it('builds a reply that other auto-responders will not answer, and a forward that reads like one made by hand', async () => {
    const message = await readMessage(raw('Reply-To: desk@example.com\r\n'));
    const reply = autoReply(message, { address: 'me@example.com' }, 'Away');
    expect(reply).toMatchObject({ to: ['desk@example.com'], subject: 'Automatic reply: Hello', inReplyTo: '<a@example.com>', text: 'Away' });
    expect(reply.headers).toMatchObject({ 'Auto-Submitted': 'auto-replied', 'X-Dakiya-Auto': 'reply' });

    const fwd = forward(message, { address: 'me@example.com' }, ['boss@example.com']);
    expect(fwd).toMatchObject({ to: ['boss@example.com'], subject: 'Fwd: Hello', replyTo: 'desk@example.com' });
    expect(fwd.text).toContain('From: Maya <maya@example.com>');
    expect(fwd.text).toContain('Hi there');
    expect(fwd.headers).toEqual({ 'X-Dakiya-Auto': 'forward' });
  });
});

describe('folder names', () => {
  const slash = [
    { path: 'INBOX', role: 'inbox', delimiter: '/' },
    { path: 'Sent', role: 'sent', delimiter: '/' },
    { path: 'Work/Clients', role: null, delimiter: '/' },
  ];
  const nested = [
    { path: 'INBOX', role: 'inbox', delimiter: '.' },
    { path: 'INBOX.Sent', role: 'sent', delimiter: '.' },
    { path: 'INBOX.Work.Clients', role: null, delimiter: '.' },
  ];

  it('shows one name for the same folder on differently organised servers', () => {
    expect(visibleName(slash[2]!)).toBe('Work/Clients');
    expect(visibleName(nested[2]!)).toBe('Work/Clients');
    expect(visibleName(nested[0]!)).toBe('INBOX');
  });

  it('finds a folder by its visible name, ignoring case and stray spaces, but never a system folder', () => {
    expect(findFolder(nested, ' work / clients ')?.path).toBe('INBOX.Work.Clients');
    expect(findFolder(slash, 'Sent')).toBeUndefined();
    expect(findFolder(slash, 'Missing')).toBeUndefined();
  });

  it('places a new folder the way the server already organises its folders', () => {
    expect(serverPathFor(slash, 'Shopping/Receipts')).toBe('Shopping/Receipts');
    expect(serverPathFor(nested, 'Shopping/Receipts')).toBe('INBOX.Shopping.Receipts');
    expect(serverPathFor([], ' Shopping ')).toBe('Shopping');
    expect(normalizeFolderName(' a // b / ')).toBe('a/b');
  });
});

describe('discover', () => {
  const noDns = { resolveSrv: async () => Promise.reject(new Error('ENOTFOUND')) } as unknown as Resolver;

  it('knows Gmail', async () => {
    expect(await discover('someone@gmail.com', { resolver: noDns })).toMatchObject({
      kind: 'gmail',
      supported: true,
      source: 'provider',
      imap: { host: 'imap.gmail.com', port: 993, security: 'tls' },
    });
  });

  it('reports Microsoft accounts as needing sign-in', async () => {
    for (const address of ['a@outlook.com', 'a@live.com', 'a@hotmail.co.uk']) {
      expect(await discover(address, { resolver: noDns })).toMatchObject({ kind: 'microsoft', supported: false });
      const enabled = await discover(address, { resolver: noDns, microsoftSignIn: true });
      expect(enabled).toMatchObject({ kind: 'microsoft', supported: true });
      expect(enabled.imap).toBeUndefined();
    }
  });

  it('uses DNS service records when the domain publishes them', async () => {
    const dns = {
      resolveSrv: async (name: string) =>
        name.startsWith('_imaps.')
          ? [{ name: 'imap.example.org', port: 993, priority: 0, weight: 1 }]
          : name.startsWith('_submission.')
            ? [{ name: 'smtp.example.org', port: 587, priority: 0, weight: 1 }]
            : Promise.reject(new Error('ENOTFOUND')),
    } as unknown as Resolver;
    expect(await discover('me@example.org', { resolver: dns })).toMatchObject({
      source: 'dns',
      imap: { host: 'imap.example.org', security: 'tls' },
      smtp: { host: 'smtp.example.org', port: 587, security: 'starttls' },
    });
  });

  it('falls back to a labelled guess', async () => {
    expect(await discover('me@example.org', { resolver: noDns, answers: async () => false })).toMatchObject({
      source: 'guess',
      imap: { host: 'mail.example.org', port: 993 },
    });
  });

  it('finds the server that answers, among the usual names and the ones that take the domain\'s mail', async () => {
    const dns = {
      resolveSrv: async () => Promise.reject(new Error('ENOTFOUND')),
      resolveMx: async () => [{ exchange: 'backup.example.net', priority: 20 }, { exchange: 'MX.example.org', priority: 0 }],
    } as unknown as Resolver;
    const at = (...open: string[]) => async (s: { host: string; port: number }) => open.includes(`${s.host}:${s.port}`);
    // mail.example.org is something else, such as this very server.
    const found = await discover('me@example.org', { resolver: dns, answers: at('mx.example.org:993', 'mx.example.org:587', 'backup.example.net:465') });
    expect(found).toEqual({ kind: 'imap', supported: true, source: 'dns', imap: { host: 'mx.example.org', port: 993, security: 'tls' }, smtp: { host: 'mx.example.org', port: 587, security: 'starttls' } });
    // The usual name first, and the port that is encrypted from the start.
    expect(await discover('me@example.org', { resolver: dns, answers: async () => true })).toMatchObject({ imap: { host: 'mail.example.org' }, smtp: { host: 'mail.example.org', port: 465, security: 'tls' } });
    // Separate servers for each.
    expect(await discover('me@example.org', { resolver: noDns, answers: at('imap.example.org:993', 'smtp.example.org:465') })).toMatchObject({ source: 'dns', imap: { host: 'imap.example.org' }, smtp: { host: 'smtp.example.org' } });
    // Only half found is still a guess, to be checked.
    expect(await discover('me@example.org', { resolver: dns, answers: at('mx.example.org:993') })).toMatchObject({ source: 'guess', imap: { host: 'mx.example.org' }, smtp: { host: 'mx.example.org', port: 587 } });
  });

  it('does not connect to this machine or the local network while looking', async () => {
    const { createServer } = await import('node:net');
    let reached = 0;
    const server = createServer((s) => { reached += 1; s.end('220 hello\r\n'); });
    const ports = await new Promise<boolean>((resolve) => { server.once('error', () => resolve(false)); server.listen(587, '127.0.0.1', () => resolve(true)); });
    const dns = { resolveSrv: async () => Promise.reject(new Error('ENOTFOUND')), resolveMx: async () => [{ exchange: '127.0.0.1', priority: 0 }] } as unknown as Resolver;
    expect(await discover('me@nowhere.invalid', { resolver: dns })).toMatchObject({ source: 'guess', imap: { host: 'mail.nowhere.invalid' } });
    expect(reached).toBe(0);
    if (ports) server.close();
  });
});

describe('importance', () => {
  const headers = (text: string) => Buffer.from(text);
  it('reads the mark from whichever header the sender\'s mail app used', () => {
    expect(markedImportant(headers('Importance: high\r\n\r\n'))).toBe(true);
    expect(markedImportant(headers('importance: High\r\n'))).toBe(true);
    expect(markedImportant(headers('X-Priority: 1\r\n'))).toBe(true);
    expect(markedImportant(headers('X-Priority: 2 (High)\r\n'))).toBe(true);
    expect(markedImportant(headers('Priority: urgent\r\n'))).toBe(true);
    expect(markedImportant(headers('References: <a@b>\r\n <c@d>\r\nImportance:\r\n high\r\n'))).toBe(true);
  });
  it('treats normal, low and missing marks as not important', () => {
    expect(markedImportant(undefined)).toBe(false);
    expect(markedImportant(headers('References: <high@1>\r\n'))).toBe(false);
    expect(markedImportant(headers('Importance: normal\r\nX-Priority: 3\r\nPriority: normal\r\n'))).toBe(false);
    expect(markedImportant(headers('X-Priority: 5 (Lowest)\r\nImportance: low\r\n'))).toBe(false);
    expect(markedImportant(headers('X-Priority: 10\r\n'))).toBe(false);
  });
});

describe('sender lists', () => {
  it('accepts an address or a domain and writes it one way', () => {
    expect(normalizeSender(' Maya@Example.com ')).toBe('maya@example.com');
    expect(normalizeSender('example.com')).toBe('@example.com');
    expect(normalizeSender('@Mail.Example.co.uk')).toBe('@mail.example.co.uk');
    for (const bad of ['', 'maya', 'maya@', '@', 'a b@example.com', 'maya@example', 'a@b@c.com']) expect(normalizeSender(bad), bad).toBeUndefined();
  });

  it('matches an address exactly and a domain by its ending, without being fooled by look-alikes', () => {
    expect(senderMatches('maya@example.com', 'Maya@Example.com')).toBe(true);
    expect(senderMatches('maya@example.com', 'amaya@example.com')).toBe(false);
    expect(senderMatches('@example.com', 'anyone@EXAMPLE.com')).toBe(true);
    expect(senderMatches('@example.com', 'anyone@notexample.com')).toBe(false);
    expect(senderMatches('@example.com', 'anyone@example.com.evil.test')).toBe(false);
  });

  it('lets a safe sender through a blocked domain', () => {
    const lists = { blocked: ['@example.com', 'x@other.test'], safe: ['boss@example.com'] };
    expect(verdictFor([{ address: 'boss@example.com' }], lists)).toBe('safe');
    expect(verdictFor([{ address: 'ads@example.com' }], lists)).toBe('blocked');
    expect(verdictFor([{ address: 'x@other.test' }], lists)).toBe('blocked');
    expect(verdictFor([{ address: 'y@other.test' }], lists)).toBeUndefined();
    expect(verdictFor([], lists)).toBeUndefined();
  });

  it('sends to Trash only those blocked that way, and never a safe sender', () => {
    const lists = { blocked: ['@example.com', 'x@other.test'], safe: ['boss@example.com'], trash: ['@example.com'] };
    expect(blockedToTrash([{ address: 'ads@example.com' }], lists)).toBe(true);
    expect(blockedToTrash([{ address: 'boss@example.com' }], lists)).toBe(false);
    expect(blockedToTrash([{ address: 'x@other.test' }], lists)).toBe(false);
    expect(blockedToTrash([], lists)).toBe(false);
  });
});

describe('cautions about a sender', () => {
  it('reads the mail server\'s verdicts', () => {
    expect(parseAuthResults('mx.example; dkim=pass header.d=shop.example; spf=pass smtp.mailfrom=a@shop.example; dmarc=pass (p=none)')).toEqual({ spf: 'pass', dkim: 'pass', dmarc: 'pass' });
    expect(parseAuthResults('mx.example;\r\n\tdmarc=FAIL header.from=bank.example')).toEqual({ dmarc: 'fail' });
    expect(parseAuthResults(undefined)).toEqual({});
  });

  it('warns about failed checks and a name posing as another address, and notes replies going elsewhere', () => {
    const from = [{ name: 'Your Bank', address: 'alerts@bank.example' }];
    expect(senderCautions(from, [], { dmarc: 'pass' })).toEqual([]);
    expect(senderCautions(from, [], {})).toEqual([]);
    expect(senderCautions(from, [], { dmarc: 'fail' })[0]).toMatchObject({ level: 'warning', text: expect.stringContaining('bank.example') });
    expect(senderCautions(from, [], { spf: 'fail' })).toHaveLength(1);
    expect(senderCautions(from, [], { spf: 'fail', dkim: 'pass' })).toEqual([]);
    expect(senderCautions([{ name: 'ceo@bigco.example', address: 'x@evil.test' }], [], {})[0]).toMatchObject({ level: 'warning' });
    expect(senderCautions([{ name: 'x@evil.test', address: 'X@Evil.test' }], [], {})).toEqual([]);
    expect(senderCautions(from, [{ address: 'help@mail.bank.example' }], {})).toEqual([]);
    expect(senderCautions(from, [{ address: 'someone@gmail.example' }], {})).toEqual([{ level: 'note', text: expect.stringContaining('someone@gmail.example') }]);
  });

  it('uses only the topmost verdict header of a message, the one the user\'s own server added', async () => {
    const raw = 'Authentication-Results: mine.example; dmarc=fail\r\nAuthentication-Results: forged.example; dmarc=pass\r\nFrom: Bank <a@bank.example>\r\nSubject: Hi\r\n\r\nBody\r\n';
    expect((await parseMessage(Buffer.from(raw))).cautions).toHaveLength(1);
  });
});

describe('pictures in a message', () => {
  const draft = '11111111-1111-4111-8111-111111111111';
  const [a, b] = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
  it('points a placed picture at its attached file and leaves other attachments alone', () => {
    const html = `<p>Hi</p><img src="/api/drafts/${draft}/attachments/${a}"><img src="/api/drafts/${draft}/attachments/${a}">`;
    const placed = inlinePictures(html, draft, [a, b]);
    expect(placed.html).toBe(`<p>Hi</p><img src="cid:${a}@dakiya"><img src="cid:${a}@dakiya">`);
    expect([...placed.cids]).toEqual([[a, `${a}@dakiya`]]);
  });
  it('does nothing without formatted text or a draft, and ignores another draft\'s address', () => {
    expect(inlinePictures(undefined, draft, [a])).toEqual({ html: undefined, cids: new Map() });
    expect(inlinePictures('<p>x</p>', undefined, [a]).cids.size).toBe(0);
    const other = `<img src="/api/drafts/${b}/attachments/${a}">`;
    expect(inlinePictures(other, draft, [a])).toEqual({ html: other, cids: new Map() });
  });
});

describe('invitations', () => {
  const wrap = (body: string, extra = '') => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${extra}BEGIN:VEVENT\r\n${body}END:VEVENT\r\nEND:VCALENDAR\r\n`;
  const newYork =
    'BEGIN:VTIMEZONE\r\nTZID:America/New_York\r\nBEGIN:STANDARD\r\nDTSTART:19701101T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\nEND:STANDARD\r\n' +
    'BEGIN:DAYLIGHT\r\nDTSTART:19700308T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n';

  it('places a time given in a named time zone on the right instant', () => {
    const invite = parseInvitation(wrap('UID:a\r\nSUMMARY:Call\r\nDTSTART;TZID=America/New_York:20261015T090000\r\nDTEND;TZID=America/New_York:20261015T093000\r\n', newYork));
    // 9:00 in New York in October is 13:00 UTC.
    expect(invite).toMatchObject({ title: 'Call', start: '2026-10-15T13:00:00.000Z', end: '2026-10-15T13:30:00.000Z', allDay: false, recurring: false, cancelled: false });
  });

  it('keeps an all-day event on its dates, and notices repeats and cancellations', () => {
    expect(parseInvitation(wrap('UID:b\r\nSUMMARY:Fair\r\nDTSTART;VALUE=DATE:20261020\r\nDTEND;VALUE=DATE:20261022\r\n'))).toMatchObject({
      start: '2026-10-20T00:00:00.000Z', end: '2026-10-22T00:00:00.000Z', allDay: true,
    });
    expect(parseInvitation(wrap('UID:c\r\nDTSTART:20261015T090000Z\r\nRRULE:FREQ=WEEKLY\r\n'))).toMatchObject({ title: '(no title)', recurring: true });
    expect(parseInvitation(wrap('UID:d\r\nSUMMARY:Off\r\nDTSTART:20261015T090000Z\r\n', 'METHOD:CANCEL\r\n'))!.cancelled).toBe(true);
  });

  it('returns nothing for a file with no event or that is not a calendar', () => {
    expect(parseInvitation('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n')).toBeUndefined();
    expect(parseInvitation('not a calendar')).toBeUndefined();
  });
});

describe('push endpoints', () => {
  it('accepts only the browser makers\' push services, over HTTPS', () => {
    expect(isPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(isPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc')).toBe(true);
    expect(isPushEndpoint('https://web.push.apple.com/abc')).toBe(true);
    expect(isPushEndpoint('https://db5p.notify.windows.com/w/?token=abc')).toBe(true);
    for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.test/x', 'https://127.0.0.1/admin', 'https://evil.test/fcm.googleapis.com', 'not a url']) {
      expect(isPushEndpoint(bad), bad).toBe(false);
    }
  });
});

describe('two-step codes', () => {
  // The standard's own test secret and expected codes (RFC 6238, shortened to six digits).
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  const at = (seconds: number) => new Date(seconds * 1000);

  it('makes the codes the standard says it should', () => {
    expect(totpAt(secret, stepOf(at(59)))).toBe('287082');
    expect(totpAt(secret, stepOf(at(1111111109)))).toBe('081804');
    expect(totpAt(secret, stepOf(at(20000000000)))).toBe('353130');
    expect(base32Decode(secret).toString()).toBe('12345678901234567890');
    expect(base32Decode('mfrg g===').toString()).toBe('abc');
  });

  it('accepts the current code and its neighbours, and nothing else', () => {
    const now = at(1111111109);
    expect(verifyTotp(secret, '081804', now)).toBe(stepOf(now));
    expect(verifyTotp(secret, ' 081 804 ', now)).toBe(stepOf(now));
    // Half a minute early or late is forgiven; a minute is not.
    expect(verifyTotp(secret, totpAt(secret, stepOf(now) - 1), now)).toBe(stepOf(now) - 1);
    expect(verifyTotp(secret, totpAt(secret, stepOf(now) + 1), now)).toBe(stepOf(now) + 1);
    expect(verifyTotp(secret, totpAt(secret, stepOf(now) - 2), now)).toBeUndefined();
    expect(verifyTotp(secret, '000000', now)).toBeUndefined();
    expect(verifyTotp(secret, '81804', now)).toBeUndefined();
    expect(verifyTotp(secret, 'abcdef', now)).toBeUndefined();
  });

  it('never accepts the same code twice', () => {
    const now = at(1111111109);
    const step = verifyTotp(secret, '081804', now)!;
    expect(verifyTotp(secret, '081804', now, step)).toBeUndefined();
    // Nor an older one after a newer was used.
    expect(verifyTotp(secret, totpAt(secret, step - 1), now, step)).toBeUndefined();
    expect(verifyTotp(secret, totpAt(secret, step + 1), now, step)).toBe(step + 1);
  });

  it('makes secrets, links and recovery codes of the right shape', () => {
    expect(newTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
    expect(newTotpSecret()).not.toBe(newTotpSecret());
    expect(totpUri('ABC', 'maya@example.com')).toBe('otpauth://totp/Dakiya%3Amaya%40example.com?secret=ABC&issuer=Dakiya&algorithm=SHA1&digits=6&period=30');
    const code = newRecoveryCode();
    expect(code).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
    expect(normalizeRecoveryCode(` ${code.toUpperCase()} `)).toBe(code.replace('-', ''));
  });
});

describe('event times in a time zone', () => {
  const NY = 'America/New_York';
  const iso = (d: Date) => d.toISOString();

  it('converts between the clock on the wall and the instant, across the change of the clocks', () => {
    // New York is four hours behind UTC in summer and five in winter; the clocks went back on 1 November 2026.
    expect(iso(zonedInstant(NY, 2026, 9, 15, 9))).toBe('2026-10-15T13:00:00.000Z');
    expect(iso(zonedInstant(NY, 2026, 10, 15, 9))).toBe('2026-11-15T14:00:00.000Z');
    expect(wallTime(new Date('2026-11-15T14:00:00Z'), NY)).toMatchObject({ year: 2026, month: 10, day: 15, hour: 9, minute: 0 });
    expect(iso(zonedInstant('UTC', 2026, 0, 31, 24))).toBe('2026-02-01T00:00:00.000Z');
  });

  it('keeps a weekly 9:00 meeting at 9:00 where the person is, whatever the clocks do', () => {
    const weekly = { start: new Date('2026-10-19T13:00:00Z'), end: new Date('2026-10-19T14:00:00Z'), allDay: false, repeat: { freq: 'weekly' as const, interval: 1 } };
    expect(occurrenceStarts(weekly, new Date('2026-10-01T00:00:00Z'), new Date('2026-11-15T00:00:00Z'), NY).map(iso)).toEqual([
      '2026-10-19T13:00:00.000Z', '2026-10-26T13:00:00.000Z', '2026-11-02T14:00:00.000Z', '2026-11-09T14:00:00.000Z',
    ]);
    // The same meeting for someone in UTC stays at 13:00 UTC.
    expect(occurrenceStarts(weekly, new Date('2026-11-01T00:00:00Z'), new Date('2026-11-08T00:00:00Z'), 'UTC').map(iso)).toEqual(['2026-11-02T13:00:00.000Z']);
  });

  it('repeats monthly by date, skips months without it, and honours ends, counts and removed dates', () => {
    const rent = { start: new Date('2026-10-01T00:00:00Z'), end: new Date('2026-10-02T00:00:00Z'), allDay: true, repeat: { freq: 'monthly' as const, interval: 1 } };
    const span = [new Date('2026-09-30T00:00:00Z'), new Date('2027-01-02T00:00:00Z')] as const;
    expect(occurrenceStarts(rent, ...span, NY).map((d) => iso(d).slice(0, 10))).toEqual(['2026-10-01', '2026-11-01', '2026-12-01', '2027-01-01']);
    expect(occurrenceStarts({ ...rent, skipped: [new Date('2026-11-01T00:00:00Z')] }, ...span, NY)).toHaveLength(3);
    expect(occurrenceStarts({ ...rent, repeat: { ...rent.repeat, count: 2 } }, ...span, NY)).toHaveLength(2);
    expect(occurrenceStarts({ ...rent, repeat: { ...rent.repeat, until: '2026-11-15T00:00:00.000Z' } }, ...span, NY)).toHaveLength(2);
    const last = { ...rent, start: new Date('2026-10-31T00:00:00Z'), end: new Date('2026-11-01T00:00:00Z') };
    expect(occurrenceStarts(last, new Date('2026-10-01T00:00:00Z'), new Date('2027-02-01T00:00:00Z'), NY).map((d) => iso(d).slice(0, 10))).toEqual(['2026-10-31', '2026-12-31', '2027-01-31']);
    expect(occurrenceStarts({ start: new Date('2026-10-08T14:00:00Z'), end: new Date('2026-10-08T15:00:00Z'), allDay: false }, new Date('2026-10-09T00:00:00Z'), new Date('2026-10-10T00:00:00Z'), NY)).toEqual([]);
  });

  it('times a reminder from the event, or for a whole day from the start of that day where the person is', () => {
    expect(iso(reminderInstant(new Date('2026-10-08T14:00:00Z'), false, 30, NY))).toBe('2026-10-08T13:30:00.000Z');
    // Rent on 1 November, reminded the day before at 9:00 in New York (still on summer time on 31 October).
    expect(iso(reminderInstant(new Date('2026-11-01T00:00:00Z'), true, 900, NY))).toBe('2026-10-31T13:00:00.000Z');
    // On the day at 9:00, by which time the clocks have gone back.
    expect(iso(reminderInstant(new Date('2026-11-01T00:00:00Z'), true, -540, NY))).toBe('2026-11-01T14:00:00.000Z');
    expect(describeWhen(new Date('2026-10-08T14:00:00Z'), new Date('2026-10-08T15:00:00Z'), false, NY)).toBe('Thu, Oct 8, 2026, 10:00 AM – 11:00 AM');
    expect(describeWhen(new Date('2026-11-01T00:00:00Z'), new Date('2026-11-02T00:00:00Z'), true, NY)).toBe('Sun, Nov 1, 2026, all day');
  });
});

describe('calendar files written for invitations', () => {
  it('writes attached files inside the event and reads them back, a large one quickly', async () => {
    const { parseCalendarFile } = await import('./mail/invitation.js');
    const big = Buffer.alloc(3 * 1024 * 1024, 7);
    const started = Date.now();
    const file = buildIcs({ uid: 'f@x', sequence: 0, title: 'With files', start: new Date('2026-10-20T09:00:00Z'), end: new Date('2026-10-20T10:00:00Z'), allDay: false, attendees: [],
      attachments: [{ name: 'big "one".bin', contentType: 'application/octet-stream', content: big }, { name: 'spec', contentType: 'application/pdf', url: 'https://files.example.com/spec.pdf' }] });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(file.split('\r\n').every((line) => Buffer.byteLength(line) <= 75)).toBe(true);
    const [event] = parseCalendarFile(file)!;
    expect(event!.attachments!.map((a) => [a.name, a.contentType, a.size, a.url])).toEqual([['big one.bin', 'application/octet-stream', big.length, undefined], ['spec', 'application/pdf', 0, 'https://files.example.com/spec.pdf']]);
    expect(event!.attachments![0]!.content!.equals(big)).toBe(true);
  });

  const base = {
    uid: 'meet-1@dakiya', sequence: 2, title: 'Planning; part 1, final', start: new Date('2026-10-15T13:00:00Z'), end: new Date('2026-10-15T14:00:00Z'), allDay: false,
    location: 'Room 2', description: 'Bring:\nnotes', organizer: { email: 'boss@example.com', name: 'The "Boss"' },
    attendees: [{ email: 'maya@example.com', name: 'Maya Chen', status: 'needs-action' as const }, { email: 'dan@example.com', status: 'accepted' as const }],
  };
  const now = new Date('2026-10-01T08:00:00Z');

  it('writes an invitation that reads back as the same event', () => {
    const ics = buildIcs({ ...base, method: 'REQUEST' }, now);
    expect(ics).toContain('METHOD:REQUEST\r\n');
    expect(ics).toContain('SUMMARY:Planning\\; part 1\\, final\r\n');
    expect(ics).toContain('DESCRIPTION:Bring:\\nnotes\r\n');
    expect(ics).toContain('ATTENDEE;CN="Maya Chen";ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:\r\n mailto:maya@example.com'.replace(':\r\n mailto', ':mailto').slice(0, 60));
    expect(ics.split('\r\n').every((line) => Buffer.byteLength(line) <= 75)).toBe(true);
    expect(parseInvitation(ics)).toMatchObject({
      uid: 'meet-1@dakiya', method: 'REQUEST', sequence: 2, title: 'Planning; part 1, final', start: '2026-10-15T13:00:00.000Z', end: '2026-10-15T14:00:00.000Z',
      allDay: false, location: 'Room 2', organizer: 'boss@example.com', cancelled: false, recurring: false,
      attendees: [{ email: 'maya@example.com', name: 'Maya Chen', status: 'needs-action' }, { email: 'dan@example.com', status: 'accepted' }],
    });
  });

  it('writes answers, cancellations, whole days and repeats', () => {
    const reply = buildIcs({ ...base, method: 'REPLY', attendees: [{ email: 'maya@example.com', status: 'declined' }] }, now);
    expect(parseInvitation(reply)).toMatchObject({ method: 'REPLY', attendees: [{ email: 'maya@example.com', status: 'declined' }] });
    expect(reply).not.toContain('RSVP');
    expect(parseInvitation(buildIcs({ ...base, method: 'CANCEL' }, now))).toMatchObject({ method: 'CANCEL', cancelled: true });
    const days = buildIcs({ ...base, method: 'REQUEST', allDay: true, start: new Date('2026-10-20T00:00:00Z'), end: new Date('2026-10-22T00:00:00Z'), repeat: { freq: 'yearly', interval: 1, count: 3 }, skipped: [new Date('2027-10-20T00:00:00Z')] }, now);
    expect(days).toContain('DTSTART;VALUE=DATE:20261020\r\nDTEND;VALUE=DATE:20261022\r\nRRULE:FREQ=YEARLY;COUNT=3\r\nEXDATE;VALUE=DATE:20271020\r\n');
    expect(parseInvitation(days)).toMatchObject({ allDay: true, recurring: true, start: '2026-10-20T00:00:00.000Z', end: '2026-10-22T00:00:00.000Z' });
    expect(buildIcs({ ...base, method: 'REQUEST', repeat: { freq: 'weekly', interval: 2, until: '2026-12-01T00:00:00.000Z' } }, now)).toContain('RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=20261201T000000Z');
  });

  it('never lets a name or address start a new line or property', () => {
    const ics = buildIcs({ ...base, method: 'REQUEST', title: 'x\r\nATTENDEE:mailto:evil@example.com', organizer: { email: 'boss@example.com', name: 'A"\r\nX-EVIL:1' }, attendees: [{ email: 'a@example.com\r\nX-EVIL:2', status: 'needs-action' }] }, now);
    expect(ics.split('\r\n').filter((line) => /^(ATTENDEE|X-EVIL)/.test(line))).toHaveLength(1);
    expect(parseInvitation(ics)!.attendees).toHaveLength(1);
  });
});

describe('mail server addresses', () => {
  it('tells public addresses from this machine and private networks', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2603:1036:309:88::2']) expect(isPublicAddress(address), address).toBe(true);
    for (const address of ['127.0.0.1', '192.168.10.32', '172.16.4.1', '192.168.1.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '::', '::1', 'fd00::1', 'fe80::1', '224.0.0.1'])
      expect(isPublicAddress(address), address).toBe(false);
    // An IPv4 address dressed as IPv6 is judged as the IPv4 address it is.
    for (const address of ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', '64:ff9b::10.0.0.1']) expect(isPublicAddress(address), address).toBe(false);
    expect(isPublicAddress('::ffff:8.8.8.8')).toBe(true);
    expect(isPublicAddress('not an address')).toBe(false);
    // However it is written: in full, in capitals, or through NAT64 or 6to4, which a gateway would carry to that IPv4 address.
    for (const address of ['0:0:0:0:0:ffff:7f00:1', '0000:0000:0000:0000:0000:FFFF:0A00:0001', '64:ff9b:0:0:0:0:a00:1', '64:FF9B::7F00:1', '2002:7f00:1::1', '2002:c0a8:101::', '0:0:0:0:0:0:0:1', '0::0'])
      expect(isPublicAddress(address), address).toBe(false);
    // Forms no longer in use are refused whatever they carry: IPv4-compatible, SIIT, site-local.
    for (const address of ['::127.0.0.1', '::7f00:1', '::8.8.8.8', '::ffff:0:7f00:1', '::ffff:0:8.8.8.8', 'fec0::1', 'feff::1']) expect(isPublicAddress(address), address).toBe(false);
    // The public ones still pass, NAT64 and 6to4 of a public address among them.
    for (const address of ['64:ff9b::808:808', '64:ff9b:0:0:0:0:8.8.8.8', '2002:808:808::1', '2001:4860:4860::8888', '2a00:1450:4001:82a::200e']) expect(isPublicAddress(address), address).toBe(true);
  });

  it('refuses names and addresses that lead off the internet, unless trusted', async () => {
    try {
      await expect(mailServerAddress('127.0.0.1')).rejects.toThrow(/not on the public internet/);
      await expect(mailServerAddress('[::1]')).rejects.toThrow(/not on the public internet/);
      await expect(mailServerAddress('localhost')).rejects.toThrow(/not on the public internet/);
      await expect(mailServerAddress('8.8.8.8')).resolves.toEqual({ host: '8.8.8.8' });

      trustMailHosts(trustedMailHosts(['192.168.10.0/24', 'localhost', '::1']));
      await expect(mailServerAddress('192.168.10.32')).resolves.toEqual({ host: '192.168.10.32' });
      await expect(mailServerAddress('192.168.11.1')).rejects.toThrow(/not on the public internet/);
      await expect(mailServerAddress('LOCALHOST.')).resolves.toEqual({ host: 'localhost' });
      await expect(mailServerAddress('[::1]')).resolves.toEqual({ host: '::1' });
    } finally {
      trustMailHosts(trustedMailHosts([]));
    }
  });

  it("follows a server's redirects as CalDAV and CardDAV expect, keeping the sign-in only on the same server, and refuses what leads elsewhere", async () => {
    const { fetchGuarded } = await import('./mail/hosts.js');
    const { createServer } = await import('node:http');
    const seen: { path: string; method: string; auth?: string; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push({ path: req.url!, method: req.method!, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body });
        const port = (server.address() as { port: number }).port;
        if (req.url === '/moved') res.writeHead(307, { location: '/there' }).end();
        else if (req.url === '/see-other') res.writeHead(303, { location: '/there' }).end();
        else if (req.url === '/elsewhere') res.writeHead(302, { location: `http://localhost:${port}/there` }).end();
        else if (req.url === '/round') res.writeHead(302, { location: '/round' }).end();
        else if (req.url === '/empty') res.writeHead(204).end();
        else res.writeHead(207, { 'x-two': ['a', 'b'] }).end(`<ok>${req.method}</ok>`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      // Not trusted, a server on this machine is refused before anything is sent; so is an address that is not the web.
      await expect(fetchGuarded(`${base}/there`)).rejects.toThrow(/not on the public internet/);
      await expect(fetchGuarded('ftp://files.example/x')).rejects.toThrow('Only http and https addresses are used.');
      expect(seen).toEqual([]);

      // Trusted by a network, an IPv6 one beside it, and by name.
      trustMailHosts(trustedMailHosts(['127.0.0.0/8', 'fd00::/8', 'localhost']));
      const auth = { authorization: 'Basic c2VjcmV0' };
      // Moved for good or for now: the same method, body and sign-in go on to the same server.
      const moved = await fetchGuarded(`${base}/moved`, { method: 'REPORT', headers: auth, body: '<q/>' });
      expect([moved.status, await moved.text(), moved.headers.get('x-two')]).toEqual([207, '<ok>REPORT</ok>', 'a, b']);
      expect(seen.slice(-1)).toEqual([{ path: '/there', method: 'REPORT', auth: auth.authorization, body: '<q/>' }]);
      // "See other": fetched again plainly, without the body.
      expect(await (await fetchGuarded(`${base}/see-other`, { method: 'POST', headers: auth, body: 'data' })).text()).toBe('<ok>GET</ok>');
      expect(seen.at(-1)).toEqual({ path: '/there', method: 'GET', auth: auth.authorization, body: '' });
      // Sent on to another host: followed, but the sign-in stays behind.
      await fetchGuarded(`${base}/elsewhere`, { method: 'PROPFIND', headers: auth });
      expect(seen.at(-1)).toEqual({ path: '/there', method: 'PROPFIND', body: '' });
      // Round and round: given up on, in words for people.
      await expect(fetchGuarded(`${base}/round`)).rejects.toThrow('The server sent Dakiya round too many redirects.');
      expect(seen.filter((r) => r.path === '/round')).toHaveLength(6);
      // An answer that has no body is given none.
      const empty = await fetchGuarded(`${base}/empty`, { method: 'DELETE' });
      expect([empty.status, await empty.text()]).toEqual([204, '']);
      await expect(fetchGuarded('http://10.9.9.9/x')).rejects.toThrow(/not on the public internet/);
    } finally {
      trustMailHosts(trustedMailHosts([]));
      server.close();
    }
  });

  it('reads the trusted list from the configuration', () => {
    const env = { DATABASE_URL: 'postgres://u:p@localhost/db', DAKIYA_SECRET_KEY: randomBytes(32).toString('base64') };
    expect(loadConfig(env).TRUST_MAIL_HOSTS).toEqual([]);
    expect(loadConfig({ ...env, TRUST_MAIL_HOSTS: 'mail.lan, 192.168.10.0/24,::1' }).TRUST_MAIL_HOSTS).toEqual(['mail.lan', '192.168.10.0/24', '::1']);
    for (const bad of ['10.0.0.0/33', 'mail.lan/24', 'a b', '10.0.0.0/8/1']) expect(() => loadConfig({ ...env, TRUST_MAIL_HOSTS: bad }), bad).toThrow(/TRUST_MAIL_HOSTS/);
  });
});

describe('unsubscribing', () => {
  it('reads the ways out a sender offers', () => {
    expect(parseUnsubscribe(undefined, undefined)).toBeUndefined();
    expect(parseUnsubscribe('<mailto:leave@list.example?subject=unsubscribe>, <https://list.example/u/1>', 'List-Unsubscribe=One-Click')).toEqual({
      url: 'https://list.example/u/1',
      mailto: 'mailto:leave@list.example?subject=unsubscribe',
      oneClick: true,
    });
    // Folded over lines, and without the Post header: the page is opened instead.
    expect(parseUnsubscribe('<https://list.example/u/2>,\r\n <mailto:x@list.example>', undefined)).toEqual({ url: 'https://list.example/u/2', mailto: 'mailto:x@list.example', oneClick: false });
    // Plain http and other schemes are not offered; one click needs an https address.
    expect(parseUnsubscribe('<http://list.example/u/3>', 'List-Unsubscribe=One-Click')).toBeUndefined();
    expect(parseUnsubscribe('<mailto:x@list.example>', 'List-Unsubscribe=One-Click')).toEqual({ mailto: 'mailto:x@list.example', oneClick: false });
    expect(parseUnsubscribe('<javascript:alert(1)>', undefined)).toBeUndefined();
  });

  it('never sends a one-click unsubscribe into this machine or the local network', async () => {
    await expect(postOneClickUnsubscribe('https://127.0.0.1/u')).rejects.toThrow(/not on the public internet/);
    await expect(postOneClickUnsubscribe('https://[::1]/u')).rejects.toThrow(/not on the public internet/);
    await expect(postOneClickUnsubscribe('https://localhost/u')).rejects.toThrow(/not on the public internet/);
    await expect(postOneClickUnsubscribe('http://8.8.8.8/u')).rejects.toThrow(/https/);
  });
});

describe('pictures carried in the text', () => {
  it('become attached pictures, as many mail apps will not show data: pictures', () => {
    const png = Buffer.from('fake png bytes').toString('base64');
    const { html, files } = embeddedPictures(`<p>Me</p><img alt="logo" src="data:image/png;base64,${png}"><img src='data:text/html;base64,PGI+'>`);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ contentType: 'image/png', filename: 'picture-1.png' });
    expect(files[0]!.content.toString()).toBe('fake png bytes');
    expect(html).toContain(`src="cid:${files[0]!.cid}"`);
    // Anything but a picture is dropped, not sent.
    expect(html).toContain("src=''");
    expect(html).not.toContain('data:');
    expect(embeddedPictures('<p>no pictures</p>')).toEqual({ html: '<p>no pictures</p>', files: [] });
  });
});

describe('search by folder, account and size', () => {
  it('reads in:, account:, larger: and smaller:', () => {
    const q = parseSearch('report in:"Big Clients" in:sent account:work@example.com larger:2M smaller:500k');
    expect(q).toMatchObject({ text: ['report'], folder: ['Big Clients', 'sent'], account: ['work@example.com'], larger: 2 * 1024 ** 2, smaller: 500 * 1024 });
    expect(isEmptySearch(parseSearch('larger:1M'))).toBe(false);
    // A size that is not one stays as text.
    expect(parseSearch('larger:huge').text).toEqual(['larger:huge']);
  });
});

describe('time zones in calendar files', () => {
  it("writes a zone's clock changes as they are", () => {
    const zone = vtimezone('America/New_York', 2026, 2026).join('\n');
    // Clocks go forward at 2:00 on 8 March and back at 2:00 on 1 November 2026.
    expect(zone).toContain('BEGIN:DAYLIGHT\nDTSTART:20260308T020000\nTZOFFSETFROM:-0500\nTZOFFSETTO:-0400');
    expect(zone).toContain('BEGIN:STANDARD\nDTSTART:20261101T020000\nTZOFFSETFROM:-0400\nTZOFFSETTO:-0500');
    // A zone that never changes has one observance.
    expect(vtimezone('Asia/Kolkata', 2026, 2027).filter((l) => l.startsWith('BEGIN:STANDARD') || l.startsWith('BEGIN:DAYLIGHT'))).toHaveLength(1);
  });
});

describe('inbox sections', () => {
  const h = (lines: string) => Buffer.from(lines);
  it('sorts mail by what kind it is', () => {
    expect(mailCategory(h('List-Unsubscribe: <https://x.example/u>\r\n'), 'This week in gardening', 'news@x.example')).toBe('newsletter');
    expect(mailCategory(h('Precedence: bulk\r\n'), 'Hello', 'a@x.example')).toBe('newsletter');
    // A receipt is a receipt even when it came through a mailing service.
    expect(mailCategory(h('List-Unsubscribe: <https://shop.example/u>\r\n'), 'Your order #1234 has shipped', 'orders@shop.example')).toBe('receipt');
    expect(mailCategory(h(''), 'Receipt for your payment', 'billing@x.example')).toBe('receipt');
    expect(mailCategory(h('Auto-Submitted: auto-generated\r\n'), 'New sign-in', 'a@x.example')).toBe('notification');
    expect(mailCategory(h(''), 'Your code', 'no-reply@bank.example')).toBe('notification');
    expect(mailCategory(h('Auto-Submitted: no\r\n'), 'Lunch?', 'maya@example.com')).toBeUndefined();
    expect(mailCategory(undefined, 'Lunch?', 'maya@example.com')).toBeUndefined();
  });
});

describe('mail files', () => {
  const file = async (name: string, text: string) => {
    const path = join(await mkdtemp(join(tmpdir(), 'dakiya-test-')), name);
    await writeFile(path, text, 'latin1');
    return path;
  };
  const mbox = [
    'From maya@example.com Mon Oct  5 09:00:00 2026',
    'From: Maya <maya@example.com>',
    'Subject: First',
    'Message-ID: <One@example.com>',
    'Date: Mon, 5 Oct 2026 09:00:00 +0000',
    'Status: RO',
    '',
    'Hello.',
    '>From the top, an escaped line.',
    '',
    'From sam@example.com Tue Oct  6 10:00:00 2026',
    'From: Sam <sam@example.com>',
    'Subject: Second',
    'X-Mozilla-Status: 0004',
    '',
    'Unread, flagged.',
    '',
  ].join('\n');

  it('splits an mbox into its messages, with line ends made standard and escaped lines put back', async () => {
    const path = await file('archive.mbox', mbox);
    expect(await detectMailFile(path, 'archive.mbox')).toBe('mbox');
    expect(await countMbox(path)).toBe(2);
    const messages = [];
    for await (const message of readMbox(path)) messages.push(message);
    expect(messages).toHaveLength(2);
    expect(messages[0]!.raw.toString()).toBe(
      'From: Maya <maya@example.com>\r\nSubject: First\r\nMessage-ID: <One@example.com>\r\nDate: Mon, 5 Oct 2026 09:00:00 +0000\r\nStatus: RO\r\n\r\nHello.\r\nFrom the top, an escaped line.\r\n',
    );
    expect(messages[0]).toMatchObject({ flags: ['\\Seen'], key: '<one@example.com>', date: new Date('2026-10-05T09:00:00Z') });
    // No Message-ID: told apart by its contents. No Date: the date on its "From " line.
    expect(messages[1]!.key).toMatch(/^sha256:/);
    expect(messages[1]!.flags).toEqual(['\\Flagged']);
    expect(messages[1]!.date?.toISOString().slice(0, 10)).toBe('2026-10-06');
  });

  it('reads read marks the way each program writes them, and takes mail as read otherwise', () => {
    expect(flagsFromHeaders('Subject: x')).toEqual(['\\Seen']);
    expect(flagsFromHeaders('Status: O')).toEqual([]);
    expect(flagsFromHeaders('Status: RO\nX-Status: AF')).toEqual(['\\Seen', '\\Flagged', '\\Answered']);
    expect(flagsFromHeaders('X-Gmail-Labels: Inbox,Unread,Starred')).toEqual(['\\Flagged']);
    expect(flagsFromHeaders('X-Gmail-Labels: Archived,Opened')).toEqual(['\\Seen']);
    expect(flagsFromHeaders('X-Mozilla-Status: 0003')).toEqual(['\\Seen', '\\Answered']);
  });

  it('tells a single message from files it cannot read', async () => {
    expect(await detectMailFile(await file('note.eml', 'Received: from x\r\nFrom: a@b.c\r\nSubject: Hi\r\n\r\nBody\r\n'), 'note.eml')).toBe('eml');
    expect(await detectMailFile(await file('photo.jpg', '\xff\xd8\xff\xe0 not mail'), 'photo.jpg')).toBeUndefined();
    expect(await detectMailFile(await file('notes.txt', 'Shopping: milk\nand bread'), 'notes.txt')).toBeUndefined();
  });

  it('reads the mail in an Outlook data file, folder by folder', async () => {
    const pst = join(import.meta.dirname, '../../../node_modules/pst-extractor/example/testdata/enron.pst');
    expect(await detectMailFile(pst, 'enron.pst')).toBe('pst');
    expect(countPst(pst)).toBe(71);
    const folders = new Set<string>();
    let first;
    for await (const message of readPst(pst)) {
      if ('skipped' in message) continue;
      first ??= message;
      folders.add(message.folder.join('/'));
    }
    expect(folders).toContain('lokay-m/MLOKAY (Non-Privileged)/Sent Items');
    expect(first!.raw.toString()).toContain('Subject: Power Mart \'01');
    expect(first!.date).toEqual(new Date('2001-08-23T22:49:51Z'));
  }, 30_000);

  it("reads a mailbox's own Outlook file: the folders a person sees, meeting mail among the mail, files and pictures kept", async () => {
    const ost = join(import.meta.dirname, '../../../node_modules/pst-extractor/example/testdata/pstextractortest@outlook.com.ost');
    expect(await detectMailFile(ost, 'mailbox.ost')).toBe('pst');
    const read: { folder: string; subject: string; files: [string, string | undefined][]; unread: boolean }[] = [];
    let skipped = 0;
    for await (const message of readPst(ost)) {
      if ('skipped' in message) {
        skipped += 1;
        continue;
      }
      const mail = await PostalMime.parse(message.raw);
      read.push({ folder: message.folder.join('/'), subject: mail.subject ?? '', files: mail.attachments.map((a) => [a.filename ?? '', a.contentId]), unread: !message.flags.includes('\\Seen') });
    }
    // Not "Root - Mailbox/IPM_SUBTREE/Inbox"; not Outlook's search folders, Deleted Items or Sync Issues.
    expect([...new Set(read.map((m) => m.folder))]).toEqual(['Inbox', 'Sent Items']);
    expect(read).toHaveLength(12);
    // Calendar entries are passed over, but invitations and answers that came or went as mail are mail.
    expect(skipped).toBeGreaterThan(0);
    expect(read.filter((m) => /^(Invitation|Accepted):/.test(m.subject))).toHaveLength(4);
    expect(read.filter((m) => m.unread).map((m) => m.subject)).toEqual([expect.stringMatching(/^Accepted: meeting with attachments/)]);
    // Files by name, and pictures in the text by the id the text names them by.
    expect(read.find((m) => m.subject === 'text, jpg, pdf attachments')!.files.map(([name]) => name).sort()).toEqual(['Clinometer Usage.pdf', 'primoz-roglic-of-slovenia-and-team-jumbo-visma-red-leader-news-photo-1628610563.jpg', 'text.txt']);
    expect(read.find((m) => m.subject === 'Welcome to your new Outlook.com account')!.files).toContainEqual(['microsoft-logo.png', '<microsoft-logo>']);
  }, 30_000);
});

describe('uidSets', () => {
  it('writes runs as ranges, in sets of a few hundred UIDs, so a long list stays a short command', () => {
    expect(uidSets([7, 3, 4, 5, 9, 10, 5])).toEqual(['3:5,7,9:10']);
    expect(uidSets([])).toEqual([]);
    const many = Array.from({ length: 12_000 }, (_, i) => 383_105 + i);
    const sets = uidSets(many);
    expect(sets).toHaveLength(24);
    expect(sets[0]).toBe('383105:383604');
    expect(uidSets(many, Infinity)).toEqual(['383105:395104']);
  });
});

describe('messages kept after fetching', () => {
  it('returns what was kept, forgets the oldest past its size, and keeps nothing too big', async () => {
    const { RecentMessages } = await import('./mail/routes.js');
    const recent = new RecentMessages(10, 6, 60_000);
    recent.keep('a', 'INBOX', '7', 1, Buffer.from('12345'));
    recent.keep('a', 'INBOX', '7', 2, Buffer.from('1234'));
    expect(recent.get('a', 'INBOX', '7', 1)?.toString()).toBe('12345');
    expect(recent.get('b', 'INBOX', '7', 1)).toBeUndefined();
    // Over ten bytes: the least lately used (2, since 1 was just read) goes.
    recent.keep('a', 'INBOX', '7', 3, Buffer.from('123'));
    expect(recent.get('a', 'INBOX', '7', 2)).toBeUndefined();
    expect(recent.get('a', 'INBOX', '7', 1)?.toString()).toBe('12345');
    recent.keep('a', 'INBOX', '7', 4, Buffer.from('1234567'));
    expect(recent.get('a', 'INBOX', '7', 4)).toBeUndefined();
    // A folder the server renumbered does not hand back the old message under the same UID.
    expect(recent.get('a', 'INBOX', '8', 1)).toBeUndefined();
  });
});

describe('fetching from servers a person names', () => {
  it('reaches only public or trusted addresses, every redirect included, keeping the method and body', async () => {
    const { createServer } = await import('node:http');
    const { fetchGuarded, trustMailHosts, trustedMailHosts, MailHostRefused } = await import('./mail/hosts.js');
    const seen: string[] = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (c) => (body += c));
      request.on('end', () => {
        seen.push(`${request.method} ${request.url} ${body}`);
        if (request.url === '/moved') return response.writeHead(307, { location: '/here' }).end();
        if (request.url === '/inside') return response.writeHead(302, { location: 'http://10.1.2.3/secret' }).end();
        response.writeHead(207, { 'content-type': 'application/xml' }).end('<ok/>');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      // This machine is not a server anyone may name, unless an administrator trusts it.
      await expect(fetchGuarded(`http://127.0.0.1:${port}/here`)).rejects.toBeInstanceOf(MailHostRefused);
      trustMailHosts(trustedMailHosts(['127.0.0.1/32']));
      const moved = await fetchGuarded(`http://127.0.0.1:${port}/moved`, { method: 'PROPFIND', body: '<find/>' });
      expect([moved.status, await moved.text()]).toEqual([207, '<ok/>']);
      expect(seen.slice(-2)).toEqual(['PROPFIND /moved <find/>', 'PROPFIND /here <find/>']);
      // A redirect inside the local network is refused, though the first server was trusted.
      await expect(fetchGuarded(`http://127.0.0.1:${port}/inside`)).rejects.toBeInstanceOf(MailHostRefused);
    } finally {
      trustMailHosts(trustedMailHosts([]));
      server.close();
    }
  });

  it('carries the sign-in through a redirect only to the same server or between a provider\'s own', async () => {
    const { signInMayFollow } = await import('./mail/hosts.js');
    expect(signInMayFollow('dav.example.com', 'DAV.example.com.')).toBe(true);
    expect(signInMayFollow('contacts.icloud.com', 'p42-contacts.icloud.com')).toBe(true);
    expect(signInMayFollow('a.herokuapp.com', 'evil.herokuapp.com')).toBe(false);
    expect(signInMayFollow('dav.example.com', 'files.example.com')).toBe(false);
    expect(signInMayFollow('contacts.icloud.com', 'icloud.com.evil.net')).toBe(false);
  });
});

describe('sender logos (BIMI)', () => {
  it('counts a sender as verified only when the topmost check passed DMARC for the domain the reader sees', async () => {
    const { verifiedSender, firstHeader } = await import('./mail/bimi.js');
    expect(verifiedSender('mx.example.net; spf=pass; dkim=pass header.d=affirm.ca; dmarc=pass action=none header.from=affirm.ca', 'billing@Affirm.ca')).toBe('affirm.ca');
    expect(verifiedSender('mx.example.net; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=bank.com', 'alerts@bank.com')).toBe('bank.com');
    // Passed, but for another domain than the one shown.
    expect(verifiedSender('mx; dmarc=pass header.from=evil.example', 'alerts@bank.com')).toBeUndefined();
    expect(verifiedSender('mx; dmarc=fail header.from=bank.com', 'alerts@bank.com')).toBeUndefined();
    expect(verifiedSender('mx; dmarc=bestguesspass header.from=bank.com', 'alerts@bank.com')).toBeUndefined();
    expect(verifiedSender(undefined, 'alerts@bank.com')).toBeUndefined();
    // The topmost header is the reader's own server's; one below it may be the sender's.
    const raw = Buffer.from('Authentication-Results: mx.mine; dmarc=fail header.from=bank.com\r\nAuthentication-Results: forged; dmarc=pass header.from=bank.com\r\n');
    expect(firstHeader(raw, 'authentication-results')).toContain('dmarc=fail');
  });

  it('reads BIMI and DMARC records, needing a policy that turns failing mail away', async () => {
    const { bimiLocation, dmarcEnforced } = await import('./mail/bimi.js');
    expect(bimiLocation('v=BIMI1; l=https://example.com/logo.svg; a=')).toBe('https://example.com/logo.svg');
    expect(bimiLocation('v=BIMI1; l=http://example.com/logo.svg')).toBeUndefined();
    expect(bimiLocation('v=BIMI1; l=;')).toBeUndefined();
    expect(bimiLocation('v=spf1 -all')).toBeUndefined();
    expect(dmarcEnforced('v=DMARC1; p=reject; rua=mailto:x@example.com', false)).toBe(true);
    expect(dmarcEnforced('v=DMARC1; p=quarantine; pct=100', false)).toBe(true);
    expect(dmarcEnforced('v=DMARC1; p=quarantine; pct=50', false)).toBe(false);
    expect(dmarcEnforced('v=DMARC1; p=none', false)).toBe(false);
    // Subdomains follow sp= where the organization gives one.
    expect(dmarcEnforced('v=DMARC1; p=reject; sp=none', true)).toBe(false);
    expect(dmarcEnforced('v=DMARC1; p=reject', true)).toBe(true);
  });

  it('cleans a logo of anything that runs, links out or loads, keeping the drawing', async () => {
    const { sanitizeSvg } = await import('./mail/bimi.js');
    const dirty = `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10" onload="alert(1)">
      <title>Brand</title><script>alert(1)</script><foreignObject><div>x</div></foreignObject>
      <defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs>
      <rect width="10" height="10" fill="url(#g)" style="fill:url(https://tracker.example/x)"/>
      <use href="https://evil.example/a.svg#x"/><use xlink:href="#g"/><image href="https://tracker.example/p.png"/>
      <a href="javascript:alert(1)"><path d="M0 0L10 10"/></a><circle r="2" onclick="x()"/></svg>`;
    const clean = sanitizeSvg(dirty)!;
    expect(clean).toContain('<svg');
    expect(clean).toContain('viewBox="0 0 10 10"');
    expect(clean).toContain('fill="url(#g)"');
    expect(clean).toContain('xlink:href="#g"');
    expect(clean).toContain('<circle r="2"');
    for (const bad of ['script', 'alert', 'onload', 'onclick', 'foreignObject', 'tracker.example', 'evil.example', 'javascript', '<image', '<a ']) expect(clean).not.toContain(bad);
    expect(sanitizeSvg('<html><body>not a logo</body></html>')).toBeUndefined();
    expect(sanitizeSvg('<!DOCTYPE svg [<!ENTITY x "y">]><svg>&x;</svg>')).toBeUndefined();
    expect(sanitizeSvg('<svg' + ' '.repeat(70_000) + '/>')).toBeUndefined();
  });

  it('reads conversation ids from headers, and keys a message without a Message-ID by what it says, never its UID', () => {
    expect(messageIds('<a@x> <b@x>\r\n <a@x>')).toEqual(['<a@x>', '<b@x>']);
    expect(messageIds(undefined)).toEqual([]);
    expect(keyWithoutMessageId({ emailId: 'M123' })).toBe('server:M123');
    const said = { envelope: { date: new Date('2026-10-23T10:00:00Z'), subject: 'Hi', from: [{ address: 'a@x' }] }, size: 120 } as never;
    expect(keyWithoutMessageId(said)).toMatch(/^made:[0-9a-f]{32}$/);
    expect(keyWithoutMessageId(said)).toBe(keyWithoutMessageId(said));
    expect(isAutomatic(Buffer.from('Auto-Submitted: auto-replied\r\n'), 'a@x')).toBe(true);
    expect(isAutomatic(Buffer.from('Auto-Submitted: no\r\n'), 'a@x')).toBe(false);
    expect(isAutomatic(undefined, 'MAILER-DAEMON@x')).toBe(true);
    const id = dakiyaMessageId('0b2c3d4e-1111-4222-8333-444455556666', 'help@acme.example');
    expect(id).toMatch(/^<dk\.0b2c3d4e111142228333444455556666\.[0-9a-f]{16}@acme\.example>$/);
    expect(conversationInMessageId(id)).toBe('0b2c3d4e-1111-4222-8333-444455556666');
    expect(conversationInMessageId('<m1@example.com>')).toBeUndefined();
  });
});

describe('what ties a message to its conversation', () => {
  const head = (lines: string) => Buffer.from(lines.replace(/\n/g, '\r\n') + '\r\n');

  it('takes answers from machines for what they are, and mail from lists and people for theirs', () => {
    // Out-of-office replies, as Gmail, Exchange and older autoresponders write them.
    expect(isAutomatic(head('Auto-Submitted: auto-replied'), 'maya@client.example')).toBe(true);
    expect(isAutomatic(head('Auto-Submitted: auto-generated'), 'alerts@client.example')).toBe(true);
    expect(isAutomatic(head('X-Autoreply: yes'), 'maya@client.example')).toBe(true);
    expect(isAutomatic(head('X-Autogenerated: Reply'), 'maya@client.example')).toBe(true);
    expect(isAutomatic(head('Precedence: auto_reply'), 'maya@client.example')).toBe(true);
    // Bounces, from the usual addresses or from Microsoft's own, and read receipts: reports.
    expect(isAutomatic(head(''), 'MAILER-DAEMON@mx.example')).toBe(true);
    expect(isAutomatic(head(''), 'MicrosoftExchange329e71ec88ae4615bbc36ab6ce41109e@client.example', 'multipart/report')).toBe(true);
    // People: someone saying no, a mailing list, an ordinary message with attachments.
    expect(isAutomatic(head('Auto-Submitted: no'), 'maya@client.example')).toBe(false);
    expect(isAutomatic(head('Precedence: list\nList-Id: <team.lists.example>'), 'maya@client.example')).toBe(false);
    expect(isAutomatic(head('Precedence: bulk'), 'news@shop.example', 'multipart/mixed')).toBe(false);
  });

  it("reads the conversation from Outlook's Thread-Index, the same for every reply in it", () => {
    // A conversation's first message has 22 bytes; each reply adds 5 to the same start.
    const first = Buffer.concat([Buffer.from([1, 2, 3, 4, 5, 6]), Buffer.alloc(16, 7)]);
    const reply = Buffer.concat([first, Buffer.from([9, 9, 9, 9, 9])]);
    const root = threadIndexRoot(first.toString('base64'));
    expect(root).toBe(`ti:${first.toString('hex')}`);
    expect(threadIndexRoot(reply.toString('base64'))).toBe(root);
    // Folded over lines, as long headers are.
    const folded = reply.toString('base64');
    expect(threadIndexRoot(`${folded.slice(0, 10)}\r\n ${folded.slice(10)}`)).toBe(root);
    expect(threadIndexRoot('short')).toBeUndefined();
    expect(threadIndexRoot(undefined)).toBeUndefined();
  });

  it('finds every id in References however a mail app writes them', () => {
    expect(messageIds('<a@x>\r\n <b@x>\t<c@x>')).toEqual(['<a@x>', '<b@x>', '<c@x>']);
    // With comments, commas, and the same id twice.
    expect(messageIds('<a@x> (first), <b@x>,<a@x>')).toEqual(['<a@x>', '<b@x>']);
    expect(messageIds('not an id')).toEqual([]);
  });
});

describe("senders' website icons", async () => {
  const { iconsInPage, iconsInManifest, rankIcons, pictureKind } = await import('./mail/site-icons.js');

  it('reads the icons a page names, made absolute, and its manifest', () => {
    const page = iconsInPage(
      `<link rel="shortcut icon" href="/favicon.ico"><LINK REL='apple-touch-icon' HREF='/a.png?v=1&amp;x=2'><link rel="icon" type="image/png" sizes="16x16 192x192" href="https://cdn.example/i.png"><link href="/m.json" rel="manifest">`,
      'https://example.com/',
    );
    expect(page.manifest).toBe('https://example.com/m.json');
    expect(page.icons).toEqual([
      { url: 'https://example.com/favicon.ico', size: 0, from: 'icon' },
      { url: 'https://example.com/a.png?v=1&x=2', size: 180, from: 'apple-touch-icon' },
      { url: 'https://cdn.example/i.png', size: 192, from: 'icon' },
    ]);
    // A tinted silhouette is not the brand's picture; "any" counts as large.
    expect(iconsInManifest(JSON.stringify({ icons: [{ src: 'mono.png', sizes: '512x512', purpose: 'monochrome' }, { src: 'logo.svg', sizes: 'any' }] }), 'https://example.com/app/m.json')).toEqual([
      { url: 'https://example.com/app/logo.svg', size: 512, from: 'manifest' },
    ]);
    expect(iconsInManifest('not json', 'https://example.com/')).toEqual([]);
  });

  it('tries the largest big enough first, apple-touch-icon breaking ties, never a .ico', () => {
    const ranked = rankIcons([
      { url: 'https://e/small.png', size: 32, from: 'icon' },
      { url: 'https://e/f.ico', size: 256, from: 'icon' },
      { url: 'https://e/m.png', size: 192, from: 'manifest' },
      { url: 'https://e/t.png', size: 192, from: 'apple-touch-icon' },
      { url: 'https://e/t.png', size: 180, from: 'apple-touch-icon' },
    ]);
    expect(ranked.map((i) => i.url)).toEqual(['https://e/t.png', 'https://e/m.png', 'https://e/small.png']);
  });

  it('knows a picture by its first bytes, and a PNG by its size too', () => {
    const png = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.writeUInt32BE(200, 16);
    png.writeUInt32BE(100, 20);
    expect(pictureKind(png)).toEqual({ type: 'image/png', size: 100 });
    expect(pictureKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toEqual({ type: 'image/jpeg' });
    expect(pictureKind(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'))?.type).toBe('image/svg+xml');
    expect(pictureKind(Buffer.from('<!doctype html><html>'))).toBeUndefined();
  });
});

describe('the server in the reader\'s language', () => {
  it('writes its own mail in the language their app said, and English otherwise', async () => {
    const { tr, asLanguage } = await import('./i18n.js');
    const { describeWhen } = await import('./calendar-time.js');
    expect(tr('fr', 'Reminder: {title}', { title: 'Dentiste' })).toBe('Rappel : Dentiste');
    expect(tr('pa', 'Reminder: {title}', { title: 'X' })).toBe('ਰਿਮਾਈਂਡਰ: X');
    expect(tr('en', 'Reminder: {title}', { title: 'X' })).toBe('Reminder: X');
    // Unknown words stay English; an unknown language is English.
    expect(tr('hi', 'Not in any catalogue')).toBe('Not in any catalogue');
    expect(asLanguage('de')).toBe('en');
    const day = new Date('2026-10-27T00:00:00Z');
    expect(describeWhen(day, new Date('2026-10-28T00:00:00Z'), true, 'UTC', 'fr')).toMatch(/27 oct\. 2026, toute la journée$/);
    expect(describeWhen(day, new Date('2026-10-28T00:00:00Z'), true, 'UTC')).toBe('Tue, Oct 27, 2026, all day');
  });
});

describe("the directory's pictures", () => {
  const jpeg = (size: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size, 1)]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);

  it('keeps a JPEG, PNG or WebP as a data: address, the thumbnail before the larger photo', () => {
    expect(photoOf({ dn: 'x', jpegPhoto: jpeg(20) })).toMatch(/^data:image\/jpeg;base64,\/9j\//);
    expect(photoOf({ dn: 'x', thumbnailPhoto: png, jpegPhoto: jpeg(20) })).toMatch(/^data:image\/png;base64,iVBOR/);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(10)]);
    expect(photoOf({ dn: 'x', jpegPhoto: webp })).toMatch(/^data:image\/webp;base64,/);
  });

  it('passes over what is not a picture, or too large, and falls back to the next', () => {
    expect(photoOf({ dn: 'x' })).toBeNull();
    expect(photoOf({ dn: 'x', jpegPhoto: 'not bytes' })).toBeNull();
    expect(photoOf({ dn: 'x', jpegPhoto: Buffer.from('GIF89a and more bytes') })).toBeNull();
    expect(photoOf({ dn: 'x', jpegPhoto: jpeg(300_000) })).toBeNull();
    expect(photoOf({ dn: 'x', thumbnailPhoto: jpeg(300_000), jpegPhoto: jpeg(20) })).toMatch(/^data:image\/jpeg/);
  });
});

describe("Microsoft's list of a mailbox's addresses", () => {
  it('reads the SMTP ones from proxyAddresses, the main one first', () => {
    expect(proxyAliases(['smtp:Sales@Contoso.com', 'SIP:ana@contoso.com', 'SMTP:Ana@Contoso.com', 'X500:/o=x', 'smtp:ana@contoso.onmicrosoft.com'])).toEqual([
      'ana@contoso.com',
      'sales@contoso.com',
      'ana@contoso.onmicrosoft.com',
    ]);
    expect(proxyAliases(undefined)).toEqual([]);
    expect(proxyAliases(['smtp:not an address'])).toEqual([]);
  });
});

describe('text from outside that is written wrongly', () => {
  it('decodes percent escapes without throwing on broken ones', async () => {
    const { decodeComponent, decodePath } = await import('./uri.js');
    expect(decodeComponent('caf%C3%A9.ics')).toBe('café.ics');
    expect(decodeComponent('%E0%A4')).toBeUndefined();
    expect(decodeComponent('%zz')).toBeUndefined();
    expect(decodePath('/dav/a%20b/')).toBe('/dav/a b/');
    expect(decodePath('/dav/%E0%A4.ics')).toBeUndefined();
  });

  it('reads an invitation whose attached link has a broken escape', async () => {
    const { parseCalendarFile } = await import('./mail/invitation.js');
    const file = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:x-1\r\nDTSTART:20261110T150000Z\r\nDTEND:20261110T160000Z\r\nSUMMARY:Review\r\nATTACH:https://files.example/agenda%E0%A4\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
    const [event] = parseCalendarFile(file)!;
    expect(event!.title).toBe('Review');
    expect(event!.attachments).toEqual([expect.objectContaining({ name: 'link', url: 'https://files.example/agenda%E0%A4' })]);
  });

  it('makes app passwords of sixteen letters, with every letter about as likely', async () => {
    const { newAppPassword, appPasswordHash } = await import('./app-passwords.js');
    const counts = new Map<string, number>();
    for (let i = 0; i < 2000; i++) {
      const password = newAppPassword();
      expect(password).toMatch(/^[a-hjkmnp-z]{4}(-[a-hjkmnp-z]{4}){3}$/);
      for (const c of password.replace(/-/g, '')) counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    // 32,000 letters over 23: about 1,391 each. A byte modulo 23 would give the first three about 9% more.
    expect(counts.size).toBe(23);
    for (const n of counts.values()) expect(Math.abs(n - 32_000 / 23)).toBeLessThan(200);
    expect(appPasswordHash('ABCD efgh-JKMN-pqrs')).toBe(appPasswordHash('abcdefghjkmnpqrs'));
  });
});

describe('calendar files', () => {
  it('holds what a file says to what an event made here may hold', () => {
    const many = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i)).join('\r\n');
    const ics = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:big@example.com',
      'DTSTART:20261201T100000Z', 'DTEND:20261201T110000Z', 'RRULE:FREQ=DAILY',
      `SUMMARY:${'t'.repeat(1000)}`, `LOCATION:${'l'.repeat(1000)}`, `DESCRIPTION:${'d'.repeat(50_000)}`,
      many(600, (i) => `EXDATE:${new Date(Date.UTC(2026, 11, 2 + i, 10)).toISOString().replace(/[-:]|\.\d+/g, '')}`),
      many(300, (i) => `ATTENDEE;CN=${'n'.repeat(500)}:mailto:guest${i}@example.com`),
      `ATTENDEE:mailto:${'a'.repeat(300)}@example.com`,
      'END:VEVENT', 'END:VCALENDAR',
    ].join('\r\n');
    const [event] = parseCalendarFile(ics)!;
    expect(event!.title).toHaveLength(300);
    expect(event!.location).toHaveLength(500);
    expect(event!.notes).toHaveLength(20_000);
    expect(event!.skipped).toHaveLength(500);
    const invited = parseInvitation(ics)!;
    expect(invited.title).toHaveLength(300);
    expect(invited.location).toHaveLength(500);
    expect(invited.attendees).toHaveLength(200);
    expect(invited.attendees.every((a) => a.name!.length === 120 && a.email.length <= 254)).toBe(true);
  });
});

describe("the server's words in a person's language", () => {
  it('fills a message, leaving a name it was not given as written', () => {
    expect(filled('No tag {name} in {place}.', { name: 'Work' })).toBe('No tag Work in {place}.');
    expect(filled('Answered {status}.', { status: 503 })).toBe('Answered 503.');
    expect(filled('As it is.')).toBe('As it is.');
  });

  it('counts in the forms of each language', () => {
    expect(trn('en', 1, '{n} new message', '{n} new messages')).toBe('1 new message');
    expect(trn('en', 1200, '{n} new message', '{n} new messages')).toBe('1,200 new messages');
    expect(trn('fr', 1, '{n} new message', '{n} new messages')).toBe('1 nouveau message');
    expect(trn('fr', 3, '{n} new message', '{n} new messages')).toBe('3 nouveaux messages');
    expect(tr('fr', 'New mail from {from}', { from: 'Maya' })).toBe('Nouveau courriel de Maya');
  });

  it('reads the language a browser asks for, the first Dakiya has', () => {
    expect(fromAcceptLanguage('de-DE,pa-IN;q=0.8,fr;q=0.5')).toBe('pa');
    expect(fromAcceptLanguage('FR-ca')).toBe('fr');
    expect(fromAcceptLanguage('de, ja')).toBe('en');
    expect(fromAcceptLanguage(undefined)).toBe('en');
  });

  it('knows the messages marked for people', () => {
    expect(isSaid('A sentence nobody marked.')).toBe(false);
    expect(isSaid(say('A sentence marked here.'))).toBe(true);
  });

  it('finds a message that came filled in by its form, and its reason too', () => {
    expect(translated('fr', 'The calendar\'s server answered 503.')).toBe('Le serveur du calendrier a répondu 503.');
    expect(translated('fr', 'Your answer could not be sent: The mail server refused the message: 550 full')).toBe(
      'Votre réponse n’a pas pu être envoyée : Le serveur de courriel a refusé le message : 550 full',
    );
    // The most particular form wins: this one, not "The calendar's server answered {status}." with " when asked…" in it.
    expect(translated('fr', 'The calendar\'s server answered 404 when asked for events.')).toBe('Le serveur du calendrier a répondu 404 à la demande d’événements.');
    expect(translated('fr', 'connect ECONNREFUSED 10.0.0.1:993')).toBe('connect ECONNREFUSED 10.0.0.1:993');
    expect(translated('en', 'The calendar\'s server answered 503.')).toBe('The calendar\'s server answered 503.');
  });
});

describe('mentions with @', () => {
  it('is searched for with is:mentioned', () => {
    expect(parseSearch('is:mentioned from:ana')).toMatchObject({ mentioned: true, from: ['ana'] });
    expect(isEmptySearch(parseSearch('is:mentioned'))).toBe(false);
  });

  it('finds the people a message mentions, as each mail app writes them', () => {
    // Dakiya
    expect(mentionedIn('<p>Hello <a href="mailto:priya@example.org" data-mention="">@Priya Sharma</a> see this</p>')).toEqual(['priya@example.org']);
    // Outlook: an id and the name after @, inside a span
    expect(mentionedIn('<div>Hi <a id="OWAAM0123" href="mailto:Me@Dakiya.Email"><span style="color:#0078d4">@Maya</span></a>,</div>')).toEqual(['me@dakiya.email']);
    // Gmail's plus mention
    expect(mentionedIn(`<div><a class="gmail_plusreply" id="plusReplyChip-0" href='mailto:a.b%2Bx@example.com'>+Ana</a> thanks</div>`)).toEqual(['a.b+x@example.com']);
    // Several, each once
    expect(mentionedIn('<a href="mailto:a@x.org">@A</a> <a href="mailto:b@x.org">@B</a> <a href="MAILTO:A@x.org?subject=hi">@A</a>')).toEqual(['a@x.org', 'b@x.org']);
  });

  it('leaves out an address only linked, and what is quoted below', () => {
    expect(mentionedIn('<p>Write to <a href="mailto:help@example.com">help@example.com</a> or <a href="https://x.org/@me">@me</a></p>')).toEqual([]);
    expect(mentionedIn('<p>Thanks!</p><div class="gmail_quote">On Monday Priya wrote:<blockquote><a href="mailto:me@x.org" data-mention>@Me</a></blockquote></div>')).toEqual([]);
    expect(mentionedIn('<p>Agreed, <a href="mailto:ana@x.org">@Ana</a></p><blockquote><a href="mailto:me@x.org">@Me</a></blockquote>')).toEqual(['ana@x.org']);
    expect(mentionedIn('<p>ok</p><hr id="stopSpelling"><a href="mailto:me@x.org">@Me</a>')).toEqual([]);
    expect(mentionedIn('<a href="mailto:not an address">@x</a>')).toEqual([]);
  });

  it('reads the HTML part of a message, not its attachments', () => {
    const root = { childNodes: [
      { part: '1', type: 'text/plain' },
      { part: '2', type: 'text/html', encoding: 'QUOTED-PRINTABLE', parameters: { charset: 'utf-8' } },
      { part: '3', type: 'text/html', disposition: 'attachment' },
    ] };
    expect(findHtmlPart(root)).toEqual({ key: '2', html: true, encoding: 'quoted-printable', charset: 'utf-8' });
    expect(findHtmlPart({ childNodes: [{ part: '1', type: 'text/plain' }] })).toBeUndefined();
  });
});

describe('the audit log', () => {
  it('has words in the web app for everything the server records', async () => {
    const { readFile, readdir } = await import('node:fs/promises');
    const here = new URL('.', import.meta.url).pathname;
    const sources: string[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) await walk(join(dir, entry.name));
        else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) sources.push(await readFile(join(dir, entry.name), 'utf8'));
      }
    };
    await walk(here);
    const recorded = new Set(sources.flatMap((source) => [...source.matchAll(/audit\(sql, [^;]*/g)].flatMap((m) => [...m[0].matchAll(/'([a-z_]+\.[a-z_]+)'/g)].map((x) => x[1]!))));
    expect(recorded.size).toBeGreaterThan(50);
    const web = await readFile(new URL('../../web/src/components/AdminConsole.tsx', import.meta.url), 'utf8');
    expect([...recorded].filter((action) => !web.includes(`'${action}': t(`))).toEqual([]);
  });
});

describe('a mail server refusing a sign-in', () => {
  it('stops the account for a refused password, but not for a sign-in service down for a moment', () => {
    expect(isAuthFailure({ authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED', responseText: 'Authentication failed.' })).toBe(true);
    expect(isAuthFailure({ code: 'EAUTH', responseCode: 535, response: '535 5.7.8 Error: authentication failed' })).toBe(true);
    // Dovecot while mailcow restarts, as seen on 2026-11-27; and SMTP's temporary refusal.
    expect(isAuthFailure({ authenticationFailed: true, serverResponseCode: 'UNAVAILABLE', responseText: 'Temporary authentication failure. [f7d2bb7ad9fa:2026-11-27 08:29:24]' })).toBe(false);
    expect(isAuthFailure({ authenticationFailed: true, message: 'Temporary authentication failure. [f7d2bb7ad9fa:2026-11-27 08:29:24]' })).toBe(false);
    expect(isAuthFailure({ code: 'EAUTH', responseCode: 454, response: '454 4.7.0 Temporary authentication failure' })).toBe(false);
  });
});

describe('the AI services, as each answers', () => {
  /** A stand-in service: the reply given, and what was asked of it. */
  const service = (status: number, body: unknown) => {
    const asked: { url: string; init: RequestInit }[] = [];
    const doFetch = (async (url: string, init: RequestInit) => {
      asked.push({ url, init });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    }) as typeof fetch;
    return { doFetch, asked };
  };

  it("lists only the models that write text, and says a refusal in the service's words or else its status", async () => {
    const { listModels } = await import('./ai.js');
    const gemini = service(200, {
      models: [
        { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent', 'generateContent'] },
        { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/imagen-4', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-1.0-old', supportedGenerationMethods: ['embedContent'] },
      ],
    });
    // Newest first by name; one without a display name is shown by its id.
    expect(await listModels(gemini.doFetch, 'gemini', 'AIza-key')).toEqual([
      { id: 'gemini-2.5-pro', name: 'gemini-2.5-pro' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
    ]);
    expect(new Headers(gemini.asked[0]!.init.headers).get('x-goog-api-key')).toBe('AIza-key');
    const openai = service(200, { data: [{ id: 'o3', created: 3 }, { id: 'gpt-5', created: 5 }, { id: 'gpt-4o-audio-preview', created: 9 }, { id: 'dall-e-3', created: 8 }, { id: 'chatgpt-4o-latest' }] });
    expect((await listModels(openai.doFetch, 'openai', 'sk-key')).map((m) => m.id)).toEqual(['gpt-5', 'o3', 'chatgpt-4o-latest']);
    const anthropic = service(200, { data: [{ id: 'claude-new' }] });
    expect(await listModels(anthropic.doFetch, 'anthropic', 'sk-ant')).toEqual([{ id: 'claude-new', name: 'claude-new' }]);
    // Ollama's pulled models, by name, in order; signed only when it has a key.
    const ollama = service(200, { models: [{ name: 'qwen3:8b' }, { name: 'gemma3:4b' }] });
    expect(await listModels(ollama.doFetch, 'ollama', '', 'http://ollama.lan:11434')).toEqual([{ id: 'gemma3:4b', name: 'gemma3:4b' }, { id: 'qwen3:8b', name: 'qwen3:8b' }]);
    expect(ollama.asked[0]!.url).toBe('http://ollama.lan:11434/api/tags');
    expect(new Headers(ollama.asked[0]!.init.headers).has('authorization')).toBe(false);
    expect(await listModels(service(200, {}).doFetch, 'ollama', 'proxy-key', 'http://ollama.lan')).toEqual([]);

    // A refusal says what the service said, else its status, which the apps translate as written.
    await expect(listModels(service(401, { error: { message: 'bad key' } }).doFetch, 'gemini', 'k')).rejects.toThrow('bad key');
    for (const provider of ['anthropic', 'gemini', 'openai'] as const) {
      await expect(listModels(service(503, 'not json').doFetch, provider, 'k')).rejects.toThrow('The service answered 503.');
    }
    await expect(listModels(service(502, '').doFetch, 'ollama', '', 'http://ollama.lan')).rejects.toThrow('The Ollama server answered 502.');
    await expect(listModels(service(500, { error: 'no space left' }).doFetch, 'ollama', '', 'http://ollama.lan')).rejects.toThrow('no space left');
  });

  it("gives the answer without the model's thinking, and says plainly when there is none or the service refuses", async () => {
    const { complete } = await import('./ai.js');
    const ask = (provider: 'anthropic' | 'gemini' | 'openai' | 'ollama', status: number, body: unknown) =>
      complete(service(status, body).doFetch, { provider, model: 'm', key: 'k', url: 'http://ollama.lan' }, 'system', 'prompt');

    // Ollama: a model that thinks aloud has its thinking left out; one that only thinks has given no answer.
    expect(await ask('ollama', 200, { message: { content: '<think>They want it short.</think>\nShort.' } })).toBe('Short.');
    await expect(ask('ollama', 200, { message: { content: '<think>Hmm.</think>' } })).rejects.toThrow('The model gave no answer.');
    await expect(ask('ollama', 404, { error: 'model "m" not found' })).rejects.toThrow('model "m" not found');
    await expect(ask('ollama', 500, null)).rejects.toThrow('The Ollama server answered 500.');

    // Gemini: its thoughts are not the answer, a blocked prompt says why, and nothing at all is said so.
    expect(await ask('gemini', 200, { candidates: [{ content: { parts: [{ text: 'Weighing it…', thought: true }, { text: 'The answer.' }] } }] })).toBe('The answer.');
    await expect(ask('gemini', 200, { promptFeedback: { blockReason: 'SAFETY' } })).rejects.toThrow('Gemini would not answer (SAFETY).');
    await expect(ask('gemini', 200, { candidates: [{ content: { parts: [{ text: 'only thinking', thought: true }] } }] })).rejects.toThrow('The service gave no answer.');
    await expect(ask('gemini', 200, { candidates: [] })).rejects.toThrow('The service gave no answer.');
    await expect(ask('gemini', 429, { error: { message: 'Quota exceeded' } })).rejects.toThrow('Quota exceeded');
    await expect(ask('gemini', 500, 'oops')).rejects.toThrow('The service answered 500.');

    // Claude: only its text blocks; ChatGPT: the first choice. Blank is no answer.
    expect(await ask('anthropic', 200, { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: ' Yes. ' }] })).toBe('Yes.');
    await expect(ask('anthropic', 200, { content: [{ type: 'thinking', thinking: 'x' }] })).rejects.toThrow('The service gave no answer.');
    await expect(ask('openai', 200, { choices: [{ message: { content: null } }] })).rejects.toThrow('The service gave no answer.');
    await expect(ask('openai', 200, {})).rejects.toThrow('The service gave no answer.');
    await expect(ask('openai', 400, { error: { message: 'max_tokens is too large' } })).rejects.toThrow('max_tokens is too large');
    await expect(ask('anthropic', 529, '')).rejects.toThrow('The service answered 529.');
  });

  it('reads a translation and a subject however the service writes them', async () => {
    // Bold, quoted, or with nothing after the Language line: already in the language asked for.
    expect(parseTranslation('**Language:** "French".\n', 'French')).toEqual({ from: 'French', same: true });
    expect(parseTranslation('Language: Spanish\n\n   ', 'French')).toEqual({ from: 'Spanish', same: true });
    // No Language line at all: what came is the translation, from a language not named.
    expect(parseTranslation('Subject: Bonjour\n\nSalut', 'French')).toEqual({ from: '', subject: 'Bonjour', text: 'Salut' });
    expect(parseTranslation('', 'French')).toEqual({ from: 'French', same: true });
    // A Subject line with nothing on it gives none.
    expect(withSubject('Subject: ""\n\nHello')).toEqual({ text: 'Hello' });
  });
});

describe("Microsoft's calendar events, read and written", () => {
  const at = (dateTime: string, timeZone = 'UTC') => ({ dateTime, timeZone });
  const base = { id: 'ev-1', start: at('2026-10-12T14:00:00.0000000'), end: at('2026-10-12T15:00:00.0000000') };

  it('reads each way Microsoft repeats an event, saying when it was simplified', async () => {
    const { fromGraph } = await import('./microsoft-calendar.js');
    const repeated = (pattern: object, range: object = { type: 'noEnd' }) => fromGraph({ ...base, recurrence: { pattern: pattern as never, range: range as never } });
    expect(repeated({ type: 'daily', interval: 2 }, { type: 'numbered', numberOfOccurrences: 5000 }).repeat).toEqual({ freq: 'daily', interval: 2, count: 999 });
    // Days named twice, or in capitals, or not days at all, come out once, in order.
    expect(repeated({ type: 'weekly', daysOfWeek: ['Friday', 'monday', 'monday', 'someday'] }, { type: 'endDate', endDate: '2026-12-31' }).repeat).toEqual({ freq: 'weekly', interval: 1, weekdays: [1, 5], until: '2026-12-31T23:59:59.000Z' });
    expect(repeated({ type: 'weekly', interval: 500 }).repeat).toEqual({ freq: 'weekly', interval: 99 });
    expect(repeated({ type: 'absoluteMonthly', interval: 0, dayOfMonth: 12 }).repeat).toEqual({ freq: 'monthly', interval: 1 });
    expect(repeated({ type: 'relativeMonthly', daysOfWeek: ['monday'], index: 'last' })).toMatchObject({ repeat: { freq: 'monthly', interval: 1, weekOfMonth: -1 }, simplified: false });
    // "The first weekday of the month" is more than Dakiya says: kept as the first of the month, and said so.
    expect(repeated({ type: 'relativeMonthly', daysOfWeek: ['monday', 'tuesday'] })).toMatchObject({ repeat: { weekOfMonth: 1 }, simplified: true });
    expect(repeated({ type: 'absoluteYearly', dayOfMonth: 12, month: 10 })).toMatchObject({ repeat: { freq: 'yearly', interval: 1 }, simplified: false });
    expect(repeated({ type: 'relativeYearly', daysOfWeek: ['monday'], index: 'second', month: 10 })).toMatchObject({ repeat: { freq: 'yearly' }, simplified: true });
    // A pattern Dakiya does not know is read as happening once.
    expect(repeated({ type: 'hourly' }).repeat).toBeUndefined();
  });

  it('reads all-day events by the day, untitled ones as such, reminders within bounds, and only people as guests', async () => {
    const { fromGraph } = await import('./microsoft-calendar.js');
    // Midnight in Tokyo, asked for in UTC, is the afternoon before: still that day.
    expect(fromGraph({ id: 'a', isAllDay: true, start: at('2026-10-11T15:00:00.0000000'), end: at('2026-10-12T15:00:00.0000000') })).toMatchObject({ allDay: true, start: '2026-10-12T00:00:00.000Z', end: '2026-10-13T00:00:00.000Z' });
    // An all-day event of no length is a day; one ending before it starts ends when it starts.
    expect(fromGraph({ id: 'b', isAllDay: true, start: at('2026-10-12T00:00:00'), end: at('2026-10-12T00:00:00') }).end).toBe('2026-10-13T00:00:00.000Z');
    expect(fromGraph({ ...base, end: at('2026-10-12T13:00:00') }).end).toBe('2026-10-12T14:00:00.000Z');
    expect(fromGraph({ ...base, subject: '   ' }).title).toBe('(no title)');
    expect(fromGraph({ ...base, isReminderOn: true, reminderMinutesBeforeStart: 99_999 }).reminderMinutes).toBe(40_320);
    expect(fromGraph({ ...base, isReminderOn: false, reminderMinutesBeforeStart: 15 }).reminderMinutes).toBeUndefined();

    const invited = fromGraph({
      ...base,
      isOrganizer: false,
      responseStatus: { response: 'notResponded' },
      organizer: { emailAddress: { address: 'Boss@Example.com' } },
      attendees: [
        { type: 'required', status: { response: 'accepted' }, emailAddress: { name: 'Boss', address: 'boss@example.com' } },
        { type: 'resource', emailAddress: { name: 'Room 4', address: 'room4@example.com' } },
        { type: 'optional', status: { response: 'tentativelyAccepted' }, emailAddress: { name: 'ana@example.com', address: 'Ana@Example.com' } },
        { type: 'required', status: { response: 'declined' }, emailAddress: { name: 'Leo Brandt', address: 'leo@example.com' } },
        { type: 'required', emailAddress: { name: 'No address' } },
      ],
    });
    // The organiser and the room are not guests; a name that is only the address is no name.
    expect(invited.attendees).toEqual([
      { email: 'ana@example.com', status: 'tentative', optional: true },
      { email: 'leo@example.com', name: 'Leo Brandt', status: 'declined' },
    ]);
    expect(invited).toMatchObject({ organizer: 'boss@example.com', myStatus: 'needs-action' });
    // One's own event has no answer of one's own.
    expect(fromGraph({ ...base, isOrganizer: true, attendees: [{ emailAddress: { address: 'leo@example.com' } }] }).myStatus).toBeUndefined();
  });

  it('writes each way Dakiya repeats an event as Microsoft says it, in the owner’s time zone', async () => {
    const { toGraph } = await import('./microsoft-calendar.js');
    // Monday 12 October 2026, 10:00 in Toronto.
    const event = { uid: 'u', title: 'Stand-up', start: '2026-10-12T14:00:00.000Z', end: '2026-10-12T14:15:00.000Z', allDay: false, location: '', notes: '', skipped: [], overrides: [], simplified: false };
    const recurrence = (repeat: object) => (toGraph({ ...event, repeat } as never, 'America/Toronto') as { recurrence: { pattern: object; range: object } }).recurrence;
    expect(recurrence({ freq: 'daily', interval: 0 })).toEqual({ pattern: { type: 'daily', interval: 1 }, range: { type: 'noEnd', startDate: '2026-10-12', recurrenceTimeZone: 'America/Toronto' } });
    // Weekly on no day named is weekly on its own day.
    expect(recurrence({ freq: 'weekly', interval: 2 }).pattern).toEqual({ type: 'weekly', interval: 2, daysOfWeek: ['monday'], firstDayOfWeek: 'monday' });
    expect(recurrence({ freq: 'weekly', interval: 1, weekdays: [1, 3], count: 10 })).toMatchObject({ pattern: { daysOfWeek: ['monday', 'wednesday'] }, range: { type: 'numbered', numberOfOccurrences: 10 } });
    expect(recurrence({ freq: 'monthly', interval: 1 }).pattern).toEqual({ type: 'absoluteMonthly', interval: 1, dayOfMonth: 12 });
    expect(recurrence({ freq: 'monthly', interval: 1, weekOfMonth: -1 }).pattern).toEqual({ type: 'relativeMonthly', interval: 1, daysOfWeek: ['monday'], index: 'last' });
    // Until a moment that is still the day before in Toronto ends that day there.
    expect(recurrence({ freq: 'yearly', interval: 1, until: '2030-10-13T02:00:00.000Z' })).toEqual({
      pattern: { type: 'absoluteYearly', interval: 1, dayOfMonth: 12, month: 10 },
      range: { type: 'endDate', startDate: '2026-10-12', endDate: '2030-10-12', recurrenceTimeZone: 'America/Toronto' },
    });
    const written = toGraph({ ...event, repeat: { freq: 'daily', interval: 1 } } as never, 'America/Toronto');
    expect(written).toMatchObject({ start: { dateTime: '2026-10-12T10:00:00', timeZone: 'America/Toronto' }, end: { dateTime: '2026-10-12T10:15:00' } });
    // Once only: in UTC. All day: midnight of each day, in UTC.
    expect(toGraph(event as never, 'America/Toronto')).toMatchObject({ start: { dateTime: '2026-10-12T14:00:00', timeZone: 'UTC' }, recurrence: null, isReminderOn: false });
    expect(toGraph({ ...event, allDay: true, start: '2026-10-12T00:00:00.000Z', end: '2026-10-13T00:00:00.000Z', repeat: { freq: 'daily', interval: 1 } } as never, 'America/Toronto')).toMatchObject({ start: { dateTime: '2026-10-12T00:00:00', timeZone: 'UTC' }, end: { dateTime: '2026-10-13T00:00:00' } });
    // A reminder before it is said; one at a time on the day of an all-day event Microsoft cannot say, so its own stays.
    expect(toGraph({ ...event, reminderMinutes: 10 } as never, 'UTC')).toMatchObject({ isReminderOn: true, reminderMinutesBeforeStart: 10 });
    const allDayReminder = toGraph({ ...event, allDay: true, reminderMinutes: -540 } as never, 'UTC');
    expect('isReminderOn' in allDayReminder).toBe(false);
  });
});

describe("Microsoft's calendar, read and written", () => {
  const GRAPH = 'https://graph.microsoft.com/v1.0';
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const scripted = async () => {
    const { MicrosoftCalendarRemote } = await import('./microsoft-calendar.js');
    const asked: { method: string; url: string; headers: Record<string, string>; body?: unknown }[] = [];
    const answers: ((method: string, url: string) => Response | undefined)[] = [];
    const doFetch = (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      asked.push({ method: init.method!, url, headers, ...(typeof init.body === 'string' ? { body: JSON.parse(init.body) } : init.body ? { body: init.body } : {}) });
      if (url.includes('unreachable')) throw new Error('connection refused');
      for (const answer of answers) {
        const found = answer(init.method!, url);
        if (found) return found;
      }
      return json({}, 404);
    }) as unknown as typeof fetch;
    return { remote: new MicrosoftCalendarRemote(async () => 'token', doFetch), asked, answers };
  };

  it('reads a monthly event on the last weekday, and writes one back the same way', async () => {
    const { fromGraph, toGraph } = await import('./microsoft-calendar.js');
    const read = fromGraph({
      id: 'e1', start: { dateTime: '2026-12-31T15:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-12-31T16:00:00.0000000', timeZone: 'UTC' },
      recurrence: { pattern: { type: 'relativeMonthly', interval: 1, daysOfWeek: ['thursday'], index: 'last' }, range: { type: 'noEnd', startDate: '2026-12-31' } },
      // Invited, and not answered: waiting for an answer.
      isOrganizer: false, attendees: [{ emailAddress: { address: 'me@example.com' } }], responseStatus: { response: 'notResponded' },
    });
    expect(read).toMatchObject({ title: '(no title)', repeat: { freq: 'monthly', interval: 1, weekOfMonth: -1 }, simplified: false, myStatus: 'needs-action' });
    expect(toGraph(read, 'Europe/London').recurrence).toMatchObject({ pattern: { type: 'relativeMonthly', daysOfWeek: ['thursday'], index: 'last' }, range: { type: 'noEnd', startDate: '2026-12-31' } });
  });

  it('lists calendars and events, fetches, writes and answers, and says plainly when Microsoft will not', async () => {
    const { remote, asked, answers } = await scripted();
    const { CardDavError } = await import('./carddav.js');
    const message = async (promise: Promise<unknown>) => promise.then(() => 'no error', (err: Error) => err.message);

    // Calendars: a name it left out is "Calendar"; a colour only as Microsoft writes one; read-only said.
    answers.push((m, url) => (url.startsWith(`${GRAPH}/me/calendars?`) ? json({ value: [{ id: 'c/1', name: '', hexColor: '#A1B2C3' }, { id: 'c2', name: 'Shared', hexColor: 'auto', canEdit: false }] }) : undefined));
    const calendars = await remote.discover();
    expect(calendars).toEqual([
      { href: `${GRAPH}/me/calendars/c%2F1`, name: 'Calendar', color: '#a1b2c3', writable: true },
      { href: `${GRAPH}/me/calendars/c2`, name: 'Shared', writable: false },
    ]);
    expect(asked[0]!.headers.authorization).toBe('Bearer token');
    const calendar = calendars[0]!.href;

    // Events, in pages; one cancelled is not there.
    const event = (id: string, more: object = {}) => ({ id, '@odata.etag': `W/"${id}"`, subject: id, start: { dateTime: '2026-12-01T09:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-12-01T10:00:00.0000000', timeZone: 'UTC' }, ...more });
    answers.unshift((m, url) =>
      url.startsWith(`${calendar}/events?$select=`) ? json({ value: [event('a', { lastModifiedDateTime: 'not a date' }), event('gone', { isCancelled: true })], '@odata.nextLink': `${GRAPH}/page2` })
      : url === `${GRAPH}/page2` ? json({ value: [event('b', { hasAttachments: true, changeKey: 'ck-b', '@odata.etag': undefined })] })
      : undefined);
    const listed = await remote.list(calendar);
    expect([...listed]).toEqual([[`${GRAPH}/me/events/a`, 'W/"a"'], [`${GRAPH}/me/events/b`, 'ck-b']]);

    // Fetched: what was listed is not asked again; its files listed, a picture in the text and a link left out. One
    // not listed is asked for; one gone is passed over.
    answers.unshift((m, url) =>
      url.startsWith(`${GRAPH}/me/events/b/attachments?`) ? json({ value: [{ id: 'f1', name: 'agenda.pdf', contentType: 'application/pdf', size: 9 }, { id: 'f2', isInline: true }, { id: 'f3', '@odata.type': '#microsoft.graph.referenceAttachment' }, { id: 'f4' }] })
      : url.startsWith(`${GRAPH}/me/events/c?`) ? json(event('c', { lastModifiedDateTime: '2026-11-30T08:00:00Z' }))
      : undefined);
    asked.length = 0;
    const fetched = await remote.fetch(calendar, [`${GRAPH}/me/events/a`, `${GRAPH}/me/events/b`, `${GRAPH}/me/events/c`, `${GRAPH}/me/events/missing`]);
    expect(fetched.map((f) => f.href.split('/').pop())).toEqual(['a', 'b', 'c']);
    expect(fetched[0]!.changedAt).toBeUndefined();
    expect(fetched[1]!.event.attachments).toEqual([{ remoteId: 'f1', name: 'agenda.pdf', contentType: 'application/pdf', size: 9 }, { remoteId: 'f4', name: 'attachment', contentType: 'application/octet-stream', size: 0 }]);
    expect(fetched[2]!.changedAt).toEqual(new Date('2026-11-30T08:00:00Z'));
    expect(asked.map((a) => a.url.split('?')[0])).toEqual([`${GRAPH}/me/events/b/attachments`, `${GRAPH}/me/events/c`, `${GRAPH}/me/events/missing`]);

    // Written: a change over the version it had, a conflict when it changed there; a new one made in the calendar.
    const outgoing = { ics: '', event: fetched[0]!.event, timeZone: 'UTC' };
    answers.unshift((m, url) => (m === 'PATCH' && url.endsWith('/events/a') ? (asked.at(-1)!.headers['if-match'] === 'W/"old"' ? json({}, 412) : json(event('a', { '@odata.etag': 'W/"a2"' }))) : undefined));
    expect(await remote.put(calendar, outgoing, { href: `${GRAPH}/me/events/a`, etag: 'W/"old"', data: null })).toBe('conflict');
    expect(await remote.put(calendar, outgoing, { href: `${GRAPH}/me/events/a`, etag: null, data: null })).toMatchObject({ etag: 'W/"a2"' });
    expect(asked.at(-1)!.headers['if-match']).toBeUndefined();
    answers.unshift((m, url) => (m === 'POST' && url === `${calendar}/events` ? json({ error: { message: 'The calendar is full' } }, 400) : undefined));
    expect(await message(remote.put(calendar, outgoing))).toBe("Microsoft's calendar would not take the event: The calendar is full.");

    // An answer refused, said by status when Microsoft gives no words.
    answers.unshift((m, url) => (url.endsWith('/tentativelyAccept') ? new Response('', { status: 503 }) : undefined));
    expect(await message(remote.respond(`${GRAPH}/me/events/a`, 'tentative', false))).toBe("Microsoft's calendar would not take the answer: 503.");
    expect(asked.at(-1)!.body).toEqual({ sendResponse: false });

    // Every failure is in words the apps translate, not a bare phrase.
    answers.unshift((m, url) => (url.startsWith(`${GRAPH}/me/calendars?`) || url.includes('/attachments?') ? json({ error: { message: 'Throttled' } }, 429) : undefined));
    expect(await message(remote.discover())).toBe("Microsoft's calendar would not list its calendars: Throttled.");
    expect(await message(remote.attachments(`${GRAPH}/me/events/a`))).toBe("Microsoft's calendar would not list the event's files: Throttled.");
    // A file listing that cannot be read leaves the event's files as they were.
    expect((await remote.fetch(calendar, [`${GRAPH}/me/events/b`]))[0]!.event.attachments).toBeUndefined();

    // Not reached at all, and the sign-in refused, each said so.
    const lost = await message(remote.remove(`${GRAPH}/unreachable/x`));
    expect(lost).toBe("Microsoft's calendar could not be reached: connection refused.");
    answers.unshift((m, url) => (url.endsWith('/events/locked') ? new Response('', { status: 401 }) : undefined));
    const refused = await remote.remove(`${GRAPH}/me/events/locked`).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(CardDavError);
    expect(refused).toMatchObject({ status: 401, message: 'Microsoft no longer lets Dakiya into the calendar: sign in with Microsoft again.' });
    // Deleting what is already gone is done; anything else refused is said.
    answers.unshift((m, url) => (m === 'DELETE' && url.endsWith('/events/gone') ? new Response('', { status: 410 }) : m === 'DELETE' && url.endsWith('/events/kept') ? json({ error: { message: 'Locked' } }, 423) : undefined));
    await remote.remove(`${GRAPH}/me/events/gone`);
    await remote.remove(`${GRAPH}/me/events/missing`);
    expect(await message(remote.remove(`${GRAPH}/me/events/kept`))).toBe("Microsoft's calendar would not delete the event: Locked.");
  });

  it("sends and takes an event's files, small at once and large in pieces", async () => {
    const { remote, asked, answers } = await scripted();
    const message = async (promise: Promise<unknown>) => promise.then(() => 'no error', (err: Error) => err.message);
    const href = `${GRAPH}/me/events/a`;
    answers.push((m, url) =>
      url === `${href}/attachments` && m === 'POST' ? json({ id: 'small-1' }, 201)
      : url === `${href}/attachments/createUploadSession` ? json({ uploadUrl: 'https://upload.example/session' })
      : url === 'https://upload.example/session' ? (asked.at(-1)!.headers['content-range']!.startsWith('bytes 0-') ? new Response('', { status: 200 }) : new Response('', { status: 201, headers: { location: `${href}/attachments('big-1')` } }))
      : url === `${href}/attachments/f1/$value` ? new Response('the bytes')
      : url === `${href}/attachments/f1` && m === 'DELETE' ? new Response(null, { status: 204 })
      : url === `${href}/attachments/f9` && m === 'DELETE' ? json({ error: { message: 'Busy' } }, 500)
      : undefined);
    expect(await remote.addAttachment(href, { name: 'a.txt', contentType: 'text/plain', content: Buffer.from('hello') })).toBe('small-1');
    expect(asked.at(-1)!.body).toMatchObject({ name: 'a.txt', contentBytes: Buffer.from('hello').toString('base64') });

    // Over 3 MB: an upload session, in pieces sent without the sign-in, its id read from where the last one says it is.
    asked.length = 0;
    const big = Buffer.alloc(3 * 1024 * 1024 + 10, 1);
    expect(await remote.addAttachment(href, { name: 'big.bin', contentType: 'application/octet-stream', content: big })).toBe('big-1');
    const pieces = asked.filter((a) => a.url === 'https://upload.example/session');
    expect(pieces.map((p) => p.headers['content-range'])).toEqual([`bytes 0-3145727/${big.length}`, `bytes 3145728-${big.length - 1}/${big.length}`]);
    expect(pieces.every((p) => !p.headers.authorization)).toBe(true);
    // A piece refused stops it, said with its status; a session refused, in Microsoft's words.
    answers.unshift((m, url) => (url === 'https://upload.example/session' ? new Response('', { status: 413 }) : undefined));
    expect(await message(remote.addAttachment(href, { name: 'big.bin', contentType: 'application/octet-stream', content: big }))).toBe("Microsoft's calendar would not take the file (413).");
    answers.unshift((m, url) => (url.endsWith('/createUploadSession') || (url === `${href}/attachments` && m === 'POST') ? json({ error: { message: 'Too many files' } }, 400) : undefined));
    expect(await message(remote.addAttachment(href, { name: 'big.bin', contentType: 'application/octet-stream', content: big }))).toBe("Microsoft's calendar would not take the file: Too many files.");
    expect(await message(remote.addAttachment(href, { name: 'a.txt', contentType: 'text/plain', content: Buffer.from('x') }))).toBe("Microsoft's calendar would not take the file: Too many files.");

    // Taken: the bytes, or why not; removed, already gone, or why not.
    expect((await remote.attachmentContent(href, 'f1')).toString()).toBe('the bytes');
    expect(await message(remote.attachmentContent(href, 'f2'))).toBe("Microsoft's calendar would not give the file: 404.");
    await remote.removeAttachment(href, 'f1');
    await remote.removeAttachment(href, 'f2');
    expect(await message(remote.removeAttachment(href, 'f9'))).toBe("Microsoft's calendar would not remove the file: Busy.");
  });

  it('tells a calendar changed by its latest event, and asks Microsoft to say when it changes', async () => {
    const { remote, asked, answers } = await scripted();
    const message = async (promise: Promise<unknown>) => promise.then(() => 'no error', (err: Error) => err.message);
    const calendar = `${GRAPH}/me/calendars/AAMk%3D`;
    let latest: unknown = { value: [{ id: 'e9', lastModifiedDateTime: '2026-12-01T00:00:00Z' }] };
    answers.push((m, url) =>
      url.startsWith(`${calendar}/events?$select=id,lastModifiedDateTime`) ? (latest === 500 ? new Response('', { status: 500 }) : json(latest))
      : url === `${GRAPH}/subscriptions` ? (asked.at(-1)!.body as { notificationUrl: string }).notificationUrl.includes('refused') ? json({ error: { message: 'Validation failed' } }, 400) : json({ id: 'sub-1', expirationDateTime: '2026-12-03T00:00:00Z' }, 201)
      : url === `${GRAPH}/subscriptions/sub-1` && m === 'PATCH' ? json({ expirationDateTime: '2026-12-05T00:00:00Z' })
      : url === `${GRAPH}/subscriptions/sub-2` && m === 'PATCH' ? json({ error: { message: 'Expired' } }, 400)
      : url === `${GRAPH}/subscriptions/sub-1` && m === 'DELETE' ? new Response(null, { status: 204 })
      : undefined);
    expect(await remote.fingerprint(calendar)).toBe('e9@2026-12-01T00:00:00Z');
    latest = { value: [{ id: 'e9' }] };
    expect(await remote.fingerprint(calendar)).toBe('e9@');
    latest = { value: [] };
    expect(await remote.fingerprint(calendar)).toBe('empty');
    latest = {};
    expect(await remote.fingerprint(calendar)).toBe('empty');
    latest = 500;
    expect(await remote.fingerprint(calendar)).toBeUndefined();
    expect(await remote.fingerprint(`${GRAPH}/unreachable`)).toBeUndefined();

    // The calendar named by its id as Microsoft wrote it.
    const until = new Date('2026-12-03T00:00:00Z');
    expect(await remote.subscribe(calendar, 'https://dakiya.example/hook', 'secret', until)).toEqual({ id: 'sub-1', expires: until });
    expect(asked.at(-1)!.body).toMatchObject({ resource: 'me/calendars/AAMk=/events', clientState: 'secret', changeType: 'created,updated,deleted' });
    expect(await message(remote.subscribe(calendar, 'https://refused.example/hook', 'secret', until))).toBe("Microsoft's calendar would not tell Dakiya of changes: Validation failed.");
    expect(await remote.renew('sub-1', until)).toEqual(new Date('2026-12-05T00:00:00Z'));
    expect(await remote.renew('sub-3', until)).toBeUndefined();
    expect(await message(remote.renew('sub-2', until))).toBe("Microsoft's calendar would not keep telling Dakiya of changes: Expired.");
    await remote.unsubscribe('sub-1');
    await remote.unsubscribe('unreachable');
  });
});

describe("Microsoft's contacts, read and written", () => {
  it('turns a contact of Microsoft into a card and back, whatever it leaves out', async () => {
    const { cardOfGraph, graphOfCard } = await import('./microsoft-contacts.js');
    const { parseVcards } = await import('./contacts.js');
    const full = cardOfGraph({
      id: 'c1',
      givenName: 'Ada',
      surname: 'Lovelace',
      emailAddresses: [{ address: ' Ada@Example.com ' }, { address: 'not an address' }, { address: 'ada@work.example' }],
      mobilePhone: '+1 555 0100',
      businessPhones: ['+1 555 0101', ' '],
      homePhones: ['+1 555 0102'],
      businessAddress: { street: '1 Analytical Way', city: 'London', postalCode: 'N1', countryOrRegion: 'UK' },
      birthday: '1815-12-10T11:59:00Z',
      personalNotes: 'Engine',
      lastModifiedDateTime: '2026-11-01T10:00:00.123Z',
    });
    // Named from her given name and surname; the address taken from work when there is none at home.
    expect(full).toContain('REV:2026-11-01T10:00:00Z');
    const [read] = parseVcards(full, { withoutEmail: true });
    expect(read).toMatchObject({ name: 'Ada Lovelace', email: 'ada@example.com', moreEmails: ['ada@work.example'], phone: '+1 555 0100', morePhones: ['+1 555 0101', '+1 555 0102'], address: '1 Analytical Way, London N1, UK', birthday: '1815-12-10', notes: 'Engine' });

    // And back: the last word is the surname, the mobile is told apart, the birthday at midday.
    expect(graphOfCard(full)).toMatchObject({
      displayName: 'Ada Lovelace', givenName: 'Ada', surname: 'Lovelace', mobilePhone: '+1 555 0100', businessPhones: ['+1 555 0101'], homePhones: ['+1 555 0102'],
      emailAddresses: [{ address: 'ada@example.com', name: 'Ada Lovelace' }, { address: 'ada@work.example', name: 'Ada Lovelace' }],
      homeAddress: { street: '1 Analytical Way, London N1, UK' }, birthday: '1815-12-10T11:59:00Z',
    });
    // A contact with nothing but its id is a card with nothing in it, and no date it changed; one word is a given name only.
    const bare = cardOfGraph({ id: 'c2' });
    expect(bare).not.toContain('REV:');
    expect(graphOfCard(cardOfGraph({ id: 'c3', displayName: 'Cher' }))).toMatchObject({ givenName: 'Cher', surname: '', emailAddresses: [], mobilePhone: null, homeAddress: {}, birthday: null });
    expect(() => graphOfCard('not a card')).toThrow('The contact could not be read to send to Microsoft.');
  });

  it('lists, fetches, changes, makes and deletes contacts there, and says plainly when Microsoft will not', async () => {
    const { MicrosoftContactsRemote } = await import('./microsoft-contacts.js');
    const { cardOfGraph } = await import('./microsoft-contacts.js');
    const asked: { method: string; url: string; ifMatch?: string }[] = [];
    let answer: (method: string, url: string) => Response | Promise<Response> = () => new Response('{}');
    const doFetch = (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      asked.push({ method: init.method!, url, ...(headers['if-match'] ? { ifMatch: headers['if-match'] } : {}) });
      return answer(init.method!, url);
    }) as unknown as typeof fetch;
    const remote = new MicrosoftContactsRemote(async () => 'token', doFetch);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const graph = 'https://graph.microsoft.com/v1.0';

    // The default folder first, then each other; one without a name is called Contacts.
    answer = () => json({ value: [{ id: 'f/1', displayName: 'Family' }, { id: 'f2' }] });
    expect(await remote.discover()).toEqual([
      { href: `${graph}/me/contacts`, name: 'Contacts' },
      { href: `${graph}/me/contactFolders/f%2F1/contacts`, name: 'Family' },
      { href: `${graph}/me/contactFolders/f2/contacts`, name: 'Contacts' },
    ]);

    // Listed page by page; each contact's version is its etag, else its change key, else nothing.
    answer = (_m, url) => url.includes('page2')
      ? json({ value: [{ id: 'b', changeKey: 'ck-b' }, { id: 'c' }] })
      : json({ value: [{ id: 'a', '@odata.etag': 'W/"a1"', displayName: 'Ann' }], '@odata.nextLink': `${graph}/me/contacts?page2` });
    const listed = await remote.list(`${graph}/me/contacts`);
    expect([...listed.values()]).toEqual(['W/"a1"', 'ck-b', '']);
    // What was listed is given without asking again; what was not is asked for, and one gone there is left out.
    asked.length = 0;
    answer = (_m, url) => (url.includes('/gone') ? json({}, 404) : json({ id: 'z', changeKey: 'ck-z', displayName: 'Zed' }));
    const cards = await remote.fetch('', [`${graph}/me/contacts/a`, `${graph}/me/contacts/gone`, `${graph}/me/contacts/z`]);
    expect(cards.map((c) => [c.href.split('/').pop(), c.etag])).toEqual([['a', 'W/"a1"'], ['z', 'ck-z']]);
    expect(asked.map((a) => a.url.split('?')[0]!.split('/').pop())).toEqual(['gone', 'z']);

    // Changed over the version given; changed or gone there in the meantime, a conflict.
    const card = cardOfGraph({ id: 'a', displayName: 'Ann' });
    answer = () => json({ id: 'a', '@odata.etag': 'W/"a2"' });
    expect(await remote.put(`${graph}/me/contacts/a`, card, { etag: 'W/"a1"' })).toBe('W/"a2"');
    expect(asked.at(-1)).toEqual({ method: 'PATCH', url: `${graph}/me/contacts/a`, ifMatch: 'W/"a1"' });
    for (const status of [412, 404]) {
      answer = () => json({}, status);
      expect(await remote.put(`${graph}/me/contacts/a`, card)).toBe('conflict');
    }
    answer = () => json({ id: 'new/1', changeKey: 'ck-new' }, 201);
    expect(await remote.create(`${graph}/me/contacts`, card)).toEqual({ href: `${graph}/me/contacts/new%2F1`, etag: 'ck-new' });

    // Deleting one already gone is done; a refusal is said in Microsoft's words, or by its status.
    for (const status of [404, 410, 204]) {
      answer = () => new Response(null, { status });
      await remote.remove(`${graph}/me/contacts/a`);
    }
    answer = () => json({ error: { message: 'The mailbox is full.' } }, 507);
    await expect(remote.remove(`${graph}/me/contacts/a`)).rejects.toThrow("Microsoft's contacts would not delete the contact: The mailbox is full.");
    answer = () => new Response('not json', { status: 500 });
    await expect(remote.create(`${graph}/me/contacts`, card)).rejects.toMatchObject({ message: "Microsoft's contacts would not take the contact: 500.", status: 500 });
    // No longer allowed in, or not reached at all.
    answer = () => json({}, 401);
    await expect(remote.discover()).rejects.toMatchObject({ status: 401, message: 'Microsoft no longer lets Dakiya into the contacts: allow it again under Contact accounts.' });
    answer = () => Promise.reject(new Error('socket hang up'));
    await expect(remote.list(`${graph}/me/contacts`)).rejects.toThrow("Microsoft's contacts could not be reached: socket hang up.");

    // The book's fingerprint: its latest change, "empty" with none, and nothing to go by when Microsoft cannot say.
    answer = () => json({ value: [{ id: 'a', lastModifiedDateTime: '2026-11-01T10:00:00Z' }] });
    expect(await remote.fingerprint(`${graph}/me/contacts`)).toBe('a@2026-11-01T10:00:00Z');
    answer = () => json({ value: [{ id: 'a' }] });
    expect(await remote.fingerprint(`${graph}/me/contacts`)).toBe('a@');
    answer = () => json({});
    expect(await remote.fingerprint(`${graph}/me/contacts`)).toBe('empty');
    answer = () => json({}, 503);
    expect(await remote.fingerprint(`${graph}/me/contacts`)).toBeUndefined();
    answer = () => Promise.reject(new Error('down'));
    expect(await remote.fingerprint(`${graph}/me/contacts`)).toBeUndefined();
  });
});

describe('calendar files, read as far as they can be', () => {
  const file = (...lines: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...lines, 'END:VCALENDAR'].join('\r\n');

  it('reads an invitation with what it leaves out filled in, and nothing from what is not one', () => {
    expect(parseInvitation('not a calendar')).toBeUndefined();
    expect(parseInvitation(file())).toBeUndefined();
    expect(parseInvitation(file('BEGIN:VEVENT', 'UID:x', 'SUMMARY:No time', 'END:VEVENT'))).toBeUndefined();
    const read = parseInvitation(file(
      'BEGIN:VEVENT',
      'DTSTART:20261110T150000Z',
      'DTEND:20261110T140000Z',
      'STATUS:CANCELLED',
      'ORGANIZER:mailto:Boss@Example.com',
      'ATTENDEE;CN=Sam;PARTSTAT=ACCEPTED:mailto:SAM@example.com',
      'ATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=whatever:mailto:maybe@example.com',
      'ATTENDEE:mailto:nobody',
      'END:VEVENT',
    ))!;
    // No id, title or method of its own; an end before the start is taken as the start; called off by its status.
    expect(read).toMatchObject({
      uid: '2026-11-10T15:00:00.000Z-', title: '(no title)', method: 'PUBLISH', start: '2026-11-10T15:00:00.000Z', end: '2026-11-10T15:00:00.000Z',
      organizer: 'boss@example.com', cancelled: true, sequence: 0, recurring: false,
      attendees: [{ email: 'sam@example.com', name: 'Sam', status: 'accepted' }, { email: 'maybe@example.com', status: 'needs-action', optional: true }],
    });
    expect('location' in read).toBe(false);
    // No end at all: it ends when it starts.
    expect(parseInvitation(file('BEGIN:VEVENT', 'UID:y', 'DTSTART:20261110T150000Z', 'END:VEVENT'))!.end).toBe('2026-11-10T15:00:00.000Z');
  });

  it('reads every event of a file: changed dates, repeats, reminders, files and guests, and skips what it cannot read', () => {
    const events = parseCalendarFile(file(
      // An event with no start is left out; the rest of the file is still read.
      'BEGIN:VEVENT', 'UID:no-start', 'SUMMARY:Nothing', 'END:VEVENT',
      // A whole day with no end covers its day; its reminder is the first relative one, not the one at a fixed time.
      'BEGIN:VEVENT', 'UID:day', 'DTSTART;VALUE=DATE:20261112', 'SUMMARY:Holiday',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;VALUE=DATE-TIME:20261111T090000Z', 'END:VALARM',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'END:VALARM',
      'END:VEVENT',
      // Monthly on the date it starts, every second month, ten times: said exactly.
      'BEGIN:VEVENT', 'UID:rent', 'DTSTART:20261101T090000Z', 'DTEND:20261101T080000Z', 'SUMMARY:Rent', 'RRULE:FREQ=MONTHLY;INTERVAL=2;COUNT=10;BYMONTHDAY=1',
      'ATTACH;FMTTYPE=text/plain;FILENAME=a/b.txt;ENCODING=BASE64;VALUE=BINARY:aGVsbG8=',
      'ATTACH;ENCODING=BASE64;VALUE=BINARY:',
      'ATTACH;FMTTYPE=APPLICATION/PDF;SIZE=1200:https://files.example/docs/the%20plan.pdf?x=1',
      'ATTACH:https://files.example/',
      'ATTACH:ftp://files.example/old.txt',
      'END:VEVENT',
      // A date of it changed by itself, with its own title, place and notes, and no end.
      'BEGIN:VEVENT', 'UID:rent', 'RECURRENCE-ID:20270101T090000Z', 'DTSTART:20270102T090000Z', 'SUMMARY:Rent, late', 'LOCATION:Bank', 'DESCRIPTION:Holiday', 'END:VEVENT',
      // Yearly until a day, in the month it starts: exact; on the hour by BYHOUR: plainer, and said to be.
      'BEGIN:VEVENT', 'UID:bday', 'DTSTART:20261113T120000Z', 'SUMMARY:Birthday', 'RRULE:FREQ=YEARLY;BYMONTH=11;UNTIL=20301113T120000Z', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:hourly', 'DTSTART:20261113T120000Z', 'SUMMARY:Pills', 'RRULE:FREQ=DAILY;BYHOUR=8,20', 'END:VEVENT',
      // Guests, the organiser among them said once, as the organiser.
      'BEGIN:VEVENT', 'UID:meet', 'DTSTART:20261114T120000Z', 'SUMMARY:Meet', 'ORGANIZER:mailto:me@example.com',
      'ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.com', 'ATTENDEE;PARTSTAT=TENTATIVE:mailto:you@example.com', 'END:VEVENT',
      // Only the organiser: no guests to speak of.
      'BEGIN:VEVENT', 'UID:alone', 'DTSTART:20261114T120000Z', 'ORGANIZER:mailto:me@example.com', 'ATTENDEE:mailto:me@example.com', 'END:VEVENT',
    ))!;
    const byUid = new Map(events.map((e) => [e.uid, e]));
    expect([...byUid.keys()]).toEqual(['day', 'rent', 'bday', 'hourly', 'meet', 'alone']);
    expect(byUid.get('day')).toMatchObject({ allDay: true, start: '2026-11-12T00:00:00.000Z', end: '2026-11-13T00:00:00.000Z', reminderMinutes: 15 });

    const rent = byUid.get('rent')!;
    expect(rent).toMatchObject({ end: rent.start, repeat: { freq: 'monthly', interval: 2, count: 10 }, simplified: false });
    expect(rent.overrides).toEqual([{ original: '2027-01-01T09:00:00.000Z', start: '2027-01-02T09:00:00.000Z', end: '2027-01-02T09:00:00.000Z', title: 'Rent, late', location: 'Bank', notes: 'Holiday' }]);
    // Files by their bytes or by a web link, named as the file says, else from the link; empty ones and other links left out.
    expect(rent.attachments).toEqual([
      { name: 'a_b.txt', contentType: 'text/plain', size: 5, content: Buffer.from('hello') },
      { name: 'the plan.pdf', contentType: 'application/pdf', size: 1200, url: 'https://files.example/docs/the%20plan.pdf?x=1' },
      { name: 'link', contentType: 'application/octet-stream', size: 0, url: 'https://files.example/' },
    ]);

    expect(byUid.get('bday')).toMatchObject({ repeat: { freq: 'yearly', until: '2030-11-13T12:00:00.000Z' }, simplified: false });
    expect(byUid.get('hourly')).toMatchObject({ simplified: true });
    expect(byUid.get('meet')).toMatchObject({ organizer: 'me@example.com', attendees: [{ email: 'you@example.com', status: 'tentative' }] });
    expect('attendees' in byUid.get('alone')!).toBe(false);
    expect(byUid.get('alone')!.title).toBe('(no title)');
  });
});

describe('address books and calendars over CardDAV and CalDAV, as servers answer', () => {
  const ms = (...parts: string[]) => new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ical="http://apple.com/ns/ical/">${parts.join('')}</d:multistatus>`, { status: 207 });
  const r = (href: string, props: string, status = 'HTTP/1.1 200 OK') => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>${status}</d:status></d:propstat></d:response>`;
  /** A server scripted by method and path; what it was asked is kept. */
  const server = (answer: (method: string, path: string, body: string) => Response | Promise<Response>) => {
    const asked: { method: string; path: string; headers: Record<string, string> }[] = [];
    const fetch = (async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      const path = new URL(url).pathname;
      asked.push({ method: init.method, path, headers: init.headers });
      return answer(init.method, path, init.body ?? '');
    }) as unknown as typeof globalThis.fetch;
    return { asked, fetch };
  };

  it("finds an account's address books however the server leads there, and says plainly what went wrong", async () => {
    const { CardDavClient, CardDavError } = await import('./carddav.js');
    const { MailHostRefused } = await import('./mail/hosts.js');
    const basic = { username: 'ana', password: 'app-password' };
    // Over http only where allowed; a server not reached, one refused as off the internet, one refusing the sign-in.
    // Each is said as it is when nothing there could be asked, not as "no address book found".
    await expect(new CardDavClient(basic).discover('http://dav.example/')).rejects.toThrow("The address book's server is reached over https.");
    await expect(new CardDavClient(basic, { what: 'calendar' }).request('GET', 'http://dav.example/')).rejects.toThrow("The calendar's server is reached over https.");
    const down = server(() => Promise.reject(new Error('connect ECONNREFUSED')));
    await expect(new CardDavClient(basic, { fetch: down.fetch }).discover('https://dav.example/')).rejects.toThrow("The address book's server could not be reached: connect ECONNREFUSED.");
    expect(down.asked.map((a) => a.path)).toEqual(['/.well-known/carddav', '/']);
    const refused = server(() => Promise.reject(new MailHostRefused('Dakiya does not connect to dav.lan.')));
    await expect(new CardDavClient(basic, { fetch: refused.fetch }).discover('https://dav.lan/')).rejects.toThrow('Dakiya does not connect to dav.lan.');
    const { CalDavRemote } = await import('./caldav.js');
    await expect(new CalDavRemote(basic, 'https://dav.lan/', { fetch: refused.fetch }).discover()).rejects.toThrow('Dakiya does not connect to dav.lan.');
    await expect(new CalDavRemote(basic, 'http://dav.example/').discover()).rejects.toThrow("The calendar's server is reached over https.");
    // A server that answers, but with nothing to find, is said to have none.
    const nothing = server(() => new Response('', { status: 404 }));
    await expect(new CardDavClient(basic, { fetch: nothing.fetch }).discover('https://dav.example/')).rejects.toThrow('No address book was found there. Check the server address.');
    const wrong = server(() => new Response('', { status: 401 }));
    await expect(new CardDavClient(basic, { fetch: wrong.fetch }).discover('https://dav.example/')).rejects.toMatchObject({ status: 401, message: "The address book's server refused the sign-in. Check the user name and the app password." });
    expect(wrong.asked).toHaveLength(1);

    // The well-known address failing, the server's own leads to the account, then its home, then the books in it.
    const led = server((method, path) => {
      if (path === '/.well-known/carddav') return new Response('', { status: 404 });
      if (path === '/') return ms(r('/', '<d:current-user-principal><d:href>/me/</d:href></d:current-user-principal>'));
      if (path === '/me/') return ms(r('/me/', '<card:addressbook-home-set><d:href>/books/</d:href></card:addressbook-home-set>'));
      if (path === '/books/') return ms(r('/books/', '<d:resourcetype><d:collection/></d:resourcetype>'), r('/books/family/', '<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype>'), r('/books/work/', '<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Work</d:displayname>'));
      return new Response('', { status: 404 });
    });
    const client = new CardDavClient({ bearer: 'token-1' }, { fetch: led.fetch });
    expect(await client.discover('https://dav.example/')).toEqual([{ href: 'https://dav.example/books/family/', name: 'Contacts' }, { href: 'https://dav.example/books/work/', name: 'Work' }]);
    expect(led.asked[0]!.headers).toMatchObject({ authorization: 'Bearer token-1', depth: '0', 'content-type': 'application/xml; charset=utf-8' });
    // Given an address book's own address, that book; one that leads nowhere, or to an empty home, is said to have none.
    const book = server(() => ms(r('/books/work/', '<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype>')));
    expect(await new CardDavClient(basic, { fetch: book.fetch }).discover('https://dav.example/books/work/')).toEqual([{ href: 'https://dav.example/books/work/', name: 'Contacts' }]);
    for (const answer of [() => ms(), () => ms(r('/x/', '<d:displayname>x</d:displayname>')), (_m: string, path: string) => path === '/x/' ? ms(r('/x/', '<card:addressbook-home-set><d:href>/h/</d:href></card:addressbook-home-set>')) : ms(r('/h/', '<d:resourcetype><d:collection/></d:resourcetype>'))]) {
      await expect(new CardDavClient(basic, { fetch: server(answer).fetch }).discover('https://dav.example/x/')).rejects.toBeInstanceOf(CardDavError);
    }
  });

  it('lists, fetches, writes and deletes cards, and says what the server would not do', async () => {
    const { CardDavClient } = await import('./carddav.js');
    const book = 'https://dav.example/books/work/';
    let status = 207;
    const s = server((method, path) => {
      if (method === 'PROPFIND' && status === 207) return ms(r('/books/work/', '<d:resourcetype><d:collection/></d:resourcetype><cs:getctag>ct-1</cs:getctag>'), r('/books/work/sub/', '<d:resourcetype><d:collection/></d:resourcetype>'), r('/books/work/a.vcf', '<d:getetag>"1"</d:getetag>'), r('/books/work/b.vcf', '<d:getetag>"2"</d:getetag>', 'HTTP/1.1 404 Not Found'));
      if (method === 'REPORT' && status === 207) return ms(r('/books/work/a.vcf', '<d:getetag>"1"</d:getetag><card:address-data>BEGIN:VCARD\nFN:Ann\nEND:VCARD</card:address-data>'), r('/books/work/x.vcf', '<card:address-data>not a card</card:address-data>'));
      if (method === 'PUT' && path.endsWith('new.vcf')) return new Response(null, { status: 201 });
      if (method === 'PUT' && path.endsWith('etag.vcf')) return new Response(null, { status: 204, headers: { etag: '"9"' } });
      if (method === 'PUT' && path.endsWith('old.vcf')) return new Response(null, { status: 412 });
      if (method === 'DELETE' && path.endsWith('gone.vcf')) return new Response(null, { status: 410 });
      return new Response('', { status });
    });
    const client = new CardDavClient({ username: 'ana', password: 'p' }, { fetch: s.fetch });
    // The book itself and folders in it are not cards; one with no version is listed with none.
    expect([...(await client.list(book)).entries()]).toEqual([[`${book}a.vcf`, '"1"'], [`${book}b.vcf`, '']]);
    expect(await client.fetch(book, [])).toEqual([]);
    expect(await client.fetch(book, [`${book}a.vcf`, `${book}x.vcf`])).toEqual([{ href: `${book}a.vcf`, etag: '"1"', card: 'BEGIN:VCARD\nFN:Ann\nEND:VCARD' }]);
    expect(s.asked.at(-1)!.headers).toMatchObject({ depth: '1' });
    expect(await client.fingerprint(book)).toBe('ct-1');
    // Written new, over a version, or regardless; a version changed there is a conflict.
    expect(await client.put(`${book}new.vcf`, 'BEGIN:VCARD', { create: true })).toBe('');
    expect(s.asked.at(-1)!.headers).toMatchObject({ 'if-none-match': '*', 'content-type': 'text/vcard; charset=utf-8' });
    expect(await client.put(`${book}etag.vcf`, 'BEGIN:VCARD', { etag: '"8"' })).toBe('"9"');
    expect(s.asked.at(-1)!.headers).toMatchObject({ 'if-match': '"8"' });
    expect(await client.put(`${book}old.vcf`, 'BEGIN:VCARD')).toBe('conflict');
    await client.remove(`${book}gone.vcf`);

    // The server failing: said with its status; its fingerprint, unknown.
    status = 500;
    await expect(client.list(book)).rejects.toMatchObject({ status: 500, message: "The address book's server answered 500." });
    await expect(client.fetch(book, [`${book}a.vcf`])).rejects.toThrow("The address book's server answered 500 when asked for contacts.");
    await expect(client.put(`${book}a.vcf`, 'BEGIN:VCARD')).rejects.toThrow("The address book's server would not take the contact (500).");
    await expect(client.remove(`${book}a.vcf`)).rejects.toThrow("The address book's server would not delete the contact (500).");
    expect(await client.fingerprint(book)).toBeUndefined();
    status = 207;
    const tokens = server(() => ms(r('/b/', '<d:sync-token>42</d:sync-token>')));
    expect(await new CardDavClient({ username: 'a', password: 'p' }, { fetch: tokens.fetch }).fingerprint('https://dav.example/b/')).toBe('42');
    const neither = server(() => ms(r('/b/', '<d:displayname>B</d:displayname>')));
    expect(await new CardDavClient({ username: 'a', password: 'p' }, { fetch: neither.fetch }).fingerprint('https://dav.example/b/')).toBeUndefined();
  });

  it("finds an account's calendars of events, reads them, and writes back keeping what the server's copy held", async () => {
    const { CalDavRemote, mergeIcs, changedAtOf } = await import('./caldav.js');
    const calendarProps = (name: string, comp: string, privileges: string, color = '') =>
      `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>${name}${color}<c:supported-calendar-component-set>${comp}</c:supported-calendar-component-set>${privileges}`;
    const led = server((method, path) => {
      if (path === '/.well-known/caldav') return Promise.reject(new Error('no answer'));
      if (path === '/') return ms(r('/', '<d:current-user-principal><d:href>/me/</d:href></d:current-user-principal>'));
      if (path === '/me/') return ms(r('/me/', '<c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set>'));
      if (path === '/cal/') return ms(
        r('/cal/', '<d:resourcetype><d:collection/></d:resourcetype>'),
        // Unnamed, with no colour and no privileges said: called Calendar, and taken as writable.
        r('/cal/home/', calendarProps('', '<c:comp name="VEVENT"/>', '')),
        r('/cal/work/', calendarProps('<d:displayname> Work </d:displayname>', '<c:comp name="VEVENT"/><c:comp name="VTODO"/>', '<d:current-user-privilege-set><d:privilege><d:read/></d:privilege></d:current-user-privilege-set>', '<ical:calendar-color symbolic-color="custom">#1BADF8FF</ical:calendar-color>')),
        r('/cal/tasks/', calendarProps('<d:displayname>Tasks</d:displayname>', '<c:comp name="VTODO"/>', '')),
      );
      return new Response('', { status: 404 });
    });
    expect(await new CalDavRemote({ username: 'ana', password: 'p' }, 'https://dav.example/', { fetch: led.fetch }).discover()).toEqual([
      { href: 'https://dav.example/cal/home/', name: 'Calendar', writable: true },
      { href: 'https://dav.example/cal/work/', name: 'Work', color: '#1badf8', writable: false },
    ]);
    // A calendar's own address: that calendar; one of tasks there is none of events; a failing home says so.
    const one = server(() => ms(r('/cal/work/', calendarProps('<d:displayname>Work</d:displayname>', '', '<d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set>'))));
    expect(await new CalDavRemote({ username: 'ana', password: 'p' }, 'https://dav.example/cal/work/', { fetch: one.fetch }).discover()).toEqual([{ href: 'https://dav.example/cal/work/', name: 'Work', writable: true }]);
    const tasks = server(() => ms(r('/cal/tasks/', calendarProps('', '<c:comp name="VTODO"/>', ''))));
    await expect(new CalDavRemote({ username: 'ana', password: 'p' }, 'https://dav.example/cal/tasks/', { fetch: tasks.fetch }).discover()).rejects.toThrow('No calendar was found there. Check the server address.');
    const failing = server((_m, path) => (path === '/x/' ? ms(r('/x/', '<c:calendar-home-set><d:href>/h/</d:href></c:calendar-home-set>')) : new Response('', { status: 500 })));
    await expect(new CalDavRemote({ username: 'ana', password: 'p' }, 'https://dav.example/x/', { fetch: failing.fetch }).discover()).rejects.toThrow("The calendar's server answered 500.");

    // Its events, read; what is not an event left out.
    const calendar = 'https://dav.example/cal/home/';
    const event = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:e1\r\nDTSTAMP:20261001T000000Z\r\nLAST-MODIFIED:20261002T080000Z\r\nDTSTART:20261014T100000Z\r\nDTEND:20261014T110000Z\r\nSUMMARY:Dentist\r\nX-ZOOM:https://zoom.example/1\r\nATTENDEE:mailto:rao@example.com\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT30M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
    let status = 207;
    const s = server((method, path) => {
      if (status !== 207) return new Response('', { status });
      if (method === 'REPORT' && path === '/cal/home/') return ms(r('/cal/home/', '<d:getetag>"c"</d:getetag>'), r('/cal/home/e1.ics', `<d:getetag>"1"</d:getetag><c:calendar-data>${event}</c:calendar-data>`), r('/cal/home/todo.ics', '<c:calendar-data>BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nEND:VTODO\r\nEND:VCALENDAR</c:calendar-data>'), r('/cal/home/junk.ics', '<c:calendar-data>junk</c:calendar-data>'));
      if (method === 'PUT') return new Response(null, { status: path.endsWith('old.ics') ? 412 : 201, headers: path.endsWith('old.ics') ? {} : { etag: '"2"' } });
      if (method === 'DELETE') return new Response(null, { status: 404 });
      return ms(r('/cal/home/', '<cs:getctag>ctag-7</cs:getctag>'));
    });
    const remote = new CalDavRemote({ username: 'ana', password: 'p' }, 'https://dav.example/', { fetch: s.fetch });
    expect([...(await remote.list(calendar)).keys()]).toEqual([`${calendar}e1.ics`, `${calendar}todo.ics`, `${calendar}junk.ics`]);
    expect(await remote.fetch(calendar, [])).toEqual([]);
    const [read] = await remote.fetch(calendar, [`${calendar}e1.ics`, `${calendar}todo.ics`, `${calendar}junk.ics`]);
    expect(read).toMatchObject({ href: `${calendar}e1.ics`, etag: '"1"', event: { title: 'Dentist' }, changedAt: new Date('2026-10-02T08:00:00Z') });
    expect(await remote.fingerprint(calendar)).toBe('ctag-7');
    await remote.remove(`${calendar}gone.ics`);

    // Written back: its own words, with the server's guests, other apps' properties and (unchanged here) reminders kept.
    const ours = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:e1\r\nDTSTAMP:20261003T000000Z\r\nDTSTART:20261014T100000Z\r\nDTEND:20261014T110000Z\r\nSUMMARY:Dentist moved\r\nATTENDEE:mailto:someone@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
    const written = await remote.put(calendar, { ics: ours, event: { ...read!.event, title: 'Dentist moved' } } as never, { href: `${calendar}e1.ics`, etag: '"1"', data: event });
    expect(written).toMatchObject({ href: `${calendar}e1.ics`, etag: '"2"' });
    const sent = (written as { data: string }).data;
    expect(sent).toContain('SUMMARY:Dentist moved');
    expect(sent).toContain('X-ZOOM:https://zoom.example/1');
    expect(sent).toContain('mailto:rao@example.com');
    expect(sent).not.toContain('someone@example.com');
    expect(sent).toContain('TRIGGER:-PT30M');
    expect(s.asked.at(-1)!.headers).toMatchObject({ 'if-match': '"1"', 'content-type': 'text/calendar; charset=utf-8' });
    // New: under a name of its own, only if none is there; one changed there meanwhile, a conflict.
    const made = await remote.put(calendar.slice(0, -1), { ics: ours, event: read!.event } as never);
    expect((made as { href: string }).href).toMatch(/^https:\/\/dav\.example\/cal\/home\/[0-9a-f-]{36}\.ics$/);
    expect(s.asked.at(-1)!.headers).toMatchObject({ 'if-none-match': '*' });
    expect(await remote.put(calendar, { ics: ours, event: read!.event } as never, { href: `${calendar}old.ics`, etag: null, data: null })).toBe('conflict');
    expect(s.asked.at(-1)!.headers['if-match']).toBeUndefined();

    // The server failing, said with its status.
    status = 503;
    await expect(remote.list(calendar)).rejects.toThrow("The calendar's server answered 503 when asked for its events.");
    await expect(remote.fetch(calendar, [`${calendar}e1.ics`])).rejects.toThrow("The calendar's server answered 503 when asked for events.");
    await expect(remote.put(calendar, { ics: ours, event: read!.event } as never)).rejects.toThrow("The calendar's server would not take the event (503).");
    await expect(remote.remove(`${calendar}e1.ics`)).rejects.toThrow("The calendar's server would not delete the event (503).");
    expect(await remote.fingerprint(calendar)).toBeUndefined();

    // Merging gives up on what cannot be read, or has no event, and keeps ours as it is; dates come from DTSTAMP without LAST-MODIFIED.
    expect(mergeIcs(ours, 'not a calendar', true)).toBe(ours);
    expect(mergeIcs(ours, 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n', true)).toBe(ours);
    expect(mergeIcs(ours, null, true)).toBe(ours);
    expect(changedAtOf(ours)).toEqual(new Date('2026-10-03T00:00:00Z'));
    expect(changedAtOf('BEGIN:VCALENDAR\r\nEND:VCALENDAR')).toBeUndefined();
    expect(changedAtOf('DTSTAMP:20261399T999999Z')).toBeUndefined();
  });
});

describe('changes written back lose nothing Dakiya does not keep', () => {
  it('keeps what a card holds beyond a contact, for a change to something else', async () => {
    const { cardFor } = await import('./contact-sync.js');
    const { parseVcards } = await import('./contacts.js');
    const original = [
      'BEGIN:VCARD', 'VERSION:3.0', 'UID:c1', 'FN:Dr Ana de la Cruz', 'N:de la Cruz;Ana;;Dr;', 'ORG:Acme;Research', 'EMAIL;TYPE=WORK:ana@example.com',
      'TEL;TYPE=CELL:+1 555 0100', 'ADR;TYPE=HOME:;;1 Main St;Leeds;;LS1;UK', 'ADR;TYPE=WORK:;;2 Mill Rd;York;;YO1;UK', 'BDAY:--0412',
      'PHOTO;VALUE=URI:https://pictures.example/ana.jpg', 'NOTE:' + 'long '.repeat(1200).trim(), 'END:VCARD', '',
    ].join('\r\n');
    const read = parseVcards(original, { withoutEmail: true })[0]!;
    const contact = { id: 'x', ...read, notes: read.notes!.slice(0, 4000).trim(), phone: '+1 555 0199' } as never;
    const card = cardFor(contact, 'c1', original).replace(/\r\n /g, '');
    expect(card).toContain('+1 555 0199');
    expect(card).not.toContain('0100');
    for (const line of original.split('\r\n').filter((l) => /^(FN|N|ORG|ADR|BDAY|PHOTO|NOTE)[;:]/.test(l))) expect(card).toContain(line);
    expect(card.match(/^NOTE/gm)).toHaveLength(1);
    // What was changed is replaced, all of it.
    const renamed = cardFor({ id: 'x', ...read, name: 'Ana Cruz', address: '3 New St' } as never, 'c1', original);
    expect(renamed).toContain('N:Cruz;Ana;;;');
    expect(renamed.match(/^ADR/gm)).toHaveLength(1);
    // A backslash before an n is not a new line.
    expect(parseVcards('BEGIN:VCARD\r\nFN:x\r\nEMAIL:a@b.co\r\nNOTE:C:\\\\new\\nline\r\nEND:VCARD')[0]!.notes).toBe('C:\\new\nline');
  });

  it("keeps an event's dates and long notes as the server has them, unless they were changed here", async () => {
    const { mergeIcs } = await import('./caldav.js');
    const long = 'a long note '.repeat(500).trim();
    const original = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:e1', 'DTSTAMP:20261001T000000Z', 'DTSTART:20261001T100000Z', 'DTEND:20261001T110000Z', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15', 'SUMMARY:Pay', `DESCRIPTION:${long}`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    const kept = parseCalendarFile(original)![0]!;
    const event = { ...kept, notes: kept.notes.slice(0, 4000), title: 'Pay day' };
    const ours = (start: string) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:e1', 'DTSTAMP:20261003T000000Z', `DTSTART:${start}`, 'DTEND:20261001T120000Z', 'RRULE:FREQ=MONTHLY', 'SUMMARY:Pay day', 'DESCRIPTION:cut', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    const titled = mergeIcs(ours('20261001T100000Z'), original, true, false, event).replace(/\r\n /g, '');
    expect(titled).toContain('SUMMARY:Pay day');
    expect(titled).toContain('BYMONTHDAY=1,15');
    expect(titled).toContain('DTEND:20261001T110000Z');
    expect(titled).toContain(long);
    expect(titled.match(/^RRULE/gm)).toHaveLength(1);
    const moved = mergeIcs(ours('20261001T110000Z'), original, true, false, { ...event, start: '2026-10-01T11:00:00.000Z' });
    expect(moved).toContain('DTSTART:20261001T110000Z');
    expect(moved).not.toContain('BYMONTHDAY');
  });

  it("sends Microsoft only what was changed, so a meeting's link in its text stays", async () => {
    const { MicrosoftCalendarRemote, fromGraph } = await import('./microsoft-calendar.js');
    const graph = { id: 'e1', '@odata.etag': 'W/"1"', subject: 'Plan', body: { contentType: 'text', content: 'Join: https://teams.example/1' }, isAllDay: false, start: { dateTime: '2026-10-14T10:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-10-14T11:00:00.0000000', timeZone: 'UTC' }, location: { displayName: 'Teams' } };
    const sent: Record<string, unknown>[] = [];
    const remote = new MicrosoftCalendarRemote(async () => 'token', (async (_url: string, init: { body: string }) => { sent.push(JSON.parse(init.body)); return Response.json(graph); }) as never);
    const original = { href: 'https://graph.example/e1', etag: 'W/"1"', data: JSON.stringify(graph) };
    const event = fromGraph(graph as never);
    await remote.put('https://graph.example/c', { ics: '', event: { ...event, title: 'Plans' }, timeZone: 'UTC' } as never, original);
    expect(sent[0]).toMatchObject({ subject: 'Plans' });
    for (const key of ['body', 'location', 'start', 'end', 'recurrence', 'isAllDay']) expect(sent[0]).not.toHaveProperty(key);
    await remote.put('https://graph.example/c', { ics: '', event: { ...event, notes: 'New', start: '2026-10-14T09:00:00.000Z' }, timeZone: 'UTC' } as never, original);
    expect(sent[1]).toHaveProperty('body');
    expect(sent[1]).toHaveProperty('end');
  });

  it('finds a date of a series moved far from its place, and none that is not in the series', () => {
    const start = new Date('2026-10-05T09:00:00Z');
    const series = { start, end: new Date('2026-10-05T10:00:00Z'), allDay: false, repeat: { freq: 'weekly' as const, interval: 1, count: 4 }, skipped: [] };
    const overrides = [{ original: '2026-10-12T09:00:00.000Z', start: '2026-12-01T09:00:00.000Z', end: '2026-12-01T10:00:00.000Z' }, { original: '2026-10-13T09:00:00.000Z', start: '2026-12-02T09:00:00.000Z', end: '2026-12-02T10:00:00.000Z' }];
    const found = (from: string, to: string) => occurrenceStarts({ ...series, overrides }, new Date(from), new Date(to), 'UTC').map((d) => d.toISOString());
    expect(found('2026-11-30T00:00:00Z', '2026-12-05T00:00:00Z')).toEqual(['2026-12-01T09:00:00.000Z']);
    expect(found('2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z')).toEqual(['2026-10-05T09:00:00.000Z', '2026-10-19T09:00:00.000Z', '2026-10-26T09:00:00.000Z']);
  });
});

describe('mail made to be slow or to mislead', () => {
  it('is read quickly', async () => {
    const started = Date.now();
    tidyPreview('<'.repeat(400_000));
    tidyPreview('<a '.repeat(100_000));
    mentionedIn('<a href="mailto:'.repeat(20_000));
    // A time zone that changes every second for ever.
    parseInvitation(['BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VTIMEZONE', 'TZID:Evil', 'BEGIN:STANDARD', 'DTSTART:16010101T000000', 'TZOFFSETFROM:+0000', 'TZOFFSETTO:+0000', 'RRULE:FREQ=SECONDLY', 'END:STANDARD', 'END:VTIMEZONE', 'BEGIN:VEVENT', 'UID:z', 'DTSTAMP:20261001T000000Z', 'DTSTART;TZID=Evil:20261001T100000', 'DTEND;TZID=Evil:20261001T110000', 'SUMMARY:x', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'));
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("does not let one message's time zone change another's times, and says which date of a series it is about", () => {
    const file = (zone: string, extra = '') => ['BEGIN:VCALENDAR', 'METHOD:REQUEST', zone, 'BEGIN:VEVENT', 'UID:z', extra, 'DTSTAMP:20261001T000000Z', 'DTSTART;TZID=America/New_York:20261001T090000', 'DTEND;TZID=America/New_York:20261001T100000', 'SUMMARY:x', 'ORGANIZER:mailto:o@example.com', 'END:VEVENT', 'END:VCALENDAR', ''].filter(Boolean).join('\r\n');
    const own = ['BEGIN:VTIMEZONE', 'TZID:America/New_York', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+1200', 'TZOFFSETTO:+1200', 'END:STANDARD', 'END:VTIMEZONE'].join('\r\n');
    expect(parseInvitation(file(own))!.start).toBe('2026-09-30T21:00:00.000Z');
    const plain = parseInvitation(file(''))!;
    expect(plain.start).toBe('2026-10-01T13:00:00.000Z');
    expect(plain.recurrenceId).toBeUndefined();
    expect(parseInvitation(file('', 'RECURRENCE-ID:20261001T130000Z'))!.recurrenceId).toBeTruthy();
  });
});
