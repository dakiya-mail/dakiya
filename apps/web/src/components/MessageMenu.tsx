import type { EmailDetail } from '@dakiya/shared';
import { copyText } from '../lib/clipboard';
import { useEffect, useRef, useState, type ComponentType } from 'react';
import { fetchOriginal, rawEmailUrl, useUnsubscribe } from '../lib/api';
import { getPrefs } from '../lib/prefs';
import { printEmail } from '../lib/print';
import { CloseIcon, CodeIcon, DownloadIcon, MoreIcon, PrintIcon } from './icons';
import { ErrorNote, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

/** Closes a pop-up when the reader clicks outside it or presses Escape. */
export function useDismiss(open: boolean, close: () => void) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Taken: only the menu closes, not the message under it.
      event.preventDefault();
      close();
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);
  return container;
}

const itemClass = 'flex min-h-8 items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg max-lg:min-h-10';

/** The open message's less frequent actions: print, show its original, save it as a file. */
export function MessageMenu({ email, extra }: { email: EmailDetail | undefined; /** Further entries, such as making a rule from the message. */ extra?: { label: string; Icon: ComponentType<{ size?: number }>; onClick: () => void }[] }) {
  const [open, setOpen] = useState(false);
  const [original, setOriginal] = useState(false);
  const container = useDismiss(open, () => setOpen(false));

  return (
    <div ref={container} className="relative flex-none">
      <button
        type="button"
        aria-label={t('More actions')}
        title={t('More actions')}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={!email}
        onClick={() => setOpen((value) => !value)}
        className="flex size-[34px] items-center justify-center rounded-lg text-fg-2 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 max-lg:size-10"
      >
        <MoreIcon size={17} />
      </button>
      {open && email && (
        <div role="menu" aria-label={t('More actions')} className="absolute top-full right-0 z-20 mt-1 flex w-60 flex-col gap-px rounded-xl border border-line bg-panel p-1 shadow-menu">
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            onClick={() => {
              setOpen(false);
              printEmail(email, { allowImages: getPrefs().remoteImages === 'always' });
            }}
          >
            <PrintIcon /> {t('Print')}
          </button>
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            onClick={() => {
              setOpen(false);
              setOriginal(true);
            }}
          >
            <CodeIcon /> {t('Show original')}
          </button>
          <a role="menuitem" href={rawEmailUrl(email.id)} download className={itemClass} onClick={() => setOpen(false)}>
            <DownloadIcon /> {t('Download message (.eml)')}
          </a>
          {extra?.map(({ label, Icon, onClick }) => (
            <button
              key={label}
              type="button"
              role="menuitem"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                onClick();
              }}
            >
              <Icon /> {label}
            </button>
          ))}
        </div>
      )}
      {original && email && <OriginalViewer email={email} onClose={() => setOriginal(false)} />}
    </div>
  );
}

/** The message's source, headers and all, as the mail server holds it. */
function OriginalViewer({ email, onClose }: { email: EmailDetail; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<{ text: string; cut: boolean } | { problem: string }>();
  useEffect(() => {
    dialog.current?.showModal();
    let live = true;
    fetchOriginal(email.id).then(
      (loaded) => live && setState(loaded),
      (err: unknown) => live && setState({ problem: err instanceof Error ? err.message : t('The original could not be loaded.') }),
    );
    return () => {
      live = false;
    };
  }, [email.id]);

  return (
    <dialog
      ref={dialog}
      onClose={onClose}
      aria-label={t('Original message')}
      className="m-auto flex h-[min(760px,calc(100dvh-32px))] w-[min(960px,calc(100%-32px))] flex-col overflow-hidden rounded-2xl bg-panel-2 p-0 text-fg shadow-pop backdrop:bg-scrim"
    >
      <header className="flex flex-none items-center gap-3 border-b border-line py-3 pr-3 pl-5">
        <h2 className="min-w-0 flex-1 truncate font-semibold">{t('Original of “')}{email.subject || t('(no subject)')}”</h2>
        <a href={rawEmailUrl(email.id)} download className="flex h-8 flex-none items-center gap-2 rounded-lg px-2.5 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
          <DownloadIcon size={14} /> {t('Download')}
        </a>
        <button
          type="button"
          disabled={!state || 'problem' in state}
          onClick={() => state && 'text' in state && void copyText(state.text)}
          className="h-8 flex-none rounded-lg px-2.5 text-[13px] text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-40"
        >
          {t('Copy')}
        </button>
        <button type="button" onClick={() => dialog.current?.close()} aria-label={t('Close')} className="flex size-8 flex-none items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg">
          <CloseIcon size={14} strokeWidth={1.8} />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        {!state ? (
          <p className="p-5 text-[13px] text-fg-3">{t('Loading')}</p>
        ) : 'problem' in state ? (
          <div className="p-5">
            <ErrorNote>{state.problem}</ErrorNote>
          </div>
        ) : (
          // Shown as text only: nothing in it is ever read as a page.
          <pre className="p-5 font-mono text-[12.5px] leading-[1.55] break-all whitespace-pre-wrap select-text">
            {state.text}
            {state.cut && t('\n\n… The rest is not shown. Download the message to see all of it.')}
          </pre>
        )}
      </div>
    </dialog>
  );
}

/**
 * Unsubscribes from the mailing list a message came from, after asking once. A sender who accepts it is told
 * directly, or sent the email they ask for; one who offers only a page has it opened in a new tab.
 */
export function UnsubscribeButton({ email, onNotice }: { email: EmailDetail; onNotice: (text: string) => void }) {
  const [asking, setAsking] = useState(false);
  const unsubscribe = useUnsubscribe();
  const container = useDismiss(asking, () => setAsking(false));
  const way = email.unsubscribe;
  if (!way) return null;
  const list = email.origin.mailingList ?? email.from[0]?.address ?? 'this sender';

  function confirm() {
    setAsking(false);
    if (!way!.oneClick && !way!.mailto && way!.url) {
      window.open(way!.url, '_blank', 'noopener,noreferrer');
      return onNotice(t('The sender\'s unsubscribe page opened in a new tab.'));
    }
    unsubscribe.mutate(email.id, {
      onSuccess: ({ done }) => onNotice(done === 'email' ? t('Unsubscribe email sent to {list}. It can take a few days to stop.', { list }) : t('Unsubscribed from {list}.', { list })),
      onError: (err) => {
        // Told directly failed: the page, when there is one, is the way left.
        if (way!.url) {
          window.open(way!.url, '_blank', 'noopener,noreferrer');
          return onNotice(t('{message} The sender\'s unsubscribe page opened in a new tab instead.', { message: err.message }));
        }
        onNotice(err.message);
      },
    });
  }

  return (
    <div ref={container} className="relative flex-none">
      <button
        type="button"
        aria-expanded={asking}
        disabled={unsubscribe.isPending}
        onClick={() => setAsking((value) => !value)}
        className="h-[34px] rounded-lg px-2.5 text-[13px] whitespace-nowrap text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-50 max-lg:h-10"
      >
        {unsubscribe.isPending ? t('Unsubscribing') : t('Unsubscribe')}
      </button>
      {asking && (
        <div role="dialog" aria-label={t('Unsubscribe')} className="absolute top-full right-0 z-20 mt-1 flex w-72 flex-col gap-3 rounded-xl bg-panel-2 p-3.5 shadow-pop">
          <p className="text-fg-2">
            {t('Stop getting mail from')} <span className="font-medium break-all text-fg">{list}</span>?
          </p>
          <p className="text-[13px] text-fg-3">
            {way.oneClick
              ? t('Dakiya tells the sender for you.')
              : way.mailto
                ? t('Dakiya sends the sender the unsubscribe email they ask for, from this account.')
                : t('The sender\'s unsubscribe page opens in a new tab.')}
          </p>
          <PrimaryButton type="button" onClick={confirm} className="h-9 self-start rounded-[9px] px-4">
            {t('Unsubscribe')}
          </PrimaryButton>
        </div>
      )}
    </div>
  );
}
