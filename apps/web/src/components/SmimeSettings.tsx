import type { SmimeOverview } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useMe, useSmime, useSmimeMutations } from '../lib/api';
import { longTime } from '../lib/format';
import { t } from '../lib/i18n';
import { TrashIcon } from './icons';
import { Badge, Card, CardRow, GroupHeading, RowIconButton } from './settings-ui';
import { ErrorNote, Field, PrimaryButton } from './ui';

const check = 'size-4 flex-none accent-accent';

/** A file's bytes as base64, for sending in JSON. */
async function base64Of(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * Security › S/MIME: one's own certificates (from a .p12 file), the certificates of others to encrypt to, and whether
 * each sending address signs and encrypts by default.
 */
export function SmimeSettings() {
  const overview = useSmime();
  const m = useSmimeMutations();
  const client = useQueryClient();
  const userId = useMe().data?.id;
  const [file, setFile] = useState<File>();
  const [password, setPassword] = useState('');
  const [inBrowser, setInBrowser] = useState(false);
  /** A certificate whose key is kept in another browser, being added in this one too. */
  const [addingHere, setAddingHere] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const data = overview.data;
  // The keys kept in this browser, by fingerprint.
  const here = useQuery({ queryKey: ['smime-kept-here', userId], queryFn: async () => (await import('../lib/smime')).keptHere(userId!), enabled: Boolean(userId) });
  const keptHere = new Set((here.data ?? []).map((k) => k.fingerprint));
  const addHere = useMutation({
    mutationFn: async ({ bytes, password, only }: { bytes: Uint8Array; password: string; only?: string | undefined }) => (await import('../lib/smime')).addHere(userId!, bytes, password, only),
    onSuccess: (value: SmimeOverview) => {
      client.setQueryData(['smime'], value);
      void here.refetch();
    },
  });
  const remove = useMutation({
    mutationFn: async ({ id, fingerprint }: { id: string; fingerprint: string }) => {
      const value = await m.removeCertificate.mutateAsync(id);
      if (userId) await (await import('../lib/smime')).forgetHere(userId, fingerprint);
      return value;
    },
    onSuccess: () => void here.refetch(),
  });
  const error = m.addCertificate.error ?? addHere.error ?? m.addContact.error ?? m.setDefaults.error ?? remove.error ?? m.removeContact.error;
  const adding = m.addCertificate.isPending || addHere.isPending;

  return (
    <div className="flex flex-col gap-7">
      <p className="text-fg-2">
        {t('S/MIME signs mail so its recipients can tell it is from you and unchanged, and encrypts it so only they can read it. It needs a certificate from an authority, which you give here as a .p12 file.')}
      </p>
      <p className="text-[13px] text-fg-3">
        {t('Your private key is kept on this Dakiya server, sealed with its secret, so that mail can be opened on any of your devices. Whoever runs the server, with its secret, could use it.')}{' '}
        {t('You may keep a key in this browser only instead: the server then has its certificate alone.')}
      </p>

      <div className="flex flex-col gap-2">
      <GroupHeading>{t('Your certificates')}</GroupHeading>
      <Card>
        {(data?.certificates ?? []).map((c) => (
          <CardRow key={c.id}>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{c.emails.join(', ')}</span>
              <span className="truncate text-[13px] text-fg-3">{t('Until {when} · {subject}', { when: longTime(c.notAfter), subject: c.subject })}</span>
            </span>
            {c.revoked && <Badge strong>{t('Revoked')}</Badge>}
            {c.inBrowser && (keptHere.has(c.fingerprint) ? <Badge>{t('Key in this browser')}</Badge> : <Badge>{t('Key in another browser')}</Badge>)}
            {c.inBrowser && !keptHere.has(c.fingerprint) && addingHere !== c.fingerprint && (
              <button type="button" onClick={() => (setAddingHere(c.fingerprint), setInBrowser(true))} className="h-8 rounded-lg px-2.5 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
                {t('Add it here too')}
              </button>
            )}
            <RowIconButton label={t('Remove {name}', { name: c.emails[0] ?? '' })} Icon={TrashIcon} disabled={remove.isPending} onClick={() => remove.mutate({ id: c.id, fingerprint: c.fingerprint })} />
          </CardRow>
        ))}
        {data && data.certificates.length === 0 && <CardRow><span className="text-fg-3">{t('None yet.')}</span></CardRow>}
        <form
          className="flex flex-wrap items-end gap-3 px-4 py-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!file) return;
            setProblem(undefined);
            if (file.size > 1_000_000) return setProblem(t('That file is too large to be a certificate.'));
            const done = () => (setFile(undefined), setPassword(''), setAddingHere(undefined), setInBrowser(false));
            if (inBrowser || addingHere) addHere.mutate({ bytes: new Uint8Array(await file.arrayBuffer()), password, only: addingHere }, { onSuccess: done });
            else m.addCertificate.mutate({ p12: await base64Of(file), password }, { onSuccess: done });
          }}
        >
          {addingHere && (
            <p className="flex basis-full items-center gap-2 text-[13px] text-fg-2">
              <span className="min-w-0 flex-1">{t('Choose the .p12 file of this certificate to keep its key in this browser too.')}</span>
              <button type="button" onClick={() => (setAddingHere(undefined), setInBrowser(false))} className="h-8 rounded-lg px-2.5 text-fg-2 hover:bg-hover hover:text-fg">
                {t('Cancel')}
              </button>
            </p>
          )}
          <label className="flex h-10 cursor-pointer items-center rounded-[10px] border border-line-strong px-3 text-[13px] hover:bg-hover">
            {file ? file.name : t('Choose a .p12 file')}
            <input type="file" accept=".p12,.pfx,application/x-pkcs12" className="sr-only" onChange={(e) => setFile(e.target.files?.[0])} />
          </label>
          <Field label={t('Its password')} type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} className="min-w-0 flex-[1_1_180px]" />
          <PrimaryButton type="submit" disabled={!file || adding}>
            {adding ? t('Adding') : t('Add')}
          </PrimaryButton>
          {!addingHere && (
            <label className="flex basis-full items-start gap-2 text-[13px]">
              <input type="checkbox" className={check + ' mt-0.5'} checked={inBrowser} onChange={(e) => setInBrowser(e.target.checked)} />
              <span className="flex flex-col gap-1">
                <span>{t('Keep the key in this browser only')}</span>
                {inBrowser && (
                  <span className="text-fg-3">
                    {t('The file is opened here and the key never reaches the server. Mail encrypted to it opens only in a browser holding it, never on your phone; mail signed with it is signed here, so it cannot be sent signed from your phone. Keep the .p12 file: signing out of Dakiya here removes the key from this browser, and the file is how to add it again, here or in another browser. Only RSA keys can be kept this way.')}
                  </span>
                )}
              </span>
            </label>
          )}
        </form>
      </Card>
      </div>

      <div className="flex flex-col gap-2">
      <GroupHeading>{t('How each address sends')}</GroupHeading>
      <Card>
        {(data?.identities ?? []).map((i) => {
          // An administrator's rule signs everything from an address with a certificate.
          const ruled = data!.policy !== 'off' && data!.certificates.some((c) => c.emails.includes(i.address.toLowerCase()));
          return (
          <CardRow key={i.id}>
            <span className="min-w-0 flex-1 truncate">{i.address}</span>
            <label className="flex items-center gap-2 text-[13px]">
              <input type="checkbox" className={check} checked={i.sign || ruled} disabled={ruled || m.setDefaults.isPending} onChange={(e) => m.setDefaults.mutate({ id: i.id, sign: e.target.checked, encrypt: i.encrypt })} />
              {t('Sign')}
            </label>
            <label className="flex items-center gap-2 text-[13px]">
              <input type="checkbox" className={check} checked={i.encrypt} disabled={m.setDefaults.isPending} onChange={(e) => m.setDefaults.mutate({ id: i.id, sign: i.sign, encrypt: e.target.checked })} />
              {t('Encrypt')}
            </label>
          </CardRow>
          );
        })}
      </Card>
      </div>
      {data?.policy === 'available' && <p className="-mt-5 text-[13px] text-fg-3">{t('Your administrator asks that mail be signed: every address with a certificate signs what it sends.')}</p>}
      {data?.policy === 'required' && <p className="-mt-5 text-[13px] text-fg-3">{t('Your administrator requires signed mail: an address without a certificate of yours cannot send.')}</p>}
      <p className="-mt-5 text-[13px] text-fg-3">{t('Each message can still be changed in its More sending options. Encrypting needs a certificate for every recipient; without one, the message is not sent.')}</p>

      <div className="flex flex-col gap-2">
      <GroupHeading>{t('Certificates of others')}</GroupHeading>
      <Card>
        {(data?.contacts ?? []).map((c) => (
          <CardRow key={c.email}>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{c.email}</span>
              <span className="text-[13px] text-fg-3">{t('Until {when}', { when: longTime(c.notAfter) })}</span>
            </span>
            {c.revoked && <Badge strong>{t('Revoked')}</Badge>}
            <RowIconButton label={t('Remove {name}', { name: c.email })} Icon={TrashIcon} disabled={m.removeContact.isPending} onClick={() => m.removeContact.mutate(c.email)} />
          </CardRow>
        ))}
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <span className="min-w-0 flex-1 text-[13px] text-fg-3">{t('Learned from the signed mail people send you, or added from a certificate file (.cer, .crt or .pem).')}</span>
          <label className="flex h-10 cursor-pointer items-center rounded-[10px] border border-line-strong px-3 text-[13px] hover:bg-hover">
            {t('Add a certificate')}
            <input
              type="file"
              accept=".cer,.crt,.pem,application/pkix-cert"
              className="sr-only"
              onChange={async (e) => {
                const chosen = e.target.files?.[0];
                e.target.value = '';
                if (!chosen) return;
                const text = await chosen.text();
                m.addContact.mutate(text.includes('BEGIN CERTIFICATE') ? text : await base64Of(chosen));
              }}
            />
          </label>
        </div>
      </Card>
      </div>
      {(problem || error) && <ErrorNote>{problem ?? error!.message}</ErrorNote>}
    </div>
  );
}
