import type { SenderPictureSource } from '@dakiya/shared';
import { useSyncExternalStore } from 'react';

/** How Dakiya looks on this device. Kept in the browser, so each device can differ. */
export interface Prefs {
  /** `system` follows the device's own light or dark setting. */
  theme: 'dark' | 'light' | 'system';
  /** Which dark look is used while the theme is dark. */
  darkStyle: 'graphite' | 'carbon' | 'black' | 'slate' | 'nord' | 'midnight' | 'dusk' | 'plum' | 'ocean' | 'forest' | 'mocha' | 'ember';
  /** Which light look is used while the theme is light. */
  lightStyle: 'paper' | 'stone' | 'cool' | 'sky' | 'mint' | 'lavender' | 'rose' | 'peach' | 'sand' | 'butter';
  /** The colour of unread dots, ticks and other small highlights. */
  accent: string;
  /** `high` strengthens secondary text and dividing lines. */
  contrast: 'normal' | 'high';
  font: 'geist' | 'system';
  /** Movement on screen: as the device asks (its "reduce motion" setting), always reduced, or always full. */
  motion: 'system' | 'reduce' | 'full';
  /** How tall the rows of the message list are. */
  density: 'comfortable' | 'compact';
  /** Whether each row shows the start of the message after its subject. */
  showPreview: boolean;
  /** Show the messages of a conversation as one row in the list. */
  conversations: boolean;
  /** Whether the list is broken up by headings such as Today and Yesterday. */
  dateHeadings: boolean;
  /** Whether each row carries the colour of the account it belongs to. */
  accountMarks: boolean;
  /** Whether each row starts with the sender's picture, or their initials when there is none. */
  senderPictures: boolean;
  /** Whether a message with attachments shows their names on a line beneath it. */
  attachmentChips: boolean;
  /** Messages from one sender gathered into one row of the list, opened to show them. */
  bundleSenders: boolean;
  /** What swiping a row to the left, and to the right, does on a touch screen. */
  swipeLeft: SwipeAction;
  swipeRight: SwipeAction;
  /** `auto` uses whatever the browser's language normally does. */
  timeFormat: 'auto' | '12h' | '24h';
  /** `dmy` writes 7 Oct, `mdy` writes Oct 7, `iso` writes 2026-10-07. */
  dateFormat: 'auto' | 'dmy' | 'mdy' | 'iso';
  /** `auto` is this device's zone; otherwise a zone name such as Europe/London. */
  timeZone: string;
  /** In the list, show today's messages as "5 min ago" instead of a clock time. */
  relativeTimes: boolean;
  /** On an open message, add how long ago it arrived after its date. */
  showAgo: boolean;
  /** On an open message, start its date with the day of the week. */
  showWeekday: boolean;
  /** In the dark theme, recolour HTML messages to match instead of showing them on a white page. */
  darkenMail: boolean;
  /** Whether single-key shortcuts such as C for compose are active. */
  shortcuts: boolean;
  /** Show a pop-up inside Dakiya when mail arrives. */
  notifyToast: boolean;
  /** Show the number of unread inbox messages in the browser tab. */
  notifyTitle: boolean;
  /** Show a notification from the browser when Dakiya is in the background. Needs a secure page and permission. */
  notifyDesktop: boolean;
  /** Play a short chime when mail arrives. */
  notifySound: boolean;
  /** `ask` hides pictures loaded from the sender's servers until the reader asks for them. */
  remoteImages: 'ask' | 'always';
  /** Pictures from senders are fetched by Dakiya and passed on, so the sender sees Dakiya's address, not the reader's. */
  imageProxy: boolean;
  /** Tracking codes (utm_ and the like) are taken off links in mail. */
  cleanLinks: boolean;
  /** Whether opening a message marks it as read. */
  markReadOnOpen: boolean;
  /** The size of the text of an open message. */
  readingSize: 'small' | 'medium' | 'large';
  /** `comfortable` keeps lines to a readable length; `full` uses the whole panel. */
  readingWidth: 'comfortable' | 'full';
  /** Where an open message is shown on a wide screen: in place of the list, beside it, or beneath it. A phone always uses the first. */
  readingPane: 'full' | 'right' | 'below';
  /** How many seconds a sent message is held back so it can be undone, or `off` to send at once. */
  undoSend: 'off' | '5' | '10' | '20' | '30';
  /** Whether a message is written in a window filling the screen rather than a small one in the corner. */
  composeExpanded: boolean;
  /** The inbox split into Primary, Newsletters, Receipts and Notifications. */
  inboxSections: boolean;
  /** Mail from people never heard from before waits in a Screener section until let in. */
  screener: boolean;
  /** Keep recent mail in this browser, so it can be read without a connection, and hold messages sent offline until it is back. */
  offlineMail: boolean;
  /** Offer AI help (summaries, drafted replies, rewriting) when the server has it set up. */
  aiHelp: boolean;
}

/** What a swipe across a row of the list can do. */
export type SwipeAction = 'none' | 'archive' | 'trash' | 'read' | 'flag' | 'later';

export const DEFAULT_PREFS: Prefs = {
  theme: 'dark',
  darkStyle: 'graphite',
  lightStyle: 'paper',
  accent: '#8f8df5',
  contrast: 'normal',
  font: 'geist',
  motion: 'system',
  density: 'comfortable',
  showPreview: true,
  conversations: true,
  dateHeadings: true,
  accountMarks: true,
  senderPictures: true,
  attachmentChips: true,
  bundleSenders: false,
  swipeLeft: 'archive',
  swipeRight: 'read',
  timeFormat: 'auto',
  dateFormat: 'auto',
  timeZone: 'auto',
  relativeTimes: false,
  showAgo: true,
  showWeekday: true,
  darkenMail: false,
  shortcuts: true,
  notifyToast: true,
  notifyTitle: true,
  notifyDesktop: false,
  notifySound: false,
  remoteImages: 'ask',
  imageProxy: true,
  cleanLinks: true,
  markReadOnOpen: true,
  readingSize: 'medium',
  readingWidth: 'comfortable',
  readingPane: 'full',
  undoSend: '10',
  composeExpanded: false,
  inboxSections: false,
  screener: false,
  offlineMail: false,
  aiHelp: true,
};

/** Accent colours offered in settings. The first is the default. */
export const ACCENTS = [
  '#8f8df5', '#6f8df7', '#6fb1ff', '#4bb4d1', '#3fb7a0', '#58b368', '#a8b545', '#d9a938',
  '#e8894a', '#e5604d', '#e57fa3', '#d58fd0', '#b07fe8', '#b98a6a', '#8c98a8', '#c9ccd2',
] as const;

const KEY = 'dakiya.prefs';
/** Where the theme alone was kept before there were other preferences. */
const LEGACY_THEME_KEY = 'dakiya.theme';

function load(): Prefs {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Prefs> | null;
    if (stored && typeof stored === 'object') return { ...DEFAULT_PREFS, ...stored };
    const legacy = localStorage.getItem(LEGACY_THEME_KEY);
    if (legacy === 'light' || legacy === 'dark') return { ...DEFAULT_PREFS, theme: legacy };
  } catch {
    // Storage can be unavailable (private mode); the defaults apply for this visit.
  }
  return DEFAULT_PREFS;
}

const deviceIsLight = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches;

/** Puts the preferences into effect on the page. The same steps run in index.html before first paint. */
function apply(prefs: Prefs): void {
  const root = document.documentElement;
  root.dataset.theme = prefs.theme === 'system' ? (deviceIsLight() ? 'light' : 'dark') : prefs.theme;
  root.dataset.dark = prefs.darkStyle;
  root.dataset.light = prefs.lightStyle;
  root.dataset.contrast = prefs.contrast;
  root.dataset.font = prefs.font;
  root.dataset.density = prefs.density;
  root.dataset.motion = prefs.motion;
  // The default accent comes from the theme tokens; any other is laid over them.
  if (prefs.accent === DEFAULT_PREFS.accent) root.style.removeProperty('--dk-accent');
  else root.style.setProperty('--dk-accent', prefs.accent);
}

let current = load();
const listeners = new Set<() => void>();

if (typeof document !== 'undefined') {
  apply(current);
  // Follow the device when it switches between light and dark, if that is the chosen theme.
  if (typeof matchMedia === 'function') {
    matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => current.theme === 'system' && apply(current));
  }
}

export function getPrefs(): Prefs {
  return current;
}

export function setPrefs(patch: Partial<Prefs>): void {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // The change still applies for this visit.
  }
  apply(current);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The current preferences; the component re-renders when any of them changes. */
export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, getPrefs);
}

/** The `hour12` option for date formatting that matches the chosen time format. */
/** Pixel size of an open message's text for each reading size. */
export const READING_PX: Record<Prefs['readingSize'], number> = { small: 14, medium: 15.5, large: 17.5 };

export function hourCycle(): { hour12?: boolean } {
  return current.timeFormat === 'auto' ? {} : { hour12: current.timeFormat === '12h' };
}

/**
 * The pictures to try for a sender, in the reader's order: their contact photo where "contact" stands, and the rest
 * as the server found them (each only on mail that proved who sent it). The first that loads is shown; with none,
 * their initials.
 */
export function senderPicture(
  choice: { sources?: { id: SenderPictureSource; on: boolean }[]; order?: 'contact' | 'logo' } | undefined,
  photo: string | undefined,
  logos: { source: SenderPictureSource; url: string }[] | undefined,
  logo?: string | undefined,
): string[] {
  const found = logos ?? (logo ? [{ source: 'bimi' as const, url: logo }] : []);
  // Before the signed-in person has loaded: the contact photo, then whatever the server found, in its order.
  if (!choice?.sources) return [...(photo ? [photo] : []), ...found.map((f) => f.url)];
  const order = choice.sources;
  const list: string[] = [];
  for (const source of order) {
    if (!source.on) continue;
    if (source.id === 'contact') {
      if (photo) list.push(photo);
    } else for (const f of found) if (f.source === source.id) list.push(f.url);
  }
  // A contact photo is never lost to an order that left it out by mistake.
  if (photo && !list.includes(photo) && order.find((s) => s.id === 'contact')?.on !== false) list.push(photo);
  return list;
}
