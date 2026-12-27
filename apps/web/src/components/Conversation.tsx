import { allows, cleanPreview, contactAddresses, type Account, type Draft, type EmailDetail, type EmailSummary, type Mailbox, type MoveTarget, type SmimeStatus } from '@dakiya/shared';
import { Fragment, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode, type MutableRefObject } from 'react';
import { TeamDrafts, TeamPresenceLine, teammate } from './TeamBar';
import { useConfirm } from './ConfirmDialog';
import { getPrefs, senderPicture, setPrefs, usePrefs } from '../lib/prefs';
import { useCurrentTheme } from '../lib/theme';
import { attachmentUrl, draftsApi, useAnswerReceipt, useFollow, useReplyLater, useBulk, useEmail, useMerge, useMove, useMute, useNote, useThreadName, useContactMutations, useContacts, useMe, useSenderMutations, useSenders, useSetFlags, usePresence, useReportPresence, useTeamInfo } from '../lib/api';
import { AttachmentViewer, previewKind } from './AttachmentViewer';
import { MessageMenu, UnsubscribeButton } from './MessageMenu';
import { MoveMenu } from './MoveMenu';
import { MessageDetails } from './MessageDetails';
import { PersonCard, type PersonActions } from './PersonCard';
import { SnoozeMenu } from './SnoozeMenu';
import { TagChips, TagMenu } from './Tags';
import { formatSize } from '../lib/compose';
import { dayAndTime, longTime, senderName, shortTime } from '../lib/format';
import { EmailBody } from './EmailBody';
import { ArchiveIcon, AtIcon, BackIcon, BellIcon, BlockIcon, ChevronDownIcon, ChevronUpIcon, ClockIcon, ContactsIcon, FiltersIcon, FlagIcon, ForwardIcon, ImportantIcon, InboxIcon, LockIcon, MergeIcon, MoonIcon, MuteIcon, NoteIcon, PaperclipIcon, PencilIcon, ReplyAllIcon, ReplyIcon, ShieldIcon, SpamIcon, SplitIcon, TrashIcon, UnreadIcon } from './icons';
import { useMessageAi } from './MessageAi';
import { AccountMark, Avatar, ErrorNote } from './ui';
import { t } from '../lib/i18n';
import { useOpenedHere, type OpeningHere } from '../lib/smime';

export type ResponseMode = 'reply' | 'all' | 'forward';

/** What can be done to the open message from outside this component, by keyboard shortcuts. */
export interface ConversationActions {
  archive: () => void;
  remove: () => void;
  respond: (mode: ResponseMode) => void;
  toggleFlag: () => void;
  markUnread: () => void;
  markRead: () => void;
}

interface Props {
  /** The message chosen in the list. */
  selected: EmailSummary;
  accounts: Account[];
  mailboxes: Mailbox[];
  onRespond: (email: EmailDetail, mode: ResponseMode) => void;
  /** Returns to the list. */
  onBack: () => void;
  /** Called after the open message leaves this view (archived, deleted, marked unread). */
  onDone: () => void;
  /** Snoozes the given messages until a time, or with null brings them back now. */
  onSnooze: (ids: string[], until: Date | null) => void;
  /** Shows a short message at the bottom of the window. */
  onNotice: (text: string) => void;
  /** What the card behind each sender's and recipient's name can do. */
  person: Omit<PersonActions, 'contacts' | 'onNotice'>;
  /** Filled in with this message's actions while it is open. */
  actionsRef?: MutableRefObject<ConversationActions | undefined>;
  /** Opens the message above or below this one in the list; absent at either end. */
  onNewer?: (() => void) | undefined;
  onOlder?: (() => void) | undefined;
  /** Where this message sits in the list, such as "3 of 50". */
  position?: string | undefined;
  /** Starts a rule for mail like this message. Absent when the reader's role has no rules. */
  onMakeRule?: ((email: EmailDetail) => void) | undefined;
  /** Opens a draft for writing: a teammate's reply, once taken over. */
  onOpenDraft?: ((draft: Draft) => void) | undefined;
}

export function ToolButton({
  label,
  Icon,
  onClick,
  active,
  disabled,
}: {
  label: string;
  Icon: ComponentType<{ size?: number }>;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={
        'flex size-[34px] flex-none items-center justify-center rounded-lg hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 max-lg:size-10 ' +
        (active ? 'text-accent-fg' : 'text-fg-2')
      }
    >
      <Icon size={17} />
    </button>
  );
}

function ResponseButton({ Icon, children, ...props }: { Icon: ComponentType<{ size?: number }>; children: ReactNode; onClick: () => void; disabled: boolean }) {
  return (
    <button
      type="button"
      className="flex h-10 items-center gap-2.5 rounded-full border border-line-strong pr-5 pl-4 font-medium text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
      {...props}
    >
      <Icon size={17} />
      {children}
    </button>
  );
}

export function Conversation({ selected, accounts, mailboxes, onRespond, onBack, onDone, onSnooze, onNotice, person, actionsRef, onNewer, onOlder, position, onMakeRule, onOpenDraft }: Props) {
  const prefs = usePrefs();
  const me = useMe().data;
  const pictureChoice = me?.senderPictures;
  const mayDelete = !me || allows(me.permissions, 'mail_delete', 'edit');
  const theme = useCurrentTheme();
  const [openId, setOpenId] = useState(selected.id);
  const detail = useEmail(openId);
  // The conversation list comes from the first message loaded and stays put while others are opened.
  const anchor = useEmail(selected.id);
  const setFlags = useSetFlags();
  const move = useMove();
  const bulk = useBulk();
  const mute = useMute();
  const later = useReplyLater();
  const follow = useFollow();
  const { separate, split, putBack } = useMerge();
  const rename = useThreadName();
  const senders = useSenders().data ?? [];
  const { put: listSender, remove: unlistSender } = useSenderMutations();

  const served = detail.data?.email;
  // Encrypted to a key kept in this browser: opened here, and shown with what is inside.
  const openedHere = useOpenedHere(served);
  // (Made once for what was opened, so the message's frame is not drawn again on every render.)
  const email = useMemo((): EmailDetail | undefined => {
    if (!served || openedHere?.state !== 'opened') return served;
    const { html: _html, text: _text, ...rest } = served;
    return { ...rest, ...(openedHere.html ? { html: openedHere.html } : {}), ...(openedHere.text ? { text: openedHere.text } : {}), attachments: openedHere.attachments, smime: openedHere.smime };
  }, [served, openedHere]);
  // The reader's note on the open message, and the note being written, if one is.
  const note = detail.data?.note;
  const [noteDraft, setNoteDraft] = useState<string>();
  const saveNote = useNote();
  const receipt = useAnswerReceipt();
  useEffect(() => setNoteDraft(undefined), [openId]);
  // Summarise and Translate, behind the sparkle, with their answers above the message.
  const messageAi = useMessageAi(email?.id);
  const thread = anchor.data?.thread ?? [selected];
  const account = accounts.find((a) => a.id === selected.accountId);
  // In a team mailbox: the conversation as the team shares it, so a reply can be stopped if it changes meanwhile.
  const teamInfo = useTeamInfo(selected.id, Boolean(account?.shared)).data;
  // Who else has it open or is replying; and this tab, while it shows the conversation.
  const team = usePresence(selected.id, Boolean(teamInfo)).data;
  const presence = team?.people ?? [];
  // The replies teammates are writing to it; the one taking over is told it is theirs once it is.
  const teamDrafts = team?.drafts ?? [];
  useReportPresence(selected.id, Boolean(teamInfo), 'viewing');
  const actionError = move.error ?? bulk.error ?? setFlags.error ?? listSender.error ?? unlistSender.error ?? mute.error ?? rename.error ?? separate.error ?? split.error ?? putBack.error;
  // What the reader keeps for themselves about the conversation: muted, renamed, merged.
  const muted = anchor.data?.muted ?? selected.muted ?? false;
  const subject = anchor.data?.email.subject ?? selected.subject;
  const originalSubject = anchor.data ? anchor.data.email.originalSubject : selected.originalSubject;
  const [renaming, setRenaming] = useState<string>();
  const busy = move.isPending || bulk.isPending || !email;
  // Reply to all only differs from Reply when someone else was on the message.
  const severalRecipients = email ? email.to.length + email.cc.length > 1 : false;

  // Opening a message marks it read, once. Marking it unread again while it is open must not undo itself,
  // so the message that was dealt with is remembered.
  // It is marked as soon as it is opened, from the row that was clicked, not once the message has arrived from the
  // mail server: the list shows it read at once.
  const { mutate: flag } = setFlags;
  // The same goes for each message opened from the thread below it, marked from its row in the thread.
  const opened = useRef(new Set<string>());
  useEffect(() => {
    if (opened.current.has(openId)) return;
    // A conversation row is marked read all at once, below.
    if (openId === selected.id && selected.conversation) return;
    const row = openId === selected.id ? selected : anchor.data?.thread.find((t) => t.id === openId);
    if (!row) return;
    opened.current.add(openId);
    if (row.isUnread && getPrefs().markReadOnOpen) flag({ id: openId, unread: false });
    // Once for each message opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId, anchor.data]);

  // Opened from a conversation row, the toolbar acts on every message that row stood for.
  const rowIds = selected.conversation?.ids;
  const targetIds = rowIds ?? (email ? [email.id] : []);
  // Tags go on every message the toolbar acts on; the conversation shows those on any of them.
  const tagged = thread.filter((t) => targetIds.includes(t.id));
  const tagsShown = [...new Set(tagged.flatMap((t) => t.tags ?? []))];
  const retag = (change: { add?: string[]; remove?: string[] }) => targetIds.length > 0 && bulk.mutate({ ids: targetIds, tags: change });

  // Opening a conversation marks all of it read, not only the message shown.
  const { mutate: bulkMutate } = bulk;
  useEffect(() => {
    if (rowIds && selected.isUnread && getPrefs().markReadOnOpen) bulkMutate({ ids: rowIds, flags: { unread: false } });
    // Once, for the row that was opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected.id]);

  function moveTo(to: MoveTarget) {
    if (rowIds) bulk.mutate({ ids: rowIds, move: { to } }, { onSuccess: onDone });
    else if (email) move.mutate({ id: email.id, to }, { onSuccess: onDone });
  }
  // The loaded message knows the flag as it is now; the list row it was opened from may be a moment behind.
  const flagged = email?.isFlagged ?? selected.isFlagged;
  // Blocking and trusting act on whoever wrote the message on screen.
  const senderAddress = email?.from[0]?.address.toLowerCase();
  const listed = senderAddress ? senders.find((s) => s.value === senderAddress)?.kind : undefined;
  const contacts = useContacts().data ?? [];
  const { create: addContact } = useContactMutations();
  const known = senderAddress === undefined || contacts.some((c) => contactAddresses(c).includes(senderAddress));
  // The open message's attachments that can be shown here, and which one is on show.
  // (Not those of a message opened in this browser: they are here only, downloaded from its memory.)
  const viewable = openedHere ? [] : (email?.attachments ?? []).filter((a) => !a.inline && previewKind(a));
  const [viewing, setViewing] = useState<number>();
  // Another message of the conversation has its own attachments.
  useEffect(() => setViewing(undefined), [email?.id]);
  const people: PersonActions = { ...person, contacts, onNotice };
  /** The picture kept for whoever sent a message, when they are a contact with one. */
  const photoOf = (from: { address: string }[]) => {
    const address = from[0]?.address.toLowerCase();
    return address ? contacts.find((c) => c.photoUrl && contactAddresses(c).includes(address))?.photoUrl : undefined;
  };
  const inSpam = mailboxes.find((m) => m.id === email?.mailboxId)?.role === 'junk';
  const confirm = useConfirm();

  /**
   * Blocks the sender, or unblocks one already blocked. Blocked from Spam, where their mail already lands, they are
   * someone never to hear from again: their mail goes to Trash, and so does this message. Blocked elsewhere, their
   * mail goes to Spam, and this message with it.
   */
  function blockSender() {
    if (!senderAddress) return;
    if (listed === 'blocked') return unlistSender.mutate(senderAddress, { onSuccess: () => onNotice(t('{senderAddress} is no longer blocked.', { senderAddress })) });
    const address = senderAddress;
    confirm.ask({
      title: t('Block {address}?', { address }),
      detail: inSpam
        ? t('This message and all their new mail go to Trash. You can unblock them in Settings, under Mail.')
        : t('This message and all their new mail go to Spam. You can unblock them in Settings, under Mail.'),
      yes: t('Block'),
      onYes: () =>
        listSender.mutate(
          { kind: 'blocked', value: address, ...(inSpam ? { trash: true } : {}) },
          {
            onSuccess: () => {
              onNotice(inSpam ? t('Blocked {address}. New mail from them goes to Trash. Undo this in Settings, under Mail.', { address }) : t('Blocked {address}. New mail from them goes to Spam. Undo this in Settings, under Mail.', { address }));
              moveTo(inSpam ? 'trash' : 'junk');
            },
          },
        ),
    });
  }

  /** Not spam: back to the inbox, and the sender trusted from now on so the mail server's filter cannot put them back. */
  function notSpam() {
    if (!senderAddress || listed === 'safe') {
      bulk.mutate({ ids: targetIds, move: { to: 'inbox' } }, { onSuccess: () => (onNotice(t('Moved to the inbox.')), onDone()) });
      return;
    }
    const address = senderAddress;
    confirm.ask({
      title: t('Not spam: trust {address}?', { address }),
      detail: t('This message goes to your inbox, and they become a safe sender: their mail is never left in Spam again.'),
      yes: t('Trust and move'),
      onYes: () =>
        listSender.mutate(
          { kind: 'safe', value: address },
          {
            onSuccess: () => {
              onNotice(t('Moved to the inbox. {address} is now a safe sender, so their mail will not be left in Spam.', { address }));
              bulk.mutate({ ids: targetIds, move: { to: 'inbox' } }, { onSuccess: onDone });
            },
          },
        ),
    });
  }

  // Opened in this browser, a reply quotes what is inside; its files are not forwarded, as the server has them sealed.
  const respond = (mode: ResponseMode) => email && onRespond(openedHere ? { ...email, attachments: email.attachments.filter((a) => a.inline) } : email, mode);

  // Refreshed on every render so the shortcuts always act on the message as it is now.
  useEffect(() => {
    if (!actionsRef) return;
    actionsRef.current = {
      archive: () => !busy && moveTo('archive'),
      remove: () => !busy && moveTo('trash'),
      respond: (mode) => void respond(mode),
      toggleFlag: () => email && setFlags.mutate({ id: email.id, flagged: !email.isFlagged }),
      markUnread: () => email && setFlags.mutate({ id: email.id, unread: true }, { onSuccess: onDone }),
      markRead: () => email && setFlags.mutate({ id: email.id, unread: false }),
    };
    return () => {
      actionsRef.current = undefined;
    };
  });

  return (
    <>
      {confirm.dialog}
      {/* On a narrow screen the buttons take a second line rather than run off the edge. */}
      <div className="flex flex-none flex-wrap items-center gap-x-0.5 gap-y-1 border-b border-line px-4 py-2.5 max-sm:px-2 max-sm:py-1.5">
        <ToolButton label={t('Back to list')} Icon={BackIcon} onClick={onBack} />
        <span className="w-3 flex-none" />
        <ToolButton label={t('Archive')} Icon={ArchiveIcon} disabled={busy} onClick={() => moveTo('archive')} />
        {inSpam ? (
          <ToolButton label={t('Not spam: move to the inbox and trust this sender')} Icon={ShieldIcon} disabled={busy || listSender.isPending} onClick={notSpam} />
        ) : (
          <ToolButton label={t('Mark as spam')} Icon={SpamIcon} disabled={busy} onClick={() => moveTo('junk')} />
        )}
        {mayDelete && <ToolButton label={t('Delete')} Icon={TrashIcon} disabled={busy} onClick={() => moveTo('trash')} />}
        <ToolButton
          label={listed === 'blocked' ? t('Unblock this sender') : inSpam ? t('Block this sender: their mail goes to Trash') : t('Block this sender')}
          Icon={BlockIcon}
          active={listed === 'blocked'}
          disabled={busy || !senderAddress || listSender.isPending || unlistSender.isPending}
          onClick={blockSender}
        />
        <MoveMenu
          mailboxes={mailboxes}
          accountId={email?.accountId}
          currentMailboxId={email?.mailboxId}
          disabled={busy}
          onMove={(mailbox) => email && bulk.mutate({ ids: targetIds, move: { mailboxId: mailbox.id } }, { onSuccess: onDone })}
        />
        <TagMenu emails={tagged} disabled={busy} onChange={retag} />
        {selected.snoozedUntil ? (
          <ToolButton label={t('Bring back now')} Icon={InboxIcon} disabled={busy} onClick={() => onSnooze(targetIds, null)} />
        ) : (
          <SnoozeMenu disabled={busy} onSnooze={(until) => onSnooze(targetIds, until)} />
        )}
        <ToolButton
          label={muted ? t('Unmute: let new mail in this conversation reach the inbox again') : t('Mute: keep this conversation out of the inbox, and new mail in it quiet')}
          Icon={MuteIcon}
          active={muted}
          disabled={mute.isPending}
          onClick={() =>
            mute.mutate(
              { id: selected.id, muted: !muted },
              {
                onSuccess: () => {
                  onNotice(muted ? t('Unmuted. New mail in this conversation reaches your inbox again.') : t('Muted. This conversation stays out of your inbox, and new mail in it is not announced. Search finds it.'));
                  if (!muted && mailboxes.find((m) => m.id === selected.mailboxId)?.role === 'inbox') onDone();
                },
              },
            )
          }
        />
        <ToolButton
          label={(email?.replyLater ?? selected.replyLater) ? t('Take off your reply-later pile') : t('Reply later: keep it on a pile to answer')}
          Icon={ReplyIcon}
          active={email?.replyLater ?? selected.replyLater ?? false}
          disabled={later.isPending || !email}
          onClick={() =>
            email &&
            later.mutate(
              { ids: [email.id], later: !(email.replyLater ?? false) },
              { onSuccess: () => onNotice(email.replyLater ? t('Taken off your reply-later pile.') : t('On your pile under Reply later. Answering it takes it off.')) },
            )
          }
        />
        <ToolButton
          label={anchor.data?.followed ? t('Stop following: new mail here is announced as any other') : t('Follow: be told of new mail in this conversation even when only chosen mail is announced')}
          Icon={BellIcon}
          active={anchor.data?.followed ?? false}
          disabled={follow.isPending || !anchor.data}
          onClick={() => follow.mutate({ id: selected.id, followed: !anchor.data?.followed }, { onSuccess: () => onNotice(anchor.data?.followed ? t('No longer following this conversation.') : t('Following: new mail in this conversation is announced.')) })}
        />
        <span className="mx-1.5 h-5 w-px flex-none bg-line-strong" />
        <ToolButton
          label={t('Mark as unread')}
          Icon={UnreadIcon}
          disabled={busy}
          onClick={() => email && bulk.mutate({ ids: targetIds, flags: { unread: true } }, { onSuccess: onDone })}
        />
        {/* Mail is shown as it was sent, on a white page; in the dark theme this recolours it to match, for every message until switched back. */}
        {theme === 'dark' && (
          <>
            <ToolButton
              label={prefs.darkenMail ? t('Show original colours') : t('Match the dark theme')}
              Icon={MoonIcon}
              active={prefs.darkenMail}
              disabled={!email?.html}
              onClick={() => setPrefs({ darkenMail: !prefs.darkenMail })}
            />
          </>
        )}
        <span className="ml-auto flex-none" />
        {email && <UnsubscribeButton email={email} onNotice={onNotice} />}
        <MessageMenu
          email={email}
          extra={[
            ...(email && onMakeRule ? [{ label: t('Make a rule from this'), Icon: FiltersIcon, onClick: () => onMakeRule(email) }] : []),
            // A message and the replies to it, as a conversation of their own: for a reply that began something new.
            ...(email && thread.length > 1
              ? [
                  {
                    label: t('Split into a conversation of its own'),
                    Icon: SplitIcon,
                    onClick: () =>
                      split.mutate(email.id, {
                        onSuccess: () => {
                          // It has left the conversation shown, unless it is the one the conversation was opened from.
                          if (email.id !== selected.id) setOpenId(selected.id);
                          onNotice(t('Split off, with the replies to it, into a conversation of its own.'));
                        },
                      }),
                  },
                ]
              : []),
          ]}
        />
        {/* The neighbours in the list, as J and K do. */}
        <span className="flex flex-none items-center gap-0.5">
          {position && <span className="px-1.5 text-[13px] whitespace-nowrap text-fg-3 max-sm:hidden">{position}</span>}
          <ToolButton label={t('Newer message (K)')} Icon={ChevronUpIcon} disabled={!onNewer} onClick={() => onNewer?.()} />
          <ToolButton label={t('Older message (J)')} Icon={ChevronDownIcon} disabled={!onOlder} onClick={() => onOlder?.()} />
        </span>
      </div>

      {/* Only this part scrolls; the toolbar above and the reply bar below stay in view. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={'flex w-full flex-col gap-6 px-10 pt-6 pb-10 max-sm:gap-5 max-sm:px-4 max-sm:pt-4 ' + (prefs.readingWidth === 'full' ? '' : 'max-w-[1000px]')}>
        {renaming === undefined ? (
          <div className="group flex flex-col gap-1">
            <div className="flex items-start gap-2">
              {/* The page's own heading while a message is open: the list and its title are out of sight. */}
              <h1 className="min-w-0 text-[24px] leading-[1.22] font-semibold tracking-[-0.025em] break-words max-sm:text-[20px]">{subject || t('(no subject)')}</h1>
              <button
                type="button"
                aria-label={t('Rename this conversation for yourself')}
                title={t('Rename this conversation for yourself')}
                onClick={() => setRenaming(subject)}
                className="mt-1 flex size-8 flex-none items-center justify-center rounded-lg text-fg-3 opacity-0 group-hover:opacity-100 hover:bg-hover hover:text-fg focus-visible:opacity-100 max-lg:opacity-100"
              >
                <PencilIcon size={15} />
              </button>
            </div>
            {(originalSubject !== undefined || anchor.data?.merged || anchor.data?.split) && (
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-fg-3">
                {originalSubject !== undefined && <span>{t('Your name for it. Sent as "')}{originalSubject || t('(no subject)')}".</span>}
                {anchor.data?.merged && (
                  <span className="flex items-center gap-1">
                    {t('Merged by you from more than one conversation.')}
                    <button
                      type="button"
                      disabled={separate.isPending}
                      onClick={() => separate.mutate(selected.id, { onSuccess: () => onNotice(t('Separated into the conversations it was made of.')) })}
                      className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-fg-2 hover:bg-hover hover:text-fg"
                    >
                      <SplitIcon size={13} />
                      {t('Separate them')}
                    </button>
                  </span>
                )}
                {anchor.data?.split && (
                  <span className="flex items-center gap-1">
                    {t('Split off from another conversation.')}
                    <button
                      type="button"
                      disabled={putBack.isPending}
                      onClick={() => putBack.mutate(selected.id, { onSuccess: () => onNotice(t('Put back in the conversation it came from.')) })}
                      className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-fg-2 hover:bg-hover hover:text-fg"
                    >
                      <MergeIcon size={13} />
                      {t('Put it back')}
                    </button>
                  </span>
                )}
              </p>
            )}
          </div>
        ) : (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              // Back to the subject it was sent with when the name is cleared or made the same.
              const name = renaming.trim() === (originalSubject ?? subject) ? '' : renaming.trim();
              rename.mutate({ id: selected.id, name }, { onSuccess: () => setRenaming(undefined) });
            }}
          >
            <input
              autoFocus
              aria-label={t('Your name for this conversation')}
              value={renaming}
              maxLength={300}
              onChange={(e) => setRenaming(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setRenaming(undefined)}
              className="h-11 min-w-0 flex-[1_1_320px] rounded-[10px] border border-line-strong bg-transparent px-3 text-[18px] font-semibold text-fg outline-none focus:border-fg-3"
            />
            <button type="submit" disabled={rename.isPending} className="h-10 rounded-lg bg-primary px-3.5 font-medium text-on-primary disabled:opacity-50">
              {t('Rename')}
            </button>
            {originalSubject !== undefined && (
              <button type="button" disabled={rename.isPending} onClick={() => rename.mutate({ id: selected.id, name: '' }, { onSuccess: () => setRenaming(undefined) })} className="h-10 rounded-lg px-3 text-fg-2 hover:bg-hover hover:text-fg">
                {t('Use the original subject')}
              </button>
            )}
            <button type="button" onClick={() => setRenaming(undefined)} className="h-10 rounded-lg px-3 text-fg-2 hover:bg-hover hover:text-fg">
              {t('Cancel')}
            </button>
            <p className="basis-full text-[13px] text-fg-3">{t('Only you see this name. Everyone else, and other mail apps, keep the subject it was sent with.')}</p>
          </form>
        )}
        {(selected.isImportant || flagged || selected.snoozedUntil || muted) && (
          <p className="-mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
            {selected.isImportant && (
              <span className="flex items-center gap-1 text-important">
                <ImportantIcon size={14} />
                {t('Marked important by the sender')}
              </span>
            )}
            {selected.snoozedUntil && (
              <span className="flex items-center gap-1.5 text-fg-3">
                <ClockIcon size={13} />
                {t('Snoozed until')} {dayAndTime(new Date(selected.snoozedUntil))}
              </span>
            )}
            {flagged && (
              <span className="flex items-center gap-1.5 text-flag">
                <FlagIcon size={13} fill="currentColor" />
                {t('Flagged')}
              </span>
            )}
            {muted && (
              <span className="flex items-center gap-1.5 text-fg-3">
                <MuteIcon size={13} />
                {t('Muted: kept out of your inbox')}
              </span>
            )}
          </p>
        )}
        {tagsShown.length > 0 && (
          <div className="-mt-3 flex flex-wrap items-center gap-1">
            <TagChips keywords={tagsShown} max={20} onRemove={(tag) => retag({ remove: [tag.keyword] })} />
          </div>
        )}
        {teamInfo && <TeamPresenceLine presence={presence} />}
        {teamInfo && onOpenDraft && (
          <TeamDrafts
            drafts={teamDrafts}
            onTakeOver={(draft) => {
              const name = draft.by.email.split('@')[0]!;
              confirm.ask({
                title: t('Take over {name}\'s reply?', { name }),
                detail: t('It becomes yours to finish and send, and {name} can no longer change or send it. They are told.', { name }),
                yes: t('Take over'),
                onYes: () =>
                  void draftsApi.takeOver(draft.id).then(
                    (taken) => onOpenDraft(taken),
                    (err: unknown) => onNotice(err instanceof Error ? err.message : t('The reply could not be taken over.')),
                  ),
              });
            }}
          />
        )}
        {actionError && <ErrorNote>{actionError.message}</ErrorNote>}

        {thread.map((item, index) => (
          <Fragment key={item.id}>
          {item.id !== openId ? (
            <button
              key={item.id}
              type="button"
              onClick={() => setOpenId(item.id)}
              className="-mx-3 flex items-center gap-3.5 rounded-lg border-b border-line px-3 pt-1 pb-4 text-left hover:text-fg"
            >
              <Avatar name={item.from[0]?.name ?? ''} address={item.from[0]?.address ?? ''} src={senderPicture(pictureChoice, photoOf(item.from), item.senderLogos, item.senderLogo)} size={36} />
              <span className="flex-none font-medium text-fg-2">{senderName(item.from)}</span>
              {item.sentBy && <span className="flex-none text-[13px] text-fg-3">{t('· sent by {value}', { value: teammate(item.sentBy, me?.id) })}</span>}
              <span className="min-w-0 flex-1 truncate text-fg-3">{cleanPreview(item.preview)}</span>
              <span className="flex-none text-xs text-fg-3">{shortTime(item.receivedAt)}</span>
            </button>
          ) : (
            <article key={item.id} className="flex flex-col gap-5">
              {/* On a narrow screen the buttons go beneath the people rather than squeeze their names. */}
              <header className="flex flex-wrap items-start gap-x-3.5 gap-y-1">
                <Avatar name={item.from[0]?.name ?? ''} address={item.from[0]?.address ?? ''} src={senderPicture(pictureChoice, photoOf(item.from), item.senderLogos, item.senderLogo)} size={40} className="mt-0.5" />
                <div className="flex min-w-[180px] flex-1 flex-col gap-0.5">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    {item.from[0] ? (
                      <PersonCard person={item.from[0]} {...people} className="font-semibold">
                        {senderName(item.from)}
                      </PersonCard>
                    ) : (
                      <span className="font-semibold">{senderName(item.from)}</span>
                    )}
                    {item.from[0]?.name && <span className="min-w-0 truncate text-[13px] text-fg-3">&lt;{item.from[0].address}&gt;</span>}
                    {/* Sent from a team mailbox in Dakiya: by whom, whatever the mail itself shows. */}
                    {item.sentBy && <span className="flex-none text-[13px] text-fg-3">{t('· sent by {value}', { value: teammate(item.sentBy, me?.id) })}</span>}
                    {(item.id === email?.id ? email.mentionsMe : item.mentionsMe) && (
                      <span className="flex flex-none items-center gap-1 text-[13px] text-accent-fg">
                        <AtIcon size={13} />
                        {t('Mentions you')}
                      </span>
                    )}
                  </div>
                  {/* Everyone the message went to, each one a name that opens their card. Copies are only known once the message has loaded. */}
                  {(
                    [
                      ['to', item.to],
                      ['cc', item.id === email?.id ? email.cc : []],
                      ['bcc', item.id === email?.id ? email.bcc : []],
                    ] as const
                  ).map(([label, list], index, lines) =>
                    list.length === 0 && !(label === 'to' && account) ? null : (
                      <div key={label} className="flex items-baseline gap-[7px] text-[13px] text-fg-3">
                        <span className="flex-none">{label}</span>
                        {index === 0 && account && <AccountMark color={account.color} title={account.address} />}
                        <span className="flex min-w-0 flex-wrap gap-x-1">
                          {list.length === 0 && account?.address}
                          {list.map((person, at) => (
                            <span key={person.address + at} className="flex min-w-[24px] max-w-full">
                              <PersonCard person={person} {...people} />
                              {at < list.length - 1 && ','}
                            </span>
                          ))}
                        </span>
                        {/* After the last line of recipients: the rest of what there is to know about the message. */}
                        {email && item.id === email.id && lines.map(([name, l]) => l.length > 0 || name === 'to').lastIndexOf(true) === index && <MessageDetails email={email} />}
                      </div>
                    ),
                  )}
                </div>
                <div className="flex flex-none flex-wrap items-center justify-end gap-x-1">
                  {/* The full timestamp does not fit beside the sender on a phone. */}
                  <time dateTime={item.receivedAt} className="pr-1.5 text-[13px] whitespace-nowrap text-fg-3">
                    <span className="max-sm:hidden">{longTime(item.receivedAt)}</span>
                    <span className="sm:hidden">{shortTime(item.receivedAt)}</span>
                  </time>
                  <ToolButton
                    label={email?.isFlagged ? t('Remove flag') : t('Flag')}
                    Icon={FlagIcon}
                    active={email?.isFlagged ?? false}
                    disabled={busy}
                    onClick={() => email && setFlags.mutate({ id: email.id, flagged: !email.isFlagged })}
                  />
                  {email && item.id === email.id && !known && (
                    <ToolButton
                      label={t('Add the sender to your contacts')}
                      Icon={ContactsIcon}
                      disabled={addContact.isPending}
                      onClick={() =>
                        senderAddress &&
                        addContact.mutate(
                          { name: email.from[0]?.name ?? '', email: senderAddress, phone: '', company: '', notes: '', jobTitle: '', address: '', website: '', birthday: '', moreEmails: [], morePhones: [] },
                          { onSuccess: () => onNotice(t('{name} is now in your contacts.', { name: email.from[0]?.name || senderAddress })) },
                        )
                      }
                    />
                  )}
                  {email && item.id === email.id && note === undefined && (
                    <ToolButton label={t('Add a note only you see')} Icon={NoteIcon} onClick={() => setNoteDraft('')} />
                  )}
                  {email && item.id === email.id && messageAi.menu}
                  <ToolButton label={t('Reply')} Icon={ReplyIcon} disabled={!email} onClick={() => respond('reply')} />
                </div>
              </header>

              <div className="flex flex-col gap-5 pl-[54px] max-sm:pl-0">
                {detail.isPending && <p className="text-fg-3">{t('Loading message')}</p>}
                {email?.smime && item.id === email.id && <SmimeNote status={email.smime} here={openedHere} />}
                {email?.receiptRequest && !email.receiptRequest.answered && (
                  <section aria-label={t('Read receipt asked for')} className="flex flex-wrap items-center gap-2 rounded-[10px] border border-line-strong px-3.5 py-2.5 text-[13px]">
                    <span className="min-w-0 flex-[1_1_260px] text-fg-2">
                      {t('The sender asked to be told that you opened this. A receipt would go to {to}.', { to: email.receiptRequest.to })}
                    </span>
                    <button type="button" disabled={receipt.isPending} onClick={() => receipt.mutate({ id: email.id, send: true }, { onSuccess: () => onNotice(t('Receipt sent.')) })} className="h-8 rounded-lg px-2.5 font-medium text-fg hover:bg-hover disabled:opacity-50">
                      {t('Send a receipt')}
                    </button>
                    <button type="button" disabled={receipt.isPending} onClick={() => receipt.mutate({ id: email.id, send: false })} className="h-8 rounded-lg px-2.5 text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-50">
                      {t('Don\'t send')}
                    </button>
                    {receipt.error && <span className="basis-full text-fg-2">{receipt.error.message}</span>}
                  </section>
                )}
                {email && (note !== undefined || noteDraft !== undefined) && (
                  <NoteBox
                    note={note}
                    draft={noteDraft}
                    onEdit={setNoteDraft}
                    saving={saveNote.isPending}
                    error={saveNote.error?.message}
                    onSave={(text) => saveNote.mutate({ id: email.id, note: text }, { onSuccess: () => setNoteDraft(undefined) })}
                  />
                )}
                {detail.isError && <ErrorNote>{detail.error.message}</ErrorNote>}
                {messageAi.panels}
                {/* Attachments come before the text, so they are seen without scrolling to the end of a long message. */}
                {email && email.attachments.some((a) => !a.inline) && (
                  <ul className="flex flex-wrap gap-2">
                    {email.attachments
                      .filter((a) => !a.inline)
                      .map((a) => {
                        const chip = 'flex h-10 max-w-[280px] items-center gap-2.5 rounded-[10px] border border-line-strong px-3 text-left text-fg-2 hover:bg-hover hover:text-fg';
                        const inside = (
                          <>
                            <PaperclipIcon size={14} className="flex-none" />
                            <span className="min-w-0 truncate">{a.filename}</span>
                            <span className="flex-none text-xs text-fg-3">{formatSize(a.size)}</span>
                          </>
                        );
                        const shown = viewable.findIndex((v) => v.index === a.index);
                        return (
                          <li key={a.index} className="flex">
                            {shown >= 0 ? (
                              // One that can be looked at opens here; downloading it is offered inside.
                              <button type="button" title={t('Open {filename}', { filename: a.filename })} onClick={() => setViewing(shown)} className={chip}>
                                {inside}
                              </button>
                            ) : (
                              <a href={(a as { url?: string }).url ?? attachmentUrl(email.id, a.index)} download={a.filename} title={t('Download {filename}', { filename: a.filename })} className={chip}>
                                {inside}
                              </a>
                            )}
                          </li>
                        );
                      })}
                  </ul>
                )}
                {email && <EmailBody email={email} />}

              </div>
            </article>
          )}
          </Fragment>
        ))}
      </div>
      </div>

      {email && viewing !== undefined && viewable[viewing] && (
        <AttachmentViewer key={email.id} emailId={email.id} attachments={viewable} startAt={viewing} onClose={() => setViewing(undefined)} />
      )}

      <div className="flex-none border-t border-line bg-panel px-10 py-3.5 max-sm:px-4 max-sm:py-2.5">
        <div className="flex flex-wrap gap-2 pl-[54px] max-sm:pl-0">
          <ResponseButton Icon={ReplyIcon} disabled={!email} onClick={() => respond('reply')}>
            {t('Reply')}
          </ResponseButton>
          {severalRecipients && (
            <ResponseButton Icon={ReplyAllIcon} disabled={!email} onClick={() => respond('all')}>
              {t('Reply to all')}
            </ResponseButton>
          )}
          <ResponseButton Icon={ForwardIcon} disabled={!email} onClick={() => respond('forward')}>
            {t('Forward')}
          </ResponseButton>
        </div>
      </div>
    </>
  );
}

/** The reader's note on a message: shown when there is one, and written or changed in place. */
function NoteBox({ note, draft, onEdit, onSave, saving, error }: { note: string | undefined; draft: string | undefined; onEdit: (text: string | undefined) => void; onSave: (text: string) => void; saving: boolean; error?: string | undefined }) {
  if (draft === undefined) {
    return (
      <section aria-label={t('Your note')} className="flex flex-col gap-1.5 rounded-[10px] border border-line-strong bg-panel-2 px-3.5 py-3 text-[14px]">
        <span className="flex items-center gap-1.5 text-[13px] text-fg-3">
          <NoteIcon size={13} />
          {t('Your note. Only you see it.')}
          <button type="button" onClick={() => onEdit(note ?? '')} className="ml-auto rounded-md px-1.5 text-fg-3 hover:bg-hover hover:text-fg">
            {t('Edit')}
          </button>
        </span>
        <p className="whitespace-pre-wrap break-words text-fg">{note}</p>
      </section>
    );
  }
  return (
    <form
      aria-label={t('Your note')}
      className="flex flex-col gap-2 rounded-[10px] border border-line-strong bg-panel-2 px-3.5 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(draft);
      }}
    >
      <label htmlFor="message-note" className="flex items-center gap-1.5 text-[13px] text-fg-3">
        <NoteIcon size={13} />
        {t('A note on this message, for you alone. It stays with the message when it is moved, and is not sent to anyone.')}
      </label>
      <textarea
        id="message-note"
        autoFocus
        rows={3}
        maxLength={10_000}
        value={draft}
        onChange={(e) => onEdit(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && onEdit(undefined)}
        className="min-h-[72px] resize-y rounded-lg border border-line-strong bg-transparent px-2.5 py-2 text-fg outline-none focus:border-fg-3"
      />
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={saving} className="h-9 rounded-lg bg-primary px-3 font-medium text-on-primary disabled:opacity-50">
          {saving ? t('Saving') : t('Save note')}
        </button>
        {note !== undefined && (
          <button type="button" disabled={saving} onClick={() => onSave('')} className="h-9 rounded-lg px-3 text-fg-2 hover:bg-hover hover:text-fg">
            {t('Delete note')}
          </button>
        )}
        <button type="button" onClick={() => onEdit(undefined)} className="h-9 rounded-lg px-3 text-fg-2 hover:bg-hover hover:text-fg">
          {t('Cancel')}
        </button>
      </div>
    </form>
  );
}

/** What S/MIME a message carried: encrypted, and who signed it and whether that holds. */
function SmimeNote({ status, here }: { status: SmimeStatus; here?: OpeningHere | undefined }) {
  const signed = status.signed;
  const lines: { text: string; strong?: boolean }[] = [];
  // Encrypted to a key kept in a browser: how opening it here went.
  if (status.problem === 'in_browser') {
    if (!here) lines.push({ text: t('Encrypted. Opening it with your key in this browser.') });
    else if (here.state === 'no_key') lines.push({ text: t('Encrypted to your key that is kept in another browser, so it opens only there. Add the key here under Settings, Security, S/MIME to read it here.'), strong: true });
    else if (here.state === 'not_for_these') lines.push({ text: t('Encrypted, but not to any certificate of yours, so it cannot be opened here.'), strong: true });
    else if (here.state === 'problem') lines.push({ text: here.message, strong: true });
  } else if (status.problem === 'not_for_you') lines.push({ text: t('Encrypted, but not to any certificate of yours, so it cannot be opened here.'), strong: true });
  else if (status.encrypted) lines.push({ text: t('Encrypted: only its recipients could read it on the way.') });
  if (signed?.status === 'valid') lines.push({ text: signed.matchesSender ? t('Signed by {signer}, and unchanged since.', { signer: signed.signer ?? '' }) : t('Signed by {signer}, who is not the sender it shows.', { signer: signed.signer ?? '' }), strong: !signed.matchesSender });
  else if (signed?.status === 'untrusted') lines.push({ text: t('Signed by {signer} and unchanged, but their certificate is not from an authority this server trusts.', { signer: signed.signer ?? t('someone') }) });
  else if (signed?.status === 'revoked') lines.push({ text: t('Signed by {signer}, but the authority that issued their certificate has since revoked it: the signature can no longer be trusted.', { signer: signed.signer ?? t('someone') }), strong: true });
  else if (signed?.status === 'invalid') lines.push({ text: t('Its signature does not hold: the message was changed after it was signed, or the signature is broken.'), strong: true });
  if (lines.length === 0) return null;
  return (
    <section aria-label={t('S/MIME')} className="flex flex-col gap-1 rounded-[10px] border border-line-strong px-3.5 py-2.5 text-[13px]">
      {lines.map((line) => (
        <span key={line.text} className={'flex items-start gap-2 ' + (line.strong ? 'text-fg' : 'text-fg-2')}>
          {status.encrypted && line === lines[0] ? <LockIcon size={14} className="mt-px flex-none" /> : <ShieldIcon size={14} className="mt-px flex-none" />}
          <span>{line.text}</span>
        </span>
      ))}
    </section>
  );
}
