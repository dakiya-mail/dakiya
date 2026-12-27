import { allows, type User } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { request } from '../lib/api';
import { Badge, Card, Confirm, GroupHeading, QuietButton } from './settings-ui';
import { ErrorNote, Field, PrimaryButton, masked, notForPasswordManagers } from './ui';
import { t } from '../lib/i18n';

interface Saved {
  clientId: string | null;
  /** The address to give the service as the app's redirect URI; null until the server knows its own address. */
  redirect: string | null;
  httpsReady: boolean;
  /** Mailboxes added by signing in with the service, where it says. */
  mailboxes?: number;
}

/**
 * Administration › Google, Yahoo: the app an administrator registered with a service, that people sign in with it
 * through. Each page gives its own words and steps; the form is the same.
 */
export function OAuthAppSettings({
  me,
  service,
  setting,
  intro,
  steps,
  placeholder,
  removeQuestion,
  counted,
}: {
  me: User;
  /** "Google", "Yahoo". */
  service: string;
  /** The settings key, as in /api/admin/settings/{setting}. */
  setting: string;
  intro: ReactNode;
  /** How to make the app at the service; `redirect` is the address to give it. */
  steps: (redirect: ReactNode) => ReactNode;
  placeholder: string;
  removeQuestion: string;
  /** What `mailboxes` counts, when the service says how many signed in. */
  counted?: (n: number) => string;
}) {
  const client = useQueryClient();
  const key = ['admin', setting];
  const query = useQuery({ queryKey: key, queryFn: () => request<Saved>('GET', `/api/admin/settings/${setting}`) });
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const save = useMutation({ mutationFn: (body: { clientId: string; clientSecret?: string }) => request('PUT', `/api/admin/settings/${setting}`, body), onSuccess: refresh });
  const remove = useMutation({ mutationFn: () => request('DELETE', `/api/admin/settings/${setting}`), onSuccess: refresh });
  const saved = query.data;
  const [clientId, setClientId] = useState<string>();
  const [secret, setSecret] = useState('');
  const [removing, setRemoving] = useState(false);
  const canEdit = allows(me.permissions, 'roles', 'edit');
  const shownId = clientId ?? saved?.clientId ?? '';
  const redirect = <span className="font-mono break-all text-fg select-all">{saved?.redirect ?? t('(set PUBLIC_URL first)')}</span>;

  return (
    <div className="flex flex-col gap-7">
      <p className="text-fg-3">{intro}</p>
      {saved && !saved.httpsReady && (
        <ErrorNote>{t('{service} only sends people back to an https address. Set PUBLIC_URL to this server\'s https address first; until then nobody can connect.', { service })}</ErrorNote>
      )}
      <section className="flex flex-col gap-3">
        <GroupHeading>{t('Setting it up at {service}', { service })}</GroupHeading>
        <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-[13px] text-fg-2">{steps(redirect)}</ol>
        {counted && saved?.mailboxes ? <p className="text-[13px] text-fg-3">{counted(saved.mailboxes)}</p> : null}
      </section>
      <section className="flex flex-col gap-3">
        <GroupHeading aside={saved && (saved.clientId ? <Badge strong>Set up</Badge> : <Badge>Not set up</Badge>)}>{t('The app')}</GroupHeading>
        <Card>
          <form
            className="flex flex-col gap-4 p-4"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate({ clientId: shownId.trim(), ...(secret.trim() ? { clientSecret: secret.trim() } : {}) }, { onSuccess: () => setSecret('') });
            }}
          >
            <Field label={t('Client ID')} mono {...notForPasswordManagers} spellCheck={false} placeholder={placeholder} value={shownId} onChange={(e) => setClientId(e.target.value)} disabled={!canEdit} />
            <Field
              label={saved?.clientId ? t('Client secret (leave empty to keep the saved one)') : t('Client secret')}
              mono
              {...notForPasswordManagers}
              spellCheck={false}
              className={secret ? masked : ''}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              disabled={!canEdit}
            />
            {(save.error ?? remove.error) && <ErrorNote>{(save.error ?? remove.error)!.message}</ErrorNote>}
            {canEdit && (
              <div className="flex flex-wrap items-center gap-2">
                <PrimaryButton type="submit" disabled={save.isPending || !shownId.trim() || (!saved?.clientId && !secret.trim())}>
                  {save.isPending ? t('Saving') : t('Save')}
                </PrimaryButton>
                {saved?.clientId && (
                  <span className="ml-auto">
                    {removing ? (
                      <Confirm question={removeQuestion} yes={t('Remove')} busy={remove.isPending} onYes={() => remove.mutate(undefined, { onSuccess: () => setRemoving(false) })} onNo={() => setRemoving(false)} />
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
    </div>
  );
}
