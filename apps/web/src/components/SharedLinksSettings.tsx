import { useState } from 'react';
import { copyText } from '../lib/clipboard';
import { useLinkMutations, useLinks } from '../lib/api';
import { formatSize } from '../lib/compose';
import { CopyIcon, TrashIcon } from './icons';
import { Badge, Card, CardRow, GroupHeading, RowIconButton } from './settings-ui';
import { ErrorNote } from './ui';
import { formatLocale, t } from '../lib/i18n';

const day = (iso: string) => new Date(iso).toLocaleDateString(formatLocale(), { day: 'numeric', month: 'short', year: 'numeric' });

/** Mail › Links: files sent as links and protected messages that can still be reached, each with a way to take it back. */
export function SharedLinksSettings() {
  const links = useLinks();
  const { removeFile, removeMessage } = useLinkMutations();
  const [copied, setCopied] = useState<string>();
  const error = links.error ?? removeFile.error ?? removeMessage.error;
  if (links.isPending) return <p className="text-fg-3">{t('Loading.')}</p>;
  const { settings, files = [], messages = [] } = links.data ?? {};

  async function copy(id: string, url: string) {
    try {
      await copyText(url);
      setCopied(id);
    } catch {
      // Without clipboard access (a plain-HTTP page), the link is shown to copy by hand.
      window.prompt(t('Copy the link'), url);
    }
  }

  return (
    <div className="flex flex-col gap-7">
      {error && <ErrorNote>{error.message}</ErrorNote>}
      <section className="flex flex-col gap-2.5">
        <GroupHeading aside={<span className="text-xs text-fg-3">{files.length}</span>}>{t('Files sent as links')}</GroupHeading>
        <Card>
          {!settings?.files && <CardRow className="text-[13px] text-fg-3">{t('This server is not set up to keep files for links. Whoever runs it sets LINK_FILES_DIR and PUBLIC_URL.')}</CardRow>}
          {settings?.files && files.length === 0 && (
            <CardRow className="text-[13px] text-fg-3">{t('None at the moment. In a new message, choose More sending options, then Send a file as a link; files too large to attach are offered as links too.')}</CardRow>
          )}
          {files.map((file) => (
            <CardRow key={file.id}>
              <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
                <span className="truncate font-medium">{file.filename}</span>
                <span className="text-[13px] text-fg-3">
                  {formatSize(file.size)} · {file.downloads === 1 ? t('downloaded once') : t('downloaded {downloads} times', { downloads: file.downloads })} {t('· until {value}', { value: day(file.expiresAt) })}
                </span>
              </div>
              {copied === file.id && <Badge>{t('Link copied')}</Badge>}
              <RowIconButton label={t('Copy the link to {filename}', { filename: file.filename })} Icon={CopyIcon} onClick={() => void copy(file.id, file.url)} />
              <RowIconButton label={t('Take {filename} away now', { filename: file.filename })} Icon={TrashIcon} disabled={removeFile.isPending} onClick={() => removeFile.mutate(file.id)} />
            </CardRow>
          ))}
        </Card>
      </section>

      <section className="flex flex-col gap-2.5">
        <GroupHeading aside={<span className="text-xs text-fg-3">{messages.length}</span>}>{t('Protected messages')}</GroupHeading>
        <Card>
          {!settings?.protect && <CardRow className="text-[13px] text-fg-3">{t('Not available: this server does not know its own web address (PUBLIC_URL).')}</CardRow>}
          {settings?.protect && messages.length === 0 && (
            <CardRow className="text-[13px] text-fg-3">{t('None at the moment. In a new message, choose More sending options, then Protect this message.')}</CardRow>
          )}
          {messages.map((message) => (
            <CardRow key={message.id}>
              <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium">{message.subject || t('(no subject)')}</span>
                  {message.hasPassword && <Badge>{t('Password')}</Badge>}
                </span>
                <span className="truncate text-[13px] text-fg-3">
                  {t('To {to} ·', { to: message.to })} {message.opened === 0 ? t('not opened yet') : message.opened === 1 ? t('opened once') : t('opened {opened} times', { opened: message.opened })} {t('· until {value}', { value: day(message.expiresAt) })}
                </span>
              </div>
              <RowIconButton label={t('Withdraw "{subject}" now', { subject: message.subject })} Icon={TrashIcon} disabled={removeMessage.isPending} onClick={() => removeMessage.mutate(message.id)} />
            </CardRow>
          ))}
        </Card>
        <p className="px-1 text-[13px] text-fg-3">{t('Withdrawn or expired, the link stops working and the text is deleted. What a recipient copied while they had it is beyond reach.')}</p>
      </section>
    </div>
  );
}
