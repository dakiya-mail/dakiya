import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { androidRoot, hasAndroid, type Route, serverRoutes, skipPhone, sources, where } from './testing/shared-types.js';

/**
 * The gateway's routes against what the web app and the phone app ask of it, read from their sources. A call no route
 * answers is an app asking for something that is not there; a route neither app calls is something built and never
 * reached, or reached only from outside (listed below, each with why). It once found that the phone lacked
 * older mail, and that nothing called Check now.
 */

const root = join(import.meta.dirname, '../../..');
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** Routes no app calls by building their address, as something else calls them. Each must still exist. */
const OUTSIDE: Record<string, string> = {
  // Providers send the browser back here after signing in.
  'GET /api/auth/google/return': 'Google, after signing in with Google',
  'GET /api/accounts/google/return': 'Google, after adding a Gmail mailbox',
  'GET /api/contact-sources/google/callback': "Google, after allowing contacts or calendars (one address for both)",
  'GET /api/accounts/yahoo/callback': 'Yahoo, after adding a Yahoo mailbox',
  'POST /api/calendar-sources/microsoft/notify': "Microsoft's change notifications for a calendar",
  // Addresses the server itself gives in its answers, which the apps then load as pictures.
  'GET /api/contacts/:id/photo': "a contact's photo, given in the contact",
  'GET /api/accounts/:id/photo': "an account's picture, given in the account",
  'GET /api/auth/sign-ins/:id/photo': "a sign-in's picture, given in the list of sign-ins",
  'GET /api/senders/logo/:domain': "a sender's BIMI logo, given in senderLogos",
  'GET /api/senders/icon/:domain': "a sender's website icon, given in senderLogos",
  'GET /api/sender-pictures/simple-icons/:domain': 'a Simple Icons mark, given in senderLogos',
  'GET /api/sender-pictures/gravatar/:hash': 'a Gravatar, given in senderLogos',
  'GET /api/sender-pictures/domains/:domain/picture': "a domain's picture, given in senderLogos and the list of them",
  'GET /api/push/picture': "a sender's picture in a push notification, by a signed link in it",
  // Other programs.
  'GET /.well-known/assetlinks.json': 'Android, to know the app and this server are one',
  'GET /.well-known/${kind}': 'calendar and contacts apps finding /dav/',
  'PROPFIND /.well-known/${kind}': 'calendar and contacts apps finding /dav/',
  'POST /mcp': 'AI agents, over MCP',
  'GET /mcp': 'AI agents, told only POST is answered',
  'DELETE /mcp': 'AI agents, told only POST is answered',
};
/**
 * Routes the phone app is about to use: made here first, as its repository's checks need them to be there. 'METHOD /path',
 * taken off once the phone calls them.
 */
const COMING: string[] = [];
/** The apps' own helpers that always ask by one method, given the address. */
const WRAPPERS: Record<'web' | 'android', Record<string, Method>> = {
  web: { useAiRequest: 'POST', useOfflineMailMutation: 'POST' },
  android: { streamUp: 'POST' },
};
/** CalDAV and CardDAV: answered for calendar and contacts apps, every method. */
const isDav = (path: string) => path === '/dav/*';

/** A string literal's text from its opening quote, with what is put in it (`${…}`, `$name`) marked §, and a query left off. */
function literal(src: string, start: number, kotlin: boolean): string {
  const quote = src[start]!;
  let out = '';
  let i = start + 1;
  for (; i < src.length; i++) {
    const c = src[i]!;
    if (c === '\\') { i++; continue; }
    if (c === quote || c === '\n') break;
    if (c === '$' && src[i + 1] === '{') {
      let depth = 0;
      let j = i + 1;
      for (; j < src.length; j++) {
        if (src[j] === '{') depth++;
        else if (src[j] === '}' && --depth === 0) break;
      }
      const inside = src.slice(i + 2, j);
      // Only a query is put on here (`${found ? '?found=1' : ''}`): it is not part of the path.
      out += /['"`]\?/.test(inside) ? '' : '§';
      i = j;
      continue;
    }
    if (kotlin && c === '$' && /[A-Za-z_]/.test(src[i + 1] ?? '')) {
      while (/[\w.]/.test(src[i + 1] ?? '')) i++;
      out += '§';
      continue;
    }
    out += c;
  }
  // Something added after it (`"/api/smime/contacts/" + encoded`) is one more part of the path.
  if (out.endsWith('/') && /^\s*\+/.test(src.slice(i + 1, i + 8))) out += '§';
  return out.split('?')[0]!;
}

/** A path as segments to compare: a route's `:name` and an app's § are each one segment, or part of one. */
const shape = (path: string) => path.replace(/:[A-Za-z_]\w*/g, '§').replace(/\$\{[^}]*\}/g, '§').replace(/§+/g, '§');
function same(route: string, call: string): boolean {
  if (route.endsWith('/*')) return call.startsWith(route.slice(0, -1));
  const a = shape(route).split('/');
  const b = shape(call).replace(/\/$/, '').split('/');
  if (a.length !== b.length) return false;
  const fits = (x: string, y: string) => x === y || new RegExp(`^${x.split('§').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`).test(y.replace(/§/g, 'x'));
  return a.every((x, i) => fits(x, b[i]!) || fits(b[i]!, x));
}

interface Call { method: Method; path: string; at: string; app: 'web' | 'android' }

/** Every address under /api/ the app builds, with the method it is asked by. */
function appCalls(app: 'web' | 'android'): Call[] {
  const kotlin = app === 'android';
  const files = kotlin ? sources(join(androidRoot, 'app/src/main'), /\.kt$/) : sources(join(root, 'apps/web/src'), /\.tsx?$/);
  const calls: Call[] = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(kotlin ? /"(?=\/api\/)/g : /['"`](?=\/api\/)/g)) {
      const path = literal(src, m.index, kotlin);
      // A beginning compared with (`url.startsWith('/api/')`) or a cookie's path: not a call.
      if (path.endsWith('/')) continue;
      const lineStart = src.lastIndexOf('\n', m.index) + 1;
      // What is said before it on its line (or on the line before, for a call spread over lines), and after it up to the end of the statement.
      let before = src.slice(lineStart, m.index);
      if (!before.trim()) before = src.slice(src.lastIndexOf('\n', lineStart - 2) + 1, lineStart);
      const after = src.slice(m.index, m.index + 400).split(/\n\s*\n|;\n|\)\n\s*\n/)[0]!;
      const named = kotlin
        ? [...before.matchAll(/\b(get|post|put|patch|delete|postEmpty|getBytes)\b(?:<[^(]*>)?\(|(?:raw|send)\("(\w+)"/g)].map((x) => x[2] ?? (x[1] === 'postEmpty' ? 'POST' : x[1] === 'getBytes' ? 'GET' : x[1]!))
        : [...before.matchAll(/'(GET|POST|PUT|PATCH|DELETE)'/g)].map((x) => x[1]!);
      const later = kotlin ? /\.(post|put|patch|delete)\(/.exec(after)?.[1] : /method:\s*'(\w+)'/.exec(after)?.[1];
      const wrapped = Object.entries(WRAPPERS[app]).filter(([name]) => before.includes(`${name}(`) || before.includes(`${name}<`)).map(([, method]) => method);
      const method = (named.at(-1) ?? wrapped[0] ?? later ?? 'GET').toUpperCase() as Method;
      if (!METHODS.includes(method)) continue;
      calls.push({ method, path, at: where(file, src, m.index), app });
    }
  }
  return calls;
}

describe('the routes the apps call', () => {
  const routes = serverRoutes();
  const web = appCalls('web');
  const phone = hasAndroid ? appCalls('android') : [];
  const calls = [...web, ...phone];
  const unanswered = (asked: Call[]) => asked.filter((c) => !routes.some((r) => r.method === c.method && same(r.path, c.path))).map((c) => `${c.app}: ${c.method} ${c.path} (${c.at})`);

  it('finds the routes and the calls', () => {
    // Read wrongly, the comparison would pass for nothing: there are hundreds of each.
    expect(routes.length).toBeGreaterThan(300);
    expect(web.length).toBeGreaterThan(250);
    if (hasAndroid) expect(phone.length).toBeGreaterThan(150);
    expect(routes.find((r) => r.method === 'POST' && r.path === '/api/emails/older')).toBeTruthy();
  });

  it('are all answered by the gateway', () => {
    expect(unanswered(web)).toEqual([]);
  });

  it.skipIf(skipPhone)('are all answered by the gateway, those of the phone app too', () => {
    expect(unanswered(phone)).toEqual([]);
  });

  // Some routes only the phone asks for, so this needs both.
  it.skipIf(skipPhone)('cover every route, but for those called from outside the apps', () => {
    const outside = (r: Route) => isDav(r.path) || `${r.method} ${r.path}` in OUTSIDE || COMING.includes(`${r.method} ${r.path}`);
    const uncalled = routes.filter((r) => !outside(r) && !calls.some((c) => c.method === r.method && same(r.path, c.path))).map((r) => `${r.method} ${r.path} (${r.at})`);
    expect(uncalled).toEqual([]);
    // One listed as called from outside that is gone, or that an app now calls, is taken off the list.
    const stale = Object.keys(OUTSIDE).filter((key) => {
      const [method, path] = key.split(' ') as [string, string];
      const route = routes.find((r) => r.method === method && r.path === path);
      return !route || calls.some((c) => c.method === method && same(path, c.path));
    });
    expect(stale).toEqual([]);
  });
});
