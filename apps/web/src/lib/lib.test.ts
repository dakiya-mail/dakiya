// @vitest-environment jsdom
import type { Account, AttachmentInfo, EmailDetail, EmailDetailResponse, EmailListResponse, EmailSummary, Identity, Mailbox } from '@dakiya/shared';
import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { applyLocally, searchKept } from './offline';
import { customFolders, folderNames, moveTargets } from './folders';
import { isHousekeeping } from './folderPrefs';
import { afterEach, describe, expect, it } from 'vitest';
import { completeRecipient, mentionTyped, withMentioned, mentionsAttachment, swapCopies, withCopies, fillTemplate, templateValues, typedRecipient, forwardDraft, fromSaved, htmlForSending, htmlToText, newDraft, parseRecipients, replyDraft, textToHtml, toInput, uuid } from './compose';
import { emailDocument, invertHex, ownPictures, proxiedPicture, proxiedPictureSource, sanitizeEmailHtml, linkDeceives } from './sanitize';
import { dayLabel, describeDevice, linkify, longTime, shortTime, conversationSenders, snoozeChoices, storageText } from './format';
import { announceNewMail, describeNewMail, desktopSupported } from './notify';
import { allOccurrences, dueReminders, reminderLabel, reminderTime, reminderWhen, eventDays, eventsOn, fieldsOf, layoutDay, layoutRow, monthGrid, newFields, occurrences, repeatLabel, toInstants, toRepeat } from './calendar';
import { administratorPermissions, allows, allPermissions, completePermissions, covers, coversAdmin, isAdministrative, PERMISSION_AREAS } from '@dakiya/shared';
import { DEFAULT_PREFS, setPrefs } from './prefs';
import { LANGUAGES, readerLanguage } from './ai';
import { buildSearch, NO_FIELDS, readSearch } from './search';
import { colourName } from './colours';
import { ACCOUNT_COLORS, FOLDER_COLORS } from '@dakiya/shared';

describe('sanitizeEmailHtml', () => {
  const clean = (html: string, attachments: AttachmentInfo[] = []) => sanitizeEmailHtml(html, attachments);

  it("marks the mentions of the reader's own addresses, and nothing else", () => {
    const body = sanitizeEmailHtml(
      '<p><a href="mailto:Me@X.org" data-mention="">@Me</a> <a href="mailto:me@x.org">me@x.org</a> <a id="OWAAM1" href="mailto:me%40x.org">Maya</a> <a href="mailto:ana@x.org">@Ana</a></p>',
      [],
      { mentionsOf: ['me@x.org'] },
    ).body;
    expect([...body.matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map((m) => [m[1], m[0].includes('data-dk-me')])).toEqual([
      ['@Me', true],
      ['me@x.org', false],
      ['Maya', true],
      ['@Ana', false],
    ]);
    expect(sanitizeEmailHtml('<a href="mailto:me@x.org">@Me</a>', []).body).not.toContain('data-dk-me');
  });

  it('removes scripts, event handlers and script URLs', () => {
    const { body } = clean(
      '<p onclick="steal()">Hi</p><script>steal()</script><img src="x" onerror="steal()"><a href="javascript:steal()">go</a>',
    );
    expect(body).not.toMatch(/script|onclick|onerror|javascript:/i);
    expect(body).toContain('<p>Hi</p>');
  });

  it('removes forms, embedded frames and document-level tags', () => {
    const { body } = clean(
      '<form action="https://evil.example"><input name="password"><button>Sign in</button></form>' +
        '<iframe src="https://evil.example"></iframe><base href="https://evil.example/">' +
        '<link rel="stylesheet" href="https://evil.example/a.css"><meta http-equiv="refresh" content="0;url=https://evil.example">' +
        '<svg><a href="https://evil.example"><text>x</text></a></svg><p>kept</p>',
    );
    expect(body).not.toMatch(/<(form|input|button|iframe|base|link|meta|svg)\b/i);
    expect(body).toContain('<p>kept</p>');
  });

  it('opens links in a new tab without passing the opener or referrer', () => {
    const { body } = clean('<a href="https://example.com/page" target="_self">read</a>');
    expect(body).toContain('target="_blank"');
    expect(body).toContain('rel="noopener noreferrer nofollow"');
  });

  it('swaps inline image references for the embedded data and drops unknown ones', () => {
    const logo: AttachmentInfo = { index: 0, filename: 'logo.png', mimeType: 'image/png', size: 8, inline: true, contentId: 'logo1', dataUrl: 'data:image/png;base64,AAAA' };
    const { body, remoteImages } = clean('<img src="cid:logo1"><img src="cid:missing">', [logo]);
    expect(body).toContain('src="data:image/png;base64,AAAA"');
    expect(body).not.toContain('cid:');
    expect(remoteImages).toBe(0);
  });

  it('counts images that would load from the sender', () => {
    const { remoteImages } = clean('<img src="https://t.example/pixel.gif"><img src="//t.example/b.png"><img src="data:image/gif;base64,AA==">');
    expect(remoteImages).toBe(2);
  });

  it('drops srcset, which would bypass the image count', () => {
    expect(clean('<img src="data:image/gif;base64,AA==" srcset="https://t.example/p.gif 2x">').body).not.toContain('srcset');
  });

  it("drops pictures at Dakiya's own addresses, which the reader's browser would fetch signed in", () => {
    const { body } = clean('<img src="/api/auth/sessions"><img src="api/emails"><img src="../api/x"><img src="data:text/html;base64,PHA+"><img src="data:image/png;base64,AAAA">');
    expect(body).not.toMatch(/api\/|data:text/);
    expect(body).toContain('src="data:image/png;base64,AAAA"');
  });

  it('keeps links to anything but web, mail and phone addresses from working', () => {
    const { body } = clean('<a href="data:text/html,<script>alert(1)</script>">a</a><a href="vbscript:x">b</a><a href="mailto:a@b.example">c</a><a href="https://ok.example/">d</a>');
    expect(body).not.toMatch(/data:text|vbscript/i);
    expect(body).toContain('href="mailto:a@b.example"');
    expect(body).toContain('href="https://ok.example/"');
  });
});

describe('emailDocument', () => {
  it('lets pictures through Dakiya come from its picture proxy alone, not from its other addresses', () => {
    const doc = emailDocument('<p>x</p>', { allowImages: true, imageSource: proxiedPictureSource('https://mail.example'), darken: false, background: '#ffffff', text: '#111111' });
    expect(doc).toContain("img-src data: https://mail.example/api/image-proxy\"");
    expect(doc).not.toMatch(/img-src[^;"]*https:\/\/mail\.example[ ;"]/);
  });

  const policy = (doc: string) => /Content-Security-Policy" content="([^"]+)"/.exec(doc)?.[1];

  it('blocks every network load unless images are allowed', () => {
    const light = { darken: false, background: '#ffffff', text: '#111111' };
    const blocked = policy(emailDocument('<p>x</p>', { ...light, allowImages: false }));
    expect(blocked).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    const allowed = policy(emailDocument('<p>x</p>', { ...light, allowImages: true }));
    expect(allowed).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data: https: http:");
  });

  it('never lets the frame scroll vertically, even if the message asks to', () => {
    const doc = emailDocument('<style>html{overflow:scroll}</style><p>x</p>', { allowImages: false, darken: false, background: '#ffffff', text: '#111111' });
    expect(doc).toContain('html{overflow-x:auto!important;overflow-y:hidden!important}');
  });

  it('draws the message as sent on a light page', () => {
    const doc = emailDocument('<p>x</p>', { allowImages: false, darken: false, background: '#ffffff', text: '#1c1c1e' });
    expect(doc).toContain('html{background:#ffffff}');
    expect(doc).not.toContain('invert');
  });

  it('recolours for the dark theme by inverting, so the result lands on the theme colours', () => {
    const doc = emailDocument('<p>x</p>', { allowImages: false, darken: true, background: '#131314', text: '#ededee' });
    // The page is painted with the opposite colours, then everything is inverted.
    expect(doc).toContain('html{background:#ececeb;filter:invert(1) hue-rotate(180deg)}');
    expect(doc).toContain('body{color:#121211}');
    // Pictures are inverted a second time, which restores them.
    expect(doc).toContain('img,video{filter:invert(1) hue-rotate(180deg)}');
    expect(invertHex('#000000')).toBe('#ffffff');
    expect(invertHex('rgb(0 0 0)')).toBeUndefined();
  });
});

describe('parseRecipients', () => {
  it('splits on commas, semicolons and new lines', () => {
    expect(parseRecipients('a@example.com, b@example.com;c@example.com\n')).toEqual({
      addresses: ['a@example.com', 'b@example.com', 'c@example.com'],
    });
  });

  it('accepts a pasted name with the address in angle brackets', () => {
    expect(parseRecipients('Maya Chen <maya@example.com>')).toEqual({ addresses: ['maya@example.com'] });
  });

  it('reports the first entry that is not an address', () => {
    expect(parseRecipients('a@example.com, maya')).toEqual({ invalid: 'maya' });
    expect(parseRecipients('')).toEqual({ addresses: [] });
  });
});

describe('drafts', () => {
  const identities: Identity[] = [
    { id: 'i1', accountId: 'acct-1', address: 'me@one.example', displayName: 'Me', isDefault: true, signature: 'Me\nOne Ltd' },
    { id: 'i2', accountId: 'acct-2', address: 'me@two.example', displayName: 'Me', isDefault: true },
    { id: 'i3', accountId: 'acct-2', address: 'sales@two.example', displayName: 'Sales', isDefault: false },
  ];
  const email: EmailDetail = {
    id: 'e1', accountId: 'acct-2', mailboxId: 'm', threadId: 't',
    from: [{ name: 'Maya Chen', address: 'maya@example.com' }],
    to: [{ address: 'Sales@two.example' }], cc: [], bcc: [], replyTo: [],
    subject: 'Quote', preview: '', receivedAt: '2026-10-07T09:42:00.000Z',
    isUnread: false, isFlagged: false, hasAttachment: false, attachmentNames: [], isImportant: false, cautions: [], origin: {},
    text: 'First line\n> earlier quote', attachments: [],
  };

  it('starts a new message from the filtered account, with its signature', () => {
    expect(newDraft(identities)).toMatchObject({ identityId: 'i1', text: '\n\nMe\nOne Ltd' });
    expect(newDraft(identities, 'acct-2')).toMatchObject({ identityId: 'i2', text: '' });
    expect(newDraft([])).toMatchObject({ identityId: undefined });
  });

  it('replies from the address the message was sent to', () => {
    const draft = replyDraft(email, identities);
    expect(draft).toMatchObject({ identityId: 'i3', to: 'maya@example.com', subject: 'Re: Quote', inReplyTo: 'e1' });
    expect(draft.text).toContain('Maya Chen wrote:\n> First line\n>> earlier quote');
  });

  it('replies to everyone except the user\'s own addresses', () => {
    const wide = {
      ...email,
      to: [{ address: 'sales@two.example' }, { name: 'Dan', address: 'dan@example.com' }],
      cc: [{ address: 'ME@one.example' }, { address: 'maya@example.com' }, { address: 'Dan@example.com' }, { address: 'eve@example.com' }],
    };
    const draft = replyDraft(wide, identities, 'all');
    expect(draft).toMatchObject({ identityId: 'i3', to: 'maya@example.com', cc: 'dan@example.com, eve@example.com' });
    expect(replyDraft(wide, identities).cc).toBe('');
  });

  it('answers one\'s own message to whom it was sent, from the address it was sent from', () => {
    const own = {
      ...email,
      from: [{ name: 'Sales', address: 'sales@two.example' }],
      to: [{ name: 'Maya Chen', address: 'maya@example.com' }, { address: 'ME@two.example' }, { address: 'bo@example.com' }],
      cc: [{ address: 'eve@example.com' }, { address: 'maya@example.com' }],
    };
    expect(replyDraft(own, identities)).toMatchObject({ identityId: 'i3', to: 'maya@example.com, bo@example.com', cc: '' });
    expect(replyDraft(own, identities, 'all')).toMatchObject({ to: 'maya@example.com, bo@example.com', cc: 'eve@example.com' });
    // Written only to oneself, it goes back to oneself.
    expect(replyDraft({ ...own, to: [{ address: 'me@two.example' }], cc: [] }, identities).to).toBe('sales@two.example');
  });

  it('forwards with the original details and asks for its attachments', () => {
    const withFile = { ...email, attachments: [{ index: 0, filename: 'quote.pdf', mimeType: 'application/pdf', size: 10, inline: false }] };
    const draft = forwardDraft(withFile, identities);
    expect(draft).toMatchObject({ to: '', subject: 'Fwd: Quote', attachFrom: 'e1' });
    expect(draft.inReplyTo).toBeUndefined();
    expect(draft.text).toContain('---------- Forwarded message ----------\nFrom: Maya Chen <maya@example.com>');
    expect(draft.text).toContain('Subject: Quote\nTo: Sales@two.example\n\nFirst line');
    expect(forwardDraft(email, identities).attachFrom).toBeUndefined();
    expect(forwardDraft({ ...email, subject: 'FW: Quote' }, identities).subject).toBe('FW: Quote');
  });

  it('quotes readable text from an HTML-only message', () => {
    const html = '<html><head><style>p{color:red}</style></head><body><p>Hello&nbsp;there</p><div>Second<br>line</div><script>x()</script></body></html>';
    expect(htmlToText(html)).toBe('Hello there\nSecond\nline');
    const { text: _text, ...htmlOnly } = email;
    // A formatted original is kept as it was, apart from anything that could run or restyle the reply, and set beneath the editor.
    const reply = replyDraft({ ...htmlOnly, html: `${html}<p style="color:blue">Blue <img src="cid:x"><img src="https://pics.example/a.png"></p>` }, identities);
    expect(reply.quote).toContain('<p style="color:blue">Blue <img src="https://pics.example/a.png"></p>');
    expect(reply.quote).toContain('wrote:</p><blockquote');
    expect(reply.quote).not.toMatch(/<script|<style|cid:/);
    expect(reply.html).not.toContain('Hello');
    // What is saved and sent carries both, in the formatted and the plain version, and a saved draft opens with them apart again.
    const input = toInput(reply);
    expect(input.html).toContain('data-dakiya-quote');
    expect(input.text).toContain('Hello there\nSecond\nline');
    const reopened = fromSaved({ ...input, html: input.html!, id: reply.id, attachments: [], updatedAt: '2026-10-08T10:00:00.000Z' });
    expect(reopened.html).toBe(reply.html);
    expect(reopened.quote).toContain('Blue');
    expect(toInput(reopened).html).toBe(input.html);
    // A plain-text original is still quoted line by line in the editor.
    expect(replyDraft(email, identities).quote).toBeUndefined();
  });

  it('gives pictures shown through Dakiya while writing their own address back', () => {
    const own = 'https://pics.example/a.png?w=1&h="2"';
    const shown = proxiedPicture(own).replace(/&/g, '&amp;');
    expect(ownPictures(`<p>/api/image-proxy?url=x</p><img width="5" src="${shown}">`)).toBe('<p>/api/image-proxy?url=x</p><img width="5" src="https://pics.example/a.png?w=1&amp;h=&quot;2&quot;">');
    expect(ownPictures('<img src="/api/drafts/1/attachments/2">')).toBe('<img src="/api/drafts/1/attachments/2">');
  });

  it('gives each draft its own id and round-trips a saved one', () => {
    const a = newDraft(identities);
    const b = newDraft(identities);
    expect(a.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a.id).not.toBe(b.id);
    expect(a.saved).toBe(false);

    const saved = { id: uuid(), identityId: 'i2', to: 'a@example.com', cc: '', bcc: '', subject: 'S', text: 'T', inReplyTo: 'e1', attachments: [], updatedAt: '2026-10-07T10:00:00.000Z' };
    const reopened = fromSaved(saved);
    expect(reopened).toMatchObject({ id: saved.id, saved: true, inReplyTo: 'e1' });
    // A draft saved before formatting existed opens as plain paragraphs, and is saved with them from then on.
    expect(toInput(reopened)).toEqual({ identityId: 'i2', to: 'a@example.com', cc: '', bcc: '', subject: 'S', text: 'T', html: '<p>T</p>', inReplyTo: 'e1' });
  });

  it('uses Reply-To when the sender set one and does not stack "Re:"', () => {
    const draft = replyDraft({ ...email, subject: 'RE: Quote', replyTo: [{ address: 'desk@example.com' }], to: [] }, identities);
    expect(draft).toMatchObject({ identityId: 'i2', to: 'desk@example.com', subject: 'RE: Quote' });
  });
});

describe('dates and times', () => {
  // Fixed instants, shown in UTC so the results do not depend on where the tests run.
  const now = new Date('2026-10-07T15:00:00Z');
  const base = { ...DEFAULT_PREFS, timeZone: 'UTC', timeFormat: '24h' as const, dateFormat: 'dmy' as const };
  afterEach(() => setPrefs(DEFAULT_PREFS));

  it('shows a clock time for today and a date for anything older, in the chosen formats', () => {
    setPrefs(base);
    expect(shortTime('2026-10-07T09:05:00Z', now)).toBe('09:05');
    expect(shortTime('2026-10-05T09:05:00Z', now)).toBe('5 Oct');
    expect(shortTime('2025-12-25T09:05:00Z', now)).toBe('25 Dec 2025');

    setPrefs({ timeFormat: '12h', dateFormat: 'mdy' });
    expect(shortTime('2026-10-07T14:30:00Z', now)).toMatch(/^2:30\sPM$/);
    expect(shortTime('2026-10-05T09:05:00Z', now)).toBe('Oct 5');

    setPrefs({ dateFormat: 'iso' });
    expect(shortTime('2026-10-05T09:05:00Z', now)).toBe('2026-10-05');
  });

  it('can show how long ago for today in the list', () => {
    setPrefs({ ...base, relativeTimes: true });
    expect(shortTime('2026-10-07T14:59:50Z', now)).toBe('now');
    expect(shortTime('2026-10-07T14:48:00Z', now)).toBe('12 min ago');
    expect(shortTime('2026-10-07T12:00:00Z', now)).toBe('3 h ago');
    // Older mail still shows its date.
    expect(shortTime('2026-10-06T12:00:00Z', now)).toBe('6 Oct');
  });

  it('decides what "today" is in the chosen time zone', () => {
    // 23:30 UTC on the 6th is already the 7th in Tokyo, and still the 6th in New York.
    const late = '2026-10-06T23:30:00Z';
    const noon = new Date('2026-10-07T12:00:00Z');
    setPrefs({ ...base, timeZone: 'Asia/Tokyo' });
    expect(dayLabel(late, noon)).toBe('Today');
    expect(shortTime(late, noon)).toBe('08:30');
    setPrefs({ timeZone: 'America/New_York' });
    expect(dayLabel(late, noon)).toBe('Yesterday');
    expect(shortTime(late, noon)).toBe('6 Oct');
  });

  it('builds the open-message date from the weekday and how-long-ago settings', () => {
    setPrefs(base);
    expect(longTime('2026-10-07T12:00:00Z', now)).toBe('Wed 7 Oct, 12:00 (3 hours ago)');
    setPrefs({ showAgo: false });
    expect(longTime('2026-10-07T12:00:00Z', now)).toBe('Wed 7 Oct, 12:00');
    setPrefs({ showWeekday: false });
    expect(longTime('2026-10-07T12:00:00Z', now)).toBe('7 Oct, 12:00');
    setPrefs({ dateFormat: 'iso', showWeekday: true, showAgo: true });
    expect(longTime('2026-10-07T12:00:00Z', now)).toBe('Wed 2026-10-07, 12:00 (3 hours ago)');
    // Beyond a month, how long ago is left off.
    setPrefs({ dateFormat: 'dmy' });
    expect(longTime('2026-08-01T12:00:00Z', now)).toBe('Sat 1 Aug, 12:00');
  });
});

describe('new mail notices', () => {
  const event = (messages: { id: string; from: string; subject: string }[]) => ({ type: 'new_mail' as const, accountId: 'a', messages });
  afterEach(() => setPrefs(DEFAULT_PREFS));

  it('names the sender and subject of one message, and summarises several', () => {
    expect(describeNewMail(event([{ id: '1', from: 'Maya Chen', subject: 'Quote' }]))).toEqual({ title: 'New mail from Maya Chen', body: 'Quote' });
    expect(describeNewMail(event([{ id: '1', from: 'Maya', subject: '' }])).body).toBe('(no subject)');
    // With no sender, the app says so in its own words.
    expect(describeNewMail(event([{ id: '1', from: '', subject: 'Hi' }])).title).toBe('New mail from Unknown sender');
    const several = describeNewMail(event([
      { id: '1', from: 'Maya', subject: 'a' }, { id: '2', from: 'Dan', subject: 'b' }, { id: '3', from: 'Maya', subject: 'c' },
    ]));
    expect(several).toEqual({ title: '3 new messages', body: 'From Maya, Dan' });
    const many = describeNewMail(event(['A', 'B', 'C', 'D', 'E'].map((from, i) => ({ id: String(i), from, subject: 's' }))));
    expect(many.body).toBe('From A, B, C and 2 more');
  });

  it('shows the pop-up only when that setting is on', () => {
    const shown: string[] = [];
    announceNewMail(event([{ id: '1', from: 'Maya', subject: 'Quote' }]), (text) => shown.push(text));
    expect(shown).toEqual(['New mail from Maya: Quote']);
    setPrefs({ notifyToast: false });
    announceNewMail(event([{ id: '1', from: 'Maya', subject: 'Quote' }]), (text) => shown.push(text));
    expect(shown).toHaveLength(1);
  });

  it('knows desktop notifications are unavailable on a page that is not secure', () => {
    // The test page is not a secure context, like Dakiya opened over plain HTTP on a network address.
    expect(desktopSupported()).toBe(false);
  });
});

describe('formatted drafts', () => {
  const identities: Identity[] = [{ id: 'i1', accountId: 'acct-1', address: 'me@one.example', displayName: 'Me', isDefault: true, signature: 'Me\nOne & Co <ltd>' }];
  const email: EmailDetail = {
    id: 'e1', accountId: 'acct-1', mailboxId: 'm', threadId: 't',
    from: [{ name: 'Maya <Chen>', address: 'maya@example.com' }],
    to: [{ address: 'me@one.example' }], cc: [], bcc: [], replyTo: [],
    subject: 'Quote', preview: '', receivedAt: '2026-10-07T09:42:00.000Z',
    isUnread: false, isFlagged: false, hasAttachment: false, attachmentNames: [], isImportant: false, cautions: [], origin: {},
    text: 'First <b>line</b>\nsecond line\n\nNew paragraph', attachments: [],
  };

  it('turns plain text into paragraphs, escaping anything that looks like markup', () => {
    expect(textToHtml('one\ntwo\n\n\nthree & <four>')).toBe('<p>one<br>two</p><p>three &amp; &lt;four&gt;</p>');
    expect(textToHtml('  \n ')).toBe('');
  });

  it('starts a new message with an empty line above the signature', () => {
    expect(newDraft(identities).html).toBe('<p></p><div data-signature=""><p>Me<br>One &amp; Co &lt;ltd&gt;</p></div>');
    expect(newDraft([{ ...identities[0]!, signature: '' }]).html).toBe('');
  });

  it('quotes the original in a reply without letting its text become markup', () => {
    const { html } = replyDraft(email, identities);
    expect(html).toMatch(/^<p><\/p><div data-signature=""><p>Me<br>One &amp; Co &lt;ltd&gt;<\/p><\/div><p>On .*, Maya &lt;Chen&gt; wrote:<\/p><blockquote>/);
    expect(html).toContain('<blockquote><p>First &lt;b&gt;line&lt;/b&gt;<br>second line</p><p>New paragraph</p></blockquote>');
  });

  it('carries the original\'s details and text in a forward', () => {
    const { html } = forwardDraft(email, identities);
    expect(html).toContain('<p>---------- Forwarded message ----------<br>From: Maya &lt;Chen&gt; &lt;maya@example.com&gt;<br>');
    expect(html).toContain('<p>New paragraph</p>');
  });

  it('saves the formatting with the draft and reopens an older plain draft as paragraphs', () => {
    const saved = { id: uuid(), to: '', cc: '', bcc: '', subject: 'S', text: 'one\n\ntwo', attachments: [], updatedAt: '2026-10-07T10:00:00.000Z' };
    expect(fromSaved(saved).html).toBe('<p>one</p><p>two</p>');
    expect(fromSaved({ ...saved, html: '<p><strong>one</strong></p>' }).html).toBe('<p><strong>one</strong></p>');
    expect(toInput(fromSaved({ ...saved, html: '<p><strong>one</strong></p>' }))).toMatchObject({ text: 'one\n\ntwo', html: '<p><strong>one</strong></p>' });
    expect(toInput({ ...fromSaved(saved), html: '' })).not.toHaveProperty('html');
  });

  it('holds blank lines open when a message is sent', () => {
    expect(htmlForSending('<p>one</p><p></p><p>two</p>')).toBe('<p>one</p><p><br></p><p>two</p>');
  });
});

describe('recipient suggestions', () => {
  it('looks up only the address still being typed', () => {
    expect(typedRecipient('may')).toEqual({ term: 'may', others: new Set() });
    expect(typedRecipient('A@x.example, B@y.example;  ma ')).toEqual({ term: 'ma', others: new Set(['a@x.example', 'b@y.example']) });
    expect(typedRecipient('a@x.example, ').term).toBe('');
    expect(typedRecipient('').term).toBe('');
  });

  it('replaces what was typed with the chosen address and leaves room for the next', () => {
    expect(completeRecipient('may', 'maya@example.com')).toBe('maya@example.com, ');
    expect(completeRecipient('a@x.example,  ma', 'maya@example.com')).toBe('a@x.example, maya@example.com, ');
    expect(parseRecipients(completeRecipient('a@x.example; ma', 'maya@example.com'))).toEqual({ addresses: ['a@x.example', 'maya@example.com'] });
  });
  it('finds a name being mentioned with @, but not an address being written', () => {
    expect(mentionTyped('Hello @pri')).toBe('pri');
    expect(mentionTyped('@')).toBe('');
    expect(mentionTyped('ask (@Ana')).toBe('Ana');
    expect(mentionTyped('नमस्ते @प्रिया')).toBe('प्रिया');
    expect(mentionTyped("@o'brien")).toBe("o'brien");
    expect(mentionTyped('write to me@pri')).toBeUndefined();
    expect(mentionTyped('@pri ')).toBeUndefined();
    expect(mentionTyped('@priya sharma')).toBeUndefined();
    expect(mentionTyped('no at here')).toBeUndefined();
  });

  it('adds someone mentioned to To, unless they are already a recipient', () => {
    expect(withMentioned('', 'priya@example.org')).toBe('priya@example.org, ');
    expect(withMentioned('ana@example.com, ', 'priya@example.org')).toBe('ana@example.com, priya@example.org, ');
    expect(withMentioned('ana@example.com;', 'priya@example.org')).toBe('ana@example.com, priya@example.org, ');
    expect(withMentioned('ana@example.com, Priya <Priya@Example.org>', 'priya@example.org')).toBe('ana@example.com, Priya <Priya@Example.org>');
    expect(withMentioned('ana@example.com', 'priya@example.org', ['', 'priya@example.org'])).toBe('ana@example.com');
    expect(parseRecipients(withMentioned('ana@example.com', 'priya@example.org'))).toEqual({ addresses: ['ana@example.com', 'priya@example.org'] });
  });
});

describe('conversations and snooze', () => {
  it('names the people in a conversation in the room a row has', () => {
    expect(conversationSenders(['Maya Chen'])).toBe('Maya Chen');
    expect(conversationSenders(['Maya Chen', 'dan@example.com'])).toBe('Maya, dan');
    expect(conversationSenders(['Maya Chen', 'Dan Roe', 'Ana Li'])).toBe('Maya, Dan, Ana');
    expect(conversationSenders(['Maya Chen', 'Dan Roe', 'Ana Li', 'Bo Wu', 'Cy Day'])).toBe('Maya .. Bo, Cy');
  });

  it('offers snooze times that are all in the future, in order', () => {
    // A Wednesday afternoon, and a Saturday night.
    for (const now of [new Date(2026, 9, 7, 14, 30), new Date(2026, 9, 10, 23, 15)]) {
      const choices = snoozeChoices(now);
      expect(choices.every((c) => c.when.getTime() > now.getTime())).toBe(true);
      expect(new Set(choices.map((c) => c.label)).size).toBe(choices.length);
    }
    const wednesday = Object.fromEntries(snoozeChoices(new Date(2026, 9, 7, 14, 30)).map((c) => [c.label, c.when]));
    expect(wednesday['This evening']).toEqual(new Date(2026, 9, 7, 18, 0));
    expect(wednesday['Tomorrow morning']).toEqual(new Date(2026, 9, 8, 8, 0));
    expect(wednesday['This weekend']).toEqual(new Date(2026, 9, 10, 9, 0));
    expect(wednesday['Next week']).toEqual(new Date(2026, 9, 12, 8, 0));
    // Late at night there is no "this evening", and on a Saturday the weekend offered is the next one.
    const saturday = Object.fromEntries(snoozeChoices(new Date(2026, 9, 10, 23, 15)).map((c) => [c.label, c.when]));
    expect(saturday['This evening']).toBeUndefined();
    expect(saturday['This weekend']).toEqual(new Date(2026, 9, 17, 9, 0));
  });
});

describe('deceptive links', () => {
  it('flags link text that names one site while the link opens another', () => {
    expect(linkDeceives('www.mybank.com', 'https://evil.test/login')).toBe(true);
    expect(linkDeceives('https://mybank.com/account', 'http://mybank.com.evil.test/')).toBe(true);
    expect(linkDeceives('mybank.com', 'https://www.mybank.com/login')).toBe(false);
    expect(linkDeceives('mybank.com', 'https://secure.mybank.com/')).toBe(false);
    expect(linkDeceives('Click here', 'https://evil.test/')).toBe(false);
    expect(linkDeceives('Read more at our site.', 'https://evil.test/')).toBe(false);
    expect(linkDeceives('maya@mybank.com', 'mailto:maya@mybank.com')).toBe(false);
  });

  it('counts them and shows every link\'s real destination on hover', () => {
    const safe = sanitizeEmailHtml('<a href="https://evil.test/x">www.mybank.com</a> <a href="https://ok.test/">ok.test</a>', []);
    expect(safe.deceptiveLinks).toBe(1);
    expect(safe.body).toContain('title="https://evil.test/x"');
  });
});

describe('calendar', () => {
  const event = (start: string, end: string, allDay = false) => ({ id: 'e', calendarId: 'c', title: 'T', start, end, allDay, location: '', notes: '' });
  const local = (d: number, h = 0, m = 0) => new Date(2026, 9, d, h, m);

  it('lays a month out as six weeks from a Monday', () => {
    const grid = monthGrid(2026, 9);
    expect(grid).toHaveLength(42);
    // 1 October 2026 is a Thursday, so the grid opens on Monday 28 September.
    expect([grid[0]!.getMonth(), grid[0]!.getDate(), grid[0]!.getDay()]).toEqual([8, 28, 1]);
    expect(grid[3]!.getDate()).toBe(1);
    expect(grid.every((day, i) => i === 0 || Math.round((day.getTime() - grid[i - 1]!.getTime()) / 3_600_000) >= 23)).toBe(true);
  });

  it('puts an event on every day it touches, and no others', () => {
    const meeting = event(local(8, 14).toISOString(), local(8, 15).toISOString());
    expect(eventsOn([meeting], local(8))).toHaveLength(1);
    expect(eventsOn([meeting], local(9))).toHaveLength(0);
    // Ending exactly at midnight does not spill into the next day; running past it does.
    expect(eventsOn([event(local(8, 22).toISOString(), local(9, 0).toISOString())], local(9))).toHaveLength(0);
    expect(eventsOn([event(local(8, 22).toISOString(), local(9, 1).toISOString())], local(9))).toHaveLength(1);
    // An all-day event is whole days in UTC, with its end the day after the last.
    const holiday = event('2026-10-10T00:00:00.000Z', '2026-10-13T00:00:00.000Z', true);
    expect([9, 10, 11, 12, 13].map((d) => eventsOn([holiday], local(d)).length)).toEqual([0, 1, 1, 1, 0]);
    expect(eventDays(holiday).last - eventDays(holiday).first).toBe(2);
  });

  it('round-trips an event through its form', () => {
    const meeting = event(local(8, 14, 30).toISOString(), local(8, 15, 45).toISOString());
    expect(fieldsOf(meeting)).toMatchObject({ startDate: '2026-10-08', startTime: '14:30', endDate: '2026-10-08', endTime: '15:45', allDay: false });
    expect(toInstants(fieldsOf(meeting))).toEqual({ start: meeting.start, end: meeting.end });
    const holiday = event('2026-10-10T00:00:00.000Z', '2026-10-13T00:00:00.000Z', true);
    expect(fieldsOf(holiday)).toMatchObject({ startDate: '2026-10-10', endDate: '2026-10-12', allDay: true });
    expect(toInstants(fieldsOf(holiday))).toEqual({ start: holiday.start, end: holiday.end });
  });

  it('refuses an event that ends before it starts, and starts a new one sensibly', () => {
    expect(toInstants({ ...fieldsOf(event(local(8, 14).toISOString(), local(8, 15).toISOString())), endTime: '13:00' })).toEqual({ problem: 'The event ends before it starts.' });
    expect(toInstants({ ...newFields(local(8), 'c'), allDay: true, endDate: '2026-10-07' })).toEqual({ problem: 'The last day is before the first.' });
    expect(newFields(local(8), 'c', local(3, 10))).toMatchObject({ startDate: '2026-10-08', startTime: '09:00', endTime: '10:00' });
    expect(newFields(local(8), 'c', local(8, 10, 20))).toMatchObject({ startTime: '11:00', endTime: '12:00' });
    expect('problem' in toInstants(newFields(local(8), 'c', local(8, 23, 30)))).toBe(false);
  });
});

describe('repeating events', () => {
  const local = (m: number, d: number, h = 0, min = 0) => new Date(2026, m, d, h, min);
  const make = (start: Date, end: Date, repeat?: object, extra: object = {}) =>
    ({ id: 'e', calendarId: 'c', title: 'T', start: start.toISOString(), end: end.toISOString(), allDay: false, location: '', notes: '', ...(repeat ? { repeat } : {}), ...extra }) as Parameters<typeof occurrences>[0];
  const allDay = (startIso: string, days: number, repeat?: object, extra: object = {}) =>
    ({ id: 'a', calendarId: 'c', title: 'A', start: startIso, end: new Date(new Date(startIso).getTime() + days * 86_400_000).toISOString(), allDay: true, location: '', notes: '', ...(repeat ? { repeat } : {}), ...extra }) as Parameters<typeof occurrences>[0];
  const dates = (list: ReturnType<typeof occurrences>) => list.map((o) => `${o.start.getMonth() + 1}/${o.start.getDate()} ${o.start.getHours()}:${String(o.start.getMinutes()).padStart(2, '0')}`);

  it('shows an event that does not repeat once, only when the span reaches it', () => {
    const once = make(local(9, 8, 14), local(9, 8, 15));
    expect(occurrences(once, local(9, 1), local(10, 1))).toHaveLength(1);
    expect(occurrences(once, local(9, 9), local(10, 1))).toHaveLength(0);
  });

  it('repeats weekly at the same time on the clock, across a change of the clocks', () => {
    // Every Monday at 9:00, from 19 October; clocks in many places change on 25 October or 1 November.
    const weekly = make(local(9, 19, 9), local(9, 19, 10), { freq: 'weekly', interval: 1 });
    expect(dates(occurrences(weekly, local(9, 1), local(10, 15)))).toEqual(['10/19 9:00', '10/26 9:00', '11/2 9:00', '11/9 9:00']);
    const fortnightly = make(local(9, 19, 9), local(9, 19, 10), { freq: 'weekly', interval: 2 });
    expect(dates(occurrences(fortnightly, local(9, 1), local(10, 20)))).toEqual(['10/19 9:00', '11/2 9:00', '11/16 9:00']);
  });

  it('repeats on several days of the week, and every other week on them', () => {
    // Monday 19 October 2026, repeating Monday, Wednesday and Friday.
    const mwf = make(local(9, 19, 9), local(9, 19, 10), { freq: 'weekly', interval: 1, weekdays: [1, 3, 5] });
    expect(dates(occurrences(mwf, local(9, 19), local(9, 31)))).toEqual(['10/19 9:00', '10/21 9:00', '10/23 9:00', '10/26 9:00', '10/28 9:00', '10/30 9:00']);
    const alternate = make(local(9, 20, 9), local(9, 20, 10), { freq: 'weekly', interval: 2, weekdays: [2, 4] });
    expect(dates(occurrences(alternate, local(9, 19), local(10, 8)))).toEqual(['10/20 9:00', '10/22 9:00', '11/3 9:00', '11/5 9:00']);
    // Six times in all, counted across the days.
    const six = make(local(9, 19, 9), local(9, 19, 10), { freq: 'weekly', interval: 1, weekdays: [1, 3, 5], count: 4 });
    expect(dates(occurrences(six, local(9, 1), local(11, 30)))).toEqual(['10/19 9:00', '10/21 9:00', '10/23 9:00', '10/26 9:00']);
  });

  it("repeats on a weekday's place in the month: the second Tuesday, the last Friday", () => {
    // 13 October 2026 is the second Tuesday of October.
    const second = make(local(9, 13, 18), local(9, 13, 19), { freq: 'monthly', interval: 1, weekOfMonth: 2 });
    expect(dates(occurrences(second, local(9, 1), local(12, 31)))).toEqual(['10/13 18:00', '11/10 18:00', '12/8 18:00', '1/12 18:00']);
    // 30 October 2026 is the last Friday of October.
    const last = make(local(9, 30, 16), local(9, 30, 17), { freq: 'monthly', interval: 1, weekOfMonth: -1 });
    expect(dates(occurrences(last, local(9, 1), local(12, 31)))).toEqual(['10/30 16:00', '11/27 16:00', '12/25 16:00', '1/29 16:00']);
  });

  it('shows a date changed by itself in place of the one it replaces', () => {
    const weekly = make(local(9, 19, 9), local(9, 19, 10), { freq: 'weekly', interval: 1 }, {
      overrides: [{ original: local(9, 26, 9).toISOString(), start: local(9, 27, 14).toISOString(), end: local(9, 27, 15).toISOString(), title: 'Moved' }],
    });
    const found = occurrences(weekly, local(9, 19), local(10, 3));
    expect(dates(found)).toEqual(['10/19 9:00', '10/27 14:00', '11/2 9:00']);
    expect(found[1]).toMatchObject({ original: local(9, 26, 9), event: { title: 'Moved' }, source: { title: 'T' } });
  });

  it('repeats monthly on the same date, skipping months too short to have it', () => {
    const rent = allDay('2026-10-01T00:00:00.000Z', 1, { freq: 'monthly', interval: 1 });
    expect(occurrences(rent, new Date('2026-09-30T00:00:00Z'), new Date('2027-01-02T00:00:00Z')).map((o) => o.start.toISOString().slice(0, 10))).toEqual(['2026-10-01', '2026-11-01', '2026-12-01', '2027-01-01']);
    const lastDay = allDay('2026-10-31T00:00:00.000Z', 1, { freq: 'monthly', interval: 1 });
    expect(occurrences(lastDay, new Date('2026-10-01T00:00:00Z'), new Date('2027-02-01T00:00:00Z')).map((o) => o.start.toISOString().slice(0, 10))).toEqual(['2026-10-31', '2026-12-31', '2027-01-31']);
  });

  it('stops at its end date or after its number of times, and leaves out dates removed by hand', () => {
    const until = make(local(9, 5, 8), local(9, 5, 9), { freq: 'daily', interval: 1, until: local(9, 7, 23, 59).toISOString() });
    expect(dates(occurrences(until, local(9, 1), local(10, 1)))).toEqual(['10/5 8:00', '10/6 8:00', '10/7 8:00']);
    const counted = make(local(9, 5, 8), local(9, 5, 9), { freq: 'daily', interval: 2, count: 3 });
    expect(dates(occurrences(counted, local(9, 1), local(10, 1)))).toEqual(['10/5 8:00', '10/7 8:00', '10/9 8:00']);
    // A removed date still counts as one of the times.
    const skipped = make(local(9, 5, 8), local(9, 5, 9), { freq: 'daily', interval: 2, count: 3 }, { skipped: [local(9, 7, 8).toISOString()] });
    expect(dates(occurrences(skipped, local(9, 1), local(10, 1)))).toEqual(['10/5 8:00', '10/9 8:00']);
  });

  it('finds the right dates of a daily event that began years ago, and repeats yearly', () => {
    const old = make(new Date(2015, 0, 1, 7), new Date(2015, 0, 1, 7, 30), { freq: 'daily', interval: 1 });
    expect(dates(occurrences(old, local(9, 8), local(9, 10)))).toEqual(['10/8 7:00', '10/9 7:00']);
    const everyThird = make(new Date(2020, 0, 1, 7), new Date(2020, 0, 1, 8), { freq: 'daily', interval: 3 });
    const found = occurrences(everyThird, local(9, 1), local(9, 15));
    expect(found.length).toBeGreaterThan(3);
    expect(found.every((o) => Math.round((o.start.getTime() - new Date(2020, 0, 1, 7).getTime()) / 86_400_000) % 3 === 0)).toBe(true);
    const birthday = allDay('2020-10-12T00:00:00.000Z', 1, { freq: 'yearly', interval: 1 });
    expect(occurrences(birthday, new Date('2026-10-01T00:00:00Z'), new Date('2026-11-01T00:00:00Z')).map((o) => o.start.toISOString().slice(0, 10))).toEqual(['2026-10-12']);
  });

  it('turns the form\'s choice into a pattern, keeping one it cannot show', () => {
    const fields = { ...newFields(local(9, 8), 'c', local(9, 1)), repeat: 'biweekly' as const };
    expect(toRepeat(fields)).toEqual({ freq: 'weekly', interval: 2 });
    expect(toRepeat({ ...fields, repeat: 'none' })).toBeUndefined();
    expect(toRepeat({ ...fields, repeat: 'monthly', until: '2026-12-31', allDay: true })).toEqual({ freq: 'monthly', interval: 1, until: '2026-12-31T00:00:00.000Z' });
    const odd = { freq: 'daily' as const, interval: 3, count: 10 };
    expect(fieldsOf(make(local(9, 8, 9), local(9, 8, 10), odd)).repeat).toBe('keep');
    expect(toRepeat({ ...fields, repeat: 'keep' }, odd)).toEqual(odd);
    expect(toRepeat({ ...fields, repeat: 'weekly' }, odd)).toEqual({ freq: 'weekly', interval: 1 });
    expect(repeatLabel(odd)).toBe('Every 3 days, 10 times');
    expect(repeatLabel({ freq: 'monthly', interval: 1 })).toBe('Every month');
  });
});

describe('calendar layout', () => {
  const local = (d: number, h = 0, min = 0) => new Date(2026, 9, d, h, min);
  let id = 0;
  const timed = (start: Date, end: Date, title = 'T') => ({ id: `t${(id += 1)}`, calendarId: 'c', title, start: start.toISOString(), end: end.toISOString(), allDay: false, location: '', notes: '' });
  const days = (first: number, count: number, title = 'A') => ({ id: `a${(id += 1)}`, calendarId: 'c', title, start: new Date(Date.UTC(2026, 9, first)).toISOString(), end: new Date(Date.UTC(2026, 9, first + count)).toISOString(), allDay: true, location: '', notes: '' });
  const week = local(5); // Monday 5 October 2026
  const span = (events: Parameters<typeof allOccurrences>[0]) => allOccurrences(events, local(1), local(31));

  it('lays a week out without overlaps, bars first, and cuts a bar at the week\'s edge', () => {
    const row = layoutRow(span([days(6, 2, 'two days'), days(7, 1, 'one day'), timed(local(7, 9), local(7, 10), 'meeting'), days(10, 4, 'over the weekend')]), week);
    const byTitle = Object.fromEntries(row.map((s) => [s.occurrence.event.title, s]));
    expect(byTitle['two days']).toMatchObject({ column: 1, span: 2, lane: 0, fromBefore: false, toAfter: false });
    expect(byTitle['one day']).toMatchObject({ column: 2, span: 1, lane: 1 });
    expect(byTitle['meeting']).toMatchObject({ column: 2, span: 1, lane: 2 });
    // Saturday to Tuesday: only Saturday and Sunday are in this week.
    expect(byTitle['over the weekend']).toMatchObject({ column: 5, span: 2, lane: 0, toAfter: true });
    const next = layoutRow(span([days(10, 4, 'over the weekend')]), local(12));
    expect(next[0]).toMatchObject({ column: 0, span: 2, fromBefore: true, toAfter: false });
    // Nothing shares a cell on the same line.
    const cells = row.flatMap((s) => Array.from({ length: s.span }, (_, i) => `${s.lane}:${s.column + i}`));
    expect(new Set(cells).size).toBe(cells.length);
  });

  it('puts a day\'s overlapping events side by side and leaves others full width', () => {
    const blocks = layoutDay(span([timed(local(8, 9), local(8, 10), 'a'), timed(local(8, 9, 30), local(8, 11), 'b'), timed(local(8, 13), local(8, 14), 'c'), days(8, 1, 'all day'), timed(local(9, 9), local(9, 10), 'tomorrow')]), local(8));
    const byTitle = Object.fromEntries(blocks.map((b) => [b.occurrence.event.title, b]));
    expect(Object.keys(byTitle).sort()).toEqual(['a', 'b', 'c']);
    expect(byTitle['a']).toMatchObject({ top: 540, height: 60, column: 0, columns: 2 });
    expect(byTitle['b']).toMatchObject({ top: 570, height: 90, column: 1, columns: 2 });
    expect(byTitle['c']).toMatchObject({ top: 780, column: 0, columns: 1 });
  });

  it('gives a very short event enough room to be read', () => {
    const [block] = layoutDay(span([timed(local(8, 9), local(8, 9, 5))]), local(8));
    expect(block!.height).toBe(24);
  });
});

describe('event reminders', () => {
  const local = (d: number, h = 0, min = 0) => new Date(2026, 9, d, h, min);
  const timed = (start: Date, minutes: number | undefined, extra: object = {}) =>
    ({ id: 't', calendarId: 'c', title: 'Meeting', start: start.toISOString(), end: new Date(start.getTime() + 3_600_000).toISOString(), allDay: false, location: '', notes: '', ...(minutes === undefined ? {} : { reminderMinutes: minutes }), ...extra }) as Parameters<typeof dueReminders>[0][number];
  const allDay = (day: number, minutes: number, extra: object = {}) =>
    ({ id: 'a', calendarId: 'c', title: 'Rent', start: new Date(Date.UTC(2026, 9, day)).toISOString(), end: new Date(Date.UTC(2026, 9, day + 1)).toISOString(), allDay: true, location: '', notes: '', reminderMinutes: minutes, ...extra }) as Parameters<typeof dueReminders>[0][number];
  const none = new Set<string>();

  it('comes due at its time, not before, and only once', () => {
    const meeting = timed(local(8, 14), 30);
    expect(dueReminders([meeting], local(8, 13, 29), none)).toEqual([]);
    const due = dueReminders([meeting], local(8, 13, 30), none);
    expect(due).toHaveLength(1);
    expect(due[0]!.at).toEqual(local(8, 13, 30));
    expect(dueReminders([meeting], local(8, 13, 31), new Set([due[0]!.key]))).toEqual([]);
    expect(dueReminders([timed(local(8, 14), undefined)], local(8, 13, 45), none)).toEqual([]);
  });

  it('is still shown when Dakiya was opened a little late, but not once the event is over', () => {
    const meeting = timed(local(8, 14), 30);
    expect(dueReminders([meeting], local(8, 14, 20), none)).toHaveLength(1);
    expect(dueReminders([meeting], local(8, 15, 1), none)).toEqual([]);
    // A day-before reminder that came due overnight is shown in the morning; one from two days ago is not.
    const dayBefore = timed(local(9, 14), 1440);
    expect(dueReminders([dayBefore], local(8, 23), none)).toHaveLength(1);
    expect(dueReminders([dayBefore], local(9, 3), none)).toEqual([]);
  });

  it('times an all-day reminder from the start of the day here', () => {
    // Rent on the 1st of each month, reminded the day before at 9:00.
    const rent = allDay(1, 900, { repeat: { freq: 'monthly', interval: 1 } });
    const [november] = allOccurrences([rent], local(20), new Date(2026, 10, 5));
    expect(reminderTime(november!)).toEqual(new Date(2026, 9, 31, 9, 0));
    expect(dueReminders([rent], new Date(2026, 9, 31, 8, 59), none)).toEqual([]);
    const due = dueReminders([rent], new Date(2026, 9, 31, 9, 0), none);
    expect(due).toHaveLength(1);
    expect(reminderWhen(due[0]!.occurrence, new Date(2026, 9, 31, 9, 0))).toBe('tomorrow');
    // "On the day at 9:00" is a negative number of minutes before midnight.
    expect(reminderTime(allOccurrences([allDay(7, -540)], local(1), local(31))[0]!)).toEqual(local(7, 9));
    // Each date of a repeating event is reminded separately.
    expect(dueReminders([rent], new Date(2026, 10, 30, 9, 0), new Set([due[0]!.key]))).toHaveLength(1);
  });

  it('says when the event is in plain words', () => {
    const [soon] = allOccurrences([timed(local(8, 14), 10)], local(1), local(31));
    expect(reminderWhen(soon!, local(8, 13, 50))).toBe('in 10 minutes');
    expect(reminderWhen(soon!, local(8, 14, 5))).toMatch(/^started at /);
    expect(reminderWhen(soon!, local(7, 9))).toMatch(/^tomorrow at /);
    expect(reminderLabel(900, true)).toBe('The day before, at 9:00');
    expect(reminderLabel(30, false)).toBe('30 minutes before');
    expect(reminderLabel(45, false)).toBe('45 minutes before');
    expect(reminderLabel(4320, false)).toBe('3 days before');
  });
});

describe('permissions', () => {
  it('counts each level as including the ones below it', () => {
    const p = { ...allPermissions('none'), mail: 'view' as const, calendar: 'edit' as const };
    expect(allows(p, 'mail', 'view')).toBe(true);
    expect(allows(p, 'mail', 'edit')).toBe(false);
    expect(allows(p, 'calendar', 'view')).toBe(true);
    expect(allows(p, 'contacts', 'view')).toBe(false);
    expect(allows(p, 'contacts', 'none')).toBe(true);
  });

  it('knows when one set of permissions reaches as far as another', () => {
    const all = allPermissions('edit');
    const reader = { ...allPermissions('none'), mail: 'view' as const };
    expect(covers(all, reader)).toBe(true);
    expect(covers(reader, all)).toBe(false);
    expect(covers(reader, reader)).toBe(true);
    // More in one area does not make up for less in another.
    expect(covers({ ...reader, calendar: 'edit' }, { ...reader, mail: 'edit' })).toBe(false);
  });

  it('fills in what a stored role is missing with the least each area offers', () => {
    const made = completePermissions({ mail: 'edit', import: 'view', calendar: 'nonsense' });
    expect(made.mail).toBe('edit');
    // Importing has no "view"; folders and accounts have no "none".
    expect(made.import).toBe('none');
    expect(made.calendar).toBe('none');
    expect(made.folders).toBe('view');
    expect(made.accounts).toBe('view');
    expect(Object.keys(made).sort()).toEqual(PERMISSION_AREAS.map((a) => a.id).sort());
    expect(completePermissions(null).users).toBe('none');
  });
});

describe('roles that run Dakiya', () => {
  it('gives the administrator everything about running Dakiya and nothing of mail', () => {
    const p = administratorPermissions();
    expect(p).toMatchObject({ users: 'edit', user_email: 'edit', groups: 'edit', roles: 'edit', mailboxes: 'edit', org_calendars: 'edit', org_contacts: 'edit', audit: 'view', mail: 'none', contacts: 'none', calendar: 'none', templates: 'none', import: 'none' });
    // Areas with no "none" sit at the least they offer.
    expect(p).toMatchObject({ accounts: 'view', folders: 'view' });
    expect(isAdministrative(p)).toBe(true);
    expect(isAdministrative({ ...allPermissions('edit'), users: 'none', user_email: 'none', groups: 'none', roles: 'none', mailboxes: 'none', org_calendars: 'none', org_contacts: 'none', audit: 'none' })).toBe(false);
    expect(isAdministrative({ ...allPermissions('none'), audit: 'view' })).toBe(true);
  });

  it('limits handing out only where the running of Dakiya is concerned', () => {
    const helpdesk = { ...allPermissions('none'), users: 'edit' as const };
    const staff = { ...allPermissions('none'), mail: 'edit' as const, calendar: 'edit' as const };
    // A help desk with no mail of its own may still give out a role that has mail.
    expect(coversAdmin(helpdesk, staff)).toBe(true);
    expect(coversAdmin(helpdesk, { ...helpdesk, mailboxes: 'view' })).toBe(false);
    expect(coversAdmin(helpdesk, administratorPermissions())).toBe(false);
    expect(coversAdmin(administratorPermissions(), helpdesk)).toBe(true);
  });
});

describe('search fields', () => {
  it('writes the fields as search text and reads them back', () => {
    const fields = { ...NO_FIELDS, words: 'invoice', from: 'maya chen', subject: 'quote', since: '2026-10-01', until: '2026-10-07', attachment: true, unread: true };
    const text = buildSearch(fields);
    // "Until the 7th" includes the 7th, so the text stops before the 8th.
    expect(text).toBe('invoice from:"maya chen" subject:quote after:2026-10-01 before:2026-10-08 has:attachment is:unread');
    expect(readSearch(text)).toEqual(fields);
  });

  it('reads text typed by hand, keeping what it does not recognise as words', () => {
    expect(readSearch('label:x before:2026/3/1 is:starred hello')).toEqual({ ...NO_FIELDS, words: 'hello', tag: 'x', until: '2026-02-28', flagged: true });
    expect(buildSearch({ ...NO_FIELDS, tag: 'To Do' })).toBe('tag:"To Do"');
    expect(buildSearch(NO_FIELDS)).toBe('');
    expect(buildSearch({ ...NO_FIELDS, mentioned: true, from: 'ana' })).toBe('from:ana is:mentioned');
    expect(readSearch('is:mentioned figures')).toEqual({ ...NO_FIELDS, words: 'figures', mentioned: true });
  });
});

describe('links in plain text', () => {
  it('finds web and email addresses and leaves the punctuation around them alone', () => {
    expect(linkify('See https://example.com/a?b=1. Or www.two.example (and (https://x.example/y(1))), mail me@one.example!')).toEqual([
      { text: 'See ' },
      { text: 'https://example.com/a?b=1', href: 'https://example.com/a?b=1' },
      { text: '. Or ' },
      { text: 'www.two.example', href: 'https://www.two.example' },
      { text: ' (and (' },
      { text: 'https://x.example/y(1)', href: 'https://x.example/y(1)' },
      { text: ')), mail ' },
      { text: 'me@one.example', href: 'mailto:me@one.example' },
      { text: '!' },
    ]);
    // Nothing else is ever a link, whatever it claims to be.
    expect(linkify('javascript:alert(1) file:///etc and plain words')).toEqual([{ text: 'javascript:alert(1) file:///etc and plain words' }]);
  });
});

describe('describeDevice', () => {
  it('names the browser and system a sign-in came from', () => {
    expect(describeDevice('Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0')).toBe('Firefox on Linux');
    expect(describeDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36 Edg/129.0')).toBe('Edge on Windows');
    expect(describeDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iOS');
    expect(describeDevice('Dakiya-Android (Pixel 8)')).toBe('Dakiya app on Pixel 8');
    expect(describeDevice('Dakiya-Android')).toBe('Dakiya app on Android');
    expect(describeDevice('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36')).toBe('Chrome on Android');
    expect(describeDevice('')).toBe('Unknown browser');
  });
});

describe('htmlForSending', () => {
  it('writes the look of tables and resized pictures on the elements, for mail apps that ignore style sheets', () => {
    const sent = htmlForSending('<table><tbody><tr><td><p>A</p></td></tr></tbody></table><p></p><img src="x.png" width="120" height="80">');
    expect(sent).toContain('<table style="border-collapse:collapse');
    expect(sent).toContain('<td style="border:1px solid #c8c8c8');
    expect(sent).toContain('<p style="margin:0">A</p>');
    expect(sent).toContain('<p><br></p>');
    expect(sent).toMatch(/<img[^>]*style="max-width:100%;height:auto"/);
    expect(htmlForSending('<p>plain</p><p></p>')).toBe('<p>plain</p><p><br></p>');
  });
});

describe('template fields', () => {
  const contacts = [{ name: 'Maya Chen', email: 'maya@example.com', company: 'Chen & Co' }];
  const today = new Date(2026, 9, 9);

  it('fills them from the To line, the contacts, the sender and the date', () => {
    const values = templateValues('maya@example.com, b@example.com', { name: 'Sam Lee' }, contacts, today);
    expect(values).toMatchObject({ 'first name': 'Maya', name: 'Maya Chen', email: 'maya@example.com', company: 'Chen & Co', 'my name': 'Sam Lee', 'my first name': 'Sam' });
    expect(fillTemplate('<p>Hi {First Name}, from {my first name} at {company}</p>', values, true)).toBe('<p>Hi Maya, from Sam at Chen &amp; Co</p>');
    // A name typed on the line wins over the contact's.
    expect(templateValues('"Mo" <maya@example.com>', undefined, contacts, today)['first name']).toBe('Mo');
  });

  it('leaves a field it cannot fill as written, to be filled by hand', () => {
    const values = templateValues('', undefined, contacts, today);
    expect(fillTemplate('Dear {first name}, {unknown} on {date}', values, false)).toBe(`Dear {first name}, {unknown} on ${today.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}`);
  });
});

describe('pictures through Dakiya', () => {
  it('sends web pictures through the proxy when asked, and leaves embedded ones alone', () => {
    const html = '<img src="https://track.example/p.gif?u=1"><img src="//cdn.example/logo.png"><img src="data:image/png;base64,AAAA">';
    const proxied = sanitizeEmailHtml(html, [], { proxyImages: true }).body;
    expect(proxied).toContain(`src="/api/image-proxy?url=${encodeURIComponent('https://track.example/p.gif?u=1').replace(/&/g, '&amp;')}"`);
    expect(proxied).toContain(`src="/api/image-proxy?url=${encodeURIComponent('https://cdn.example/logo.png')}"`);
    expect(proxied).toContain('src="data:image/png;base64,AAAA"');
    // Without it (a quoted original sent on to others), the addresses stay as they were.
    expect(sanitizeEmailHtml(html, []).body).toContain('src="https://track.example/p.gif?u=1"');
  });
});

describe('copies and attachments while writing', () => {
  it('adds an address\'s copies once, and swaps them when the address changes', () => {
    expect(withCopies('', 'team@example.com, Boss <boss@example.com>')).toBe('team@example.com, Boss <boss@example.com>');
    expect(withCopies('BOSS@example.com', 'boss@example.com, team@example.com')).toBe('BOSS@example.com, team@example.com');
    expect(withCopies('a@example.com', undefined)).toBe('a@example.com');
    // Someone typed by hand stays; the old address's copies go and the new one's come.
    expect(swapCopies('me@example.com, team@example.com', 'team@example.com', 'sales@example.com')).toBe('me@example.com, sales@example.com');
    expect(swapCopies('team@example.com', 'team@example.com', undefined)).toBe('');
  });

  it('notices when the words written promise a file', () => {
    expect(mentionsAttachment('Please find the report attached.')).toBe(true);
    expect(mentionsAttachment('See the attachment for details')).toBe(true);
    expect(mentionsAttachment('Anbei die Rechnung.')).toBe(true);
    expect(mentionsAttachment('Enclosed is my CV')).toBe(true);
    expect(mentionsAttachment('Thanks, see you tomorrow')).toBe(false);
    // Words in what is quoted are not the writer's.
    expect(mentionsAttachment('Thanks!\n\nOn Mon, 5 Oct 2026, Ana wrote:\n> I attached the file')).toBe(false);
    expect(mentionsAttachment('Got it.\n> the attached file')).toBe(false);
  });
});

describe('bundles by sender', async () => {
  const { bundleBySender } = await import('../components/MessageList');
  const row = (id: string, address: string) => ({ id, from: [{ address }] }) as unknown as import('@dakiya/shared').EmailSummary;
  it("gives each sender with more than one message one row, where their newest is", () => {
    const list = [row('1', 'shop@example.com'), row('2', 'ana@example.com'), row('3', 'SHOP@example.com'), row('4', 'bo@example.com')];
    const items = bundleBySender(list, true);
    expect(items.map((item) => (item.kind === 'row' ? item.email.id : `bundle:${item.emails.map((e) => e.id).join(',')}`))).toEqual(['bundle:1,3', '2', '4']);
    expect(bundleBySender(list, false).every((item) => item.kind === 'row')).toBe(true);
  });
});

describe('times typed in words', async () => {
  const { parseWhen } = await import('./when');
  // Monday 12 October 2026, 15:20 local time.
  const now = new Date(2026, 9, 12, 15, 20);
  const local = (date: Date | undefined) =>
    date && `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const when = (text: string, dayFirst = true) => local(parseWhen(text, now, dayFirst));

  it('reads days, times and spans', () => {
    expect(when('tomorrow 9am')).toBe('2026-10-13 09:00');
    expect(when('Tomorrow at 9:30 pm')).toBe('2026-10-13 21:30');
    expect(when('tomorrow')).toBe('2026-10-13 08:00');
    expect(when('in 2 hours')).toBe('2026-10-12 17:20');
    expect(when('in a week')).toBe('2026-10-19 15:20');
    expect(when('in 30 min')).toBe('2026-10-12 15:50');
    expect(when('tonight')).toBe('2026-10-12 20:00');
    expect(when('this evening')).toBe('2026-10-12 18:00');
    expect(when('friday 14:30')).toBe('2026-10-16 14:30');
    expect(when('monday')).toBe('2026-10-19 08:00');
    expect(when('next friday')).toBe('2026-10-23 08:00');
    expect(when('next week')).toBe('2026-10-19 08:00');
    expect(when('weekend')).toBe('2026-10-17 08:00');
    expect(when('oct 20 3pm')).toBe('2026-10-20 15:00');
    expect(when('20 October')).toBe('2026-10-20 08:00');
    expect(when('2027-01-04 noon')).toBe('2027-01-04 12:00');
    expect(when('20/10')).toBe('2026-10-20 08:00');
    expect(when('10/20', false)).toBe('2026-10-20 08:00');
  });

  it('takes a time alone as the next one, and refuses the past and nonsense', () => {
    expect(when('5pm')).toBe('2026-10-12 17:00');
    expect(when('9am')).toBe('2026-10-13 09:00');
    expect(when('oct 1')).toBe('2027-10-01 08:00');
    expect(when('today 9am')).toBeUndefined();
    expect(when('31 feb')).toBeUndefined();
    expect(when('banana')).toBeUndefined();
    expect(when('')).toBeUndefined();
    expect(when('25:00')).toBeUndefined();
  });

  it('reads the night, the day after tomorrow, and a clock by the part of the day', () => {
    expect(when('tomorrow night')).toBe('2026-10-13 20:00');
    expect(when('day after tomorrow')).toBe('2026-10-14 08:00');
    expect(when('tomorrow evening 7:00')).toBe('2026-10-13 19:00');
    expect(when('tomorrow morning 9:30')).toBe('2026-10-13 09:30');
    expect(when('tonight 11:00')).toBe('2026-10-12 23:00');
    expect(when('tonight 2:00')).toBe('2026-10-13 02:00');
    expect(when('evening 7am')).toBe('2026-10-13 07:00');
  });

  it('reads French, Hindi and Punjabi in that language, as its hint is written', () => {
    const fr = (text: string) => local(parseWhen(text, now, true, 'fr'));
    const hi = (text: string) => local(parseWhen(text, now, true, 'hi'));
    const pa = (text: string) => local(parseWhen(text, now, true, 'pa'));
    // The hints as translated.
    expect(fr('demain 9 h')).toBe('2026-10-13 09:00');
    expect(fr('vendredi 14 h 30')).toBe('2026-10-16 14:30');
    expect(fr('dans 2 heures')).toBe('2026-10-12 17:20');
    expect(hi('कल सुबह 9 बजे')).toBe('2026-10-13 09:00');
    expect(hi('शुक्रवार 14:30')).toBe('2026-10-16 14:30');
    expect(hi('2 घंटे में')).toBe('2026-10-12 17:20');
    expect(pa('ਕੱਲ੍ਹ ਸਵੇਰੇ 9 ਵਜੇ')).toBe('2026-10-13 09:00');
    expect(pa('ਸ਼ੁੱਕਰਵਾਰ 14:30')).toBe('2026-10-16 14:30');
    expect(pa('2 ਘੰਟਿਆਂ ਵਿੱਚ')).toBe('2026-10-12 17:20');
    // French.
    expect(fr("Aujourd’hui à 18h")).toBe('2026-10-12 18:00');
    expect(fr('après-demain')).toBe('2026-10-14 08:00');
    expect(fr('vendredi prochain')).toBe('2026-10-23 08:00');
    expect(fr('la semaine prochaine')).toBe('2026-10-19 08:00');
    expect(fr('ce week-end')).toBe('2026-10-17 08:00');
    expect(fr('ce soir')).toBe('2026-10-12 18:00');
    expect(fr('demain 7 h du soir')).toBe('2026-10-13 19:00');
    expect(fr('le 1er décembre à midi')).toBe('2026-12-01 12:00');
    expect(fr('20 oct 15h30')).toBe('2026-10-20 15:30');
    expect(fr('dans une demi-heure')).toBe('2026-10-12 15:50');
    expect(fr('dans 3 jours')).toBe('2026-10-15 15:20');
    expect(fr('mar 9h')).toBe('2026-10-13 09:00');
    // Hindi, with its digits and fractions of the hour.
    expect(hi('परसों शाम 7 बजे')).toBe('2026-10-14 19:00');
    expect(hi('आज रात 12 बजे')).toBe('2026-10-13 00:00');
    expect(hi('अगले शुक्रवार')).toBe('2026-10-23 08:00');
    expect(hi('अगले हफ़्ते')).toBe('2026-10-19 08:00');
    expect(hi('२० अक्टूबर को साढ़े ३ बजे')).toBe('2026-10-20 15:30');
    expect(hi('20 अक्टूबर को दोपहर साढ़े 3 बजे')).toBe('2026-10-20 15:30');
    expect(hi('कल पौने 9 बजे')).toBe('2026-10-13 08:45');
    expect(hi('आधे घंटे में')).toBe('2026-10-12 15:50');
    expect(hi('1 हफ्ते बाद')).toBe('2026-10-19 15:20');
    // Punjabi.
    expect(pa('ਪਰਸੋਂ ਦੁਪਹਿਰ 2 ਵਜੇ')).toBe('2026-10-14 14:00');
    expect(pa('ਅਗਲੇ ਸ਼ੁੱਕਰਵਾਰ')).toBe('2026-10-23 08:00');
    expect(pa('ਸ਼ਾਮ ਸਾਢੇ 6 ਵਜੇ')).toBe('2026-10-12 18:30');
    expect(pa('੨੦ ਅਕਤੂਬਰ')).toBe('2026-10-20 08:00');
    expect(pa('3 ਦਿਨਾਂ ਬਾਅਦ')).toBe('2026-10-15 15:20');
    // Hindi and Punjabi in Latin letters, as many type them.
    expect(hi('kal subah 9 baje')).toBe('2026-10-13 09:00');
    expect(hi('Parso shaam 7 bje')).toBe('2026-10-14 19:00');
    expect(hi('2 ghante me')).toBe('2026-10-12 17:20');
    expect(hi('aadhe ghante mein')).toBe('2026-10-12 15:50');
    expect(hi('agle shukravar')).toBe('2026-10-23 08:00');
    expect(hi('agle hafte')).toBe('2026-10-19 08:00');
    expect(hi('20 aktubar ko dopahar sadhe 3 baje')).toBe('2026-10-20 15:30');
    expect(hi('aaj raat 10 baje')).toBe('2026-10-12 22:00');
    expect(hi('kal paune 9 baje')).toBe('2026-10-13 08:45');
    expect(hi('dhai baje')).toBe('2026-10-13 14:30');
    expect(hi('3 din baad')).toBe('2026-10-15 15:20');
    expect(pa('kall savere 9 vaje')).toBe('2026-10-13 09:00');
    expect(pa('2 ghanteyan vich')).toBe('2026-10-12 17:20');
    expect(pa('agle veervar sham 6 waje')).toBe('2026-10-22 18:00');
    expect(pa('ajj raati 11 vaje')).toBe('2026-10-12 23:00');
    expect(pa('parson dupehar sava 1 vaje')).toBe('2026-10-14 13:15');
    expect(pa('ik hafte baad')).toBe('2026-10-19 15:20');
    expect(when('kal 9 baje')).toBeUndefined();
    // An hour on the clock's face with no part of the day: 1 to 6 the afternoon, 12 noon, 7 to 11 the morning on a day
    // named or else whichever comes round next. A clock written with a colon is read as it is.
    const late = new Date(2026, 9, 12, 22, 0);
    expect(local(parseWhen('sava 3 baje', now, true, 'hi'))).toBe('2026-10-13 15:15');
    expect(local(parseWhen('8 baje', now, true, 'hi'))).toBe('2026-10-12 20:00');
    expect(local(parseWhen('kal 8 baje', now, true, 'hi'))).toBe('2026-10-13 08:00');
    expect(local(parseWhen('kal 3 baje', now, true, 'hi'))).toBe('2026-10-13 15:00');
    expect(local(parseWhen('12 baje', now, true, 'hi'))).toBe('2026-10-13 12:00');
    expect(local(parseWhen('9 बजे', late, true, 'hi'))).toBe('2026-10-13 09:00');
    expect(local(parseWhen('11 baje', late, true, 'hi'))).toBe('2026-10-12 23:00');
    expect(local(parseWhen('paune 5 vaje', now, true, 'pa'))).toBe('2026-10-12 16:45');
    expect(local(parseWhen('veervar 2 vaje', now, true, 'pa'))).toBe('2026-10-15 14:00');
    expect(local(parseWhen('8 h', now, true, 'fr'))).toBe('2026-10-12 20:00');
    expect(local(parseWhen('demain 3 h', now, true, 'fr'))).toBe('2026-10-13 15:00');
    expect(local(parseWhen('14 h', now, true, 'fr'))).toBe('2026-10-13 14:00');
    expect(local(parseWhen('3:15', now, true, 'hi'))).toBe('2026-10-13 03:15');
    expect(local(parseWhen('3:15', now, true, 'en'))).toBe('2026-10-13 03:15');
    // English still works in each, and another language's words only in their own.
    expect(fr('tomorrow 9am')).toBe('2026-10-13 09:00');
    expect(hi('in 2 hours')).toBe('2026-10-12 17:20');
    expect(when('demain')).toBeUndefined();
    expect(when('mar 12')).toBe('2027-03-12 08:00');
  });
});

describe('rules from searches', async () => {
  const { ruleFromSearch } = await import('./search');
  it('keeps what a rule can test, and leaves out what says nothing about mail to come', () => {
    const accounts = [{ id: 'a1', address: 'work@example.com', displayName: 'Work' }];
    expect(ruleFromSearch('from:shop@example.com invoice has:attachment larger:5M after:2026-01-01 is:unread account:work', accounts)).toEqual([
      { field: 'from', op: 'contains', value: 'shop@example.com' },
      { field: 'text', op: 'contains', value: 'invoice' },
      { field: 'attachment', op: 'equals', value: 'yes' },
      { field: 'size', op: 'greater', value: '5' },
      { field: 'account', op: 'equals', value: 'a1' },
    ]);
    expect(ruleFromSearch('after:2026-01-01 is:unread', accounts)).toEqual([]);
  });
});

describe('tracking codes in links', async () => {
  const { withoutTracking } = await import('./tracking');
  it('takes off what tracks, and keeps what the page needs', () => {
    expect(withoutTracking('https://shop.example/item?id=7&utm_source=mail&utm_campaign=oct&fbclid=abc')).toEqual({ href: 'https://shop.example/item?id=7', removed: 3 });
    expect(withoutTracking('https://example.com/?gclid=1#top')).toEqual({ href: 'https://example.com/#top', removed: 1 });
    expect(withoutTracking('https://example.com/a?page=2')).toEqual({ href: 'https://example.com/a?page=2', removed: 0 });
    expect(withoutTracking('mailto:a@example.com?subject=utm_x')).toEqual({ href: 'mailto:a@example.com?subject=utm_x', removed: 0 });
  });
  it('is applied to mail when asked', () => {
    const { body, cleanedLinks } = sanitizeEmailHtml('<a href="https://news.example/story?utm_medium=email&id=1">Read</a>', [], { cleanLinks: true });
    expect(cleanedLinks).toBe(1);
    expect(body).toContain('href="https://news.example/story?id=1"');
    expect(sanitizeEmailHtml('<a href="https://news.example/?utm_medium=email">Read</a>', []).cleanedLinks).toBe(0);
  });
});

describe('folders', () => {
  const box = (path: string, role?: Mailbox['role'], accountId = 'a1'): Mailbox => ({
    id: `${accountId}:${path}`, accountId, path, name: path.split('/').pop()!, delimiter: '/', totalEmails: 0, unreadEmails: 0, ...(role ? { role } : {}),
  });

  it('leaves out folders deleted into Trash, as Outlook deletes them', () => {
    const boxes = [box('INBOX', 'inbox'), box('Deleted', 'trash'), box('Deleted/Amazon'), box('Deleted Stuff'), box('Amazon'), box('Deleted/Kept', undefined, 'a2')];
    expect(customFolders(boxes, 'a1').map((f) => f.mailbox.path)).toEqual(['Deleted Stuff', 'Amazon']);
    // Another account has no Trash of that name, so its folder is its own.
    expect(customFolders(boxes, 'a2').map((f) => f.mailbox.path)).toEqual(['Deleted/Kept']);
    expect(moveTargets(boxes, 'a1').map((f) => f.label)).toEqual(['Inbox', 'Trash', 'Deleted Stuff', 'Amazon']);
    expect(folderNames(boxes)).toEqual(['Amazon', 'Deleted Stuff', 'Deleted/Kept']);
  });
});

describe('mail offline', () => {
  const summary = (id: string, subject: string, from: string, extra: Partial<EmailSummary> = {}): EmailSummary => ({
    id,
    accountId: 'a1',
    mailboxId: 'inbox-1',
    threadId: id,
    from: [{ name: from, address: `${from.toLowerCase()}@example.com` }],
    to: [{ address: 'me@example.com' }],
    subject,
    preview: '',
    receivedAt: `2026-10-0${id.slice(-1)}T10:00:00.000Z`,
    isUnread: true,
    isFlagged: false,
    hasAttachment: false,
    attachmentNames: [],
    isImportant: false,
    ...extra,
  });
  const held = () => {
    const client = new QueryClient();
    client.setQueryData(['emails', 'inbox', 'all', ''], { pages: [{ emails: [summary('m1', 'Invoice for October', 'Maya'), summary('m2', 'Lunch?', 'Leo', { mailboxId: 'other' })] }], pageParams: [undefined] });
    client.setQueryData(['email', 'm3'], { email: { ...summary('m3', 'Trip plans', 'Noor'), text: 'The ferry leaves at nine.' }, thread: [] });
    return client;
  };

  it('searches the mail held in the browser, words, fields and bodies', () => {
    const client = held();
    expect(searchKept(client, 'invoice', {}).emails.map((e) => e.id)).toEqual(['m1']);
    expect(searchKept(client, 'from:leo', {}).emails.map((e) => e.id)).toEqual(['m2']);
    expect(searchKept(client, '"ferry leaves"', {}).emails.map((e) => e.id)).toEqual(['m3']);
    expect(searchKept(client, 'example.com', {}).emails.map((e) => e.id)).toEqual(['m3', 'm2', 'm1']);
    expect(searchKept(client, 'example.com', { mailboxId: 'other' }).emails.map((e) => e.id)).toEqual(['m2']);
    expect(searchKept(client, 'nothing like it', {}).emails).toEqual([]);
  });

  it('understands tags, attachments and read or flagged mail when searching offline', () => {
    const client = held();
    client.setQueryData(['emails', 'later', 'all', ''], {
      pages: [{ emails: [
        summary('t1', 'Plans', 'Ana', { tags: ['to_do'], hasAttachment: true, isUnread: true }),
        summary('t2', 'Lunch', 'Ben', { isFlagged: true, isUnread: false }),
      ] }],
      pageParams: [undefined],
    });
    client.setQueryData(['tags', false], { tags: [{ id: 'g1', name: 'To Do', keyword: 'to_do', color: '#8f8df5' }] });
    expect(searchKept(client, 'tag:"to do"', {}).emails.map((e) => e.id)).toEqual(['t1']);
    expect(searchKept(client, 'label:to_do has:attachment is:unread', {}).emails.map((e) => e.id)).toEqual(['t1']);
    expect(searchKept(client, 'is:starred', {}).emails.map((e) => e.id)).toEqual(['t2']);
    expect(searchKept(client, 'is:read lunch', {}).emails.map((e) => e.id)).toEqual(['t2']);
  });

  it('shows changes made offline at once', () => {
    const client = held();
    applyLocally(client, { ids: ['m1'], flags: { unread: false, flagged: true } });
    applyLocally(client, { ids: ['m3'], flags: { unread: false } });
    applyLocally(client, { ids: ['m2'], gone: true });
    const list = client.getQueryData<InfiniteData<EmailListResponse>>(['emails', 'inbox', 'all', ''])!;
    expect(list.pages[0]!.emails.map((e) => [e.id, e.isUnread, e.isFlagged])).toEqual([['m1', false, true]]);
    expect(client.getQueryData<EmailDetailResponse>(['email', 'm3'])!.email.isUnread).toBe(false);
  });

  it('shows tags put on and taken off at once, in lists and open messages', () => {
    const client = held();
    applyLocally(client, { ids: ['m1', 'm3'], tags: { add: ['work', 'receipts'] } });
    applyLocally(client, { ids: ['m2'], tags: { add: ['work'] } });
    // Put on twice, it is there once; taken off, so is the list of them when none are left.
    applyLocally(client, { ids: ['m1'], tags: { add: ['work'], remove: ['receipts'] } });
    applyLocally(client, { ids: ['m2'], tags: { remove: ['work'] } });
    const list = client.getQueryData<InfiniteData<EmailListResponse>>(['emails', 'inbox', 'all', ''])!;
    expect(list.pages[0]!.emails.map((e) => [e.id, e.tags])).toEqual([['m1', ['work']], ['m2', undefined]]);
    expect('tags' in list.pages[0]!.emails[1]!).toBe(false);
    expect(client.getQueryData<EmailDetailResponse>(['email', 'm3'])!.email.tags).toEqual(['receipts', 'work']);
  });
});

describe('sender pictures', () => {
  it('tries the sources in the order chosen, only those on, with the contact photo where it stands', async () => {
    const { senderPicture } = await import('./prefs');
    const logos = [
      { source: 'domain' as const, url: 'domain' },
      { source: 'bimi' as const, url: 'bimi' },
      { source: 'gravatar' as const, url: 'gravatar' },
    ];
    const on = (...ids: string[]) => ids.map((id) => ({ id: id as 'contact', on: true }));
    expect(senderPicture({ sources: on('contact', 'domain', 'bimi', 'gravatar') }, 'photo', logos)).toEqual(['photo', 'domain', 'bimi', 'gravatar']);
    expect(senderPicture({ sources: on('bimi', 'contact', 'domain') }, 'photo', logos)).toEqual(['bimi', 'photo', 'domain']);
    expect(senderPicture({ sources: [{ id: 'contact', on: false }, { id: 'bimi', on: true }] }, 'photo', logos)).toEqual(['bimi']);
    expect(senderPicture({ sources: on('contact') }, undefined, logos)).toEqual([]);
    // Before the signed-in person has loaded: the photo, then what the server found.
    expect(senderPicture(undefined, 'photo', undefined, 'logo')).toEqual(['photo', 'logo']);
  });
});

describe('cleanPreview', () => {
  it('takes out the lines newsletters draw, and leaves nothing when that is all there was', async () => {
    const { cleanPreview } = await import('@dakiya/shared');
    expect(cleanPreview('Please Attend ______________________________')).toBe('Please Attend');
    expect(cleanPreview('_________________________________________')).toBe('');
    expect(cleanPreview('----- Hello   there =====')).toBe('Hello there');
    expect(cleanPreview('Order #12 - shipped')).toBe('Order #12 - shipped');
  });
});

describe('colours for the picker', () => {
  it('reads what people type, and goes between #rrggbb and hue, shade and brightness without drifting', async () => {
    const { hexToHsv, hsvToHex, normalizeHex } = await import('./color');
    expect(normalizeHex('8F8DF5')).toBe('#8f8df5');
    expect(normalizeHex('#abc')).toBe('#aabbcc');
    expect(normalizeHex('#12345')).toBeUndefined();
    expect(normalizeHex('blue')).toBeUndefined();
    for (const hex of ['#8f8df5', '#e8894a', '#000000', '#ffffff', '#3fb7a0', '#ff0000']) expect(hsvToHex(hexToHsv(hex))).toBe(hex);
    expect(hexToHsv('#ff0000')).toEqual({ h: 0, s: 1, v: 1 });
  });
});

describe('storageText', () => {
  it('says how full a mailbox is in megabytes or gigabytes', () => {
    const GB = 1024 ** 3;
    expect(storageText({ used: 2.14 * GB, limit: 15 * GB })).toBe('2.1 GB of 15 GB used');
    expect(storageText({ used: 640 * 1024 ** 2 })).toBe('640 MB used');
    expect(storageText({ used: 3.5 * 1024 ** 2, limit: 1024 * GB })).toBe('3.5 MB of 1024 GB used');
  });
});


describe('folders that start out hidden', () => {
  const box = (path: string, role?: Mailbox['role']) => ({ id: path, accountId: 'a', path, name: path.split('/').pop()!, ...(role ? { role } : {}), delimiter: '/' }) as Mailbox;
  const gmail = { kind: 'imap' } as Account;
  it("hides Gmail's Starred and Important copies, not a label of the same name", () => {
    expect(isHousekeeping(box('[Gmail]/Starred'), gmail)).toBe(true);
    expect(isHousekeeping(box('[Google Mail]/Important'), gmail)).toBe(true);
    expect(isHousekeeping(box('[Gmail]/All Mail', 'all'), gmail)).toBe(false);
    expect(isHousekeeping(box('Important'), gmail)).toBe(false);
    expect(isHousekeeping(box('Work/Starred'), gmail)).toBe(false);
  });
});

describe('backings for pictures with see-through parts', () => {
  /** A picture of `n` pixels: `ink` of them drawn in one colour, the rest see-through or filled. */
  const pixels = (n: number, ink: number, [r, g, b]: [number, number, number], rest: [number, number, number, number] = [0, 0, 0, 0]) =>
    Array.from({ length: n }, (_, i) => (i < ink ? [r, g, b, 255] : rest)).flat();

  it('backs near-black artwork with light and near-white with dark, and leaves colour on nothing', async () => {
    const { backingFromPixels, backingStyle } = await import('./picture');
    // A black logo on nothing would vanish on the dark theme; a white one on the light theme.
    expect(backingFromPixels(pixels(100, 40, [10, 10, 10]))).toBe('light');
    expect(backingFromPixels(pixels(100, 40, [250, 250, 250]))).toBe('dark');
    // Google Play's blue, green, yellow and red: colour shows on either theme.
    const play = [...pixels(10, 10, [120, 190, 250]), ...pixels(10, 10, [120, 220, 130]), ...pixels(10, 10, [240, 200, 80]), ...pixels(10, 10, [220, 80, 70]), ...pixels(40, 0, [0, 0, 0])];
    expect(backingFromPixels(play)).toBe('colour');
    expect(backingFromPixels(pixels(100, 40, [200, 20, 20]))).toBe('colour');
    // Colour is drawn on nothing, not even an empty picture's grey; the others on the theme's backing for them.
    expect(backingStyle('colour')).toEqual({ backgroundColor: 'transparent' });
    expect(backingStyle('light')).toEqual({ backgroundColor: 'var(--dk-behind-dark-art)' });
    expect(backingStyle('dark')).toEqual({ backgroundColor: 'var(--dk-behind-light-art)' });
    expect(backingStyle(undefined)).toEqual({});
  });

  it('leaves a picture with no see-through parts as it is', async () => {
    const { backingFromPixels } = await import('./picture');
    // A photo filling its square, and one with only a few soft edges.
    expect(backingFromPixels(pixels(100, 100, [10, 10, 10]))).toBeUndefined();
    expect(backingFromPixels(pixels(100, 98, [10, 10, 10]))).toBeUndefined();
    expect(backingFromPixels([])).toBeUndefined();
    // Wholly see-through, there is nothing to show.
    expect(backingFromPixels(pixels(100, 0, [0, 0, 0]))).toBeUndefined();
  });
});

describe('pictures as they are kept', () => {
  it('notices see-through parts anywhere, so they are kept rather than filled with black', async () => {
    const { hasSeeThrough } = await import('../components/PhotoCropper');
    expect(hasSeeThrough([10, 10, 10, 255, 200, 0, 0, 255])).toBe(false);
    expect(hasSeeThrough([10, 10, 10, 255, 0, 0, 0, 0])).toBe(true);
    expect(hasSeeThrough([10, 10, 10, 254])).toBe(true);
    expect(hasSeeThrough([])).toBe(false);
  });
});

describe('noticing an update while the page is open', () => {
  it('tells a page running an older build, and nothing when either is unknown', async () => {
    const { isOutOfDate } = await import('../components/UpdateNotice');
    expect(isOutOfDate('/assets/index-Old.js', '/assets/index-New.js')).toBe(true);
    expect(isOutOfDate('/assets/index-Same.js', '/assets/index-Same.js')).toBe(false);
    // In development there is no build to compare; a server that does not say is not taken as newer.
    expect(isOutOfDate(undefined, '/assets/index-New.js')).toBe(false);
    expect(isOutOfDate('/assets/index-Old.js', undefined)).toBe(false);
  });
});

describe('the reader\'s language', () => {
  it('names the browser\'s language in English, as AI help is asked for it', () => {
    expect(readerLanguage('en-CA')).toBe('English');
    expect(readerLanguage('fr-CA')).toBe('French');
    expect(readerLanguage('pa')).toBe('Punjabi');
    expect(readerLanguage('pa-Guru-IN')).toBe('Punjabi');
    expect(readerLanguage('zh-TW')).toBe('Chinese (Traditional)');
    expect(readerLanguage('zh-Hant')).toBe('Chinese (Traditional)');
    expect(readerLanguage('zh-CN')).toBe('Chinese (Simplified)');
    // One with no name falls back to English.
    expect(readerLanguage('xx')).toBe('English');
    expect(readerLanguage('')).toBe('English');
    expect(readerLanguage('und')).toBe('English');
  });

  it('offers only languages the gateway takes as a name', () => {
    for (const language of LANGUAGES) expect(language).toMatch(/^[\p{L}\p{M} ()'-]{2,40}$/u);
  });
});

describe('colour names', () => {
  // The editor's text colours and highlights, and the shared calendars' (RichEditor.tsx, AdminConsole.tsx).
  const palettes: Record<string, readonly string[]> = {
    folders: FOLDER_COLORS,
    accounts: ACCOUNT_COLORS,
    text: ['#d93025', '#e8710a', '#b06000', '#188038', '#129eaf', '#1a73e8', '#9334e6', '#c5221f', '#5f6368'],
    highlight: ['#fff475', '#fbbc04', '#ccff90', '#a7ffeb', '#cbf0f8', '#aecbfa', '#d7aefb', '#fdcfe8', '#e8eaed'],
    calendars: ['#8f8df5', '#4f9cf0', '#3fb5a3', '#5fb760', '#e0a040', '#e8825a', '#e2637f', '#b47ad8'],
  };
  it('names every colour offered, each apart from the others beside it', () => {
    for (const [palette, colours] of Object.entries(palettes)) {
      const names = colours.map(colourName);
      expect(names.filter((name) => name.startsWith('Colour ')), palette).toEqual([]);
      expect(new Set(names).size, palette).toBe(colours.length);
    }
  });
  it('says any other colour by its code', () => {
    expect(colourName('#123456')).toBe('Colour #123456');
    expect(colourName('#E5604D')).toBe('Red');
  });
});

describe('recent searches', async () => {
  const { withRecent, rememberSearch, forgetSearch, RECENT_SEARCHES } = await import('./recent-searches');
  const { describeSearch } = await import('../components/SearchChips');
  it('puts the newest first, once, and keeps only so many', () => {
    expect(withRecent(['b', 'A'], ' a ')).toEqual(['a', 'b']);
    expect(withRecent(['b'], '   ')).toEqual(['b']);
    expect(withRecent(['x  y'], 'x   y')).toEqual(['x y', 'x  y']);
    const many = Array.from({ length: 20 }, (_, i) => `s${i}`);
    expect(withRecent(many, 'new')).toHaveLength(RECENT_SEARCHES);
  });
  it('are each person\'s own, and go when they sign out', () => {
    localStorage.setItem('dakiya.recentSearches.ana', '["a"]');
    localStorage.setItem('dakiya.recentSearches.bo', '["b"]');
    window.dispatchEvent(new CustomEvent('dakiya:signed-out', { detail: 'ana' }));
    expect([localStorage.getItem('dakiya.recentSearches.ana'), localStorage.getItem('dakiya.recentSearches.bo')]).toEqual([null, '["b"]']);
    window.dispatchEvent(new CustomEvent('dakiya:signed-out'));
    expect(localStorage.getItem('dakiya.recentSearches.bo')).toBeNull();
  });
  it('remembers and forgets in this browser', () => {
    rememberSearch('invoice');
    rememberSearch('from:ana');
    expect(JSON.parse(localStorage.getItem('dakiya.recentSearches') ?? '[]')).toEqual(['from:ana', 'invoice']);
    forgetSearch('invoice');
    expect(JSON.parse(localStorage.getItem('dakiya.recentSearches') ?? '[]')).toEqual(['from:ana']);
    forgetSearch('from:ana');
  });
  it('reads a search as words and chips', () => {
    expect(describeSearch('amazon from:ana is:unread has:attachment')).toBe('amazon · From: ana · Attachments · Unread');
    expect(describeSearch('in:sent subject:"tax return"')).toBe('Sent · Subject: tax return');
  });
});
