import type { User } from '@dakiya/shared';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useChangePassword, useSignOut, useSplitAdmin } from '../lib/api';
import { ErrorNote, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

const input = 'h-11 rounded-[10px] border border-line-strong bg-panel-2 px-3 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';

/** A screen that stands between signing in and Dakiya until one thing is done. */
function Gate({ title, children, user }: { title: string; children: ReactNode; user: User }) {
  const signOut = useSignOut();
  return (
    <div className="flex min-h-dvh items-center justify-center bg-bg p-4 text-fg">
      <div className="flex w-[min(460px,100%)] flex-col gap-5 rounded-2xl border border-line bg-panel p-7 max-sm:p-5">
        <h1 className="text-[22px] leading-tight font-semibold tracking-[-0.03em]">{title}</h1>
        {children}
        <p className="text-[13px] text-fg-3">
          {t('Signed in as {email}.', { email: user.email })}
          <button type="button" onClick={() => signOut.mutate()} className="underline underline-offset-4 hover:text-fg">
            {t('Sign out')}
          </button>
        </p>
      </div>
    </div>
  );
}

/** Shown to someone signing in with a password that was made for them. */
export function ChoosePassword({ user }: { user: User }) {
  const change = useChangePassword();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [problem, setProblem] = useState<string>();

  function submit(event: FormEvent) {
    event.preventDefault();
    setProblem(undefined);
    if (next.length < 10) return setProblem(t('The new password needs at least 10 characters.'));
    if (next !== again) return setProblem(t('The two new passwords are not the same.'));
    change.mutate({ current, password: next });
  }

  const error = problem ?? change.error?.message;
  return (
    <Gate title={t('Choose your own password')} user={user}>
      <p className="text-fg-2">{t('The password you signed in with is not yours alone: it was made for you by someone else, or is the one every new Dakiya starts with. Replace it with one only you know, and Dakiya opens.')}</p>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <input type="password" autoFocus required autoComplete="current-password" aria-label={t('The password you were given')} placeholder={t('The password you were given')} value={current} onChange={(e) => setCurrent(e.target.value)} className={input} />
        <input type="password" required autoComplete="new-password" aria-label={t('New password')} placeholder={t('New password, at least 10 characters')} value={next} onChange={(e) => setNext(e.target.value)} className={input} />
        <input type="password" required autoComplete="new-password" aria-label={t('New password again')} placeholder={t('New password again')} value={again} onChange={(e) => setAgain(e.target.value)} className={input} />
        {error && <ErrorNote>{error}</ErrorNote>}
        <PrimaryButton type="submit" disabled={change.isPending} className="h-11 rounded-[10px]">
          {change.isPending ? t('Saving') : t('Save and continue')}
        </PrimaryButton>
      </form>
    </Gate>
  );
}

/**
 * Shown once to an administrator who connected mail before administrators
 * stopped holding any. Nothing is lost: this sign-in keeps the mail, and a new
 * one is made for running Dakiya.
 */
export function SplitAdministrator({ user }: { user: User }) {
  const split = useSplitAdmin();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [problem, setProblem] = useState<string>();

  function submit(event: FormEvent) {
    event.preventDefault();
    setProblem(undefined);
    if (password.length < 10) return setProblem(t('The password needs at least 10 characters.'));
    if (password !== again) return setProblem(t('The two passwords are not the same.'));
    split.mutate({ email, password });
  }

  const error = problem ?? split.error?.message;
  return (
    <Gate title={t('One sign-in for mail, one for running Dakiya')} user={user}>
      <div className="flex flex-col gap-2 text-fg-2">
        <p>{t('Administrators no longer hold mail. Whoever runs Dakiya sets up users and mailboxes, and cannot read anyone\'s messages.')}</p>
        <p>
          {t('Your sign-in,')} <strong className="font-medium text-fg">{user.email}</strong>{t(', has mail, so it becomes an ordinary user and keeps everything: mail accounts, rules, contacts, calendar and drafts.')}
        </p>
        <p>{t('Create a separate sign-in to run Dakiya with. You will use it only for administration.')}</p>
      </div>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <input type="email" autoFocus required aria-label={t('Email for the administrator sign-in')} placeholder={t('Email for the administrator sign-in')} value={email} onChange={(e) => setEmail(e.target.value)} className={input} />
        <input type="password" required autoComplete="new-password" aria-label={t('Its password')} placeholder={t('Its password, at least 10 characters')} value={password} onChange={(e) => setPassword(e.target.value)} className={input} />
        <input type="password" required autoComplete="new-password" aria-label={t('Its password again')} placeholder={t('Its password again')} value={again} onChange={(e) => setAgain(e.target.value)} className={input} />
        {email.trim() && (
          <p className="rounded-[10px] border border-line-strong px-3 py-2 text-[13px] text-fg-2">
            {t('You will sign in to administration as')} <strong className="font-medium break-all text-fg">{email.trim().toLowerCase()}</strong>. Check the spelling.
          </p>
        )}
        <p className="text-[13px] text-fg-3">{t('The email is only a name to sign in with; it does not have to be a working address. Keep the password safe: it is the only way in to administration.')}</p>
        {error && <ErrorNote>{error}</ErrorNote>}
        <PrimaryButton type="submit" disabled={split.isPending} className="h-11 rounded-[10px]">
          {split.isPending ? t('Creating') : t('Create it and open my mail')}
        </PrimaryButton>
      </form>
    </Gate>
  );
}
