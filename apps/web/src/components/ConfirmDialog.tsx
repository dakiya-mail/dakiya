import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../lib/i18n';

export interface Question {
  title: string;
  /** What saying yes will do, in a sentence or two. */
  detail?: ReactNode;
  /** The yes button's words, such as "Block". */
  yes: string;
  onYes: () => void;
}

/**
 * A yes-or-no question in the middle of the screen, for a choice that lasts, such as blocking a sender.
 * Escape or a click outside says no.
 */
export function ConfirmDialog({ question, onClose }: { question: Question | undefined; onClose: () => void }) {
  const yes = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!question) return;
    // A window of the browser's own, above Settings, which is one too: anything else would be behind it, out of reach.
    if (dialog.current && !dialog.current.open) {
      if (typeof dialog.current.showModal === 'function') dialog.current.showModal();
      else dialog.current.setAttribute('open', '');
    }
    yes.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Taken: what is underneath (an open message, the calendar) stays.
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [question, onClose]);
  if (!question) return null;

  return createPortal(
    <dialog
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="fixed inset-0 z-50 m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-black/40 p-4 backdrop:bg-transparent"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" className="flex w-full max-w-sm flex-col gap-2 rounded-xl bg-panel-2 p-5 text-fg shadow-pop">
        <h2 id="confirm-title" className="text-[15px] font-semibold break-words">
          {question.title}
        </h2>
        {question.detail && <p className="text-[13px] text-fg-3">{question.detail}</p>}
        <div className="mt-3 flex justify-end gap-1.5">
          <button type="button" onClick={onClose} className="h-9 rounded-[9px] px-4 text-[14px] text-fg-2 hover:bg-hover hover:text-fg">
            {t('No')}
          </button>
          <button
            ref={yes}
            type="button"
            onClick={() => {
              onClose();
              question.onYes();
            }}
            className="h-9 rounded-[9px] bg-primary px-4 text-[14px] font-medium text-on-primary"
          >
            {question.yes}
          </button>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

/** A question to ask, and the dialog that asks it: `ask(...)` puts it on screen, `dialog` goes anywhere in the tree. */
export function useConfirm() {
  const [question, setQuestion] = useState<Question>();
  const close = useRef(() => setQuestion(undefined)).current;
  return { ask: setQuestion, dialog: <ConfirmDialog question={question} onClose={close} /> };
}
