import { useEffect, useRef, useState, type ReactNode } from 'react';
import { LANGUAGES, languageLabel, readerLanguage, useAi, useSummary, useTranslate } from '../lib/ai';
import { SparkleIcon, TranslateIcon } from './icons';
import { t } from '../lib/i18n';

/** AI help with the open message, behind the sparkle: its conversation summarised, or it translated. */
function AiMenu({ busy, onSummarise, onTranslate }: { busy: boolean; onSummarise: () => void; onTranslate: () => void }) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  // Closes when the reader clicks elsewhere or presses Escape.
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
  const item = 'flex min-h-8 items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg max-lg:min-h-10';
  return (
    <div ref={container} className="relative flex-none">
      <button
        type="button"
        aria-label={t('AI help')}
        title={t('AI help')}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((value) => !value)}
        className="flex size-[34px] items-center justify-center rounded-lg text-fg-2 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 max-lg:size-10"
      >
        <SparkleIcon size={17} />
      </button>
      {open && (
        <div role="menu" aria-label={t('AI help')} className="absolute top-full right-0 z-20 mt-1 flex w-48 flex-col gap-px rounded-xl border border-line bg-panel p-1 shadow-menu">
          <button type="button" role="menuitem" className={item} onClick={() => { setOpen(false); onSummarise(); }}>
            <SparkleIcon size={15} />
            {t('Summarise')}
          </button>
          <button type="button" role="menuitem" className={item} onClick={() => { setOpen(false); onTranslate(); }}>
            <TranslateIcon size={15} />
            {t('Translate')}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * AI help with the open message: the sparkle's menu, for the message's header (nothing when AI help is off), and the
 * summary and translation asked for, for above its text. Each belongs to the message it was asked for.
 */
export function useMessageAi(emailId: string | undefined): { menu: ReactNode; panels: ReactNode } {
  const ai = useAi();
  const summary = useSummary();
  const summaryShown = emailId !== undefined && summary.variables?.emailId === emailId && (summary.isPending || summary.data || summary.error);
  // Into the reader's language unless they choose another.
  const translation = useTranslate();
  const translationShown = emailId !== undefined && translation.variables?.emailId === emailId && (translation.isPending || translation.data || translation.error);
  const into = translation.variables?.language ?? readerLanguage();

  const menu =
    ai.on && emailId ? (
      <AiMenu
        busy={summary.isPending || translation.isPending}
        onSummarise={() => summary.mutate({ emailId, language: readerLanguage() })}
        onTranslate={() => translation.mutate({ emailId, language: into })}
      />
    ) : null;

  const panels = (
    <>
      {summaryShown && (
        <section aria-label={t('Summary')} className="flex flex-col gap-1.5 rounded-[10px] border border-line-strong px-3.5 py-3 text-[14px]">
          <span className="flex items-center gap-1.5 text-[13px] text-fg-3">
            <SparkleIcon size={13} />
            {summary.isPending ? t('Summarising') : t('Summary by AI. Check it against the message.')}
            {!summary.isPending && (
              <button type="button" onClick={() => summary.reset()} className="ml-auto rounded-md px-1.5 text-fg-3 hover:bg-hover hover:text-fg">
                {t('Close')}
              </button>
            )}
          </span>
          {summary.error && <span className="text-fg-2">{summary.error.message}</span>}
          {summary.data && <p className="whitespace-pre-wrap text-fg">{summary.data.summary}</p>}
        </section>
      )}
      {emailId && translationShown && (
        <section aria-label={t('Translation')} className="flex flex-col gap-1.5 rounded-[10px] border border-line-strong px-3.5 py-3 text-[14px]">
          <span className="flex flex-wrap items-center gap-1.5 text-[13px] text-fg-3">
            <TranslateIcon size={13} />
            {translation.isPending
              ? t('Translating into {into}', { into })
              : translation.data && !translation.data.same
                ? translation.data.from ? t('Translated from {language} by AI. Check it against the original.', { language: translation.data.from }) : t('Translated by AI. Check it against the original.')
                : t('Translation by AI')}
            <span className="ml-auto flex items-center gap-1">
              <select
                aria-label={t('Translate into')}
                value={into}
                disabled={translation.isPending}
                onChange={(e) => translation.mutate({ emailId, language: e.target.value })}
                className="h-7 rounded-md border border-line-strong bg-panel-2 px-1.5 text-[13px] text-fg-2 outline-none focus:border-fg-3"
              >
                {[...new Set([readerLanguage(), into, ...LANGUAGES])].map((l) => (
                  <option key={l} value={l}>
                    {languageLabel(l)}
                  </option>
                ))}
              </select>
              {!translation.isPending && (
                <button type="button" onClick={() => translation.reset()} className="rounded-md px-1.5 text-fg-3 hover:bg-hover hover:text-fg">
                  {t('Close')}
                </button>
              )}
            </span>
          </span>
          {translation.error && <span className="text-fg-2">{translation.error.message}</span>}
          {translation.data?.same && <p className="text-fg-2">{t('It is already in {into}. Choose another language to translate it into.', { into })}</p>}
          {translation.data?.subject && <p className="font-medium text-fg">{translation.data.subject}</p>}
          {translation.data?.text && <p className="whitespace-pre-wrap text-fg">{translation.data.text}</p>}
        </section>
      )}
    </>
  );
  return { menu, panels };
}
