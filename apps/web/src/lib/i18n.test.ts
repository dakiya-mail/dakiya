import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import fr from '../locales/fr.json';
import hi from '../locales/hi.json';
import pa from '../locales/pa.json';

const SRC = join(__dirname, '..');
const GATEWAY = join(__dirname, '../../../gateway/src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : /\.tsx?$/.test(e.name) && !/\.test\./.test(e.name) ? [join(dir, e.name)] : [],
  );
}

/** Every text the code asks to be translated: the first argument of t(), the plural form of tn(). */
function keys(): Set<string> {
  const found = new Set<string>();
  const literal = String.raw`'((?:[^'\\]|\\.)*)'`;
  // The text as the string literal means it: its escapes undone.
  const unescape = (s: string) => s.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c));
  for (const file of sources(SRC)) {
    const code = readFileSync(file, 'utf8');
    for (const m of code.matchAll(new RegExp(String.raw`\bt\(\s*${literal}`, 'g'))) found.add(unescape(m[1]!));
    for (const m of code.matchAll(new RegExp(String.raw`\btn\(\s*[^,]+,\s*${literal}\s*,\s*${literal}`, 'g'))) found.add(unescape(m[2]!));
  }
  // The server's words: its fixed error messages, shown through serverText(), and what it writes through tr().
  for (const file of sources(GATEWAY)) {
    const code = readFileSync(file, 'utf8');
    for (const m of code.matchAll(new RegExp(String.raw`\bfail\(reply, [\w.]+, (?:'[a-z_]+'|[\w.]+), ${literal}\s*[,)]`, 'g'))) found.add(unescape(m[1]!));
    // And how a Microsoft sign-in went, when it did not.
    for (const m of code.matchAll(new RegExp(String.raw`\bstatus: 'failed', message: ${literal}\s*}`, 'g'))) found.add(unescape(m[1]!));
    // Those that reach fail() by way of a helper, a constant or a thrown error, marked with say(); and the outbox's.
    for (const m of code.matchAll(new RegExp(String.raw`\bsay\(\s*${literal}\s*\)`, 'g'))) found.add(unescape(m[1]!));
    for (const m of code.matchAll(new RegExp(String.raw`\berror: '[a-z_]+', message: ${literal}\s*[,}]`, 'g'))) found.add(unescape(m[1]!));
    for (const m of code.matchAll(new RegExp(String.raw`\btr\([^,()]*(?:\([^()]*\))?[^,()]*,\s*${literal}`, 'g'))) found.add(unescape(m[1]!));
    for (const m of code.matchAll(new RegExp(String.raw`\btrn\([^,]+,[^,]+,\s*${literal}\s*,\s*${literal}`, 'g'))) found.add(unescape(m[2]!));
  }
  return found;
}

/** The texts given to tn(): their translations hold a form for each plural the language has. */
function plurals(): Map<string, string> {
  const found = new Map<string, string>();
  const literal = String.raw`'((?:[^'\\]|\\.)*)'`;
  for (const file of sources(SRC)) {
    for (const m of readFileSync(file, 'utf8').matchAll(new RegExp(String.raw`\btn\(\s*[^,]+,\s*${literal}\s*,\s*${literal}`, 'g'))) found.set(m[2]!.replace(/\\(.)/g, '$1'), m[1]!.replace(/\\(.)/g, '$1'));
  }
  // And the server's, through trn().
  for (const file of sources(GATEWAY)) {
    for (const m of readFileSync(file, 'utf8').matchAll(new RegExp(String.raw`\btrn\([^,]+,[^,]+,\s*${literal}\s*,\s*${literal}`, 'g'))) found.set(m[2]!.replace(/\\(.)/g, '$1'), m[1]!.replace(/\\(.)/g, '$1'));
  }
  return found;
}

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe.each([
  ['French', fr],
  ['Hindi', hi],
  ['Punjabi', pa],
] as const)('the %s catalogue', (_name, catalogue: Record<string, unknown>) => {
  it('translates every text the interface shows', () => {
    const missing = [...keys()].filter((k) => !(k in catalogue));
    expect(missing).toEqual([]);
  });

  it('keeps no text the interface no longer shows', () => {
    const all = keys();
    expect(Object.keys(catalogue).filter((k) => !all.has(k))).toEqual([]);
  });

  it('keeps every {placeholder} of the English, and makes up none', () => {
    const counts = plurals();
    const wrong = Object.entries(catalogue).flatMap(([english, entry]) => {
      if (typeof entry === 'string') return placeholders(entry).join() === placeholders(english).join() ? [] : [`${english} → ${entry}`];
      // A count's forms: "other" has the English plural's; a form for one may leave the number out, as "One message"
      // does, and use what the English singular uses.
      const forms = entry as Record<string, string>;
      const all = placeholders(english);
      const either = [...all, ...placeholders(counts.get(english) ?? '')];
      return Object.entries(forms)
        .filter(([form, text]) => (form === 'other' ? placeholders(text).join() !== all.join() : placeholders(text).some((p) => !either.includes(p))))
        .map(([form, text]) => `${english} (${form}) → ${text}`);
    });
    expect(wrong).toEqual([]);
  });

  it('gives every count its forms, and a plain text to the rest', () => {
    const counts = plurals();
    const wrong = Object.entries(catalogue).filter(([english, entry]) => counts.has(english) !== (typeof entry === 'object')).map(([english]) => english);
    expect(wrong).toEqual([]);
  });
});
