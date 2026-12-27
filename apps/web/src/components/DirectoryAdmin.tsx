import { allows, type ServerSettings, type User } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { request, useAdminRoles, useGroups } from '../lib/api';
import { ServerFields } from './AddAccountDialog';
import { TrashIcon } from './icons';
import { AddRow, Badge, Card, CardRow, Confirm, GroupHeading, QuietButton, RowIconButton } from './settings-ui';
import { ErrorNote, Field, PrimaryButton, masked, notForPasswordManagers } from './ui';
import { t, tn } from '../lib/i18n';

interface Mapping {
  group: string;
  roleId?: string | undefined;
  groupId?: string | undefined;
}

interface Saved {
  url: string;
  startTls: boolean;
  bindDn: string;
  baseDn: string;
  userFilter: string;
  emailAttribute: string;
  nameAttribute: string;
  idAttribute: string;
  groupBaseDn: string;
  mappings: Mapping[];
  defaultRoleId: string | null;
  linkExisting: boolean;
  caCert: string;
  /** Who goes in its address book. */
  peopleFilter: string;
  /** The picture beside each of its people's sign-ins. */
  pictures: 'locked' | 'fallback' | 'own';
  /** The mail server that uses the directory too, where each person's mailbox is connected; null for none. */
  mailbox: Mailbox | null;
}

interface Mailbox {
  imap: ServerSettings;
  smtp: ServerSettings;
  /** What the mail server knows them by: their email, or what they type to sign in. */
  username: 'email' | 'login';
}

const NEW_MAILBOX: Mailbox = { imap: { host: '', port: 993, security: 'tls' }, smtp: { host: '', port: 465, security: 'tls' }, username: 'email' };

interface Tried {
  found: boolean;
  person?: { dn: string; email: string; name: string; groups: string[]; disabled: boolean };
  roleId?: string | null;
  groupIds?: string[];
  user?: 'new' | 'linked' | 'same_email';
}

/** Where each kind of directory keeps what Dakiya needs. */
const PRESETS = {
  openldap: { label: 'OpenLDAP', userFilter: '(&(objectClass=inetOrgPerson)(|(uid={login})(mail={login})))', peopleFilter: '(&(objectClass=inetOrgPerson)(mail=*))', emailAttribute: 'mail', nameAttribute: 'cn', idAttribute: 'entryUUID' },
  freeipa: { label: 'FreeIPA', userFilter: '(&(objectClass=person)(|(uid={login})(mail={login})))', peopleFilter: '(&(objectClass=person)(mail=*)(!(nsAccountLock=TRUE)))', emailAttribute: 'mail', nameAttribute: 'displayName', idAttribute: 'ipaUniqueID' },
  ad: {
    label: 'Active Directory',
    userFilter: '(&(objectCategory=person)(objectClass=user)(|(sAMAccountName={login})(userPrincipalName={login})(mail={login})))',
    peopleFilter: '(&(objectCategory=person)(objectClass=user)(mail=*)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))',
    emailAttribute: 'mail',
    nameAttribute: 'displayName',
    idAttribute: 'objectGUID',
  },
} as const;

const EMPTY: Saved = {
  url: 'ldaps://',
  startTls: false,
  bindDn: '',
  baseDn: '',
  ...{ userFilter: PRESETS.openldap.userFilter, peopleFilter: PRESETS.openldap.peopleFilter, emailAttribute: 'mail', nameAttribute: 'cn', idAttribute: 'entryUUID' },
  groupBaseDn: '',
  mappings: [],
  defaultRoleId: null,
  linkExisting: false,
  caCert: '',
  pictures: 'fallback',
  mailbox: null,
};

const select = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none focus:border-fg-3';
const area = 'min-h-24 w-full resize-y rounded-[10px] border border-line-strong bg-panel-2 px-2.5 py-2 font-mono text-[13px] text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';

/**
 * Administration › Sign-in services › Directory: people sign in with their organisation's directory (LDAP), which
 * keeps their password; its groups give roles and Dakiya groups. The service account's password is never shown again.
 */
export function DirectoryAdminPage({ me }: { me: User }) {
  const client = useQueryClient();
  const key = ['admin', 'directory'];
  const query = useQuery({ queryKey: key, queryFn: () => request<{ directory: Saved | null; addressBook: { id: string; name: string; contacts: number } | null; users: number; mailboxes?: number }>('GET', '/api/admin/settings/directory') });
  const roles = useAdminRoles(true).data ?? [];
  const groups = useGroups().data ?? [];
  const refresh = () => {
    void client.invalidateQueries({ queryKey: key });
    void client.invalidateQueries({ queryKey: ['admin'] });
  };
  const save = useMutation({ mutationFn: (body: Saved & { bindPassword?: string; addressBook: boolean }) => request('PUT', '/api/admin/settings/directory', body), onSuccess: refresh });
  const remove = useMutation({ mutationFn: () => request('DELETE', '/api/admin/settings/directory'), onSuccess: refresh });
  const tryIt = useMutation({ mutationFn: (login: string) => request<Tried>('POST', '/api/admin/settings/directory/test', { login }) });
  const check = useMutation({ mutationFn: () => request<{ checked: number; disabled: number; contacts?: number }>('POST', '/api/admin/settings/directory/sync'), onSuccess: refresh });
  const saved = query.data?.directory ?? null;
  const canEdit = allows(me.permissions, 'roles', 'edit');

  const [edits, setEdits] = useState<Partial<Saved>>({});
  const [password, setPassword] = useState('');
  const [keepBook, setKeepBook] = useState<boolean>();
  const book = query.data?.addressBook ?? null;
  const bookOn = keepBook ?? book !== null;
  const [removing, setRemoving] = useState(false);
  const [login, setLogin] = useState('');
  const shown: Saved = { ...EMPTY, ...saved, ...edits };
  const set = (patch: Partial<Saved>) => setEdits((e) => ({ ...e, ...patch }));
  const setMapping = (index: number, patch: Partial<Mapping>) => set({ mappings: shown.mappings.map((m, i) => (i === index ? { ...m, ...patch } : m)) });
  // The kept password goes only to the server and account it was given for: pointed elsewhere, it is asked again.
  const keepsPassword = saved !== null && saved.url === shown.url.trim() && saved.bindDn === shown.bindDn.trim();
  const insecure = shown.url.trim().startsWith('ldap://') && !shown.startTls;
  const mailbox = shown.mailbox;
  const mailboxReady = !mailbox || (mailbox.imap.host.trim() && mailbox.imap.port && mailbox.smtp.host.trim() && mailbox.smtp.port);
  const ready = /^ldaps?:\/\/.+/.test(shown.url.trim()) && shown.bindDn.trim() && shown.baseDn.trim() && shown.userFilter.includes('{login}') && (password || keepsPassword) && mailboxReady;
  const roleName = (id: string | null | undefined) => roles.find((r) => r.id === id)?.name;
  const groupName = (id: string) => groups.find((g) => g.id === id)?.name ?? id;
  const newcomers = roles.find((r) => r.isDefault);

  return (
    <div className="flex flex-col gap-7">
      <p className="text-fg-3">
        {t('People sign in to Dakiya with the name and password they use at work, kept in your organisation\'s directory (OpenLDAP, FreeIPA, Active Directory or another LDAP directory). Dakiya asks the directory each time, and keeps their password only to connect their mailbox, if you choose that below. The first time someone signs in, a user is made for them; the directory\'s groups can give their role and Dakiya groups, and someone disabled or removed there is disabled here within a quarter of an hour. Users made here, you among them, keep signing in with their own password.')}
      </p>

      <section className="flex flex-col gap-3">
        <GroupHeading aside={query.data && (saved ? <Badge strong>{t('Set up')}</Badge> : <Badge>{t('Not set up')}</Badge>)}>{t('The directory')}</GroupHeading>
        <Card>
          <form
            className="flex flex-col gap-4 p-4"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(
                {
                  ...shown,
                  url: shown.url.trim(),
                  bindDn: shown.bindDn.trim(),
                  baseDn: shown.baseDn.trim(),
                  groupBaseDn: shown.groupBaseDn.trim(),
                  mappings: shown.mappings.filter((m) => m.group.trim()).map((m) => ({ group: m.group.trim(), ...(m.roleId ? { roleId: m.roleId } : {}), ...(m.groupId ? { groupId: m.groupId } : {}) })),
                  ...(password ? { bindPassword: password } : {}),
                  addressBook: bookOn,
                  peopleFilter: bookOn ? shown.peopleFilter.trim() : '',
                  mailbox: mailbox ? { ...mailbox, imap: { ...mailbox.imap, host: mailbox.imap.host.trim() }, smtp: { ...mailbox.smtp, host: mailbox.smtp.host.trim() } } : null,
                },
                { onSuccess: () => { setPassword(''); setEdits({}); setKeepBook(undefined); } },
              );
            }}
          >
            {canEdit && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] text-fg-3">{t('Start from:')}</span>
                {Object.values(PRESETS).map(({ label, ...preset }) => (
                  <QuietButton key={label} onClick={() => set(preset)}>
                    {label}
                  </QuietButton>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-end gap-3">
              <Field className="flex-[3_1_260px]" label={t('Address')} mono {...notForPasswordManagers} spellCheck={false} placeholder="ldaps://dc.example.com" value={shown.url} onChange={(e) => set({ url: e.target.value })} disabled={!canEdit} />
              <label className="flex h-10 flex-none cursor-pointer items-center gap-2 text-fg-2">
                <input type="checkbox" className="size-4 accent-accent" checked={shown.startTls} onChange={(e) => set({ startTls: e.target.checked })} disabled={!canEdit} />
                {t('StartTLS')}
              </label>
            </div>
            {insecure && <ErrorNote>{t('Use ldaps://, or turn on StartTLS: passwords would otherwise cross the network unencrypted.')}</ErrorNote>}
            <Field label={t('Service account')} mono {...notForPasswordManagers} spellCheck={false} placeholder="cn=dakiya,ou=services,dc=example,dc=com" value={shown.bindDn} onChange={(e) => set({ bindDn: e.target.value })} disabled={!canEdit} />
            <Field
              label={keepsPassword ? t('Its password (leave empty to keep the saved one)') : t('Its password')}
              {...notForPasswordManagers}
              spellCheck={false}
              className={password ? masked : ''}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={!canEdit}
            />
            <p className="-mt-2 text-[13px] text-fg-3">{t('An account that may only read people and groups: Dakiya looks people up with it, and changes nothing in the directory.')}</p>
            <Field label={t('Where people are')} mono {...notForPasswordManagers} spellCheck={false} placeholder="ou=people,dc=example,dc=com" value={shown.baseDn} onChange={(e) => set({ baseDn: e.target.value })} disabled={!canEdit} />
            <Field label={t('How someone is found')} mono {...notForPasswordManagers} spellCheck={false} value={shown.userFilter} onChange={(e) => set({ userFilter: e.target.value })} disabled={!canEdit} />
            <p className="-mt-2 text-[13px] text-fg-3">{t('{login} stands for what they type on the sign-in page: their username or their email, as the filter allows.')}</p>
            <div className="flex flex-wrap gap-3">
              <Field className="flex-[1_1_140px]" label={t('Email attribute')} mono {...notForPasswordManagers} spellCheck={false} value={shown.emailAttribute} onChange={(e) => set({ emailAttribute: e.target.value })} disabled={!canEdit} />
              <Field className="flex-[1_1_140px]" label={t('Name attribute')} mono {...notForPasswordManagers} spellCheck={false} value={shown.nameAttribute} onChange={(e) => set({ nameAttribute: e.target.value })} disabled={!canEdit} />
              <Field className="flex-[1_1_140px]" label={t('Lasting ID attribute')} mono {...notForPasswordManagers} spellCheck={false} value={shown.idAttribute} onChange={(e) => set({ idAttribute: e.target.value })} disabled={!canEdit} />
            </div>
            <Field label={t('Where groups are (empty to read memberOf)')} mono {...notForPasswordManagers} spellCheck={false} placeholder="ou=groups,dc=example,dc=com" value={shown.groupBaseDn} onChange={(e) => set({ groupBaseDn: e.target.value })} disabled={!canEdit} />
            <div className="flex flex-col gap-[7px]">
              <label htmlFor="directory-ca" className="text-[13px] text-fg-2">{t('Certificate authority to trust (optional)')}</label>
              <textarea id="directory-ca" className={area} spellCheck={false} placeholder="-----BEGIN CERTIFICATE-----" value={shown.caCert} onChange={(e) => set({ caCert: e.target.value })} disabled={!canEdit} />
              <span className="text-[13px] text-fg-3">{t('For a directory whose certificate comes from your organisation\'s own authority. Its certificate is always checked.')}</span>
            </div>

            <GroupHeading>{t('Directory groups')}</GroupHeading>
            <p className="-mt-2 text-[13px] text-fg-3">
              {t('Members of a directory group get its role and Dakiya group, brought up to date each time they sign in and every quarter of an hour. The first group that gives a role wins; with none, a role you set by hand stays. Dakiya groups given here are taken back when they leave the directory group; those you gave by hand stay.')}
            </p>
            <Card>
              {shown.mappings.map((m, i) => (
                <CardRow key={i} className="flex-wrap items-end gap-2">
                  <Field className="flex-[3_1_240px]" label={t('Directory group')} mono {...notForPasswordManagers} spellCheck={false} placeholder="cn=finance,ou=groups,dc=example,dc=com" value={m.group} onChange={(e) => setMapping(i, { group: e.target.value })} disabled={!canEdit} />
                  <select aria-label={t('Role')} className={select + ' flex-[1_1_140px]'} value={m.roleId ?? ''} onChange={(e) => setMapping(i, { roleId: e.target.value || undefined })} disabled={!canEdit}>
                    <option value="">{t('No role')}</option>
                    {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </select>
                  <select aria-label={t('Group')} className={select + ' flex-[1_1_140px]'} value={m.groupId ?? ''} onChange={(e) => setMapping(i, { groupId: e.target.value || undefined })} disabled={!canEdit}>
                    <option value="">{t('No group')}</option>
                    {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                  </select>
                  {canEdit && <RowIconButton label={t('Remove')} Icon={TrashIcon} onClick={() => set({ mappings: shown.mappings.filter((_, j) => j !== i) })} />}
                </CardRow>
              ))}
              {canEdit && <AddRow onClick={() => set({ mappings: [...shown.mappings, { group: '' }] })}>{t('Add a directory group')}</AddRow>}
            </Card>
            <label className="flex flex-wrap items-center gap-3">
              <span className="text-fg-2">{t('Role of someone no group gives one to')}</span>
              <select className={select} value={shown.defaultRoleId ?? ''} onChange={(e) => set({ defaultRoleId: e.target.value || null })} disabled={!canEdit}>
                <option value="">{newcomers ? t('{role} (the role for newcomers)', { role: newcomers.name }) : t('The role for newcomers')}</option>
                {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </label>
            <label className="flex cursor-pointer items-start gap-2.5">
              <input type="checkbox" className="mt-1 size-4 flex-none accent-accent" checked={shown.linkExisting} onChange={(e) => set({ linkExisting: e.target.checked })} disabled={!canEdit} />
              <span className="flex flex-col">
                <span>{t('Let users already here sign in with the directory')}</span>
                <span className="text-[13px] text-fg-3">{t('Someone made here with the same email as in the directory becomes the directory\'s the first time they sign in with it, and their Dakiya password stops working. Never an administrator, who always keeps their own. Off, they are refused until you remove or rename them here.')}</span>
              </span>
            </label>

            <GroupHeading>{t('Pictures')}</GroupHeading>
            <fieldset className="-mt-1 flex flex-col gap-2.5" disabled={!canEdit}>
              <legend className="sr-only">{t('Pictures')}</legend>
              {(
                [
                  ['fallback', t('The directory\'s, until they choose their own'), t('Each person\'s photo in the directory (thumbnailPhoto or jpegPhoto) shows beside their sign-in. They can choose another in Settings; taking theirs away brings the directory\'s back.')],
                  ['locked', t('The directory\'s, which they cannot change'), t('Only the photo in the directory, with no choosing one in Dakiya. Someone the directory has no photo of shows their first letter.')],
                  ['own', t('Their own only'), t('The directory\'s photos are not used; each person chooses theirs in Settings.')],
                ] as const
              ).map(([value, label, note]) => (
                <label key={value} className="flex cursor-pointer items-start gap-2.5">
                  <input type="radio" name="directory-pictures" className="mt-1 size-4 flex-none accent-accent" checked={(shown.pictures ?? 'fallback') === value} onChange={() => set({ pictures: value })} />
                  <span className="flex flex-col">
                    <span>{label}</span>
                    <span className="text-[13px] text-fg-3">{note}</span>
                  </span>
                </label>
              ))}
              <p className="text-[13px] text-fg-3">{t('Photos come at each sign-in and every quarter of an hour: JPEG, PNG or WebP of about 250 KB or less. A larger one is left out, not shrunk.')}</p>
            </fieldset>

            <GroupHeading>{t('Address book')}</GroupHeading>
            <label className="-mt-1 flex cursor-pointer items-start gap-2.5">
              <input type="checkbox" className="mt-1 size-4 flex-none accent-accent" checked={bookOn} onChange={(e) => setKeepBook(e.target.checked)} disabled={!canEdit} />
              <span className="flex flex-col">
                <span>{t('Keep a shared address book of its people')}</span>
                <span className="text-[13px] text-fg-3">
                  {t('Their names, emails, phones, titles and departments, brought up to date every quarter of an hour, so colleagues are found when writing. It is read-only for everyone; give it to people or groups under Address books, like any other.')}
                </span>
              </span>
            </label>
            {bookOn && (
              <>
                <Field label={t('Who is in it')} mono {...notForPasswordManagers} spellCheck={false} value={shown.peopleFilter} onChange={(e) => set({ peopleFilter: e.target.value })} disabled={!canEdit} />
                <p className="-mt-2 text-[13px] text-fg-3">
                  {book ? tn(book.contacts, '"{name}" holds {n} person.', '"{name}" holds {n} people.', { name: book.name }) : t('Made when you save, as "Directory" under Address books.')}
                </p>
              </>
            )}

            <GroupHeading aside={query.data?.mailboxes ? <span className="text-xs text-fg-3">{tn(query.data.mailboxes, '{n} mailbox connected', '{n} mailboxes connected')}</span> : undefined}>{t('Mailboxes')}</GroupHeading>
            <label className="-mt-1 flex cursor-pointer items-start gap-2.5">
              <input type="checkbox" className="mt-1 size-4 flex-none accent-accent" checked={mailbox !== null} onChange={(e) => set({ mailbox: e.target.checked ? (saved?.mailbox ?? NEW_MAILBOX) : null })} disabled={!canEdit} />
              <span className="flex flex-col">
                <span>{t('Connect each person\'s mailbox when they sign in')}</span>
                <span className="text-[13px] text-fg-3">
                  {t('For a mail server that uses the directory too: each person\'s mailbox at their email is connected with the password they sign in with, so there is nothing to set up. Dakiya then keeps that password, sealed with the server\'s secret, as it keeps every mailbox\'s password; a new one set in the directory reaches the mailbox the next time they sign in to Dakiya. Someone who removes theirs is not given it again.')}
                </span>
              </span>
            </label>
            {mailbox && (
              <fieldset className="flex flex-col gap-3" disabled={!canEdit}>
                <legend className="sr-only">{t('Mailboxes')}</legend>
                <ServerFields label={t('Incoming server (IMAP)')} value={mailbox.imap} onChange={(imap) => set({ mailbox: { ...mailbox, imap } })} />
                <ServerFields label={t('Outgoing server (SMTP)')} value={mailbox.smtp} onChange={(smtp) => set({ mailbox: { ...mailbox, smtp } })} />
                <div className="flex flex-col gap-2">
                  <span className="text-[13px] text-fg-2">{t('The mail server knows them by')}</span>
                  {(
                    [
                      ['email', t('Their email, from the directory')],
                      ['login', t('What they type to sign in')],
                    ] as const
                  ).map(([value, label]) => (
                    <label key={value} className="flex cursor-pointer items-center gap-2.5">
                      <input type="radio" name="directory-mailbox-username" className="size-4 flex-none accent-accent" checked={mailbox.username === value} onChange={() => set({ mailbox: { ...mailbox, username: value } })} />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            {(save.error ?? remove.error) && <ErrorNote>{(save.error ?? remove.error)!.message}</ErrorNote>}
            {canEdit && (
              <div className="flex flex-wrap items-center gap-2">
                <PrimaryButton type="submit" disabled={save.isPending || !ready}>
                  {save.isPending ? t('Checking') : t('Save')}
                </PrimaryButton>
                <span className="text-[13px] text-fg-3">{t('Dakiya signs in to the directory with the service account before saving.')}</span>
                {saved && (
                  <span className="ml-auto">
                    {removing ? (
                      <Confirm
                        question={t('Remove it? Nobody can then sign in with the directory. Its users stay; give each a password under Users for them to sign in.')}
                        yes={t('Remove')}
                        busy={remove.isPending}
                        onYes={() => remove.mutate(undefined, { onSuccess: () => { setRemoving(false); setEdits({}); } })}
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
        </Card>
      </section>

      {saved && (
        <section className="flex flex-col gap-3">
          <GroupHeading aside={<span className="text-xs text-fg-3">{tn(query.data?.users ?? 0, '{n} user signs in with it', '{n} users sign in with it')}</span>}>{t('Try someone')}</GroupHeading>
          <Card>
            <form
              className="flex flex-wrap items-end gap-2 p-4"
              onSubmit={(e) => {
                e.preventDefault();
                tryIt.mutate(login.trim());
              }}
            >
              <Field className="flex-[1_1_240px]" label={t('Username or email')} {...notForPasswordManagers} spellCheck={false} value={login} onChange={(e) => { setLogin(e.target.value); tryIt.reset(); }} />
              <PrimaryButton type="submit" disabled={tryIt.isPending || !login.trim()}>
                {t('Look up')}
              </PrimaryButton>
              {canEdit && (
                <QuietButton className="ml-auto" disabled={check.isPending} onClick={() => check.mutate()}>
                  {check.isPending ? t('Checking') : t('Check everyone now')}
                </QuietButton>
              )}
            </form>
            {tryIt.data && !tryIt.data.found && <p className="px-4 pb-4 text-[13px] text-fg-2">{t('Nobody, or more than one, is found by that. Check how someone is found, and where people are.')}</p>}
            {tryIt.data?.person && (
              <div className="flex flex-col gap-1 px-4 pb-4 text-[13px]">
                <span className="font-medium text-fg">{tryIt.data.person.name || tryIt.data.person.email} · {tryIt.data.person.email || t('no email')}</span>
                <span className="font-mono break-all text-fg-3">{tryIt.data.person.dn}</span>
                {tryIt.data.person.disabled && <span className="text-important">{t('Disabled in the directory: they cannot sign in.')}</span>}
                <span className="text-fg-2">
                  {tryIt.data.person.groups.length ? t('In: {groups}', { groups: tryIt.data.person.groups.join('; ') }) : t('In no group the directory tells of.')}
                </span>
                <span className="text-fg-2">
                  {tryIt.data.user === 'linked'
                    ? t('Already signs in with the directory.')
                    : tryIt.data.user === 'same_email'
                      ? shown.linkExisting
                        ? t('A user here has this email: they become the directory\'s when they sign in with it.')
                        : t('A user here has this email and is not the directory\'s: they will be refused.')
                      : t('New: a user is made when they first sign in.')}{' '}
                  {tryIt.data.roleId ? t('Role: {role}.', { role: roleName(tryIt.data.roleId) ?? '' }) : t('No group gives a role.')}{' '}
                  {tryIt.data.groupIds?.length ? t('Groups: {groups}.', { groups: tryIt.data.groupIds.map(groupName).join(', ') }) : ''}
                </span>
              </div>
            )}
            {tryIt.error && <div className="px-4 pb-4"><ErrorNote>{tryIt.error.message}</ErrorNote></div>}
            {check.data && <p className="px-4 pb-4 text-[13px] text-fg-2">{tn(check.data.checked, 'Checked {n} user.', 'Checked {n} users.')} {tn(check.data.disabled, '{n} disabled, as the directory no longer lets them in.', '{n} disabled, as the directory no longer lets them in.')}{check.data.contacts !== undefined ? ' ' + tn(check.data.contacts, 'The address book holds {n} person.', 'The address book holds {n} people.') : ''}</p>}
            {check.error && <div className="px-4 pb-4"><ErrorNote>{check.error.message}</ErrorNote></div>}
          </Card>
        </section>
      )}
    </div>
  );
}
