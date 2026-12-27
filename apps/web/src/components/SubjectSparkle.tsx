import { useState } from 'react';
import { useSubject } from '../lib/ai';
import { SparkleIcon } from './icons';
import { t } from '../lib/i18n';

/**
 * The subject line's own AI: a subject written from the message, or the one typed made better, keeping what it means.
 * It goes straight into the subject; Undo beside it puts back the one before, for as long as the subject is still AI's.
 * Rewriting the message never touches the subject: this is the only way AI changes one already written.
 */
export function SubjectSparkle({ subject, onSubject, bodyText, disabled }: {
  subject: string;
  onSubject: (subject: string) => void;
  /** What has been written in the message, read when the sparkle is pressed. */
  bodyText: () => string;
  disabled?: boolean;
}) {
  const ask = useSubject();
  // What AI wrote, and what was there before it: Undo is offered while AI's subject is still the one in place.
  const [written, setWritten] = useState<{ subject: string; before: string }>();
  const [problem, setProblem] = useState<string>();
  const typed = subject.trim();
  const label = typed ? t('Improve the subject with AI, from the message') : t('Write a subject with AI, from the message');

  function write() {
    const text = bodyText().trim();
    if (!text) return setProblem(t('Write the message first: the subject is made from it.'));
    setProblem(undefined);
    ask.mutate({ text, ...(typed ? { subject: typed } : {}) }, { onSuccess: ({ subject: made }) => (setWritten({ subject: made, before: subject }), onSubject(made)) });
  }

  const note = problem ?? ask.error?.message;
  return (
    <span className="flex flex-none items-center gap-1">
      {note && !ask.isPending && <span className="max-w-48 truncate text-[12px] text-fg-3" title={note}>{note}</span>}
      {written && written.subject === subject && !ask.isPending && (
        <button type="button" onClick={() => (onSubject(written.before), setWritten(undefined))} className="h-8 rounded-md px-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
          {t('Undo')}
        </button>
      )}
      <button
        type="button"
        aria-label={label}
        title={label}
        disabled={ask.isPending || disabled}
        onClick={write}
        className="flex h-8 items-center gap-1.5 rounded-md px-1.5 text-fg-3 hover:bg-hover hover:text-fg disabled:opacity-50"
      >
        <SparkleIcon size={14} />
        {ask.isPending && <span className="text-[13px]">{t('Writing')}</span>}
      </button>
    </span>
  );
}
