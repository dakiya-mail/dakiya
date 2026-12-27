import { cleanPreview, contactAddresses, type Account, type EmailSummary } from '@dakiya/shared';
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { fetchEmail, useContacts, useMe } from '../lib/api';
import { conversationSenders, dayAndTime, dayLabel, senderName, shortTime } from '../lib/format';
import { senderPicture, usePrefs, type SwipeAction } from '../lib/prefs';
import { ChevronDownIcon, ClockIcon, FlagIcon, ImportantIcon, MuteIcon, NoteIcon, PaperclipIcon, ReplyIcon, StarIcon, AtIcon } from './icons';
import { AccountMark, Avatar, GhostButton } from './ui';
import { TagChips } from './Tags';
import { t, tn } from '../lib/i18n';

interface Props {
  emails: EmailSummary[];
  accounts: Account[];
  onSelect: (email: EmailSummary) => void;
  /** Ids of the messages ticked for a bulk action. */
  checked: ReadonlySet<string>;
  onToggle: (id: string) => void;
  /** Flags a message, or removes its flag. */
  onFlag: (email: EmailSummary) => void;
  /** The message the keyboard is on, if any. */
  cursorId?: string | undefined;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  /** Opens one attachment of a message straight from the list: the one at this place among its names. */
  onOpenAttachment: (email: EmailSummary, at: number) => void;
  /** Shown at the very end of the list, once everything loaded is on screen. */
  footer?: ReactNode;
  /** Gathers each sender's messages into one row, opened to show them. */
  bundle?: boolean;
  /** Does what a swipe across a row on a touch screen was set to do. Absent, rows cannot be swiped. */
  onSwipe?: ((email: EmailSummary, action: Exclude<SwipeAction, 'none'>) => void) | undefined;
}

/** A row of the list: one message (or conversation), or a sender's messages gathered together. */
type ListItem = { kind: 'row'; email: EmailSummary } | { kind: 'bundle'; key: string; emails: EmailSummary[] };

/** The list as rows, with each sender who has more than one message on it given a single row where their newest is. */
export function bundleBySender(emails: EmailSummary[], on: boolean): ListItem[] {
  if (!on) return emails.map((email) => ({ kind: 'row', email }));
  const bySender = new Map<string, EmailSummary[]>();
  for (const email of emails) {
    const key = email.from[0]?.address.toLowerCase() ?? '';
    bySender.set(key, [...(bySender.get(key) ?? []), email]);
  }
  const placed = new Set<string>();
  const items: ListItem[] = [];
  for (const email of emails) {
    const key = email.from[0]?.address.toLowerCase() ?? '';
    const group = bySender.get(key)!;
    if (group.length < 2 || !key) items.push({ kind: 'row', email });
    else if (!placed.has(key)) {
      placed.add(key);
      items.push({ kind: 'bundle', key, emails: group });
    }
  }
  return items;
}

/** How far a finger must travel across a row for the swipe to count. */
const SWIPE_DISTANCE = 96;

function swipeLabel(action: SwipeAction, email: EmailSummary): string {
  switch (action) {
    case 'archive':
      return t('Archive');
    case 'trash':
      return t('Delete');
    case 'read':
      return email.isUnread ? t('Mark as read') : t('Mark as unread');
    case 'flag':
      return email.isFlagged ? t('Remove flag') : t('Flag');
    case 'later':
      return email.replyLater ? t('Off the reply-later pile') : t('Reply later');
    default:
      return '';
  }
}

/** Shared by mail rows and draft rows so the two line up. */
export const ROW_CLASS = 'mx-2 rounded-[10px] px-3.5 text-left hover:bg-hover';
export const CHECKBOX_CLASS = 'size-4 cursor-pointer accent-accent';

export function UnreadDot({ show }: { show: boolean }) {
  return (
    <span className={'size-1.5 flex-none rounded-full ' + (show ? 'bg-accent-fg' : 'bg-transparent')}>
      {show && <span className="sr-only">{t('Unread')}</span>}
    </span>
  );
}

export function MessageList({ emails, accounts, onSelect, checked, onToggle, onFlag, cursorId, hasMore, loadingMore, onLoadMore, onOpenAttachment, footer, bundle, onSwipe }: Props) {
  // Keep the keyboard's place in view as it moves through the list.
  useEffect(() => {
    if (cursorId) document.querySelector(`[data-row="${cursorId}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [cursorId]);
  const prefs = usePrefs();
  // Contact photo or brand logo first, as chosen in Settings and kept with the sign-in.
  const me = useMe().data;
  const pictureChoice = me?.senderPictures;
  // A message the pointer rests on is fetched ahead, so it is usually there by the time it is clicked.
  const client = useQueryClient();
  // One at a time: the account's mail server answers one request after another, and a click must not queue behind a
  // run of rows the pointer only passed over.
  const ahead = useRef<ReturnType<typeof setTimeout>>(undefined);
  const fetching = useRef(false);
  const fetchAhead = (id: string) => {
    clearTimeout(ahead.current);
    ahead.current = setTimeout(() => {
      if (fetching.current) return;
      fetching.current = true;
      void fetchEmail(client, id)
        .catch(() => {})
        .finally(() => (fetching.current = false));
    }, 150);
  };
  const stopAhead = () => clearTimeout(ahead.current);
  // Pictures of the senders who are contacts, by address.
  const contacts = useContacts().data;
  const photos = useMemo(() => new Map((contacts ?? []).flatMap((c) => (c.photoUrl ? contactAddresses(c).map((address) => [address, c.photoUrl!] as const) : []))), [contacts]);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  let lastDay = '';
  // With bundles on, a sender's messages share one row, placed where the newest of them is.
  const [openBundles, setOpenBundles] = useState<ReadonlySet<string>>(new Set());
  const items = useMemo(() => bundleBySender(emails, bundle ?? false), [emails, bundle]);
  // A finger moving across a row, and how far it has gone.
  const [swiping, setSwiping] = useState<{ id: string; x: number; y: number; dx: number; across?: boolean }>();
  // A swipe ends with the finger lifting over the row, which must not also open the message.
  const swiped = useRef(false);
  const swipes = onSwipe !== undefined && (prefs.swipeLeft !== 'none' || prefs.swipeRight !== 'none');

  function renderBundle(item: Extract<ListItem, { kind: 'bundle' }>) {
    const [newest] = item.emails;
    const open = openBundles.has(item.key);
    const unread = item.emails.some((e) => e.isUnread);
    const day = dayLabel(newest!.receivedAt);
    const showDay = day !== lastDay;
    lastDay = day;
    return (
      <Fragment key={`bundle:${item.key}`}>
        {showDay && prefs.dateHeadings && <h2 className="px-[22px] pt-3.5 pb-1.5 text-xs font-normal text-fg-3">{day}</h2>}
        <button
          type="button"
          aria-expanded={open}
          onClick={() =>
            setOpenBundles((current) => {
              const next = new Set(current);
              if (!next.delete(item.key)) next.add(item.key);
              return next;
            })
          }
          className={'mx-2 flex h-[var(--dk-row-h)] min-h-11 items-center gap-3 rounded-[10px] pr-3.5 pl-[18px] text-left hover:bg-hover ' + (unread ? 'font-semibold text-fg' : 'text-fg-2')}
        >
          <ChevronDownIcon size={14} className={'flex-none text-fg-3 transition-transform motion-reduce:transition-none ' + (open ? '' : '-rotate-90')} />
          <span className="min-w-0 flex-[0_1_220px] truncate">{senderName(newest!.from)}</span>
          <span className="flex-none text-xs font-normal text-fg-3">{tn(item.emails.length, '{n} message', '{n} messages')}</span>
          <span className="min-w-0 flex-1 truncate font-normal text-fg-3">{newest!.subject || t('(no subject)')}</span>
          <span className="flex-none text-xs font-normal whitespace-nowrap text-fg-3">{shortTime(newest!.receivedAt)}</span>
        </button>
        {open && item.emails.map((email) => renderRow(email, true))}
      </Fragment>
    );
  }

  function renderRow(email: EmailSummary, inBundle = false) {
        const day = dayLabel(email.receivedAt);
        // Inside a bundle the rows follow its own heading.
        const showDay = !inBundle && day !== lastDay;
        if (!inBundle) lastDay = day;
        const account = accountById.get(email.accountId);
        const strong = email.isUnread ? 'font-semibold text-fg' : 'text-fg-2';
        // A conversation names everyone who wrote in it, and says how many messages it holds.
        const sender = email.conversation ? conversationSenders(email.conversation.senders) : senderName(email.from);
        const count = email.conversation && <span className="flex-none text-xs font-normal text-fg-3">{email.conversation.count}</span>;
        const subject = email.subject || t('(no subject)');
        // A snoozed message shows when it is due back, in place of when it arrived.
        const time = email.snoozedUntil ? dayAndTime(new Date(email.snoozedUntil)) : shortTime(email.receivedAt);
        const back = email.backFromSnooze && (
          <span title={t('Back from snooze')} className="flex flex-none items-center text-accent-fg">
            <ClockIcon size={13} />
            <span className="sr-only">{t('Back from snooze')}</span>
          </span>
        );
        const isChecked = checked.has(email.id);
        // Whose account it is: a ring round the sender's picture, or, without pictures, a small mark at the end of the row.
        const mark = prefs.accountMarks && account && !prefs.senderPictures && <AccountMark color={account.color} title={account.address} />;
        const ring = prefs.accountMarks && account ? account.color : undefined;
        const important = email.isImportant && (
          <span title={t('Marked important by the sender')} className="flex flex-none items-center text-important">
            <ImportantIcon size={14} />
            <span className="sr-only">{t('Important')}</span>
          </span>
        );
        // The newest sender's picture, from the reader's contacts, or their initials.
        const from = email.from[0];
        const picture = (size: number) =>
          prefs.senderPictures && (
            <span title={ring ? account!.address : undefined} className="flex flex-none">
              <Avatar name={from?.name ?? ''} address={from?.address ?? ''} src={senderPicture(pictureChoice, from && photos.get(from.address.toLowerCase()), email.senderLogos, email.senderLogo)} size={size} ring={ring} />
            </span>
          );
        // Its attachments by name, on a line of their own beneath the message. Each opens that attachment, without opening the message.
        const names = prefs.attachmentChips ? email.attachmentNames : [];
        const chips = names.length > 0 && (
          <>
            {names.slice(0, 3).map((name, at) => (
              <button
                key={at}
                type="button"
                title={t('Open {name}', { name })}
                onClick={() => onOpenAttachment(email, at)}
                className="flex h-7 max-w-[220px] min-w-0 items-center gap-1.5 rounded-full border border-line-strong px-2.5 text-xs font-normal text-fg-2 hover:bg-selected hover:text-fg"
              >
                <PaperclipIcon size={12} className="flex-none text-fg-3" />
                <span className="min-w-0 truncate">{name}</span>
              </button>
            ))}
            {/* The rest are reached by opening the message. */}
            {names.length > 3 && (
              <button type="button" title={t('Open the message to see the rest')} onClick={() => onSelect(email)} className="flex h-7 flex-none items-center rounded-full px-1.5 text-xs font-normal text-fg-3 hover:text-fg">
                +{names.length - 3}
              </button>
            )}
          </>
        );
        const clip = email.hasAttachment && <PaperclipIcon size={13} className="flex-none text-fg-3" />;
        const vip = email.isVip && (
          <span title={t('A VIP')} className="flex flex-none items-center text-accent-fg">
            <StarIcon size={12} fill="currentColor" />
            <span className="sr-only">{t('VIP')}</span>
          </span>
        );
        const mention = email.mentionsMe && (
          <span title={t('Mentions you')} className="flex flex-none items-center text-accent-fg">
            <AtIcon size={13} />
            <span className="sr-only">{t('Mentions you')}</span>
          </span>
        );
        // What the reader keeps for themselves: a note on the message, a muted conversation, the pile to reply to.
        const own = (email.hasNote || email.muted || email.replyLater) && (
          <>
            {email.replyLater && (
              <span title={t('On your pile to reply to later')} className="flex flex-none items-center text-accent-fg">
                <ReplyIcon size={13} />
                <span className="sr-only">{t('To reply to later')}</span>
              </span>
            )}
            {email.hasNote && (
              <span title={t('You have a note on this message')} className="flex flex-none items-center text-fg-3">
                <NoteIcon size={13} />
                <span className="sr-only">{t('Has your note')}</span>
              </span>
            )}
            {email.muted && (
              <span title={t('Muted conversation')} className="flex flex-none items-center text-fg-3">
                <MuteIcon size={13} />
                <span className="sr-only">{t('Muted')}</span>
              </span>
            )}
          </>
        );

        // How far this row has been pulled sideways, in a direction that does something.
        const pulled = swiping?.id === email.id && swiping.across ? swiping.dx : 0;
        const dx = (pulled > 0 && prefs.swipeRight !== 'none') || (pulled < 0 && prefs.swipeLeft !== 'none') ? pulled : 0;
        const pending = dx > 0 ? prefs.swipeRight : dx < 0 ? prefs.swipeLeft : 'none';

        return (
          <Fragment key={email.id}>
            {showDay && prefs.dateHeadings && <h2 className="px-[22px] pt-3.5 pb-1.5 text-xs font-normal text-fg-3">{day}</h2>}
            <div className={'relative ' + (inBundle ? 'mr-2 ml-8' : 'mx-2')}>
            {dx !== 0 && (
              <div
                aria-hidden="true"
                className={
                  'absolute inset-0 flex items-center rounded-[10px] px-5 text-[13px] font-medium ' +
                  (Math.abs(dx) > SWIPE_DISTANCE ? 'bg-primary text-on-primary ' : 'bg-selected text-fg-2 ') +
                  (dx > 0 ? 'justify-start' : 'justify-end')
                }
              >
                {swipeLabel(pending, email)}
              </div>
            )}
            <div
              data-row={email.id}
              style={swipes ? { touchAction: 'pan-y', ...(dx !== 0 ? { transform: `translateX(${dx}px)` } : {}) } : undefined}
              onPointerDown={(e) => {
                if (!swipes || e.pointerType !== 'touch') return;
                setSwiping({ id: email.id, x: e.clientX, y: e.clientY, dx: 0 });
              }}
              onPointerMove={(e) => {
                if (swiping?.id !== email.id) return;
                const moved = { x: e.clientX - swiping.x, y: e.clientY - swiping.y };
                if (swiping.across === undefined) {
                  // The first few pixels decide: across the row is a swipe, up or down is scrolling.
                  if (Math.abs(moved.x) < 8 && Math.abs(moved.y) < 8) return;
                  const across = Math.abs(moved.x) > Math.abs(moved.y);
                  if (across) e.currentTarget.setPointerCapture(e.pointerId);
                  setSwiping({ ...swiping, across, dx: across ? moved.x : 0 });
                  return;
                }
                if (swiping.across) setSwiping({ ...swiping, dx: moved.x });
              }}
              onPointerUp={() => {
                if (swiping?.id === email.id && swiping.across) {
                  swiped.current = true;
                  // Only the click that ends this swipe is swallowed; a browser that sends none must not lose the next tap.
                  setTimeout(() => (swiped.current = false), 400);
                  if (Math.abs(dx) > SWIPE_DISTANCE && pending !== 'none') onSwipe?.(email, pending);
                }
                setSwiping(undefined);
              }}
              onPointerCancel={() => setSwiping(undefined)}
              onClickCapture={(e) => {
                if (!swiped.current) return;
                swiped.current = false;
                e.preventDefault();
                e.stopPropagation();
              }}
              className={
                'relative flex items-stretch rounded-[10px] ' +
                (dx !== 0 ? 'bg-panel ' : '') +
                (isChecked ? 'bg-selected' : 'hover:bg-hover') +
                (email.id === cursorId ? ' ring-1 ring-fg-3 ring-inset' : '') +
                (swiping?.id === email.id ? '' : ' transition-transform duration-150 motion-reduce:transition-none')
              }
            >
              {/* The tick box is its own control beside the row, so ticking never opens the message. */}
              <label className="flex w-10 flex-none cursor-pointer items-center justify-center">
                <input
                  type="checkbox"
                  aria-label={t('Select message from {sender}: {subject}', { sender, subject })}
                  checked={isChecked}
                  onChange={() => onToggle(email.id)}
                  className={CHECKBOX_CLASS}
                />
              </label>
              {/* Its own control too, so flagging never opens the message. A flagged message always shows its flag. */}
              <button
                type="button"
                aria-label={email.isFlagged ? t('Remove flag from message from {sender}', { sender }) : t('Flag message from {sender}', { sender })}
                aria-pressed={email.isFlagged}
                title={email.isFlagged ? t('Remove flag') : t('Flag')}
                onClick={() => onFlag(email)}
                className={'-ml-1.5 flex w-8 flex-none items-center justify-center ' + (email.isFlagged ? 'text-flag' : 'text-fg-3 opacity-40 hover:opacity-100')}
              >
                <FlagIcon size={15} {...(email.isFlagged ? { fill: 'currentColor' } : {})} />
              </button>
              <div className="flex min-w-0 flex-1 flex-col">
              <button
                type="button"
                onClick={() => onSelect(email)}
                onPointerEnter={() => fetchAhead(email.id)}
                onPointerLeave={stopAhead}
                onFocus={() => fetchAhead(email.id)}
                className="min-w-0 rounded-[10px] pr-3.5 text-left"
              >
                {/* Wide screens: one line per message. */}
                <span className="hidden h-[var(--dk-row-h)] items-center gap-3 @2xl:flex">
                  <UnreadDot show={email.isUnread} />
                  {picture(24)}
                  <span className={'flex w-[190px] flex-none items-baseline gap-1.5 ' + strong}>
                    <span className="min-w-0 truncate">{sender}</span>
                    {vip}
                    {count}
                  </span>
                  {back}
                  {important}
                  <TagChips keywords={email.tags} />
                  <span className={'min-w-0 flex-1 truncate' + (important ? ' -ml-1.5' : '')}>
                    <span className={strong}>{subject}</span>
                    {prefs.showPreview && cleanPreview(email.preview) && <span className="text-fg-3"> · {cleanPreview(email.preview)}</span>}
                  </span>
                  {mention}
                  {own}
                  {clip}
                  {mark}
                  <span className={'min-w-[68px] flex-none text-right text-xs whitespace-nowrap ' + (email.isUnread ? 'font-semibold text-fg' : 'text-fg-3')}>
                    {time}
                  </span>
                </span>

                {/* Narrow screens: sender, subject and preview stacked. */}
                <span className="flex flex-col gap-0.5 py-[11px] @2xl:hidden">
                  <span className="flex items-center gap-2">
                    {picture(22)}
                    <span className={'flex min-w-0 flex-1 items-baseline gap-1.5 ' + strong}>
                      <span className="min-w-0 truncate">{sender}</span>
                      {vip}
                      {count}
                    </span>
                    {back}
                    {mention}
                    {own}
                    {clip}
                    <UnreadDot show={email.isUnread} />
                    <span className="flex-none text-xs whitespace-nowrap text-fg-3">{time}</span>
                  </span>
                  <span className="flex items-center gap-1">
                    {important}
                    <span className={'min-w-0 truncate ' + strong}>{subject}</span>
                    <span className="ml-auto flex min-w-0 pl-1">
                      <TagChips keywords={email.tags} max={2} />
                    </span>
                  </span>
                  {(prefs.showPreview || mark) && (
                    <span className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[13px] text-fg-3">{(prefs.showPreview && cleanPreview(email.preview)) || '\u00A0'}</span>
                      {mark}
                    </span>
                  )}
                </span>
              </button>
              {/* Beside the row's button, not inside it, so an attachment can be opened by itself. On a wide screen
                  they line up under the subject: past the unread dot, the picture and the sender. */}
              {chips && (
                <div style={{ '--chips-indent': `${prefs.senderPictures ? 256 : 220}px` } as CSSProperties} className="flex flex-wrap gap-1.5 pr-3.5 pb-2 @2xl:pl-[var(--chips-indent)]">
                  {chips}
                </div>
              )}
              </div>
            </div>
            </div>
          </Fragment>
        );
  }

  return (
    <div className="flex flex-col gap-px pb-3">
      {items.map((item) => (item.kind === 'row' ? renderRow(item.email) : renderBundle(item)))}

      {hasMore && (
        <GhostButton type="button" onClick={onLoadMore} disabled={loadingMore} className="mx-2 mt-2">
          {loadingMore ? t('Loading') : t('Load older messages')}
        </GhostButton>
      )}
      {!hasMore && footer}
    </div>
  );
}
