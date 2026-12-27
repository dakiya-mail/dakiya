import { allows, type SmimeAdminOverview, type SmimeSignPolicy, type User } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { request } from '../lib/api';
import { longTime } from '../lib/format';
import { t } from '../lib/i18n';
import { TrashIcon } from './icons';
import { SidePanel, StateDot } from './AdminOverview';
import { cell, DeleteSection, dimOn, filter, narrow, OpenButton, rowClass, Table, Toolbar } from './AdminShared';
import { Badge, Card, CardRow, GroupHeading, RowIconButton } from './settings-ui';
import { ErrorNote, PrimaryButton } from './ui';

const input = 'h-9 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none focus:border-fg-3 disabled:opacity-60';
const SOON_MS = 30 * 86_400_000;

/** Whether a certificate is good, ends within a month, has ended, or was revoked. */
function standing(c: SmimeAdminOverview['certificates'][number]): { id: 'good' | 'soon' | 'expired' | 'revoked'; label: string; dot: 'on' | 'attention' | 'problem' } {
  const left = new Date(c.notAfter).getTime() - Date.now();
  if (c.revoked) return { id: 'revoked', label: t('Revoked'), dot: 'problem' };
  if (left < 0) return { id: 'expired', label: t('Expired'), dot: 'problem' };
  if (left < SOON_MS) return { id: 'soon', label: t('Expires soon'), dot: 'attention' };
  return { id: 'good', label: t('Good'), dot: 'on' };
}

/**
 * Administration › S/MIME: whether mail must be signed, authorities to trust besides this machine's own (an
 * organisation's, say), and who has a certificate until when. People add their own certificates themselves; their
 * keys are never shown here. Whether a role may use S/MIME at all is set on the role.
 */
export function SmimeAdminPage({ me }: { me: User }) {
  const client = useQueryClient();
  const canChange = allows(me.permissions, 'roles', 'edit');
  const overview = useQuery({ queryKey: ['admin', 'smime'], queryFn: () => request<SmimeAdminOverview>('GET', '/api/admin/smime') });
  const done = (value: SmimeAdminOverview) => client.setQueryData(['admin', 'smime'], value);
  const setPolicy = useMutation({ mutationFn: (policy: SmimeSignPolicy) => request<SmimeAdminOverview>('PUT', '/api/admin/smime/policy', { policy }), onSuccess: done });
  const addRoot = useMutation({ mutationFn: (certificate: string) => request<SmimeAdminOverview>('POST', '/api/admin/smime/roots', { certificate }), onSuccess: done });
  const canRemove = allows(me.permissions, 'users', 'edit');
  const removeCertificate = useMutation({ mutationFn: (id: string) => request<SmimeAdminOverview>('DELETE', `/api/admin/smime/certificates/${id}`), onSuccess: done });
  const [open, setOpen] = useState<string>();
  const [text, setText] = useState('');
  const [standingFilter, setStandingFilter] = useState<'' | 'good' | 'soon' | 'expired' | 'revoked'>('');
  const removeRoot = useMutation({ mutationFn: (fingerprint: string) => request<SmimeAdminOverview>('DELETE', `/api/admin/smime/roots/${fingerprint}`), onSuccess: done });
  const data = overview.data;
  const [choice, setChoice] = useState<SmimeSignPolicy>();
  const policy = choice ?? data?.policy ?? 'off';
  const error = setPolicy.error ?? addRoot.error ?? removeRoot.error ?? overview.error;
  const typed = text.trim().toLowerCase();
  const shown = (data?.certificates ?? []).filter((c) => (!typed || c.userEmail.includes(typed) || c.emails.some((e) => e.toLowerCase().includes(typed))) && (!standingFilter || standing(c).id === standingFilter));
  const opened = data?.certificates.find((c) => c.id === open);

  return (
    <div className="flex flex-col gap-7">
      <p className="text-fg-2">
        {t('People add their own certificates under Settings, Security, S/MIME, and choose for each address whether it signs and encrypts. Whether a role may use S/MIME at all is set on the role.')}
      </p>

      {error && <ErrorNote>{error.message}</ErrorNote>}
      <div className="grid items-start gap-6 lg:grid-cols-2">
      <section className="flex flex-col gap-2">
        <GroupHeading>{t('Signing')}</GroupHeading>
        <Card>
          <div className="flex flex-col gap-3 p-4">
            <label className="flex flex-wrap items-center gap-3">
              <span className="text-fg-2">{t('Sign mail')}</span>
              <select value={policy} disabled={!canChange || !data} onChange={(e) => setChoice(e.target.value as SmimeSignPolicy)} className={input}>
                <option value="off">{t('As each person chooses')}</option>
                <option value="available">{t('Always, from addresses with a certificate')}</option>
                <option value="required">{t('Always: mail cannot be sent without a certificate')}</option>
              </select>
              {canChange && data && policy !== data.policy && (
                <PrimaryButton type="button" disabled={setPolicy.isPending} onClick={() => setPolicy.mutate(policy, { onSuccess: () => setChoice(undefined) })} className="h-9 rounded-[9px] px-4">
                  {t('Save')}
                </PrimaryButton>
              )}
            </label>
            <span className="text-[13px] text-fg-3">
              {t('It applies to everyone whose role allows S/MIME, and nobody can turn it off for a message. Read receipts and protected messages are never signed. Required, someone with no certificate for the address they send from cannot send until they add one.')}
            </span>
          </div>
        </Card>
      </section>

      <section className="flex flex-col gap-2">
        <GroupHeading>{t('Trusted authorities')}</GroupHeading>
        <Card>
          {(data?.roots ?? []).map((root) => (
            <CardRow key={root.fingerprint}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{root.subject}</span>
                <span className="truncate text-[13px] text-fg-3">{t('Until {when}', { when: longTime(root.notAfter) })}</span>
              </span>
              {canChange && <RowIconButton label={t('Remove {name}', { name: root.subject })} Icon={TrashIcon} disabled={removeRoot.isPending} onClick={() => removeRoot.mutate(root.fingerprint)} />}
            </CardRow>
          ))}
          <div className="flex flex-wrap items-center gap-3 px-4 py-3">
            <span className="min-w-0 flex-1 text-[13px] text-fg-3">
              {t('Signatures are trusted when their certificate comes from an authority this machine trusts, as browsers do. Add an authority of your own here, such as your organisation\'s, as its root certificate (.cer, .crt or .pem).')}
            </span>
            {canChange && (
              <label className="flex h-10 cursor-pointer items-center rounded-[10px] border border-line-strong px-3 text-[13px] hover:bg-hover">
                {t('Add an authority')}
                <input
                  type="file"
                  accept=".cer,.crt,.pem,application/pkix-cert"
                  className="sr-only"
                  onChange={async (e) => {
                    const chosen = e.target.files?.[0];
                    e.target.value = '';
                    if (!chosen) return;
                    const text = await chosen.text();
                    if (text.includes('BEGIN CERTIFICATE')) return addRoot.mutate(text);
                    const bytes = new Uint8Array(await chosen.arrayBuffer());
                    addRoot.mutate(btoa(String.fromCharCode(...bytes)));
                  }}
                />
              </label>
            )}
          </div>
        </Card>
      </section>
      </div>

      <section className="flex flex-col gap-3">
        <GroupHeading aside={data && <Badge>{data.certificates.length}</Badge>}>
          <span className="font-medium text-fg">{t('Who has a certificate')}</span>
        </GroupHeading>
        <Toolbar label={t('Search certificates')} placeholder={t('Search by person or address')} text={text} onText={setText}>
          <select aria-label={t('Standing')} value={standingFilter} onChange={(e) => setStandingFilter(e.target.value as typeof standingFilter)} className={filter}>
            <option value="">{t('Any standing')}</option>
            <option value="good">{t('Good')}</option>
            <option value="soon">{t('Expires soon')}</option>
            <option value="expired">{t('Expired')}</option>
            <option value="revoked">{t('Revoked')}</option>
          </select>
        </Toolbar>
        <Table caption={t('Certificates')} heads={[t('Person'), t('Addresses'), t('Until'), t('Standing'), t('Key kept')]} lesser={[t('Addresses'), t('Until'), t('Key kept')]} empty={Boolean(data) && shown.length === 0 && (data?.certificates.length ? t('No certificate matches.') : t('No one yet.'))}>
          {shown.map((c) => {
            const isOpen = c.id === opened?.id;
            const state = standing(c);
            return (
              <tr key={c.id} className={rowClass(isOpen)}>
                <td className={cell}>
                  <OpenButton onClick={() => setOpen(c.id)}>
                    <span className="truncate">{c.userEmail}</span>
                  </OpenButton>
                </td>
                <td className={cell + narrow + ' max-w-[280px] truncate text-fg-2'}>{c.emails.join(', ')}</td>
                <td className={cell + ' whitespace-nowrap' + narrow + ' ' + dimOn(isOpen)}>{longTime(c.notAfter)}</td>
                <td className={cell + ' whitespace-nowrap text-fg-2'}>
                  <span className="flex items-center gap-1.5">
                    <StateDot state={state.dot} />
                    {state.label}
                  </span>
                </td>
                <td className={cell + ' whitespace-nowrap' + narrow + ' ' + dimOn(isOpen)}>{c.inBrowser ? t('In a browser') : t('On the server')}</td>
              </tr>
            );
          })}
        </Table>
      </section>
      {opened && (
        <SidePanel title={opened.userEmail} width="w-[min(480px,100vw)]" onClose={() => setOpen(undefined)}>
          <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[13px]">
            <dt className="text-fg-3">{t('Addresses')}</dt>
            <dd className="min-w-0 break-words">{opened.emails.join(', ')}</dd>
            <dt className="text-fg-3">{t('Until')}</dt>
            <dd>{longTime(opened.notAfter)}</dd>
            <dt className="text-fg-3">{t('Standing')}</dt>
            <dd className="flex items-center gap-1.5">
              <StateDot state={standing(opened).dot} />
              {standing(opened).label}
            </dd>
            <dt className="text-fg-3">{t('Key kept')}</dt>
            {/* Its key is in its owner's browser: the server never had it. */}
            <dd>{opened.inBrowser ? t('In their browser; the server never had it.') : t('On the server, sealed, so the phone can open encrypted mail too.')}</dd>
          </dl>
          {removeCertificate.error && <ErrorNote>{removeCertificate.error.message}</ErrorNote>}
          {canRemove && (
            <DeleteSection
              label={t('Remove the certificate of {email}', { email: opened.userEmail })}
              question={t('Remove it? Mail encrypted to this certificate can no longer be opened in Dakiya.')}
              yes={t('Remove')}
              busy={removeCertificate.isPending}
              onYes={() => removeCertificate.mutate(opened.id, { onSuccess: () => setOpen(undefined) })}
            />
          )}
        </SidePanel>
      )}
    </div>
  );
}
