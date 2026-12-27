import type { SenderListKind } from '@dakiya/shared';
import { useState, type FormEvent } from 'react';
import { useSenderMutations, useSenders } from '../lib/api';
import { useConfirm } from './ConfirmDialog';
import { CloseIcon } from './icons';
import { Card, CardRow, GroupHeading, RowIconButton } from './settings-ui';
import { ErrorNote, PrimaryButton } from './ui';
import { t, tn } from '../lib/i18n';

const input = 'h-10 min-w-0 flex-[1_1_220px] rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';

const LISTS: { kind: SenderListKind; title: string; note: string; empty: string; add: string }[] = [
  {
    kind: 'blocked',
    title: t('Blocked senders'),
    note: t('New mail from these goes straight to Spam, or to Trash for those blocked while in Spam. It gets no automatic reply, no rule and no notification.'),
    empty: t('Nobody is blocked.'),
    add: t('Block'),
  },
  {
    kind: 'safe',
    title: t('Safe senders'),
    note: t('Mail from these is never blocked, and if your mail server files it as spam it is brought back to the inbox.'),
    empty: t('No safe senders yet.'),
    add: t('Add'),
  },
];

function SenderList({ kind, title, note, empty, add }: (typeof LISTS)[number]) {
  const senders = useSenders();
  const { put, remove } = useSenderMutations();
  const [value, setValue] = useState('');
  const entries = (senders.data ?? []).filter((s) => s.kind === kind);
  const confirm = useConfirm();
  const error = put.error ?? remove.error;

  function submit(event: FormEvent) {
    event.preventDefault();
    const entry = value.trim();
    if (!entry) return;
    const who = entry.includes('@') && !entry.startsWith('@') ? entry : t('everyone at {domain}', { domain: entry.replace(/^@/, '') });
    confirm.ask(
      kind === 'blocked'
        ? { title: t('Block {who}?', { who }), detail: t('Their new mail goes straight to Spam.'), yes: t('Block'), onYes: () => put.mutate({ kind, value }, { onSuccess: () => setValue('') }) }
        : { title: t('Trust {who}?', { who }), detail: t('Their mail is never blocked, and is brought back to the inbox if your mail server files it as spam.'), yes: t('Trust'), onYes: () => put.mutate({ kind, value }, { onSuccess: () => setValue('') }) },
    );
  }

  return (
    <section className="flex flex-col gap-2.5">
      {confirm.dialog}
      <GroupHeading
        aside={
          <span className="flex-none text-xs text-fg-3">
            {tn(entries.length, '{n} entry', '{n} entries')}
          </span>
        }
      >
        <span className="font-medium text-fg">{title}</span>
      </GroupHeading>
      <p className="px-1 text-[13px] text-fg-3">{note}</p>
      <Card>
        {entries.length === 0 && !senders.isPending && <CardRow className="text-[13px] text-fg-3">{empty}</CardRow>}
        {entries.map((entry) => (
          <CardRow key={entry.value} className="py-1.5">
            <span className="min-w-0 flex-1 truncate">{entry.value.startsWith('@') ? t('Everyone at {value}', { value: entry.value.slice(1) }) : entry.value}</span>
            {entry.trash && <span className="flex-none text-xs text-fg-3">{t('to Trash')}</span>}
            <RowIconButton label={t('Remove {value}', { value: entry.value })} Icon={CloseIcon} disabled={remove.isPending} onClick={() => remove.mutate(entry.value)} />
          </CardRow>
        ))}
        <form onSubmit={submit} className="flex flex-wrap items-center gap-2 p-2.5">
          <input
            aria-label={t('Address or domain to add to {value}', { value: title.toLowerCase() })}
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              put.reset();
            }}
            placeholder={t('name@example.com, or example.com for everyone there')}
            autoCapitalize="off"
            spellCheck={false}
            className={input}
          />
          <PrimaryButton type="submit" disabled={put.isPending || !value.trim()} className="h-10 rounded-[10px] px-4">
            {add}
          </PrimaryButton>
        </form>
      </Card>
      {error && <ErrorNote>{error.message}</ErrorNote>}
    </section>
  );
}

/** Mail › Blocked and safe senders. */
export function SenderSettings() {
  return (
    <div className="flex flex-col gap-7">
      {LISTS.map((list) => (
        <SenderList key={list.kind} {...list} />
      ))}
      <p className="px-1 text-[13px] text-fg-3">
        {t('Both lists cover every account. A sender can be on one list only; when a safe address belongs to a blocked domain, the safe address wins. They act on mail as it arrives, so mail already in your folders stays where it is.')}
      </p>
    </div>
  );
}
