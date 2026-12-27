import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * The types the server and the apps share (packages/shared/src/index.ts), read from their source for the tests that
 * compare them with the phone's models and with what the server sends. A small reader, as TypeScript 7 has no compiler
 * API to ask: interfaces, aliases, unions, intersections, Omit, Pick, Partial and Record, which is what the file uses.
 */

export const root = join(import.meta.dirname, '../../../..');

/**
 * The phone app's code, which is a repository of its own (dakiya-android): beside this one, or where DAKIYA_ANDROID says.
 * The tests that compare the two are left out without it; the check "Works with the phone app" fails if they are.
 */
export const androidRoot = process.env.DAKIYA_ANDROID ?? join(root, '../dakiya-android');
export const hasAndroid = existsSync(join(androidRoot, 'app/src/main'));
/** Left out, but for listing every test there is (scripts/checks.mjs). */
export const skipPhone = !hasAndroid && !process.env.DAKIYA_LISTING;

export type Kind = 'string' | 'number' | 'boolean' | 'list' | 'object' | 'unknown';
export interface Field { name: string; optional: boolean; type: string }

/** Splits at commas or semicolons not inside brackets, braces, generics or strings. */
export function topLevel(text: string, by: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let part = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\') { part += c + (text[++i] ?? ''); continue; }
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'" || c === '`') quote = c;
    else if ('([{<'.includes(c)) depth++;
    else if (')]}'.includes(c) || (c === '>' && text[i - 1] !== '=' && text[i - 1] !== '-')) depth--;
    else if (depth === 0 && by.includes(c)) { out.push(part); part = ''; continue; }
    part += c;
  }
  out.push(part);
  return out.map((p) => p.trim()).filter(Boolean);
}
/** The text from an opening bracket to its match. */
export function block(text: string, open: number): string {
  const pairs: Record<string, string> = { '(': ')', '{': '}' };
  const close = pairs[text[open]!]!;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++;
    else if (text[i] === close && --depth === 0) return text.slice(open + 1, i);
  }
  throw new Error(`no end to the bracket at ${open}`);
}
export const withoutComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

// ---- The shared types ----

const shared = withoutComments(readFileSync(join(root, 'packages/shared/src/index.ts'), 'utf8'));
export const interfaces = new Map<string, { extends: string[]; fields: Field[] }>();
export const aliases = new Map<string, string>();
function members(body: string): Field[] {
  return topLevel(body, ';,').flatMap((member) => {
    // `[key: string]: T`: any other field, of that type.
    const index = /^\[\s*\w+\s*:\s*string\s*\]\s*:\s*([\s\S]+)$/.exec(member);
    if (index) return [{ name: '*', optional: true, type: index[1]!.trim() }];
    const m = /^(?:readonly\s+)?['"]?(\w+)['"]?(\?)?\s*:\s*([\s\S]+)$/.exec(member);
    return m ? [{ name: m[1]!, optional: Boolean(m[2]), type: m[3]!.trim() }] : [];
  });
}
for (const m of shared.matchAll(/export interface (\w+)(?:<[^>]*>)?(?:\s+extends\s+([^{]+))?\s*\{/g)) {
  interfaces.set(m[1]!, { extends: m[2] ? topLevel(m[2], ',') : [], fields: members(block(shared, m.index + m[0].length - 1)) });
}
for (const m of shared.matchAll(/export type (\w+)(?:<[^>]*>)?\s*=\s*/g)) {
  let i = m.index + m[0].length;
  let depth = 0;
  for (; i < shared.length; i++) {
    const c = shared[i]!;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ';' && depth === 0) break;
  }
  aliases.set(m[1]!, shared.slice(m.index + m[0].length, i).trim());
}

/** A shared type's fields, those it extends or is made of included; undefined when it is not an object. */
export function fieldsOf(type: string, seen = new Set<string>()): Field[] | undefined {
  type = type.trim();
  if (seen.has(type)) return [];
  seen.add(type);
  const named = /^(\w+)(?:<.*>)?$/.exec(type)?.[1];
  if (named && interfaces.has(named)) {
    const found = interfaces.get(named)!;
    return [...found.extends.flatMap((e) => fieldsOf(e, seen) ?? []), ...found.fields];
  }
  if (named && aliases.has(named)) return fieldsOf(aliases.get(named)!, seen);
  const omitted = /^(Omit|Pick)<(\w+),\s*([^>]+)>$/.exec(type);
  if (omitted) {
    const names = [...omitted[3]!.matchAll(/'(\w+)'/g)].map((x) => x[1]!);
    return fieldsOf(omitted[2]!, seen)?.filter((f) => (omitted[1] === 'Omit') !== names.includes(f.name));
  }
  if (type.startsWith('Partial<')) return fieldsOf(type.slice(8, -1), seen)?.map((f) => ({ ...f, optional: true }));
  const parts = topLevel(type, '&');
  if (parts.length > 1) return parts.flatMap((p) => fieldsOf(p, seen) ?? []);
  // One shape or another: any field of either, none required.
  const either = topLevel(type, '|').filter((t) => t !== 'null' && t !== 'undefined');
  if (either.length > 1) {
    const each = either.map((t) => fieldsOf(t, new Set(seen)));
    if (!each.every(Boolean)) return undefined;
    // A field every shape has, required in each, is required.
    return each.flatMap((f) => f!.map((x) => ({ ...x, optional: x.optional || !each.every((other) => other!.some((y) => y.name === x.name && !y.optional)) })));
  }
  if (type.startsWith('{')) return members(block(type, 0));
  return undefined;
}

/** What JSON a shared type is, and the type of its items or its own name when it has one. */
export function tsKind(type: string, depth = 0): { kind: Kind; inner?: string } {
  const alternatives = topLevel(type.trim(), '|').filter((t) => t !== 'null' && t !== 'undefined');
  if (alternatives.length === 0 || depth > 10) return { kind: 'unknown' };
  const kinds = alternatives.map((t): { kind: Kind; inner?: string } => {
    if (/^(string|`.*`|'.*'|".*")$/.test(t)) return { kind: 'string' };
    if (/^(number|-?\d+(\.\d+)?)$/.test(t)) return { kind: 'number' };
    if (/^(boolean|true|false)$/.test(t)) return { kind: 'boolean' };
    if (t.endsWith('[]')) return { kind: 'list', inner: t.slice(0, -2).replace(/^\((.*)\)$/, '$1') };
    const array = /^(?:Readonly)?Array<(.+)>$/.exec(t);
    if (array) return { kind: 'list', inner: array[1]! };
    if (t.startsWith('Record<') || t.startsWith('{') || t.startsWith('Partial<') || t.startsWith('Omit<') || t.startsWith('Pick<')) return { kind: 'object', inner: t };
    const named = /^(\w+)(?:<.*>)?$/.exec(t)?.[1];
    if (named && interfaces.has(named)) return { kind: 'object', inner: t };
    if (named && aliases.has(named)) {
      const resolved = tsKind(aliases.get(named)!, depth + 1);
      return resolved.kind === 'object' && !resolved.inner?.startsWith('Record<') ? { kind: 'object', inner: t } : resolved;
    }
    return { kind: 'unknown' };
  });
  const first = kinds[0]!;
  if (!kinds.every((k) => k.kind === first.kind)) return { kind: 'unknown' };
  // One object or another: compared with either.
  return first.kind === 'object' && alternatives.length > 1 ? { kind: 'object', inner: alternatives.join(' | ') } : first;
}

// ---- A JSON value against a type ----

/** Names the checker does not know (a type the web keeps to itself), so a test can say how much it really checked. */
export const unknownTypes = new Set<string>();

/**
 * What is wrong with a value as the given type, each as "where: what". A field a shared type does not name is wrong
 * too: the type is behind the server, and the apps would never see it. A type written out where it is used
 * (`{ id: string }`) may name only what that place reads. Lists are checked to their 20th item.
 */
export function check(value: unknown, type: string, at = 'reply', depth = 0): string[] {
  type = type.trim().replace(/^\((.*)\)$/s, '$1');
  if (depth > 30) return [];
  const alternatives = topLevel(type, '|');
  if (alternatives.length > 1) {
    const tried = alternatives.map((t) => check(value, t, at, depth + 1));
    const fits = tried.find((p) => p.length === 0);
    if (fits) return [];
    // None fits: the nearest one's problems say most.
    return tried.reduce((a, b) => (b.length < a.length ? b : a));
  }
  const t = alternatives[0] ?? type;
  const what = value === null ? 'null' : Array.isArray(value) ? 'a list' : typeof value;
  const wrong = (expected: string) => [`${at}: ${what}${typeof value === 'string' || typeof value === 'number' ? ` ${JSON.stringify(value)}` : ''}, not ${expected}`];
  if (t === 'unknown' || t === 'any' || t === 'void' || t === 'object') return [];
  if (t === 'null') return value === null ? [] : wrong('null');
  if (t === 'undefined') return value === undefined ? [] : wrong('left out');
  if (t === 'string' || t.startsWith('`')) return typeof value === 'string' ? [] : wrong('text');
  if (/^'.*'$|^".*"$/.test(t)) return value === t.slice(1, -1) ? [] : wrong(t);
  if (t === 'number') return typeof value === 'number' ? [] : wrong('a number');
  if (/^-?\d+(\.\d+)?$/.test(t)) return value === Number(t) ? [] : wrong(t);
  if (t === 'boolean') return typeof value === 'boolean' ? [] : wrong('true or false');
  if (t === 'true' || t === 'false') return value === (t === 'true') ? [] : wrong(t);
  const list = t.endsWith('[]') ? t.slice(0, -2) : /^(?:Readonly)?Array<(.+)>$/s.exec(t)?.[1];
  if (list !== undefined) {
    if (!Array.isArray(value)) return wrong('a list');
    return value.slice(0, 20).flatMap((item, i) => check(item, list, `${at}[${i}]`, depth + 1));
  }
  const record = /^Record<\s*([^,]+),\s*([\s\S]+)>$/.exec(t);
  if (record) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return wrong('an object');
    return Object.entries(value).flatMap(([k, v]) => [...check(k, record[1]!, `${at} key ${JSON.stringify(k)}`, depth + 1), ...check(v, record[2]!, `${at}.${k}`, depth + 1)]);
  }
  const named = /^(\w+)$/.exec(t)?.[1];
  if (named && !interfaces.has(named) && aliases.has(named)) return check(value, aliases.get(named)!, at, depth + 1);
  const fields = fieldsOf(t);
  if (!fields) {
    unknownTypes.add(t);
    return [];
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return wrong('an object');
  const held = value as Record<string, unknown>;
  const problems: string[] = [];
  const anyOther = fields.find((f) => f.name === '*');
  for (const field of fields) {
    if (field.name === '*') continue;
    const v = held[field.name];
    if (v === undefined) {
      if (!field.optional && !topLevel(field.type, '|').includes('undefined')) problems.push(`${at}.${field.name}: left out, but required`);
      continue;
    }
    problems.push(...check(v, field.type, `${at}.${field.name}`, depth + 1));
  }
  for (const [k, v] of Object.entries(held)) {
    if (fields.some((f) => f.name === k)) continue;
    if (anyOther) problems.push(...check(v, anyOther.type, `${at}.${k}`, depth + 1));
    else if (/^\w+$/.test(t)) problems.push(`${at}.${k}: sent, but not in ${t.length > 60 ? `${t.slice(0, 60)}…` : t}`);
  }
  return problems;
}

// ---- Where the apps say what they expect back ----

/** A path as segments to compare: a route's `:name` and an app's § are each one segment, or part of one. */
const shape = (path: string) => path.replace(/:[A-Za-z_]\w*/g, '§').replace(/\$\{[^}]*\}/g, '§').replace(/§+/g, '§');
/** Whether an app's address (with § for what is put in it) is one a route answers. */
export function sameRoute(route: string, call: string): boolean {
  if (route.endsWith('/*')) return call.startsWith(route.slice(0, -1));
  const a = shape(route).split('/');
  const b = shape(call).replace(/\/$/, '').split('/');
  if (a.length !== b.length) return false;
  const fits = (x: string, y: string) => x === y || new RegExp(`^${x.split('§').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`).test(y.replace(/§/g, 'x'));
  return a.every((x, i) => fits(x, b[i]!) || fits(b[i]!, x));
}

/** A template or quoted string's text from its opening quote, with what is put in it marked §, and a query left off. */
export function pathAt(src: string, start: number): string {
  const quote = src[start]!;
  let out = '';
  for (let i = start + 1; i < src.length; i++) {
    const c = src[i]!;
    if (c === quote || c === '\n') break;
    if (c === '$' && src[i + 1] === '{') {
      let depth = 0;
      let j = i + 1;
      for (; j < src.length; j++) {
        if (src[j] === '{') depth++;
        else if (src[j] === '}' && --depth === 0) break;
      }
      out += /['"`]\?/.test(src.slice(i + 2, j)) ? '' : '§';
      i = j;
      continue;
    }
    out += c;
  }
  return out.split('?')[0]!;
}

/** The web app's source files. */
function webFiles(dir = join(root, 'apps/web/src')): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return webFiles(path);
    return /\.tsx?$/.test(e.name) && !/\.test\./.test(e.name) ? [path] : [];
  });
}

/** What the web app expects back from each call it makes: `request<Type>('METHOD', '/api/…')`, or either of two addresses. */
export function webReplyTypes(): { method: string; path: string; type: string; at: string }[] {
  const out: { method: string; path: string; type: string; at: string }[] = [];
  for (const f of webFiles()) {
    const src = withoutComments(readFileSync(f, 'utf8'));
    for (const m of src.matchAll(/\brequest<([\s\S]{1,400}?)>\(\s*'(GET|POST|PUT|PATCH|DELETE)',\s*/g)) {
      // The address argument: up to the comma or bracket that ends it.
      const start = m.index + m[0].length;
      let end = start;
      for (let depth = 0, quote = ''; end < src.length; end++) {
        const c = src[end]!;
        if (quote) { if (c === quote) quote = ''; else if (c === '$' && src[end + 1] === '{') depth++; else if (c === '}' && depth > 0) depth--; continue; }
        if (c === "'" || c === '"' || c === '`') quote = c;
        else if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) { if (depth-- === 0) break; }
        else if (c === ',' && depth === 0) break;
      }
      const argument = src.slice(start, end);
      for (const literal of argument.matchAll(/['`](?=\/api\/)/g)) {
        const path = pathAt(argument, literal.index);
        out.push({ method: m[2]!, path, type: m[1]!.trim(), at: `${f.slice(root.length + 1)}:${src.slice(0, m.index).split('\n').length}` });
      }
    }
  }
  return out;
}

// ---- The gateway's routes ----

/** Source files under a folder, tests and builds left out. */
export function sources(dir: string, ext: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return ['node_modules', 'build', 'dist', 'test', 'androidTest'].includes(entry.name) ? [] : sources(path, ext);
    return ext.test(entry.name) && !/\.test\.|Test\.kt$/.test(entry.name) ? [path] : [];
  });
}
export const where = (file: string, src: string, at: number) => `${relative(root, file)}:${src.slice(0, at).split('\n').length}`;

export interface Route { method: string; path: string; at: string }
/** Every route the gateway declares, read from its source. */
export function serverRoutes(): Route[] {
  const routes: Route[] = [];
  for (const file of sources(join(root, 'apps/gateway/src'), /\.ts$/)) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\b\w+\.(get|post|put|patch|delete)(?:<(?:[^<>]|<[^<>]*>)*>)?\(\s*(['`])(\/(?:api|dav|mcp|\.well-known)[^'`]*)\2/g)) {
      routes.push({ method: m[1]!.toUpperCase(), path: m[3]!, at: where(file, src, m.index) });
    }
    for (const m of src.matchAll(/\.route\(\{\s*method:\s*(\[[^\]]*\]|'\w+')[\s\S]{0,40}?url:\s*(['`])([^'`]*)\2/g)) {
      for (const method of m[1]!.match(/\w+/g)!) routes.push({ method, path: m[3]!, at: where(file, src, m.index) });
    }
  }
  return routes;
}

/**
 * The route that answers an app's address (§ for what the app puts in it): a route's parameter takes anything, its
 * fixed parts only themselves, and of the routes that fit, the one with most fixed parts answers (as Fastify chooses).
 */
export function routeFor(method: string, path: string, routes: Route[]): Route | undefined {
  const asked = path.replace(/\/$/, '').split('/');
  const fitting = routes.filter((r) => {
    if (r.method !== method) return false;
    if (r.path.endsWith('/*')) return path.startsWith(r.path.slice(0, -1));
    const parts = r.path.split('/');
    return parts.length === asked.length && parts.every((part, i) => part.startsWith(':') || part === asked[i]);
  });
  const fixed = (r: Route) => r.path.split('/').filter((part) => !part.startsWith(':') && part !== '*').length;
  return fitting.sort((a, b) => fixed(b) - fixed(a))[0];
}
