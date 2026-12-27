import { useState, type FormEvent } from 'react';
import { useDraftReply, useWrite } from '../lib/ai';
import { textToHtml } from '../lib/compose';
import { WriteSparkleIcon } from './icons';
import type { EditorHandle } from './RichEditor';
import { t } from '../lib/i18n';

/**
 * "Help me write": the person says what the message should say, and the AI service writes it. A reply is drafted from
 * the conversation; a new message from the subject and the people it goes to, when filled in. What comes back goes in
 * place of what was written, and Undo brings that back.
 */
export function HelpMeWrite({ editor, replyTo, name, subject, to, disabled, onSubject }: {
  editor: React.RefObject<EditorHandle | undefined>;
  replyTo?: string | undefined;
  name?: string | undefined;
  subject: string;
  to: string;
  disabled: boolean;
  /** Fills an empty subject line with the one AI suggests for a new message. */
  onSubject?: (subject: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [instructions, setInstructions] = useState('');
  const [before, setBefore] = useState<string>();
  const draft = useDraftReply();
  const write = useWrite();
  const busy = draft.isPending || write.isPending;
  const error = draft.error ?? write.error;
  // A new message needs to be told what to say; a reply can be drafted from the conversation alone.
  const ready = replyTo ? true : instructions.trim().length >= 3;

  function apply(text: string) {
    const handle = editor.current;
    if (!handle) return;
    setBefore(textToHtml(handle.bodyText()));
    handle.setBody(textToHtml(text));
    setOpen(false);
    setInstructions('');
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    const what = instructions.trim();
    if (replyTo) draft.mutate({ emailId: replyTo, ...(what ? { instructions: what } : {}), ...(name ? { name } : {}) }, { onSuccess: ({ text }) => apply(text) });
    else {
      const people = to.split(/[,;]/).map((a) => a.trim()).filter(Boolean).slice(0, 20);
      const empty = !subject.trim() && onSubject !== undefined;
      write.mutate(
        { instructions: what, ...(subject.trim() ? { subject: subject.trim() } : {}), ...(people.length ? { to: people } : {}), ...(name ? { name } : {}), ...(empty ? { suggestSubject: true } : {}) },
        { onSuccess: ({ text, subject: suggested }) => (apply(text), empty && suggested && onSubject?.(suggested)) },
      );
    }
  }

  return (
    <div className="relative flex items-center">
      <button
        type="button"
        aria-label={t('Help me write')}
        title={t('Help me write: say what it should say, and AI writes it')}
        aria-expanded={open}
        disabled={disabled || busy}
        onClick={() => setOpen(!open)}
        className="flex h-9 items-center gap-1.5 rounded-[9px] px-2 text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
      >
        <WriteSparkleIcon />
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
      {error && !open && (
        <span className="max-w-60 truncate px-1 text-[12px] text-fg-3" title={error.message}>
          {error.message}
        </span>
      )}
      {open && (
        <form role="dialog" aria-label={t('Help me write')} onSubmit={submit} className="absolute bottom-full left-0 z-20 mb-1.5 flex w-[min(320px,calc(100vw-32px))] flex-col gap-2 rounded-xl border border-line bg-panel p-2.5 shadow-menu">
          <span className="text-[12px] font-medium text-fg-2">{t('Help me write')}</span>
          <textarea
            autoFocus
            rows={3}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(e);
              if (e.key === 'Escape') setOpen(false);
            }}
            placeholder={replyTo ? t('What to answer: “say yes, Tuesday works” (or leave empty)') : t('What it should say: “ask the landlord to fix the heater by Friday”')}
            className="min-w-0 resize-none rounded-md border border-line-strong bg-transparent px-2.5 py-1.5 text-[13px] text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
          />
          <div className="flex items-center gap-2">
            <button type="submit" disabled={busy || !ready} className="h-8 flex-none rounded-md bg-primary px-3 text-[13px] font-medium text-on-primary disabled:opacity-50">
              {busy ? t('Writing') : replyTo ? t('Draft the reply') : t('Write it')}
            </button>
            <button type="button" onClick={() => setOpen(false)} className="h-8 rounded-md px-2.5 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
              {t('Cancel')}
            </button>
          </div>
          <p className="text-[11px] text-fg-3">
            {replyTo ? t('This, and the conversation, is sent to the AI service this server uses.') : t('This, the subject and the recipients are sent to the AI service this server uses.')} {t('What is written replaces the text; Undo brings it back.')}
          </p>
        </form>
      )}
    </div>
  );
}
