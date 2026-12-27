// A measurement, not a test: one inbox of many messages on a stand-in mail server, loaded in full.
// Run from apps/gateway with the test database in the environment: COUNT=30000 npx tsx scripts/measure-large-inbox.mts
// It empties the test database before and after.
import { ImapFlow } from 'imapflow';
import hoodiecrow from 'hoodiecrow-imap';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect, migrate } from '../src/db.js';
import { ADMIN_AREAS, PERMISSION_AREAS } from '@dakiya/shared';

const COUNT = Number(process.env.COUNT ?? 30000);
const USER = 'you@example.com';
const PASS = 'mail-password';
const start = Date.parse('2023-10-01T00:00:00Z');
const span = Date.parse('2026-10-08T00:00:00Z') - start;
const date = (n: number) => new Date(start + (span * n) / COUNT).toUTCString().replace(/^\w+, (\d+) (\w+) (\d+) (\S+) GMT$/, '$1-$2-$3 $4 +0000');
// Every fifth message answers the one before it, so there are conversations to group.
const message = (n: number) =>
  `From: Sender ${n % 400} <s${n % 400}@example.com>\r\nTo: You <you@example.com>\r\nSubject: ${n % 5 === 1 ? 'Re: ' : ''}Topic ${n % 5 === 1 ? n - 1 : n} about invoices\r\n` +
  `Message-ID: <m${n}@example.com>\r\n${n % 5 === 1 ? `References: <m${n - 1}@example.com>\r\n` : ''}MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nBody of message ${n} with some words in it.\r\n`;

const imap = hoodiecrow({
  plugins: ['ID', 'SASL-IR', 'AUTH-PLAIN', 'NAMESPACE', 'IDLE', 'ENABLE', 'CONDSTORE', 'LITERALPLUS', 'UNSELECT', 'SPECIAL-USE', 'MOVE', 'UIDPLUS'],
  storage: {
    INBOX: { messages: Array.from({ length: COUNT }, (_, i) => ({ raw: message(i + 1), flags: i % 3 ? ['\\Seen'] : [], internaldate: date(i + 1) })) },
    '': { separator: '/', folders: { Sent: { 'special-use': '\\Sent' }, Trash: { 'special-use': '\\Trash' } } },
  },
  users: { [USER]: { password: PASS } },
});
await new Promise<void>((resolve) => imap.listen(0, '127.0.0.1', resolve));
const port = (imap.server.address() as AddressInfo).port;

const config = loadConfig({ ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL, LOG_LEVEL: 'silent', ALLOW_INSECURE_MAIL: 'true', SYNC_INTERVAL_SECONDS: '0', ALLOW_SIGNUP: 'true' });
const sql = connect(config.DATABASE_URL);
await migrate(sql);
await sql`TRUNCATE users CASCADE`;
const app = await buildApp({ config, sql, verify: async () => ({ ok: true }) });

const timed = async <T,>(label: string, work: () => Promise<T>): Promise<T> => {
  const began = performance.now();
  const result = await work();
  console.log(`${label.padEnd(58)} ${(performance.now() - began).toFixed(0).padStart(7)} ms`);
  return result;
};
// The first to sign up runs Dakiya and holds no mail; the second is an ordinary user, given everything an ordinary role can have.
await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { email: 'owner@example.com', password: 'a long password' } });
const everything = Object.fromEntries(PERMISSION_AREAS.map((area) => [area.id, ADMIN_AREAS.includes(area.id) ? 'none' : area.levels[area.levels.length - 1]]));
await sql`UPDATE roles SET permissions = ${sql.json(everything)}, is_default = true WHERE name = 'Member'`;
const signup = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { email: 'perf@example.com', password: 'a long password' } });
const cookie = `dk_session=${signup.cookies[0]!.value}`;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
const server = { host: '127.0.0.1', port, security: 'none' };
const added = await call('POST', '/api/accounts', { kind: 'imap', address: USER, displayName: 'You', color: '#8f8df5', username: USER, password: PASS, imap: server, smtp: server });
if (added.statusCode !== 201) throw new Error(added.body);
const id = added.json<{ account: { id: string } }>().account.id;
const sync = () => call('POST', `/api/accounts/${id}/sync`);
const loaded = async () => (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM emails`)[0]!.n;

console.log(`\n${COUNT} messages in one inbox\n`);
await timed('first sync (newest 500)', sync);
await call('PATCH', `/api/accounts/${id}`, { keep: 'all' });
await timed(`loading the rest in the background (${COUNT - 500} messages)`, async () => {
  for (;;) {
    const n = await loaded();
    if (n >= COUNT) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
});
await sql`ANALYZE`;
console.log(`loaded: ${await loaded()}\n`);

await timed('list, first page', () => call('GET', '/api/emails?view=inbox'));
await timed('list as conversations, first page', () => call('GET', '/api/emails?view=inbox&threads=1'));
const page = (await call('GET', '/api/emails?view=inbox&threads=1')).json<{ emails: { subject: string }[]; nextBefore?: string }>();
await timed('list as conversations, second page', () => call('GET', `/api/emails?view=inbox&threads=1&before=${encodeURIComponent(page.nextBefore!)}`));
await timed('typed search: invoices from:s37', () => call('GET', '/api/emails?q=' + encodeURIComponent('invoices from:s37')));
await timed('typed search: a rare word', () => call('GET', '/api/emails?q=' + encodeURIComponent('"Topic 12345 "')));
await timed('sync with nothing changed', sync);

const other = new ImapFlow({ host: '127.0.0.1', port, secure: false, auth: { user: USER, pass: PASS }, logger: false });
await other.connect();
await other.append('INBOX', message(COUNT + 1), []);
await timed('sync after one message arrives', sync);
let lock = await other.getMailboxLock('INBOX');
await other.messageFlagsAdd('100', ['\\Flagged'], { uid: true });
lock.release();
await timed('sync after one message is flagged elsewhere', sync);
lock = await other.getMailboxLock('INBOX');
await other.messageDelete('200', { uid: true });
lock.release();
await timed('sync after one message is deleted elsewhere', sync);
await other.logout();
const [check] = await sql<{ flagged: boolean; gone: boolean; n: number }[]>`
  SELECT (SELECT is_flagged FROM emails WHERE uid = 100) AS flagged, NOT EXISTS (SELECT 1 FROM emails WHERE uid = 200) AS gone, (SELECT count(*)::int FROM emails) AS n`;
console.log(`\nflag seen: ${check!.flagged}, deletion seen: ${check!.gone}, loaded now: ${check!.n} (expected ${COUNT})`);

await app.close();
// KEEP=1 leaves the loaded mail in the test database, to try queries against it by hand.
if (!process.env.KEEP) await sql`TRUNCATE users CASCADE`;
await sql.end();
imap.close();
process.exit(0);
