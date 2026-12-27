import type { Account, MailImport } from '@dakiya/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { uploadMailFile, useImportMutations, useImports } from '../lib/api';
import { dayAndTime } from '../lib/format';
import { Badge, Card, CardRow, GroupHeading, QuietButton } from './settings-ui';
import { ErrorNote, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

const select = 'h-10 min-w-0 flex-[1_1_220px] rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none focus:border-fg-3';

const STATUS: Record<MailImport['status'], string> = {
  running: t('Copying'),
  done: t('Finished'),
  failed: t('Stopped by an error'),
  cancelled: t('Cancelled'),
  interrupted: t('Interrupted by a server restart'),
};

/** Bringing in mail saved as a file: an mbox, a single message, or an Outlook data file. */
function FileImport({ accounts, running }: { accounts: Account[]; running: boolean }) {
  const client = useQueryClient();
  const [into, setInto] = useState(accounts[0]?.id ?? '');
  const [progress, setProgress] = useState<number | undefined>();
  const [error, setError] = useState<string | undefined>();
  const picker = useRef<HTMLInputElement>(null);

  async function upload(file: File) {
    setError(undefined);
    setProgress(0);
    try {
      await uploadMailFile(into, file, setProgress);
      await client.invalidateQueries({ queryKey: ['imports'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('The file could not be uploaded.'));
    } finally {
      setProgress(undefined);
    }
  }

  if (accounts.length === 0) return <p className="text-fg-3">{t('Add an email account first; imported mail is filed into one of them.')}</p>;
  return (
    <section className="flex flex-col gap-2.5">
      <GroupHeading>
        <span className="font-medium text-fg">{t('Import from a file')}</span>
      </GroupHeading>
      <Card>
        <div className="flex flex-col gap-3 p-4">
          <label className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="w-20 flex-none text-[13px] text-fg-3">{t('Into')}</span>
            <select value={into} onChange={(e) => setInto(e.target.value)} className={select}>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.address}
                </option>
              ))}
            </select>
          </label>
          <p className="text-[13px] text-fg-3">
            {t('Choose an mbox file (from Gmail\'s Takeout, Thunderbird or Apple Mail), a saved message (.eml) or an Outlook data file (.pst). Its mail is filed into a folder named Imported, then the file\'s name, keeping dates and read marks. Outlook folders keep their names; deleted items, junk and drafts are left out. Importing the same file again only brings in what is new.')}
          </p>
          {progress !== undefined && <progress value={progress} max={1} aria-label={t('Uploaded')} className="h-1.5 w-full accent-accent" />}
          {error && <ErrorNote>{error}</ErrorNote>}
          <input
            ref={picker}
            type="file"
            accept=".mbox,.mbx,.eml,.pst,message/rfc822,application/mbox"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void upload(file);
            }}
          />
          <PrimaryButton
            type="button"
            disabled={progress !== undefined || running || !into}
            onClick={() => picker.current?.click()}
            className="h-10 self-start rounded-[10px] px-4"
          >
            {progress !== undefined ? t('Uploading {percent}%', { percent: Math.round(progress * 100) }) : running ? t('An import is running') : t('Choose a file')}
          </PrimaryButton>
        </div>
      </Card>
    </section>
  );
}

/** Account › Import mail: bring in mail from a file, or copy everything in one connected account into another. */
export function ImportSettings({ accounts }: { accounts: Account[] }) {
  const imports = useImports().data ?? [];
  const { start, cancel } = useImportMutations();
  const [from, setFrom] = useState(accounts[1]?.id ?? '');
  const [to, setTo] = useState(accounts[0]?.id ?? '');
  const address = (id: string | undefined) => accounts.find((a) => a.id === id)?.address ?? t('an account that was removed');
  const running = imports.some((i) => i.status === 'running');

  return (
    <div className="flex flex-col gap-7">
      <FileImport accounts={accounts} running={running} />

      {accounts.length < 2 ? (
        <p className="text-[13px] text-fg-3">{t('To copy mail from another account instead, connect it under Email accounts too, then come back here.')}</p>
      ) : (
        <section className="flex flex-col gap-2.5">
          <GroupHeading>
            <span className="font-medium text-fg">{t('Copy mail between accounts')}</span>
          </GroupHeading>
          <Card>
            <div className="flex flex-col gap-3 p-4">
              <label className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="w-20 flex-none text-[13px] text-fg-3">{t('Copy from')}</span>
                <select value={from} onChange={(e) => setFrom(e.target.value)} className={select}>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.address}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="w-20 flex-none text-[13px] text-fg-3">{t('Into')}</span>
                <select value={to} onChange={(e) => setTo(e.target.value)} className={select}>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.address}
                    </option>
                  ))}
                </select>
              </label>
              <p className="text-[13px] text-fg-3">
                {t('Every folder except Spam, Trash and Drafts is copied into a folder named Imported, then {value}, in the other account. Read marks, flags and dates are kept. Nothing in {value} is changed or removed. A large mailbox can take hours; it carries on while this page is closed, and running it again later only copies what is new.', { value: address(from) })}
              </p>
              {start.error && <ErrorNote>{start.error.message}</ErrorNote>}
              <PrimaryButton
                type="button"
                disabled={start.isPending || running || !from || !to || from === to}
                onClick={() => start.mutate({ fromAccountId: from, toAccountId: to })}
                className="h-10 self-start rounded-[10px] px-4"
              >
                {running ? t('An import is running') : from === to ? t('Choose two different accounts') : t('Start copying')}
              </PrimaryButton>
            </div>
          </Card>
        </section>
      )}

      {imports.length > 0 && (
        <section className="flex flex-col gap-2.5">
          <GroupHeading>
            <span className="font-medium text-fg">{t('Imports so far')}</span>
          </GroupHeading>
          <Card>
            {imports.map((run) => {
              const handled = run.copied + run.skipped + run.failed;
              return (
                <CardRow key={run.id} className="items-start">
                  <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="min-w-0 truncate font-medium">
                        {run.file ? run.file.name : address(run.fromAccountId)} into {address(run.toAccountId)}
                      </span>
                      <Badge strong={run.status === 'running'}>{STATUS[run.status]}</Badge>
                    </span>
                    {run.status === 'running' && run.total > 0 && (
                      <progress value={handled} max={run.total} aria-label={t('Messages handled')} className="h-1.5 w-full accent-accent" />
                    )}
                    <span className="text-[13px] text-fg-3">
                      {run.status === 'running' && run.total === 0
                        ? t('Counting the messages.')
                        : [t('{n} copied', { n: run.copied }), run.skipped ? t('{n} already there', { n: run.skipped }) : '', run.failed ? t('{n} could not be copied', { n: run.failed }) : ''].filter(Boolean).join(', ') + t(', of {total}.', { total: run.total })}{' '}
                      {t('Started')} {dayAndTime(new Date(run.startedAt))}.
                    </span>
                    {run.error && <span className="text-[13px] text-fg-2">{run.error}</span>}
                  </div>
                  {run.status === 'running' && (
                    <QuietButton disabled={cancel.isPending} onClick={() => cancel.mutate(run.id)}>
                      {t('Cancel')}
                    </QuietButton>
                  )}
                </CardRow>
              );
            })}
          </Card>
          {cancel.error && <ErrorNote>{cancel.error.message}</ErrorNote>}
        </section>
      )}
    </div>
  );
}
