import { useEffect, useRef } from 'react';
import { SHORTCUT_GROUPS } from '../lib/shortcuts';
import { CloseIcon } from './icons';
import { t } from '../lib/i18n';

function Key({ children }: { children: string }) {
  return <kbd className="flex h-6 min-w-6 items-center justify-center rounded-md border border-line-strong bg-panel px-1.5 font-mono text-[11px] text-fg-2">{children}</kbd>;
}

/** Every shortcut, grouped by where it applies. Shown in the help window and in settings. */
export function ShortcutList() {
  return (
    <div className="grid gap-x-8 gap-y-6" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
      {SHORTCUT_GROUPS.map((group) => (
        <section key={group.title} className="flex flex-col gap-2">
          <h4 className="text-[13px] text-fg-3">{group.title}</h4>
          <dl className="flex flex-col gap-1.5">
            {group.items.map((item) => (
              <div key={item.does} className="flex items-center gap-3">
                <dt className="flex w-[84px] flex-none items-center gap-1">
                  {item.keys.map((key, index) => (
                    <span key={key} className="flex items-center gap-1">
                      {/* "Shift I" is held together; "G I" is one key, then the other. */}
                      {index > 0 && <span className="text-[11px] text-fg-3">{item.keys[0] === 'Shift' ? '+' : t('then')}</span>}
                      <Key>{key}</Key>
                    </span>
                  ))}
                </dt>
                <dd className="min-w-0 text-fg-2">{item.does}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  );
}

/** The help window opened with "?". */
export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-labelledby="shortcuts-title"
      className="m-auto max-h-[calc(100dvh-32px)] w-[min(760px,calc(100%-32px))] overflow-y-auto rounded-2xl bg-panel-2 p-0 text-fg shadow-pop backdrop:bg-scrim"
    >
      <div className="flex flex-col gap-6 p-7 max-sm:p-5">
        <div className="flex items-start gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <h2 id="shortcuts-title" className="text-[20px] leading-tight font-semibold tracking-[-0.03em]">
              {t('Keyboard shortcuts')}
            </h2>
            <p className="text-fg-3">{t('They work whenever you are not typing in a box. Turn them off in Settings, under General.')}</p>
          </div>
          <button type="button" onClick={onClose} aria-label={t('Close')} className="flex size-8 flex-none items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg">
            <CloseIcon size={14} strokeWidth={1.8} />
          </button>
        </div>
        <ShortcutList />
      </div>
    </dialog>
  );
}
