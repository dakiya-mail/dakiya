import { ACCOUNT_COLORS, allows, type ConnectionSecurity, type DiscoverResponse, type MicrosoftStartResponse, type ServerSettings } from '@dakiya/shared';
import { copyText } from '../lib/clipboard';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { googleMailApi, microsoftApi, useAddAccount, useCalendarSourceMutations, useContactSourceMutations, useDiscover, useMe, yahooApi } from '../lib/api';
import { ColorPicker } from './ColorPicker';
import { PlusIcon } from './icons';
import { ErrorNote, Field, GhostButton, PrimaryButton } from './ui';
import { serverText, t } from '../lib/i18n';
import { colourName } from '../lib/colours';

interface Props {
  usedColors: string[];
  onClose: () => void;
  /** Connect it for the organisation, to be given to people, rather than for the signed-in user. */
  organisation?: boolean;
}

const SECURITY_LABEL: Record<Exclude<ConnectionSecurity, 'none'>, string> = { tls: 'SSL/TLS', starttls: 'STARTTLS' };

/** The other way of securing the connection, and its usual port when the port was the usual one for the way before. */
function withSecurity(value: ServerSettings, security: ServerSettings['security']): ServerSettings {
  const usual = [{ tls: 993, starttls: 143 }, { tls: 465, starttls: 587 }].find((p) => value.port === p.tls || value.port === p.starttls);
  return { ...value, security, port: usual && security !== 'none' ? usual[security] : value.port };
}

export function ServerFields({
  label,
  value,
  onChange,
}: {
  label: string;
  value: ServerSettings;
  onChange: (next: ServerSettings) => void;
}) {
  return (
    <div className="flex flex-wrap gap-3">
      <Field
        label={label}
        mono
        required
        className="flex-[3_1_200px]"
        value={value.host}
        onChange={(e) => onChange({ ...value, host: e.target.value })}
      />
      <Field
        label={t('Port')}
        mono
        required
        inputMode="numeric"
        className="flex-[1_1_70px]"
        value={value.port || ''}
        onChange={(e) => onChange({ ...value, port: Number(e.target.value.replace(/\D/g, '')) })}
      />
      <div className="flex flex-[1_1_110px] flex-col gap-[7px]">
        <span className="text-[13px] text-fg-2">{t('Security')}</span>
        <div className="flex h-11 rounded-[10px] bg-hover p-[3px]" role="group" aria-label={t('{label} security', { label })}>
          {(['tls', 'starttls'] as const).map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={value.security === s}
              onClick={() => onChange(withSecurity(value, s))}
              className={
                'flex-1 rounded-[7px] px-2 text-xs font-medium ' +
                (value.security === s ? 'bg-selected text-fg' : 'text-fg-3')
              }
            >
              {SECURITY_LABEL[s]}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function NameAndColour({ name, onName, color, onColor }: { name: string; onName: (v: string) => void; color: string; onColor: (v: string) => void }) {
  const custom = !(ACCOUNT_COLORS as readonly string[]).includes(color);
  return (
    <div className="flex flex-wrap gap-5">
      <Field label={t('Name shown to recipients')} className="flex-[2_1_220px]" value={name} onChange={(e) => onName(e.target.value)} />
      <div className="flex flex-[1_1_300px] flex-col gap-[7px]">
        <span className="text-[13px] text-fg-2">{t('Account colour')}</span>
        <div className="flex min-h-11 flex-wrap items-center gap-0.5">
          {ACCOUNT_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={colourName(c)}
              aria-pressed={color === c}
              onClick={() => onColor(c)}
              className={'flex size-9 items-center justify-center rounded-[10px] border-[1.5px] ' + (color === c ? 'border-fg-2' : 'border-transparent')}
            >
              <span className="size-[18px] rounded-md" style={{ backgroundColor: c }} />
            </button>
          ))}
          {/* Any other colour, from Dakiya's own picker; once chosen it shows here in place of the plus. */}
          <ColorPicker
            value={color}
            onPick={onColor}
            label={t('Another account colour')}
            className={'flex size-9 items-center justify-center rounded-[10px] border-[1.5px] text-fg-2 hover:text-fg ' + (custom ? 'border-fg-2' : 'border-transparent')}
          >
            {custom ? <span className="size-[18px] rounded-md" style={{ backgroundColor: color }} /> : <span className="flex size-[18px] items-center justify-center rounded-md border border-dashed border-fg-3"><PlusIcon size={11} strokeWidth={2} /></span>}
          </ColorPicker>
        </div>
      </div>
    </div>
  );
}

/**
 * Microsoft's sign-in: the user opens Microsoft's page, types the code shown
 * here and approves. This window keeps checking until that is done.
 */
export function MicrosoftSignIn({ address, displayName, color, onDone, onCancel }: {
  address: string;
  displayName: string;
  color: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const client = useQueryClient();
  const [flow, setFlow] = useState<MicrosoftStartResponse>();
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [copied, setCopied] = useState(false);

  async function start() {
    setProblem(undefined);
    setStarting(true);
    try {
      setFlow(await microsoftApi.start({ address, displayName, color }));
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t('Could not start Microsoft sign-in.'));
    } finally {
      setStarting(false);
    }
  }

  useEffect(() => {
    if (!flow) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const result = await microsoftApi.poll(flow.flowId);
        if (stopped) return;
        if (result.status === 'done') {
          await client.invalidateQueries({ queryKey: ['accounts'] });
          void client.invalidateQueries({ queryKey: ['identities'] });
          return onDone();
        }
        if (result.status === 'failed') {
          setFlow(undefined);
          return setProblem(result.message);
        }
      } catch (err) {
        if (stopped) return;
        setFlow(undefined);
        return setProblem(err instanceof Error ? err.message : t('Microsoft sign-in failed.'));
      }
      timer = setTimeout(() => void check(), Math.max(flow.interval, 3) * 1000);
    };
    timer = setTimeout(() => void check(), Math.max(flow.interval, 3) * 1000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [flow, client, onDone]);

  if (!flow) {
    return (
      <div className="flex flex-col gap-[18px]">
        {problem && <ErrorNote>{problem}</ErrorNote>}
        <div className="flex items-center gap-2">
          <PrimaryButton type="button" onClick={() => void start()} disabled={starting}>
            {starting ? t('Contacting Microsoft') : t('Sign in with Microsoft')}
          </PrimaryButton>
          <GhostButton type="button" onClick={onCancel}>
            {t('Cancel')}
          </GhostButton>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-[18px]">
      <ol className="flex list-decimal flex-col gap-2 pl-5 text-fg-2">
        <li>
          {t('Open')}
          <a href={flow.verificationUri} target="_blank" rel="noopener noreferrer" className="text-fg underline underline-offset-4">
            {flow.verificationUri.replace(/^https?:\/\//, '')}
          </a>{' '}
          {t('in a new tab.')}
        </li>
        <li>{t('Enter this code, then sign in as {address} and approve access.', { address })}</li>
      </ol>
      <div className="flex items-center gap-3 rounded-xl border border-line-strong px-4 py-3">
        <span className="flex-1 font-mono text-[22px] tracking-[0.12em] select-all">{flow.userCode}</span>
        <GhostButton
          type="button"
          className="h-9"
          onClick={() => void copyText(flow.userCode).then(() => setCopied(true), () => {})}
        >
          {copied ? t('Copied') : t('Copy')}
        </GhostButton>
      </div>
      <p role="status" className="text-[13px] text-fg-3">
        {t('Waiting for you to finish on Microsoft\'s page. This window continues by itself.')}
      </p>
      <div>
        <GhostButton type="button" onClick={onCancel}>
          {t('Cancel')}
        </GhostButton>
      </div>
    </div>
  );
}

export function AddAccountDialog({ usedColors, onClose, organisation = false }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const discover = useDiscover(organisation);
  const addAccount = useAddAccount(organisation);

  const [address, setAddress] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [color, setColor] = useState<string>(() => ACCOUNT_COLORS.find((c) => !usedColors.includes(c)) ?? ACCOUNT_COLORS[0]);
  const [found, setFound] = useState<DiscoverResponse | null>(null);
  const [imap, setImap] = useState<ServerSettings>({ host: '', port: 993, security: 'tls' });
  const [smtp, setSmtp] = useState<ServerSettings>({ host: '', port: 587, security: 'starttls' });
  // Set up by hand with IMAP and SMTP and an app password, rather than by signing in with the service.
  const [manual, setManual] = useState(false);
  const [goingToYahoo, setGoingToYahoo] = useState(false);
  const [yahooProblem, setYahooProblem] = useState<string>();
  // An iCloud mailbox's calendars and contacts, connected with the same app-specific password.
  const me = useMe().data;
  const mayCalendars = !organisation && Boolean(me && allows(me.permissions, 'calendar_accounts', 'edit'));
  const mayContacts = !organisation && Boolean(me && allows(me.permissions, 'contact_accounts', 'edit'));
  const [alsoCalendars, setAlsoCalendars] = useState(true);
  const [alsoContacts, setAlsoContacts] = useState(true);
  const calendarSources = useCalendarSourceMutations();
  const contactSources = useContactSourceMutations();

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  function lookUp(event: FormEvent) {
    event.preventDefault();
    discover.mutate(address, {
      onSuccess: (result) => {
        setFound(result);
        if (result.imap) setImap(result.imap);
        if (result.smtp) setSmtp(result.smtp);
      },
    });
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!found) return;
    addAccount.mutate(
      { kind: found.kind === 'gmail' ? 'gmail' : 'imap', address, displayName, color, password, imap, smtp },
      {
        onSuccess: () => {
          // iCloud's calendars and contacts take the same app-specific password: connected too, when wanted.
          if (found.provider === 'icloud') {
            if (mayCalendars && alsoCalendars) calendarSources.add.mutate({ provider: 'icloud', username: address, password });
            if (mayContacts && alsoContacts) contactSources.add.mutate({ provider: 'icloud', username: address, password });
          }
          onClose();
        },
      },
    );
  }

  function startOver() {
    setFound(null);
    setManual(false);
    addAccount.reset();
  }

  /** Mail settings by hand, for someone who would rather use an app password than sign in with the service. */
  function setUpManually() {
    if (found?.kind === 'microsoft') {
      setImap({ host: 'outlook.office365.com', port: 993, security: 'tls' });
      setSmtp({ host: 'smtp-mail.outlook.com', port: 587, security: 'starttls' });
    }
    setManual(true);
  }

  async function signInWithYahoo() {
    setGoingToYahoo(true);
    setYahooProblem(undefined);
    try {
      location.assign((await (found?.signIn === 'google' ? googleMailApi : yahooApi).start({ address, displayName, color })).url);
    } catch (err) {
      setGoingToYahoo(false);
      setYahooProblem(err instanceof Error ? err.message : found?.signIn === 'google' ? t('Could not start Google sign-in.') : t('Yahoo sign-in could not start.'));
    }
  }

  const manualLink = (
    <button type="button" onClick={setUpManually} className="self-start text-[13px] text-fg-3 underline underline-offset-4 hover:text-fg">
      {t('Set up manually with IMAP and SMTP and an app password')}
    </button>
  );
  const signingIn = found?.supported && !manual && (found.kind === 'microsoft' || found.signIn === 'yahoo' || found.signIn === 'google');

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-labelledby="add-account-title"
      className="m-auto max-h-[calc(100dvh-32px)] w-[min(560px,calc(100%-32px))] overflow-y-auto rounded-2xl bg-panel-2 p-0 text-fg shadow-pop backdrop:bg-scrim"
    >
      <div className="flex flex-col gap-6 p-7 max-sm:p-5">
        <div className="flex flex-col gap-2">
          <h2 id="add-account-title" className="text-[22px] leading-tight font-semibold tracking-[-0.03em]">
            {t('Add a mail account')}
          </h2>
          <p className="text-fg-3">
            {t('Mail from every account appears in one inbox. Each account sends through its own server.')}
          </p>
        </div>

        {!found && (
          <form onSubmit={lookUp} className="flex flex-col gap-[18px]">
            <Field
              label={t('Email address')}
              type="email"
              required
              autoFocus
              placeholder="you@yourdomain.com"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
            {discover.error && <ErrorNote>{discover.error.message}</ErrorNote>}
            <div className="flex items-center gap-2">
              <PrimaryButton type="submit" disabled={discover.isPending}>
                {discover.isPending ? t('Looking up settings') : t('Continue')}
              </PrimaryButton>
              <GhostButton type="button" onClick={onClose}>
                {t('Cancel')}
              </GhostButton>
            </div>
          </form>
        )}

        {found && !found.supported && (
          <div className="flex flex-col gap-[18px]">
            <ErrorNote>{found.note && serverText(found.note)}</ErrorNote>
            <div className="flex items-center gap-2">
              <PrimaryButton type="button" onClick={startOver}>
                {t('Use another address')}
              </PrimaryButton>
              <GhostButton type="button" onClick={onClose}>
                {t('Close')}
              </GhostButton>
            </div>
          </div>
        )}

        {signingIn && found.kind === 'microsoft' && (
          <div className="flex flex-col gap-[18px]">
            <div className="flex items-baseline justify-between gap-3 border-b border-line pb-4">
              <span className="min-w-0 truncate font-medium">{address}</span>
              <button type="button" onClick={startOver} className="flex-none text-[13px] text-fg-3 underline underline-offset-4 hover:text-fg">
                {t('Change')}
              </button>
            </div>
            {found.note && <p className="text-[13px] text-fg-3">{serverText(found.note)}</p>}
            <NameAndColour name={displayName} onName={setDisplayName} color={color} onColor={setColor} />
            <MicrosoftSignIn address={address} displayName={displayName} color={color} onDone={onClose} onCancel={onClose} />
            {manualLink}
          </div>
        )}

        {signingIn && (found.signIn === 'yahoo' || found.signIn === 'google') && (
          <div className="flex flex-col gap-[18px]">
            <div className="flex items-baseline justify-between gap-3 border-b border-line pb-4">
              <span className="min-w-0 truncate font-medium">{address}</span>
              <button type="button" onClick={startOver} className="flex-none text-[13px] text-fg-3 underline underline-offset-4 hover:text-fg">
                {t('Change')}
              </button>
            </div>
            <p className="text-[13px] text-fg-3">
              {found.signIn === 'google'
                ? t('You sign in on Google\'s own page and allow Dakiya your mail; no password is kept here.')
                : t('You sign in on Yahoo\'s own page and allow Dakiya your mail; no password is kept here.')}
            </p>
            <NameAndColour name={displayName} onName={setDisplayName} color={color} onColor={setColor} />
            {yahooProblem && <ErrorNote>{yahooProblem}</ErrorNote>}
            <div className="flex items-center gap-2">
              <PrimaryButton type="button" disabled={goingToYahoo} onClick={() => void signInWithYahoo()}>
                {found.signIn === 'google' ? (goingToYahoo ? t('Going to Google') : t('Sign in with Google')) : goingToYahoo ? t('Going to Yahoo') : t('Sign in with Yahoo')}
              </PrimaryButton>
              <GhostButton type="button" onClick={onClose}>
                {t('Cancel')}
              </GhostButton>
            </div>
            {manualLink}
          </div>
        )}

        {found?.supported && !signingIn && (
          <form onSubmit={save} className="flex flex-col gap-[18px]">
            <div className="flex items-baseline justify-between gap-3 border-b border-line pb-4">
              <span className="min-w-0 truncate font-medium">{address}</span>
              <button type="button" onClick={startOver} className="flex-none text-[13px] text-fg-3 underline underline-offset-4 hover:text-fg">
                {t('Change')}
              </button>
            </div>

            <Field
              label={found.kind === 'gmail' ? t('App password') : t('Password or app password')}
              type="password"
              required
              autoFocus
              autoComplete="off"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {found.kind === 'microsoft' ? (
              <p className="-mt-2 text-[13px] text-fg-3">
                {t('Outlook.com, Hotmail and Live stopped accepting app passwords in 2024, so this works only where an organisation still allows them for its Microsoft 365 mailboxes. Otherwise, go back and sign in with Microsoft.')}
              </p>
            ) : found.provider === 'icloud' ? (
              <ol className="-mt-2 flex list-decimal flex-col gap-1 pl-5 text-[13px] text-fg-3">
                <li>
                  {t('Open')}
                  <a href="https://account.apple.com" target="_blank" rel="noreferrer" className="text-fg-2 underline underline-offset-4 hover:text-fg">
                    account.apple.com
                  </a>{' '}
                  {t('and sign in.')}
                </li>
                <li>{t('Under Sign-In and Security, choose App-Specific Passwords, then the plus sign, and name it Dakiya.')}</li>
                <li>{t('Copy the password Apple shows (four groups of letters) and paste it above. Apple does not let mail apps sign in any other way.')}</li>
              </ol>
            ) : (
              found.note && <p className="-mt-2 text-[13px] text-fg-3">{serverText(found.note)}</p>
            )}
            {found.provider === 'icloud' && (mayCalendars || mayContacts) && (
              <div className="flex flex-col gap-1.5">
                {mayCalendars && (
                  <label className="flex items-center gap-2.5 text-fg-2">
                    <input type="checkbox" checked={alsoCalendars} onChange={(e) => setAlsoCalendars(e.target.checked)} className="size-4 accent-accent" />
                    {t('Also keep my iCloud calendars in step')}
                  </label>
                )}
                {mayContacts && (
                  <label className="flex items-center gap-2.5 text-fg-2">
                    <input type="checkbox" checked={alsoContacts} onChange={(e) => setAlsoContacts(e.target.checked)} className="size-4 accent-accent" />
                    {t('Also keep my iCloud contacts in step')}
                  </label>
                )}
              </div>
            )}

            <ServerFields label={t('Incoming server (IMAP)')} value={imap} onChange={setImap} />
            <ServerFields label={t('Outgoing server (SMTP)')} value={smtp} onChange={setSmtp} />

            <div className="border-t border-line pt-[18px]">
              <NameAndColour name={displayName} onName={setDisplayName} color={color} onColor={setColor} />
            </div>

            {addAccount.error && <ErrorNote>{addAccount.error.message}</ErrorNote>}
            <div className="flex items-center gap-2">
              <PrimaryButton type="submit" disabled={addAccount.isPending}>
                {addAccount.isPending ? t('Checking sign-in') : t('Add account')}
              </PrimaryButton>
              <GhostButton type="button" onClick={onClose}>
                {t('Cancel')}
              </GhostButton>
            </div>
          </form>
        )}
      </div>
    </dialog>
  );
}
