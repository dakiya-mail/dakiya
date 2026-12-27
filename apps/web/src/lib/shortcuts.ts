import { t } from './i18n';
/** The keyboard shortcuts, as shown in the help window and in settings. */
export const SHORTCUT_GROUPS: { title: string; items: { keys: string[]; does: string }[] }[] = [
  {
    title: t('Anywhere'),
    items: [
      { keys: ['C'], does: t('Write a new message') },
      { keys: ['/'], does: t('Search mail') },
      { keys: ['G', 'I'], does: t('Go to Inbox') },
      { keys: ['G', 'S'], does: t('Go to Flagged') },
      { keys: ['G', 'D'], does: t('Go to Drafts') },
      { keys: ['G', 'T'], does: t('Go to Sent') },
      { keys: ['?'], does: t('Show this list') },
      { keys: ['Z'], does: t('Undo send, while "Sending" is showing') },
    ],
  },
  {
    title: t('In the message list'),
    items: [
      { keys: ['J'], does: t('Move down to the next message') },
      { keys: ['K'], does: t('Move up to the previous message') },
      { keys: [t('Enter')], does: t('Open the highlighted message') },
      { keys: ['X'], does: t('Tick or untick the highlighted message') },
    ],
  },
  {
    title: t('On the highlighted, ticked or open message'),
    items: [
      { keys: ['E'], does: t('Archive') },
      { keys: ['#'], does: t('Delete') },
      { keys: ['S'], does: t('Flag, or remove the flag') },
      { keys: ['B'], does: t('Snooze') },
      { keys: ['L'], does: t('Tags') },
      { keys: [t('Shift'), 'I'], does: t('Mark as read') },
      { keys: [t('Shift'), 'U'], does: t('Mark as unread') },
    ],
  },
  {
    title: t('While writing'),
    items: [
      { keys: [t('Ctrl'), t('Enter')], does: t('Send (⌘ Enter on a Mac)') },
      { keys: [t('Ctrl'), t('Shift'), 'C'], does: t('Show Cc and Bcc') },
    ],
  },
  {
    title: t('In an open message'),
    items: [
      { keys: ['R'], does: t('Reply') },
      { keys: ['A'], does: t('Reply to all') },
      { keys: ['F'], does: t('Forward') },
      { keys: ['J'], does: t('Open the next message') },
      { keys: ['K'], does: t('Open the previous message') },
      { keys: ['U'], does: t('Back to the list (Esc also works)') },
    ],
  },
];

/** True when a key press belongs to something being typed or to an open window, not to a shortcut. */
export function typingElsewhere(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return true;
  const target = event.target as HTMLElement | null;
  if (target?.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return true;
  // Settings, add-account and the compose window have the keyboard to themselves.
  return Boolean(document.querySelector('dialog[open], [role="dialog"]'));
}

/** Puts the cursor in whichever search box is on screen (the sidebar's, or the one above the list on a phone). */
export function focusSearch(): void {
  for (const input of document.querySelectorAll<HTMLInputElement>('input[type="search"]')) {
    if (input.offsetParent !== null) {
      input.focus();
      input.select();
      return;
    }
  }
}
