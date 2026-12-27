import { AGENT_SCOPES, type Account, type AgentScope, type AgentToken } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { request } from '../lib/api';
import { longTime } from '../lib/format';
import { Badge, Card, CardRow, Confirm, QuietButton } from './settings-ui';
import { ErrorNote, Field, GhostButton, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

const SCOPE: Record<AgentScope, { label: string; hint: string }> = {
  read: { label: t('Read'), hint: t('Search and read mail, and see folders. Always included.') },
  draft: { label: t('Write drafts'), hint: t('Save drafts in Drafts, for you to check and send yourself.') },
  send: { label: t('Send'), hint: t('Send mail from your addresses, at once.') },
  organize: { label: t('File and mark'), hint: t('Archive, delete and move messages, mark them read, flag them.') },
};

function useAgents() {
  return useQuery({ queryKey: ['agents'], queryFn: async () => (await request<{ agents: AgentToken[]; mayManage: boolean }>('GET', '/api/auth/agents')).agents });
}

/** Security › AI agents: keys for AI agents to reach mail over MCP, each limited to what it may do and which accounts. */
export function AgentSettings({ accounts }: { accounts: Account[] }) {
  const client = useQueryClient();
  const agents = useAgents().data ?? [];
  const keep = ({ agents: list }: { agents: AgentToken[] }) => client.setQueryData(['agents'], list);
  const create = useMutation({
    mutationFn: (body: { name: string; scopes: AgentScope[]; accountIds?: string[]; days?: number }) => request<{ key: string; agents: AgentToken[] }>('POST', '/api/auth/agents', body),
    onSuccess: keep,
  });
  const remove = useMutation({ mutationFn: (id: string) => request<{ agents: AgentToken[] }>('DELETE', `/api/auth/agents/${id}`), onSuccess: keep });
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ReadonlySet<AgentScope>>(new Set(['read', 'draft']));
  const [only, setOnly] = useState<ReadonlySet<string>>(new Set());
  const [days, setDays] = useState('90');
  const [made, setMade] = useState<{ name: string; key: string }>();
  const [confirming, setConfirming] = useState<string>();
  const endpoint = `${location.origin}/mcp`;
  const accountName = (id: string) => accounts.find((a) => a.id === id)?.address ?? t('an account no longer here');

  return (
    <div className="flex flex-col gap-5">
      {made && (
        <Card>
          <div className="flex flex-col gap-2.5 p-4">
            <p className="font-medium">{t('The key for {name}', { name: made.name })}</p>
            <p className="font-mono text-[13px] break-all select-all">{made.key}</p>
            <p className="text-[13px] text-fg-3">{t('Give it to the agent now. It is shown only this once; if it is lost, remove it and make another.')}</p>
            <pre className="overflow-x-auto rounded-lg bg-panel px-3 py-2 text-xs text-fg-2 select-all">
              {JSON.stringify({ mcpServers: { dakiya: { type: 'http', url: endpoint, headers: { Authorization: t('Bearer {key}', { key: made.key }) } } } }, null, 2)}
            </pre>
            <GhostButton type="button" onClick={() => setMade(undefined)} className="h-9 self-start rounded-[9px] border border-line-strong px-3">
              {t('Done')}
            </GhostButton>
          </div>
        </Card>
      )}
      <Card>
        {agents.length === 0 && <CardRow className="text-[13px] text-fg-3">{t('No agent keys yet.')}</CardRow>}
        {agents.map((agent) => (
          <CardRow key={agent.id}>
            <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-1">
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="truncate font-medium">{agent.name}</span>
                {agent.scopes.map((scope) => (
                  <Badge key={scope}>{SCOPE[scope].label}</Badge>
                ))}
              </span>
              <span className="text-[13px] text-fg-3">
                {agent.accountIds ? t('Only {value}', { value: agent.accountIds.map(accountName).join(', ') }) : t('Every account')} {t('· made {value}', { value: longTime(agent.createdAt) })}
                {agent.lastUsedAt ? t(' · last used {value}', { value: longTime(agent.lastUsedAt) }) : t(' · not used yet')}
                {agent.expiresAt ? t(' · stops working {value}', { value: longTime(agent.expiresAt) }) : ''}
              </span>
            </div>
            {confirming === agent.id ? (
              <Confirm question={t('Remove it? The agent loses its way in.')} yes={t('Remove')} busy={remove.isPending} onYes={() => remove.mutate(agent.id, { onSettled: () => setConfirming(undefined) })} onNo={() => setConfirming(undefined)} />
            ) : (
              <QuietButton onClick={() => setConfirming(agent.id)}>{t('Remove')}</QuietButton>
            )}
          </CardRow>
        ))}
      </Card>

      <form
        className="flex flex-col gap-4 rounded-xl border border-line p-4"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const label = name.trim() || 'AI agent';
          create.mutate(
            { name: label, scopes: [...scopes], ...(only.size ? { accountIds: [...only] } : {}), ...(days ? { days: Number(days) } : {}) },
            {
              onSuccess: ({ key }) => {
                setMade({ name: label, key });
                setName('');
              },
            },
          );
        }}
      >
        <Field label={t('What it is for')} placeholder={t('Claude on my laptop')} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
        <fieldset className="flex flex-col gap-1.5">
          <legend className="pb-1.5 text-[13px] text-fg-3">{t('What it may do')}</legend>
          {AGENT_SCOPES.map((scope) => (
            <label key={scope} className={'flex items-start gap-2.5 ' + (scope === 'read' ? 'opacity-70' : 'cursor-pointer')}>
              <input
                type="checkbox"
                className="mt-1 accent-accent"
                disabled={scope === 'read'}
                checked={scopes.has(scope)}
                onChange={(e) =>
                  setScopes((current) => {
                    const next = new Set(current);
                    if (e.target.checked) next.add(scope);
                    else next.delete(scope);
                    return next;
                  })
                }
              />
              <span className="flex flex-col">
                <span>{SCOPE[scope].label}</span>
                <span className="text-[13px] text-fg-3">{SCOPE[scope].hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {accounts.length > 1 && (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="pb-1.5 text-[13px] text-fg-3">{t('Which accounts (none ticked: all of them)')}</legend>
            {accounts.map((account) => (
              <label key={account.id} className="flex cursor-pointer items-center gap-2.5">
                <input
                  type="checkbox"
                  className="accent-accent"
                  checked={only.has(account.id)}
                  onChange={(e) =>
                    setOnly((current) => {
                      const next = new Set(current);
                      if (e.target.checked) next.add(account.id);
                      else next.delete(account.id);
                      return next;
                    })
                  }
                />
                {account.address}
              </label>
            ))}
          </fieldset>
        )}
        <label className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] text-fg-3">{t('Stops working after')}</span>
          <select value={days} onChange={(e) => setDays(e.target.value)} className="h-9 rounded-[10px] border border-line-strong bg-panel-2 px-2 text-fg outline-none">
            <option value="7">{t('A week')}</option>
            <option value="30">{t('A month')}</option>
            <option value="90">{t('Three months')}</option>
            <option value="365">{t('A year')}</option>
            <option value="">{t('Never')}</option>
          </select>
        </label>
        {create.error && <ErrorNote>{create.error.message}</ErrorNote>}
        <PrimaryButton type="submit" disabled={create.isPending} className="h-10 self-start rounded-[10px] px-4">
          {t('Make a key')}
        </PrimaryButton>
      </form>

      <div className="flex flex-col gap-1.5 text-[13px] text-fg-3">
        <p className="font-medium text-fg-2">{t('Connecting an agent')}</p>
        <p>
          {t('Dakiya is an MCP server at')} <span className="font-mono text-fg-2 select-all">{endpoint}</span>{t(', over HTTP, with the key as a Bearer token. Add it as a remote MCP server in the agent\'s settings. The agent acts as you, within the key\'s limits and your own; what it does is yours.')}
        </p>
        <p>{t('Mail is written by other people. An agent reading it can be misled by what a message says, so give a key only what the agent needs, and prefer drafts to sending.')}</p>
      </div>
    </div>
  );
}
