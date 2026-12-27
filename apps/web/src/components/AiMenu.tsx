import type { AiRewrite } from '@dakiya/shared';
import { useState } from 'react';
import { useRewrite } from '../lib/ai';
import { textToHtml } from '../lib/compose';
import { SparkleIcon } from './icons';
import type { EditorHandle } from './RichEditor';
import { t } from '../lib/i18n';

const REWRITES: { how: AiRewrite; label: string }[] = [
  { how: 'shorter', label: t('Shorter') },
  { how: 'longer', label: t('Longer') },
  { how: 'formal', label: t('More formal') },
  { how: 'friendly', label: t('Friendlier') },
  { how: 'proofread', label: t('Fix spelling and grammar') },
];

const field = 'h-8 min-w-0 flex-1 rounded-md border border-line-strong bg-transparent px-2.5 text-[13px] text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';
const item = 'flex min-h-8 items-center rounded-md px-2.5 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-50 max-lg:min-h-10';

/**
 * Rewriting what has been written, from the AI service the server is set up with: shorter, more formal, corrected, or
 * as the person says. What comes back replaces the text, and can be undone. Writing from nothing is Help me write.
 */
export function AiMenu({ editor, disabled }: { editor: React.RefObject<EditorHandle | undefined>; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [change, setChange] = useState('');
  const [before, setBefore] = useState<string>();
  const rewrite = useRewrite();
  const busy = rewrite.isPending;
  const error = rewrite.error;

  /** Puts the answer in place of what was written, keeping that to undo. */
  function apply(text: string) {
    const handle = editor.current;
    if (!handle) return;
    setBefore(textToHtml(handle.bodyText()));
    handle.setBody(textToHtml(text));
    setOpen(false);
  }

  function rewriteWith(how: AiRewrite | undefined) {
    const text = editor.current?.bodyText() ?? '';
    if (!text) return;
    // The text only: the subject has a sparkle of its own.
    rewrite.mutate({ text, ...(how ? { how } : { instructions: change.trim() }) }, { onSuccess: ({ text: next }) => apply(next) });
  }

  return (
    <div className="relative flex items-center">
      <button
        type="button"
        aria-label={t('Rewrite with AI')}
        title={t('Rewrite with AI: shorter, more formal, corrected…')}
        aria-expanded={open}
        disabled={disabled || busy}
        onClick={() => setOpen(!open)}
        className="flex h-9 items-center gap-1.5 rounded-[9px] px-2 text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
      >
        <SparkleIcon />
        {busy && <span className="pr-1 text-[13px]">{t('Writing')}</span>}
      </button>
      {before !== undefined && !busy && (
        <button
          type="button"
          onClick={() => {
            editor.current?.setBody(before);
            setBefore(undefined);
          }}
          className="h-9 rounded-[9px] px-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg"
        >
          {t('Undo')}
        </button>
      )}
      {error && !open && <span className="max-w-60 truncate px-1 text-[12px] text-fg-3" title={error.message}>{error.message}</span>}
      {open && (
        <div role="dialog" aria-label={t('Rewrite with AI')} className="absolute bottom-full left-0 z-20 mb-1.5 flex w-72 flex-col gap-px rounded-xl border border-line bg-panel p-1.5 shadow-menu">
          <span className="px-2.5 pt-1 pb-1 text-[12px] text-fg-3">{t('Rewrite what you wrote')}</span>
          {REWRITES.map((r) => (
            <button key={r.how} type="button" disabled={busy} onClick={() => rewriteWith(r.how)} className={item}>
              {r.label}
            </button>
          ))}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (change.trim()) rewriteWith(undefined);
            }}
            className="flex gap-1.5 px-1 pt-1.5"
          >
            <input value={change} onChange={(e) => setChange(e.target.value)} placeholder={t('Or say how: “add a thank you”')} className={field} />
            <button type="submit" disabled={busy || !change.trim()} className="h-8 flex-none rounded-md px-2.5 text-[13px] text-fg-2 hover:bg-hover disabled:opacity-50">
              {t('Apply')}
            </button>
          </form>
          <p className="px-2.5 pt-1.5 pb-1 text-[11px] text-fg-3">{t('What you wrote is sent to the AI service this server uses.')}</p>
        </div>
      )}
    </div>
  );
}
