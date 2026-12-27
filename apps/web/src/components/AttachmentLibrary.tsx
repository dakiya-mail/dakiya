import { ATTACHMENT_KINDS, attachmentKind, type Account, type AttachmentKind, type EmailSummary } from '@dakiya/shared';
import { useEffect, useMemo, useState } from 'react';
import { useAttachmentLibrary } from '../lib/api';
import { senderName, shortTime } from '../lib/format';
import { OpenIcon, PaperclipIcon, SearchIcon } from './icons';
import { AccountMark, GhostButton } from './ui';
import { t } from '../lib/i18n';

interface Props {
  accounts: Account[];
  /** The account being shown alone, if one is. */
  accountId: string | undefined;
  /** Opens one attachment of a message: the one at this place among its names. */
  onOpenFile: (email: EmailSummary, at: number) => void;
  onOpenMessage: (email: EmailSummary) => void;
}

/**
 * Every file attached to mail, one row per file, newest first: from every folder but Trash, Spam and Drafts.
 * Narrowed by part of a name, or by kind of file. Mail that has not been loaded into Dakiya is not listed.
 */
export function AttachmentLibrary({ accounts, accountId, onOpenFile, onOpenMessage }: Props) {
  const [typed, setTyped] = useState('');
  const [file, setFile] = useState('');
  const [kind, setKind] = useState<AttachmentKind>();
  // Look up a name as it is typed, but not on every keystroke.
  useEffect(() => {
    const timer = setTimeout(() => setFile(typed.trim()), 250);
    return () => clearTimeout(timer);
  }, [typed]);
  const query = useAttachmentLibrary(accountId, file, kind);
  const accountById = new Map(accounts.map((a) => [a.id, a]));

  // One row per file. A message's names are narrowed the same way the server narrowed its messages.
  const files = useMemo(() => {
    const wanted = (name: string) => (!file || name.toLowerCase().includes(file.toLowerCase())) && (!kind || attachmentKind(name) === kind);
    return (query.data?.pages.flatMap((p) => p.emails) ?? []).flatMap((email) =>
      email.attachmentNames.flatMap((name, at) => (wanted(name) ? [{ email, name, at }] : [])),
    );
  }, [query.data, file, kind]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-none flex-wrap items-center gap-2 px-4 pb-3">
        <label className="flex h-9 min-w-0 flex-[1_1_220px] items-center gap-2 rounded-[10px] border border-line px-3 text-fg-3 focus-within:border-fg-3">
          <SearchIcon size={14} className="flex-none" />
          <input
            type="search"
            aria-label={t('Find a file by name')}
            placeholder={t('Find a file by name')}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className="h-full min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-fg-3"
          />
        </label>
        <div role="group" aria-label={t('Kind of file')} className="flex flex-wrap gap-1">
          {([undefined, ...(Object.keys(ATTACHMENT_KINDS) as AttachmentKind[])] as const).map((k) => (
            <button
              key={k ?? 'all'}
              type="button"
              aria-pressed={kind === k}
              onClick={() => setKind(k)}
              className={'h-8 rounded-lg px-2.5 text-[13px] whitespace-nowrap ' + (kind === k ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
            >
              {k ? ATTACHMENT_KINDS[k].label : t('All files')}
            </button>
          ))}
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto pb-3">
        {query.isPending ? (
          <p className="px-6 py-10 text-center text-fg-3">{t('Looking through your mail.')}</p>
        ) : query.isError ? (
          <p role="alert" className="px-6 py-10 text-center text-fg-2">{query.error.message}</p>
        ) : files.length === 0 ? (
          <p className="px-6 py-10 text-center text-fg-3">{file || kind ? t('No files like that in the mail loaded so far.') : t('No attachments in the mail loaded so far.')}</p>
        ) : (
          <ul aria-label={t('Attachments')} className="flex flex-col gap-px">
            {files.map(({ email, name, at }) => {
              const account = accountById.get(email.accountId);
              return (
                <li key={`${email.id}:${at}`} className="mx-2 flex items-center gap-1 rounded-[10px] hover:bg-hover">
                  <button type="button" onClick={() => onOpenFile(email, at)} title={t('Open {name}', { name })} className="flex min-w-0 flex-1 items-center gap-3 py-2.5 pr-2 pl-3.5 text-left">
                    <span className="flex size-9 flex-none items-center justify-center rounded-lg border border-line-strong text-[10px] font-semibold tracking-wide text-fg-3 uppercase">
                      {/\.([a-z0-9]{1,4})$/i.exec(name)?.[1] ?? <PaperclipIcon size={14} />}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-fg">{name}</span>
                      <span className="truncate text-[13px] text-fg-3">
                        {senderName(email.from)} · {email.subject || t('(no subject)')}
                      </span>
                    </span>
                    {account && <AccountMark color={account.color} title={account.address} />}
                    <span className="min-w-[60px] flex-none text-right text-xs whitespace-nowrap text-fg-3">{shortTime(email.receivedAt)}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t('Open the message with {name}', { name })}
                    title={t('Open the message')}
                    onClick={() => onOpenMessage(email)}
                    className="mr-1.5 flex size-9 flex-none items-center justify-center rounded-lg text-fg-3 hover:bg-selected hover:text-fg"
                  >
                    <OpenIcon size={15} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {query.hasNextPage && (
          <GhostButton type="button" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage} className="mx-2 mt-2">
            {query.isFetchingNextPage ? t('Loading') : t('Load older files')}
          </GhostButton>
        )}
      </div>
    </div>
  );
}
