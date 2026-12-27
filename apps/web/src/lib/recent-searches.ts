import { useSyncExternalStore } from 'react';
import { tabUser } from './sign-ins';

/** How many searches are remembered. */
export const RECENT_SEARCHES = 8;

const KEY = 'dakiya.recentSearches';
/** Each person's own: a browser may hold several sign-ins. */
const keyOf = (userId = tabUser()) => (userId ? `${KEY}.${userId}` : KEY);
const listeners = new Set<() => void>();
let current: string[] | undefined;

function read(): string[] {
  if (current) return current;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(keyOf()) ?? '[]');
    current = Array.isArray(saved) ? saved.filter((s): s is string => typeof s === 'string' && s.trim() !== '').slice(0, RECENT_SEARCHES) : [];
  } catch {
    current = [];
  }
  return current;
}

function write(next: string[]): void {
  current = next;
  try {
    localStorage.setItem(keyOf(), JSON.stringify(next));
  } catch {
    // Without storage they last until the page is reloaded.
  }
  listeners.forEach((listener) => listener());
}

/** Whoever signs out takes their searches with them; without a name, everyone does. */
function forgetFor(userId?: string): void {
  current = undefined;
  try {
    for (const key of Object.keys(localStorage)) if (key === KEY || (userId ? key === keyOf(userId) : key.startsWith(`${KEY}.`))) localStorage.removeItem(key);
  } catch {
    // Nothing was kept.
  }
  listeners.forEach((listener) => listener());
}
if (typeof window !== 'undefined') window.addEventListener('dakiya:signed-out', (event) => forgetFor((event as CustomEvent<string | undefined>).detail));

/** A search put first among the recent ones, once, the same search in other letters' case taken out. */
export function withRecent(recent: string[], text: string): string[] {
  const search = text.trim().replace(/\s+/g, ' ');
  if (!search) return recent;
  return [search, ...recent.filter((s) => s.toLowerCase() !== search.toLowerCase())].slice(0, RECENT_SEARCHES);
}

/** Remembers a search made, in this browser only. */
export function rememberSearch(text: string): void {
  const next = withRecent(read(), text);
  if (next.join('\n') !== read().join('\n')) write(next);
}

/** Forgets one of them. */
export function forgetSearch(text: string): void {
  write(read().filter((s) => s !== text));
}

/** The searches made lately in this browser, newest first. */
export function useRecentSearches(): string[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read,
  );
}
