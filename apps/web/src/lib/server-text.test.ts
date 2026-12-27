// @vitest-environment jsdom
import { withPasswordHint } from './api.js';
import { beforeAll, describe, expect, it } from 'vitest';
import fr from '../locales/fr.json';
import { loadLanguage, serverText } from './i18n';

const french = fr as Record<string, unknown>;
const said = (english: string, vars: Record<string, string> = {}) => {
  const text = french[english];
  if (typeof text !== 'string') throw new Error(`No French for ${english}`);
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => vars[name] ?? whole);
};

/** The server's messages as the web shows them, read in French, as the gateway's and the phone's tests read them. */
describe('serverText in French', () => {
  beforeAll(async () => {
    localStorage.setItem('dakiya.language', 'fr');
    await loadLanguage();
  });

  it('translates a message with a name in it as written, then fills it in', () => {
    expect(serverText('You already have a tag called Work.', 'You already have a tag called {name}.', { name: 'Work' })).toBe(
      said('You already have a tag called {name}.', { name: 'Work' }),
    );
    // A form the catalogue does not have: the message as the server filled it.
    expect(serverText('Something new: x', 'Something new: {a}', { a: 'x' })).toBe('Something new: x');
  });

  it('translates a fixed message', () => {
    expect(serverText('You can have 30 calendars at most.')).toBe(said('You can have 30 calendars at most.'));
  });

  it('finds a message that came filled in, as a stored failure does, by its form', () => {
    expect(serverText("The calendar's server answered 503.")).toBe(said("The calendar's server answered {status}.", { status: '503' }));
    // A reason that is the server's own words is translated too; one from elsewhere stays as it came.
    expect(serverText('Your answer could not be sent: The mail server refused the message: 550 mailbox full')).toBe(
      said('Your answer could not be sent: {reason}', { reason: said('The mail server refused the message: {reason}', { reason: '550 mailbox full' }) }),
    );
    expect(serverText('Something else entirely.')).toBe('Something else entirely.');
  });

  it('does not take a short form for a match', () => {
    // "{name} ({address})" has too few fixed words to tell it from anything else in brackets.
    expect(serverText('Maya (maya@example.com)')).toBe('Maya (maya@example.com)');
  });
});

/** A reason that ends its own sentence, inside a message that ends with a full stop after it. */
describe('a reason that ends its own sentence', () => {
  const template = 'AI help is not working right now: {reason}.';
  const shown = (reason: string) => serverText(`AI help is not working right now: ${reason}.`, template, { reason });

  it('takes the place of the full stop after it, in French', async () => {
    localStorage.setItem('dakiya.language', 'fr');
    await loadLanguage();
    expect(shown('The service answered 500.')).toBe('L’aide IA ne fonctionne pas pour le moment : Le service a répondu 500.');
    // A reason from elsewhere, untranslated, the same; one without its own full stop keeps the message's.
    expect(shown('API key not valid. Please pass a valid API key.')).toBe('L’aide IA ne fonctionne pas pour le moment : API key not valid. Please pass a valid API key.');
    expect(shown('invalid x-api-key')).toBe('L’aide IA ne fonctionne pas pour le moment : invalid x-api-key.');
    // Found by its form when it came filled in.
    expect(serverText('AI help is not working right now: The service answered 500..')).toBe(shown('The service answered 500.'));
  });

  it('takes the place of the Hindi full stop after it', async () => {
    localStorage.setItem('dakiya.language', 'hi');
    await loadLanguage();
    expect(shown('The service answered 500.')).toBe('AI सहायता अभी काम नहीं कर रही: सेवा ने 500 उत्तर दिया।');
    expect(shown('invalid x-api-key')).toBe('AI सहायता अभी काम नहीं कर रही: invalid x-api-key।');
  });

  it('is shown once in English, as the server filled it, and an ellipsis stays', async () => {
    localStorage.setItem('dakiya.language', 'en');
    await loadLanguage();
    expect(shown('The service answered 500.')).toBe('AI help is not working right now: The service answered 500.');
    expect(shown('Is it there?')).toBe('AI help is not working right now: Is it there?');
    expect(serverText('Still waiting...')).toBe('Still waiting...');
    expect(serverText('Mailcow could not be reached: fetch failed.. Try again.')).toBe('Mailcow could not be reached: fetch failed. Try again.');
  });
});

describe('a refused password', () => {
  it('is followed by a word on app passwords, and other failures are not', () => {
    const hint = 'If this account uses two-step sign-in (2FA), it may need an app password instead of its usual one.';
    expect(withPasswordHint('Refused: Authentication failed.', true)).toBe(`Refused: Authentication failed. ${hint}`);
    expect(withPasswordHint('Refused: no', true)).toBe(`Refused: no. ${hint}`);
    expect(withPasswordHint('Not reached.', undefined)).toBe('Not reached.');
  });
});
