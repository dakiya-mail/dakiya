import type { EmailDetail } from '@dakiya/shared';
import type { ReactNode } from 'react';
import { longTime } from '../lib/format';
import { usePopover } from '../lib/popover';
import { ChevronDownIcon } from './icons';
import { t } from '../lib/i18n';

const show = (people: { name?: string; address: string }[]) => people.map((p) => (p.name ? `${p.name} <${p.address}>` : p.address));

/**
 * The small arrow after a message's recipients. It opens the particulars of the message:
 * everyone it is from and to in full, when it was sent, and how it reached the mailbox.
 */
export function MessageDetails({ email }: { email: EmailDetail }) {
  const { open, setOpen, anchor, panel, style } = usePopover<HTMLButtonElement>(520);
  const rows: [string, ReactNode][] = (
    [
      ['from', show(email.from)],
      ['reply to', show(email.replyTo)],
      ['to', show(email.to)],
      ['cc', show(email.cc)],
      ['bcc', show(email.bcc)],
      ['date', [longTime(email.receivedAt)]],
      ['subject', [email.subject || '(no subject)']],
      ['mailing list', email.origin.mailingList ? [email.origin.mailingList] : []],
      ['mailed by', email.origin.mailedBy ? [email.origin.mailedBy] : []],
      ['signed by', email.origin.signedBy ? [email.origin.signedBy] : []],
      // Shown only when the mail provider recorded it; its silence is not taken to mean unencrypted.
      ['security', email.origin.tls === undefined ? [] : [email.origin.tls ? t('Encrypted in transit (TLS {version})', { version: email.origin.tls }) : t('Encrypted in transit (TLS)')]],
      // The receiving server's spam filter: its score, and where it starts calling mail spam, when it says.
      [
        'spam score',
        email.origin.spam
          ? [email.origin.spam.threshold !== undefined ? t('{score} (spam from {threshold}), by your mail server\'s filter', { score: email.origin.spam.score.toFixed(1), threshold: email.origin.spam.threshold.toFixed(1) }) : t('{score}, by your mail server\'s filter', { score: email.origin.spam.score.toFixed(1) })]
          : [],
      ],
    ] as [string, string[]][]
  )
    .filter(([, lines]) => lines.length > 0)
    .map(([label, lines]) => [
      label,
      lines.map((line, at) => (
        <span key={at} className="break-words">
          {line}
        </span>
      )),
    ]);

  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-label={t('Show details of this message')}
        title={t('Show details')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex size-[24px] flex-none items-center justify-center self-center rounded-md text-fg-3 hover:bg-hover hover:text-fg"
      >
        <ChevronDownIcon size={13} strokeWidth={1.8} className={open ? 'rotate-180' : ''} />
      </button>
      {open && (
        <div
          ref={panel}
          role="dialog"
          aria-label={t('Message details')}
          style={style}
          className="fixed z-40 max-h-[70vh] max-w-[calc(100vw-16px)] overflow-y-auto rounded-xl bg-panel-2 p-4 text-[13px] font-normal text-fg shadow-pop"
        >
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
            {rows.map(([label, lines]) => (
              <div key={label} className="contents">
                <dt className="text-right whitespace-nowrap text-fg-3">{label}:</dt>
                <dd className="flex min-w-0 flex-col gap-0.5 select-text">{lines}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </>
  );
}
