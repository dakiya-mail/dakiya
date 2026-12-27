import { allows, type AuditEntry, type ManagedAgentToken, type ManagedUser, type PermissionArea, type SmimeAdminOverview, type User } from '@dakiya/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, type ReactNode } from 'react';
import { useAiSettings } from '../lib/ai';
import { AI_INTEGRATIONS, aiService } from './AiAdmin';
import { request, useAdminSettings, useAdminUsers, useAuditLog, useGroups, useMicrosoftSettings, useOrgMailboxes } from '../lib/api';
import { dayAndTime } from '../lib/format';
import { t, tn } from '../lib/i18n';
import { CloseIcon } from './icons';
import { useBackups } from './BackupsAdmin';
import { HeadingLevel } from './settings-ui';
import { ErrorNote } from './ui';

/** How a service stands: set up and working, off (nothing asked of it), or wanting someone's attention. */
export type ServiceState = 'on' | 'off' | 'attention';

export interface Integration {
  id: string;
  label: string;
  blurb: string;
  group: 'sign-in' | 'sending' | 'ai' | 'help';
  /** A short mark for its card, in place of a logo. */
  mark: string;
  state: ServiceState;
  /** What its state is, in a word or two: "Set up", "Off", "Claude". */
  stateLabel: string;
  /** Its settings, as they were on a page of their own. */
  render: () => ReactNode;
}

const GROUPS: { id: Integration['group']; label: string }[] = [
  { id: 'sign-in', label: t('Signing in and connecting mail') },
  { id: 'sending', label: t('Sending and notifying') },
  { id: 'ai', label: t('AI help') },
  { id: 'help', label: t('Sender pictures') },
];

/**
 * Each service Dakiya works with and how it stands, read with the same queries its settings use, so opening one shows
 * what the card said. Only for someone whose role may see these settings.
 */
export function useIntegrations(me: User, pages: Record<string, () => ReactNode>): Integration[] {
  const may = allows(me.permissions, 'roles', 'view');
  const settings = (id: string) => ({ queryKey: ['admin', id], queryFn: () => request<Record<string, unknown>>('GET', `/api/admin/settings/${id}`), enabled: may });
  const microsoft = useMicrosoftSettings();
  const google = useQuery(settings('google'));
  const yahoo = useQuery(settings('yahoo'));
  const directory = useQuery(settings('directory'));
  const smtp = useQuery(settings('smtp'));
  const firebase = useQuery(settings('firebase'));
  const brandfetch = useQuery(settings('brandfetch'));
  const ai = useAiSettings();
  const admin = useAdminSettings(may);
  if (!may) return [];
  const known = (q: { data?: unknown }) => q.data !== undefined;
  const setUp = (yes: boolean | undefined, loaded: boolean): Pick<Integration, 'state' | 'stateLabel'> =>
    !loaded ? { state: 'off', stateLabel: '…' } : yes ? { state: 'on', stateLabel: t('Set up') } : { state: 'off', stateLabel: t('Off') };
  const sending: Pick<Integration, 'state' | 'stateLabel'> = !known(smtp)
    ? { state: 'off', stateLabel: '…' }
    : smtp.data?.smtp
      ? { state: 'on', stateLabel: t('Set up') }
      : admin.data?.canSendMail
        ? { state: 'on', stateLabel: t('Through a mailbox') }
        : { state: 'attention', stateLabel: t('Not set up') };
  // Each AI service a card of its own: the one that answers everyone, one set up to answer when chosen, or neither.
  const aiCards: Omit<Integration, 'render'>[] = AI_INTEGRATIONS.map(({ id, provider, mark }) => {
    const service = aiService(provider);
    return {
      id,
      group: 'ai',
      mark,
      label: service.label,
      blurb:
        provider === 'ollama'
          ? t('Summaries, drafted replies and rewriting from models on a server of your own. Mail goes nowhere else.')
          : t('Summaries, drafted replies and rewriting from {by}. Use is billed to its account.', { by: service.by }),
      ...(!known(ai)
        ? setUp(false, false)
        : ai.data?.provider === provider
          ? { state: 'on' as const, stateLabel: t('Answering') }
          : setUp(Boolean(ai.data?.services[provider]), true)),
    };
  });
  const list: Omit<Integration, 'render'>[] = [
    { id: 'microsoft', group: 'sign-in', mark: 'Ms', label: t('Microsoft'), blurb: t('People connect Outlook.com and Microsoft 365 mailboxes by signing in with Microsoft.'), ...setUp(Boolean(microsoft.data?.clientId), known(microsoft)) },
    { id: 'google', group: 'sign-in', mark: 'G', label: t('Google'), blurb: t('Sign in with Google, and keep Google contacts and calendars in step.'), ...setUp(Boolean(google.data?.clientId), known(google)) },
    { id: 'yahoo', group: 'sign-in', mark: 'Y', label: t('Yahoo'), blurb: t('Add a Yahoo mailbox by signing in with Yahoo, without an app password.'), ...setUp(Boolean(yahoo.data?.clientId), known(yahoo)) },
    { id: 'directory', group: 'sign-in', mark: 'LD', label: t('Directory (LDAP)'), blurb: t('Sign in with work names and passwords; roles and groups from the directory.'), ...setUp(Boolean(directory.data?.directory), known(directory)) },
    { id: 'smtp', group: 'sending', mark: '@', label: t('Outgoing mail'), blurb: t('The SMTP server for password resets, welcome messages and reminders.'), ...sending },
    { id: 'phones', group: 'sending', mark: 'Fb', label: t('Phone notifications'), blurb: t('New mail and reminders on Android with the app closed, through Firebase.'), ...setUp(Boolean(firebase.data?.projectId), known(firebase)) },
    ...aiCards,
    { id: 'brandfetch', group: 'help', mark: 'Bf', label: t('Brandfetch'), blurb: t('Company logos for senders. Off for each person until they turn it on.'), ...setUp(Boolean(brandfetch.data?.clientId), known(brandfetch)) },
  ];
  return list.filter((i) => pages[i.id]).map((i) => ({ ...i, render: pages[i.id]! }));
}

/** Whether someone signs in with more than a password: a code from an authenticator app, or a passkey. */
export const hasTwoStep = (user: Pick<ManagedUser, 'twoStep' | 'passkeys'>) => user.twoStep || user.passkeys > 0;

/** The dot that says how something stands; colour from the theme only. */
export function StateDot({ state }: { state: ServiceState | 'problem' }) {
  const colour = state === 'on' ? 'bg-accent' : state === 'off' ? 'bg-line-strong' : state === 'attention' ? 'bg-flag' : 'bg-important';
  return <span aria-hidden="true" className={'inline-block size-[7px] flex-none rounded-full ' + colour} />;
}

const button = 'flex h-8 flex-none items-center rounded-lg border border-line-strong px-3 text-[13px] text-fg hover:bg-hover';
const primary = 'flex h-8 flex-none items-center rounded-lg bg-primary px-3 text-[13px] font-medium text-on-primary hover:opacity-90';

/** Each service as a card, grouped; one opened shows its settings in a panel over the page. */
export function IntegrationsPage({ integrations, open, onOpen }: { integrations: Integration[]; open: string | undefined; onOpen: (id: string | undefined) => void }) {
  const shown = integrations.find((i) => i.id === open);
  return (
    <div className="flex flex-col gap-7">
      {GROUPS.map((group) => {
        const inside = integrations.filter((i) => i.group === group.id);
        if (inside.length === 0) return null;
        return (
          <section key={group.id} aria-labelledby={`integrations-${group.id}`} className="flex flex-col gap-2.5">
            <h2 id={`integrations-${group.id}`} className="text-[15px] font-semibold">
              {group.label}
            </h2>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-3">
              {inside.map((item) => (
                <article key={item.id} aria-labelledby={`integration-${item.id}`} className="flex flex-col gap-2.5 rounded-xl border border-line bg-panel-2 p-4">
                  <div className="flex items-center gap-2.5">
                    <span aria-hidden="true" className="flex size-8 flex-none items-center justify-center rounded-lg bg-selected text-[12px] font-semibold text-fg-2">
                      {item.mark}
                    </span>
                    <h3 id={`integration-${item.id}`} className="min-w-0 flex-1 text-[14px] font-semibold">
                      {item.label}
                    </h3>
                    <span className="flex flex-none items-center gap-1.5 text-[12px] text-fg-3">
                      <StateDot state={item.state} />
                      {item.stateLabel}
                    </span>
                  </div>
                  <p className="flex-1 text-[13px] text-fg-3">{item.blurb}</p>
                  <div>
                    <button type="button" aria-label={t('{action}: {name}', { action: item.state === 'on' ? t('Manage') : t('Set up'), name: item.label })} onClick={() => onOpen(item.id)} className={item.state === 'on' ? button : primary}>
                      {item.state === 'on' ? t('Manage') : t('Set up')}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        );
      })}
      {shown && <SidePanel title={shown.label} onClose={() => onOpen(undefined)}>{shown.render()}</SidePanel>}
    </div>
  );
}

/** A panel over the right of the page, for settings opened from a list; Escape or the scrim closes it. */
export function SidePanel({ title, onClose, children, width = 'w-[min(720px,100vw)]' }: { title: string; onClose: () => void; children: ReactNode; width?: string }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      before?.focus?.();
    };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button type="button" aria-label={t('Close {name}', { name: title })} tabIndex={-1} onClick={onClose} className="absolute inset-0 cursor-default bg-scrim" />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="side-panel-title"
        tabIndex={-1}
        className={'relative flex h-full max-w-full flex-col overflow-y-auto border-l border-line bg-panel shadow-pop outline-none ' + width}
      >
        <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-line bg-panel px-6 py-4">
          <h2 id="side-panel-title" className="min-w-0 flex-1 text-[17px] font-semibold">
            {title}
          </h2>
          <button type="button" aria-label={t('Close')} onClick={onClose} className="flex size-8 items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg">
            <CloseIcon size={14} strokeWidth={1.8} />
          </button>
        </div>
        <div className="flex flex-col gap-5 p-6">
          <HeadingLevel.Provider value={3}>{children}</HeadingLevel.Provider>
        </div>
      </div>
    </div>
  );
}

interface Attention {
  key: string;
  state: 'problem' | 'attention';
  title: string;
  detail: string;
  action: string;
  go: () => void;
}

const DAY_MS = 86_400_000;
/** "a@x, b@x and 3 more": the first few of a list, for a line under a title. */
const firstFew = (items: string[]) => items.slice(0, 3).join(', ') + (items.length > 3 ? ' ' + tn(items.length - 3, 'and one more', 'and {n} more') : '');

/**
 * The first page: what needs someone's attention (mailboxes that cannot connect, people without two-step sign-in
 * where it is required, Dakiya unable to send its own mail, S/MIME certificates and AI agent keys ended or ending
 * within a month, people added a week or more ago who have never signed in), a few counts, the latest changes and how each service
 * stands. Each part only for those whose role may see it.
 */
export function OverviewPage({ me, integrations, go, describe }: {
  me: User;
  integrations: Integration[];
  /** Opens a page of administration (and, for Integrations, one service in it). */
  go: (page: string, panel?: string) => void;
  /** An audit entry in words, as the Audit log says it. */
  describe: (entry: AuditEntry) => ReactNode;
}) {
  const may = (area: PermissionArea) => allows(me.permissions, area, 'view');
  const users = useAdminUsers();
  const mailboxes = useOrgMailboxes(may('mailboxes'));
  const groups = useGroups(may('groups'));
  const settings = useAdminSettings(may('roles'));
  const audit = useAuditLog();
  // The same lists, under the same keys, as the S/MIME and AI agents pages.
  const smime = useQuery({ queryKey: ['admin', 'smime'], queryFn: () => request<SmimeAdminOverview>('GET', '/api/admin/smime'), enabled: may('users') });
  const agents = useQuery({ queryKey: ['admin', 'agents'], queryFn: async () => (await request<{ agents: ManagedAgentToken[] }>('GET', '/api/admin/agents')).agents, enabled: may('users') });
  const backups = useBackups(may('roles'));
  const now = Date.now();

  const people = may('users') ? (users.data ?? []) : [];
  const boxes = may('mailboxes') ? (mailboxes.data ?? []) : [];
  const failing = boxes.filter((m) => m.lastError);
  const require = settings.data?.requireTwoStep ?? 'none';
  const withoutTwoStep = people.filter((u) => !u.disabled && !hasTwoStep(u) && (require === 'everyone' || (require === 'administrators' && u.administrative)));
  const smtp = integrations.find((i) => i.id === 'smtp');
  // Certificates not revoked (that is said on the S/MIME page) that have ended or end within a month.
  const certificates = may('users') ? (smime.data?.certificates ?? []).filter((c) => !c.revoked) : [];
  const certificatesEnded = certificates.filter((c) => new Date(c.notAfter).getTime() < now);
  const certificatesEnding = certificates.filter((c) => { const left = new Date(c.notAfter).getTime() - now; return left >= 0 && left < 30 * DAY_MS; });
  const keysEnding = (may('users') ? (agents.data ?? []) : []).filter((a) => a.expiresAt && new Date(a.expiresAt).getTime() - now < 14 * DAY_MS);
  const neverSignedIn = people.filter((u) => !u.disabled && !u.lastSignInAt && now - new Date(u.createdAt).getTime() > 7 * DAY_MS);

  const attention: Attention[] = [
    ...(failing.length > 0
      ? [{
          key: 'mailboxes',
          state: 'problem' as const,
          title: tn(failing.length, 'A mailbox cannot connect', '{n} mailboxes cannot connect'),
          detail: failing.slice(0, 3).map((m) => `${m.address}: ${m.lastError}`).join(' · '),
          action: t('Open mailboxes'),
          go: () => go('mailboxes'),
        }]
      : []),
    ...(may('roles') && backups.data?.managed && (backups.data.state === 'failed' || backups.data.state === 'overdue')
      ? [{
          key: 'backups',
          state: 'problem' as const,
          title: backups.data.state === 'failed' ? t('The last backup did not work') : t('The last backup is more than a day old'),
          detail: backups.data.lastGood ? t('Last good one: {when}.', { when: dayAndTime(new Date(backups.data.lastGood.startedAt)) }) : t('There is no good one yet.'),
          action: t('Open backups'),
          go: () => go('backups'),
        }]
      : []),
    ...((may('roles') ? (backups.data?.copies ?? []) : []).some((c) => !c.ok)
      ? [{
          key: 'backup-copy',
          state: 'problem' as const,
          title: t('The second copy of the backups is not working'),
          detail: t('The backups on the server itself are not affected.'),
          action: t('Open backups'),
          go: () => go('backups'),
        }]
      : []),
    ...(withoutTwoStep.length > 0
      ? [{
          key: 'two-step',
          state: 'attention' as const,
          title: tn(withoutTwoStep.length, 'One person still has no two-step sign-in', '{n} people still have no two-step sign-in'),
          detail: t('It is required of them; they will be asked to set it up when they next sign in.') + ' ' + withoutTwoStep.slice(0, 3).map((u) => u.email).join(', '),
          action: t('See who'),
          go: () => go('users'),
        }]
      : []),
    ...(certificatesEnded.length + certificatesEnding.length > 0
      ? [{
          key: 'smime',
          state: certificatesEnded.length ? ('problem' as const) : ('attention' as const),
          title: certificatesEnded.length
            ? tn(certificatesEnded.length, 'An S/MIME certificate has ended', '{n} S/MIME certificates have ended')
            : tn(certificatesEnding.length, 'An S/MIME certificate ends within a month', '{n} S/MIME certificates end within a month'),
          detail: t('Their owners add a new one under Settings, Security, S/MIME.') + ' ' + firstFew([...certificatesEnded, ...certificatesEnding].map((c) => c.userEmail)),
          action: t('Open S/MIME'),
          go: () => go('smime'),
        }]
      : []),
    ...(keysEnding.length > 0
      ? [{
          key: 'agents',
          state: 'attention' as const,
          title: tn(keysEnding.length, 'An AI agent key stops working within two weeks', '{n} AI agent keys stop working within two weeks'),
          detail: t('An agent using one loses its way in to the mail; a new key is made for it on the AI agents page.') + ' ' + firstFew(keysEnding.map((a) => `${a.name} (${a.userEmail})`)),
          action: t('Open AI agents'),
          go: () => go('agents'),
        }]
      : []),
    ...(neverSignedIn.length > 0
      ? [{
          key: 'never',
          state: 'attention' as const,
          title: tn(neverSignedIn.length, 'One person added a week ago or more has never signed in', '{n} people added a week ago or more have never signed in'),
          detail: t('They may not have had their invitation, or no longer need a user.') + ' ' + firstFew(neverSignedIn.map((u) => u.email)),
          action: t('See who'),
          go: () => go('users'),
        }]
      : []),
    ...(smtp?.state === 'attention'
      ? [{ key: 'smtp', state: 'attention' as const, title: t('Dakiya cannot send its own mail'), detail: t('Welcome messages and password resets cannot be sent until Outgoing mail is set up, or a mailbox is chosen to send from.'), action: t('Set it up'), go: () => go('integrations', 'smtp') }]
      : []),
  ];

  const loaded = (!may('users') || users.data) && (!may('mailboxes') || mailboxes.data) && (!may('roles') || settings.data);
  const stats = [
    ...(may('users') ? [{ label: t('People'), value: people.length, note: tn(people.filter((u) => u.disabled).length, 'one disabled', '{n} disabled'), page: 'users' }] : []),
    ...(may('mailboxes') ? [{ label: t('Mailboxes'), value: boxes.length, note: failing.length ? tn(failing.length, 'one failing', '{n} failing') : t('All in step'), page: 'mailboxes' }] : []),
    ...(may('groups') ? [{ label: t('Groups'), value: groups.data?.length ?? 0, note: t('To give things to many at once'), page: 'groups' }] : []),
    ...(may('users') ? [{ label: t('Without two-step sign-in'), value: people.filter((u) => !u.disabled && !hasTwoStep(u)).length, note: t('Of those who can sign in'), page: 'users' }] : []),
  ];
  const recent = (audit.data?.pages[0]?.entries ?? []).slice(0, 6);

  return (
    <div className="flex flex-col gap-7">
      <section aria-labelledby="overview-attention" className="flex flex-col gap-2.5">
        <h2 id="overview-attention" className="text-[15px] font-semibold">
          {t('Needs attention')}
        </h2>
        {attention.length === 0 ? (
          <p className="rounded-xl border border-line px-4 py-3.5 text-[13px] text-fg-3">{loaded ? t('Nothing needs you now.') : t('Loading')}</p>
        ) : (
          <ul className="flex flex-col rounded-xl border border-line">
            {attention.map((item) => (
              <li key={item.key} className="flex flex-wrap items-center gap-3.5 border-b border-line px-4 py-3.5 last:border-b-0">
                <StateDot state={item.state} />
                <span className="flex min-w-0 flex-[1_1_300px] flex-col gap-0.5">
                  <span className="font-medium">{item.title}</span>
                  <span className="text-[13px] break-words text-fg-3">{item.detail}</span>
                </span>
                <button type="button" onClick={item.go} className={button}>
                  {item.action}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {stats.length > 0 && (
        <section aria-label={t('At a glance')} className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-3">
          {stats.map((s) => (
            <button key={s.label} type="button" onClick={() => go(s.page)} className="flex flex-col gap-1.5 rounded-xl border border-line bg-panel-2 p-4 text-left hover:bg-hover">
              <span className="text-[13px] text-fg-3">{s.label}</span>
              <span className="text-[26px] leading-none font-semibold tracking-[-0.03em]">{loaded ? s.value : '–'}</span>
              <span className="text-[12px] text-fg-3">{s.note}</span>
            </button>
          ))}
        </section>
      )}

      <div className="flex flex-wrap gap-6">
        {may('audit') && (
          <section aria-labelledby="overview-recent" className="flex min-w-0 flex-[3_1_420px] flex-col gap-1.5">
            <div className="flex items-baseline gap-2.5">
              <h2 id="overview-recent" className="flex-1 text-[15px] font-semibold">
                {t('Recent changes')}
              </h2>
              <button type="button" onClick={() => go('audit')} className="text-[13px] text-fg-2 hover:text-fg">
                {t('Audit log')}
              </button>
            </div>
            {audit.error && <ErrorNote>{audit.error.message}</ErrorNote>}
            {recent.length === 0 && !audit.isPending && <p className="text-[13px] text-fg-3">{t('Nothing has been recorded yet.')}</p>}
            <ul className="flex flex-col">
              {recent.map((entry) => (
                <li key={entry.id} className="flex gap-3 border-b border-line py-2.5 text-[13px]">
                  <span className="w-[130px] flex-none text-fg-3">{dayAndTime(new Date(entry.at))}</span>
                  <span className="min-w-0 flex-1 break-words text-fg-2">
                    <span className="text-fg">{entry.actor}</span> {describe(entry)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {integrations.length > 0 && (
          <section aria-labelledby="overview-connections" className="flex min-w-0 flex-[2_1_280px] flex-col gap-1.5">
            <div className="flex items-baseline gap-2.5">
              <h2 id="overview-connections" className="flex-1 text-[15px] font-semibold">
                {t('Connections')}
              </h2>
              <button type="button" onClick={() => go('integrations')} className="text-[13px] text-fg-2 hover:text-fg">
                {t('Integrations')}
              </button>
            </div>
            <ul className="flex flex-col">
              {integrations.map((item) => (
                <li key={item.id}>
                  <button type="button" onClick={() => go('integrations', item.id)} className="flex w-full items-center gap-2.5 border-b border-line py-2.5 text-left text-[13px] hover:text-fg">
                    <span className="flex-1">{item.label}</span>
                    <StateDot state={item.state} />
                    <span className="w-[120px] text-fg-3">{item.stateLabel}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
