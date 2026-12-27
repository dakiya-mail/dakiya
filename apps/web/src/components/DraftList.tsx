import type { Account, Draft, Identity } from '@dakiya/shared';
import { shortClock, shortTime } from '../lib/format';
import { PaperclipIcon } from './icons';
import { ROW_CLASS, UnreadDot } from './MessageList';
import { AccountMark } from './ui';
import { formatLocale, serverText, t } from '../lib/i18n';

interface Props {
  drafts: Draft[];
  identities: Identity[];
  accounts: Account[];
  openId: string | undefined;
  onOpen: (draft: Draft) => void;
}

/** A day and time, for when a scheduled message will be sent. */
function whenLabel(iso: string): string {
  const when = new Date(iso);
  return `${when.toLocaleDateString(formatLocale(), { weekday: 'short', month: 'short', day: 'numeric' })}, ${shortClock(when)}`;
}

/**
 * Unsent messages saved by Dakiya. Opening one continues writing it; opening a
 * scheduled one cancels its send first, which the caller confirms to the reader.
 */
export function DraftList({ drafts, identities, accounts, openId, onOpen }: Props) {
  return (
    <div className="flex flex-col gap-px">
      <h2 className="px-[22px] pt-3.5 pb-1.5 text-xs font-normal text-fg-3">{t('Unsent')}</h2>
      {drafts.map((draft) => {
        const identity = identities.find((i) => i.id === draft.identityId);
        const account = accounts.find((a) => a.id === identity?.accountId);
        const body = draft.text.trim().replace(/\s+/g, ' ');
        const to = draft.to.trim() || t('No recipients yet');
        const subject = draft.subject || '(no subject)';
        // A scheduled message shows when it will go; any other draft shows when it was last changed.
        const time = draft.sendAt ? t('Sends {value}', { value: whenLabel(draft.sendAt) }) : shortTime(draft.updatedAt);
        const state = draft.sendAt ? t('Scheduled') : draft.sendError ? t('Not sent') : undefined;
        // A send that failed says why, in place of the message's opening words.
        const detail = draft.sendError ? serverText(draft.sendError) : body;
        const mark = account && <AccountMark color={account.color} {...(identity ? { title: identity.address } : {})} />;
        const clip = draft.attachments.length > 0 && <PaperclipIcon size={13} className="flex-none text-fg-3" />;

        return (
          <button
            key={draft.id}
            type="button"
            onClick={() => onOpen(draft)}
            aria-current={draft.id === openId ? 'true' : undefined}
            className={ROW_CLASS + ' pl-10' + (draft.id === openId ? ' bg-selected' : '')}
          >
            <span className="hidden h-[var(--dk-row-h)] items-center gap-3 @2xl:flex">
              <UnreadDot show={false} />
              <span className="w-[190px] flex-none truncate text-fg-2">{to}</span>
              <span className="min-w-0 flex-1 truncate">
                <span className="text-fg-2">{subject}</span>
                {detail && <span className="text-fg-3"> · {detail}</span>}
              </span>
              {state && <span className="flex h-5 flex-none items-center rounded-full bg-selected px-2 text-[11px] font-medium text-fg">{state}</span>}
              {clip}
              {mark}
              <span className="min-w-[68px] flex-none text-right text-xs whitespace-nowrap text-fg-3">{time}</span>
            </span>

            <span className="flex flex-col gap-0.5 py-[11px] @2xl:hidden">
              <span className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-fg-2">{to}</span>
                {clip}
                <span className="flex-none text-xs whitespace-nowrap text-fg-3">{time}</span>
              </span>
              <span className="truncate text-fg-2">
                {state && <span className="font-medium text-fg">{state} · </span>}
                {subject}
              </span>
              <span className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-[13px] text-fg-3">{detail || '\u00A0'}</span>
                {mark}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
