import fr from '../../web/src/locales/fr.json' with { type: 'json' };
import hi from '../../web/src/locales/hi.json' with { type: 'json' };
import pa from '../../web/src/locales/pa.json' with { type: 'json' };

/**
 * The server's own words in a person's language: the mail Dakiya writes them (a new password link, a reminder, a
 * welcome) and notifications. The catalogues are the web app's, keyed by the English as written here, so one
 * translation serves both; its test fails on any text here without one. The language is the one each person's app
 * last said it uses (users.language); with none, English.
 */
export type Language = 'en' | 'fr' | 'hi' | 'pa';
type Entry = string | Partial<Record<Intl.LDMLPluralRule, string>>;
const CATALOGUES: Record<Exclude<Language, 'en'>, Record<string, Entry>> = { fr, hi, pa };
const LOCALES: Record<Language, string> = { en: 'en', fr: 'fr-CA', hi: 'hi-IN', pa: 'pa-IN' };

export const asLanguage = (value: unknown): Language => (value === 'fr' || value === 'hi' || value === 'pa' ? value : 'en');
export const localeOf = (lang: Language) => LOCALES[lang];

/** The first of Dakiya's languages a browser asks for (its Accept-Language), for pages read by people with no account here. */
export function fromAcceptLanguage(header: string | undefined): Language {
  for (const part of (header ?? '').split(',')) {
    const lang = part.split(';')[0]!.trim().toLowerCase().split('-')[0];
    if (lang === 'en' || lang === 'fr' || lang === 'hi' || lang === 'pa') return lang;
  }
  return 'en';
}

const fill = (text: string, vars?: Record<string, string | number>) =>
  vars ? text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole)) : text;

/** The text in this language, with `{name}` filled from `vars`. */
export function tr(lang: Language, english: string, vars?: Record<string, string | number>): string {
  const entry = lang === 'en' ? undefined : CATALOGUES[lang][english];
  return fill(typeof entry === 'string' && entry ? entry : english, vars);
}

/** A count's text in this language: `{n}` is the count, in the form the language uses for it. */
export function trn(lang: Language, n: number, one: string, other: string, vars?: Record<string, string | number>): string {
  const all = { n: n.toLocaleString(LOCALES[lang]), ...vars };
  const entry = lang === 'en' ? undefined : CATALOGUES[lang][other];
  if (entry && typeof entry === 'object') {
    const form = entry[new Intl.PluralRules(LOCALES[lang]).select(n)] ?? entry.other;
    if (form) return fill(form, all);
  }
  return fill(n === 1 ? one : other, all);
}

/**
 * One of the server's own messages, already written in English (a sync failure, why a message could not go), in this
 * language: found as it is, or by its form when it was filled with a name or a reason, as the apps find them.
 */
export function translated(lang: Language, message: string): string {
  if (lang === 'en') return message;
  const catalogue = CATALOGUES[lang];
  const entry = catalogue[message];
  if (typeof entry === 'string' && entry) return entry;
  for (const form of formsOf(lang)) {
    const found = form.pattern.exec(message);
    if (found) {
      const vars = Object.fromEntries(form.names.map((name, i) => [name, found[i + 1]!]));
      return fill(form.text, 'reason' in vars ? { ...vars, reason: translated(lang, vars.reason!) } : vars);
    }
  }
  return message;
}

/** The catalogue's messages with `{names}` in them as patterns, the most fixed words first; none with too few to tell apart. */
const forms = new Map<Language, { pattern: RegExp; names: string[]; text: string }[]>();
function formsOf(lang: Exclude<Language, 'en'>) {
  const known = forms.get(lang);
  if (known) return known;
  const found = Object.entries(CATALOGUES[lang]).flatMap(([english, text]) => {
    if (typeof text !== 'string' || !text) return [];
    const parts = english.split(/\{(\w+)\}/);
    const fixed = parts.filter((_, i) => i % 2 === 0).join('');
    if (parts.length === 1 || fixed.length < 16) return [];
    const source = parts.map((part, i) => (i % 2 === 0 ? part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '(.+?)')).join('');
    return [{ pattern: new RegExp(`^${source}$`, 's'), names: parts.filter((_, i) => i % 2 === 1), text, fixed: fixed.length }];
  });
  found.sort((a, b) => b.fixed - a.fixed);
  forms.set(lang, found);
  return found;
}
