import { useState } from 'react';
import { allows, type BulkRequest, type EmailSummary, type Mailbox } from '@dakiya/shared';
import { useMe } from '../lib/api';
import { ToolButton } from './Conversation';
import { ArchiveIcon, InboxIcon, MenuIcon, MergeIcon, ReadIcon, ReplyIcon, ShieldIcon, SparkleIcon, SpamIcon, TrashIcon, UnreadIcon } from './icons';
import { CHECKBOX_CLASS } from './MessageList';
import { MoveMenu } from './MoveMenu';
import { SnoozeMenu } from './SnoozeMenu';
import { TagMenu } from './Tags';
import { t } from '../lib/i18n';

interface Props {
  title: string;
  scope: string;
  menuOpen: boolean;
  onOpenMenu: () => void;
  /** The messages currently loaded in the list. */
  emails: EmailSummary[];
  checked: ReadonlySet<string>;
  onCheckAll: (all: boolean) => void;
  mailboxes: Mailbox[];
  /** The folder on screen, when the list is a single folder. */
  currentMailboxId: string | undefined;
  busy: boolean;
  /** Applies one action to the ticked messages. */
  onBulk: (action: Pick<BulkRequest, 'move' | 'flags' | 'tags'>) => void;
  /** Snoozes the ticked messages until a time, or with null brings them back now. */
  onSnooze: (until: Date | null) => void;
  /** Merges the ticked conversations into one, for the reader. Offered when they are of one account. */
  onMerge?: (() => void) | undefined;
  /** Puts the ticked messages on the pile to reply to later, or with false takes them off. */
  onLater?: ((later: boolean) => void) | undefined;
  /** Asks AI where the ticked messages belong. Offered when AI help is on. */
  onAiSort?: (() => void) | undefined;
  /** Given in Trash and Spam: deletes everything there for good, after asking. `emptyLabel` names the folder. */
  onEmpty?: (() => void) | undefined;
  emptyLabel?: string;
  /** Given in Spam, in place of "Mark as spam": moves the ticked messages to the inbox and trusts their senders. */
  onNotSpam?: (() => void) | undefined;
}

/**
 * The bar above the message list. With nothing ticked it names the folder;
 * with messages ticked it turns into the actions for them.
 */
export function ListToolbar(props: Props) {
  const me = useMe().data;
  const mayDelete = !me || allows(me.permissions, 'mail_delete', 'edit');
  const { emails, checked, busy } = props;
  const picked = emails.filter((e) => checked.has(e.id));
  const accountIds = new Set(picked.map((e) => e.accountId));
  // A folder belongs to one account, so "move to" needs every ticked message to share one.
  const [oneAccount] = accountIds.size === 1 ? [...accountIds] : [];
  const anyUnread = picked.some((e) => e.isUnread);
  const allChecked = emails.length > 0 && picked.length === emails.length;

  return (
    <header className="flex min-h-[52px] flex-none items-center gap-1.5 pt-2 pr-4 pb-1.5 pl-2 lg:pt-3">
      <button
        type="button"
        aria-label={t('Open menu')}
        aria-expanded={props.menuOpen}
        onClick={props.onOpenMenu}
        className="flex size-10 flex-none items-center justify-center rounded-lg text-fg-2 hover:bg-hover lg:hidden"
      >
        <MenuIcon size={19} />
      </button>

      {emails.length > 0 && (
        <label className="flex w-10 flex-none cursor-pointer items-center justify-center self-stretch" title={allChecked ? t('Clear selection') : t('Select all shown')}>
          <input
            type="checkbox"
            aria-label={allChecked ? t('Clear selection') : t('Select all shown')}
            checked={allChecked}
            ref={(el) => {
              // A dash when some, but not all, are ticked.
              if (el) el.indeterminate = picked.length > 0 && !allChecked;
            }}
            onChange={(e) => props.onCheckAll(e.target.checked)}
            className={CHECKBOX_CLASS}
          />
        </label>
      )}

      {picked.length === 0 ? (
        <>
          <h1 className="pl-1 text-[17px] font-semibold tracking-[-0.02em] whitespace-nowrap">{props.title}</h1>
          <span className="min-w-0 flex-1 truncate pl-1.5 text-[13px] text-fg-3">{props.scope}</span>
          {props.onEmpty && emails.length > 0 && <EmptyButton label={props.emptyLabel ?? t('Trash')} busy={busy} onEmpty={props.onEmpty} />}
        </>
      ) : (
        <>
          <span role="status" className="pr-2 pl-1 font-medium whitespace-nowrap">
            {picked.length} selected
          </span>
          <ToolButton label={t('Archive')} Icon={ArchiveIcon} disabled={busy} onClick={() => props.onBulk({ move: { to: 'archive' } })} />
          {props.onNotSpam ? (
            <ToolButton label={t('Not spam: move to the inbox and trust these senders')} Icon={ShieldIcon} disabled={busy} onClick={props.onNotSpam} />
          ) : (
            <ToolButton label={t('Mark as spam')} Icon={SpamIcon} disabled={busy} onClick={() => props.onBulk({ move: { to: 'junk' } })} />
          )}
          {mayDelete && <ToolButton label={t('Delete')} Icon={TrashIcon} disabled={busy} onClick={() => props.onBulk({ move: { to: 'trash' } })} />}
          <ToolButton
            label={anyUnread ? t('Mark as read') : t('Mark as unread')}
            Icon={anyUnread ? ReadIcon : UnreadIcon}
            disabled={busy}
            onClick={() => props.onBulk({ flags: { unread: !anyUnread } })}
          />
          {picked.some((e) => e.snoozedUntil) ? (
            <ToolButton label={t('Bring back now')} Icon={InboxIcon} disabled={busy} onClick={() => props.onSnooze(null)} />
          ) : (
            <SnoozeMenu disabled={busy} onSnooze={props.onSnooze} />
          )}
          <MoveMenu
            mailboxes={props.mailboxes}
            accountId={oneAccount}
            currentMailboxId={props.currentMailboxId}
            disabled={busy}
            onMove={(mailbox) => props.onBulk({ move: { mailboxId: mailbox.id } })}
          />
          <TagMenu emails={picked} disabled={busy} onChange={(tags) => props.onBulk({ tags })} />
          {props.onLater && (
            <ToolButton
              label={picked.every((e) => e.replyLater) ? t('Take off the reply-later pile') : t('Reply later')}
              Icon={ReplyIcon}
              active={picked.every((e) => e.replyLater)}
              disabled={busy}
              onClick={() => props.onLater?.(!picked.every((e) => e.replyLater))}
            />
          )}
          {props.onAiSort && picked.length <= 50 && <ToolButton label={t('Sort with AI: suggest a folder and tags for each')} Icon={SparkleIcon} disabled={busy} onClick={props.onAiSort} />}
          {props.onMerge && picked.length > 1 && oneAccount && (
            <ToolButton label={t('Merge into one conversation (for you only)')} Icon={MergeIcon} disabled={busy} onClick={props.onMerge} />
          )}
        </>
      )}
    </header>
  );
}

/** "Empty Trash", which asks once before deleting everything there for good. */
function EmptyButton({ label, busy, onEmpty }: { label: string; busy: boolean; onEmpty: () => void }) {
  const [asking, setAsking] = useState(false);
  if (asking) {
    return (
      <span className="flex flex-none items-center gap-1 text-[13px]">
        <span className="px-1 text-fg-3 max-sm:hidden">{t('Delete everything in {label} for good?', { label })}</span>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setAsking(false);
            onEmpty();
          }}
          className="h-8 rounded-lg px-2.5 font-medium text-fg hover:bg-hover"
        >
          {t('Empty {label}', { label })}
        </button>
        <button type="button" onClick={() => setAsking(false)} className="h-8 rounded-lg px-2.5 text-fg-2 hover:bg-hover">
          {t('Keep')}
        </button>
      </span>
    );
  }
  return (
    <button type="button" disabled={busy} onClick={() => setAsking(true)} className="h-8 flex-none rounded-lg px-2.5 text-[13px] whitespace-nowrap text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-50">
      {t('Empty {label}', { label })}
    </button>
  );
}
