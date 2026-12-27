import type { Mailbox } from '@dakiya/shared';
import { t } from './i18n';

export interface FolderEntry {
  mailbox: Mailbox;
  /** The folder's own name, without its parents. */
  label: string;
  /** How many folders it sits inside. */
  depth: number;
}

/** Some servers keep every folder inside INBOX; that prefix is noise to the reader. */
function visiblePath(mailbox: Mailbox): string[] {
  const parts = mailbox.path.split(mailbox.delimiter);
  return parts.length > 1 && parts[0]!.toUpperCase() === 'INBOX' ? parts.slice(1) : parts;
}

/** A folder's full name as people see it, with "/" between levels whatever the server uses. */
export function folderName(mailbox: Mailbox): string {
  return visiblePath(mailbox).join('/');
}

/**
 * Whether a folder is one of the person's own and still in use: not Inbox, Sent, Trash and the like, and not inside
 * Trash. Outlook and some other servers delete a folder by moving it into Deleted Items, where it waits with its mail
 * until that is emptied; it is gone as far as the reader is concerned.
 */
function ownFolder(mailbox: Mailbox, mailboxes: Mailbox[]): boolean {
  if (mailbox.role) return false;
  return !mailboxes.some(
    (bin) => bin.role === 'trash' && bin.accountId === mailbox.accountId && mailbox.path.startsWith(bin.path + bin.delimiter),
  );
}

/** The names of everyone's own folders across all accounts, each listed once. */
export function folderNames(mailboxes: Mailbox[]): string[] {
  const names = new Map<string, string>();
  for (const mailbox of mailboxes) {
    if (!ownFolder(mailbox, mailboxes)) continue;
    const name = folderName(mailbox);
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

function entry(mailbox: Mailbox): FolderEntry {
  const parts = visiblePath(mailbox);
  return { mailbox, label: parts[parts.length - 1] || mailbox.name, depth: parts.length - 1 };
}

/** The folders a person made themselves, as opposed to Inbox, Sent, Trash and the like, leaving out deleted ones. */
export function customFolders(mailboxes: Mailbox[], accountId?: string): FolderEntry[] {
  return mailboxes.filter((m) => ownFolder(m, mailboxes) && (!accountId || m.accountId === accountId)).map(entry);
}

const ROLE_LABEL: Partial<Record<NonNullable<Mailbox['role']>, string>> = {
  inbox: t('Inbox'),
  archive: t('Archive'),
  junk: t('Spam'),
  trash: t('Trash'),
};

/** Where a message of this account can be moved: its main folders first, then its own. */
export function moveTargets(mailboxes: Mailbox[], accountId: string): FolderEntry[] {
  const own = mailboxes.filter((m) => m.accountId === accountId);
  const system = (['inbox', 'archive', 'junk', 'trash'] as const).flatMap((role) => {
    const mailbox = own.find((m) => m.role === role);
    return mailbox ? [{ mailbox, label: ROLE_LABEL[role]!, depth: 0 }] : [];
  });
  return [...system, ...customFolders(own)];
}
