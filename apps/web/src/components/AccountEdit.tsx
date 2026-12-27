import type { AccountKeep, ServerSettings, UpdateAccountRequest } from '@dakiya/shared';
import { useRef, useState, type FormEvent } from 'react';
import { NameAndColour, ServerFields } from './AddAccountDialog';
import { PhotoCropper } from './PhotoCropper';
import { ErrorNote, Field, GhostButton, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

interface Props {
  /** The account as it is now. `connection` is absent for one that signs in through Microsoft. */
  account: { displayName: string; color: string; keep: AccountKeep; emptyTrashDays?: number | undefined; connection?: { username: string; imap: ServerSettings; smtp: ServerSettings } | undefined };
  /** Saves the changes; rejects with the reason when the mail servers refuse the new details. */
  onSave: (changes: UpdateAccountRequest) => Promise<unknown>;
  onDone: () => void;
  /** The account's picture, for one the reader may change it on. Saved as soon as it is chosen, apart from the form. */
  photo?: { url: string | undefined; address: string; onSet: (photo: string | null) => Promise<unknown> } | undefined;
}

const same = (a: ServerSettings, b: ServerSettings) => a.host === b.host && a.port === b.port && a.security === b.security;

/**
 * Changes a connected account: its name and colour, and for one that signs in with a password,
 * the password, sign-in name and servers. Only what was changed is sent, and a new password or
 * server is tried on the mail servers before it replaces the old one.
 */
export function AccountEditForm({ account, onSave, onDone, photo }: Props) {
  const [displayName, setDisplayName] = useState(account.displayName);
  const [color, setColor] = useState(account.color);
  const [keep, setKeep] = useState(account.keep);
  const [emptyTrashDays, setEmptyTrashDays] = useState<number | undefined>(account.emptyTrashDays);
  const [username, setUsername] = useState(account.connection?.username ?? '');
  const [password, setPassword] = useState('');
  const [imap, setImap] = useState(account.connection?.imap);
  const [smtp, setSmtp] = useState(account.connection?.smtp);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();

  const was = account.connection;
  const changes: UpdateAccountRequest = {
    ...(displayName.trim() !== account.displayName ? { displayName: displayName.trim() } : {}),
    ...(color !== account.color ? { color } : {}),
    ...(keep !== account.keep ? { keep } : {}),
    ...(emptyTrashDays !== account.emptyTrashDays ? { emptyTrashDays: emptyTrashDays ?? null } : {}),
    ...(was && username.trim() && username.trim() !== was.username ? { username: username.trim() } : {}),
    ...(was && password ? { password } : {}),
    ...(was && imap && !same(imap, was.imap) ? { imap } : {}),
    ...(was && smtp && !same(smtp, was.smtp) ? { smtp } : {}),
  };
  const changed = Object.keys(changes).length > 0;
  const checking = 'username' in changes || 'password' in changes || 'imap' in changes || 'smtp' in changes;

  async function submit(event: FormEvent) {
    event.preventDefault();
    // A form inside the settings window must not submit anything around it.
    event.stopPropagation();
    setSaving(true);
    setProblem(undefined);
    try {
      await onSave(changes);
      onDone();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t('The changes could not be saved.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex w-full flex-col gap-[18px] rounded-lg bg-panel p-4">
      {photo && <AccountPicture {...photo} name={displayName || photo.address} color={color} />}
      <NameAndColour name={displayName} onName={setDisplayName} color={color} onColor={setColor} />
      <label className="flex flex-col gap-[7px] border-t border-line pt-[18px]">
        <span className="text-[13px] text-fg-2">{t('Mail kept in Dakiya')}</span>
        <select value={keep} onChange={(e) => setKeep(e.target.value as AccountKeep)} className="h-11 rounded-[10px] border border-line-strong bg-panel px-3 text-fg outline-none focus:border-fg-3">
          <option value="recent">{t('The newest 500 messages of each folder')}</option>
          <option value="year">{t('The last year')}</option>
          <option value="all">{t('Everything')}</option>
        </select>
        <span className="text-[13px] text-fg-3">
          {keep === 'recent'
            ? t('Older mail stays on the mail server and can be loaded from the end of a folder, or found by searching the mail servers.')
            : t('Older mail is loaded in the background, a folder at a time. A large mailbox can take a while; mail is usable meanwhile. Spam and Trash are left out.')}
          {keep !== 'all' && account.keep === 'all' ? t(' Mail already loaded stays loaded.') : ''}
        </span>
      </label>
      <label className="flex flex-col gap-[7px] border-t border-line pt-[18px]">
        <span className="text-[13px] text-fg-2">{t('Empty Trash and Spam')}</span>
        <select
          value={emptyTrashDays ?? ''}
          onChange={(e) => setEmptyTrashDays(e.target.value ? Number(e.target.value) : undefined)}
          className="h-11 rounded-[10px] border border-line-strong bg-panel px-3 text-fg outline-none focus:border-fg-3"
        >
          <option value="">{t('Never, only by hand')}</option>
          <option value="7">{t('After a week')}</option>
          <option value="30">{t('After 30 days')}</option>
          <option value="60">{t('After 60 days')}</option>
          <option value="90">{t('After 90 days')}</option>
        </select>
        <span className="text-[13px] text-fg-3">
          {t('Messages are deleted for good, on the mail server too, once they have been in Trash or Spam this long. The time is counted from when Dakiya first saw them there.')}
        </span>
      </label>
      {was && imap && smtp ? (
        <>
          <div className="flex flex-wrap gap-3 border-t border-line pt-[18px]">
            <Field label={t('Sign-in name')} mono className="flex-[1_1_220px]" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" spellCheck={false} />
            <Field
              label={t('New password')}
              type="password"
              className="flex-[1_1_220px]"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t('Leave empty to keep the current one')}
              autoComplete="new-password"
            />
          </div>
          <ServerFields label={t('Incoming server (IMAP)')} value={imap} onChange={setImap} />
          <ServerFields label={t('Outgoing server (SMTP)')} value={smtp} onChange={setSmtp} />
          <p className="text-[13px] text-fg-3">{t('A new password, sign-in name or server is tried on the mail servers first. If they refuse it, nothing is changed.')}</p>
        </>
      ) : (
        <p className="border-t border-line pt-[18px] text-[13px] text-fg-3">{t('This account signs in through Microsoft, so there is no password or server to change here. To reconnect it, add it again with the same address.')}</p>
      )}
      {problem && <ErrorNote>{problem}</ErrorNote>}
      <div className="flex items-center gap-2">
        <PrimaryButton type="submit" disabled={!changed || saving} className="h-9">
          {saving ? (checking ? t('Checking with the mail servers') : t('Saving')) : t('Save changes')}
        </PrimaryButton>
        <GhostButton type="button" onClick={onDone} className="h-9">
          {t('Cancel')}
        </GhostButton>
      </div>
    </form>
  );
}

/**
 * The account's own picture: shown for it in Dakiya, on the web and in the app, in place of its first letter.
 * A picture chosen is cropped to a square first, and kept as soon as it is; Remove goes back to the letter.
 */
export function AccountPicture({ url, address, name, color, label, onSet }: { url: string | undefined; address: string; name: string; color: string; /** What the picture is for; "Account picture" when not given. */ label?: string; onSet: (photo: string | null) => Promise<unknown> }) {
  const [cropping, setCropping] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const file = useRef<HTMLInputElement>(null);

  async function save(photo: string | null) {
    setBusy(true);
    setProblem(undefined);
    try {
      await onSet(photo);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t('The picture could not be saved.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-3.5">
        {url ? (
          <img src={url} alt="" width={56} height={56} className="size-14 flex-none rounded-[14px] object-cover" />
        ) : (
          <span aria-hidden="true" className="flex size-14 flex-none items-center justify-center rounded-[14px] text-[22px] font-semibold" style={{ backgroundColor: color + '2e', color }}>
            {(name.trim()[0] ?? address[0] ?? '?').toUpperCase()}
          </span>
        )}
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-[13px] text-fg-2">{label ?? t('Account picture')}</span>
          <span className="flex flex-wrap gap-1.5">
            <GhostButton type="button" disabled={busy} onClick={() => file.current?.click()} className="h-9 rounded-[9px] px-3 text-[13px]">
              {busy ? t('Saving') : url ? t('Change picture') : t('Choose picture')}
            </GhostButton>
            {url && (
              <GhostButton type="button" disabled={busy} onClick={() => void save(null)} className="h-9 rounded-[9px] px-3 text-[13px]">
                {t('Remove')}
              </GhostButton>
            )}
          </span>
        </div>
        <input
          ref={file}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          className="hidden"
          onChange={(e) => {
            const chosen = e.target.files?.[0];
            e.target.value = '';
            if (chosen) setCropping(chosen);
          }}
        />
      </div>
      {problem && <ErrorNote>{problem}</ErrorNote>}
      {cropping && (
        <PhotoCropper
          file={cropping}
          onDone={(photo) => {
            setCropping(undefined);
            void save(photo);
          }}
          onCancel={() => setCropping(undefined)}
        />
      )}
    </div>
  );
}
