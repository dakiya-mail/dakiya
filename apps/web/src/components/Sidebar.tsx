import type { Account, EmailView, Mailbox, User } from '@dakiya/shared';
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { recipientsApi, useFolderMutations, useSavedSearches, useSavedSearchMutations, useTags } from '../lib/api';
import { forgetSearch, rememberSearch, useRecentSearches } from '../lib/recent-searches';
import { useFolderChoices } from '../lib/folderPrefs';
import { customFolders, type FolderEntry } from '../lib/folders';
import { DESKTOP_QUERY, useMediaQuery } from '../lib/media';
import type { Theme } from '../lib/theme';
import {
  ArchiveIcon,
  CheckIcon,
  PersonCheckIcon,
  AtIcon,
  ChevronDownIcon,
  CloseIcon,
  ComposeIcon,
  DraftIcon,
  InboxIcon,
  LogoIcon,
  MoonIcon,
  PlusIcon,
  SearchIcon,
  SentIcon,
  SettingsIcon,
  SpamIcon,
  CalendarIcon,
  ClockIcon,
  ContactsIcon,
  FlagIcon,
  SunIcon,
  TrashIcon,
  PaperclipIcon,
  ReplyIcon,
  StarIcon,
  SparkleIcon,
} from './icons';
import { AccountMenu } from './AccountMenu';
import { describeSearch } from './SearchChips';
import { SearchFilters } from './SearchFilters';
import { TagDot } from './Tags';
import { AccountMark, Avatar, FolderGlyph, Picture } from './ui';
import { serverText, t, tn } from '../lib/i18n';

export const FOLDERS: { view: EmailView; label: string; Icon: ComponentType<{ size?: number }> }[] = [
  { view: 'inbox', label: t('Inbox'), Icon: InboxIcon },
  { view: 'starred', label: t('Flagged'), Icon: FlagIcon },
  { view: 'vip', label: t('VIPs'), Icon: StarIcon },
  { view: 'later', label: t('Reply later'), Icon: ReplyIcon },
  { view: 'mentions', label: t('Mentions'), Icon: AtIcon },
  { view: 'snoozed', label: t('Snoozed'), Icon: ClockIcon },
  { view: 'attachments', label: t('Attachments'), Icon: PaperclipIcon },
  { view: 'drafts', label: t('Drafts'), Icon: DraftIcon },
  { view: 'sent', label: t('Sent'), Icon: SentIcon },
  { view: 'archive', label: t('Archive'), Icon: ArchiveIcon },
  { view: 'junk', label: t('Spam'), Icon: SpamIcon },
  { view: 'trash', label: t('Trash'), Icon: TrashIcon },
];

interface SidebarProps {
  user: User;
  accounts: Account[];
  view: EmailView;
  onSelectView: (view: EmailView) => void;
  mailboxes: Mailbox[];
  /** The folder being shown, when the view is a single folder. */
  mailboxId: string | undefined;
  onSelectMailbox: (id: string) => void;
  /** The tag whose mail is shown, by keyword, with the tag view. */
  tagKeyword: string | undefined;
  onSelectTag: (keyword: string) => void;
  accountId: string | undefined;
  onSelectAccount: (id: string | undefined) => void;
  /** Absent until there is an address to send from. */
  onCompose: (() => void) | undefined;
  draftCount: number;
  search: string;
  onSearch: (text: string) => void;
  onAsk?: ((text: string) => void) | undefined;
  onAddAccount: () => void;
  onOpenSettings: () => void;
  onOpenContacts: () => void;
  /** Whether the user's role lets them use contacts and the calendar. */
  showContacts: boolean;
  showCalendar: boolean;
  onOpenCalendar: () => void;
  theme: Theme;
  onToggleTheme: () => void;
  /** Whether the drawer is showing, on screens where the sidebar is a drawer. */
  open: boolean;
  onClose: () => void;
}

const iconButton = 'flex size-8 items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg max-lg:size-10';
// Rows are taller below the desktop width, where they are tapped rather than clicked.
const row = 'flex h-[34px] items-center rounded-lg text-left max-lg:h-11 ';

const COLLAPSED_KEY = 'dakiya.sidebar.collapsed';
const OPEN_ACCOUNTS_KEY = 'dakiya.sidebar.openAccounts';

/** A set of ids remembered on this device: folders with the folders inside them folded away, or accounts opened. */
function useCollapsed(key = COLLAPSED_KEY): [Set<string>, (id: string) => void] {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return new Set<string>(JSON.parse(localStorage.getItem(key) ?? '[]') as string[]);
    } catch {
      return new Set<string>();
    }
  });
  function toggle(id: string) {
    const next = new Set(collapsed);
    if (!next.delete(id)) next.add(id);
    setCollapsed(next);
    try {
      localStorage.setItem(key, JSON.stringify([...next]));
    } catch {
      // Without storage the choice lasts until the page is reloaded.
    }
  }
  return [collapsed, toggle];
}

/** Whether one folder sits somewhere inside another of the same account. */
const isInside = (mailbox: Mailbox, parent: Mailbox) => mailbox.accountId === parent.accountId && mailbox.path.startsWith(parent.path + parent.delimiter);

/** The note beside an account: a problem, a first sync still running, or how much is unread. */
const accountStatus = (account: Account) => (account.lastError ? t('Problem') : !account.lastSyncAt ? t('Syncing') : account.unread || '');

/**
 * An account's face on the rail: its own picture, else its first letter on a tint of its colour; ringed in its colour,
 * as the sender pictures of its mail are in the list.
 */
function AccountFace({ account }: { account: Account }) {
  const ring = { boxShadow: `0 0 0 2px var(--dk-bg), 0 0 0 3.5px ${account.color}` };
  if (account.photoUrl) return <Picture src={account.photoUrl} width={32} height={32} style={ring} className="size-8 rounded-full object-cover" />;
  return (
    <span aria-hidden="true" className="flex size-8 items-center justify-center rounded-full text-[14px] font-semibold" style={{ ...ring, color: account.color, backgroundColor: `${account.color}2e` }}>
      {(account.address[0] ?? '?').toUpperCase()}
    </span>
  );
}

/**
 * The column of accounts on the left, as the phone app has it: every account together, then each on its own, with
 * what is unread on each; and the ways to the calendar, contacts, settings and out at its foot. Choosing an account
 * makes the panel beside it, and the list, about that account alone.
 */
function AccountRail(props: SidebarProps) {
  const { accounts, accountId, theme } = props;
  const total = accounts.reduce((sum, a) => sum + a.unread, 0);
  const slot = (chosen: boolean) =>
    'relative flex size-11 flex-none items-center justify-center rounded-full ' + (chosen ? 'bg-selected ring-1 ring-line-strong' : 'hover:bg-hover');
  return (
    <div className="flex w-16 flex-none flex-col items-center gap-2 border-r border-line pt-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] max-lg:pt-[max(1rem,env(safe-area-inset-top))]">
      <span className="flex size-10 flex-none items-center justify-center text-fg" title={t('Dakiya')}>
        <LogoIcon size={20} strokeWidth={1.7} />
      </span>
      <nav aria-label={t('Accounts')} className="flex min-h-0 flex-1 flex-col items-center gap-3 overflow-y-auto py-1.5">
        <button
          type="button"
          aria-current={!accountId ? 'true' : undefined}
          aria-label={total ? t('All accounts, {total} unread', { total }) : t('All accounts')}
          title={total ? t('All accounts · {total} unread', { total }) : t('All accounts')}
          onClick={() => props.onSelectAccount(undefined)}
          className={slot(!accountId) + ' text-fg-2'}
        >
          {/* A circle like each account's, ringed in grey: it is all of them, none in particular. */}
          <span aria-hidden="true" className="flex size-8 items-center justify-center rounded-full bg-selected" style={{ boxShadow: '0 0 0 2px var(--dk-bg), 0 0 0 3.5px var(--dk-text-3)' }}>
            <InboxIcon size={16} />
          </span>
        </button>
        {accounts.map((account) => {
          const status = accountStatus(account);
          return (
            <button
              key={account.id}
              type="button"
              aria-current={account.id === accountId ? 'true' : undefined}
              aria-label={account.lastError ? t('{address}, sync problem', { address: account.address }) : account.unread ? t('{address}, {unread} unread', { address: account.address, unread: account.unread }) : account.address}
              title={account.lastError ? t('{address}: sync problem: {lastError}', { address: account.address, lastError: serverText(account.lastError) }) : `${account.address}${status ? ` · ${status}` : ''}`}
              onClick={() => props.onSelectAccount(account.id)}
              className={slot(account.id === accountId)}
            >
              <AccountFace account={account} />
              {account.lastError && <span aria-hidden="true" className="absolute -right-0.5 -bottom-0.5 size-3 rounded-full bg-important ring-2 ring-bg" />}
            </button>
          );
        })}
        <button type="button" aria-label={t('Add account')} title={t('Add account')} onClick={props.onAddAccount} className={slot(false) + ' text-fg-3 hover:text-fg'}>
          <PlusIcon size={16} strokeWidth={1.8} />
        </button>
      </nav>
      <div className="flex flex-none flex-col items-center gap-1 border-t border-line pt-2">
        {props.showCalendar && (
          <button type="button" onClick={props.onOpenCalendar} aria-label={t('Calendar')} title={t('Calendar')} className={iconButton}>
            <CalendarIcon />
          </button>
        )}
        {props.showContacts && (
          <button type="button" onClick={props.onOpenContacts} aria-label={t('Contacts')} title={t('Contacts')} className={iconButton}>
            <ContactsIcon />
          </button>
        )}
        <button type="button" onClick={props.onOpenSettings} aria-label={t('Settings')} title={t('Settings')} className={iconButton}>
          <SettingsIcon />
        </button>
        <button type="button" onClick={props.onToggleTheme} aria-label={theme === 'dark' ? t('Switch to light theme') : t('Switch to dark theme')} title={theme === 'dark' ? t('Light theme') : t('Dark theme')} className={iconButton}>
          {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
        </button>
        <AccountMenu user={props.user} placement="right" className={iconButton} pictured>
          <PersonCheckIcon />
        </AccountMenu>
      </div>
    </div>
  );
}

/**
 * One account's folders, with a way to add one. While all accounts are shown together each account
 * gets a heading that opens and folds its folders; an account chosen on the rail has none.
 */
function AccountGroup({ account, folders: everyFolder, activeId, heading, folded, onFold, onSelectMailbox, onMenu }: {
  account: Account;
  folders: FolderEntry[];
  activeId: string | undefined;
  /** Opens the menu of things to do with a folder, where the pointer is. */
  onMenu: (mailbox: Mailbox, event: MouseEvent) => void;
  /** The folders whose own folders are folded away, and the way to fold or unfold one. */
  folded: Set<string>;
  onFold: (mailboxId: string) => void;
  heading?: { collapsed: boolean; onToggle: () => void };
  onSelectMailbox: (id: string) => void;
}) {
  const collapsed = heading?.collapsed ?? false;
  // Hidden folders, and the folders inside them, are left out until asked for.
  const choices = useFolderChoices();
  const [showHidden, setShowHidden] = useState(false);
  const hiddenIds = new Set(
    everyFolder
      .filter(({ mailbox }) => everyFolder.some((f) => choices.isHidden(f.mailbox, account) && (f.mailbox.id === mailbox.id || isInside(mailbox, f.mailbox))))
      .map((f) => f.mailbox.id),
  );
  const folders = showHidden ? everyFolder : everyFolder.filter((f) => !hiddenIds.has(f.mailbox.id));
  // Folders that hold others get an arrow to their left; without a heading, room is made for it only when one is needed.
  const nested = folders.some((f) => f.depth > 0);
  const indent = heading ? 28 : nested ? 24 : 10;
  const { create } = useFolderMutations();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    create.mutate(
      { accountId: account.id, name: name.trim() },
      {
        onSuccess: ({ mailbox }) => {
          setAdding(false);
          setName('');
          onSelectMailbox(mailbox.id);
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-px">
      {heading && (
        <div className={row + 'pr-2.5 hover:bg-hover'}>
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-label={collapsed ? t('Show the folders of {address}', { address: account.address }) : t('Hide the folders of {address}', { address: account.address })}
            onClick={heading.onToggle}
            className="flex h-full w-7 flex-none items-center justify-center rounded-lg text-fg-3 hover:text-fg"
          >
            <ChevronDownIcon size={13} strokeWidth={1.8} className={'transition-transform motion-reduce:transition-none ' + (collapsed ? '-rotate-90' : '')} />
          </button>
          <button
            type="button"
            aria-expanded={!collapsed}
            title={account.lastError ? t('Sync problem: {lastError}', { lastError: serverText(account.lastError) }) : collapsed ? t('Show the folders of {address}', { address: account.address }) : t('Hide the folders of {address}', { address: account.address })}
            onClick={heading.onToggle}
            className="flex h-full min-w-0 flex-1 items-center gap-2.5 text-left"
          >
            {/* The account as the rail shows it, small: a circle ringed in its colour. */}
            {account.photoUrl ? (
              <Picture src={account.photoUrl} width={16} height={16} className="size-4 flex-none rounded-full object-cover" style={{ boxShadow: `0 0 0 1.5px var(--dk-bg), 0 0 0 2.5px ${account.color}` }} />
            ) : (
              <span aria-hidden="true" className="size-4 flex-none rounded-full" style={{ backgroundColor: `${account.color}2e`, boxShadow: `0 0 0 1.5px var(--dk-bg), 0 0 0 2.5px ${account.color}` }} />
            )}
            <span className="min-w-0 flex-1 truncate text-fg-2">{account.address}</span>
            <span className="flex-none text-xs text-fg-3">{accountStatus(account)}</span>
          </button>
        </div>
      )}

      {!collapsed && (
        <>
          {folders.map(({ mailbox, label, depth }) => {
            if (folders.some((f) => folded.has(f.mailbox.id) && isInside(mailbox, f.mailbox))) return null;
            const active = mailbox.id === activeId;
            const inside = folders.filter((f) => isInside(f.mailbox, mailbox));
            const shut = folded.has(mailbox.id);
            // A folder that is shut answers for the unread mail of the folders inside it.
            const unread = mailbox.unreadEmails + (shut ? inside.reduce((sum, f) => sum + f.mailbox.unreadEmails, 0) : 0);
            const left = indent + depth * 14;
            return (
              <div key={mailbox.id} className="relative">
                <button
                  type="button"
                  onClick={() => onSelectMailbox(mailbox.id)}
                  onContextMenu={(event) => onMenu(mailbox, event)}
                  aria-current={active ? 'page' : undefined}
                  title={mailbox.path}
                  style={{ paddingLeft: left }}
                  className={row + 'w-full gap-[11px] pr-2.5 ' + (active ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover') + (hiddenIds.has(mailbox.id) ? ' opacity-55' : '')}
                >
                  <FolderGlyph color={mailbox.color} />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  {unread > 0 && <span className="flex-none text-xs font-normal text-fg-3">{unread}</span>}
                </button>
                {inside.length > 0 && (
                  <button
                    type="button"
                    aria-expanded={!shut}
                    aria-label={shut ? t('Show the folders inside {label}', { label }) : t('Hide the folders inside {label}', { label })}
                    title={shut ? t('Show the folders inside') : t('Hide the folders inside')}
                    onClick={() => onFold(mailbox.id)}
                    style={{ left: left - 19 }}
                    className="absolute inset-y-0 flex w-[18px] items-center justify-center rounded-md text-fg-3 hover:text-fg"
                  >
                    <ChevronDownIcon size={12} strokeWidth={1.8} className={'transition-transform motion-reduce:transition-none ' + (shut ? '-rotate-90' : '')} />
                  </button>
                )}
              </div>
            );
          })}

          {hiddenIds.size > 0 && (
            <button type="button" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)} style={{ paddingLeft: indent }} className={row + 'pr-2.5 text-[13px] text-fg-3 hover:bg-hover hover:text-fg'}>
              {showHidden ? t('Hide them again') : tn(hiddenIds.size, 'Show 1 hidden folder', 'Show {n} hidden folders')}
            </button>
          )}

          {adding ? (
            <form onSubmit={submit} style={{ paddingLeft: heading ? 28 : 4 }} className="flex flex-col gap-2 pt-1 pr-1">
              <input
                autoFocus
                aria-label={t('New folder name in {address}', { address: account.address })}
                placeholder={t('Folder name')}
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && setAdding(false)}
                className="h-9 rounded-lg border border-line-strong bg-transparent px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3 max-lg:h-11"
              />
              {create.error && <p role="alert" className="px-1 text-xs text-fg-2">{create.error.message}</p>}
              <div className="flex items-center gap-1">
                <button type="submit" disabled={create.isPending || !name.trim()} className="h-8 rounded-lg bg-primary px-3 text-[13px] font-medium text-on-primary disabled:cursor-not-allowed disabled:opacity-50 max-lg:h-10">
                  {create.isPending ? t('Creating') : t('Create')}
                </button>
                <button type="button" onClick={() => setAdding(false)} className="h-8 rounded-lg px-3 text-[13px] text-fg-2 hover:bg-hover max-lg:h-10">
                  {t('Cancel')}
                </button>
              </div>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => {
                create.reset();
                setAdding(true);
              }}
              style={{ paddingLeft: indent }}
              className={row + 'gap-[11px] pr-2.5 text-fg-3 hover:bg-hover hover:text-fg'}
            >
              <PlusIcon size={14} strokeWidth={1.8} className="mx-px" />
              <span>{t('New folder')}</span>
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** A choice under the search box: a search made lately, or a person to search for mail from. */
type SearchSuggestion = { kind: 'recent'; text: string } | { kind: 'person'; address: string; name?: string | undefined; pictures?: string[] | undefined };

export function SearchField({ value, onChange, onAsk }: { value: string; onChange: (text: string) => void; /** Asks the inbox a question with AI, when that is on. */ onAsk?: ((text: string) => void) | undefined }) {
  const [focused, setFocused] = useState(false);
  // Shut by Escape or a choice until the box is typed in again.
  const [shut, setShut] = useState(false);
  const [active, setActive] = useState(-1);
  const recent = useRecentSearches();
  const typed = value.trim().toLowerCase();
  const people = useQuery({ queryKey: ['recipients', 'frequent', ''], queryFn: () => recipientsApi.frequent(), enabled: focused && !typed, staleTime: 60_000 }).data ?? [];
  const choices: SearchSuggestion[] = typed
    ? recent.filter((s) => s.toLowerCase() !== typed && s.toLowerCase().includes(typed)).slice(0, 5).map((text) => ({ kind: 'recent', text }))
    : [
        ...recent.map((text): SearchSuggestion => ({ kind: 'recent', text })),
        ...people.filter((p) => p.group === undefined).slice(0, 5).map((p): SearchSuggestion => ({ kind: 'person', address: p.address, name: p.name, pictures: p.pictures })),
      ];
  const showing = focused && !shut && choices.length > 0;
  // Fixed under the box, so a sidebar that hides what overflows it does not cut the list short.
  const field = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; width: number }>();
  useLayoutEffect(() => {
    if (!showing) return;
    const measure = () => {
      const box = field.current?.getBoundingClientRect();
      if (!box) return;
      const width = Math.min(Math.max(box.width, 360), window.innerWidth - 16);
      setPlace({ left: Math.max(8, Math.min(box.left, window.innerWidth - width - 8)), top: box.bottom + 4, width });
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [showing]);
  const firstPerson = choices.findIndex((c) => c.kind === 'person');

  function choose(choice: SearchSuggestion) {
    const text = choice.kind === 'recent' ? choice.text : `from:${choice.address}`;
    onChange(text);
    rememberSearch(text);
    setShut(true);
    setActive(-1);
  }

  return (
    <div>
      <div ref={field} className="flex h-[38px] items-center gap-[9px] rounded-[10px] border border-line pr-1 pl-3 text-fg-3 focus-within:border-fg-3 max-lg:h-11">
        <SearchIcon size={15} strokeWidth={1.8} className="flex-none" />
        <input
          type="search"
          role="combobox"
          aria-expanded={showing}
          aria-controls="search-suggestions"
          aria-autocomplete="list"
          aria-activedescendant={showing && active >= 0 ? `search-suggestion-${active}` : undefined}
          aria-label={t('Search mail')}
          placeholder={t('Search mail')}
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            setShut(false);
            setActive(-1);
          }}
          onFocus={() => {
            setFocused(true);
            setShut(false);
          }}
          onBlur={() => {
            setFocused(false);
            setActive(-1);
            rememberSearch(value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && choices.length > 0) {
              e.preventDefault();
              setShut(false);
              setActive((at) => (at + 1) % choices.length);
            } else if (e.key === 'ArrowUp' && showing) {
              e.preventDefault();
              setActive((at) => (at <= 0 ? choices.length - 1 : at - 1));
            } else if (e.key === 'Enter') {
              const choice = showing && active >= 0 ? choices[active] : undefined;
              if (choice) choose(choice);
              else {
                rememberSearch(value);
                setShut(true);
              }
            } else if (e.key === 'Escape') {
              if (showing) setShut(true);
              else onChange('');
            }
          }}
          className="h-full min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-fg-3 [&::-webkit-search-cancel-button]:hidden"
        />
        {value && (
          <button
            type="button"
            aria-label={t('Clear search')}
            onClick={() => onChange('')}
            className="flex size-7 flex-none items-center justify-center rounded-md hover:bg-hover hover:text-fg max-lg:size-9"
          >
            <CloseIcon size={13} strokeWidth={1.8} />
          </button>
        )}
        {onAsk && (
          <button
            type="button"
            aria-label={t('Ask your inbox a question, with AI')}
            title={t('Ask your inbox a question, with AI')}
            onClick={() => onAsk(value)}
            className="flex size-7 flex-none items-center justify-center rounded-md hover:bg-hover hover:text-fg max-lg:size-9"
          >
            <SparkleIcon size={14} />
          </button>
        )}
        <SearchFilters value={value} onChange={onChange} />
      </div>
      {showing && place && (
        // Pressing in the list keeps the box focused, so a choice is not lost to the box closing first.
        <div
          id="search-suggestions"
          role="listbox"
          aria-label={t('Search suggestions')}
          onMouseDown={(e) => e.preventDefault()}
          style={place}
          className="fixed z-40 max-h-[min(420px,calc(100dvh-120px))] overflow-y-auto rounded-xl bg-panel-2 p-1.5 text-[14px] text-fg shadow-pop"
        >
          {choices.map((choice, index) => (
            <div key={choice.kind === 'recent' ? 'r' + choice.text : 'p' + choice.address}>
              {index === firstPerson && <p className="px-2.5 pt-2 pb-1 text-[12px] font-medium text-fg-3">{t('People')}</p>}
              <div
                id={`search-suggestion-${index}`}
                role="option"
                aria-selected={index === active}
                onClick={() => choose(choice)}
                onMouseMove={() => index !== active && setActive(index)}
                className={'flex min-h-9 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1 ' + (index === active ? 'bg-hover' : '')}
              >
                {choice.kind === 'recent' ? (
                  <>
                    <ClockIcon size={15} strokeWidth={1.8} className="flex-none text-fg-3" />
                    <span className="min-w-0 flex-1 truncate" title={choice.text}>{describeSearch(choice.text)}</span>
                    <button
                      type="button"
                      aria-label={t('Forget this search')}
                      title={t('Forget this search')}
                      onClick={(e) => {
                        e.stopPropagation();
                        forgetSearch(choice.text);
                      }}
                      className="flex size-6 flex-none items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg"
                    >
                      <CloseIcon size={12} strokeWidth={2} />
                    </button>
                  </>
                ) : (
                  <>
                    <Avatar name={choice.name ?? ''} address={choice.address} src={choice.pictures} size={24} />
                    <span className="min-w-0 flex-1 truncate">
                      {choice.name ?? choice.address}
                      {choice.name && choice.name.toLowerCase() !== choice.address.toLowerCase() && <span className="ml-2 text-[12.5px] text-fg-3">{choice.address}</span>}
                    </span>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function Sidebar(props: SidebarProps) {
  const { accounts, view, accountId } = props;
  /** The account being shown alone, if one is. */
  const scope = accounts.find((a) => a.id === accountId);
  const unreadTotal = scope ? scope.unread : accounts.reduce((sum, a) => sum + a.unread, 0);
  const activeFolderId = view === 'mailbox' && !props.search ? props.mailboxId : undefined;
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const hidden = !isDesktop && !props.open;
  const [collapsed, toggleCollapsed] = useCollapsed();
  // With all accounts shown, which accounts have their folders open; all start shut.
  const [openAccounts, toggleOpenAccount] = useCollapsed(OPEN_ACCOUNTS_KEY);
  // Favourite folders, from the account on show or from all of them, in the order they were pinned.
  const choices = useFolderChoices();
  const favourites = choices.favourites.flatMap((id) => {
    const found = customFolders(props.mailboxes, scope?.id).find((f) => f.mailbox.id === id);
    return found ? [found] : [];
  });
  // The menu opened on a folder with the right mouse button (or a long press), and where.
  const [menu, setMenu] = useState<{ mailbox: Mailbox; x: number; y: number }>();
  function openMenu(mailbox: Mailbox, event: MouseEvent) {
    event.preventDefault();
    setMenu({ mailbox, x: event.clientX, y: event.clientY });
  }
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(undefined);
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && close();
    // After this click has finished, so choosing from the menu still works.
    const timer = setTimeout(() => document.addEventListener('click', close), 0);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('click', close);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
    };
  }, [menu]);

  const menuHidden = menu !== undefined && choices.isHidden(menu.mailbox, accounts.find((a) => a.id === menu.mailbox.accountId));

  return (
    <>
      {!isDesktop && props.open && (
        <button type="button" aria-label={t('Close menu')} onClick={props.onClose} className="fixed inset-0 z-20 cursor-default bg-scrim" />
      )}
      {/* Always visible on a desktop. On a phone or tablet it is a drawer that slides in over the mail. */}
      <aside
        inert={hidden}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !isDesktop) props.onClose();
        }}
        className={
          'flex min-w-0 flex-row overflow-hidden bg-bg ' +
          'max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-30 max-lg:w-[min(352px,92vw)] max-lg:transition-transform max-lg:duration-200 motion-reduce:transition-none ' +
          'lg:flex-[0_0_328px] ' +
          (props.open ? 'max-lg:translate-x-0 max-lg:shadow-pop' : 'max-lg:-translate-x-full')
        }
      >
      <AccountRail {...props} />
      {/* The panel: whose mail it is, writing and searching, the views, and the chosen account's folders. Scrolls on its own. */}
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto pr-3 pb-4 pl-3 pt-4 max-lg:pt-[max(1rem,env(safe-area-inset-top))]">
      <div className="flex flex-col gap-[22px]">
      <div className="flex h-10 min-w-0 items-center gap-2 px-1.5 max-lg:h-11">
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-[-0.02em]" title={scope?.address}>
          {scope ? scope.address : t('All accounts')}
        </span>
        {scope && accountStatus(scope) !== '' && <span className="flex-none text-xs text-fg-3">{accountStatus(scope)}</span>}
        {!isDesktop && (
          <button type="button" onClick={props.onClose} aria-label={t('Close menu')} className={iconButton}>
            <CloseIcon size={15} />
          </button>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <button
          type="button"
          disabled={!props.onCompose}
          onClick={props.onCompose}
          title={props.onCompose ? t('Write a message (C)') : t('Add an account to start writing')}
          className="flex h-[38px] items-center justify-between rounded-[10px] bg-primary pr-2.5 pl-3.5 font-medium text-on-primary disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span>{t('Compose')}</span>
          <ComposeIcon size={15} />
        </button>
        <div className="max-lg:hidden">
          <SearchField value={props.search} onChange={props.onSearch} onAsk={props.onAsk} />
        </div>
      </div>

      <nav aria-label={t('Views')} className="flex flex-col gap-px">
        {FOLDERS.map(({ view: v, label, Icon }) => {
          const active = v === view && !props.search;
          return (
            <button
              key={v}
              type="button"
              onClick={() => props.onSelectView(v)}
              aria-current={active ? 'page' : undefined}
              className={row + 'gap-[11px] px-2.5 ' + (active ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover')}
            >
              <Icon />
              <span className="flex-1">{label}</span>
              {v === 'inbox' && unreadTotal > 0 && <span className="text-xs font-normal text-fg-3">{unreadTotal}</span>}
              {v === 'drafts' && props.draftCount > 0 && <span className="text-xs font-normal text-fg-3">{props.draftCount}</span>}
            </button>
          );
        })}
      </nav>

      {favourites.length > 0 && (
        <div className="flex flex-col gap-px">
          <span className="px-2.5 pb-2 text-xs text-fg-3">{t('Favourites')}</span>
          {favourites.map(({ mailbox, label }) => {
            const active = mailbox.id === activeFolderId;
            const owner = accounts.find((a) => a.id === mailbox.accountId);
            return (
              <button
                key={mailbox.id}
                type="button"
                onClick={() => props.onSelectMailbox(mailbox.id)}
                onContextMenu={(event) => openMenu(mailbox, event)}
                aria-current={active ? 'page' : undefined}
                title={owner ? t('{label} in {address}', { label, address: owner.address }) : label}
                className={row + 'gap-[11px] px-2.5 ' + (active ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover')}
              >
                <FolderGlyph color={mailbox.color} />
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {mailbox.unreadEmails > 0 && <span className="flex-none text-xs font-normal text-fg-3">{mailbox.unreadEmails}</span>}
                {!scope && accounts.length > 1 && owner && <AccountMark color={owner.color} title={owner.address} />}
              </button>
            );
          })}
        </div>
      )}

      <TagList active={view === 'tag' && !props.search ? props.tagKeyword : undefined} onSelect={props.onSelectTag} />

      <SavedSearches current={props.search} onSearch={props.onSearch} />

      {/* Folders belong to one account: they show once one is chosen on the rail. All accounts together have the views above. */}
      {scope ? (
        <div className="flex flex-col gap-px">
          <span className="px-2.5 pb-2 text-xs text-fg-3">{t('Folders')}</span>
          <AccountGroup key={scope.id} account={scope} folders={customFolders(props.mailboxes, scope.id)} activeId={activeFolderId} folded={collapsed} onFold={toggleCollapsed} onMenu={openMenu} onSelectMailbox={props.onSelectMailbox} />
        </div>
      ) : (
        // All accounts together: each account's folders under its own heading, folded shut until opened.
        accounts.length > 0 && (
          <div className="flex flex-col gap-px">
            <span className="px-2.5 pb-2 text-xs text-fg-3">{t('Folders')}</span>
            {accounts.map((account) => (
              <AccountGroup
                key={account.id}
                account={account}
                folders={customFolders(props.mailboxes, account.id)}
                activeId={activeFolderId}
                folded={collapsed}
                onFold={toggleCollapsed}
                onMenu={openMenu}
                heading={{ collapsed: !openAccounts.has(account.id), onToggle: () => toggleOpenAccount(account.id) }}
                onSelectMailbox={props.onSelectMailbox}
              />
            ))}
          </div>
        )
      )}
      </div>
      </div>
      </aside>
      {menu && (
        <div
          role="menu"
          aria-label={t('Folder {name}', { name: menu.mailbox.name })}
          style={{ left: Math.min(menu.x, window.innerWidth - 232), top: Math.min(menu.y, window.innerHeight - 96) }}
          className="fixed z-40 flex w-56 flex-col gap-px rounded-xl border border-line bg-panel p-1 shadow-menu"
        >
          <button type="button" role="menuitem" onClick={() => choices.toggleFavourite(menu.mailbox.id)} className={'flex min-h-8 items-center rounded-md px-2.5 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg max-lg:min-h-10'}>
            {choices.isFavourite(menu.mailbox.id) ? t('Remove from favourites') : t('Add to favourites')}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => choices.setHidden(menu.mailbox.id, !menuHidden)}
            className={'flex min-h-8 items-center rounded-md px-2.5 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg max-lg:min-h-10'}
          >
            {menuHidden ? t('Show in the sidebar') : t('Hide from the sidebar')}
          </button>
        </div>
      )}
    </>
  );
}

/** The reader's tags, each opening the mail that has it, in every account and folder but Trash and Spam. */
function TagList({ active, onSelect }: { active: string | undefined; onSelect: (keyword: string) => void }) {
  const tags = useTags().data?.tags ?? [];
  if (tags.length === 0) return null;
  return (
    <div className="flex flex-col gap-px">
      <span className="px-2.5 pb-2 text-xs text-fg-3">{t('Tags')}</span>
      {tags.map((tag) => (
        <button
          key={tag.id}
          type="button"
          onClick={() => onSelect(tag.keyword)}
          aria-current={tag.keyword === active ? 'page' : undefined}
          title={tag.name}
          className={row + 'gap-[11px] px-2.5 ' + (tag.keyword === active ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover')}
        >
          <span className="flex size-4 flex-none items-center justify-center">
            <TagDot color={tag.color} size={9} />
          </span>
          <span className="min-w-0 flex-1 truncate">{tag.name}</span>
        </button>
      ))}
    </div>
  );
}

/** Searches the user kept from the search panel, each run again with a click. */
function SavedSearches({ current, onSearch }: { current: string; onSearch: (text: string) => void }) {
  const searches = useSavedSearches().data ?? [];
  const { remove } = useSavedSearchMutations();
  if (searches.length === 0) return null;
  return (
    <div className="flex flex-col gap-px">
      <span className="px-2.5 pb-2 text-xs text-fg-3">{t('Saved searches')}</span>
      {searches.map((search) => {
        const active = search.query === current.trim();
        return (
          <div key={search.id} className={'group flex items-center rounded-lg ' + (active ? 'bg-selected' : 'hover:bg-hover')}>
            <button
              type="button"
              onClick={() => onSearch(search.query)}
              aria-current={active ? 'page' : undefined}
              title={search.query}
              className={row + 'min-w-0 flex-1 gap-[11px] px-2.5 ' + (active ? 'font-medium text-fg' : 'text-fg-2')}
            >
              <SearchIcon size={15} />
              <span className="min-w-0 flex-1 truncate">{search.name}</span>
            </button>
            <button
              type="button"
              aria-label={t('Remove the saved search {name}', { name: search.name })}
              title={t('Remove this saved search')}
              disabled={remove.isPending}
              onClick={() => remove.mutate(search.id)}
              className="mr-1 flex size-7 flex-none items-center justify-center rounded-md text-fg-3 opacity-0 group-hover:opacity-100 hover:text-fg focus-visible:opacity-100 max-lg:opacity-100"
            >
              <CloseIcon size={12} strokeWidth={1.8} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
