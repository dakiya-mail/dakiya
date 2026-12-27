import { renewPush } from './push';
import type { CollisionError, EmailDetailResponse, EmailListResponse, EmailSummary, FlagsRequest, SendRequest, TagsResponse, User } from '@dakiya/shared';
import { dehydrate, hydrate, type DehydratedState, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { ApiRequestError, fetchEmail, request, signedHere } from './api';
import { getPrefs } from './prefs';
import { tabUser } from './sign-ins';

/**
 * Mail without a connection, when "Keep mail on this device" is on:
 *  - what has been loaded (lists, open messages, folders, contacts) is kept in the browser's IndexedDB and put back
 *    when Dakiya opens, so it can be read with no connection;
 *  - the newest messages of the inbox are fetched ahead, so they can be read even if they were never opened;
 *  - a message sent with no connection waits here and goes out once the connection is back;
 *  - moving, deleting, archiving, snoozing and flagging done with no connection show at once, wait here, and are
 *    done on the server, in order, once the connection is back;
 *  - searching with no connection looks through the mail held in the browser.
 * All of it belongs to whoever is signed in, and is wiped when they sign out or turn the setting off.
 */

const DB_NAME = 'dakiya-offline';
const CACHE = 'cache';
const OUTBOX = 'outbox';
const ACTIONS = 'actions';
/** Kinds of data kept for reading offline; everything else (admin pages, activity, search results) is fetched fresh. */
const KEPT = new Set(['me', 'accounts', 'identities', 'mailboxes', 'emails', 'email', 'drafts', 'contacts', 'contact-groups', 'calendars', 'events', 'senders', 'templates', 'saved-searches', 'tags']);
/** Open messages kept, newest first. */
const KEPT_MESSAGES = 300;
/** How many of the newest inbox messages are fetched ahead. */
const AHEAD = 40;

/** Something done to mail while offline, waiting to be done on the server: the request it would have made. */
export interface QueuedAction {
  id?: number;
  /** How often the server has failed at it. */
  tries?: number;
  userId: string;
  method: 'POST';
  path: string;
  body: unknown;
  queuedAt: string;
}

/** A message written while offline, waiting to be sent. */
export interface QueuedSend {
  id?: number;
  userId: string;
  body: SendRequest;
  queuedAt: string;
  /** Why the server refused it, once it has tried. */
  error?: string;
}

/**
 * Whether what waits should be tried again later rather than taken as refused: no connection, signed out for now, too
 * many requests, or something in front of Dakiya answering while it restarts (its own answers always say a reason).
 */
const notYet = (err: unknown) => err instanceof ApiRequestError && ([0, 401, 408, 429, 503, 504].includes(err.status) || (err.status >= 500 && err.code === 'error'));
/** A change the server itself fails at is tried this many times, half a minute apart, so one that never works does not hold up the rest for good. */
const MAX_TRIES = 20;

let database: Promise<IDBDatabase> | undefined;

function db(): Promise<IDBDatabase> {
  database ??= new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 2);
    open.onupgradeneeded = (event) => {
      if (event.oldVersion < 1) {
        open.result.createObjectStore(CACHE);
        open.result.createObjectStore(OUTBOX, { keyPath: 'id', autoIncrement: true });
      }
      if (event.oldVersion < 2) open.result.createObjectStore(ACTIONS, { keyPath: 'id', autoIncrement: true });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return database;
}

async function run<T>(store: string, mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const tx = (await db()).transaction(store, mode);
  const req = work(tx.objectStore(store));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

const available = () => typeof indexedDB !== 'undefined';

// --- What the offline banner shows ----------------------------------------------------------------------------

interface Status {
  online: boolean;
  /** Messages waiting to be sent. */
  waiting: QueuedSend[];
  /** Changes to mail waiting to be made on the server. */
  actions: number;
}

let status: Status = { online: typeof navigator === 'undefined' ? true : navigator.onLine, waiting: [], actions: 0 };
const listeners = new Set<() => void>();
function setStatus(patch: Partial<Status>) {
  status = { ...status, ...patch };
  for (const listener of listeners) listener();
}

export function useOfflineStatus(): Status {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => status,
  );
}

// --- Keeping mail ---------------------------------------------------------------------------------------------

/** Whose mail was put back when the page opened. */
let restoredFor: string | undefined;

/** What is kept stays loaded: unused for five minutes it would otherwise be let go, and then be kept no more. */
function keepLoaded(client: QueryClient): void {
  for (const kind of KEPT) client.setQueryDefaults([kind], { gcTime: Infinity });
}

/** Puts back what was kept, before anything is drawn. Then, if there is a connection, everything is fetched fresh. */
export async function restore(client: QueryClient): Promise<void> {
  if (!available() || !getPrefs().offlineMail) return;
  try {
    keepLoaded(client);
    const kept = await run<{ userId?: string; state: DehydratedState } | undefined>(CACHE, 'readonly', (store) => store.get('current'));
    // Someone else's of this browser's sign-ins: not this tab's to show.
    if (!kept || (tabUser() && kept.userId !== tabUser())) return;
    hydrate(client, kept.state);
    restoredFor = kept.userId;
  } catch {
    // Nothing kept, or the browser will not keep anything: open as usual.
  }
}

async function save(client: QueryClient): Promise<void> {
  if (!getPrefs().offlineMail) return;
  const me = client.getQueryData<User | null>(['me']);
  if (me === undefined) return;
  // Signed out, or the session ended: what was kept is no longer anyone's to read.
  if (me === null) return forgetMail();
  // Only the newest open messages, so what is kept stays a sensible size.
  const messages = new Set(
    client
      .getQueryCache()
      .findAll({ queryKey: ['email'] })
      .filter((q) => q.state.status === 'success')
      .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
      .slice(0, KEPT_MESSAGES)
      .map((q) => q.queryHash),
  );
  keepLoaded(client);
  client.removeQueries({ queryKey: ['email'], type: 'inactive', predicate: (query) => query.state.status === 'success' && !messages.has(query.queryHash) });
  const state = dehydrate(client, {
    shouldDehydrateQuery: (query) => {
      const kind = String(query.queryKey[0]);
      if (query.state.status !== 'success' || !KEPT.has(kind)) return false;
      if (kind === 'email') return messages.has(query.queryHash);
      // Lists, but not search results.
      if (kind === 'emails') return query.queryKey[3] === '';
      return true;
    },
  });
  await run(CACHE, 'readwrite', (store) => store.put({ userId: me.id, savedAt: new Date().toISOString(), state }, 'current'));
}

/**
 * Wipes the mail kept on this device. Messages waiting to be sent stay, unless `everything`. Given someone, only
 * theirs goes: others signed in in this browser keep what is waiting for them.
 */
export async function forgetMail(everything = false, userId?: string): Promise<void> {
  if (!available()) return;
  const kept = userId ? await run<{ userId: string } | undefined>(CACHE, 'readonly', (store) => store.get('current')).catch(() => undefined) : undefined;
  if (!userId || !kept || kept.userId === userId) await run(CACHE, 'readwrite', (store) => store.clear()).catch(() => {});
  if (everything) {
    for (const name of [OUTBOX, ACTIONS]) {
      if (!userId) {
        await run(name, 'readwrite', (store) => store.clear()).catch(() => {});
        continue;
      }
      const all = await run<{ id: number; userId: string }[]>(name, 'readonly', (store) => store.getAll()).catch(() => []);
      for (const item of all.filter((i) => i.userId === userId)) await run(name, 'readwrite', (store) => store.delete(item.id)).catch(() => {});
    }
    setStatus({ waiting: [], actions: 0 });
  }
}

/** Fetches the newest inbox messages that have not been opened, so they can be read offline too. */
async function fetchAhead(client: QueryClient, list: InfiniteData<EmailListResponse> | undefined): Promise<void> {
  const ids = (list?.pages[0]?.emails ?? []).slice(0, AHEAD).map((e) => e.id);
  for (const id of ids) {
    if (!status.online || !getPrefs().offlineMail) return;
    if (client.getQueryData(['email', id])) continue;
    await fetchEmail(client, id).catch(() => {});
  }
}

// --- Acting on mail offline -------------------------------------------------------------------------------------

/** What a change to mail does to the messages on screen, so it shows at once. */
export type LocalChange = { ids: string[]; flags: FlagsRequest } | { ids: string[]; gone: true } | { ids: string[]; tags: { add?: string[]; remove?: string[] } };

/** A message's tags with some put on and some taken off, absent when none are left. */
function retagged(email: EmailSummary, change: { add?: string[]; remove?: string[] }): EmailSummary {
  const { tags: _old, ...rest } = email;
  const tags = [...new Set([...(email.tags ?? []), ...(change.add ?? [])])].filter((t) => !change.remove?.includes(t)).sort();
  return tags.length ? { ...rest, tags } : rest;
}

/** Changes the messages held in the browser as the server would: flags set, tags changed, or taken out of their lists. */
export function applyLocally(client: QueryClient, change: LocalChange): void {
  const ids = new Set(change.ids);
  const touch = (email: EmailSummary): EmailSummary =>
    !ids.has(email.id)
      ? email
      : 'flags' in change
        ? { ...email, ...(change.flags.unread !== undefined ? { isUnread: change.flags.unread } : {}), ...(change.flags.flagged !== undefined ? { isFlagged: change.flags.flagged } : {}) }
        : 'tags' in change
          ? retagged(email, change.tags)
          : email;
  client.setQueriesData<InfiniteData<EmailListResponse>>({ queryKey: ['emails'] }, (data) =>
    data?.pages
      ? { ...data, pages: data.pages.map((page) => ({ ...page, emails: 'gone' in change ? page.emails.filter((e) => !ids.has(e.id)) : page.emails.map(touch) })) }
      : data,
  );
  if (!('gone' in change)) {
    client.setQueriesData<EmailDetailResponse>({ queryKey: ['email'] }, (data) =>
      data?.email ? { ...data, email: { ...data.email, ...touch(data.email) }, thread: data.thread.map(touch) } : data,
    );
  }
}

async function countActions(userId: string): Promise<number> {
  if (!available()) return 0;
  const all = await run<QueuedAction[]>(ACTIONS, 'readonly', (store) => store.getAll()).catch(() => []);
  return all.filter((item) => item.userId === userId).length;
}

/** Keeps a change to mail to make on the server once there is a connection again, and shows it now. */
export async function actLater(client: QueryClient, action: Omit<QueuedAction, 'userId' | 'queuedAt'>, change: LocalChange): Promise<void> {
  const userId = client.getQueryData<User | null>(['me'])?.id;
  if (!userId || !available()) throw new ApiRequestError(0, 'unreachable', 'Cannot reach the Dakiya server.');
  await run(ACTIONS, 'readwrite', (store) => store.add({ ...action, userId, queuedAt: new Date().toISOString() } satisfies QueuedAction));
  applyLocally(client, change);
  setStatus({ actions: await countActions(userId) });
}

let acting = false;

/**
 * Makes the waiting changes on the server, in the order they were made. One the server refuses (the message was
 * deleted elsewhere meanwhile, say) is dropped: there is nothing left for it to do.
 */
async function actWaiting(client: QueryClient, userId: string): Promise<void> {
  if (acting || !available()) return;
  acting = true;
  let done = 0;
  try {
    const all = (await run<QueuedAction[]>(ACTIONS, 'readonly', (store) => store.getAll()).catch(() => [])).filter((a) => a.userId === userId);
    for (const action of all) {
      try {
        await request(action.method, action.path, action.body);
      } catch (err) {
        if (notYet(err)) break;
        const tries = (action.tries ?? 0) + 1;
        if (err instanceof ApiRequestError && err.status >= 500 && tries < MAX_TRIES) {
          await run(ACTIONS, 'readwrite', (store) => store.put({ ...action, tries }));
          break;
        }
      }
      await run(ACTIONS, 'readwrite', (store) => store.delete(action.id!));
      done += 1;
    }
  } finally {
    acting = false;
    setStatus({ actions: await countActions(userId) });
  }
  if (done > 0) for (const key of ['emails', 'email', 'accounts', 'mailboxes']) void client.invalidateQueries({ queryKey: [key] });
}

// --- Searching offline ------------------------------------------------------------------------------------------

type Field = 'from' | 'to' | 'subject' | 'tag' | 'label' | 'has' | 'is';

/**
 * The words of a search, and the fields the search box knows: `from:`, `to:` and `subject:` look only there, `tag:`
 * (or `label:`) by a tag's name, `has:attachment`, and `is:unread`, `is:read`, `is:starred`, `is:flagged` or `is:mentioned`. Quoted
 * words stay together.
 */
function searchTerms(query: string): { field?: Field; text: string }[] {
  return [...query.toLowerCase().matchAll(/(?:(from|to|subject|tag|label|has|is):)?(?:"([^"]+)"|(\S+))/g)].flatMap((m) => {
    const text = (m[2] ?? m[3] ?? '').trim();
    if (!text) return [];
    return [{ ...(m[1] ? { field: m[1] as Field } : {}), text }];
  });
}

/**
 * A search through the mail held in this browser, for when there is no connection: every list and message loaded,
 * and with "Keep mail on this device" what was kept from before. Newest first, as one page.
 */
export function searchKept(client: QueryClient, query: string, scope: { accountId?: string | undefined; mailboxId?: string | undefined }): EmailListResponse & { offline: true } {
  const found = new Map<string, EmailSummary>();
  const bodies = new Map<string, string>();
  for (const [, data] of client.getQueriesData<InfiniteData<EmailListResponse>>({ queryKey: ['emails'] })) {
    for (const page of data?.pages ?? []) for (const email of page.emails ?? []) found.set(email.id, email);
  }
  for (const [, data] of client.getQueriesData<EmailDetailResponse>({ queryKey: ['email'] })) {
    if (!data?.email) continue;
    for (const email of [data.email, ...(data.thread ?? [])]) if (!found.has(email.id)) found.set(email.id, email);
    bodies.set(data.email.id, (data.email.text ?? (data.email.html ?? '').replace(/<[^>]*>/g, ' ')).toLowerCase());
  }
  // A tag is asked for by its name; the mail carries its keyword.
  const tags = client.getQueryData<TagsResponse>(['tags', false])?.tags ?? [];
  const keyword = (name: string) => tags.find((t) => t.name.toLowerCase() === name || t.keyword === name)?.keyword ?? name.replace(/\s+/g, '_');
  const terms = searchTerms(query);
  const people = (list: EmailSummary['from']) => list.map((a) => `${a.name ?? ''} ${a.address}`).join(' ').toLowerCase();
  const emails = [...found.values()]
    .filter((email) => (!scope.accountId || email.accountId === scope.accountId) && (!scope.mailboxId || email.mailboxId === scope.mailboxId))
    .filter((email) =>
      terms.every((term) => {
        switch (term.field) {
          case 'from':
            return people(email.from).includes(term.text);
          case 'to':
            return people(email.to).includes(term.text);
          case 'subject':
            return email.subject.toLowerCase().includes(term.text);
          case 'tag':
          case 'label':
            return (email.tags ?? []).includes(keyword(term.text));
          case 'has':
            return /^attachments?$/.test(term.text) ? email.hasAttachment : true;
          case 'is':
            return term.text === 'unread' ? email.isUnread : term.text === 'read' ? !email.isUnread : /^(starred|flagged)$/.test(term.text) ? email.isFlagged : /^(mentioned|mentions?)$/.test(term.text) ? Boolean(email.mentionsMe) : true;
          default:
            return [email.subject, email.preview, people(email.from), people(email.to), email.attachmentNames.join(' '), bodies.get(email.id) ?? ''].some((text) => text.toLowerCase().includes(term.text));
        }
      }),
    )
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
    .slice(0, 300);
  return { emails, offline: true };
}

// --- Sending later ----------------------------------------------------------------------------------------------

async function loadWaiting(userId: string): Promise<QueuedSend[]> {
  if (!available()) return [];
  const all = await run<QueuedSend[]>(OUTBOX, 'readonly', (store) => store.getAll()).catch(() => []);
  return all.filter((item) => item.userId === userId);
}

/** Keeps a message to be sent once there is a connection again. */
export async function sendLater(userId: string, body: SendRequest): Promise<void> {
  const item: QueuedSend = { userId, body, queuedAt: new Date().toISOString() };
  await run(OUTBOX, 'readwrite', (store) => store.add(item));
  setStatus({ waiting: await loadWaiting(userId) });
}

/** Drops a waiting message without sending it. */
export async function discardWaiting(userId: string, id: number): Promise<void> {
  await run(OUTBOX, 'readwrite', (store) => store.delete(id));
  setStatus({ waiting: await loadWaiting(userId) });
}

let flushing = false;

/** Sends what is waiting. One the server refuses stays, with the reason, for the writer to see. */
export async function sendWaiting(client: QueryClient, userId: string, retryRefused = false): Promise<void> {
  if (flushing || !available()) return;
  flushing = true;
  let sent = 0;
  try {
    for (const item of await loadWaiting(userId)) {
      if (item.error && !retryRefused) continue;
      try {
        // From an address whose S/MIME key is kept in this browser, it is signed here now.
        const body = item.body;
        await signedHere((signed) => request('POST', '/api/send', { ...body, ...(signed ? { smimeSigned: signed } : {}) }));
        await run(OUTBOX, 'readwrite', (store) => store.delete(item.id!));
        sent += 1;
      } catch (err) {
        // Still no connection: try again later.
        if (notYet(err)) break;
        const error = err instanceof Error ? err.message : 'The server refused it.';
        // Its conversation changed while it waited: it stays, saying why, and trying again sends it as it is.
        const collision = err instanceof ApiRequestError && err.code === 'conversation_changed' ? (err.details as unknown as CollisionError) : undefined;
        const body = collision ? { ...item.body, seen: collision.asOf } : item.body;
        await run(OUTBOX, 'readwrite', (store) => store.put({ ...item, body, error: collision ? `Held back: ${error} Send it again to send it as it is.` : error }));
      }
    }
  } finally {
    flushing = false;
    setStatus({ waiting: await loadWaiting(userId) });
  }
  if (sent > 0) {
    for (const key of ['emails', 'accounts', 'drafts', 'mailboxes']) void client.invalidateQueries({ queryKey: [key] });
  }
}

/** Starts keeping mail as it loads, fetching ahead, and sending what waits whenever the connection comes back. */
export function startOffline(client: QueryClient): void {
  if (!available()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastAhead = 0;
  let userId: string | undefined;

  const signedIn = () => client.getQueryData<User | null>(['me'])?.id;
  const whenSignedIn = async () => {
    const id = signedIn();
    if (id === userId) return;
    userId = id;
    // What was put back was another's: it goes, and what is on screen is fetched for whoever this is.
    if (id && restoredFor && restoredFor !== id) void client.resetQueries({ predicate: (query) => query.queryKey[0] !== 'me' && KEPT.has(String(query.queryKey[0])) });
    if (id) restoredFor = undefined;
    if (!id) {
      setStatus({ waiting: [] });
      return;
    }
    void renewPush().catch(() => {});
    setStatus({ waiting: await loadWaiting(id), actions: await countActions(id) });
    if (status.online) void actWaiting(client, id).then(() => sendWaiting(client, id));
  };

  client.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' && event.type !== 'removed') return;
    if (event.query.queryKey[0] === 'me') void whenSignedIn();
    // Written a little after things settle, not on every change.
    clearTimeout(timer);
    timer = setTimeout(() => void save(client).catch(() => {}), 2000);
    const key = event.query.queryKey;
    if (
      getPrefs().offlineMail &&
      status.online &&
      event.type === 'updated' &&
      event.action.type === 'success' &&
      key[0] === 'emails' &&
      key[1] === 'inbox' &&
      key[3] === '' &&
      Date.now() - lastAhead > 60_000
    ) {
      lastAhead = Date.now();
      void fetchAhead(client, event.query.state.data as InfiniteData<EmailListResponse> | undefined);
    }
  });

  window.addEventListener('online', () => {
    setStatus({ online: true });
    const id = signedIn();
    // Changes first, then what was written: a reply goes out after the mail it answers was filed as asked.
    if (id) void actWaiting(client, id).then(() => sendWaiting(client, id));
  });
  window.addEventListener('offline', () => setStatus({ online: false }));
  // The server can be out of reach while the browser thinks it is online (it restarted, say): what waits is tried again
  // every half minute, not only when the browser says the connection came back.
  const retry = setInterval(() => {
    const id = signedIn();
    if (id && status.online && (status.actions > 0 || status.waiting.some((item) => !item.error))) void actWaiting(client, id).then(() => sendWaiting(client, id));
  }, 30_000);
  window.addEventListener('beforeunload', () => clearInterval(retry));
  window.addEventListener('dakiya:signed-out', (event) => void forgetMail(true, (event as CustomEvent<string | undefined>).detail));
  void whenSignedIn();
}
