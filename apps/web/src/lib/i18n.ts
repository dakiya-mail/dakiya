/**
 * The words of the interface in the reader's language. Each catalogue maps the English text, as written in the code,
 * to its translation, so the code reads as English and a missing translation falls back to it. The language is chosen
 * once, before the app is drawn (`loadLanguage`); choosing another reloads the page.
 *
 * `t("Archive")`, `t("Moved to {folder}", { folder })`, and for counts `tn(n, "{n} message", "{n} messages")`, whose
 * catalogue entry holds each plural form the language has (`one`, `other`, and so on, as Intl.PluralRules names them).
 */

import { createElement, Fragment, isValidElement, type ReactNode } from 'react';

export type Language = 'en' | 'pa' | 'hi' | 'fr';
type Value = string | number | null | undefined;

/** The languages offered, each named in itself. */
export const LANGUAGES: { id: Language; name: string; locale: string }[] = [
  { id: 'en', name: 'English', locale: 'en' },
  { id: 'fr', name: 'Français', locale: 'fr-CA' },
  { id: 'hi', name: 'हिन्दी', locale: 'hi-IN' },
  { id: 'pa', name: 'ਪੰਜਾਬੀ', locale: 'pa-IN' },
];

type Entry = string | Partial<Record<Intl.LDMLPluralRule, string>>;
type Catalogue = Record<string, Entry>;

const KEY = 'dakiya.language';
let current: Language = 'en';
let catalogue: Catalogue = {};
let plurals = new Intl.PluralRules('en');

/** The language set on this device: `auto` follows the browser's. */
export function chosenLanguage(): Language | 'auto' {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && LANGUAGES.some((l) => l.id === saved)) return saved as Language;
  } catch {
    // Storage may be off; the browser's language then.
  }
  return 'auto';
}

/** The first of the browser's languages that Dakiya has, else English. */
export function browserLanguage(): Language {
  for (const tag of navigator.languages ?? [navigator.language]) {
    const base = tag.toLowerCase().split('-')[0];
    const found = LANGUAGES.find((l) => l.id === base);
    if (found) return found.id;
  }
  return 'en';
}

export function language(): Language {
  return current;
}

/** The locale for dates and numbers in the language in use, such as fr-CA. */
export function locale(): string {
  return LANGUAGES.find((l) => l.id === current)!.locale;
}

/**
 * The locale for formatting dates and numbers: the language chosen in Dakiya, or, in English, whatever the browser's
 * own English is (en-CA, en-GB…), so dates stay in the order the reader is used to.
 */
export function formatLocale(): string | undefined {
  return current === 'en' ? undefined : locale();
}

const catalogues: Record<Exclude<Language, 'en'>, () => Promise<{ default: Catalogue }>> = {
  fr: () => import('../locales/fr.json'),
  hi: () => import('../locales/hi.json'),
  pa: () => import('../locales/pa.json'),
};
const fonts: Partial<Record<Language, () => Promise<unknown>>> = {
  // Geist has no Devanagari or Gurmukhi; these are drawn in Noto, kept with the app.
  hi: () => import('@fontsource-variable/noto-sans-devanagari'),
  pa: () => import('@fontsource-variable/noto-sans-gurmukhi'),
};

/** Loads the language chosen (or the browser's) before anything is drawn. */
export async function loadLanguage(): Promise<void> {
  const chosen = chosenLanguage();
  const lang = chosen === 'auto' ? browserLanguage() : chosen;
  if (lang !== 'en') {
    try {
      const [loaded] = await Promise.all([catalogues[lang](), fonts[lang]?.()]);
      catalogue = loaded.default;
      current = lang;
    } catch {
      // Without its catalogue (offline before it was ever fetched), English.
    }
  } else {
    catalogue = {};
    current = 'en';
  }
  plurals = new Intl.PluralRules(locale());
  document.documentElement.lang = locale();
}

/** Sets this device's language and reloads, so every word on screen changes at once. */
export function setLanguage(lang: Language | 'auto'): void {
  try {
    if (lang === 'auto') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, lang);
  } catch {
    // Storage off: nothing to keep it in.
  }
  location.reload();
}

function fill(text: string, vars?: Record<string, Value>): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name] ?? '') : whole));
}

/** The text in the reader's language, with `{name}` filled from `vars`; given an element (a link, bold words), the result is one too. */
export function t(english: string, vars?: Record<string, Value>): string;
export function t(english: string, vars: Record<string, ReactNode>): ReactNode;
export function t(english: string, vars?: Record<string, ReactNode>): ReactNode {
  const entry = catalogue[english];
  const text = typeof entry === 'string' && entry ? entry : english;
  if (!vars || !Object.values(vars).some((v) => isValidElement(v))) return fill(text, vars as Record<string, Value>);
  // Elements are put in among the words, wherever the language places them.
  const parts = text.split(/\{(\w+)\}/);
  return createElement(Fragment, null, ...parts.map((part, i) => (i % 2 === 0 ? part : part in vars ? vars[part] : `{${part}}`)));
}

/** A count's text in the reader's language: `{n}` is the count, written as the language writes numbers. */
export function tn(n: number, one: string, other: string, vars?: Record<string, Value>): string {
  const entry = catalogue[other];
  const all = { n: n.toLocaleString(locale()), ...vars };
  if (entry && typeof entry === 'object') {
    const form = entry[plurals.select(n)] ?? entry.other;
    if (form) return fill(form, all);
  }
  return fill(n === 1 ? one : other, all);
}

/**
 * A message from the server in the reader's language. The server writes in English; those of its messages that are
 * always the same are in the catalogues too (the test gathers them from the gateway's code), so they read here as
 * the rest of the app does. One that carries a name or a number comes with the message as written, `{name}` and all,
 * which is what is translated, and the values to fill it with. One that comes already filled, as a failure kept on a
 * calendar or a scheduled message is, is found by its form. A `{reason}` is often the server's own words too, and is
 * translated the same way.
 */
export function serverText(message: string, template?: string, vars?: Record<string, string>): string {
  // A message with names in it is translated as written with them, then filled.
  if (template && vars) {
    const entry = catalogue[template];
    return typeof entry === 'string' && entry ? fillSaid(entry, withReason(vars)) : tidied(message);
  }
  const entry = catalogue[message];
  if (typeof entry === 'string' && entry) return entry;
  for (const form of forms()) {
    const found = form.pattern.exec(message);
    if (found) return fillSaid(form.text, withReason(Object.fromEntries(form.names.map((name, i) => [name, found[i + 1]!]))));
  }
  return tidied(message);
}

/** A value that ends a sentence: with a full stop (the Hindi and Punjabi one too), a question or an exclamation mark. */
const ENDS_SENTENCE = /[.!?।]$/;

/**
 * Fills a server message. A value that ends its own sentence, as a reason often does ("The service answered 500."),
 * takes the place of the full stop after it rather than doubling it.
 */
function fillSaid(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(\w+)\}([.।])?/g, (whole, name: string, stop: string | undefined) => {
    if (!(name in vars)) return whole;
    const value = vars[name]!;
    return stop && ENDS_SENTENCE.test(value) ? value : value + (stop ?? '');
  });
}

/** A message as the server filled it, a doubled full stop made one; an ellipsis ("...") is left as it is. */
export const tidied = (message: string) => message.replace(/(?<!\.)([.!?।])\.(?=\s|$)/g, '$1');

const withReason = (vars: Record<string, string>) => ('reason' in vars ? { ...vars, reason: serverText(vars.reason!) } : vars);

/**
 * The catalogue's messages with `{names}` in them, as patterns that find one already filled in: the most fixed words
 * first, and none with too few to tell it apart, as `{name} ({address})` would match almost anything.
 */
let formsOf: { catalogue: Catalogue; forms: { pattern: RegExp; names: string[]; text: string }[] } | undefined;
function forms() {
  if (formsOf?.catalogue === catalogue) return formsOf.forms;
  const found = Object.entries(catalogue).flatMap(([english, text]) => {
    if (typeof text !== 'string' || !text) return [];
    const parts = english.split(/\{(\w+)\}/);
    const fixed = parts.filter((_, i) => i % 2 === 0).join('');
    if (parts.length === 1 || fixed.length < 16) return [];
    const source = parts.map((part, i) => (i % 2 === 0 ? part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '(.+?)')).join('');
    return [{ pattern: new RegExp(`^${source}$`, 's'), names: parts.filter((_, i) => i % 2 === 1), text, fixed: fixed.length }];
  });
  found.sort((a, b) => b.fixed - a.fixed);
  formsOf = { catalogue, forms: found };
  return found;
}
