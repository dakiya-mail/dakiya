import type { AiAnswer } from '@dakiya/shared';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useAsk } from '../lib/ai';
import { shortTime } from '../lib/format';
import { CloseIcon, SparkleIcon } from './icons';
import { ErrorNote, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

/** The answer's text with each citation, [2], turned into a link to the message it names. */
function withCitations(answer: AiAnswer, onOpen: (id: string) => void): ReactNode[] {
  return answer.answer.split(/(\[\d+\])/g).map((part, at) => {
    const n = /^\[(\d+)\]$/.exec(part)?.[1];
    const source = n ? answer.sources[Number(n) - 1] : undefined;
    if (!source) return part;
    return (
      <button key={at} type="button" onClick={() => onOpen(source.id)} title={source.subject} className="rounded px-0.5 font-medium text-accent-fg underline-offset-2 hover:underline">
        {part}
      </button>
    );
  });
}

/**
 * A question about the reader's own mail, answered by AI from the messages a search for its words finds. The answer
 * cites the messages, and each opens. What the service says is checked against them by the reader, not trusted.
 */
export function AskInbox({ start, onOpen, onClose }: { start: string; onOpen: (emailId: string) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [question, setQuestion] = useState(start);
  const ask = useAsk();
  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (question.trim().length >= 3) ask.mutate({ question: question.trim() });
  }

  return (
    <dialog
      ref={dialog}
      onClose={onClose}
      aria-labelledby="ask-title"
      className="m-auto flex max-h-[min(720px,calc(100dvh-32px))] w-[min(640px,calc(100%-32px))] flex-col overflow-hidden rounded-2xl bg-panel-2 p-0 text-fg shadow-pop backdrop:bg-scrim"
    >
      <header className="flex flex-none items-center gap-3 border-b border-line py-3 pr-3 pl-5">
        <SparkleIcon size={16} className="text-accent-fg" />
        <h2 id="ask-title" className="min-w-0 flex-1 font-semibold">
          {t('Ask your inbox')}
        </h2>
        <button type="button" onClick={() => dialog.current?.close()} aria-label={t('Close')} className="flex size-8 items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg">
          <CloseIcon size={14} strokeWidth={1.8} />
        </button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
        <form onSubmit={submit} className="flex flex-wrap gap-2">
          <input
            autoFocus
            aria-label={t('Your question')}
            placeholder={t('When does my flight to Lisbon leave?')}
            value={question}
            maxLength={500}
            onChange={(e) => setQuestion(e.target.value)}
            className="h-10 min-w-0 flex-[1_1_260px] rounded-[10px] border border-line-strong bg-transparent px-3 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
          />
          <PrimaryButton type="submit" disabled={ask.isPending || question.trim().length < 3} className="h-10">
            {ask.isPending ? t('Looking') : t('Ask')}
          </PrimaryButton>
        </form>
        <p className="text-[13px] text-fg-3">
          {t('Its words are searched for in your mail, and the best few messages are sent to the AI service to answer from. Check the answer against the messages it cites.')}
        </p>
        {ask.error && <ErrorNote>{ask.error.message}</ErrorNote>}
        {ask.data && (
          <section aria-label={t('Answer')} aria-live="polite" className="flex flex-col gap-3">
            <p className="whitespace-pre-wrap rounded-[10px] border border-line-strong px-3.5 py-3">{withCitations(ask.data, onOpen)}</p>
            {ask.data.sources.length > 0 && (
              <ol className="flex flex-col gap-px">
                {ask.data.sources.map((source, n) => (
                  <li key={source.id}>
                    <button type="button" onClick={() => onOpen(source.id)} className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-hover">
                      <span className="w-6 flex-none text-fg-3">[{n + 1}]</span>
                      <span className="w-[140px] flex-none truncate text-fg-2">{source.from}</span>
                      <span className="min-w-0 flex-1 truncate">{source.subject || t('(no subject)')}</span>
                      <span className="flex-none text-xs text-fg-3">{shortTime(source.receivedAt)}</span>
                    </button>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
      </div>
    </dialog>
  );
}
