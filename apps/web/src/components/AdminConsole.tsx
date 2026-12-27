import { allows, type AuditEntry, type MicrosoftSettings, type PermissionArea, type User } from '@dakiya/shared';
import { Fragment, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { checkMicrosoft, useAdminMutations, useAdminSettings, useAdminUsers, useAuditLog, useMicrosoftSettings, useOrgMailboxes, useSignIns } from '../lib/api';
import { dayAndTime } from '../lib/format';
import { usePrefs } from '../lib/prefs';
import { AddressBooksPage, CalendarsPage, GroupsPage, MailboxesPage } from './AdminShared';
import { RolesSettings, SignInRulesPage, UsersSettings } from './AdminSettings';
import { AI_INTEGRATIONS, AiServicePage, aiService } from './AiAdmin';
import { GoogleAdminPage } from './GoogleAdmin';
import { SmimeAdminPage } from './SmimeAdmin';
import { YahooAdminPage } from './YahooAdmin';
import { SmtpAdminPage } from './SmtpAdmin';
import { DirectoryAdminPage } from './DirectoryAdmin';
import { FirebaseAdminPage } from './FirebaseAdmin';
import { BackupsAdminPage } from './BackupsAdmin';
import { BrandfetchAdminPage } from './BrandfetchAdmin';
import { AgentAdminPage } from './AgentAdmin';
import { ActivitySettings, PasskeySettings, PasswordSettings, TwoStepSettings } from './SecuritySettings';
import { BulletListIcon, CalendarIcon, ChevronDownIcon, DownloadIcon, HomeIcon, ContactsIcon, InboxIcon, LinkIcon, LockIcon, MailIcon, NoteIcon, SearchIcon, ShieldIcon, SparkleIcon } from './icons';
import { IntegrationsPage, OverviewPage, SidePanel, useIntegrations } from './AdminOverview';
import { AccountMenu, SignInPicture } from './AccountMenu';
import { Badge, Card, Confirm, GroupHeading, HeadingLevel, QuietButton } from './settings-ui';
import { ErrorNote, Field, GhostButton, PrimaryButton } from './ui';
import { t, tn } from '../lib/i18n';
import { withAs } from '../lib/sign-ins';

const input = 'h-9 min-w-0 rounded-[9px] border border-line-strong bg-panel-2 px-2.5 text-[13px] text-fg outline-none focus:border-fg-3';
const AUDIENCES = [
  { tenant: 'common', label: t('Work, school and personal accounts (Any Entra ID Tenant + Personal Microsoft accounts)') },
  { tenant: 'organizations', label: t('Work and school accounts only (Multiple Entra ID tenants)') },
  { tenant: 'consumers', label: t('Personal accounts only (Outlook.com, Hotmail, Live)') },
  { tenant: '', label: t('One organisation only (Single tenant only)…') },
];
const APPLICATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The fields are filled from what is saved once, when the form is first shown. */
function MicrosoftForm({ saved, canEdit }: { saved: MicrosoftSettings; canEdit: boolean }) {
  const { saveMicrosoft, removeMicrosoft } = useAdminMutations();
  const shared = AUDIENCES.some((a) => a.tenant && a.tenant === saved.tenant);
  const [clientId, setClientId] = useState(saved.clientId ?? '');
  const [audience, setAudience] = useState(shared ? saved.tenant : '');
  const [directory, setDirectory] = useState(shared ? '' : saved.tenant);
  const [checked, setChecked] = useState<{ ok: boolean; message: string }>();
  const [checking, setChecking] = useState(false);
  const [removing, setRemoving] = useState(false);

  const values = { clientId: clientId.trim(), tenant: (audience || directory).trim() };
  const complete = APPLICATION_ID.test(values.clientId) && values.tenant !== '';
  const changed = values.clientId.toLowerCase() !== (saved.clientId ?? '') || values.tenant.toLowerCase() !== saved.tenant;
  // Sign-ins already made belong to the application they were made with.
  const orphans = saved.clientId !== null && values.clientId.toLowerCase() !== saved.clientId ? saved.mailboxes : 0;

  async function check() {
    setChecking(true);
    try {
      const result = await checkMicrosoft(values);
      setChecked(result.ok ? { ok: true, message: t('Microsoft recognises this application. Whether it allows mail access shows when the first person signs in.') } : result);
    } catch (err) {
      setChecked({ ok: false, message: err instanceof Error ? err.message : t('Could not check with Microsoft.') });
    } finally {
      setChecking(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        setChecked(undefined);
        if (complete) saveMicrosoft.mutate(values);
      }}
    >
      <Field
        label={t('Application (client) ID')}
        mono
        value={clientId}
        onChange={(e) => {
          setClientId(e.target.value);
          setChecked(undefined);
        }}
        placeholder="00000000-0000-0000-0000-000000000000"
        disabled={!canEdit}
        spellCheck={false}
        autoComplete="off"
      />
      <label className="flex min-w-0 flex-col gap-[7px]">
        <span className="text-[13px] text-fg-2">{t('Who may sign in')}</span>
        <select
          value={audience}
          disabled={!canEdit}
          onChange={(e) => {
            setAudience(e.target.value);
            setChecked(undefined);
          }}
          className={input + ' h-11 rounded-[10px] px-3 text-[14px] disabled:opacity-60'}
        >
          {AUDIENCES.map((a) => (
            <option key={a.tenant} value={a.tenant}>
              {a.label}
            </option>
          ))}
        </select>
      </label>
      {audience === '' && (
        <Field
          label={t('Directory (tenant) ID or domain')}
          mono
          value={directory}
          onChange={(e) => {
            setDirectory(e.target.value);
            setChecked(undefined);
          }}
          placeholder={t('00000000-0000-0000-0000-000000000000 or example.com')}
          disabled={!canEdit}
          spellCheck={false}
          autoComplete="off"
        />
      )}
      <p className="text-[13px] text-fg-3">{t('This must match the "supported account types" chosen for the registration, or Microsoft refuses the sign-in.')}</p>
      {orphans > 0 && (
        <ErrorNote>
          {orphans === 1 ? t('1 mailbox is') : t('{orphans} mailboxes are', { orphans })} {t('signed in through the current application. With a different application ID')}
          {orphans === 1 ? t('it stops') : t('they stop')} {t('syncing until')} {orphans === 1 ? t('its owner signs') : t('their owners sign')} {t('in with Microsoft again.')}
        </ErrorNote>
      )}
      {checked && (checked.ok ? <p className="text-[13px] text-fg-2">{checked.message}</p> : <ErrorNote>{checked.message}</ErrorNote>)}
      {saveMicrosoft.error && <ErrorNote>{saveMicrosoft.error.message}</ErrorNote>}
      {removeMicrosoft.error && <ErrorNote>{removeMicrosoft.error.message}</ErrorNote>}
      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <PrimaryButton type="submit" disabled={!complete || !changed || saveMicrosoft.isPending}>
            {saveMicrosoft.isPending ? t('Saving') : t('Save')}
          </PrimaryButton>
          <GhostButton type="button" disabled={!complete || checking} onClick={() => void check()}>
            {checking ? t('Asking Microsoft') : t('Check with Microsoft')}
          </GhostButton>
          {saved.source === 'console' && (
            <span className="ml-auto">
              {removing ? (
                <Confirm
                  question={saved.mailboxes > 0 ? t('Mailboxes signed in through it stop syncing. Remove?') : t('Remove it?')}
                  yes={t('Remove')}
                  busy={removeMicrosoft.isPending}
                  onYes={() => removeMicrosoft.mutate()}
                  onNo={() => setRemoving(false)}
                />
              ) : (
                <QuietButton onClick={() => setRemoving(true)}>{t('Remove')}</QuietButton>
              )}
            </span>
          )}
        </div>
      )}
    </form>
  );
}

function MicrosoftPage({ me }: { me: User }) {
  const query = useMicrosoftSettings();
  const saved = query.data;
  const step = 'flex gap-3 py-3 pr-4 pl-4';
  const number = 'w-4 flex-none text-fg-3';
  return (
    <div className="flex flex-col gap-7">
      <p className="text-fg-3">
        {t('Microsoft does not accept passwords from mail apps. To connect a Microsoft mailbox, a person signs in on Microsoft\'s own page, and Microsoft needs to know which application is asking. You register Dakiya once with Microsoft, which is free, and paste the ID it gives you here. There is no client secret to keep or renew.')}
      </p>
      {query.isError && <ErrorNote>{query.error.message}</ErrorNote>}

      <section className="flex flex-col gap-2">
        <GroupHeading>{t('Register Dakiya with Microsoft')}</GroupHeading>
        <Card>
          <div className={step}>
            <span className={number}>1</span>
            <span className="min-w-0 flex-1">
              {t('Open')}
              <a href="https://entra.microsoft.com" target="_blank" rel="noreferrer" className="underline underline-offset-4 hover:text-fg">
                entra.microsoft.com
              </a>
              {t(', go to App registrations and choose New registration. Any Microsoft account can do this.')}
            </span>
          </div>
          <div className={step}>
            <span className={number}>2</span>
            <span className="min-w-0 flex-1">
              {t('Name it, such as Dakiya. Under Supported account types choose "Any Entra ID Tenant + Personal Microsoft accounts", which covers everyone. Leave Redirect URI as it is, with no platform chosen, and press Register.')}
            </span>
          </div>
          <div className={step}>
            <span className={number}>3</span>
            <span className="min-w-0 flex-1">{t('In the new application, open Authentication, then its Settings tab. Switch "Allow public client flows" to Enabled and press Save.')}</span>
          </div>
          <div className={step}>
            <span className={number}>4</span>
            <span className="min-w-0 flex-1">
              {t('Open API permissions, choose Add a permission, then Microsoft Graph, then Delegated permissions, and add:')} <span className="font-mono text-[13px]">{t('IMAP.AccessAsUser.All')}</span>,{' '}
              <span className="font-mono text-[13px]">{t('SMTP.Send')}</span> and <span className="font-mono text-[13px]">offline_access</span>.
            </span>
          </div>
          <div className={step}>
            <span className={number}>5</span>
            <span className="min-w-0 flex-1">{t('Copy the Application (client) ID from the Overview page and paste it below.')}</span>
          </div>
        </Card>
      </section>

      <section className="flex flex-col gap-3">
        <GroupHeading
          aside={
            saved &&
            (saved.source === 'none' ? (
              <Badge>Not set up</Badge>
            ) : (
              <Badge strong>{saved.mailboxes === 1 ? t('On · 1 mailbox') : t('On · {mailboxes} mailboxes', { mailboxes: saved.mailboxes })}</Badge>
            ))
          }
        >
          {t('This server\'s application')}
        </GroupHeading>
        {saved?.source === 'environment' && (
          <p className="px-1 text-[13px] text-fg-3">{t('These values come from the server\'s environment file. Saving here takes over from it.')}</p>
        )}
        {saved && <MicrosoftForm key={`${saved.source}/${saved.clientId}/${saved.tenant}`} saved={saved} canEdit={allows(me.permissions, 'roles', 'edit')} />}
      </section>

      <p className="px-1 text-[13px] text-fg-3">
        {t('Setting this up gives you no access to anyone\'s mail: each person signs in to their own mailbox, and only they can use it. A work or school organisation may also need its own Microsoft administrator to approve the application and to allow sending (SMTP AUTH) for the mailbox.')}
      </p>
    </div>
  );
}

/** What each recorded action means, in words. Anything not listed is shown as it was recorded. */
const ACTIONS: Record<string, string> = {
  'agent.added': t('Made an AI agent key for'),
  'agent.removed': t('Took back an AI agent key of'),
  'audit.exported': t('Downloaded the audit log'),
  'audit.retention_changed': t('Changed how long the audit log is kept'),
  'backups.changed': t('Changed when backups are made and how long they are kept'),
  'backups.asked': t('Asked for a backup'),
  'brandfetch.set_up': t('Set up Brandfetch'),
  'brandfetch.changed': t('Changed Brandfetch'),
  'brandfetch.removed': t('Removed Brandfetch'),
  'directory.set_up': t('Set up the directory'),
  'directory.changed': t('Changed the directory'),
  'directory.removed': t('Removed the directory'),
  'directory.synced': t('Brought the directory up to date'),
  'google.set_up': t('Set up Google'),
  'google.changed': t('Changed Google'),
  'google.removed': t('Removed Google'),
  'mailcow.connected': t('Connected mailcow'),
  'mailcow.changed': t('Changed mailcow'),
  'mailcow.disconnected': t('Disconnected mailcow'),
  'sign_in_limits.changed': t('Changed the sign-in limits'),
  'two_step.required': t('Changed who must use two-step sign-in'),
  'user.session_ended': t('Signed out a session of'),
  'yahoo.set_up': t('Set up Yahoo'),
  'yahoo.changed': t('Changed Yahoo'),
  'yahoo.removed': t('Removed Yahoo'),
  'user.created': t('Added user'),
  'user.role_changed': t('Changed the role of'),
  'user.disabled': t('Disabled'),
  'user.enabled': t('Enabled'),
  'user.password_reset': t('Set a new password for'),
  'user.signed_out': t('Signed out'),
  'user.two_step_reset': t('Reset two-step sign-in for'),
  'user.deleted': t('Deleted user'),
  'role.created': t('Created role'),
  'role.changed': t('Changed role'),
  'role.made_default': t('Made the newcomers\' role'),
  'role.deleted': t('Deleted role'),
  'mailbox.connected': t('Connected mailbox'),
  'mailbox.removed': t('Removed mailbox'),
  'mailbox.changed': t('Changed the settings of mailbox'),
  'mailbox.access_given': t('Gave access to'),
  'mailbox.access_changed': t('Changed access to'),
  'mailbox.access_removed': t('Took away access to'),
  'mailbox.attribution': t('Changed how replies say who sent them, for'),
  'team.merged': t('Merged two conversations each given to someone, in'),
  'team.unassigned': t('Gave back the conversations of someone who lost the mailbox'),
  'team.note_deleted': t('Deleted a team note in'),
  'smime.policy': t('Changed whether mail must be signed with S/MIME, to'),
  'smime.root_added': t('Added a trusted S/MIME authority'),
  'smime.root_removed': t('Removed a trusted S/MIME authority'),
  'smime.certificate_removed': t('Removed the S/MIME certificate of'),
  'user.smime_off': t('Turned off S/MIME for'),
  'user.smime_on': t('Allowed S/MIME again for'),
  'signup.opened': t('Opened sign-up'),
  'signup.closed': t('Closed sign-up'),
  'firebase.set_up': t('Set up phone notifications (Firebase)'),
  'firebase.changed': t('Changed the Firebase project for phone notifications'),
  'firebase.removed': t('Removed the Firebase project for phone notifications'),
  'storage.shown': t('Showed people how full their mailboxes are'),
  'storage.hidden': t('Stopped showing people how full their mailboxes are'),
  'microsoft.set_up': t('Set up Microsoft sign-in with application'),
  'microsoft.changed': t('Changed the Microsoft application to'),
  'microsoft.removed': t('Removed the Microsoft application set here'),
  'ai.turned_on': t('Turned on AI help with'),
  'ai.changed': t('Changed AI help to'),
  'ai.turned_off': t('Turned off AI help'),
  'system_mailbox.chosen': t('Chose the mailbox Dakiya sends from:'),
  'system_smtp.set_up': t('Set up the SMTP server Dakiya sends from:'),
  'system_smtp.changed': t('Changed the SMTP server Dakiya sends from:'),
  'system_smtp.removed': t('Removed the SMTP server Dakiya sends from'),
  'system_smtp.tested': t('Sent a test of Dakiya\'s own mail to'),
  'administrator.split': t('Created a separate administrator sign-in:'),
  'user.email_changed': t('Changed a sign-in email to'),
  'address_book.created': t('Created address book'),
  'address_book.renamed': t('Renamed an address book to'),
  'address_book.deleted': t('Deleted address book'),
  'address_book.imported': t('Imported contacts into address book'),
  'address_book.access_given': t('Gave access to address book'),
  'address_book.access_changed': t('Changed access to address book'),
  'address_book.access_removed': t('Took away access to address book'),
  'group.created': t('Created group'),
  'group.renamed': t('Renamed a group to'),
  'group.deleted': t('Deleted group'),
  'group.member_added': t('Added someone to group'),
  'group.member_removed': t('Removed someone from group'),
  'calendar.created': t('Created calendar'),
  'calendar.renamed': t('Renamed a calendar to'),
  'calendar.deleted': t('Deleted calendar'),
  'calendar.access_given': t('Gave access to calendar'),
  'calendar.access_changed': t('Changed access to calendar'),
  'calendar.access_removed': t('Took away access to calendar'),
};

/** The kinds of entry the log can be narrowed to, by the first part of what was done ("user.created"). */
const AUDIT_KINDS: { id: string; label: string; prefixes: string[] }[] = [
  { id: 'people', label: t('People, groups and roles'), prefixes: ['user', 'role', 'group', 'administrator', 'signup', 'agent'] },
  { id: 'shared', label: t('Mailboxes, calendars and address books'), prefixes: ['mailbox', 'calendar', 'address_book', 'team', 'system_mailbox'] },
  { id: 'services', label: t('Services and settings'), prefixes: ['ai', 'firebase', 'microsoft', 'google', 'yahoo', 'directory', 'brandfetch', 'system_smtp', 'smime', 'storage', 'backups', 'audit', 'sign_in', 'two_step', 'mailcow'] },
];

/** How far back the log is shown, in days; 0 for everything loaded. */
const AUDIT_PERIODS = [
  { days: 0, label: t('Any time') },
  { days: 1, label: t('Today') },
  { days: 7, label: t('Past week') },
  { days: 30, label: t('Past month') },
];

/**
 * Everything done here, newest first, as a table that searches and narrows (when, who, what kind); an entry opened
 * shows all it recorded. Downloading it and how long it is kept sit above.
 */
function AuditPage({ me }: { me: User }) {
  const query = useAuditLog();
  const entries = query.data?.pages.flatMap((page) => page.entries) ?? [];
  const canSet = allows(me.permissions, 'roles', 'edit');
  const settings = useAdminSettings(allows(me.permissions, 'roles', 'view'));
  const { setAuditKeep } = useAdminMutations();
  const [text, setText] = useState('');
  const [period, setPeriod] = useState(0);
  const [who, setWho] = useState('');
  const [kind, setKind] = useState('');
  const [open, setOpen] = useState<string>();
  const actors = [...new Set(entries.map((e) => e.actor))].sort();
  const typed = text.trim().toLowerCase();
  const since = period ? (() => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (period - 1)); return d.getTime(); })() : 0;
  const prefixes = AUDIT_KINDS.find((k) => k.id === kind)?.prefixes;
  const label = (e: AuditEntry) => ACTIONS[e.action] ?? e.action;
  const shown = entries.filter(
    (e) =>
      (!since || new Date(e.at).getTime() >= since) &&
      (!who || e.actor === who) &&
      (!prefixes || prefixes.includes(e.action.split('.')[0]!)) &&
      (!typed || [e.actor, e.target, label(e), e.action, ...Object.values(e.detail).map(String)].some((v) => v.toLowerCase().includes(typed))),
  );
  const opened = entries.find((e) => e.id === open);
  const filter = 'h-[34px] rounded-[9px] border border-line-strong bg-panel px-2 text-[13px] text-fg-2 outline-none focus:border-fg-3';

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <a href={withAs('/api/admin/audit/export')} download className="flex h-[34px] items-center rounded-[9px] border border-line-strong px-3 text-[13px] text-fg hover:bg-hover">
          {t('Download as CSV')}
        </a>
        {settings.data && (
          <label className="flex items-center gap-2 text-[13px] text-fg-3">
            {t('Keep entries')}
            <select
              value={settings.data.auditKeepDays ?? ''}
              disabled={!canSet || setAuditKeep.isPending}
              onChange={(e) => setAuditKeep.mutate(e.target.value ? Number(e.target.value) : null)}
              className={filter + ' text-fg disabled:opacity-60'}
            >
              <option value="">{t('For ever')}</option>
              <option value="90">{t('90 days')}</option>
              <option value="365">{t('A year')}</option>
              <option value="730">{t('Two years')}</option>
              <option value="1825">{t('Five years')}</option>
            </select>
          </label>
        )}
        <span className="text-[13px] text-fg-3">{t('Older entries are removed once an hour. Taking a download is itself recorded.')}</span>
      </div>
      {setAuditKeep.error && <ErrorNote>{setAuditKeep.error.message}</ErrorNote>}

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex h-[34px] max-w-[340px] min-w-0 flex-[1_1_220px] items-center gap-2 rounded-[9px] border border-line-strong px-2.5 text-fg-3 focus-within:border-fg-3">
          <SearchIcon size={15} strokeWidth={1.8} className="flex-none" />
          <input type="search" aria-label={t('Search the log')} placeholder={t('Search who, what or which')} value={text} onChange={(e) => setText(e.target.value)} className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-fg-3" />
        </label>
        <select aria-label={t('When')} value={period} onChange={(e) => setPeriod(Number(e.target.value))} className={filter}>
          {AUDIT_PERIODS.map((p) => (
            <option key={p.days} value={p.days}>
              {p.label}
            </option>
          ))}
        </select>
        <select aria-label={t('Who')} value={who} onChange={(e) => setWho(e.target.value)} className={filter}>
          <option value="">{t('Anyone')}</option>
          {actors.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <select aria-label={t('Kind')} value={kind} onChange={(e) => setKind(e.target.value)} className={filter}>
          <option value="">{t('Everything')}</option>
          {AUDIT_KINDS.map((k) => (
            <option key={k.id} value={k.id}>
              {k.label}
            </option>
          ))}
        </select>
      </div>
      {query.isError && <ErrorNote>{query.error.message}</ErrorNote>}

      <div className="overflow-x-auto rounded-xl border border-line">
        <table className="w-full border-collapse text-[13px]">
          <caption className="sr-only">{t('Audit log')}</caption>
          <thead>
            <tr className="bg-panel-2 text-left text-[12px] text-fg-3">
              <th scope="col" className="px-3 py-2.5 font-normal">{t('When')}</th>
              <th scope="col" className="px-3 py-2.5 font-normal max-sm:hidden">{t('Who')}</th>
              <th scope="col" className="px-3 py-2.5 font-normal">{t('What')}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((entry) => (
              <tr key={entry.id} className={'border-t border-line ' + (entry.id === open ? 'bg-selected' : 'hover:bg-hover')}>
                <td className={'px-3 py-2 sm:whitespace-nowrap ' + (entry.id === open ? 'text-fg-2' : 'text-fg-3')}>{dayAndTime(new Date(entry.at))}</td>
                <td className="max-w-[220px] truncate px-3 py-2 max-sm:hidden">{entry.actor}</td>
                <td className="px-3 py-2">
                  <button type="button" onClick={() => setOpen(entry.id)} className="text-left break-words text-fg-2 hover:text-fg">
                    {label(entry)} <span className="font-medium text-fg">{entry.target}</span>
                  </button>
                  {/* On a phone the Who column is left out, so who did it is said here. */}
                  <span className="block truncate text-[12px] text-fg-3 sm:hidden">{entry.actor}</span>
                </td>
              </tr>
            ))}
            {shown.length === 0 && !query.isPending && (
              <tr>
                <td colSpan={3} className="px-4 py-6 text-center text-fg-3">
                  {entries.length === 0 ? t('Nothing has been recorded yet.') : t('Nothing matches.')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {query.hasNextPage && (
        <GhostButton type="button" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()} className="h-10 self-start rounded-[10px] border border-line-strong px-4">
          {query.isFetchingNextPage ? t('Loading') : t('Show older entries')}
        </GhostButton>
      )}
      {opened && (
        <SidePanel title={label(opened)} width="w-[min(460px,100vw)]" onClose={() => setOpen(undefined)}>
          <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[13px]">
            <dt className="text-fg-3">{t('When')}</dt>
            <dd>{dayAndTime(new Date(opened.at))}</dd>
            <dt className="text-fg-3">{t('Who')}</dt>
            <dd className="break-words">{opened.actor}</dd>
            <dt className="text-fg-3">{t('What')}</dt>
            <dd className="break-words">
              {label(opened)} <span className="font-medium">{opened.target}</span>
            </dd>
            {Object.entries(opened.detail).map(([key, value]) => (
              <Fragment key={key}>
                <dt className="break-words text-fg-3">{key}</dt>
                <dd className="font-mono text-[12px] break-words">{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd>
              </Fragment>
            ))}
          </dl>
          <button type="button" onClick={() => { setWho(opened.actor); setOpen(undefined); }} className="self-start text-[13px] text-fg-2 hover:text-fg">
            {t('Everything {who} did', { who: opened.actor })}
          </button>
        </SidePanel>
      )}
    </div>
  );
}

type PageId = 'overview' | 'users' | 'groups' | 'roles' | 'agents' | 'mailboxes' | 'calendars' | 'address-books' | 'sign-in' | 'smime' | 'audit' | 'backups' | 'integrations' | 'password' | 'two-step' | 'passkeys' | 'activity';
type Section = 'main' | 'people' | 'shared' | 'security' | 'connections' | 'account';
const PAGES: { id: PageId; label: string; blurb: string; section: Section; needs?: PermissionArea; Icon?: ComponentType<{ size?: number }> }[] = [
  { id: 'overview', section: 'main', label: t('Overview'), blurb: t('How this Dakiya is doing, and what needs you.'), Icon: HomeIcon },
  { id: 'users', section: 'people', label: t('Users'), blurb: t('Who can sign in to this Dakiya, and what role each has.'), needs: 'users', Icon: ContactsIcon },
  { id: 'groups', section: 'people', label: t('Groups'), blurb: t('Sets of people, to give mailboxes and calendars to all at once.'), needs: 'groups', Icon: BulletListIcon },
  { id: 'roles', section: 'people', label: t('Roles'), blurb: t('Area by area, what people with each role may see and change. A role either runs Dakiya or works with mail, never both.'), needs: 'roles', Icon: ShieldIcon },
  { id: 'agents', section: 'people', label: t('AI agents'), blurb: t('Keys that let an AI agent work with a person\'s mail: every one, made by anyone, and making one for someone.'), needs: 'users', Icon: SparkleIcon },
  { id: 'mailboxes', section: 'shared', label: t('Mailboxes'), blurb: t('The organisation\'s mailboxes, and who is given each.'), needs: 'mailboxes', Icon: InboxIcon },
  { id: 'calendars', section: 'shared', label: t('Calendars'), blurb: t('The organisation\'s shared calendars, and who is given each.'), needs: 'org_calendars', Icon: CalendarIcon },
  { id: 'address-books', section: 'shared', label: t('Address books'), blurb: t('The organisation\'s shared contacts, and who is given each book.'), needs: 'org_contacts', Icon: ContactsIcon },
  { id: 'sign-in', section: 'security', label: t('Sign-in'), blurb: t('The ways people sign in, whether they may sign up themselves, who must use two-step sign-in, and how many tries at signing in are allowed.'), needs: 'roles', Icon: LockIcon },
  { id: 'smime', section: 'security', label: t('S/MIME'), blurb: t('Whether mail must be signed, which authorities to trust, and who has a certificate until when.'), needs: 'users', Icon: ShieldIcon },
  { id: 'audit', section: 'security', label: t('Audit log'), blurb: t('Everything done in these screens, newest first. Entries cannot be changed or removed here, and never include a password or the content of anyone\'s mail.'), needs: 'audit', Icon: NoteIcon },
  { id: 'backups', section: 'security', label: t('Backups'), blurb: t('Copies of the database, its settings and the encryption key, made every night on the server.'), needs: 'roles', Icon: DownloadIcon },
  { id: 'integrations', section: 'connections', label: t('Integrations'), blurb: t('Services Dakiya works with. Each opens in a panel to set up, check or turn off.'), needs: 'roles', Icon: LinkIcon },
  { id: 'password', section: 'account', label: t('Password'), blurb: t('The password you sign in to administration with.') },
  { id: 'two-step', section: 'account', label: t('Two-step sign-in'), blurb: t('A code from your phone as well as your password, so a stolen password alone is not enough.') },
  { id: 'passkeys', section: 'account', label: t('Passkeys'), blurb: t('Sign in with your fingerprint, face or device PIN instead of a password.') },
  { id: 'activity', section: 'account', label: t('Activity'), blurb: t('Where you are signed in, and recent sign-ins and changes to how you sign in.') },
];

/** The menu's groups, each a quiet label over its pages; the first has none. Your account sits apart, at the foot. */
const SECTIONS: { id: Section; label: string }[] = [
  { id: 'main', label: '' },
  { id: 'people', label: t('People') },
  { id: 'shared', label: t('Shared') },
  { id: 'security', label: t('Security') },
  { id: 'connections', label: t('Connections') },
];

/** Pages of a table whose rows open beside it, kept in the address as #page/<id>. */
const PANELLED: PageId[] = ['users', 'groups', 'mailboxes', 'calendars', 'address-books'];
/** The services under Integrations, each once a page of its own: an address naming one (#claude) opens it there. */
const INTEGRATION_IDS = ['microsoft', 'google', 'yahoo', 'directory', 'smtp', 'phones', ...AI_INTEGRATIONS.map((a) => a.id), 'brandfetch'];

/** The page the address names (#ai), so a reload or a bookmark opens it again. */
const pageInAddress = () => decodeURIComponent(location.hash.slice(1));

/** What an address names: a page, or a service under Integrations. */
function readAddress(pages: { id: PageId }[]): { page: PageId; panel?: string } {
  const named = pageInAddress();
  // One user (or group, mailbox, calendar, address book) open beside the list: #users/<id>.
  const [first, second] = named.split('/');
  const listed = pages.find((p) => p.id === first && PANELLED.includes(p.id));
  if (listed && second) return { page: listed.id, panel: second };
  if (INTEGRATION_IDS.includes(named) && pages.some((p) => p.id === 'integrations')) return { page: 'integrations', panel: named };
  // AI help was once one service of its own (#ai): its services are among the rest now.
  if (named === 'ai' && pages.some((p) => p.id === 'integrations')) return { page: 'integrations' };
  return { page: pages.find((p) => p.id === named)?.id ?? pages[0]!.id };
}

/**
 * Finding a page, a service, a person or a mailbox by typing, from anywhere in administration (Ctrl K): the list
 * narrows as one types, arrows and Enter choose.
 */
function Finder({ me, onGo, onClose }: { me: User; onGo: (page: PageId, panel?: string) => void; onClose: () => void }) {
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const users = useAdminUsers();
  const mailboxes = useOrgMailboxes(allows(me.permissions, 'mailboxes', 'view'));
  const open = PAGES.filter((p) => !p.needs || allows(me.permissions, p.needs, 'view'));
  const integrationNames: Record<string, string> = { microsoft: t('Microsoft'), google: t('Google'), yahoo: t('Yahoo'), directory: t('Directory (LDAP)'), smtp: t('Outgoing mail'), phones: t('Phone notifications'), brandfetch: t('Brandfetch'), ...Object.fromEntries(AI_INTEGRATIONS.map((a) => [a.id, aiService(a.provider).label])) };
  type Found = { key: string; label: string; detail: string; go: () => void };
  const all: Found[] = [
    ...open.map((p) => ({ key: 'p' + p.id, label: p.label, detail: t('Page'), go: () => onGo(p.id) })),
    ...(open.some((p) => p.id === 'integrations') ? INTEGRATION_IDS.map((id) => ({ key: 'i' + id, label: integrationNames[id]!, detail: t('Integrations'), go: () => onGo('integrations', id) })) : []),
    ...(allows(me.permissions, 'users', 'view') ? (users.data ?? []).map((u) => ({ key: 'u' + u.id, label: u.email, detail: u.roleName, go: () => onGo('users', u.id) })) : []),
    ...(mailboxes.data ?? []).map((m) => ({ key: 'm' + m.id, label: m.address, detail: t('Mailbox'), go: () => onGo('mailboxes') })),
  ];
  const typed = text.trim().toLowerCase();
  const found = (typed ? all.filter((f) => f.label.toLowerCase().includes(typed) || f.detail.toLowerCase().includes(typed)) : all.filter((f) => f.key.startsWith('p') || f.key.startsWith('i'))).slice(0, 12);
  const choose = (f: Found | undefined) => {
    if (!f) return;
    f.go();
    onClose();
  };
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-scrim p-4 pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={t('Find a person, mailbox or setting')} className="flex w-full max-w-[560px] flex-col overflow-hidden rounded-xl bg-panel-2 text-fg shadow-pop">
        <input
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls="admin-finder-list"
          aria-activedescendant={found[active] ? `admin-found-${active}` : undefined}
          aria-label={t('Find a person, mailbox or setting')}
          placeholder={t('Find a person, mailbox or setting')}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, found.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === 'Enter') choose(found[active]);
            else if (e.key === 'Escape') onClose();
          }}
          className="h-12 border-b border-line bg-transparent px-4 text-[15px] outline-none placeholder:text-fg-3"
        />
        <ul id="admin-finder-list" role="listbox" aria-label={t('Found')} className="flex max-h-[50vh] flex-col overflow-y-auto p-1.5">
          {found.length === 0 && <li className="px-3 py-2.5 text-[13px] text-fg-3">{t('Nothing found.')}</li>}
          {found.map((f, i) => (
            <li
              key={f.key}
              id={`admin-found-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseMove={() => i !== active && setActive(i)}
              onClick={() => choose(f)}
              className={'flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 ' + (i === active ? 'bg-hover' : '')}
            >
              <span className="min-w-0 flex-1 truncate">{f.label}</span>
              <span className="flex-none text-[12px] text-fg-3">{f.detail}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** What someone who runs Dakiya sees instead of mail. */
export function AdminConsole({ user }: { user: User }) {
  // Subscribed so the look follows the saved appearance, as everywhere else.
  usePrefs();
  const pages = PAGES.filter((page) => !page.needs || allows(user.permissions, page.needs, 'view'));
  const [place, setPlace] = useState(() => readAddress(pages));
  const pageId = place.page;
  const [finding, setFinding] = useState(false);
  const [accountOpen, setAccountOpen] = useState(() => PAGES.find((p) => p.id === place.page)?.section === 'account');
  // Kept in the address, so a reload stays on the page (and the service open under Integrations); an address naming another opens it.
  useEffect(() => {
    const named = PANELLED.includes(place.page) && place.panel ? `${place.page}/${place.panel}` : (place.panel ?? place.page);
    if (pageInAddress() !== named) history.replaceState(history.state, '', `#${named}`);
  }, [place]);
  useEffect(() => {
    const follow = () => setPlace(readAddress(PAGES.filter((p) => !p.needs || allows(user.permissions, p.needs, 'view'))));
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, [user.permissions]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setFinding(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const go = (page: PageId, panel?: string) => setPlace(panel ? { page, panel } : { page });
  const page = pages.find((p) => p.id === pageId) ?? pages[0]!;
  // Mailboxes that cannot connect, counted beside Mailboxes in the menu.
  const failing = (useOrgMailboxes(allows(user.permissions, 'mailboxes', 'view')).data ?? []).filter((m) => m.lastError).length;
  const integrations = useIntegrations(user, {
    microsoft: () => <MicrosoftPage me={user} />,
    google: () => <GoogleAdminPage me={user} />,
    yahoo: () => <YahooAdminPage me={user} />,
    directory: () => <DirectoryAdminPage me={user} />,
    smtp: () => <SmtpAdminPage me={user} />,
    phones: () => <FirebaseAdminPage me={user} />,
    ...Object.fromEntries(AI_INTEGRATIONS.map((a) => [a.id, () => <AiServicePage me={user} provider={a.provider} />])),
    brandfetch: () => <BrandfetchAdminPage me={user} />,
  });
  const describe = (entry: AuditEntry) => (
    <>
      {ACTIONS[entry.action] ?? entry.action} <span className="text-fg">{entry.target}</span>
    </>
  );

  let body: ReactNode;
  if (page.id === 'overview') body = <OverviewPage me={user} integrations={integrations} go={(p, panel) => go(p as PageId, panel)} describe={describe} />;
  else if (page.id === 'users') body = <UsersSettings me={user} selected={place.panel} onSelect={(id) => go('users', id)} />;
  else if (page.id === 'groups') body = <GroupsPage me={user} selected={place.panel} onSelect={(id) => go('groups', id)} />;
  else if (page.id === 'mailboxes') body = <MailboxesPage me={user} selected={place.panel} onSelect={(id) => go('mailboxes', id)} />;
  else if (page.id === 'calendars') body = <CalendarsPage me={user} selected={place.panel} onSelect={(id) => go('calendars', id)} />;
  else if (page.id === 'address-books') body = <AddressBooksPage me={user} selected={place.panel} onSelect={(id) => go('address-books', id)} />;
  else if (page.id === 'roles') body = <RolesSettings me={user} />;
  else if (page.id === 'integrations') body = <IntegrationsPage integrations={integrations} open={place.panel} onOpen={(panel) => go('integrations', panel)} />;
  else if (page.id === 'sign-in') body = <SignInRulesPage me={user} integrations={integrations} go={(p, panel) => go(p as PageId, panel)} />;
  else if (page.id === 'smime') body = <SmimeAdminPage me={user} />;
  else if (page.id === 'agents') body = <AgentAdminPage me={user} />;
  else if (page.id === 'audit') body = <AuditPage me={user} />;
  else if (page.id === 'backups') body = <BackupsAdminPage me={user} />;
  else if (page.id === 'two-step') body = <TwoStepSettings user={user} />;
  else if (page.id === 'activity') body = <ActivitySettings />;
  else if (page.id === 'passkeys') body = <PasskeySettings />;
  else body = <PasswordSettings />;

  const navButton = (id: PageId, label: string, Icon?: ComponentType<{ size?: number }>, badge?: number) => (
    <button
      key={id}
      type="button"
      aria-current={id === page.id ? 'page' : undefined}
      onClick={() => go(id)}
      className={'flex h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left whitespace-nowrap ' + (id === page.id ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
    >
      {Icon && <Icon size={16} />}
      <span className={'flex-1 truncate ' + (Icon ? '' : 'pl-[26px]')}>{label}</span>
      {badge ? (
        <span className="text-[12px] text-important" aria-label={tn(badge, 'one failing', '{n} failing')}>
          {badge}
        </span>
      ) : null}
    </button>
  );
  const accountPages = pages.filter((p) => p.section === 'account');
  const signIns = useSignIns();

  return (
    <div className="flex h-dvh bg-bg pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] text-fg max-sm:flex-col">
      <div className="flex flex-none flex-col gap-4 p-3 sm:w-[248px]">
        <div className="flex items-center gap-2.5 px-2 pt-1">
          <span aria-hidden="true" className="flex size-7 flex-none items-center justify-center rounded-lg bg-primary text-on-primary">
            <MailIcon size={16} />
          </span>
          <span className="flex flex-col">
            <span className="text-[15px] font-semibold tracking-[-0.01em]">{t('Dakiya')}</span>
            <span className="text-[12px] text-fg-3">{t('Administration')}</span>
          </span>
        </div>
        <button
          type="button"
          onClick={() => setFinding(true)}
          aria-keyshortcuts="Control+K"
          className="flex h-9 flex-none items-center gap-2 rounded-[10px] border border-line px-2.5 text-left text-[13px] text-fg-3 hover:border-line-strong hover:text-fg-2 max-sm:hidden"
        >
          <SearchIcon size={15} strokeWidth={1.8} />
          <span className="min-w-0 flex-1 truncate" title={t('Find a person, mailbox or setting')}>
            {t('Find a person, mailbox or setting')}
          </span>
          <kbd aria-hidden="true" className="rounded-[5px] border border-line-strong px-1.5 font-sans text-[11px]">
            Ctrl K
          </kbd>
        </button>
        <nav aria-label={t('Administration')} className="flex min-h-0 flex-1 flex-col gap-3">
        {/* Each group under a quiet label; on a phone, every page in one row. */}
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto max-sm:hidden">
          {SECTIONS.map((section) => {
            const inside = pages.filter((p) => p.section === section.id);
            if (inside.length === 0) return null;
            return (
              <div key={section.id} className="flex flex-col gap-px">
                {section.label && <span className="px-2.5 pb-1 text-[12px] text-fg-3">{section.label}</span>}
                {inside.map((p) => navButton(p.id, p.label, p.Icon, p.id === 'mailboxes' ? failing : undefined))}
              </div>
            );
          })}
        </div>
        <div className="flex gap-1 overflow-x-auto sm:hidden">
          {pages.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-current={id === page.id ? 'page' : undefined}
              onClick={() => go(id)}
              className={'flex h-10 flex-none items-center rounded-lg px-2.5 whitespace-nowrap ' + (id === page.id ? 'bg-selected text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
            >
              {label}
            </button>
          ))}
        </div>
        {/* One's own: who this is, opening one's password, two-step sign-in, passkeys and activity. */}
        <div className="flex flex-col gap-px border-t border-line pt-2 max-sm:hidden">
          <button
            type="button"
            aria-expanded={accountOpen}
            title={t('Your account')}
            onClick={() => setAccountOpen(!accountOpen)}
            className={'flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-hover ' + (page.section === 'account' && !accountOpen ? 'bg-selected' : '')}
          >
            <SignInPicture url={user.photoUrl} email={user.email} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[13px] font-medium text-fg">{user.email}</span>
              <span className="truncate text-[12px] text-fg-2">{user.role.name}</span>
            </span>
            <ChevronDownIcon size={14} className={'flex-none text-fg-3 transition-transform ' + (accountOpen ? 'rotate-180' : '')} />
          </button>
          {accountOpen && accountPages.map((p) => navButton(p.id, p.label))}
        </div>
        </nav>
        {/* Everyone signed in in this browser: switch this tab, open one beside it, add one, sign out. */}
        <div className="max-sm:hidden">
          <AccountMenu user={user} placement="up" named={false} wrapperClassName="relative" className="flex h-9 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
            <span className="flex flex-none -space-x-1.5">
              {(signIns.data ?? [{ id: user.id, email: user.email, photoUrl: user.photoUrl }]).slice(0, 4).map((s) => (
                <span key={s.id} className="rounded-full ring-2 ring-bg">
                  <SignInPicture url={s.photoUrl} email={s.email} size={20} />
                </span>
              ))}
            </span>
            <span className="flex-1">{t('Accounts')}</span>
            <ChevronDownIcon size={14} className="flex-none rotate-180 text-fg-3" />
          </AccountMenu>
        </div>
      </div>
      <main className="flex min-h-0 min-w-0 flex-1 p-2 max-sm:p-0 sm:pl-0">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto rounded-[14px] border border-line bg-panel max-sm:rounded-none max-sm:border-0">
          <div className={'flex w-full flex-col gap-6 p-8 max-sm:p-5 ' + (['overview', 'integrations', 'users', 'groups', 'mailboxes', 'calendars', 'address-books', 'roles', 'audit', 'smime', 'agents'].includes(page.id) ? 'max-w-[1180px]' : 'max-w-[880px]')}>
            <header className="flex flex-wrap items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <h1 className="text-[22px] leading-tight font-semibold tracking-[-0.03em]">{page.label}</h1>
                <p className="text-fg-3">{page.blurb}</p>
              </div>
              <span className="sm:hidden">
                <AccountMenu user={user} placement="down" className="h-9 flex-none rounded-lg px-3 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
                  {t('Accounts')}
                </AccountMenu>
              </span>
            </header>
            {/* Under the page's h1, the headings above its cards are h2. */}
            <HeadingLevel.Provider value={2}>{body}</HeadingLevel.Provider>
          </div>
        </div>
      </main>
      {finding && <Finder me={user} onGo={go} onClose={() => setFinding(false)} />}
    </div>
  );
}
