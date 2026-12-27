import type { SecurityEvent, SecurityEventKind, SignInSession, User } from '@dakiya/shared';
import { useState, type FormEvent, type ReactNode } from 'react';
import qrcode from 'qrcode-generator';
import { useGoogleSignInAvailable, useGoogleStart, useGoogleUnlink, useAppPasswordMutations, useAppPasswords, useChangePassword, useEndSessions, usePasskeyMutations, usePasskeys, usePasskeysAvailable, useSecurityActivity, useSignOut, useMe, useTwoStep } from '../lib/api';
import { describeDevice, longTime } from '../lib/format';
import { Badge, Card, CardRow, Confirm, GroupHeading, QuietButton } from './settings-ui';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';
import { t, tn } from '../lib/i18n';

/**
 * The Security pages of settings, and of the administration console: the user's own password,
 * two-step sign-in, and where and when they have signed in.
 */

const input = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';

/** Security › Password: the signed-in user's own password. */
export function PasswordSettings() {
  const me = useMe().data;
  const change = useChangePassword();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [problem, setProblem] = useState<string>();
  const [done, setDone] = useState(false);

  function submit(event: FormEvent) {
    event.preventDefault();
    setProblem(undefined);
    setDone(false);
    if (next.length < 10) return setProblem(t('The new password needs at least 10 characters.'));
    if (next !== again) return setProblem(t('The two new passwords are not the same.'));
    change.mutate(
      { current, password: next },
      {
        onSuccess: () => {
          setCurrent('');
          setNext('');
          setAgain('');
          setDone(true);
        },
      },
    );
  }

  const error = problem ?? change.error?.message;
  // Someone who signs in with the organisation's directory has no Dakiya password to change.
  if (me?.directory) {
    return (
      <Card>
        <p className="p-4 text-fg-2">{t('You sign in with your organisation\'s directory, which keeps your password. Change it where you change it for your other work accounts; Dakiya follows at once.')}</p>
      </Card>
    );
  }
  return (
    <Card>
      <form onSubmit={submit} className="flex max-w-[420px] flex-col gap-3 p-4">
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] text-fg-3">{t('Current password')}</span>
          <input type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} className={input} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] text-fg-3">{t('New password, at least 10 characters')}</span>
          <input type="password" autoComplete="new-password" required value={next} onChange={(e) => setNext(e.target.value)} className={input} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] text-fg-3">{t('New password again')}</span>
          <input type="password" autoComplete="new-password" required value={again} onChange={(e) => setAgain(e.target.value)} className={input} />
        </label>
        {error && <ErrorNote>{error}</ErrorNote>}
        <div className="flex items-center gap-3">
          <PrimaryButton type="submit" disabled={change.isPending} className="h-10 rounded-[10px] px-4">
            {change.isPending ? t('Changing') : t('Change password')}
          </PrimaryButton>
          {done && (
            <span role="status" className="text-[13px] text-fg-3">
              {t('Changed. Your other browsers have been signed out.')}
            </span>
          )}
        </div>
      </form>
    </Card>
  );
}

/** A QR code for an authenticator app to scan, drawn from squares so nothing is injected into the page. */
function QrCode({ text }: { text: string }) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  const cells: ReactNode[] = [];
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      if (qr.isDark(row, column)) cells.push(<rect key={`${row}-${column}`} x={column} y={row} width={1} height={1} />);
    }
  }
  // Scanners need dark on light whatever the theme, so the code sits on the "paper" colour.
  return (
    <svg viewBox={`-2 -2 ${size + 4} ${size + 4}`} role="img" aria-label={t('QR code for your authenticator app')} className="size-44 flex-none rounded-lg bg-paper text-on-paper" shapeRendering="crispEdges">
      <g fill="currentColor">{cells}</g>
    </svg>
  );
}

/** Two-step sign-in for the signed-in user: turning it on with an authenticator app, and off again. */
export function TwoStepSettings({ user }: { user: User }) {
  const { start, confirm, disable } = useTwoStep();
  const [setup, setSetup] = useState<{ secret: string; uri: string }>();
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[]>();
  const [password, setPassword] = useState('');
  const [turningOff, setTurningOff] = useState(false);

  if (codes) {
    return (
      <Card>
        <div className="flex flex-col gap-3 p-4">
          <p className="font-medium">{t('Two-step sign-in is on. Keep these recovery codes.')}</p>
          <p className="text-[13px] text-fg-3">
            {t('Each works once, in place of a code from your phone, if you lose it. They are shown only now: write them down or print them, and keep them somewhere other than your phone.')}
          </p>
          <ul className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-[10px] border border-line-strong p-3.5 font-mono text-[15px] sm:grid-cols-5">
            {codes.map((recovery) => (
              <li key={recovery}>{recovery}</li>
            ))}
          </ul>
          <PrimaryButton type="button" onClick={() => setCodes(undefined)} className="h-10 self-start rounded-[10px] px-4">
            {t('I have kept them')}
          </PrimaryButton>
        </div>
      </Card>
    );
  }

  if (user.twoStep) {
    return (
      <Card>
        <div className="flex flex-col gap-3 p-4">
          <p>
            <span className="font-medium">{t('Two-step sign-in is on.')}</span> <span className="text-fg-3">{t('Signing in asks for your password and a code from your authenticator app.')}</span>
          </p>
          {turningOff ? (
            <form
              className="flex max-w-[420px] flex-col gap-2.5"
              onSubmit={(event) => {
                event.preventDefault();
                event.stopPropagation();
                disable.mutate(password, { onSuccess: () => (setTurningOff(false), setPassword('')) });
              }}
            >
              <input type="password" autoFocus required autoComplete="current-password" aria-label={t('Your password')} placeholder={t('Your password, to confirm')} value={password} onChange={(e) => setPassword(e.target.value)} className={input} />
              {disable.error && <ErrorNote>{disable.error.message}</ErrorNote>}
              <div className="flex items-center gap-2">
                <PrimaryButton type="submit" disabled={disable.isPending} className="h-9 rounded-[9px] px-4">
                  {t('Turn it off')}
                </PrimaryButton>
                <GhostButton type="button" onClick={() => setTurningOff(false)} className="h-9 rounded-[9px] px-3">
                  {t('Keep it on')}
                </GhostButton>
              </div>
            </form>
          ) : (
            <GhostButton type="button" onClick={() => setTurningOff(true)} className="h-9 self-start rounded-[9px] border border-line-strong px-3">
              {t('Turn it off')}
            </GhostButton>
          )}
        </div>
      </Card>
    );
  }

  return (
    <Card>
      <div className="flex flex-col gap-3 p-4">
        <p>
          <span className="font-medium">{t('Two-step sign-in is off.')}</span>{' '}
          <span className="text-fg-3">{t('With it on, signing in needs your password and a code from an authenticator app on your phone, so a stolen password alone is not enough.')}</span>
        </p>
        {!setup ? (
          <>
            {start.error && <ErrorNote>{start.error.message}</ErrorNote>}
            <PrimaryButton type="button" disabled={start.isPending} onClick={() => start.mutate(undefined, { onSuccess: setSetup })} className="h-10 self-start rounded-[10px] px-4">
              {t('Set it up')}
            </PrimaryButton>
          </>
        ) : (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              confirm.mutate(code, {
                onSuccess: ({ recoveryCodes }) => {
                  setCodes(recoveryCodes);
                  setSetup(undefined);
                  setCode('');
                },
              });
            }}
          >
            <div className="flex flex-wrap items-start gap-4">
              <QrCode text={setup.uri} />
              <ol className="flex min-w-0 flex-[1_1_240px] list-decimal flex-col gap-2 pl-5 text-fg-2">
                <li>{t('Open an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator, Aegis or 1Password.')}</li>
                <li>
                  {t('Scan this code with it. If you cannot scan, type this key in instead:')} <span className="font-mono text-[13px] break-all text-fg">{setup.secret.replace(/(.{4})/g, '$1 ').trim()}</span>
                </li>
                <li>{t('Enter the six-digit code the app now shows.')}</li>
              </ol>
            </div>
            <input inputMode="numeric" autoComplete="one-time-code" required aria-label={t('Six-digit code')} placeholder={t('Six-digit code')} value={code} onChange={(e) => setCode(e.target.value)} className={input + ' max-w-[220px]'} />
            {confirm.error && <ErrorNote>{confirm.error.message}</ErrorNote>}
            <div className="flex items-center gap-2">
              <PrimaryButton type="submit" disabled={confirm.isPending} className="h-10 rounded-[10px] px-4">
                {t('Turn it on')}
              </PrimaryButton>
              <GhostButton type="button" onClick={() => setSetup(undefined)} className="h-10 rounded-[10px] px-3">
                {t('Cancel')}
              </GhostButton>
            </div>
          </form>
        )}
      </div>
    </Card>
  );
}

const EVENT_LABEL: Record<SecurityEventKind, string> = {
  sign_in: t('Signed in'),
  sign_in_failed: t('Wrong password tried'),
  code_failed: t('Right password, wrong two-step code'),
  password_changed: t('Password changed'),
  password_reset: t('Password replaced by an administrator'),
  two_step_on: t('Two-step sign-in turned on'),
  two_step_off: t('Two-step sign-in turned off'),
  two_step_reset: t('Two-step sign-in turned off by an administrator'),
  signed_out_elsewhere: t('Signed out another browser'),
  signed_out_by_admin: t('Signed out by an administrator'),
  password_reset_requested: t('A password reset link was asked for'),
  password_reset_by_link: t('Password changed with a reset link'),
  passkey_added: t('Passkey added'),
  passkey_removed: t('Passkey removed'),
  browser_trusted: t('Browser remembered: it will not be asked for a code for 30 days'),
  app_password_added: t('App password made'),
  app_password_removed: t('App password removed'),
  agent_added: t('AI agent key made'),
  agent_removed: t('AI agent key removed'),
  google_linked: t('Google account linked for signing in'),
  google_removed: t('Google account unlinked'),
};

/** Failed attempts stand out: they are what someone should look at twice. */
const WARNING: ReadonlySet<SecurityEventKind> = new Set(['sign_in_failed', 'code_failed', 'password_reset', 'two_step_reset', 'password_reset_requested', 'password_reset_by_link']);

function SessionRow({ session, userId, canEnd }: { session: SignInSession; userId: string | undefined; canEnd: boolean }) {
  const { one } = useEndSessions(userId);
  const [confirming, setConfirming] = useState(false);
  return (
    <CardRow>
      <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <span className="truncate font-medium">{describeDevice(session.userAgent)}</span>
          {session.current && <Badge strong>{t('This browser')}</Badge>}
        </span>
        <span className="text-[13px] text-fg-3">
          {session.current ? t('In use now') : t('Last used {value}', { value: longTime(session.lastSeenAt) })}
          {session.ip && ` · ${session.ip}`} {t('· Signed in {value}', { value: longTime(session.createdAt) })}
        </span>
      </div>
      {canEnd &&
        !session.current &&
        (confirming ? (
          <Confirm question={t('Sign it out?')} yes={t('Sign out')} busy={one.isPending} onYes={() => one.mutate(session.id)} onNo={() => setConfirming(false)} />
        ) : (
          <QuietButton onClick={() => setConfirming(true)}>{t('Sign out')}</QuietButton>
        ))}
    </CardRow>
  );
}

function EventRow({ event }: { event: SecurityEvent }) {
  // An administrator's change carries no address or browser: those were theirs, not this user's.
  const where = [event.userAgent && describeDevice(event.userAgent), event.ip].filter(Boolean).join(' · ');
  return (
    <CardRow>
      <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
        <span className={WARNING.has(event.kind) ? 'font-medium text-fg' : 'text-fg'}>{EVENT_LABEL[event.kind] ?? event.kind}</span>
        <span className="text-[13px] text-fg-3">
          {longTime(event.at)}
          {where && ` · ${where}`}
        </span>
      </div>
      {WARNING.has(event.kind) && <Badge>{t('Check this was you')}</Badge>}
    </CardRow>
  );
}

/**
 * Security › Activity: the browsers signed in now, and the sign-ins and changes of the last 90 days.
 * With `userId`, the same for a user, as an administrator looking after them sees it.
 */
export function ActivitySettings({ userId, canEnd = true }: { userId?: string; canEnd?: boolean }) {
  const activity = useSecurityActivity(userId);
  const { others } = useEndSessions(userId);
  const [confirming, setConfirming] = useState(false);
  if (activity.error) return <ErrorNote>{activity.error.message}</ErrorNote>;
  if (!activity.data) return <p className="text-fg-3">{t('Loading')}</p>;
  const { sessions, events } = activity.data;
  const elsewhere = sessions.filter((s) => !s.current).length;

  return (
    <div className="flex flex-col gap-7">
      <section className="flex flex-col gap-2.5">
        <GroupHeading
          aside={
            canEnd &&
            elsewhere > 0 &&
            (confirming ? (
              <Confirm question={userId ? tn(elsewhere, 'Sign them out of it, and take back their passkeys, app passwords, agent keys and Google sign-in?', 'Sign them out of all {n}, and take back their passkeys, app passwords, agent keys and Google sign-in?') : tn(elsewhere, 'Sign out the other browser?', 'Sign out all {n} others?')} yes={t('Sign out')} busy={others.isPending} onYes={() => others.mutate(undefined, { onSuccess: () => setConfirming(false) })} onNo={() => setConfirming(false)} />
            ) : (
              <QuietButton onClick={() => setConfirming(true)}>{userId ? t('Sign out everywhere') : t('Sign out everywhere else')}</QuietButton>
            ))
          }
        >
          {t('Signed in now')}
        </GroupHeading>
        <Card>
          {sessions.length === 0 && <CardRow className="text-[13px] text-fg-3">{t('Not signed in anywhere.')}</CardRow>}
          {sessions.map((session) => (
            <SessionRow key={session.id} session={session} userId={userId} canEnd={canEnd} />
          ))}
        </Card>
        {(others.error ?? null) && <ErrorNote>{others.error!.message}</ErrorNote>}
      </section>

      <section className="flex flex-col gap-2.5">
        <GroupHeading>{t('Recent activity')}</GroupHeading>
        <Card>
          {events.length === 0 ? (
            <CardRow className="text-[13px] text-fg-3">{t('Nothing yet. Sign-ins and changes to how')} {userId ? t('they sign') : t('you sign')} {t('in appear here.')}</CardRow>
          ) : (
            events.map((event) => <EventRow key={event.id} event={event} />)
          )}
        </Card>
        <p className="px-1 text-[13px] text-fg-3">
          {userId
            ? t('Kept for 90 days. Failed attempts can mean someone is guessing their password: give them a new one, or ask them to turn on two-step sign-in.')
            : t('Kept for 90 days. If you see something that was not you, change your password and turn on two-step sign-in.')}
        </p>
      </section>
    </div>
  );
}

/** Security › Passkeys: signing in with a fingerprint, face or device PIN instead of a password. */
export function PasskeySettings() {
  const available = usePasskeysAvailable();
  const passkeys = usePasskeys();
  const { add, remove } = usePasskeyMutations();
  const [name, setName] = useState('');
  const [confirming, setConfirming] = useState<string>();

  if (available.data === false) {
    return (
      <p className="text-fg-3">
        {t('Passkeys work once Dakiya is reached at its own https address (as set by the administrator). On this address, and in browsers without passkey support, they are not offered.')}
      </p>
    );
  }
  const list = passkeys.data ?? [];
  return (
    <div className="flex flex-col gap-4">
      <Card>
        {list.length === 0 && <CardRow className="text-[13px] text-fg-3">{t('No passkeys yet.')}</CardRow>}
        {list.map((passkey) => (
          <CardRow key={passkey.id}>
            <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
              <span className="truncate font-medium">{passkey.name}</span>
              <span className="text-[13px] text-fg-3">
                {t('Added {value}', { value: longTime(passkey.createdAt) })}
                {passkey.lastUsedAt ? t(' · last used {value}', { value: longTime(passkey.lastUsedAt) }) : t(' · not used yet')}
              </span>
            </div>
            {confirming === passkey.id ? (
              <Confirm question={t('Remove it?')} yes={t('Remove')} busy={remove.isPending} onYes={() => remove.mutate(passkey.id, { onSettled: () => setConfirming(undefined) })} onNo={() => setConfirming(undefined)} />
            ) : (
              <QuietButton onClick={() => setConfirming(passkey.id)}>{t('Remove')}</QuietButton>
            )}
          </CardRow>
        ))}
      </Card>
      {remove.error && <ErrorNote>{remove.error.message}</ErrorNote>}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          add.mutate(name.trim() || t('Passkey'), { onSuccess: () => setName('') });
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={t('A name for it, such as Laptop or Phone')} aria-label={t('Passkey name')} className={input + ' flex-[1_1_240px]'} />
        <PrimaryButton type="submit" disabled={add.isPending} className="h-10 rounded-[10px] px-4">
          {add.isPending ? t('Waiting for your device') : t('Add a passkey')}
        </PrimaryButton>
      </form>
      {add.error && <ErrorNote>{add.error.message}</ErrorNote>}
      <p className="text-[13px] text-fg-3">
        {t('A passkey is kept on your device and unlocked with your fingerprint, face or PIN. It cannot be guessed, phished or used on another site, so signing in with one needs no password and no code. Add one on each device you use.')}
      </p>
    </div>
  );
}

/** Security › Sign in with Google: a Google account linked to sign in with instead of the password. */
export function GoogleSignInSettings({ user }: { user: User }) {
  const available = useGoogleSignInAvailable();
  const link = useGoogleStart('link');
  const unlink = useGoogleUnlink();
  const [confirming, setConfirming] = useState(false);

  if (!available && !user.google) {
    return <p className="text-fg-3">{t('An administrator sets up Google on the Google page of Administration, and the server needs its own https address. Until then, it is not offered.')}</p>;
  }
  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardRow>
          <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
            <span className="truncate font-medium">{user.google ? user.google.email : t('No Google account linked')}</span>
            {user.google && <span className="text-[13px] text-fg-3">{t('Signs you in to Dakiya without your password.')}</span>}
          </div>
          {user.google ? (
            confirming ? (
              <Confirm question={t('Unlink it?')} yes={t('Unlink')} busy={unlink.isPending} onYes={() => unlink.mutate(undefined, { onSettled: () => setConfirming(false) })} onNo={() => setConfirming(false)} />
            ) : (
              <QuietButton onClick={() => setConfirming(true)}>{t('Unlink')}</QuietButton>
            )
          ) : (
            <PrimaryButton disabled={link.isPending} onClick={() => link.mutate()} className="h-10 rounded-[10px] px-4">
              {link.isPending ? t('One moment') : t('Link a Google account')}
            </PrimaryButton>
          )}
        </CardRow>
      </Card>
      {(link.error ?? unlink.error) && <ErrorNote>{(link.error ?? unlink.error)!.message}</ErrorNote>}
      <p className="text-[13px] text-fg-3">
        {t('Google then stands in for your password. With two-step sign-in on, its code is still asked for after Google. Only the account you link here can sign you in; Google is not told about your mail.')}
      </p>
    </div>
  );
}

/** Shown in place of everything else when an administrator requires two-step sign-in and it is not set up yet. */
export function SetUpTwoStep({ user }: { user: User }) {
  const signOut = useSignOut();
  return (
    <div className="flex min-h-screen justify-center bg-bg px-5 py-12 text-fg">
      <main className="flex w-full max-w-[640px] flex-col gap-6">
        <div className="flex flex-col gap-2">
          <h1 className="text-[26px] leading-tight font-semibold tracking-[-0.03em]">{t('Set up two-step sign-in')}</h1>
          <p className="text-fg-3">
            {t('An administrator requires it for {email}. Use an authenticator app on your phone, or add a passkey on this device. Dakiya opens once one is set up.', { email: user.email })}
          </p>
        </div>
        <TwoStepSettings user={user} />
        <PasskeySettings />
        <button type="button" onClick={() => signOut.mutate()} className="self-start text-[13px] text-fg-2 underline underline-offset-4 hover:text-fg">
          {t('Sign out')}
        </button>
      </main>
    </div>
  );
}

/**
 * Security › App passwords: for a phone's calendar and contacts (CalDAV and CardDAV) and other apps that sign
 * in with a password alone. Each is made here, shown once, and can be taken back without changing the real one.
 */
export function AppPasswordSettings({ user }: { user: User }) {
  const passwords = useAppPasswords();
  const { create, remove } = useAppPasswordMutations();
  const [name, setName] = useState('');
  const [made, setMade] = useState<{ name: string; password: string }>();
  const [confirming, setConfirming] = useState<string>();
  const server = location.origin;
  const list = passwords.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      {made && (
        <Card>
          <div className="flex flex-col gap-2.5 p-4">
            <p className="font-medium">{t('The app password for {name}', { name: made.name })}</p>
            <p className="font-mono text-[18px] tracking-wide select-all">{made.password}</p>
            <p className="text-[13px] text-fg-3">
              {t('Type it into the app now, in place of your password. It is shown only this once; if it is lost, remove it and make another.')}
            </p>
            <GhostButton type="button" onClick={() => setMade(undefined)} className="h-9 self-start rounded-[9px] border border-line-strong px-3">
              {t('Done')}
            </GhostButton>
          </div>
        </Card>
      )}
      <Card>
        {list.length === 0 && <CardRow className="text-[13px] text-fg-3">{t('No app passwords yet.')}</CardRow>}
        {list.map((entry) => (
          <CardRow key={entry.id}>
            <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
              <span className="truncate font-medium">{entry.name}</span>
              <span className="text-[13px] text-fg-3">
                {t('Made {value}', { value: longTime(entry.createdAt) })}
                {entry.lastUsedAt ? t(' · last used {value}', { value: longTime(entry.lastUsedAt) }) : t(' · not used yet')}
              </span>
            </div>
            {confirming === entry.id ? (
              <Confirm question={t('Remove it? The app stops syncing.')} yes={t('Remove')} busy={remove.isPending} onYes={() => remove.mutate(entry.id, { onSettled: () => setConfirming(undefined) })} onNo={() => setConfirming(undefined)} />
            ) : (
              <QuietButton onClick={() => setConfirming(entry.id)}>{t('Remove')}</QuietButton>
            )}
          </CardRow>
        ))}
      </Card>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const label = name.trim() || t('Phone');
          create.mutate(label, {
            onSuccess: ({ password }) => {
              setMade({ name: label, password });
              setName('');
            },
          });
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={t('What it is for, such as iPhone calendar')} aria-label={t('App password name')} className={input + ' flex-[1_1_240px]'} />
        <PrimaryButton type="submit" disabled={create.isPending} className="h-10 rounded-[10px] px-4">
          {t('Make an app password')}
        </PrimaryButton>
      </form>
      {(create.error ?? remove.error) && <ErrorNote>{(create.error ?? remove.error)!.message}</ErrorNote>}
      <div className="flex flex-col gap-1.5 text-[13px] text-fg-3">
        <p className="font-medium text-fg-2">{t('Syncing your calendar and contacts with a phone')}</p>
        <p>
          {t('Add an account of the kind')} <strong className="font-medium text-fg-2">{t('CalDAV')}</strong> {t('(calendar) and')} <strong className="font-medium text-fg-2">{t('CardDAV')}</strong> {t('(contacts): on an iPhone under Settings, Calendar, Accounts, Add Account, Other; on Android with the DAVx⁵ app; in Thunderbird under New Calendar, On the Network.')}
        </p>
        <p>
          {t('Server:')} <span className="font-mono text-fg-2 select-all">{server}</span> {t('· User name:')} <span className="font-mono text-fg-2 select-all">{user.email}</span> {t('· Password: an app password made here.')}
        </p>
      </div>
    </div>
  );
}
