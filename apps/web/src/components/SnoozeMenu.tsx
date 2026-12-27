import { useEffect, useId, useRef, useState } from 'react';
import { dayAndTime, snoozeChoices } from '../lib/format';
import { ClockIcon } from './icons';
import { PrimaryButton } from './ui';
import { TypedWhen } from './TypedWhen';
import { t } from '../lib/i18n';

interface Props {
  disabled?: boolean;
  /** Called with the time the messages should come back. */
  onSnooze: (until: Date) => void;
}

/** A toolbar button that opens the choice of when a snoozed message should return. */
export function SnoozeMenu({ disabled, onSnooze }: Props) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState('');
  const container = useRef<HTMLDivElement>(null);
  const customId = useId();
  const customWhen = custom ? new Date(custom) : undefined;
  const customOk = customWhen !== undefined && customWhen.getTime() > Date.now();

  // Close when the reader clicks elsewhere or presses Escape.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Taken: only the menu closes, not the message under it.
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  function choose(until: Date) {
    setOpen(false);
    onSnooze(until);
  }

  return (
    <div ref={container} className="relative flex-none">
      <button
        type="button"
        aria-label={t('Snooze')}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t('Snooze: hide until later (B)')}
        data-shortcut="snooze"
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        className="flex size-[34px] items-center justify-center rounded-lg text-fg-2 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 max-lg:size-10"
      >
        <ClockIcon size={17} />
      </button>
      {open && (
        <div role="menu" aria-label={t('Snooze until')} className="absolute top-full left-0 z-20 mt-1 flex w-72 max-w-[calc(100vw-32px)] flex-col gap-px rounded-xl border border-line bg-panel p-1 shadow-menu max-sm:right-0 max-sm:left-auto">
          {snoozeChoices().map(({ label, when }) => (
            <button
              key={label}
              type="button"
              role="menuitem"
              onClick={() => choose(when)}
              className="flex min-h-8 items-center justify-between gap-3 rounded-md px-2.5 text-left text-[13px] hover:bg-hover max-lg:min-h-10"
            >
              <span>{label}</span>
              <span className="flex-none text-xs text-fg-3">{dayAndTime(when)}</span>
            </button>
          ))}
          <div className="mt-1 border-t border-line px-2.5 pt-2.5">
            <TypedWhen label={t('Or type when')} action={t('Snooze')} onChoose={choose} />
          </div>
          <div className="mt-1 flex flex-col gap-2 px-2.5 pt-1.5 pb-1.5">
            <label htmlFor={customId} className="text-[13px] text-fg-3">
              {t('Or pick a date and time')}
            </label>
            <div className="flex items-center gap-2">
              <input
                id={customId}
                type="datetime-local"
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
                className="h-9 min-w-0 flex-1 rounded-lg border border-line-strong bg-transparent px-2 text-fg outline-none focus:border-fg-3"
              />
              <PrimaryButton type="button" disabled={!customOk} onClick={() => customWhen && choose(customWhen)} className="h-9 rounded-[9px] px-3">
                {t('Snooze')}
              </PrimaryButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
