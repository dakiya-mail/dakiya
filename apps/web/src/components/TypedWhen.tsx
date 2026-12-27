import { useId, useState } from 'react';
import { dayAndTime } from '../lib/format';
import { getPrefs } from '../lib/prefs';
import { parseWhen } from '../lib/when';
import { PrimaryButton } from './ui';
import { formatLocale, language, t } from '../lib/i18n';

/** Whether dates written with numbers put the day first (12/10 is 12 October), as the reader's date setting or language does. */
function dayFirst(): boolean {
  const { dateFormat } = getPrefs();
  if (dateFormat === 'mdy') return false;
  if (dateFormat === 'dmy' || dateFormat === 'iso') return true;
  return new Intl.DateTimeFormat(formatLocale(), { day: 'numeric', month: 'numeric' }).formatToParts(new Date(2026, 9, 12))[0]?.type !== 'month';
}

/**
 * A box to type a time in words, "tomorrow 9am" or "friday 14:30", saying what it understood before it is used.
 * Enter uses it, as the button does. Words of the app's language are read as well as English.
 */
export function TypedWhen({ label, action, onChoose }: { label: string; action: string; onChoose: (when: Date) => void }) {
  const id = useId();
  const [text, setText] = useState('');
  const when = text.trim() ? parseWhen(text, new Date(), dayFirst(), language()) : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[13px] text-fg-3">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <input
          id={id}
          value={text}
          placeholder={t('tomorrow 9am, friday 14:30, in 2 hours')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            // Enter here chooses the time; it must not send a message or submit anything around it.
            e.preventDefault();
            e.stopPropagation();
            if (when) onChoose(when);
          }}
          className="h-9 min-w-0 flex-1 rounded-lg border border-line-strong bg-transparent px-2 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
        />
        <PrimaryButton type="button" disabled={!when} onClick={() => when && onChoose(when)} className="h-9 rounded-[9px] px-3">
          {action}
        </PrimaryButton>
      </div>
      {text.trim() && (
        <span role="status" className="text-xs text-fg-3">
          {when ? dayAndTime(when) : t('Not a time Dakiya understands yet, or it has passed.')}
        </span>
      )}
    </div>
  );
}
