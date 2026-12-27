import { allows, type User } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { request, useAdminSettings } from '../lib/api';
import { Badge, Card, Confirm, GroupHeading, QuietButton } from './settings-ui';
import { ErrorNote, Field, PrimaryButton, masked, notForPasswordManagers } from './ui';
import { t } from '../lib/i18n';

interface SavedSmtp {
  host: string;
  port: number;
  security: 'tls' | 'starttls' | 'none';
  username: string;
  from: string;
}

const select = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none focus:border-fg-3';

/**
 * Administration › Outgoing mail: the SMTP server Dakiya sends its own messages through (password reset links,
 * welcome messages, reminders), ahead of the mailbox chosen under Mailboxes. Its password is never shown again.
 */
export function SmtpAdminPage({ me }: { me: User }) {
  const client = useQueryClient();
  const key = ['admin', 'smtp'];
  const query = useQuery({ queryKey: key, queryFn: () => request<{ smtp: SavedSmtp | null }>('GET', '/api/admin/settings/smtp') });
  const settings = useAdminSettings(true);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: key });
    void client.invalidateQueries({ queryKey: ['admin', 'settings'] });
  };
  const save = useMutation({ mutationFn: (body: Omit<SavedSmtp, 'security'> & { security: string; password?: string }) => request('PUT', '/api/admin/settings/smtp', body), onSuccess: refresh });
  const remove = useMutation({ mutationFn: () => request('DELETE', '/api/admin/settings/smtp'), onSuccess: refresh });
  const test = useMutation({ mutationFn: (to: string) => request('POST', '/api/admin/settings/smtp/test', { to }) });
  const saved = query.data?.smtp ?? null;
  const canEdit = allows(me.permissions, 'roles', 'edit');

  const [edits, setEdits] = useState<Partial<SavedSmtp>>({});
  const [password, setPassword] = useState('');
  const [removing, setRemoving] = useState(false);
  const [testTo, setTestTo] = useState('');
  const shown: SavedSmtp = { host: '', port: 587, security: 'starttls', username: '', from: '', ...saved, ...edits };
  const set = (patch: Partial<SavedSmtp>) => setEdits((e) => ({ ...e, ...patch }));
  // The saved password goes only to the server and sign-in it was given for; pointed elsewhere, it is asked again.
  const keepsPassword = saved !== null && saved.username !== '' && saved.host.toLowerCase() === shown.host.trim().toLowerCase() && saved.port === shown.port && saved.username === shown.username.trim();
  // No username and no password: a relay that takes mail without signing in.
  const signsIn = shown.username.trim() !== '';
  const ready = shown.host.trim() && shown.port > 0 && shown.from.trim() && (signsIn ? password || keepsPassword : !password);

  return (
    <div className="flex flex-col gap-7">
      <p className="text-fg-3">
        {t('Dakiya sends a few messages of its own: links to choose a new password, welcome messages with a first password, and calendar reminders for people with no mailbox. Give it an SMTP server for them here, such as your own mail server or a sending service. Without one, they go from the mailbox chosen under Mailboxes, if there is one.')}
      </p>
      {settings.data && !settings.data.canSendMail && (
        <ErrorNote>{t('Nothing is set up to send Dakiya\'s own mail, so "Forgot your password" is not offered and first passwords cannot be emailed.')}</ErrorNote>
      )}
      <section className="flex flex-col gap-3">
        <GroupHeading aside={query.data && (saved ? <Badge strong>{t('Set up')}</Badge> : <Badge>{t('Not set up')}</Badge>)}>{t('SMTP server')}</GroupHeading>
        <Card>
          <form
            className="flex flex-col gap-4 p-4"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(
                { host: shown.host.trim(), port: shown.port, security: shown.security, username: shown.username.trim(), from: shown.from.trim(), ...(password ? { password } : {}) },
                { onSuccess: () => { setPassword(''); setEdits({}); } },
              );
            }}
          >
            <div className="flex flex-wrap gap-3">
              <Field className="flex-[3_1_220px]" label={t('Server')} mono {...notForPasswordManagers} spellCheck={false} placeholder="smtp.example.com" value={shown.host} onChange={(e) => set({ host: e.target.value })} disabled={!canEdit} />
              <Field className="flex-[1_1_90px]" label={t('Port')} type="number" min={1} max={65535} value={shown.port || ''} onChange={(e) => set({ port: Number(e.target.value) })} disabled={!canEdit} />
              <div className="flex flex-[1_1_130px] flex-col gap-[7px]">
                <label htmlFor="smtp-security" className="text-[13px] text-fg-2">{t('Security')}</label>
                <select
                  id="smtp-security"
                  className={select}
                  value={shown.security}
                  disabled={!canEdit}
                  onChange={(e) => {
                    const security = e.target.value as SavedSmtp['security'];
                    // The usual port for each, unless another was typed.
                    const port = security === 'tls' && shown.port === 587 ? 465 : security === 'starttls' && shown.port === 465 ? 587 : shown.port;
                    set({ security, port });
                  }}
                >
                  <option value="starttls">STARTTLS</option>
                  <option value="tls">SSL/TLS</option>
                  {shown.security === 'none' && <option value="none">{t('None')}</option>}
                </select>
              </div>
            </div>
            <Field label={t('Username (empty for a relay that needs no sign-in)')} {...notForPasswordManagers} spellCheck={false} value={shown.username} onChange={(e) => { set({ username: e.target.value }); if (!e.target.value.trim()) setPassword(''); }} disabled={!canEdit} />
            <Field
              label={keepsPassword ? t('Password (leave empty to keep the saved one)') : t('Password')}
              {...notForPasswordManagers}
              spellCheck={false}
              className={password ? masked : ''}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={!canEdit || !signsIn}
            />
            <Field label={t('Sends as')} type="email" {...notForPasswordManagers} spellCheck={false} placeholder="dakiya@example.com" value={shown.from} onChange={(e) => set({ from: e.target.value })} disabled={!canEdit} />
            <p className="text-[13px] text-fg-3">
              {signsIn
                ? t('The server must allow this sign-in to send as that address. Dakiya signs in to it before saving.')
                : t('Without a sign-in, the server must trust this machine to relay mail, as an office relay or a mail server set to trust its own network does. Dakiya only checks it answers: send a test to see that mail goes out, and that it does not land in Spam.')}
            </p>
            {(save.error ?? remove.error) && <ErrorNote>{(save.error ?? remove.error)!.message}</ErrorNote>}
            {canEdit && (
              <div className="flex flex-wrap items-center gap-2">
                <PrimaryButton type="submit" disabled={save.isPending || !ready}>
                  {save.isPending ? t('Checking') : t('Save')}
                </PrimaryButton>
                {saved && (
                  <span className="ml-auto">
                    {removing ? (
                      <Confirm
                        question={t('Remove it? Dakiya\'s own mail then goes from the mailbox chosen under Mailboxes, or not at all.')}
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
      {settings.data?.canSendMail && canEdit && (
        <section className="flex flex-col gap-3">
          <GroupHeading>{t('Send a test')}</GroupHeading>
          <Card>
            <form
              className="flex flex-wrap items-end gap-2 p-4"
              onSubmit={(e) => {
                e.preventDefault();
                test.mutate(testTo.trim());
              }}
            >
              <Field className="flex-[1_1_240px]" label={t('To')} type="email" required {...notForPasswordManagers} value={testTo} onChange={(e) => { setTestTo(e.target.value); test.reset(); }} />
              <PrimaryButton type="submit" disabled={test.isPending || !testTo.trim()}>
                {test.isPending ? t('Sending') : t('Send')}
              </PrimaryButton>
            </form>
            {test.isSuccess && <p className="px-4 pb-4 text-[13px] text-fg-2">{t('Sent. If it does not arrive, look in its Spam folder.')}</p>}
            {test.error && <div className="px-4 pb-4"><ErrorNote>{test.error.message}</ErrorNote></div>}
          </Card>
        </section>
      )}
    </div>
  );
}
