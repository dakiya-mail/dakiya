import { SOURCE_URL } from '@dakiya/shared';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiRequestError, useForgotPassword, useGoogleFinish, useGoogleSignInAvailable, useGoogleStart, usePasskeySignIn, usePasskeysAvailable, useResetAvailable, useResetPassword, useSignIn, useSignupOpen } from '../lib/api';
import { LogoIcon } from './icons';
import { ErrorNote, Field, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

/** Signing in; or, given who is already signed in here (`add`), adding another sign-in beside theirs. */
export function AuthScreen({ add }: { add?: string } = {}) {
  const [mode, setMode] = useState<'login' | 'signup' | 'forgot'>('login');
  const resetAvailable = useResetAvailable().data ?? false;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // Asked for after the password, when the user has two-step sign-in on.
  const [code, setCode] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  // Remember this browser after the code, so it is not asked here again for 30 days.
  const [remember, setRemember] = useState(false);
  // Signed in for 30 days, or only until the browser closes (a shared or borrowed computer).
  const [keep, setKeep] = useState(true);
  const passkeysAvailable = usePasskeysAvailable().data ?? false;
  const passkey = usePasskeySignIn(Boolean(add));
  const signIn = useSignIn(mode === 'signup' ? 'signup' : 'login', Boolean(add));
  // Creating a login is offered only where an administrator has allowed it.
  const signupOpen = useSignupOpen().data ?? false;
  const googleAvailable = useGoogleSignInAvailable();
  const google = useGoogleStart('sign-in', Boolean(add));
  // Back from Google: how it went, read once from the address.
  const [fromGoogle] = useState(() => {
    const params = new URLSearchParams(location.search);
    const outcome = params.get('google');
    return outcome ? { outcome, ticket: params.get('ticket') ?? undefined, email: params.get('email') ?? '' } : undefined;
  });
  useEffect(() => {
    // Adding, the address keeps saying so, so the page stays the adding one.
    if (fromGoogle) history.replaceState(history.state, '', add ? '/?add=1' : '/');
  }, [fromGoogle, add]);

  function submit(event: FormEvent) {
    event.preventDefault();
    signIn.mutate(
      { email, password, ...(keep ? {} : { keep: false }), ...(needsCode && code.trim() ? { code: code.trim(), ...(remember ? { remember: true } : {}) } : {}) },
      {
        onError: (error) => {
          if (error instanceof ApiRequestError && error.code === 'code_required') {
            setNeedsCode(true);
            signIn.reset();
          }
        },
      },
    );
  }

  function switchMode() {
    signIn.reset();
    setMode(mode === 'login' ? 'signup' : 'login');
  }

  if (mode === 'forgot') return <ForgotPassword email={email} available={resetAvailable} onBack={() => setMode('login')} />;
  if (fromGoogle?.outcome === 'code' && fromGoogle.ticket) return <GoogleCode ticket={fromGoogle.ticket} />;
  const googleProblem = fromGoogle
    ? {
        unknown: t('No Dakiya user has {email} linked to sign in with. Sign in with your password, then link Google under Settings › Security.', { email: fromGoogle.email }),
        disabled: t('This user has been disabled. Ask an administrator.'),
        declined: t('Google was not given permission, so you are not signed in.'),
      }[fromGoogle.outcome] ?? t('Signing in with Google did not work. Try again, or sign in with your password.')
    : undefined;

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-bg px-5 py-12 text-fg">
      <main className="flex w-full max-w-[380px] flex-col gap-8">
        <div className="flex flex-col gap-5">
          <LogoIcon size={28} strokeWidth={1.6} />
          <div className="flex flex-col gap-2">
            <h1 className="text-[28px] leading-[1.15] font-semibold tracking-[-0.035em]">
              {add ? t('Add another account') : mode === 'login' ? t('Sign in to Dakiya') : t('Create your Dakiya login')}
            </h1>
            <p className="text-[15px] leading-relaxed text-fg-3">
              {add
                ? t('Sign in with another Dakiya login. You stay signed in as {email}, and can switch between them, or open each in its own tab.', { email: add })
                : mode === 'login'
                ? signupOpen
                  ? t('Your mail accounts are added after you sign in.')
                  : t('Use the sign-in an administrator gave you.')
                : t('This login is for Dakiya itself. You add your mail accounts next.')}
            </p>
          </div>
        </div>

        <form onSubmit={submit} className="flex flex-col gap-[18px]">
          <Field
            label={mode === 'login' ? t('Email or sign-in name') : t('Email')}
            // A first administrator signs in as plain "admin", which is not an email address.
            type={mode === 'login' ? 'text' : 'email'}
            autoCapitalize="off"
            spellCheck={false}
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <Field
            label={mode === 'login' ? t('Password') : t('Password (at least 10 characters)')}
            type="password"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            required
            minLength={mode === 'signup' ? 10 : undefined}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {needsCode && (
            <Field
              label={t('Code from your authenticator app')}
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          )}
          {needsCode && <p className="-mt-2 text-[13px] text-fg-3">{t('Lost your phone? Enter one of your recovery codes instead.')}</p>}
          {needsCode && (
            <label className="-mt-1 flex cursor-pointer items-center gap-2 text-[13px] text-fg-2">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="size-4 flex-none accent-accent" />
              {t('Don\'t ask for a code on this browser for 30 days')}
            </label>
          )}
          {mode === 'login' && (
            <label className="-mt-1 flex cursor-pointer items-start gap-2 text-[13px] text-fg-2">
              <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} className="mt-0.5 size-4 flex-none accent-accent" />
              <span className="flex flex-col">
                {t('Keep me signed in')}
                <span className="text-fg-3">{keep ? t('For 30 days on this browser.') : t('Until this browser closes. For a computer others use.')}</span>
              </span>
            </label>
          )}
          {signIn.error && <ErrorNote>{signIn.error.message}</ErrorNote>}
          <PrimaryButton type="submit" disabled={signIn.isPending} className="mt-1 h-11">
            {signIn.isPending ? t('One moment') : mode === 'login' ? t('Sign in') : t('Create login')}
          </PrimaryButton>
        </form>

        {googleProblem && mode === 'login' && <ErrorNote>{googleProblem}</ErrorNote>}

        {mode === 'login' && googleAvailable && (
          <div className="-mt-3 flex flex-col gap-2">
            <button
              type="button"
              disabled={google.isPending}
              onClick={() => google.mutate(keep)}
              className="h-11 rounded-[10px] border border-line-strong text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-50"
            >
              {google.isPending ? t('One moment') : t('Sign in with Google')}
            </button>
            {google.error && <ErrorNote>{google.error.message}</ErrorNote>}
          </div>
        )}

        {mode === 'login' && passkeysAvailable && (
          <div className="-mt-3 flex flex-col gap-2">
            <button
              type="button"
              disabled={passkey.isPending}
              onClick={() => passkey.mutate(keep)}
              className="h-11 rounded-[10px] border border-line-strong text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-50"
            >
              {passkey.isPending ? t('Waiting for your device') : t('Sign in with a passkey')}
            </button>
            {passkey.error && <ErrorNote>{passkey.error.message}</ErrorNote>}
          </div>
        )}

        {add && (
          <p className="-mt-4 text-[13px] text-fg-3">
            <button type="button" onClick={() => location.assign('/')} className="text-fg-2 underline underline-offset-4 hover:text-fg">
              {t('Cancel')}
            </button>
          </p>
        )}

        {mode === 'login' && !add && (
          <p className="-mt-4 text-[13px] text-fg-3">
            <button type="button" onClick={() => setMode('forgot')} className="text-fg-2 underline underline-offset-4 hover:text-fg">
              {t('Forgot your password?')}
            </button>
          </p>
        )}

        {!add && (signupOpen || mode === 'signup') && (
          <p className="text-[13px] text-fg-3">
            {mode === 'login' ? t('First time here?') : t('Already have a login?')}{' '}
            <button type="button" onClick={switchMode} className="text-fg-2 underline underline-offset-4 hover:text-fg">
              {mode === 'login' ? t('Create a login') : t('Sign in')}
            </button>
          </p>
        )}
        <SourceLink />
      </main>
    </div>
  );
}

/**
 * After signing in with Google, for someone with two-step sign-in on: the code, as after a password. A browser
 * trusted after an earlier code is let straight in, so it is tried once without a code first.
 */
function GoogleCode({ ticket }: { ticket: string }) {
  const finish = useGoogleFinish();
  const [code, setCode] = useState('');
  const [remember, setRemember] = useState(false);
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    finish.mutate({ ticket }, { onError: () => (setAsking(true), finish.reset()) });
    // Once, as the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!asking) return <AuthPage title={t('Sign in to Dakiya')} intro={t('One moment')}>{null}</AuthPage>;
  return (
    <AuthPage title={t('Sign in to Dakiya')} intro={t('Signed in with Google. Two-step sign-in is on, so enter the code from your authenticator app as well.')}>
      <form
        className="flex flex-col gap-[18px]"
        onSubmit={(event) => {
          event.preventDefault();
          finish.mutate({ ticket, code: code.trim(), ...(remember ? { remember: true } : {}) });
        }}
      >
        <Field label={t('Code from your authenticator app')} type="text" inputMode="numeric" autoComplete="one-time-code" autoFocus required value={code} onChange={(e) => setCode(e.target.value)} />
        <p className="-mt-2 text-[13px] text-fg-3">{t('Lost your phone? Enter one of your recovery codes instead.')}</p>
        <label className="-mt-1 flex cursor-pointer items-center gap-2 text-[13px] text-fg-2">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="size-4 flex-none accent-accent" />
          {t('Don\'t ask for a code on this browser for 30 days')}
        </label>
        {finish.error && <ErrorNote>{finish.error.message}</ErrorNote>}
        <PrimaryButton type="submit" disabled={finish.isPending} className="mt-1 h-11">
          {finish.isPending ? t('One moment') : t('Sign in')}
        </PrimaryButton>
        {finish.error instanceof ApiRequestError && finish.error.code === 'google_expired' && (
          <button type="button" onClick={() => location.assign('/')} className="self-start text-[13px] text-fg-2 underline underline-offset-4 hover:text-fg">
            {t('Start again')}
          </button>
        )}
      </form>
    </AuthPage>
  );
}

/** Where to get the source of this Dakiya, as its licence asks: here everyone passes, whatever their role. */
function SourceLink() {
  return (
    <a href={SOURCE_URL} target="_blank" rel="noreferrer" className="self-start text-[13px] text-fg-3 underline underline-offset-4 hover:text-fg">
      {t('Source code')}
    </a>
  );
}

/** The frame around the smaller sign-in pages: the mark, a heading, a line under it, and the content. */
function AuthPage({ title, intro, children }: { title: string; intro: string; children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-bg px-5 py-12 text-fg">
      <main className="flex w-full max-w-[380px] flex-col gap-8">
        <div className="flex flex-col gap-5">
          <LogoIcon size={28} strokeWidth={1.6} />
          <div className="flex flex-col gap-2">
            <h1 className="text-[28px] leading-[1.15] font-semibold tracking-[-0.035em]">{title}</h1>
            <p className="text-[15px] leading-relaxed text-fg-3">{intro}</p>
          </div>
        </div>
        {children}
        <SourceLink />
      </main>
    </div>
  );
}

/** Asks for a link to choose a new password, sent to the contact address an administrator noted. */
function ForgotPassword({ email: typed, available, onBack }: { email: string; available: boolean; onBack: () => void }) {
  const [email, setEmail] = useState(typed);
  const forgot = useForgotPassword();
  const back = (
    <button type="button" onClick={onBack} className="self-start text-[13px] text-fg-2 underline underline-offset-4 hover:text-fg">
      {t('Back to sign in')}
    </button>
  );
  if (!available) {
    return (
      <AuthPage title={t('Forgot your password?')} intro={t('This server cannot send password links yet. Ask an administrator to set a new password for you.')}>
        {back}
      </AuthPage>
    );
  }
  if (forgot.isSuccess) {
    return (
      <AuthPage
        title={t('Check your email')}
        intro={t('If that sign-in has a contact address on file, a link to choose a new password is on its way there. It works once, for an hour. No email after a few minutes? Ask an administrator.')}
      >
        {back}
      </AuthPage>
    );
  }
  return (
    <AuthPage title={t('Forgot your password?')} intro={t('A link to choose a new one is sent to the personal address an administrator noted for you, not to your Dakiya mailbox.')}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          forgot.mutate(email.trim());
        }}
        className="flex flex-col gap-[18px]"
      >
        <Field label={t('Email or sign-in name')} type="text" autoCapitalize="off" spellCheck={false} autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        {forgot.error && <ErrorNote>{forgot.error.message}</ErrorNote>}
        <PrimaryButton type="submit" disabled={forgot.isPending} className="mt-1 h-11">
          {forgot.isPending ? t('One moment') : t('Send the link')}
        </PrimaryButton>
      </form>
      {back}
    </AuthPage>
  );
}

/** Opened from the link in a reset email: chooses the new password, then goes on to signing in. */
export function ResetPassword({ token }: { token: string }) {
  const reset = useResetPassword();
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [problem, setProblem] = useState<string>();
  const toSignIn = () => {
    history.replaceState(null, '', '/');
    location.reload();
  };
  if (reset.isSuccess) {
    return (
      <AuthPage title={t('Password changed')} intro={t('Sign in with your new password. You were signed out everywhere else.')}>
        <PrimaryButton type="button" onClick={toSignIn} className="h-11">
          {t('Sign in')}
        </PrimaryButton>
      </AuthPage>
    );
  }
  return (
    <AuthPage title={t('Choose a new password')} intro={t('At least 10 characters. Two-step sign-in, if you use it, still asks for its code afterwards.')}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setProblem(undefined);
          if (password.length < 10) return setProblem(t('The password needs at least 10 characters.'));
          if (password !== again) return setProblem(t('The two passwords are not the same.'));
          reset.mutate({ token, password });
        }}
        className="flex flex-col gap-[18px]"
      >
        <Field label={t('New password')} type="password" autoComplete="new-password" required minLength={10} autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        <Field label={t('New password again')} type="password" autoComplete="new-password" required value={again} onChange={(e) => setAgain(e.target.value)} />
        {(problem ?? reset.error?.message) && <ErrorNote>{problem ?? reset.error?.message}</ErrorNote>}
        <PrimaryButton type="submit" disabled={reset.isPending} className="mt-1 h-11">
          {reset.isPending ? t('One moment') : t('Change password')}
        </PrimaryButton>
      </form>
      <button type="button" onClick={toSignIn} className="self-start text-[13px] text-fg-2 underline underline-offset-4 hover:text-fg">
        {t('Back to sign in')}
      </button>
    </AuthPage>
  );
}
