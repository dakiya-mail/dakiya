import { allows, type User } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { request } from '../lib/api';
import { t } from '../lib/i18n';
import { ErrorNote, Field, GhostButton, PrimaryButton } from './ui';

/**
 * Administration › Brandfetch: the client ID that lets people choose Brandfetch's logos for their senders. Off until
 * set here, and then off for each person until they turn it on, because their browser fetches the logos from
 * Brandfetch (its terms ask for that), which so learns the domains that mail them, and their address.
 */
export function BrandfetchAdminPage({ me }: { me: User }) {
  const client = useQueryClient();
  const canChange = allows(me.permissions, 'roles', 'edit');
  const settings = useQuery({ queryKey: ['admin', 'brandfetch'], queryFn: () => request<{ clientId: string | null }>('GET', '/api/admin/settings/brandfetch') });
  const [clientId, setClientId] = useState('');
  const done = (value: { clientId: string | null }) => {
    client.setQueryData(['admin', 'brandfetch'], value);
    setClientId('');
    void client.invalidateQueries({ queryKey: ['me'] });
  };
  const save = useMutation({ mutationFn: () => request<{ clientId: string | null }>('PUT', '/api/admin/settings/brandfetch', { clientId: clientId.trim() }), onSuccess: done });
  const remove = useMutation({ mutationFn: () => request<{ clientId: string | null }>('DELETE', '/api/admin/settings/brandfetch'), onSuccess: done });
  const current = settings.data?.clientId;
  return (
    <div className="flex max-w-[640px] flex-col gap-5">
      <p className="text-fg-2">
        {t('Brandfetch has logos for most companies. With a client ID set here, each person can turn it on under Settings, Mail, Sender pictures, and put it where they like in the order. It is free up to 500,000 requests a month.')}
      </p>
      <p className="text-[13px] text-fg-3">
        {t('Brandfetch\'s terms ask that its logos be loaded straight from Brandfetch, not kept by this server. So whoever turns it on tells Brandfetch, from their own browser, the domain of each company that mails them, and their network address. It is used only on mail their mail server found really came from that company, and only after any picture they rank above it.')}
      </p>
      <ol className="list-decimal pl-5 text-[13px] text-fg-2">
        <li>{t('At brandfetch.com/developers, make a free account.')}</li>
        <li>{t('Copy the client ID of the Logo API and give it here.')}</li>
      </ol>
      {current && <p>{t('Set up, with client ID {clientId}.', { clientId: current })}</p>}
      {canChange && (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('Client ID')} value={clientId} onChange={(e) => setClientId(e.target.value)} className="min-w-0 flex-[1_1_260px]" />
          <PrimaryButton type="submit" disabled={save.isPending || clientId.trim().length < 6}>
            {save.isPending ? t('Saving') : t('Save')}
          </PrimaryButton>
          {current && (
            <GhostButton type="button" disabled={remove.isPending} onClick={() => remove.mutate()}>
              {t('Remove')}
            </GhostButton>
          )}
        </form>
      )}
      {(save.error ?? remove.error) && <ErrorNote>{(save.error ?? remove.error)!.message}</ErrorNote>}
    </div>
  );
}
