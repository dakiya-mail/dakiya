import type { Account, Mailbox } from '@dakiya/shared';
import { useSyncExternalStore } from 'react';

/** Which folders the reader pinned as favourites, hid from the sidebar, or brought back. Kept in this browser. */
interface FolderChoices {
  favourites: string[];
  /** Hidden by the reader. */
  hidden: string[];
  /** Folders that start out hidden but the reader asked to see. */
  shown: string[];
}

const KEY = 'dakiya.folders';
const NONE: FolderChoices = { favourites: [], hidden: [], shown: [] };
const listeners = new Set<() => void>();
let current: FolderChoices | undefined;

function read(): FolderChoices {
  if (current) return current;
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<FolderChoices>;
    const list = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
    current = { favourites: list(saved.favourites), hidden: list(saved.hidden), shown: list(saved.shown) };
  } catch {
    current = NONE;
  }
  return current;
}

function write(next: FolderChoices): void {
  current = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Without storage the choice lasts until the page is reloaded.
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Folders Microsoft keeps for its own apps. They hold no mail worth reading here, so on a
 * Microsoft account they start out hidden; the reader can bring any of them back.
 */
const HOUSEKEEPING = new Set(['outbox', 'sync issues', 'conversation history', 'rss feeds', 'rss subscriptions', 'journal', 'tasks', 'calendar', 'contacts', 'notes']);

/**
 * Gmail's Starred and Important "folders": every starred or important message again, already in Dakiya's own Flagged
 * view and in the inbox. They start out hidden too.
 */
export function isGmailCopy(mailbox: Mailbox): boolean {
  if (mailbox.role) return false;
  const [top, name, more] = mailbox.path.split(mailbox.delimiter);
  return more === undefined && /^\[(gmail|google mail)\]$/i.test(top ?? '') && /^(starred|important)$/i.test(name ?? '');
}

export function isHousekeeping(mailbox: Mailbox, account: Account | undefined): boolean {
  if (isGmailCopy(mailbox)) return true;
  if (account?.kind !== 'microsoft' || mailbox.role) return false;
  const top = mailbox.path.split(mailbox.delimiter)[0] ?? '';
  return HOUSEKEEPING.has(top.toLowerCase());
}

export function useFolderChoices() {
  const choices = useSyncExternalStore(subscribe, read);
  const without = (list: string[], id: string) => list.filter((entry) => entry !== id);
  return {
    isFavourite: (id: string) => choices.favourites.includes(id),
    /** Whether a folder is itself hidden; folders inside a hidden one go with it. */
    isHidden: (mailbox: Mailbox, account: Account | undefined) =>
      choices.hidden.includes(mailbox.id) || (isHousekeeping(mailbox, account) && !choices.shown.includes(mailbox.id)),
    toggleFavourite: (id: string) =>
      write({ ...choices, favourites: choices.favourites.includes(id) ? without(choices.favourites, id) : [...choices.favourites, id] }),
    setHidden: (id: string, hidden: boolean) =>
      write({
        ...choices,
        hidden: hidden ? [...without(choices.hidden, id), id] : without(choices.hidden, id),
        shown: hidden ? without(choices.shown, id) : [...without(choices.shown, id), id],
      }),
    favourites: choices.favourites,
  };
}

