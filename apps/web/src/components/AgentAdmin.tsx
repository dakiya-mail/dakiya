import { AGENT_SCOPES, allows, type AgentScope, type ManagedAgentToken, type User } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { copyText } from '../lib/clipboard';
import { request, useAdminUsers } from '../lib/api';
import { longTime } from '../lib/format';
import { SidePanel } from './AdminOverview';
import { cell, Counted, DeleteSection, dimOn, MakeButton, narrow, OpenButton, rowClass, Table, Toolbar } from './AdminShared';
import { QuietButton } from './settings-ui';
import { ErrorNote, Field, GhostButton, PrimaryButton } from './ui';
import { t, tn } from '../lib/i18n';

const SCOPE: Record<AgentScope, string> = { read: t('Read'), draft: t('Write drafts'), send: t('Send'), organize: t('File and mark') };
const EXPIRY = [
  { days: 30, label: t('In 30 days') },
  { days: 90, label: t('In 90 days') },
  { days: 365, label: t('In a year') },
  { days: 0, label: t('Never') },
];
const select = 'h-11 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-3 text-[14px] text-fg outline-none focus:border-fg-3';

/**
 * Administration › AI agents: every key that lets an AI agent reach someone's mail over MCP, whoever made it; and
 * making one for a person (shown once, to hand to them) or taking any one back.
 */
export function AgentAdminPage({ me }: { me: User }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['admin', 'agents'], queryFn: async () => (await request<{ agents: ManagedAgentToken[] }>('GET', '/api/admin/agents')).agents });
  const keep = ({ agents }: { agents: ManagedAgentToken[] }) => client.setQueryData(['admin', 'agents'], agents);
  const create = useMutation({
    mutationFn: (body: { userId: string; name: string; scopes: AgentScope[]; days?: number }) => request<{ key: string; agents: ManagedAgentToken[] }>('POST', '/api/admin/agents', body),
    onSuccess: keep,
  });
  const remove = useMutation({ mutationFn: (id: string) => request<{ agents: ManagedAgentToken[] }>('DELETE', `/api/admin/agents/${id}`), onSuccess: keep });
  const people = (useAdminUsers().data ?? []).filter((u) => !u.administrative && !u.disabled && u.accounts > 0);
  const canEdit = allows(me.permissions, 'users', 'edit');
  const [userId, setUserId] = useState('');
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<Set<AgentScope>>(new Set(['read']));
  const [days, setDays] = useState(90);
  const [made, setMade] = useState<{ key: string; email: string }>();
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState<string>();
  const [making, setMaking] = useState(false);
  const [text, setText] = useState('');
  const agents = query.data ?? [];
  const error = query.error;

  const typed = text.trim().toLowerCase();
  const shown = agents.filter((a) => !typed || a.name.toLowerCase().includes(typed) || a.userEmail.includes(typed));
  const opened = agents.find((a) => a.id === open);
  const closeMaking = () => {
    setMaking(false);
    setMade(undefined);
  };

  return (
    <div className="flex flex-col gap-4">
      <Toolbar label={t('Search keys')} placeholder={t('Search by name or person')} text={text} onText={setText} make={canEdit && <MakeButton onClick={() => setMaking(true)}>{t('Make a key for someone')}</MakeButton>} />
      {error && <ErrorNote>{error.message}</ErrorNote>}
      <Table caption={t('Keys')} heads={[t('Key'), t('For'), t('May do'), t('Last used'), t('Ends')]} lesser={[t('May do'), t('Last used'), t('Ends')]} empty={!query.isPending && shown.length === 0 && (agents.length ? t('No key matches.') : t('No keys yet.'))}>
        {shown.map((agent) => {
          const isOpen = agent.id === open;
          return (
            <tr key={agent.id} className={rowClass(isOpen)}>
              <td className={cell}>
                <OpenButton onClick={() => setOpen(agent.id)}>
                  <span className="truncate">{agent.name}</span>
                </OpenButton>
              </td>
              <td className={cell + ' max-w-[240px] truncate text-fg-2'}>{agent.userEmail}</td>
              <td className={cell + narrow + ' text-fg-2'}>{agent.scopes.map((s) => SCOPE[s]).join(', ')}</td>
              <td className={cell + ' whitespace-nowrap' + narrow + ' ' + dimOn(isOpen)}>{agent.lastUsedAt ? longTime(agent.lastUsedAt) : t('Not yet')}</td>
              <td className={cell + ' whitespace-nowrap' + narrow + ' ' + dimOn(isOpen)}>{agent.expiresAt ? longTime(agent.expiresAt) : t('Never')}</td>
            </tr>
          );
        })}
      </Table>
      <Counted total={tn(agents.length, '{n} key', '{n} keys')} all={agents.length} shown={shown.length} />
      <p className="text-[13px] text-fg-3">
        {t('An agent key lets an AI agent, such as Claude, work with one person\'s mail over MCP, limited to what the key allows and to what that person\'s role allows of mail. People make their own only when their role has the AI agents permission; here you see every key and can make one for anyone.')}
      </p>

      {opened && (
        <SidePanel title={opened.name} width="w-[min(480px,100vw)]" onClose={() => setOpen(undefined)}>
          <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[13px]">
            <dt className="text-fg-3">{t('For')}</dt>
            <dd className="min-w-0 truncate">{opened.userEmail}</dd>
            <dt className="text-fg-3">{t('May do')}</dt>
            <dd>{opened.scopes.map((s) => SCOPE[s]).join(', ')}</dd>
            <dt className="text-fg-3">{t('Reaches')}</dt>
            <dd>{opened.accountIds ? tn(opened.accountIds.length, '{n} account', '{n} accounts') : t('Every account')}</dd>
            <dt className="text-fg-3">{t('Last used')}</dt>
            <dd>{opened.lastUsedAt ? longTime(opened.lastUsedAt) : t('Not yet')}</dd>
            <dt className="text-fg-3">{t('Ends')}</dt>
            <dd>{opened.expiresAt ? longTime(opened.expiresAt) : t('Never')}</dd>
          </dl>
          {remove.error && <ErrorNote>{remove.error.message}</ErrorNote>}
          {canEdit && (
            <DeleteSection
              label={t('Take this key back')}
              question={t('Take this key back? The agent can no longer reach the mail.')}
              yes={t('Take back')}
              busy={remove.isPending}
              onYes={() => remove.mutate(opened.id, { onSuccess: () => setOpen(undefined) })}
            />
          )}
        </SidePanel>
      )}

      {making && (
        <SidePanel title={t('Make a key for someone')} width="w-[min(500px,100vw)]" onClose={closeMaking}>
          {made ? (
            <div role="status" className="flex flex-col gap-3">
              <span className="text-[13px] text-fg-2">{t('The key for {email}. Copy it now and hand it to them: it is not shown again.', { email: made.email })}</span>
              <code className="rounded-lg border border-line bg-panel-2 px-2.5 py-2 font-mono text-[13px] break-all select-all">{made.key}</code>
              <div className="flex items-center gap-2">
                <GhostButton type="button" className="h-9" onClick={() => void copyText(made.key).then(() => setCopied(true), () => {})}>
                  {copied ? t('Copied') : t('Copy')}
                </GhostButton>
                <QuietButton onClick={closeMaking}>{t('Done')}</QuietButton>
              </div>
            </div>
          ) : (
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                const person = people.find((p) => p.id === userId);
                if (!person || !name.trim()) return;
                create.mutate(
                  { userId, name: name.trim(), scopes: [...scopes], ...(days ? { days } : {}) },
                  {
                    onSuccess: ({ key }) => {
                      setMade({ key, email: person.email });
                      setCopied(false);
                      setName('');
                      setScopes(new Set(['read']));
                    },
                  },
                );
              }}
            >
              <label className="flex min-w-0 flex-col gap-[7px]">
                <span className="text-[13px] text-fg-2">{t('For')}</span>
                <select value={userId} onChange={(e) => setUserId(e.target.value)} className={select}>
                  <option value="">{t('Choose a person')}</option>
                  {people.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.email} ({p.roleName})
                    </option>
                  ))}
                </select>
              </label>
              <Field label={t('What it is for')} placeholder={t('Claude on Maya\'s laptop')} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
              <fieldset className="flex flex-wrap gap-x-4 gap-y-1.5">
                <legend className="pb-1.5 text-[13px] text-fg-2">{t('What it may do (within what their role allows of mail)')}</legend>
                {AGENT_SCOPES.map((scope) => (
                  <label key={scope} className={'flex items-center gap-2 ' + (scope === 'read' ? 'opacity-70' : 'cursor-pointer')}>
                    <input
                      type="checkbox"
                      className="accent-accent"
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
                    {SCOPE[scope]}
                  </label>
                ))}
              </fieldset>
              <label className="flex min-w-0 flex-col gap-[7px]">
                <span className="text-[13px] text-fg-2">{t('Stops working')}</span>
                <select value={days} onChange={(e) => setDays(Number(e.target.value))} className={select + ' w-[min(240px,100%)]'}>
                  {EXPIRY.map((x) => (
                    <option key={x.days} value={x.days}>
                      {x.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="-mt-1 text-[13px] text-fg-3">{t('It reaches every mail account the person has. They can see it, and take it back, only if their role has the AI agents permission.')}</p>
              {create.error && <ErrorNote>{create.error.message}</ErrorNote>}
              <PrimaryButton type="submit" disabled={create.isPending || !userId || !name.trim()} className="self-start">
                {create.isPending ? t('Making the key') : t('Make the key')}
              </PrimaryButton>
            </form>
          )}
        </SidePanel>
      )}
    </div>
  );
}
