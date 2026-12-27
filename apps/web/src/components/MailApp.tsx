import { allows, type AttachmentInfo, type BulkRequest, type Draft, type EmailDetail, type EmailSummary, type EmailView, type ServerSearchResponse, type User, type PermissionArea, type PermissionLevel } from '@dakiya/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { type InboxSection, attachmentUrl, draftsApi, fetchEmail, useAccounts, useBulk, useDrafts, useEmails, useIdentities, useLiveUpdates, useEmptyFolder, useLoadOlder, useMerge, useReplyLater, useSenderMutations, useMailboxes, useServerSearch, useSnooze, useUpdateMe } from '../lib/api';
import { DESKTOP_QUERY, useMediaQuery } from '../lib/media';
import { AttachmentLibrary } from './AttachmentLibrary';
import { AskInbox } from './AskInbox';
import { AiSortDialog } from './AiSortDialog';
import { useAi } from '../lib/ai';
import { forwardDraft, fromSaved, newDraft, replyDraft, type ComposeDraft } from '../lib/compose';
import { customFolders } from '../lib/folders';
import { dayAndTime } from '../lib/format';
import { announceNewMail } from '../lib/notify';
import { useEventReminders } from '../lib/reminders';
import { getPrefs, usePrefs } from '../lib/prefs';
import { focusSearch, typingElsewhere } from '../lib/shortcuts';
import { useTheme } from '../lib/theme';
import { PasswordPrompts } from './PasswordPrompt';
import { FollowUpStrip } from './FollowUpStrip';
import { OfflineStrip } from './OfflineStrip';
import { AddAccountDialog } from './AddAccountDialog';
import { CalendarPage } from './CalendarPage';
import { Compose } from './Compose';
import { ContactsDialog } from './ContactsDialog';
import { Conversation, type ConversationActions } from './Conversation';
import { DraftList } from './DraftList';
import { useConfirm } from './ConfirmDialog';
import { ListToolbar } from './ListToolbar';
import { MessageList } from './MessageList';
import { CalendarIcon, PencilIcon } from './icons';
import { FOLDERS, SearchField, Sidebar } from './Sidebar';
import { describeSearch, SearchChips } from './SearchChips';
import { SettingsDialog, settingsInAddress } from './SettingsDialog';
import { RuleDialog, type RulePrefill } from './RulesSettings';
import { rememberSearch } from '../lib/recent-searches';
import { ruleFromSearch } from '../lib/search';
import { ShortcutsDialog } from './Shortcuts';
import { useTagLookup } from './Tags';
import { AttachmentViewer, previewKind } from './AttachmentViewer';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';
import { locale, serverText, t, tn } from '../lib/i18n';

function EmptyState({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 py-14 text-center">
      <p className="font-medium text-fg-2">{title}</p>
      <p className="max-w-[34ch] text-[13px] text-fg-3">{children}</p>
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

type Page = 'mail' | 'calendar' | 'contacts';

/** Which page the browser's address names. Anything unrecognised is the mail. */
function pageInAddress(): Page {
  const first = location.pathname.split('/')[1];
  return first === 'calendar' || first === 'contacts' ? first : 'mail';
}

/** Where the account chosen on the rail is remembered in this browser. */
const ACCOUNT_KEY = 'dakiya.account';

export function MailApp({ user }: { user: User }) {
  const { theme, toggle } = useTheme();
  // Subscribed so times and row heights redraw the moment a preference changes.
  const prefs = usePrefs();
  const client = useQueryClient();
  const [notice, setNotice] = useState<string>();
  // Coming back from signing in with Yahoo to add a mailbox: said how it went, once.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    // Or from linking a Google account to sign in with.
    const linked = params.get('google-link');
    if (linked) {
      setNotice(
        {
          linked: t('Google is linked: you can sign in with it from now on.'),
          taken: t('That Google account is already linked to another Dakiya user.'),
          declined: t('Google was not given permission, so nothing was linked.'),
        }[linked] ?? t('Linking Google did not work. Try again.'),
      );
      history.replaceState(history.state, '', '/');
      return;
    }
    const gmail = params.get('gmail');
    if (gmail) {
      const address = params.get('address') ?? t('The mailbox');
      setNotice(
        {
          connected: t('{address} is added, signed in with Google.', { address }),
          declined: t('Google was not given permission, so nothing was added.'),
          too_many: t('You can add 50 mail accounts at most. Remove one first.'),
          refused: t('Signed in with Google, but Gmail refused {address}. Try again, or add it with an app password.', { address }),
        }[gmail] ?? t('Signing in with Google did not work. Try again, or add the mailbox with an app password.'),
      );
      history.replaceState(history.state, '', '/');
      return;
    }
    const outcome = params.get('yahoo');
    if (!outcome) return;
    const address = params.get('address') ?? t('The mailbox');
    setNotice(
      {
        connected: t('{address} is added, signed in with Yahoo.', { address }),
        declined: t('Yahoo was not given permission, so nothing was added.'),
        too_many: t('You can add 50 mail accounts at most. Remove one first.'),
        refused: t('Signed in with Yahoo, but Yahoo\'s mail server refused {address}. Try again, or add it with an app password.', { address }),
      }[outcome] ?? t('Signing in with Yahoo did not work. Try again, or add the mailbox with an app password.'),
    );
    history.replaceState(history.state, '', '/');
  }, []);
  /** A sent message still held back on the server, which Undo brings back as a draft. */
  const [held, setHeld] = useState<{ id: string; subject: string; until: Date }>();
  useLiveUpdates((event) => {
    if (event.type === 'new_mail') announceNewMail(event, setNotice);
    if (event.type === 'snooze_over') {
      const [first] = event.messages;
      setNotice(event.messages.length === 1 && first ? t('Back from snooze: {subject}, from {from}', { subject: first.subject || t('(no subject)'), from: first.from }) : tn(event.messages.length, '{n} snoozed message is back', '{n} snoozed messages are back'));
    }
    if (event.type === 'follow_ups') setNotice(event.subjects.length === 1 ? t('No reply yet to "{subject}"', { subject: event.subjects[0] || t('(no subject)') }) : tn(event.subjects.length, '{n} sent message has had no reply yet', '{n} sent messages have had no reply yet'));
    if (event.type === 'send_failed') setNotice(t('"{subject}" could not be sent and is back in Drafts: {reason}', { subject: event.subject || t('(no subject)'), reason: serverText(event.reason) }));
  });
  const [view, setView] = useState<EmailView>('inbox');
  // The account chosen on the rail, remembered in this browser so Dakiya opens on it again, as the phone app does.
  const [accountId, setAccountIdState] = useState<string | undefined>(() => {
    try {
      return localStorage.getItem(ACCOUNT_KEY) ?? undefined;
    } catch {
      return undefined;
    }
  });
  const setAccountId = useCallback((id: string | undefined) => {
    setAccountIdState(id);
    try {
      if (id) localStorage.setItem(ACCOUNT_KEY, id);
      else localStorage.removeItem(ACCOUNT_KEY);
    } catch {
      // Without storage the choice lasts until the page is reloaded.
    }
  }, []);
  // The folder on screen when the view is one particular folder.
  const [mailboxId, setMailboxId] = useState<string>();
  // The tag whose mail is on screen, by keyword, with the tag view.
  const [tagKeyword, setTagKeyword] = useState<string>();
  const tagLookup = useTagLookup();
  // Messages ticked for a bulk action.
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<EmailSummary>();
  const [adding, setAdding] = useState(false);
  // Open again after a reload when the address names it (#settings/…).
  const [settingsOpen, setSettingsOpen] = useState(settingsInAddress);
  // A rule being started from a message or a search, which opens settings at the rules.
  const [ruleDialog, setRuleDialog] = useState<{ title: string; prefill: RulePrefill }>();
  // The sidebar is a drawer on phones and tablets; anything chosen in it closes it.
  const [menuOpen, setMenuOpen] = useState(false);
  const [draft, setDraft] = useState<ComposeDraft>();
  // The message the keyboard is on in the list, and the open message's actions, for shortcuts.
  const [cursorId, setCursorId] = useState<string>();
  const actions = useRef<ConversationActions | undefined>(undefined);
  const [helpOpen, setHelpOpen] = useState(false);
  // The calendar and the contacts are pages with their own addresses, so reloading stays on them
  // and the browser's Back button leaves them.
  const [page, setPage] = useState(pageInAddress);
  const goTo = useCallback((next: Exclude<Page, 'mail'>, query = '') => {
    history.pushState({ dakiya: 'page' }, '', `/${next}${query}`);
    setPage(next);
  }, []);
  const backToMail = useCallback(() => {
    // Reached from the mail: step back to it. Opened by its address or a reload: there is nothing to step back to.
    if ((history.state as { dakiya?: string } | null)?.dakiya === 'page') return history.back();
    history.replaceState(null, '', '/');
    setPage('mail');
  }, []);
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState('');

  const accountsQuery = useAccounts();
  const accounts = accountsQuery.data ?? [];
  // An account remembered from before that is gone (removed, or taken away): back to all of them.
  useEffect(() => {
    if (accountId && accountsQuery.data && !accountsQuery.data.some((a) => a.id === accountId)) setAccountId(undefined);
  }, [accountId, accountsQuery.data, setAccountId]);
  // Addresses to write from: only those of mailboxes the user may send from, not ones they can merely read.
  const readOnlyAccounts = new Set(accounts.filter((a) => a.access === 'read').map((a) => a.id));
  const identities = (useIdentities().data ?? []).filter((identity) => !readOnlyAccounts.has(identity.accountId));
  const savedDrafts = useDrafts().data ?? [];
  // Unsent messages are listed in Drafts, above whatever the mail server holds in its own Drafts folder.
  const showDrafts = view === 'drafts' && !search && savedDrafts.length > 0;
  const mailboxes = useMailboxes().data ?? [];
  const bulk = useBulk();
  const snooze = useSnooze();
  const emptyFolder = useEmptyFolder();
  const senders = useSenderMutations();
  const confirm = useConfirm();
  const { reminders, dismiss: dismissReminder } = useEventReminders();
  // The server times reminders it sends by mail, so it is told where this person is: the zone chosen in settings, else the browser's.
  const { mutate: updateMe } = useUpdateMe();
  const timeZone = prefs.timeZone && prefs.timeZone !== 'auto' ? prefs.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
  useEffect(() => {
    if (timeZone) updateMe({ timeZone });
  }, [timeZone, updateMe]);
  // The inbox's sections, when turned on in settings; the screener can be on with or without them.
  const sectioned = prefs.inboxSections || prefs.screener;
  const [section, setSection] = useState<InboxSection['section']>('primary');
  const inboxSection = sectioned && view === 'inbox' ? { section, screener: prefs.screener } : undefined;
  // The attachments view lists files rather than messages, with a list of its own.
  const library = view === 'attachments' && !search;
  // While searching: newest first, or best match first.
  const [searchSort, setSearchSort] = useState<'date' | 'best'>('date');
  const emailsQuery = useEmails(
    view,
    accountId,
    search,
    view === 'tag' ? tagKeyword : mailboxId,
    prefs.conversations,
    inboxSection,
    !library,
    searchSort,
  );
  const ranked = emailsQuery.data?.pages[0]?.ranked === true;
  // Searched with no connection: only the mail held in the browser was looked through.
  const searchedKept = Boolean(search && (emailsQuery.data?.pages[0] as { offline?: boolean } | undefined)?.offline);
  const ai = useAi();
  // A question being asked of the inbox, and the messages being sorted with AI.
  const [asking, setAsking] = useState<string>();
  const [aiSorting, setAiSorting] = useState<EmailSummary[]>();
  // On a wide screen an open message can sit beside the list or beneath it, as the reader chose; on a phone it always takes the screen.
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const pane = isDesktop ? prefs.readingPane : 'full';
  const { merge } = useMerge();
  const later = useReplyLater();
  // How much is waiting on the reply-later pile, said above the inbox.
  const pile = useEmails('later', accountId, '', undefined, false, undefined, view === 'inbox' && !search);
  const pileCount = pile.data?.pages[0]?.emails.length ?? 0;
  const loaded = useMemo(() => emailsQuery.data?.pages.flatMap((p) => p.emails) ?? [], [emailsQuery.data]);
  // What the mail servers themselves found for the search on screen, beyond what was already loaded.
  const serverSearch = useServerSearch();
  const [serverFound, setServerFound] = useState<{ q: string; scope: string; result: ServerSearchResponse }>();
  const foundHere = serverFound && serverFound.q === search && serverFound.scope === (accountId ?? '') ? serverFound.result : undefined;
  const emails = useMemo(() => {
    if (!foundHere) return loaded;
    const have = new Set(loaded.map((e) => e.id));
    return [...loaded, ...foundHere.emails.filter((e) => !have.has(e.id))].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  }, [loaded, foundHere]);
  const extraFound = foundHere ? emails.length - loaded.length : 0;
  const askServers = () =>
    serverSearch.mutate({ q: search, ...(accountId ? { accountId } : {}) }, { onSuccess: (result) => setServerFound({ q: search, scope: accountId ?? '', result }) });
  // The end of a folder's loaded mail, when the mail server holds more of it.
  const loadOlder = useLoadOlder();
  const olderOnServer = !search && !emailsQuery.hasNextPage && emailsQuery.data?.pages.at(-1)?.olderOnServer === true;

  // An attachment opened straight from the list, without opening its message.
  const [listViewing, setListViewing] = useState<{ emailId: string; attachments: AttachmentInfo[]; startAt: number }>();
  async function openAttachment(summary: EmailSummary, at: number) {
    try {
      const { email } = await fetchEmail(client, summary.id);
      const files = email.attachments.filter((a) => !a.inline);
      // The list knows the attachment by its name and place; the message itself is matched to that, in case the two count differently.
      const name = summary.attachmentNames[at];
      const earlier = summary.attachmentNames.slice(0, at).filter((n) => n === name).length;
      const wanted = files.filter((a) => a.filename === name)[earlier] ?? files[at];
      if (!wanted) return openMessage(summary);
      const viewable = files.filter((a) => previewKind(a));
      const startAt = viewable.findIndex((a) => a.index === wanted.index);
      if (startAt >= 0) return setListViewing({ emailId: email.id, attachments: viewable, startAt });
      // Nothing here can show it, so it is saved to a file instead.
      const link = document.createElement('a');
      link.href = attachmentUrl(email.id, wanted.index);
      link.download = wanted.filename;
      link.click();
    } catch (err) {
      setNotice(err instanceof Error ? t('The attachment could not be opened: {message}', { message: err.message }) : t('The attachment could not be opened.'));
    }
  }

  /** What follows the last message: a way to reach mail and words that have not been loaded. */
  const listFooter = search ? (
    <div className="mx-2 mt-2 flex flex-col items-start gap-1.5 px-3.5 pb-3 text-[13px] text-fg-3">
      {foundHere ? (
        <span>
          {extraFound === 0 ? t('The mail servers found nothing more.') : tn(extraFound, '{n} more found by the mail servers, in whole messages and older mail.', '{n} more found by the mail servers, in whole messages and older mail.')}
        </span>
      ) : (
        <>
          <span>{t('This search covered the subject, people and first line of the mail loaded so far.')}</span>
          {allows(user.permissions, 'rules', 'edit') && ruleFromSearch(search, accounts).length > 0 && (
            <GhostButton
              type="button"
              onClick={() => {
                setRuleDialog({ title: t('Make a rule for mail like this'), prefill: { name: t('Mail like “{search}”', { search: describeSearch(search).slice(0, 60) }), conditions: ruleFromSearch(search, accounts) } });
              }}
              className="-ml-3.5 h-9"
            >
              {t('Make a rule for mail like this')}
            </GhostButton>
          )}
          <GhostButton type="button" onClick={askServers} disabled={serverSearch.isPending} className="-ml-3.5 h-9">
            {serverSearch.isPending ? t('Searching the mail servers') : t('Search whole messages and older mail')}
          </GhostButton>
        </>
      )}
      {foundHere?.problems.map((problem) => (
        <span key={problem.address} role="alert" className="text-fg-2">
          {t('{address} could not be searched: {reason}', { address: problem.address, reason: problem.reason })}
        </span>
      ))}
      {serverSearch.error && <span role="alert" className="text-fg-2">{serverSearch.error.message}</span>}
    </div>
  ) : olderOnServer ? (
    <div className="mx-2 mt-2 flex flex-col items-start gap-1.5">
      <GhostButton
        type="button"
        disabled={loadOlder.isPending}
        onClick={() =>
          loadOlder.mutate(
            { view, ...(accountId ? { accountId } : {}), ...(mailboxId ? { mailboxId } : {}) },
            { onSuccess: ({ loaded: count }) => setNotice(count === 0 ? t('There was nothing older to load.') : tn(count, 'Loaded {n} older message.', 'Loaded {n} older messages.')) },
          )
        }
      >
        {loadOlder.isPending ? t('Loading from the mail server') : t('Load older messages from the mail server')}
      </GhostButton>
      {loadOlder.error && <span role="alert" className="px-3.5 text-[13px] text-fg-2">{loadOlder.error.message}</span>}
    </div>
  ) : undefined;

  const folder = FOLDERS.find((f) => f.view === view);
  const openFolder = view === 'mailbox' ? mailboxes.find((m) => m.id === mailboxId) : undefined;
  const openTag = view === 'tag' && tagKeyword ? tagLookup.get(tagKeyword) : undefined;
  const title = search
    ? t('Search')
    : openFolder
      ? customFolders([openFolder])[0]!.label
      : openTag
        ? openTag.name
        : (folder?.label ?? t('Mail'));
  const scopeAccount = accounts.find((a) => a.id === accountId);
  const firstSyncRunning = accounts.some((a) => !a.lastSyncAt && !a.lastError);

  // A tick only means something while its message is still on screen.
  useEffect(() => {
    setChecked((current) => {
      if (current.size === 0) return current;
      const present = new Set(emails.map((e) => e.id));
      const kept = [...current].filter((id) => present.has(id));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [emails]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  // Without a connection the app still opens, but no mail can be loaded or sent.
  const [offline, setOffline] = useState(() => !navigator.onLine);
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  // The browser tab shows how much unread mail is waiting, when that is wanted.
  const unreadTotal = accounts.reduce((sum, a) => sum + a.unread, 0);
  useEffect(() => {
    document.title = prefs.notifyTitle && unreadTotal > 0 ? `(${unreadTotal}) Dakiya` : t('Dakiya');
  }, [prefs.notifyTitle, unreadTotal]);

  // Search as the user types, but not on every keystroke.
  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchText.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchText]);

  // An open message takes over the whole panel. It is also a step in the
  // browser's history, so the browser's own Back button returns to the list too.
  const listRef = useRef<HTMLDivElement>(null);
  // Where the list was scrolled to: inside the panel on wide screens, the page itself on a phone.
  const listScroll = useRef(0);
  const pageScroll = useRef(0);
  const openMessage = useCallback((email: EmailSummary) => {
    // Beside the list, one open message replaces another: Back still returns to the list in one step.
    if ((history.state as { dakiya?: string } | null)?.dakiya === 'message' && getPrefs().readingPane !== 'full' && matchMedia(DESKTOP_QUERY).matches) {
      setSelected(email);
      return;
    }
    listScroll.current = listRef.current?.scrollTop ?? 0;
    pageScroll.current = window.scrollY;
    history.pushState({ dakiya: 'message' }, '');
    setSelected(email);
    window.scrollTo(0, 0);
  }, []);
  const closeMessage = useCallback(() => {
    if ((history.state as { dakiya?: string } | null)?.dakiya === 'message') history.back();
    else setSelected(undefined);
  }, []);
  useEffect(() => {
    const onPop = () => {
      setPage(pageInAddress());
      // Back from the calendar or contacts to a message that was open beneath them leaves it open.
      if ((history.state as { dakiya?: string } | null)?.dakiya !== 'message') setSelected(undefined);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  // A notification clicked: the message it was about, or the calendar for a reminder. Given in the address when it
  // opened Dakiya, or by the service worker when Dakiya was already open.
  useEffect(() => {
    const show = (url: string) => {
      const target = new URL(url, location.origin);
      if (target.pathname === '/calendar') return goTo('calendar');
      const id = target.searchParams.get('open');
      if (id)
        void fetchEmail(client, id).then(
          ({ email }) => openMessage(email),
          () => setNotice(t('That message is no longer there.')),
        );
    };
    if (new URLSearchParams(location.search).has('open')) {
      show(location.href);
      history.replaceState(history.state, '', '/');
    }
    const onMessage = (event: MessageEvent<{ type?: string; url?: string }>) => {
      if (event.data?.type === 'dakiya-open' && event.data.url) show(event.data.url);
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Back at the list, return to where the reader was.
  const isOpen = selected !== undefined;
  useLayoutEffect(() => {
    if (isOpen) return;
    if (listRef.current) listRef.current.scrollTop = listScroll.current;
    window.scrollTo(0, pageScroll.current);
  }, [isOpen]);

  /** Shows a view; with the mailbox view the folder `place` names, with the tag view the tag of that keyword. */
  function changeView(next: EmailView, place?: string) {
    setMenuOpen(false);
    setSearchText('');
    setChecked(new Set());
    setCursorId(undefined);
    setView(next);
    setMailboxId(next === 'mailbox' ? place : undefined);
    setTagKeyword(next === 'tag' ? place : undefined);
    listScroll.current = 0;
    pageScroll.current = 0;
    closeMessage();
  }

  // What the user's role allows decides which parts of the app are offered at all. The server enforces the same.
  const can = (area: PermissionArea, level: PermissionLevel) => allows(user.permissions, area, level);
  // New mail goes out from the account on show, else the person's main account.
  const writingFrom = accountId ?? user.mainAccountId;
  const compose = identities.length > 0 && can('mail', 'edit') ? () => setDraft(newDraft(identities, writingFrom)) : undefined;

  /**
   * "Empty Trash" (or Spam) for the list on screen: every such folder in view that the user manages. Absent
   * anywhere else, and while searching.
   */
  function emptyAction(): { onEmpty?: () => void; emptyLabel?: string } {
    const role = view === 'trash' || view === 'junk' ? view : view === 'mailbox' ? mailboxes.find((m) => m.id === mailboxId)?.role : undefined;
    if (search || (role !== 'trash' && role !== 'junk')) return {};
    const managed = new Set(accounts.filter((a) => a.access === 'full').map((a) => a.id));
    const targets = mailboxes.filter((m) => m.role === role && managed.has(m.accountId) && (view !== 'mailbox' || m.id === mailboxId) && (!accountId || m.accountId === accountId));
    if (targets.length === 0) return {};
    const label = role === 'junk' ? t('Spam') : t('Trash');
    return {
      emptyLabel: label,
      onEmpty: () =>
        void Promise.all(targets.map((m) => emptyFolder.mutateAsync(m.id))).then(
          (results) => setNotice(t('{label} emptied: {n} deleted for good.', { label, n: results.reduce((sum, r) => sum + r.removed, 0) })),
          (err: unknown) => setNotice(err instanceof Error ? err.message : t('{label} could not be emptied.', { label })),
        ),
    };
  }

  /** The open message's place in the list, and the way to the ones either side of it. */
  function neighbours(open: EmailSummary) {
    const index = emails.findIndex((e) => e.id === open.id);
    if (index === -1) return {};
    const newer = emails[index - 1];
    const older = emails[index + 1];
    return {
      position: t('{position} of {total}', { position: index + 1, total: emails.length }),
      onNewer: newer ? () => setSelected(newer) : undefined,
      onOlder: older ? () => setSelected(older) : undefined,
    };
  }

  /** Opens a saved draft for writing. A message waiting to be sent has its send cancelled first. */
  async function openDraft(saved: Draft) {
    if (!saved.sendAt) return setDraft(fromSaved(saved));
    try {
      const cancelled = await draftsApi.cancelSchedule(saved.id);
      void client.invalidateQueries({ queryKey: ['drafts'] });
      setNotice(t('The scheduled send was cancelled. Send it, or schedule it again, when you are done.'));
      setDraft(fromSaved(cancelled));
    } catch (err) {
      setNotice(err instanceof Error ? err.message : t('The scheduled send could not be cancelled.'));
    }
  }

  function toggleChecked(id: string) {
    setChecked((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  /** Every message a list row stands for: all of a conversation's, or the one. */
  const idsOf = (email: EmailSummary) => email.conversation?.ids ?? [email.id];
  const checkedIds = () => emails.filter((e) => checked.has(e.id)).flatMap(idsOf);

  function runSnooze(ids: string[], until: Date | null, after?: () => void) {
    if (ids.length === 0) return;
    snooze.mutate(
      { ids, until: until ? until.toISOString() : null },
      {
        onSuccess: () => {
          setChecked(new Set());
          setNotice(until ? t('Snoozed until {until}. Find it under Snoozed until then.', { until: dayAndTime(until) }) : t('Back in its folder'));
          after?.();
        },
      },
    );
  }

  function runBulk(action: Pick<BulkRequest, 'move' | 'flags' | 'tags'>) {
    bulk.mutate(
      { ids: checkedIds(), ...action },
      {
        onSuccess: ({ done, skipped }) => {
          // Tagging leaves the messages ticked, to tag them again or act on them.
          if (!action.tags) setChecked(new Set());
          if (skipped > 0) {
            setNotice(done > 0 ? t('{done} done, {skipped} already there or not changed', { done, skipped }) : t('Nothing changed: these messages are already there, or the account has no such folder'));
          }
        },
      },
    );
  }

  /** Not spam, for the ticked messages in Spam: asked first, then their senders trusted from now on, and the messages back in the inbox. */
  function notSpam() {
    const ids = checkedIds();
    const addresses = [...new Set(emails.filter((e) => checked.has(e.id)).map((e) => e.from[0]?.address.toLowerCase()).filter((a): a is string => !!a))];
    confirm.ask({
      title: addresses.length === 1 ? t('Not spam: trust {address}?', { address: addresses[0] }) : t('Not spam: trust {length} senders?', { length: addresses.length }),
      detail: tn(ids.length, 'This message goes to your inbox, and its sender becomes a safe sender: their mail is never left in Spam again.', 'These {n} messages go to your inbox, and their senders become safe senders: their mail is never left in Spam again.'),
      yes: t('Trust and move'),
      onYes: () =>
        void (async () => {
          try {
            for (const value of addresses) await senders.put.mutateAsync({ kind: 'safe', value });
          } catch (err) {
            setNotice(err instanceof Error ? err.message : t('The senders could not be trusted.'));
            return;
          }
          bulk.mutate(
            { ids, move: { to: 'inbox' } },
            {
              onSuccess: ({ done }) => {
                setChecked(new Set());
                setNotice(
                  tn(done, 'One message moved to the inbox.', '{n} messages moved to the inbox.') +
                    ' ' +
                    (addresses.length === 1 ? t('{address} is now safe, so their mail will not be left in Spam.', { address: addresses[0] }) : tn(addresses.length, '{n} sender is now safe, so their mail will not be left in Spam.', '{n} senders are now safe, so their mail will not be left in Spam.')),
                );
              },
            },
          );
        })(),
    });
  }
  const inSpam = !search && (view === 'junk' || (view === 'mailbox' && mailboxes.find((m) => m.id === mailboxId)?.role === 'junk'));

  // Keyboard shortcuts, after Gmail's. Re-registered each render so they always see the current list and message.
  const lastG = useRef(0);
  useEffect(() => {
    if (!prefs.shortcuts) return;
    const onKey = (event: KeyboardEvent) => {
      if (typingElsewhere(event)) return;
      const key = event.key;
      const handled = (run?: () => void) => {
        event.preventDefault();
        run?.();
      };

      // "G" then a letter jumps to a folder.
      if (Date.now() - lastG.current < 1500) {
        lastG.current = 0;
        const target = ({ i: 'inbox', s: 'starred', d: 'drafts', t: 'sent' } as const)[key.toLowerCase() as 'i' | 's' | 'd' | 't'];
        if (target) return handled(() => changeView(target));
      }
      if (key === 'g') return handled(() => (lastG.current = Date.now()));
      if (key === '?') return handled(() => setHelpOpen(true));
      if (key === 'c') return handled(compose);
      if (key === '/') return handled(focusSearch);

      const index = emails.findIndex((e) => e.id === (selected?.id ?? cursorId));
      const neighbour = (step: 1 | -1) => emails[Math.min(Math.max(index + step, 0), emails.length - 1)];

      // B opens the snooze choices of whatever is being acted on, the open message or the ticked ones; L its tags.
      const openMenu = (name: 'snooze' | 'tags') => {
        const button = [...document.querySelectorAll<HTMLButtonElement>(`[data-shortcut="${name}"]`)].find((b) => b.offsetParent !== null && !b.disabled);
        if (button && button.getAttribute('aria-expanded') !== 'true') button.click();
      };
      const openSnooze = () => openMenu('snooze');

      if (selected) {
        const open = actions.current;
        if (key === 'b') return handled(openSnooze);
        if (key === 'l') return handled(() => openMenu('tags'));
        if (key === 'u' || key === 'Escape') return handled(closeMessage);
        // The neighbouring message replaces this one in place, so Back still returns to the list.
        if (key === 'j' || key === 'k') return handled(() => setSelected(neighbour(key === 'j' ? 1 : -1) ?? selected));
        if (key === 'e') return handled(open?.archive);
        if (key === '#') return handled(open?.remove);
        if (key === 'r') return handled(() => open?.respond('reply'));
        if (key === 'a') return handled(() => open?.respond('all'));
        if (key === 'f') return handled(() => open?.respond('forward'));
        if (key === 's') return handled(open?.toggleFlag);
        if (key === 'U') return handled(open?.markUnread);
        if (key === 'I') return handled(open?.markRead);
        return;
      }

      if (key === 'j' || key === 'k') return handled(() => setCursorId((index === -1 ? emails[0] : neighbour(key === 'j' ? 1 : -1))?.id));
      const current = index === -1 ? undefined : emails[index];
      // Enter on a focused button or link belongs to that control.
      const onControl = (event.target as HTMLElement | null)?.closest('button, a') != null;
      if ((key === 'Enter' && !onControl) || key === 'o') return current && handled(() => openMessage(current));
      if (key === 'x') return current && handled(() => toggleChecked(current.id));
      if (key === 'b' || key === 'l') {
        const name = key === 'b' ? 'snooze' : 'tags';
        if (checked.size > 0) return handled(() => openMenu(name));
        // With nothing ticked, the highlighted message is ticked so the toolbar offers its button.
        return current && handled(() => {
          setChecked(new Set([current.id]));
          requestAnimationFrame(() => requestAnimationFrame(() => openMenu(name)));
        });
      }

      // Everything below acts on the ticked messages, or on the highlighted one when none are ticked.
      const ids = checked.size > 0 ? checkedIds() : current ? idsOf(current) : [];
      if (ids.length === 0) return;
      const act = (action: Pick<BulkRequest, 'move' | 'flags'>, leaves: boolean) =>
        handled(() => {
          // When the highlighted message is about to leave the list, the highlight moves to the one after it.
          if (leaves && current && checked.size === 0) setCursorId((emails[index + 1] ?? emails[index - 1])?.id);
          bulk.mutate({ ids, ...action }, { onSuccess: () => setChecked(new Set()) });
        });
      if (key === 'e') return act({ move: { to: 'archive' } }, true);
      if (key === '#') return act({ move: { to: 'trash' } }, true);
      if (key === 'I') return act({ flags: { unread: false } }, false);
      if (key === 'U') return act({ flags: { unread: true } }, false);
      if (key === 's') return act({ flags: { flagged: !(current?.isFlagged ?? false) } }, false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  let listBody: ReactNode;
  if (accountsQuery.isSuccess && accounts.length === 0) {
    listBody = (
      <EmptyState title={t('No accounts yet')} action={<PrimaryButton onClick={() => setAdding(true)}>{t('Add account')}</PrimaryButton>}>
        {t('Connect a mail account and its messages appear here.')}
      </EmptyState>
    );
  } else if (emailsQuery.isError) {
    listBody = <EmptyState title={t('Could not load mail')}>{emailsQuery.error.message}</EmptyState>;
  } else if (emailsQuery.isPending) {
    listBody = <EmptyState title={t('Loading')}>{t('Fetching your messages.')}</EmptyState>;
  } else if (emails.length === 0 && showDrafts) {
    listBody = null;
  } else if (emails.length === 0) {
    listBody = firstSyncRunning ? (
      <EmptyState title={t('Syncing')}>{t('Loading messages from your mail server. This can take a minute.')}</EmptyState>
    ) : (
      <EmptyState
        title={search ? t('No matches') : t('Nothing here')}
        action={
          search ? (
            foundHere ? undefined : (
              <PrimaryButton onClick={askServers} disabled={serverSearch.isPending}>
                {serverSearch.isPending ? t('Searching the mail servers') : t('Search whole messages and older mail')}
              </PrimaryButton>
            )
          ) : (
            listFooter
          )
        }
      >
        {search
          ? foundHere
            ? t('The mail servers found nothing either.')
            : (serverSearch.error?.message ?? t('Nothing in your loaded mail matches. The mail servers can look through whole messages and older mail.'))
          : view === 'snoozed'
            ? t('Messages you snooze wait here until they are due.')
            : view === 'tag'
              ? t('Nothing has this tag. Tag messages from the tag button above a message, or with L.')
              : t('This view is clear.')}
      </EmptyState>
    );
  } else {
    listBody = (
      <MessageList
        emails={emails}
        accounts={accounts}
        onSelect={openMessage}
        checked={checked}
        onToggle={toggleChecked}
        // Flagging marks the newest message; removing the flag clears it from the whole conversation.
        onFlag={(email) => bulk.mutate({ ids: email.isFlagged ? idsOf(email) : [email.id], flags: { flagged: !email.isFlagged } })}
        cursorId={cursorId}
        hasMore={emailsQuery.hasNextPage}
        loadingMore={emailsQuery.isFetchingNextPage}
        onLoadMore={() => void emailsQuery.fetchNextPage()}
        onOpenAttachment={(email, at) => void openAttachment(email, at)}
        footer={listFooter}
        bundle={prefs.bundleSenders && !search}
        onSwipe={(email, action) => {
          if (action === 'archive' || action === 'trash') return bulk.mutate({ ids: idsOf(email), move: { to: action } });
          if (action === 'read') return bulk.mutate({ ids: idsOf(email), flags: { unread: !email.isUnread } });
          // As the flag button does: flagging marks the newest message, removing the flag clears the conversation.
          if (action === 'flag') return bulk.mutate({ ids: email.isFlagged ? idsOf(email) : [email.id], flags: { flagged: !email.isFlagged } });
          later.mutate({ ids: [email.id], later: !email.replyLater });
        }}
      />
    );
  }

  return (
    // A fixed frame on every screen size: the toolbars stay put while the list or the open message
    // scrolls inside the panel. The padding keeps content clear of a phone's notch and home bar.
    <div className="relative flex h-dvh overflow-hidden bg-bg pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] text-fg">
      {/* While the calendar or contacts page is over the mail, the mail beneath is out of reach, for the keyboard and screen readers too. */}
      <div className="contents" {...(page !== 'mail' ? { inert: true, 'aria-hidden': true } : {})}>
      <Sidebar
        user={user}
        accounts={accounts}
        view={view}
        onSelectView={changeView}
        mailboxes={mailboxes}
        mailboxId={mailboxId}
        tagKeyword={tagKeyword}
        onSelectTag={(keyword) => changeView('tag', keyword)}
        onSelectMailbox={(id) => {
          // A folder of another account than the one being shown alone: show that folder, not an empty list.
          const owner = mailboxes.find((m) => m.id === id)?.accountId;
          if (accountId && owner && owner !== accountId) setAccountId(undefined);
          changeView('mailbox', id);
        }}
        accountId={accountId}
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        onSelectAccount={(id) => {
          // The drawer stays open on a phone, as the app's does: the account's folders are then a tap away.
          setChecked(new Set());
          setAccountId(id);
          // A folder is one account's own. Another account has no mail in it, so it opens on its inbox, as in the phone app.
          if (id && view === 'mailbox' && mailboxes.find((m) => m.id === mailboxId)?.accountId !== id) {
            setView('inbox');
            setMailboxId(undefined);
          }
          listScroll.current = 0;
          pageScroll.current = 0;
          closeMessage();
        }}
        onCompose={compose && (() => {
          setMenuOpen(false);
          compose();
        })}
        search={searchText}
        onSearch={setSearchText}
        onAsk={ai.on ? (text) => setAsking(text) : undefined}
        draftCount={savedDrafts.length}
        onAddAccount={() => {
          setMenuOpen(false);
          setAdding(true);
        }}
        showContacts={can('contacts', 'view')}
        showCalendar={can('calendar', 'view')}
        onOpenContacts={() => {
          setMenuOpen(false);
          goTo('contacts');
        }}
        onOpenCalendar={() => {
          setMenuOpen(false);
          goTo('calendar');
        }}
        onOpenSettings={() => {
          setMenuOpen(false);
          setSettingsOpen(true);
        }}
        theme={theme}
        onToggleTheme={toggle}
      />

      <div className="flex min-h-0 min-w-0 flex-1 p-2 max-sm:p-0 lg:pl-0">
        <main className={'flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-[14px] border border-line bg-panel max-sm:rounded-none max-sm:border-0 ' + (pane === 'right' ? 'flex-row' : 'flex-col')}>
          {/* The list stays mounted while a message is open, so going back is instant. Beside or above the message it stays in view. */}
          <section
            aria-label={t('Message list')}
            className={
              'min-h-0 min-w-0 flex-col ' +
              (pane === 'right' ? 'flex w-[min(480px,42%)] flex-none border-r border-line' : pane === 'below' ? 'flex h-[44%] flex-none border-b border-line' : selected ? 'hidden' : 'flex flex-1')
            }
          >
            {inboxSection && !search && (
              <InboxTabs
                sections={prefs.inboxSections}
                screener={prefs.screener}
                value={section}
                onChange={(next) => {
                  setSection(next);
                  setChecked(new Set());
                  closeMessage();
                }}
              />
            )}
            <ListToolbar
              {...emptyAction()}
              title={title}
              scope={scopeAccount?.address ?? t('All accounts')}
              menuOpen={menuOpen}
              onOpenMenu={() => setMenuOpen(true)}
              emails={library ? [] : emails}
              checked={checked}
              onCheckAll={(all) => setChecked(all ? new Set(emails.map((e) => e.id)) : new Set())}
              onAiSort={ai.on && can('mail', 'edit') ? () => setAiSorting(emails.filter((e) => checked.has(e.id))) : undefined}
              onLater={(onPile) =>
                later.mutate(
                  { ids: checkedIds(), later: onPile },
                  { onSuccess: ({ done }) => (setChecked(new Set()), setNotice(onPile ? tn(done, 'One message is on your pile under Reply later.', '{n} messages are on your pile under Reply later.') : t('Taken off your reply-later pile.'))) },
                )
              }
              onMerge={() =>
                merge.mutate(
                  emails.filter((e) => checked.has(e.id)).map((e) => e.id),
                  {
                    onSuccess: () => {
                      setChecked(new Set());
                      setNotice(t('Merged into one conversation. Only you see them together; open it to separate them again.'));
                    },
                    onError: (err) => setNotice(err.message),
                  },
                )
              }
              mailboxes={mailboxes}
              currentMailboxId={mailboxId}
              busy={bulk.isPending || snooze.isPending || emptyFolder.isPending}
              onBulk={runBulk}
              onNotSpam={inSpam && can('mail', 'edit') ? notSpam : undefined}
              onSnooze={(until) => runSnooze(checkedIds(), until)}
            />
            {(bulk.error ?? snooze.error) && (
              <div className="flex-none px-4 pb-2">
                <ErrorNote>{(bulk.error ?? snooze.error)?.message}</ErrorNote>
              </div>
            )}
            <PasswordPrompts accounts={accounts} />
            <OfflineStrip />
            <FollowUpStrip
              enabled={view === 'inbox' && !search && can('mail', 'view')}
              onOpen={(emailId) =>
                void fetchEmail(client, emailId).then(
                  ({ email }) => openMessage(email),
                  (err: unknown) => setNotice(err instanceof Error ? err.message : t('The message could not be opened.')),
                )
              }
            />
            {/* A search is narrowed with chips under the box; each writes the search text. */}
            {search && <SearchChips value={searchText} onChange={(text) => { setSearchText(text); rememberSearch(text); }} />}
            {search && (
              <div role="group" aria-label={t('Sort results')} className="flex flex-none flex-wrap items-center gap-1 px-4 pb-2 text-[13px]">
                {(['date', 'best'] as const).map((order) => (
                  <button
                    key={order}
                    type="button"
                    aria-pressed={searchSort === order}
                    onClick={() => setSearchSort(order)}
                    className={'h-8 rounded-lg px-2.5 ' + (searchSort === order ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
                  >
                    {order === 'date' ? t('Newest first') : t('Best match first')}
                  </button>
                ))}
                {searchedKept && <span className="px-1.5 text-fg-2">{t('No connection: only mail already on this device was searched.')}</span>}
                {searchSort === 'best' && !emailsQuery.isPending && !searchedKept && (
                  <span className="px-1.5 text-fg-3">{ranked ? t('The best matches of the newest mail, as one page.') : t('Best match needs the search index, which this server does not have yet. Newest first instead.')}</span>
                )}
              </div>
            )}
            {view === 'inbox' && !search && pileCount > 0 && (
              <button
                type="button"
                onClick={() => changeView('later')}
                className="mx-4 mb-2 flex flex-none items-center gap-2 rounded-[10px] border border-line px-3 py-2 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg"
              >
                <span className="min-w-0 flex-1">
                  {pileCount >= 50 ? t('50 or more messages on your pile to reply to later.') : tn(pileCount, 'One message on your pile to reply to later.', '{n} messages on your pile to reply to later.')}
                </span>
                <span className="flex-none font-medium text-fg">{t('Open the pile')}</span>
              </button>
            )}
            {offline && (
              <p role="status" className="mx-4 mb-2 flex-none rounded-[10px] border border-line-strong px-3 py-2 text-[13px] text-fg-2">
                {t('You are offline. Mail will load, and anything you send will go, once the connection is back.')}
              </p>
            )}
            {/* Below desktop width the sidebar is tucked away, so search sits above the list. */}
            <div className="flex-none px-3 pb-2 lg:hidden">
              <SearchField value={searchText} onChange={setSearchText} onAsk={ai.on ? (text) => setAsking(text) : undefined} />
            </div>
            {library ? (
              <AttachmentLibrary accounts={accounts} accountId={accountId} onOpenFile={(email, at) => void openAttachment(email, at)} onOpenMessage={openMessage} />
            ) : (
            /* Positioned so that labels hidden off-screen for screen readers scroll with their rows instead of stretching the page.
               A container, so its rows lay themselves out by how wide the list is, beside a message or not. */
            <div ref={listRef} className="@container relative flex min-h-0 flex-1 flex-col overflow-y-auto">
              {showDrafts && (
                <DraftList
                  drafts={savedDrafts}
                  identities={identities}
                  accounts={accounts}
                  openId={draft?.id}
                  onOpen={(saved) => void openDraft(saved)}
                />
              )}
              {listBody}
            </div>
            )}
          </section>

          {!selected && pane !== 'full' && (
            <section aria-label={t('Conversation')} className="flex min-h-0 min-w-0 flex-1 items-center justify-center px-6 text-center text-fg-3">
              {t('Choose a message to read it here.')}
            </section>
          )}
          {selected && (
            <section aria-label={t('Conversation')} className="flex min-h-0 min-w-0 flex-1 flex-col">
              {inboxSection?.section === 'screener' && selected.from[0] && (
                <ScreenerBar
                  address={selected.from[0].address}
                  onLetIn={() => {
                    const address = selected.from[0]!.address.toLowerCase();
                    confirm.ask({
                      title: t('Let {address} in?', { address }),
                      detail: t('They become a safe sender: their mail comes straight to your inbox and is never left in Spam.'),
                      yes: t('Let in'),
                      onYes: () =>
                        senders.put.mutate({ kind: 'safe', value: address }, {
                          onSuccess: () => {
                            void client.invalidateQueries({ queryKey: ['emails'] });
                            setNotice(t('{address} can now reach your inbox.', { address }));
                            closeMessage();
                          },
                        }),
                    });
                  }}
                  onBlock={() => {
                    const address = selected.from[0]!.address.toLowerCase();
                    confirm.ask({
                      title: t('Block {address}?', { address }),
                      detail: t('This message and all their new mail go to Spam. You can unblock them in Settings, under Mail.'),
                      yes: t('Block'),
                      onYes: () =>
                        senders.put.mutate({ kind: 'blocked', value: address }, {
                          onSuccess: () =>
                            bulk.mutate(
                              { ids: idsOf(selected), move: { to: 'junk' } },
                              { onSettled: () => (setNotice(t('{address} is blocked. Their mail goes to Spam.', { address })), closeMessage()) },
                            ),
                        }),
                    });
                  }}
                  busy={senders.put.isPending || bulk.isPending}
                />
              )}
              <Conversation
                key={selected.id}
                selected={selected}
                accounts={accounts}
                mailboxes={mailboxes}
                onRespond={(email: EmailDetail, mode) =>
                  setDraft(mode === 'forward' ? forwardDraft(email, identities) : replyDraft(email, identities, mode))
                }
                onBack={closeMessage}
                onDone={closeMessage}
                onSnooze={(ids, until) => runSnooze(ids, until, closeMessage)}
                onNotice={setNotice}
                onOpenDraft={(taken) => {
                  void client.invalidateQueries({ queryKey: ['drafts'] });
                  void client.invalidateQueries({ queryKey: ['presence'] });
                  void openDraft(taken);
                }}
                person={{
                  onWrite: compose ? (address) => setDraft({ ...newDraft(identities, selected.accountId), to: `${address}, ` }) : undefined,
                  onSearch: (address) => {
                    closeMessage();
                    setSearchText(address);
                    setSearch(address);
                  },
                  onOpenContact: can('contacts', 'view') ? (address) => goTo('contacts', `?q=${encodeURIComponent(address)}`) : undefined,
                  canAdd: can('contacts', 'edit'),
                }}
                actionsRef={actions}
                onMakeRule={
                  can('rules', 'edit')
                    ? (email) => {
                        const sender = email.from[0];
                        setRuleDialog({
                          title: t('Make a rule from this'),
                          prefill: {
                            name: t('Mail from {name}', { name: sender?.name || sender?.address || t('this sender') }),
                            conditions: sender ? [{ field: 'from', op: 'contains', value: sender.address.toLowerCase() }] : [],
                            emailId: email.id,
                          },
                        });
                      }
                    : undefined
                }
                {...neighbours(selected)}
              />
            </section>
          )}
        </main>
      </div>
      </div>

      {compose && !draft && !selected && (
        <button
          type="button"
          aria-label={t('Compose')}
          onClick={compose}
          className="fixed right-[max(1rem,env(safe-area-inset-right))] bottom-[max(1rem,env(safe-area-inset-bottom))] z-10 flex size-14 items-center justify-center rounded-2xl bg-primary text-on-primary shadow-pop lg:hidden"
        >
          <PencilIcon size={20} strokeWidth={1.8} />
        </button>
      )}

      {draft && (
        <Compose
          // A different draft replaces the open one instead of merging into it.
          key={draft.id}
          initial={draft}
          identities={identities}
          accounts={accounts}
          // Only this one: a send that ends late must not close another message opened meanwhile.
          onClose={() => setDraft((open) => (open?.id === draft.id ? undefined : open))}
          onSent={(later) => {
            setDraft((open) => (open?.id === draft.id ? undefined : open));
            setNotice(later ? t('You are offline. The message will be sent when the connection is back.') : t('Message sent'));
          }}
          onHeld={(message) => {
            setDraft(undefined);
            setHeld(message);
          }}
          onScheduled={(when) => {
            setDraft(undefined);
            setNotice(t('Scheduled for {when}. It waits in Drafts until then.', { when: when.toLocaleString(locale(), { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) }));
          }}
        />
      )}
      {held && (
        <UndoSend
          held={held}
          onGone={() => {
            setHeld(undefined);
            setNotice(t('Message sent'));
          }}
          onUndo={async () => {
            const { id } = held;
            setHeld(undefined);
            try {
              const draft = await draftsApi.cancelSchedule(id);
              void client.invalidateQueries({ queryKey: ['drafts'] });
              setDraft(fromSaved(draft));
            } catch (err) {
              setNotice(err instanceof Error && /being sent/.test(err.message) ? t('Too late to undo: it was already on its way.') : err instanceof Error ? err.message : t('It could not be undone.'));
            }
          }}
        />
      )}
      {confirm.dialog}
      {!held && notice && (
        <div role="status" className="fixed bottom-7 left-1/2 z-20 max-w-[min(560px,calc(100%-32px))] -translate-x-1/2 truncate rounded-xl bg-panel-2 px-4 py-2.5 text-fg-2 shadow-pop" title={notice}>
          {notice}
        </div>
      )}
      {settingsOpen && (
        <SettingsDialog
          user={user}
          accounts={accounts}
          identities={identities}
          mailboxes={mailboxes}
          onAddAccount={() => {
            setSettingsOpen(false);
            setAdding(true);
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {ruleDialog && (
        <RuleDialog accounts={accounts} mailboxes={mailboxes} title={ruleDialog.title} prefill={ruleDialog.prefill} onClose={() => setRuleDialog(undefined)} onNotice={setNotice} />
      )}
      {/* Calendar reminders stay until dismissed, above whatever else is on screen. */}
      {reminders.length > 0 && (
        <ul aria-label={t('Reminders')} className="fixed top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))] z-50 flex w-[min(360px,calc(100%-32px))] flex-col gap-2">
          {reminders.map((reminder) => (
            <li key={reminder.key} role="alert" className="flex items-start gap-3 rounded-xl bg-panel-2 p-3.5 shadow-pop">
              <CalendarIcon size={17} className="mt-0.5 flex-none text-accent-fg" />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-medium break-words">{reminder.title}</span>
                <span className="text-[13px] text-fg-3">{reminder.when[0]!.toUpperCase() + reminder.when.slice(1)}</span>
              </div>
              <button type="button" onClick={() => goTo('calendar')} className="h-8 flex-none rounded-lg px-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
                {t('Open')}
              </button>
              <button type="button" onClick={() => dismissReminder(reminder.key)} className="h-8 flex-none rounded-lg px-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
                {t('Dismiss')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {listViewing && (
        <AttachmentViewer key={listViewing.emailId + listViewing.startAt} emailId={listViewing.emailId} attachments={listViewing.attachments} startAt={listViewing.startAt} onClose={() => setListViewing(undefined)} />
      )}
      {helpOpen && <ShortcutsDialog onClose={() => setHelpOpen(false)} />}
      {asking !== undefined && (
        <AskInbox
          start={asking}
          onClose={() => setAsking(undefined)}
          onOpen={(emailId) => {
            setAsking(undefined);
            void fetchEmail(client, emailId).then(
              ({ email }) => openMessage(email),
              (err: unknown) => setNotice(err instanceof Error ? err.message : t('The message could not be opened.')),
            );
          }}
        />
      )}
      {aiSorting && (
        <AiSortDialog
          emails={aiSorting}
          mailboxes={mailboxes}
          onClose={() => setAiSorting(undefined)}
          onDone={({ moved, tagged }) => {
            setChecked(new Set());
            const parts = [...(moved ? [tn(moved, 'Filed {n} message.', 'Filed {n} messages.')] : []), ...(tagged ? [tn(tagged, 'Tagged {n} message.', 'Tagged {n} messages.')] : [])];
            setNotice(parts.length === 0 ? t('Nothing was filed or tagged.') : parts.join(' '));
          }}
        />
      )}
      {page === 'calendar' && can('calendar', 'view') && <CalendarPage readOnly={!can('calendar', 'edit')} mayConnect={can('calendar_accounts', 'edit')} onClose={backToMail} />}
      {page === 'contacts' && can('contacts', 'view') && (
        <ContactsDialog
          readOnly={!can('contacts', 'edit')}
          permissions={user.permissions}
          startAt={new URLSearchParams(location.search).get('q') ?? undefined}
          onClose={backToMail}
          onWrite={compose ? (address) => setDraft({ ...newDraft(identities, writingFrom), to: `${address}, ` }) : undefined}
          onOpenMessage={(email) => {
            // Back from the message goes to the mail, not to the contacts it was opened from.
            history.replaceState(null, '', '/');
            setPage('mail');
            openMessage(email);
          }}
        />
      )}
      {adding && <AddAccountDialog usedColors={accounts.map((a) => a.color)} onClose={() => setAdding(false)} />}
    </div>
  );
}

/** "Sending" with a countdown and an Undo button, while a sent message is held back on the server. */
function UndoSend({ held, onUndo, onGone }: { held: { subject: string; until: Date }; onUndo: () => void; onGone: () => void }) {
  const left = () => Math.max(0, Math.ceil((held.until.getTime() - Date.now()) / 1000));
  const [seconds, setSeconds] = useState(left);
  useEffect(() => {
    const tick = setInterval(() => {
      const now = left();
      setSeconds(now);
      if (now === 0) onGone();
    }, 250);
    return () => clearInterval(tick);
    // The deadline is fixed for this message; re-running would only restart the same countdown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [held]);
  // Z undoes while the button is showing and nothing is being typed.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'z' || !getPrefs().shortcuts || typingElsewhere(event)) return;
      event.preventDefault();
      onUndo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onUndo]);
  return (
    <div role="status" className="fixed bottom-7 left-1/2 z-20 flex max-w-[min(560px,calc(100%-32px))] -translate-x-1/2 items-center gap-3 rounded-xl bg-panel-2 py-1.5 pr-1.5 pl-4 text-fg-2 shadow-pop">
      <span className="min-w-0 truncate">
        {held.subject ? t('Sending "{subject}" in {seconds}s', { subject: held.subject, seconds }) : t('Sending in {seconds}s', { seconds })}
      </span>
      <button type="button" onClick={onUndo} className="h-8 flex-none rounded-lg px-3 font-medium text-fg hover:bg-hover" title={t('Undo (Z)')}>
        {t('Undo')}
      </button>
    </div>
  );
}

const SECTION_LABEL: Record<InboxSection['section'], string> = {
  primary: t('Primary'),
  newsletter: t('Newsletters'),
  receipt: t('Receipts'),
  notification: t('Notifications'),
  screener: t('Screener'),
};

/** The inbox's sections across the top of the list. */
function InboxTabs({ sections, screener, value, onChange }: { sections: boolean; screener: boolean; value: InboxSection['section']; onChange: (section: InboxSection['section']) => void }) {
  const shown: InboxSection['section'][] = [...(sections ? (['primary', 'newsletter', 'receipt', 'notification'] as const) : (['primary'] as const)), ...(screener ? (['screener'] as const) : [])];
  return (
    <div role="tablist" aria-label={t('Inbox sections')} className="flex flex-none gap-1 overflow-x-auto px-4 pb-1.5">
      {shown.map((name) => (
        <button
          key={name}
          type="button"
          role="tab"
          aria-selected={value === name}
          onClick={() => onChange(name)}
          className={'h-8 flex-none rounded-lg px-3 text-[13px] whitespace-nowrap ' + (value === name ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
        >
          {SECTION_LABEL[name]}
        </button>
      ))}
    </div>
  );
}

/** Over a first-time sender's message in the screener: let them reach the inbox from now on, or block them. */
function ScreenerBar({ address, onLetIn, onBlock, busy }: { address: string; onLetIn: () => void; onBlock: () => void; busy: boolean }) {
  return (
    <div role="region" aria-label={t('First-time sender')} className="flex flex-none flex-wrap items-center gap-2 border-b border-line bg-panel px-4 py-2.5 text-[13px]">
      <span className="min-w-0 flex-1 text-fg-2">
        {t('First mail from')} <span className="font-medium text-fg">{address}</span>. {t('Let them reach your inbox?')}
      </span>
      <button type="button" disabled={busy} onClick={onLetIn} className="h-8 rounded-lg bg-primary px-3 font-medium text-on-primary disabled:opacity-50">
        {t('Let them in')}
      </button>
      <button type="button" disabled={busy} onClick={onBlock} className="h-8 rounded-lg px-3 text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-50">
        {t('Block')}
      </button>
    </div>
  );
}
