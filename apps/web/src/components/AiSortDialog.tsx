import type { AiSortSuggestion, EmailSummary, Mailbox } from '@dakiya/shared';
import { tagPill, useTagLookup } from './Tags';
import { useEffect, useRef, useState } from 'react';
import { useAiSort } from '../lib/ai';
import { useBulk } from '../lib/api';
import { customFolders } from '../lib/folders';
import { CloseIcon, SparkleIcon } from './icons';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

/**
 * Folders and tags suggested by AI for the ticked messages, from their senders, subjects and first lines. Nothing
 * moves, and nothing is tagged, until the reader files the ones they agree with; any tag suggested can be left off.
 */
export function AiSortDialog({ emails, mailboxes, onDone, onClose }: { emails: EmailSummary[]; mailboxes: Mailbox[]; onDone: (done: { moved: number; tagged: number }) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const sort = useAiSort();
  const bulk = useBulk();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  // Tags suggested and then left off, by message.
  const [leftOff, setLeftOff] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  const tagLookup = useTagLookup();
  const tagsFor = (s: AiSortSuggestion) => (s.tags ?? []).filter((k) => !leftOff.get(s.emailId)?.has(k));
  const { mutate } = sort;
  useEffect(() => {
    dialog.current?.showModal();
    mutate(
      { ids: emails.map((e) => e.id) },
      { onSuccess: ({ suggestions }) => setChosen(new Set(suggestions.filter((s) => s.mailboxId || s.tags?.length).map((s) => s.emailId))) },
    );
    // Asked once, for the messages ticked when it opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const label = (id: string) => customFolders(mailboxes).find((f) => f.mailbox.id === id)?.label ?? mailboxes.find((m) => m.id === id)?.name ?? 'a folder';
  const suggestions = sort.data?.suggestions ?? [];

  async function file() {
    // A conversation row stands for all its messages here; they go together.
    const every = (ids: string[]) => ids.flatMap((id) => emails.find((e) => e.id === id)?.conversation?.ids ?? [id]);
    // Tags first: on the mail server they go with a message when it moves.
    const byTags = new Map<string, string[]>();
    for (const s of suggestions) {
      const add = tagsFor(s);
      if (add.length && chosen.has(s.emailId)) byTags.set(add.join(' '), [...(byTags.get(add.join(' ')) ?? []), s.emailId]);
    }
    let tagged = 0;
    for (const [add, ids] of byTags) tagged += (await bulk.mutateAsync({ ids: every(ids), tags: { add: add.split(' ') } })).done > 0 ? ids.length : 0;
    const byFolder = new Map<string, string[]>();
    for (const s of suggestions) if (s.mailboxId && chosen.has(s.emailId)) byFolder.set(s.mailboxId, [...(byFolder.get(s.mailboxId) ?? []), s.emailId]);
    let moved = 0;
    for (const [mailboxId, ids] of byFolder) moved += (await bulk.mutateAsync({ ids: every(ids), move: { mailboxId } })).done;
    onDone({ moved, tagged });
    dialog.current?.close();
  }

  function toggleTag(emailId: string, keyword: string) {
    setLeftOff((current) => {
      const next = new Map(current);
      const off = new Set(next.get(emailId));
      if (!off.delete(keyword)) off.add(keyword);
      next.set(emailId, off);
      return next;
    });
  }

  return (
    <dialog
      ref={dialog}
      onClose={onClose}
      aria-labelledby="ai-sort-title"
      className="m-auto flex max-h-[min(720px,calc(100dvh-32px))] w-[min(680px,calc(100%-32px))] flex-col overflow-hidden rounded-2xl bg-panel-2 p-0 text-fg shadow-pop backdrop:bg-scrim"
    >
      <header className="flex flex-none items-center gap-3 border-b border-line py-3 pr-3 pl-5">
        <SparkleIcon size={16} className="text-accent-fg" />
        <h2 id="ai-sort-title" className="min-w-0 flex-1 font-semibold">
          {t('Sort with AI')}
        </h2>
        <button type="button" onClick={() => dialog.current?.close()} aria-label={t('Close')} className="flex size-8 items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg">
          <CloseIcon size={14} strokeWidth={1.8} />
        </button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-5">
        {sort.isPending && <p className="text-fg-3">{t('Asking where each one belongs.')}</p>}
        {(sort.error ?? bulk.error) && <ErrorNote>{(sort.error ?? bulk.error)?.message}</ErrorNote>}
        {suggestions.length > 0 && (
          <ul className="flex flex-col divide-y divide-line rounded-xl border border-line">
            {suggestions.map((s) => {
              const email = emails.find((e) => e.id === s.emailId);
              const something = Boolean(s.mailboxId || s.tags?.length);
              return (
                <li key={s.emailId} className="flex flex-col">
                  <label className={'flex items-start gap-3 px-3.5 py-2.5 ' + (something ? 'cursor-pointer hover:bg-hover' : 'opacity-70')}>
                    <input
                      type="checkbox"
                      className="mt-1 accent-accent"
                      disabled={!something}
                      checked={chosen.has(s.emailId)}
                      onChange={(e) =>
                        setChosen((current) => {
                          const next = new Set(current);
                          if (e.target.checked) next.add(s.emailId);
                          else next.delete(s.emailId);
                          return next;
                        })
                      }
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{email?.subject || t('(no subject)')}</span>
                      <span className="text-[13px] text-fg-3">
                        {s.mailboxId ? t('To {value}', { value: label(s.mailboxId) }) : t('Stays where it is')}
                        {s.reason ? ` · ${s.reason}` : ''}
                      </span>
                    </span>
                  </label>
                  {/* Each tag suggested, on until left off. */}
                  {s.tags && s.tags.length > 0 && (
                    <span className="flex flex-wrap gap-1.5 pb-2.5 pl-10 pr-3.5">
                      {s.tags.map((keyword) => {
                        const tag = tagLookup.get(keyword);
                        if (!tag) return null;
                        const on = !leftOff.get(s.emailId)?.has(keyword);
                        return (
                          <button
                            key={keyword}
                            type="button"
                            aria-pressed={on}
                            title={on ? t('Leave {name} off', { name: tag.name }) : t('Tag it {name}', { name: tag.name })}
                            onClick={() => toggleTag(s.emailId, keyword)}
                            style={on ? tagPill(tag.color) : undefined}
                            className={'flex h-6 items-center rounded-full border px-2 text-[12px] ' + (on ? 'font-medium' : 'border-line text-fg-3 line-through')}
                          >
                            {tag.name}
                          </button>
                        );
                      })}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <footer className="flex flex-none items-center gap-2 border-t border-line px-5 py-3">
        <span className="min-w-0 flex-1 text-[13px] text-fg-3">{t('Their senders, subjects and first lines, and your folders\' and tags\' names, were sent to the AI service.')}</span>
        <GhostButton type="button" onClick={() => dialog.current?.close()} className="h-9">
          {t('Cancel')}
        </GhostButton>
        <PrimaryButton type="button" disabled={chosen.size === 0 || bulk.isPending} onClick={() => void file()} className="h-9">
          {bulk.isPending ? t('Filing') : t('File {size}', { size: chosen.size })}
        </PrimaryButton>
      </footer>
    </dialog>
  );
}
