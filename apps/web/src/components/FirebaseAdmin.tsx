import { allows, type FirebaseSettings, type User } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { request } from '../lib/api';
import { Badge, Card, Confirm, GroupHeading, QuietButton } from './settings-ui';
import { ErrorNote, Field, PrimaryButton } from './ui';
import { t, tn } from '../lib/i18n';

/**
 * Administration › Phone notifications: the Firebase project the Dakiya app on Android is woken through, so new
 * mail, reminders and problems reach phones with the app closed. Only an id goes through Google; the app fetches
 * what to show from this server.
 */
export function FirebaseAdminPage({ me }: { me: User }) {
  const client = useQueryClient();
  const key = ['admin', 'firebase'];
  const query = useQuery({ queryKey: key, queryFn: () => request<FirebaseSettings>('GET', '/api/admin/settings/firebase') });
  const saved = query.data;
  const onSaved = (data: FirebaseSettings) => client.setQueryData(key, data);
  const save = useMutation({ mutationFn: (body: { appId: string; apiKey: string; serviceAccount?: string }) => request<FirebaseSettings>('PUT', '/api/admin/settings/firebase', body), onSuccess: onSaved });
  const remove = useMutation({ mutationFn: () => request<FirebaseSettings>('DELETE', '/api/admin/settings/firebase'), onSuccess: onSaved });
  const test = useMutation({ mutationFn: () => request<{ sent: number }>('POST', '/api/admin/settings/firebase/test') });
  const [appId, setAppId] = useState<string>();
  const [apiKey, setApiKey] = useState<string>();
  const [file, setFile] = useState<{ name: string; text: string }>();
  const [removing, setRemoving] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const canEdit = allows(me.permissions, 'roles', 'edit');
  const shownAppId = appId ?? saved?.appId ?? '';
  const shownApiKey = apiKey ?? saved?.apiKey ?? '';
  const ready = shownAppId.trim() && shownApiKey.trim() && (saved?.projectId || file);
  const code = (text: string) => <span className="font-mono text-fg select-all">{text}</span>;

  return (
    <div className="flex flex-col gap-7">
      <p className="text-fg-3">
        {t('With a Firebase project set up here, the Dakiya app on Android shows new mail, calendar reminders and problems (a password that stopped working, a scheduled message that could not go) with the app closed, as Gmail and Outlook do. Google only carries a short id that wakes the app; the app then fetches the sender, subject and picture from this server, so no mail passes through Google. Firebase messaging is free.')}
      </p>
      <section className="flex flex-col gap-3">
        <GroupHeading>{t('Setting it up at Firebase')}</GroupHeading>
        <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-[13px] text-fg-2">
          <li>{t('At console.firebase.google.com, sign in with a Google account and create a project (call it Dakiya). Google Analytics is not needed.')}</li>
          <li>
            {t('In the project, add an Android app with the package name {value}. Skip downloading google-services.json and the SDK steps: the app takes what it needs from this server.', { value: code('email.dakiya.android') })}
          </li>
          <li>
            {t('Open Project settings. Under General, Your apps, copy the App ID (it starts with {value}). Under General, Web API key, copy the key (it starts with {value2}).', { value: code('1:'), value2: code('AIza') })}
          </li>
          <li>{t('Under Project settings, Service accounts, choose Generate new private key. A JSON file downloads: choose it below. It lets this server send notifications, so keep it private.')}</li>
        </ol>
      </section>
      <section className="flex flex-col gap-3">
        <GroupHeading aside={saved && (saved.projectId ? <Badge strong>Set up</Badge> : <Badge>Not set up</Badge>)}>{t('The project')}</GroupHeading>
        <Card>
          <form
            className="flex flex-col gap-4 p-4"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(
                { appId: shownAppId.trim(), apiKey: shownApiKey.trim(), ...(file ? { serviceAccount: file.text } : {}) },
                {
                  onSuccess: () => {
                    setFile(undefined);
                    setAppId(undefined);
                    setApiKey(undefined);
                  },
                },
              );
            }}
          >
            <Field label={t('Android App ID')} mono placeholder="1:123456789012:android:0a1b2c3d4e5f6a7b" value={shownAppId} onChange={(e) => setAppId(e.target.value)} disabled={!canEdit} />
            <Field label={t('Web API key')} mono placeholder={t('AIza…')} autoComplete="off" value={shownApiKey} onChange={(e) => setApiKey(e.target.value)} disabled={!canEdit} />
            <div className="flex flex-col gap-1.5">
              <span className="text-[13px] text-fg-2">{t('Service account key')}</span>
              <div className="flex flex-wrap items-center gap-3">
                <input
                  ref={picker}
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(e) => {
                    const chosen = e.target.files?.[0];
                    e.target.value = '';
                    if (chosen) void chosen.text().then((text) => setFile({ name: chosen.name, text }));
                  }}
                />
                {canEdit && <QuietButton type="button" onClick={() => picker.current?.click()} className="-ml-2.5">{file || saved?.projectId ? t('Choose another file') : t('Choose the JSON file')}</QuietButton>}
                <span className="min-w-0 text-[13px] break-all text-fg-3">
                  {file ? file.name : saved?.clientEmail ? t('Saved, for {clientEmail} in project {projectId}', { clientEmail: saved.clientEmail, projectId: saved.projectId }) : t('None yet')}
                </span>
              </div>
            </div>
            {(save.error ?? remove.error) && <ErrorNote>{(save.error ?? remove.error)!.message}</ErrorNote>}
            {canEdit && (
              <div className="flex flex-wrap items-center gap-2">
                <PrimaryButton type="submit" disabled={save.isPending || !ready}>
                  {save.isPending ? t('Checking with Google') : t('Save')}
                </PrimaryButton>
                {saved?.projectId && (
                  <span className="ml-auto">
                    {removing ? (
                      <Confirm
                        question={t('Remove it? Phones stop getting notifications until a project is set up again.')}
                        yes={t('Remove')}
                        busy={remove.isPending}
                        onYes={() => remove.mutate(undefined, { onSuccess: () => setRemoving(false) })}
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
      {saved?.projectId && (
        <section className="flex flex-col gap-3">
          <GroupHeading>{t('Phones')}</GroupHeading>
          <p className="text-[13px] text-fg-3">
            {saved.devices === 0
              ? t('No phone has signed up yet. People open the Dakiya app and allow notifications; the app does the rest.')
              : tn(saved.devices, 'One phone is signed up for notifications.', '{n} phones are signed up for notifications.')}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <QuietButton onClick={() => test.mutate()} disabled={test.isPending} className="-ml-2.5">
              {test.isPending ? t('Sending') : t('Send a test to my phones')}
            </QuietButton>
            {test.data && <span className="text-[13px] text-fg-3">{tn(test.data.sent, 'Sent to one phone.', 'Sent to {n} phones.')}</span>}
          </div>
          {test.error && <ErrorNote>{test.error.message}</ErrorNote>}
        </section>
      )}
    </div>
  );
}
