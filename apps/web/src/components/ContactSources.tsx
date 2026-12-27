import { CONTACT_PROVIDERS, type ContactProvider } from '@dakiya/shared';
import { useEffect, useRef, useState } from 'react';
import { microsoftContactsApi, useContactSourceMutations, useContactSources } from '../lib/api';
import { MicrosoftSignIn } from './MicrosoftSignIn';
import { longTime } from '../lib/format';
import { CloseIcon } from './icons';
import { Card, CardRow, Confirm, GroupHeading, QuietButton } from './settings-ui';
import { ErrorNote, Field, PrimaryButton, masked, notForPasswordManagers } from './ui';
import { serverText, t, tn } from '../lib/i18n';

/** What coming back from Google's sign-in means, as the contacts page is opened again. */
const GOOGLE_OUTCOME: Record<string, string> = {
  connected: t('Google contacts are connected, and kept in step from now on.'),
  declined: t('Google was not given permission, so nothing was connected.'),
  no_contacts: t('Google was signed in to, but contacts were not allowed. Try again and allow access to contacts.'),
  failed: t('Connecting Google contacts did not work. Try again.'),
};

/** What can be connected: Google by signing in, the rest over CardDAV with an app password. */
type Adding = 'google' | 'microsoft' | ContactProvider;
const CHOICES: { key: Adding; label: string }[] = [
  { key: 'google', label: t('Google') },
  { key: 'microsoft', label: t('Microsoft') },
  { key: 'icloud', label: t('iCloud') },
  { key: 'yahoo', label: t('Yahoo') },
  { key: 'mailcow', label: t('Mail server') },
  { key: 'other', label: t('Other') },
];

/**
 * Address books elsewhere kept in step with the person's own contacts, both ways: one list of those connected, and a
 * row of places to add another, whose form opens only once one is picked.
 */
export function ContactSources({ googleOutcome, onClose }: { googleOutcome?: string | undefined; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const query = useContactSources();
  const { add, update, sync, remove, google, refresh } = useContactSourceMutations();
  const microsoftApi = { ...microsoftContactsApi, refresh };
  const [adding, setAdding] = useState<Adding>();
  const [allowing, setAllowing] = useState<string>();
  const [serverUrl, setServerUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState<{ id: string; value: string }>();
  const [removing, setRemoving] = useState<string>();
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const sources = query.data?.sources ?? [];
  const error = add.error ?? update.error ?? sync.error ?? remove.error ?? google.error;
  const provider = adding && adding !== 'google' && adding !== 'microsoft' ? adding : undefined;
  const awaiting = query.data?.awaitingPermission ?? [];
  const needsUrl = provider !== undefined && !CONTACT_PROVIDERS[provider].url;
  const unavailable = (key: Adding) =>
    key === 'google' && query.data && !query.data.google
      ? t('An administrator sets up Google sign-in first, and the server needs its https address.')
      : key === 'microsoft' && query.data && !query.data.microsoft
        ? t('An administrator sets up Microsoft sign-in first.')
        : undefined;

  return (
    <dialog
      ref={dialog}
      onClose={onClose}
      aria-labelledby="sources-title"
      className="m-auto flex max-h-[min(720px,calc(100dvh-32px))] w-[min(560px,calc(100%-32px))] flex-col overflow-hidden rounded-2xl bg-panel-2 p-0 text-fg shadow-pop backdrop:bg-scrim"
    >
      <header className="flex flex-none items-center gap-3 py-3 pr-3 pl-5">
        <h2 id="sources-title" className="min-w-0 flex-1 font-semibold">
          {t('Contact accounts')}
        </h2>
        <button type="button" onClick={() => dialog.current?.close()} aria-label={t('Close')} className="flex size-8 items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg">
          <CloseIcon size={14} strokeWidth={1.8} />
        </button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-5 pb-5">
        <p className="-mt-1 text-[13px] text-fg-3">{t('Their contacts show here and stay in step both ways.')}</p>
        {googleOutcome && GOOGLE_OUTCOME[googleOutcome] && (
          <p role="status" className="text-[13px] text-fg-2">
            {GOOGLE_OUTCOME[googleOutcome]}
          </p>
        )}
        {error && <ErrorNote>{error.message}</ErrorNote>}

        {(sources.length > 0 || awaiting.length > 0) && (
          <section className="flex flex-col gap-2">
            <GroupHeading>{t('Accounts')}</GroupHeading>
            <Card>
              {sources.map((source) => (
                <CardRow key={source.id}>
                  <div className="flex min-w-0 flex-[1_1_240px] flex-col">
                    <span className="truncate">
                      {source.account} <span className="text-fg-3">· {source.name}</span>
                    </span>
                    {source.lastError ? (
                      <span className="text-[13px] text-fg-2">{t('Not syncing: {lastError}', { lastError: serverText(source.lastError) })}</span>
                    ) : (
                      <span className="text-[13px] text-fg-3">
                        {tn(source.contacts, '{n} contact', '{n} contacts')}
                        {source.lastSyncAt ? t(' · synced {value}', { value: longTime(source.lastSyncAt) }) : ''}
                      </span>
                    )}
                    {newPassword?.id === source.id && (
                      <form
                        className="mt-2 flex flex-wrap gap-2"
                        onSubmit={(e) => {
                          e.preventDefault();
                          update.mutate({ id: source.id, password: newPassword.value }, { onSuccess: () => setNewPassword(undefined) });
                        }}
                      >
                        <input
                          {...notForPasswordManagers}
                          spellCheck={false}
                          aria-label={t('New password')}
                          placeholder={t('New app password')}
                          value={newPassword.value}
                          onChange={(e) => setNewPassword({ id: source.id, value: e.target.value })}
                          className={'h-9 min-w-0 flex-1 rounded-lg border border-line-strong bg-transparent px-2.5 text-fg outline-none focus:border-fg-3 ' + (newPassword.value ? masked : '')}
                        />
                        <PrimaryButton type="submit" disabled={update.isPending || !newPassword.value} className="h-9">
                          {t('Save')}
                        </PrimaryButton>
                      </form>
                    )}
                  </div>
                  {removing === source.id ? (
                    <Confirm
                      question={t('Disconnect? Nothing is deleted there.')}
                      yes={t('Disconnect')}
                      busy={remove.isPending}
                      onYes={() => remove.mutate(source.id, { onSettled: () => setRemoving(undefined) })}
                      onNo={() => setRemoving(undefined)}
                    />
                  ) : (
                    <span className="flex flex-none items-center">
                      <QuietButton disabled={sync.isPending} onClick={() => sync.mutate(source.id)}>
                        {sync.isPending && sync.variables === source.id ? t('Syncing') : t('Sync')}
                      </QuietButton>
                      {source.lastError && source.kind === 'google' && (
                        <QuietButton disabled={google.isPending} onClick={() => google.mutate(undefined, { onSuccess: ({ url }) => location.assign(url) })}>
                          {t('Sign in again')}
                        </QuietButton>
                      )}
                      {source.lastError && source.kind === 'carddav' && <QuietButton onClick={() => setNewPassword({ id: source.id, value: '' })}>{t('New password')}</QuietButton>}
                      {source.lastError && source.kind === 'microsoft' && <QuietButton onClick={() => setAdding('microsoft')}>{t('Sign in again')}</QuietButton>}
                      <QuietButton onClick={() => setRemoving(source.id)}>{t('Disconnect')}</QuietButton>
                    </span>
                  )}
                </CardRow>
              ))}
              {awaiting.map((mailbox) => (
                <CardRow key={mailbox.accountId}>
                  <div className="flex min-w-0 flex-[1_1_240px] flex-col">
                    <span className="truncate">
                      {mailbox.address} <span className="text-fg-3">{t('· Microsoft')}</span>
                    </span>
                    <span className="text-[13px] text-fg-3">{t('Needs your permission once, to show its contacts')}</span>
                  </div>
                  {allowing !== mailbox.accountId && <QuietButton onClick={() => setAllowing(mailbox.accountId)}>{t('Allow')}</QuietButton>}
                  {allowing === mailbox.accountId && (
                    <div className="basis-full pr-1.5">
                      <MicrosoftSignIn api={microsoftApi} autoStart address={mailbox.address} onDone={() => setAllowing(undefined)} onCancel={() => setAllowing(undefined)} />
                    </div>
                  )}
                </CardRow>
              ))}
            </Card>
          </section>
        )}

        <section className="flex flex-col gap-2">
          <GroupHeading>{t('Add an account')}</GroupHeading>
          <div role="radiogroup" aria-label={t('Where')} className="flex flex-wrap gap-1.5">
            {CHOICES.map((choice) => {
              const why = unavailable(choice.key);
              return (
                <button
                  key={choice.key}
                  type="button"
                  role="radio"
                  aria-checked={adding === choice.key}
                  disabled={Boolean(why)}
                  title={why}
                  onClick={() => setAdding(adding === choice.key ? undefined : choice.key)}
                  className={
                    'h-8 rounded-full border px-3 text-[13px] disabled:cursor-not-allowed disabled:opacity-40 ' +
                    (adding === choice.key ? 'border-fg-3 bg-selected text-fg' : 'border-line-strong text-fg-2 hover:text-fg')
                  }
                >
                  {choice.label}
                </button>
              );
            })}
          </div>

          {adding === 'google' && (
            <PrimaryButton type="button" disabled={google.isPending} onClick={() => google.mutate(undefined, { onSuccess: ({ url }) => location.assign(url) })} className="mt-1 self-start">
              {google.isPending ? t('Going to Google') : t('Continue with Google')}
            </PrimaryButton>
          )}
          {adding === 'microsoft' && (
            <div className="mt-1">
              <MicrosoftSignIn api={microsoftApi} autoStart onDone={() => setAdding(undefined)} onCancel={() => setAdding(undefined)} />
            </div>
          )}
          {provider && (
            <form
              className="mt-1 flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                add.mutate(
                  { provider, username: username.trim(), password, ...(needsUrl ? { serverUrl: serverUrl.trim() } : {}) },
                  {
                    onSuccess: () => {
                      setUsername('');
                      setPassword('');
                      setServerUrl('');
                      setAdding(undefined);
                    },
                  },
                );
              }}
            >
              <p className="text-[13px] text-fg-3">{CONTACT_PROVIDERS[provider].hint}</p>
              {needsUrl && <Field label={t('Server address')} type="url" required placeholder="https://mail.example.com/SOGo/dav/" value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} />}
              <Field label={t('User name or address')} required autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />
              <Field label={t('App password')} required {...notForPasswordManagers} spellCheck={false} className={password ? masked : ''} value={password} onChange={(e) => setPassword(e.target.value)} />
              <PrimaryButton type="submit" disabled={add.isPending || !username.trim() || !password || (needsUrl && !serverUrl.trim())} className="self-start">
                {add.isPending ? t('Connecting') : t('Connect')}
              </PrimaryButton>
            </form>
          )}
        </section>
      </div>
    </dialog>
  );
}
