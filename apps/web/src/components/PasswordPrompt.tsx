import type { Account } from '@dakiya/shared';
import { useState } from 'react';
import { googleMailApi, useUpdateAccount, yahooApi } from '../lib/api';
import { MicrosoftSignIn } from './AddAccountDialog';
import { AccountMark, ErrorNote, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

const input = 'h-9 min-w-0 flex-[1_1_200px] rounded-[9px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';

/** Whether the signed-in user reconnects the account themselves: one they connected, not one an administrator gave them. */
export const reconnectsOwn = (account: Account) => !account.shared && account.access === 'full';

/** What reconnecting asks for: a new password, or signing in with the service again. */
export const reconnectLabel = (account: Account) =>
  account.signIn === 'microsoft' ? t('Sign in with Microsoft again') : account.signIn === 'yahoo' ? t('Sign in with Yahoo again') : account.signIn === 'google' ? t('Sign in with Google again') : t('Enter new password');

/**
 * Shown above the list for each account whose mail server stopped accepting its password, usually because
 * it was changed in another app, or whose Microsoft or Yahoo sign-in was withdrawn or ran out.
 */
export function PasswordPrompts({ accounts }: { accounts: Account[] }) {
  const refused = accounts.filter((account) => account.signInRefused);
  if (refused.length === 0) return null;
  return (
    <div className="flex flex-none flex-col gap-2 px-4 pb-2">
      {refused.map((account) => (
        <PasswordPrompt key={account.id} account={account} />
      ))}
    </div>
  );
}

function PasswordPrompt({ account }: { account: Account }) {
  const [open, setOpen] = useState(false);
  const mine = reconnectsOwn(account);
  const service = account.signIn === 'microsoft' ? t('Microsoft') : account.signIn === 'yahoo' ? t('Yahoo') : account.signIn === 'google' ? t('Google') : undefined;

  return (
    <div role="alert" className="flex flex-col gap-2 rounded-[10px] border border-line-strong px-3 py-2.5 text-[13px] text-fg-2">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <AccountMark color={account.color} />
        <span className="min-w-0 flex-1">
          <span className="font-medium text-fg">{account.address}</span> {t('is not syncing:')}
          {service ? t('{service} no longer lets Dakiya in, as its sign-in was withdrawn or ran out.', { service }) : t('its mail server no longer accepts the password.')}
          {!mine && (service ? t(' Ask an administrator to sign in to it again.') : t(' Ask an administrator to enter the new one.'))}
          {account.directory && t(' Its password is the one you sign in to Dakiya with: after changing it at work, sign out and sign in again, and it is brought here.')}
        </span>
        {mine && !open && (
          <button type="button" onClick={() => setOpen(true)} className="h-8 flex-none rounded-lg px-2.5 font-medium text-fg hover:bg-hover">
            {service ? t('Sign in again') : t('Enter new password')}
          </button>
        )}
      </div>
      {open && <Reconnect account={account} onDone={() => setOpen(false)} />}
    </div>
  );
}

/**
 * Reconnects one of the user's accounts, the way it signs in: a new password (tried on the mail server before it is
 * kept), or signing in with Microsoft or Yahoo again, which puts the new sign-in on the same account.
 */
export function Reconnect({ account, onDone }: { account: Account; onDone: () => void }) {
  const update = useUpdateAccount();
  const [password, setPassword] = useState('');
  const [leaving, setLeaving] = useState(false);
  const [problem, setProblem] = useState<string>();

  if (account.signIn === 'microsoft') {
    return <MicrosoftSignIn address={account.address} displayName={account.displayName} color={account.color} onDone={onDone} onCancel={onDone} />;
  }
  if (account.signIn === 'yahoo' || account.signIn === 'google') {
    const yahoo = account.signIn === 'yahoo';
    return (
      <div className="flex flex-col gap-2">
        <p className="text-[13px] text-fg-3">{yahoo ? t('Yahoo\'s page opens to approve Dakiya again; you come back here once it is done.') : t('Google\'s page opens to approve Dakiya again; you come back here once it is done.')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <PrimaryButton
            type="button"
            disabled={leaving}
            className="h-9 rounded-[9px] px-3.5"
            onClick={() => {
              setLeaving(true);
              setProblem(undefined);
              (yahoo ? yahooApi : googleMailApi).start({ address: account.address, displayName: account.displayName, color: account.color }).then(
                ({ url }) => location.assign(url),
                (err: unknown) => {
                  setLeaving(false);
                  setProblem(err instanceof Error ? err.message : yahoo ? t('Could not start Yahoo sign-in.') : t('Could not start Google sign-in.'));
                },
              );
            }}
          >
            {leaving ? (yahoo ? t('Opening Yahoo') : t('Opening Google')) : yahoo ? t('Continue to Yahoo') : t('Continue to Google')}
          </PrimaryButton>
          <button type="button" onClick={onDone} className="h-9 rounded-lg px-2.5 text-fg-2 hover:bg-hover">
            {t('Cancel')}
          </button>
        </div>
        {problem && <ErrorNote>{problem}</ErrorNote>}
      </div>
    );
  }
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        // Inside the settings window, the form must not submit anything around it.
        event.stopPropagation();
        update.mutate({ id: account.id, password }, { onSuccess: () => { setPassword(''); onDone(); } });
      }}
    >
      <input
        type="password"
        autoFocus
        required
        autoComplete="off"
        aria-label={t('New password for {address}', { address: account.address })}
        placeholder={t('The account\'s new password, or app password')}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        className={input}
      />
      <PrimaryButton type="submit" disabled={update.isPending || !password} className="h-9 rounded-[9px] px-3.5">
        {update.isPending ? t('Checking') : t('Save')}
      </PrimaryButton>
      <button type="button" onClick={onDone} className="h-9 rounded-lg px-2.5 text-fg-2 hover:bg-hover">
        {t('Cancel')}
      </button>
      {update.error && (
        <div className="basis-full">
          <ErrorNote>{update.error.message}</ErrorNote>
        </div>
      )}
    </form>
  );
}
