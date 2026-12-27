import type { TeamChange, TeamDraft, TeamPerson, TeamPresence } from '@dakiya/shared';
import { useState } from 'react';
import { PaperclipIcon, PencilIcon } from './icons';
import { t, tn } from '../lib/i18n';
import { shortTime } from '../lib/format';

/** How a teammate is named: "you", or the part of their address before the @. */
export function teammate(person: TeamPerson | undefined, me: string | undefined): string {
  if (!person) return t('someone');
  return person.id === me ? t('you') : person.email.split('@')[0]!;
}

/** Who else has a conversation of a team mailbox open, or is replying to it. Nothing when nobody is. */
export function TeamPresenceLine({ presence }: { presence: TeamPresence[] }) {
  if (presence.length === 0) return null;
  return (
    <p role="status" aria-label={t('Team')} className="-mt-2 flex items-center gap-1.5 text-[13px] text-fg-2">
      {presence[0]!.state === 'replying' ? <PencilIcon size={13} /> : <span className="size-1.5 rounded-full bg-fg-3" aria-hidden />}
      {describePresence(presence)}
    </p>
  );
}

/** Who else is in a conversation, said plainly: "maya is replying · sam is looking at it". */
export function describePresence(people: TeamPresence[]): string {
  const names = (list: TeamPresence[]) => {
    const short = list.map((p) => p.email.split('@')[0]!);
    return short.length <= 2 ? short.join(t(' and ')) : tn(short.length - 1, '{name} and {n} other', '{name} and {n} others', { name: short[0] });
  };
  const replying = people.filter((p) => p.state === 'replying');
  const viewing = people.filter((p) => p.state === 'viewing');
  return [
    replying.length > 0 ? tn(replying.length, '{names} is replying', '{names} are replying', { names: names(replying) }) : '',
    viewing.length > 0 ? tn(viewing.length, '{names} is looking at it', '{names} are looking at it', { names: names(viewing) }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Something that came into a conversation while a reply to it was being written, said plainly. */
export function describeTeamChange(change: TeamChange): string {
  const short = change.who.split('@')[0]!;
  return change.kind === 'message' ? t('{who} wrote again', { who: change.who }) : `${short} replied`;
}

/**
 * The replies teammates are writing to a team conversation, as far as they have saved them: who, when, and (opened)
 * what they say. Someone who may send from the mailbox can take one over, after saying yes.
 */
export function TeamDrafts({ drafts, onTakeOver }: { drafts: TeamDraft[]; onTakeOver: (draft: TeamDraft) => void }) {
  if (drafts.length === 0) return null;
  return (
    <div className="-mt-2 flex flex-col gap-1.5">
      {drafts.map((draft) => (
        <TeamDraftCard key={draft.id} draft={draft} onTakeOver={() => onTakeOver(draft)} />
      ))}
    </div>
  );
}

function TeamDraftCard({ draft, onTakeOver }: { draft: TeamDraft; onTakeOver: () => void }) {
  const [open, setOpen] = useState(false);
  const name = draft.by.email.split('@')[0]!;
  return (
    <section aria-label={t('{name} is writing a reply', { name })} className="rounded-lg border border-line px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-fg-2">
        <PencilIcon size={13} />
        <span className="min-w-0 flex-1">
          {t('{name} is writing a reply', { name })}
          <span className="text-fg-3"> · {draft.scheduled ? t('Set to be sent') : t('saved {time}', { time: shortTime(draft.updatedAt) })}</span>
        </span>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="h-7 rounded-md px-2 text-fg-2 hover:bg-hover hover:text-fg">
          {open ? t('Hide the reply') : t('Show the reply')}
        </button>
        {draft.mayTakeOver && (
          <button type="button" onClick={onTakeOver} className="h-7 rounded-md px-2 font-medium text-fg hover:bg-hover">
            {t('Take over')}
          </button>
        )}
      </div>
      {open && (
        <div className="mt-2 flex flex-col gap-1 border-t border-line pt-2 text-[13px]">
          {draft.to && (
            <p className="text-fg-3">
              {t('To')}: <span className="text-fg-2">{draft.to}</span>
            </p>
          )}
          {draft.cc && (
            <p className="text-fg-3">
              {t('Cc')}: <span className="text-fg-2">{draft.cc}</span>
            </p>
          )}
          <p className="max-h-72 overflow-auto break-words whitespace-pre-wrap text-fg">{draft.text.trim() || <span className="text-fg-3">{t('Nothing written yet.')}</span>}</p>
          {draft.attachments.length > 0 && (
            <p className="flex items-center gap-1.5 text-fg-3">
              <PaperclipIcon size={13} />
              {draft.attachments.map((a) => a.filename).join(', ')}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
