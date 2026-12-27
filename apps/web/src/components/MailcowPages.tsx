import type { Account, MailcowAlias, MailcowQuarantineItem } from '@dakiya/shared';
import { copyText } from '../lib/clipboard';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { request } from '../lib/api';
import { longTime } from '../lib/format';
import { CopyIcon, TrashIcon } from './icons';
import { Badge, Card, CardRow, GroupHeading, QuietButton, RowIconButton } from './settings-ui';
import { AccountMark, ErrorNote, Field, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

/** Whether this Dakiya is connected to mailcow, so its pages are offered. */
export function useMailcow() {
  return useQuery({ queryKey: ['mailcow'], queryFn: async () => (await request<{ available: boolean }>('GET', '/api/mailcow')).available, staleTime: 5 * 60_000 });
}

/** Mail › Quarantine: what mailcow holds back for the reader's mailboxes, to let through or delete. */
export function QuarantineSettings({ accounts }: { accounts: Account[] }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['mailcow', 'quarantine'], queryFn: async () => (await request<{ items: MailcowQuarantineItem[] }>('GET', '/api/mailcow/quarantine')).items });
  const refresh = () => client.invalidateQueries({ queryKey: ['mailcow', 'quarantine'] });
  const release = useMutation({ mutationFn: (id: string) => request<void>('POST', `/api/mailcow/quarantine/${id}/release`, {}), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (id: string) => request<void>('DELETE', `/api/mailcow/quarantine/${id}`), onSuccess: refresh });
  const items = query.data ?? [];
  const error = query.error ?? release.error ?? remove.error;
  return (
    <div className="flex flex-col gap-4">
      {error && <ErrorNote>{error.message}</ErrorNote>}
      <Card>
        {query.isPending && <CardRow className="text-[13px] text-fg-3">{t('Asking mailcow.')}</CardRow>}
        {!query.isPending && items.length === 0 && <CardRow className="text-[13px] text-fg-3">{t('Nothing is held for your mailboxes.')}</CardRow>}
        {items.map((item) => {
          const account = accounts.find((a) => a.id === item.accountId);
          const mayAct = account && account.access !== 'read';
          return (
            <CardRow key={item.id}>
              {account && <AccountMark color={account.color} title={account.address} />}
              <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-0.5">
                <span className="flex items-center gap-2">
                  <span className="truncate font-medium">{item.subject || t('(no subject)')}</span>
                  {item.virus && <Badge strong>{t('Virus')}</Badge>}
                </span>
                <span className="truncate text-[13px] text-fg-3">
                  {t('From {sender} to {recipient} · {value}', { sender: item.sender, recipient: item.recipient, value: longTime(item.at) })}
                  {item.score !== undefined ? t(' · spam score {value}', { value: item.score.toFixed(1) }) : ''}
                </span>
              </div>
              {mayAct && (
                <>
                  <QuietButton disabled={release.isPending || item.virus} title={item.virus ? t('It carries a virus, so it is not let through from here.') : undefined} onClick={() => release.mutate(item.id)}>
                    {t('Let it through')}
                  </QuietButton>
                  <RowIconButton label={t('Delete "{subject}"', { subject: item.subject })} Icon={TrashIcon} disabled={remove.isPending} onClick={() => remove.mutate(item.id)} />
                </>
              )}
            </CardRow>
          );
        })}
      </Card>
      <p className="px-1 text-[13px] text-fg-3">{t('Let through, a message is delivered to its mailbox and shows in the inbox after the next sync. Deleted, it is gone for good.')}</p>
    </div>
  );
}

/** Account › Temporary addresses: mailcow's time-limited aliases of each mailbox the reader manages. */
export function TemporaryAddresses({ accounts }: { accounts: Account[] }) {
  return (
    <div className="flex flex-col gap-7">
      {accounts.map((account) => (
        <AccountAliases key={account.id} account={account} />
      ))}
    </div>
  );
}

function AccountAliases({ account }: { account: Account }) {
  const client = useQueryClient();
  const key = ['mailcow', 'aliases', account.id];
  const query = useQuery({ queryKey: key, queryFn: async () => (await request<{ aliases: MailcowAlias[] }>('GET', `/api/mailcow/aliases?accountId=${account.id}`)).aliases });
  const make = useMutation({
    mutationFn: (body: { hours: number; description: string }) => request<{ aliases: MailcowAlias[] }>('POST', '/api/mailcow/aliases', { accountId: account.id, ...body }),
    onSuccess: ({ aliases }) => client.setQueryData(key, aliases),
  });
  const remove = useMutation({ mutationFn: (address: string) => request<void>('DELETE', '/api/mailcow/aliases', { accountId: account.id, address }), onSuccess: () => client.invalidateQueries({ queryKey: key }) });
  const [hours, setHours] = useState(24 * 30);
  const [description, setDescription] = useState('');
  const [copied, setCopied] = useState<string>();
  const error = query.error ?? make.error ?? remove.error;
  return (
    <section className="flex flex-col gap-2.5">
      <GroupHeading lead={<AccountMark color={account.color} />}>{account.address}</GroupHeading>
      <Card>
        {(query.data ?? []).length === 0 && !query.isPending && <CardRow className="text-[13px] text-fg-3">{t('No temporary addresses.')}</CardRow>}
        {(query.data ?? []).map((alias) => (
          <CardRow key={alias.address}>
            <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
              <span className="truncate font-mono text-[13px] select-all">{alias.address}</span>
              <span className="text-[13px] text-fg-3">
                {alias.description ? `${alias.description} · ` : ''}{t('until {when}', { when: longTime(alias.expiresAt) })}
              </span>
            </div>
            {copied === alias.address && <Badge>{t('Copied')}</Badge>}
            <RowIconButton label={t('Copy {address}', { address: alias.address })} Icon={CopyIcon} onClick={() => void copyText(alias.address).then(() => setCopied(alias.address))} />
            <RowIconButton label={t('End {address} now', { address: alias.address })} Icon={TrashIcon} disabled={remove.isPending} onClick={() => remove.mutate(alias.address)} />
          </CardRow>
        ))}
        <form
          className="flex flex-wrap items-end gap-2 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            make.mutate({ hours, description: description.trim() }, { onSuccess: () => setDescription('') });
          }}
        >
          <Field label={t('What it is for (optional)')} placeholder={t('Shop sign-up')} maxLength={100} className="min-w-0 flex-[1_1_200px]" value={description} onChange={(e) => setDescription(e.target.value)} />
          <label className="flex flex-col gap-[7px]">
            <span className="text-[13px] text-fg-2">{t('Works for')}</span>
            <select value={hours} onChange={(e) => setHours(Number(e.target.value))} className="h-11 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none">
              <option value={1}>{t('An hour')}</option>
              <option value={24}>{t('A day')}</option>
              <option value={24 * 7}>{t('A week')}</option>
              <option value={24 * 30}>{t('A month')}</option>
              <option value={24 * 365}>{t('A year')}</option>
            </select>
          </label>
          <PrimaryButton type="submit" disabled={make.isPending} className="h-11">
            {make.isPending ? t('Making it') : t('Make an address')}
          </PrimaryButton>
        </form>
      </Card>
      {error && <ErrorNote>{error.message}</ErrorNote>}
    </section>
  );
}
