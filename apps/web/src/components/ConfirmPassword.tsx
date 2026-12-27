import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { request } from '../lib/api';
import { setPasswordAsker } from '../lib/confirm-password';
import { t } from '../lib/i18n';
import { ErrorNote, PrimaryButton } from './ui';

/** Asks for the password when the server wants it again before going on. One for the whole app, above everything. */
export function ConfirmPassword() {
  const [answer, setAnswer] = useState<(ok: boolean) => void>();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => setPasswordAsker(() => new Promise<boolean>((resolve) => setAnswer(() => resolve))), []);
  useEffect(() => {
    if (!answer || !dialog.current || dialog.current.open) return;
    // A window of the browser's own, above Settings, which is one too.
    if (typeof dialog.current.showModal === 'function') dialog.current.showModal();
    else dialog.current.setAttribute('open', '');
  }, [answer]);
  if (!answer) return null;

  const finish = (ok: boolean) => {
    setPassword('');
    setProblem(undefined);
    setAnswer(undefined);
    answer(ok);
  };

  return createPortal(
    <dialog
      ref={dialog}
      aria-labelledby="confirm-password-title"
      onCancel={(e) => {
        e.preventDefault();
        finish(false);
      }}
      onKeyDown={(e) => e.stopPropagation()}
      className="fixed inset-0 z-50 m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-black/40 p-4 backdrop:bg-transparent"
    >
      <form
        className="flex w-full max-w-sm flex-col gap-2 rounded-xl bg-panel-2 p-5 text-fg shadow-pop"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setBusy(true);
          setProblem(undefined);
          request<void>('POST', '/api/auth/confirm', { password })
            .then(() => finish(true), (err: unknown) => setProblem(err instanceof Error ? err.message : String(err)))
            .finally(() => setBusy(false));
        }}
      >
        <h2 id="confirm-password-title" className="text-[15px] font-semibold">
          {t('Enter your password to go on')}
        </h2>
        <p className="text-[13px] text-fg-3">{t('It is asked for before a new way to sign in is added, so nobody else can add one.')}</p>
        <input
          type="password"
          autoFocus
          required
          autoComplete="current-password"
          aria-label={t('Your password')}
          placeholder={t('Your password')}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="mt-1 h-9 rounded-[9px] border border-line-strong bg-panel px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
        />
        {problem && <ErrorNote>{problem}</ErrorNote>}
        <div className="mt-3 flex justify-end gap-1.5">
          <button type="button" onClick={() => finish(false)} className="h-9 rounded-[9px] px-4 text-[14px] text-fg-2 hover:bg-hover hover:text-fg">
            {t('Cancel')}
          </button>
          <PrimaryButton type="submit" disabled={busy || !password} className="h-9 rounded-[9px] px-4">
            {busy ? t('Checking') : t('Continue')}
          </PrimaryButton>
        </div>
      </form>
    </dialog>,
    document.body,
  );
}
