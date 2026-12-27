import { SharedLinksSettings } from './SharedLinksSettings';
import { AgentSettings } from './AgentSettings';
import { QuarantineSettings, TemporaryAddresses, useMailcow } from './MailcowPages';
import { FOLDER_COLORS, SOURCE_URL, type Account, type AutoReplyOptions, type Identity, type Mailbox, type RuleCondition, allows, type PermissionArea, type PermissionLevel, type QuietHours, type User, type DomainPicture, type SenderPictureSource } from '@dakiya/shared';
import { Fragment, useEffect, useId, useRef, useState, type ComponentType, type FormEvent, type ReactNode } from 'react';
import { useAutoReplies, useFolderMutations, useIdentityMutations, useRemoveAccount, useSaveAutoReply, useUpdateAccount, useAccountPhoto, useCheckAccount, useMyPhoto, useSuggestedAddresses, useAccountStorage, useAccounts, useMe, useUpdateMe, useVipMutations, useVips, request } from '../lib/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PhotoCropper } from './PhotoCropper';
import { customFolders } from '../lib/folders';
import { Reconnect, reconnectLabel, reconnectsOwn } from './PasswordPrompt';
import { AccountEditForm, AccountPicture } from './AccountEdit';
import { deviceTimeZone, longTime, shortTime, storageText, timeZones } from '../lib/format';
import { textToHtml } from '../lib/compose';
import { askDesktopPermission, chime, desktopPermission } from '../lib/notify';
import { disablePush, enablePush, pushState, sendTestNotification, type PushState } from '../lib/push';
import { forgetMail } from '../lib/offline';
import { useAi } from '../lib/ai';
import { ACCENTS, setPrefs, usePrefs, type SwipeAction } from '../lib/prefs';
import { ColorPicker } from './ColorPicker';
import { ChevronDownIcon, ChevronUpIcon, CloseIcon, ComposeIcon, InboxIcon, MailIcon, PencilIcon, PlusIcon, RefreshIcon, SettingsIcon, ShieldIcon, StarIcon, SunIcon, TrashIcon } from './icons';
import { ConditionRow, RulesSettings, type RulePrefill } from './RulesSettings';
import { ActivitySettings, AppPasswordSettings, GoogleSignInSettings, PasskeySettings, PasswordSettings, TwoStepSettings } from './SecuritySettings';
import { ImportSettings } from './ImportSettings';
import { SmimeSettings } from './SmimeSettings';
import { RichEditor, type EditorHandle } from './RichEditor';
import { pictureForSignature } from '../lib/media';
import { SenderSettings } from './SenderSettings';
import { ShortcutList } from './Shortcuts';
import { TemplateSettings } from './TemplateSettings';
import { TagSettings } from './TagSettings';
import { AddRow, Badge, Card, CardRow, Confirm, GroupHeading, QuietButton, quietLink, RowIconButton } from './settings-ui';
import { AccountMark, Avatar, ErrorNote, Field, FolderGlyph, GhostButton, PrimaryButton } from './ui';
import { chosenLanguage, formatLocale, LANGUAGES, serverText, setLanguage, t, tn } from '../lib/i18n';
import { colourName } from '../lib/colours';

interface Props {
  user: User;
  accounts: Account[];
  identities: Identity[];
  mailboxes: Mailbox[];
  /** Closes settings and opens the add-account window. */
  onAddAccount: () => void;
  onClose: () => void;
  /** Opens at the rules, starting a new rule made from a message or a search. */
  newRule?: RulePrefill | undefined;
}

const KIND_LABEL: Record<Account['kind'], string> = { imap: t('IMAP and SMTP'), gmail: t('Gmail'), microsoft: t('Microsoft') };

/** The heading above an account's card on pages that list things per account. */
function AccountHeading({ account, aside }: { account: Account; aside?: ReactNode }) {
  return (
    <GroupHeading lead={<AccountMark color={account.color} />} aside={aside}>
      <span className="font-medium text-fg">{account.address}</span>
    </GroupHeading>
  );
}

function syncStatus(account: Account): { label: string; detail?: string } {
  if (account.signInRefused) return { label: t('Signed out'), detail: account.lastError ? serverText(account.lastError) : t('The mail server no longer accepts the sign-in. Reconnect to sync again.') };
  if (account.lastError) return { label: t('Sync problem'), detail: serverText(account.lastError) };
  if (!account.lastSyncAt) return { label: t('First sync running') };
  // As the list says a time: the time today, the day this week, the date before that.
  return { label: t('Connected'), detail: t('Last synced {value}', { value: shortTime(account.lastSyncAt) }) };
}

/** How full the account is on its mail server, with a bar where there is a limit. Nothing where the server does not say. */
function StorageUsed({ accountId }: { accountId: string }) {
  const storage = useAccountStorage(accountId).data;
  if (!storage) return null;
  const share = storage.limit ? Math.min(1, storage.used / storage.limit) : undefined;
  return (
    <span className="flex items-center gap-2.5 text-[13px] text-fg-3">
      {share !== undefined && (
        <span role="meter" aria-label={t('Storage used')} aria-valuenow={Math.round(share * 100)} aria-valuemin={0} aria-valuemax={100} className="h-1 w-28 flex-none overflow-hidden rounded-full bg-line-strong">
          <span className={`block h-full rounded-full ${share >= 0.9 ? 'bg-important' : 'bg-fg-2'}`} style={{ width: `${Math.max(share * 100, 2)}%` }} />
        </span>
      )}
      <span>
        {storageText(storage)}
        {share !== undefined && share >= 0.9 && t(' · almost full')}
      </span>
    </span>
  );
}

/** Account › Email accounts: what is connected, and disconnecting it. */
export function EmailAccounts({ accounts, onAddAccount, canEdit, canRemove }: { accounts: Account[]; onAddAccount: (() => void) | undefined; /** What the reader's role allows of their own accounts. */ canEdit: boolean; canRemove: boolean }) {
  const removeAccount = useRemoveAccount();
  const [confirming, setConfirming] = useState<string>();
  const updateAccount = useUpdateAccount();
  const accountPhoto = useAccountPhoto();
  // Asking the mail server now, rather than at the next round: said on the account's own button while it runs.
  const check = useCheckAccount();
  const [editing, setEditing] = useState<string>();
  const [reconnecting, setReconnecting] = useState<string>();
  // The account new mail goes out from when all accounts are on show.
  const me = useMe().data;
  const updateMe = useUpdateMe();
  const sendable = accounts.filter((a) => a.access !== 'read');

  return (
    <div className="flex flex-col gap-3">
      {sendable.length > 1 && (
        <p className="text-[13px] text-fg-3">
          {t('The account marked ★ is the one new mail goes out from while all accounts are on show. A reply goes out from the account the message came to.')}
        </p>
      )}
      <Card>
        {accounts.length === 0 && <CardRow className="text-fg-3">{t('No mail accounts are connected yet.')}</CardRow>}
        {accounts.map((account) => {
          const status = syncStatus(account);
          return (
            <CardRow key={account.id}>
              <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <AccountMark color={account.color} photo={account.photoUrl} />
                  <span className="min-w-0 truncate font-medium">{account.address}</span>
                  <Badge>{KIND_LABEL[account.kind]}</Badge>
                  <Badge strong={!account.lastError && Boolean(account.lastSyncAt)}>{status.label}</Badge>
                  {account.shared && <Badge>{account.access === 'read' ? t('Given to you: read only') : account.access === 'send' ? t('Given to you: read and send') : t('Given to you: manage')}</Badge>}
                </div>
                <span className="truncate text-[13px] text-fg-3">
                  {t('Incoming {host} · Outgoing {host2}', { host: account.imap.host, host2: account.smtp.host })}
                </span>
                {status.detail && <span className="text-[13px] text-fg-3">{status.detail}</span>}
                {check.error && check.variables === account.id && <span role="alert" className="text-[13px] text-fg-2">{check.error.message}</span>}
                <span className="text-[13px] text-fg-3">
                  {t('{value} of {value2} messages loaded', { value: account.loadedEmails.toLocaleString(), value2: Math.max(account.serverEmails, account.loadedEmails).toLocaleString() })}
                  {account.keep !== 'recent' && (account.keep === 'year' ? t(' · keeping the last year') : t(' · keeping everything'))}
                </span>
                <StorageUsed accountId={account.id} />
              </div>
              {confirming === account.id ? (
                <Confirm
                  question={t('Disconnect it? Nothing is deleted on the mail server.')}
                  yes={t('Remove')}
                  busy={removeAccount.isPending}
                  onYes={() => removeAccount.mutate(account.id)}
                  onNo={() => setConfirming(undefined)}
                />
              ) : (
                <span className="flex flex-none items-center gap-1">
                  {sendable.length > 1 &&
                    account.access !== 'read' &&
                    (me?.mainAccountId === account.id ? (
                      <button
                        type="button"
                        title={t('New mail goes out from this account. Click to choose none in particular.')}
                        disabled={updateMe.isPending}
                        onClick={() => updateMe.mutate({ mainAccountId: null })}
                        className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-[13px] text-fg hover:bg-hover"
                      >
                        <StarIcon size={14} fill="currentColor" />
                        {t('Main')}
                      </button>
                    ) : (
                      <QuietButton disabled={updateMe.isPending} onClick={() => updateMe.mutate({ mainAccountId: account.id })} title={t('Send new mail from this account')}>
                        {t('Use for new mail')}
                      </QuietButton>
                    ))}
                {/* Signing it in again: a new password, or Microsoft or Yahoo again. Said in words when it has a problem;
                    otherwise a quiet icon beside Edit, as it is still there for a working account. */}
                {reconnectsOwn(account) && reconnecting !== account.id && (account.signInRefused || account.lastError) && (
                  <QuietButton onClick={() => setReconnecting(account.id)} title={reconnectLabel(account)}>
                    {t('Reconnect')}
                  </QuietButton>
                )}
                {/* Not for an account whose password was refused: it waits for a new one, as asking again risks a lockout. */}
                {!account.signInRefused && (
                  <QuietButton disabled={check.isPending} onClick={() => check.mutate(account.id)} title={t('Look for new mail on the mail server now')}>
                    {check.isPending && check.variables === account.id ? t('Checking') : t('Check now')}
                  </QuietButton>
                )}
                {/* A mailbox given by an administrator is theirs to change and take back, not the user's. */}
                {!account.shared && (
                  <span className="flex flex-none items-center gap-1">
                    {reconnectsOwn(account) && reconnecting !== account.id && !account.signInRefused && !account.lastError && (
                      <RowIconButton label={`${reconnectLabel(account)}: ${account.address}`} Icon={RefreshIcon} onClick={() => setReconnecting(account.id)} />
                    )}
                    {canEdit && <RowIconButton label={t('Edit {address}', { address: account.address })} Icon={PencilIcon} onClick={() => setEditing(editing === account.id ? undefined : account.id)} />}
                    {canRemove && <RowIconButton label={t('Remove {address}', { address: account.address })} Icon={TrashIcon} onClick={() => setConfirming(account.id)} />}
                  </span>
                )}
                </span>
              )}
              {reconnecting === account.id && (
                <div className="basis-full">
                  <Reconnect account={account} onDone={() => setReconnecting(undefined)} />
                </div>
              )}
              {editing === account.id && (
                <AccountEditForm
                  account={{
                    displayName: account.displayName,
                    color: account.color,
                    keep: account.keep,
                    emptyTrashDays: account.emptyTrashDays,
                    connection: account.kind === 'microsoft' ? undefined : { username: account.username, imap: account.imap, smtp: account.smtp },
                  }}
                  onSave={(changes) => updateAccount.mutateAsync({ id: account.id, ...changes })}
                  onDone={() => setEditing(undefined)}
                  photo={account.access === 'full' ? { url: account.photoUrl, address: account.address, onSet: (photo) => accountPhoto.mutateAsync({ id: account.id, photo }) } : undefined}
                />
              )}
            </CardRow>
          );
        })}
        {onAddAccount ? <AddRow onClick={onAddAccount}>{t('Add account')}</AddRow> : <CardRow className="text-[13px] text-fg-3">{t('Your role uses the mailboxes an administrator gives you. Ask them for another.')}</CardRow>}
      </Card>
      {removeAccount.error && <ErrorNote>{removeAccount.error.message}</ErrorNote>}
    </div>
  );
}

/** The form for one sending address: a new alias when `identity` is absent, otherwise an edit. */
function IdentityForm({ accountId, identity, onDone }: { accountId: string; identity?: Identity; onDone: () => void }) {
  const { create, update } = useIdentityMutations();
  const [address, setAddress] = useState(identity?.address ?? '');
  const [displayName, setDisplayName] = useState(identity?.displayName ?? '');
  const [replyTo, setReplyTo] = useState(identity?.replyTo ?? '');
  const [autoCc, setAutoCc] = useState(identity?.autoCc ?? '');
  const [autoBcc, setAutoBcc] = useState(identity?.autoBcc ?? '');
  const pending = create.isPending || update.isPending;
  const error = create.error ?? update.error;

  function submit(event: FormEvent) {
    event.preventDefault();
    // A form inside the settings window must not submit anything around it.
    event.stopPropagation();
    if (identity) update.mutate({ id: identity.id, displayName, replyTo, autoCc, autoBcc }, { onSuccess: onDone });
    else create.mutate({ accountId, address, displayName, replyTo }, { onSuccess: onDone });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4 rounded-lg bg-panel p-4">
      {!identity && (
        <Field label={t('Address to send as')} type="email" required autoFocus placeholder="alias@yourdomain.com" value={address} onChange={(e) => setAddress(e.target.value)} />
      )}
      <div className="flex flex-wrap gap-3">
        <Field label={t('Name shown to recipients')} className="flex-[1_1_200px]" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        <Field label={t('Reply-to (optional)')} type="email" className="flex-[1_1_200px]" value={replyTo} onChange={(e) => setReplyTo(e.target.value)} />
      </div>
      {identity && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap gap-3">
            <Field label={t('Always Cc (optional)')} className="flex-[1_1_200px]" placeholder="team@yourdomain.com" value={autoCc} onChange={(e) => setAutoCc(e.target.value)} />
            <Field label={t('Always Bcc (optional)')} className="flex-[1_1_200px]" placeholder="records@yourdomain.com" value={autoBcc} onChange={(e) => setAutoBcc(e.target.value)} />
          </div>
          <p className="text-[13px] text-fg-3">{t('Put on every message written from this address, new ones, replies and forwards. They can still be taken off a message before it is sent. Up to ten each, separated by commas.')}</p>
        </div>
      )}
      {!identity && (
        <p className="text-[13px] text-fg-3">
          {t('The account\'s mail server must allow it to send as this address. If it does not, sending from it will fail with the server\'s reason.')}
        </p>
      )}
      {error && <ErrorNote>{error.message}</ErrorNote>}
      <div className="flex items-center gap-2">
        <PrimaryButton type="submit" disabled={pending} className="h-9">
          {pending ? t('Saving') : identity ? t('Save') : t('Add address')}
        </PrimaryButton>
        <GhostButton type="button" onClick={onDone} className="h-9">
          {t('Cancel')}
        </GhostButton>
      </div>
    </form>
  );
}

/** Account › Sending addresses: each account's own address and its aliases, as one list per account. */
function SendingAddresses({ account, identities }: { account: Account; identities: Identity[] }) {
  const { update, remove } = useIdentityMutations();
  // 'new' while adding an alias, an identity id while editing one.
  const [editing, setEditing] = useState<string>();
  const error = update.error ?? remove.error;

  return (
    <section className="flex flex-col gap-2.5">
      {/* The heading says which mail server these addresses send through; the addresses themselves are the rows. */}
      <GroupHeading
        lead={<AccountMark color={account.color} />}
        aside={
          <span className="flex-none text-xs text-fg-3">
            {tn(identities.length, '{n} address', '{n} addresses')}
          </span>
        }
      >
        {t('Sent through')} <span className="font-medium text-fg">{account.smtp.host}</span>
      </GroupHeading>

      <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-xl border border-line">
        {identities.map((identity) => {
          const primary = identity.address === account.address;
          if (editing === identity.id) {
            return (
              <li key={identity.id} className="p-2">
                <IdentityForm accountId={account.id} identity={identity} onDone={() => setEditing(undefined)} />
              </li>
            );
          }
          return (
            <li key={identity.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 pr-2.5 pl-4">
              <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 truncate font-medium">{identity.address}</span>
                  <Badge>{primary ? t('Account address') : t('Alias')}</Badge>
                  {identity.isDefault && <Badge strong>{t('Default')}</Badge>}
                </div>
                <span className="truncate text-[13px] text-fg-3">
                  {identity.displayName || t('No name set')}
                  {identity.replyTo ? t(' · replies go to {replyTo}', { replyTo: identity.replyTo }) : ''}
                  {identity.autoCc ? t(' · always Cc {autoCc}', { autoCc: identity.autoCc }) : ''}
                  {identity.autoBcc ? t(' · always Bcc {autoBcc}', { autoBcc: identity.autoBcc }) : ''}
                </span>
              </div>

              {/* Fixed slots, so the buttons line up from row to row whichever ones a row has. */}
              <div className="flex flex-none items-center gap-1">
                <span className="flex w-[104px] justify-end">
                  {!identity.isDefault && (
                    <button
                      type="button"
                      disabled={update.isPending}
                      onClick={() => update.mutate({ id: identity.id, isDefault: true })}
                      className="h-8 rounded-lg px-2.5 text-[13px] whitespace-nowrap text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {t('Set as default')}
                    </button>
                  )}
                </span>
                <RowIconButton label={t('Edit {address}', { address: identity.address })} Icon={PencilIcon} onClick={() => setEditing(identity.id)} />
                <span className="flex size-8">
                  {!primary && <RowIconButton label={t('Remove {address}', { address: identity.address })} Icon={TrashIcon} disabled={remove.isPending} onClick={() => remove.mutate(identity.id)} />}
                </span>
              </div>
            </li>
          );
        })}

        <li className={editing === 'new' ? 'p-2' : ''}>
          {editing === 'new' ? (
            <IdentityForm accountId={account.id} onDone={() => setEditing(undefined)} />
          ) : (
            <AddRow onClick={() => setEditing('new')}>{t('Add an alias')}</AddRow>
          )}
        </li>
      </ul>
      {error && <ErrorNote>{error.message}</ErrorNote>}
      <SuggestedAddresses account={account} displayName={identities.find((i) => i.address === account.address)?.displayName ?? ''} />
    </section>
  );
}

/**
 * Aliases Dakiya found and that are not sending addresses yet, each one click from being one: those Microsoft lists for
 * a work or school mailbox, and those the account's mail keeps arriving at. Added, an alias has its own signature.
 */
function SuggestedAddresses({ account, displayName }: { account: Account; displayName: string }) {
  const suggested = useSuggestedAddresses(account.id);
  const { create } = useIdentityMutations();
  const list = suggested.data ?? [];
  if (list.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <span className="px-1 text-[13px] text-fg-3">{t('Found for this account. Added, each can have its own signature; the mail server decides whether it may be sent from.')}</span>
      <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-xl border border-dashed border-line">
        {list.map((s) => (
          <li key={s.address} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 pr-2.5 pl-4">
            <span className="flex min-w-0 flex-[1_1_240px] flex-col">
              <span className="truncate">{s.address}</span>
              <span className="truncate text-[13px] text-fg-3">
                {s.source === 'microsoft' ? t('Listed by Microsoft for this mailbox') : tn(s.messages ?? 0, 'Mail arrives here addressed to it ({n} message)', 'Mail arrives here addressed to it ({n} messages)')}
              </span>
            </span>
            <button
              type="button"
              disabled={create.isPending}
              aria-label={t('Add {address}', { address: s.address })}
              onClick={() => create.mutate({ accountId: account.id, address: s.address, ...(displayName ? { displayName } : {}) })}
              className="h-8 flex-none rounded-lg px-2.5 text-[13px] whitespace-nowrap text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('Add')}
            </button>
          </li>
        ))}
      </ul>
      {create.error && <ErrorNote>{create.error.message}</ErrorNote>}
    </div>
  );
}

/** One sending address's signature, as a section of its account's card. */
function SignatureEditor({ identity, primary }: { identity: Identity; primary: boolean }) {
  const { update } = useIdentityMutations();
  const saved = identity.signature ?? '';
  const savedHtml = identity.signatureHtml || textToHtml(saved);
  const [body, setBody] = useState({ html: savedHtml, text: saved });
  const dirty = body.html !== savedHtml && !(body.html === '' && saved === '');
  const editor = useRef<EditorHandle | undefined>(undefined);
  const [pictureProblem, setPictureProblem] = useState<string>();
  // A picture on its own is a signature too.
  const hasContent = body.text.trim() !== '' || /<img\b/i.test(body.html);

  return (
    <form
      className="flex flex-col gap-2.5 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        // The plain text is kept alongside, for the plain version of each message.
        if (body.html.length > 700_000) return setPictureProblem(t('The signature is too large. Use fewer or smaller pictures.'));
        update.mutate({ id: identity.id, signature: body.text.trim(), signatureHtml: hasContent ? body.html : '' });
      }}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 truncate font-medium">{identity.address}</span>
        <Badge>{primary ? t('Account address') : t('Alias')}</Badge>
        {saved && <Badge strong>{t('Has a signature')}</Badge>}
      </div>
      <div className="flex h-44 flex-col overflow-hidden rounded-[10px] border border-line-strong">
        <RichEditor
          initialHtml={savedHtml}
          placeholder={t('No signature')}
          autoFocus={false}
          onChange={(html, text) => setBody({ html, text })}
          handleRef={editor}
          dataPictures
          // A signature's pictures are kept inside it, made small first: a logo, a photo of the writer.
          onPictures={(files) => {
            setPictureProblem(undefined);
            for (const file of files) {
              pictureForSignature(file).then(
                (src) => editor.current?.insert(`<img src="${src}" alt="">`),
                (err: unknown) => setPictureProblem(err instanceof Error ? err.message : t('The picture could not be added.')),
              );
            }
          }}
        />
      </div>
      {pictureProblem && <ErrorNote>{pictureProblem}</ErrorNote>}
      {update.error && <ErrorNote>{update.error.message}</ErrorNote>}
      <div className="flex items-center gap-3">
        <PrimaryButton type="submit" disabled={!dirty || update.isPending} className="h-9">
          {update.isPending ? t('Saving') : t('Save')}
        </PrimaryButton>
        {!dirty && update.isSuccess && (
          <span role="status" className="text-[13px] text-fg-3">
            {t('Saved')}
          </span>
        )}
      </div>
    </form>
  );
}

/** Account › Signatures: one account's sending addresses, each with its signature. */
function AccountSignatures({ account, identities }: { account: Account; identities: Identity[] }) {
  return (
    <section className="flex flex-col gap-2.5">
      <AccountHeading account={account} />
      <Card>
        {identities.map((identity) => (
          <SignatureEditor key={identity.id} identity={identity} primary={identity.address === account.address} />
        ))}
      </Card>
    </section>
  );
}

/** Mail › Folders: one account's folders as a list, with a plus button in its heading to add one. */
function AccountFolders({ account, mailboxes }: { account: Account; mailboxes: Mailbox[] }) {
  const { create, rename, remove, recolor } = useFolderMutations();
  const folders = customFolders(mailboxes, account.id);
  // Where a folder is being added: 'top' for the account itself, or the id of the folder it goes inside.
  const [addingIn, setAddingIn] = useState<string>();
  const adding = addingIn === 'top';
  const [newName, setNewName] = useState('');
  const [renaming, setRenaming] = useState<string>();
  const [name, setName] = useState('');
  const [deleting, setDeleting] = useState<string>();
  const error = rename.error ?? remove.error ?? recolor.error;
  const nameInput = 'h-9 min-w-0 flex-[1_1_200px] rounded-lg border border-line-strong bg-transparent px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';

  function closeAdd() {
    create.reset();
    setNewName('');
    setAddingIn(undefined);
  }
  function openAdd(where: string) {
    create.reset();
    setNewName('');
    setAddingIn(where);
  }

  /** The form for a new folder, in the account itself or inside one of its folders. */
  const addForm = (parent?: { id: string; label: string; depth: number }) => (
    <form
      className="flex flex-wrap items-center gap-2 p-3"
      style={parent ? { paddingLeft: 16 + (parent.depth + 1) * 16 } : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        create.mutate({ accountId: account.id, name: newName.trim(), ...(parent ? { parentId: parent.id } : {}) }, { onSuccess: closeAdd });
      }}
    >
      <input
        autoFocus
        aria-label={parent ? t('Name of the new folder inside {label}', { label: parent.label }) : t('New folder name')}
        value={newName}
        onChange={(e) => setNewName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            closeAdd();
          }
        }}
        placeholder={parent ? t('Folder inside {label}', { label: parent.label }) : t('Folder name')}
        className={nameInput}
      />
      <PrimaryButton type="submit" disabled={create.isPending || !newName.trim()} className="h-9">
        {create.isPending ? t('Creating') : t('Create folder')}
      </PrimaryButton>
      <GhostButton type="button" onClick={closeAdd} className="h-9">
        {t('Cancel')}
      </GhostButton>
      {create.error && (
        <div className="basis-full">
          <ErrorNote>{create.error.message}</ErrorNote>
        </div>
      )}
    </form>
  );

  return (
    <section className="flex flex-col gap-2.5">
      <AccountHeading
        account={account}
        aside={
          <button
            type="button"
            aria-label={t('New folder in {address}', { address: account.address })}
            title={t('New folder')}
            aria-expanded={adding}
            onClick={() => (adding ? closeAdd() : openAdd('top'))}
            className="flex size-8 flex-none items-center justify-center rounded-lg text-fg-2 hover:bg-hover hover:text-fg"
          >
            <PlusIcon size={16} strokeWidth={1.8} />
          </button>
        }
      />
      <Card>
        {adding && addForm()}

        {folders.length === 0 && !adding && <CardRow className="text-[13px] text-fg-3">{t('No folders of your own in this account yet. Use the plus button above to add one.')}</CardRow>}

        {folders.map(({ mailbox, label, depth }) =>
          renaming === mailbox.id ? (
            <form
              key={mailbox.id}
              className="flex flex-wrap items-center gap-2 p-3"
              onSubmit={(event) => {
                event.preventDefault();
                event.stopPropagation();
                rename.mutate({ id: mailbox.id, name: name.trim() }, { onSuccess: () => setRenaming(undefined) });
              }}
            >
              <input autoFocus aria-label={t('New name for {label}', { label })} value={name} onChange={(e) => setName(e.target.value)} className={nameInput} />
              <PrimaryButton type="submit" disabled={rename.isPending || !name.trim()} className="h-9">
                {rename.isPending ? t('Saving') : t('Rename')}
              </PrimaryButton>
              <GhostButton type="button" onClick={() => setRenaming(undefined)} className="h-9">
                {t('Cancel')}
              </GhostButton>
            </form>
          ) : (
            <Fragment key={mailbox.id}>
            <CardRow>
              <span className="flex min-w-0 flex-[1_1_180px] items-center gap-2.5" style={{ paddingLeft: depth * 16 }}>
                <FolderGlyph color={mailbox.color} />
                <span className="min-w-0 truncate font-medium">{label}</span>
                <Badge>
                  {tn(mailbox.totalEmails, '{n} message', '{n} messages')}
                </Badge>
              </span>

              {deleting === mailbox.id ? (
                <Confirm
                  question={t('Delete it and its {totalEmails} messages from the mail server? This cannot be undone.', { totalEmails: mailbox.totalEmails })}
                  yes={t('Delete')}
                  busy={remove.isPending}
                  onYes={() => remove.mutate(mailbox.id, { onSuccess: () => setDeleting(undefined) })}
                  onNo={() => setDeleting(undefined)}
                />
              ) : (
                <>
                  <span role="group" aria-label={t('Colour for {label}', { label })} className="flex max-w-[224px] flex-none flex-wrap items-center gap-1">
                    {FOLDER_COLORS.map((color) => (
                      <button
                        key={color}
                        type="button"
                        aria-label={colourName(color)}
                        aria-pressed={mailbox.color === color}
                        disabled={recolor.isPending}
                        onClick={() => recolor.mutate({ id: mailbox.id, color: mailbox.color === color ? null : color })}
                        className={'flex size-6 items-center justify-center rounded-full border-[1.5px] ' + (mailbox.color === color ? 'border-fg-2' : 'border-transparent')}
                      >
                        <span className="size-3.5 rounded-full" style={{ backgroundColor: color }} />
                      </button>
                    ))}
                    {/* Any other colour, from the browser's own picker. */}
                    <ColorPicker
                      value={mailbox.color ?? '#8f8df5'}
                      label={t('Another colour for {label}', { label })}
                      onPick={(color) => color !== mailbox.color && recolor.mutate({ id: mailbox.id, color })}
                      className={
                        'flex size-6 items-center justify-center rounded-full border-[1.5px] text-fg-2 hover:text-fg disabled:opacity-50 ' +
                        (mailbox.color && !(FOLDER_COLORS as readonly string[]).includes(mailbox.color) ? 'border-fg-2' : 'border-line-strong')
                      }
                    >
                      <PlusIcon size={11} strokeWidth={2} />
                    </ColorPicker>
                  </span>
                  <span className="flex flex-none items-center gap-1">
                    <RowIconButton label={t('New folder inside {label}', { label })} Icon={PlusIcon} onClick={() => (addingIn === mailbox.id ? closeAdd() : openAdd(mailbox.id))} />
                    <RowIconButton
                      label={t('Rename {label}', { label })}
                      Icon={PencilIcon}
                      onClick={() => {
                        rename.reset();
                        setName(label);
                        setRenaming(mailbox.id);
                      }}
                    />
                    <RowIconButton label={t('Delete {label}', { label })} Icon={TrashIcon} onClick={() => setDeleting(mailbox.id)} />
                  </span>
                </>
              )}
            </CardRow>
            {addingIn === mailbox.id && addForm({ id: mailbox.id, label, depth })}
            </Fragment>
          ),
        )}
      </Card>
      {error && <ErrorNote>{error.message}</ErrorNote>}
    </section>
  );
}

/** A stored instant as the value of a date-and-time field, in the reader's own time zone. */
function toLocalInput(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const fromLocalInput = (value: string): string | null => (value ? new Date(value).toISOString() : null);

function autoReplyStatus(settings: AutoReplyOptions, now = new Date()): string {
  if (!settings.enabled) return t('Off');
  const when = (iso: string) => new Date(iso).toLocaleString(formatLocale(), { dateStyle: 'medium', timeStyle: 'short' });
  if (settings.endsAt && new Date(settings.endsAt) <= now) return t('Ended {value}', { value: when(settings.endsAt) });
  if (settings.startsAt && new Date(settings.startsAt) > now) return t('Starts {value}', { value: when(settings.startsAt) });
  return settings.endsAt ? t('On until {value}', { value: when(settings.endsAt) }) : t('On');
}

const check = 'size-4 cursor-pointer accent-accent';
const boxInput = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-transparent px-3 text-fg outline-none focus:border-fg-3';
const linkButton = quietLink;

/**
 * Mail › Automatic replies: one "I am away" message with its dates and advanced
 * options. `target` is an account id, or `all` for the reply shared by every account.
 */
function AutoReplyForm({ target, heading, settings, accounts }: { target: string; heading: ReactNode; settings: AutoReplyOptions; accounts: Account[] }) {
  const save = useSaveAutoReply();
  const id = useId();
  const [enabled, setEnabled] = useState(settings.enabled);
  const [message, setMessage] = useState(settings.message);
  const [timed, setTimed] = useState(Boolean(settings.startsAt || settings.endsAt));
  const [startsAt, setStartsAt] = useState(toLocalInput(settings.startsAt));
  const [endsAt, setEndsAt] = useState(toLocalInput(settings.endsAt));
  const [match, setMatch] = useState(settings.match);
  const [conditions, setConditions] = useState<RuleCondition[]>(settings.conditions);
  const [exceptions, setExceptions] = useState<RuleCondition[]>(settings.exceptions);
  const [intervalDays, setIntervalDays] = useState(String(settings.intervalDays));
  // Open from the start when any advanced option is in use, so nothing that affects replies is hidden.
  const [advanced, setAdvanced] = useState(settings.conditions.length > 0 || settings.exceptions.length > 0 || settings.intervalDays !== 4);
  const [problem, setProblem] = useState<string>();

  const replaceAt = (list: RuleCondition[], index: number, next: RuleCondition) => list.map((c, i) => (i === index ? next : c));
  const removeAt = (list: RuleCondition[], index: number) => list.filter((_, i) => i !== index);

  function submit(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    setProblem(undefined);
    if (enabled && !message.trim()) return setProblem(t('Write the reply before turning it on.'));
    const start = timed ? fromLocalInput(startsAt) : null;
    const end = timed ? fromLocalInput(endsAt) : null;
    if (start && end && new Date(end) <= new Date(start)) return setProblem(t('The end must be after the start.'));
    if ([...conditions, ...exceptions].some((c) => !c.value.trim())) return setProblem(t('Fill in every condition and exception, or remove the empty ones.'));
    const days = Number(intervalDays);
    if (!Number.isInteger(days) || days < 1 || days > 30) return setProblem(t('The number of days must be between 1 and 30.'));
    save.mutate({
      target,
      enabled,
      message,
      startsAt: start,
      endsAt: end,
      match,
      conditions,
      exceptions,
      intervalDays: days,
      // The shared reply is only edited while it is the one in charge.
      ...(target === 'all' ? { applyToAll: true } : {}),
    });
  }

  return (
    <section className="flex flex-col gap-2.5">
      <GroupHeading aside={<Badge strong={autoReplyStatus(settings).startsWith('On')}>{autoReplyStatus(settings)}</Badge>}>{heading}</GroupHeading>

      <form onSubmit={submit} className="flex flex-col gap-4 rounded-xl border border-line p-4">
        <label className="flex cursor-pointer items-center gap-2.5">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className={check} />
          {t('Send automatic replies')}
        </label>

        <label className="flex cursor-pointer items-center gap-2.5">
          <input type="checkbox" checked={timed} onChange={(e) => setTimed(e.target.checked)} className={check} />
          {t('Only during a time period')}
        </label>
        {timed && (
          <div className="flex flex-wrap gap-3 pl-[26px]">
            <label className="flex min-w-0 flex-[1_1_200px] flex-col gap-[7px] text-[13px] text-fg-2">
              {t('From')}
              <input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} className={boxInput} />
            </label>
            <label className="flex min-w-0 flex-[1_1_200px] flex-col gap-[7px] text-[13px] text-fg-2">
              {t('Until')}
              <input type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} className={boxInput} />
            </label>
            <p className="basis-full text-[13px] text-fg-3">{t('Leave either one empty to start now, or to continue until you switch it off.')}</p>
          </div>
        )}

        <div className="flex flex-col gap-[7px]">
          <label htmlFor={id} className="text-[13px] text-fg-2">
            {t('Message')}
          </label>
          <textarea
            id={id}
            rows={5}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={t('Thanks for your message. I am away until Monday and will reply when I am back.')}
            className="resize-y rounded-[10px] border border-line-strong bg-transparent px-3.5 py-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
          />
        </div>

        <button type="button" aria-expanded={advanced} onClick={() => setAdvanced((open) => !open)} className={linkButton}>
          {advanced ? t('Hide advanced options') : t('Advanced options')}
        </button>
        {advanced && (
          <div className="flex flex-col gap-5 rounded-lg bg-panel p-4">
            <fieldset className="flex flex-col gap-2.5">
              <legend className="flex flex-wrap items-center gap-2 pb-2.5 text-[13px] text-fg-2">
                {t('Reply only when')}
                <select
                  aria-label={t('How conditions combine')}
                  value={match}
                  onChange={(e) => setMatch(e.target.value as 'all' | 'any')}
                  className="h-8 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none focus:border-fg-3"
                >
                  <option value="all">{t('all')}</option>
                  <option value="any">{t('any')}</option>
                </select>
                {t('of these are true')}
              </legend>
              {conditions.length === 0 && <p className="text-[13px] text-fg-3">{t('No conditions: everyone who writes is answered.')}</p>}
              {conditions.map((condition, index) => (
                <ConditionRow
                  key={index}
                  condition={condition}
                  accounts={accounts}
                  onChange={(next) => setConditions((list) => replaceAt(list, index, next))}
                  onRemove={() => setConditions((list) => removeAt(list, index))}
                />
              ))}
              {conditions.length < 10 && (
                <button type="button" className={linkButton} onClick={() => setConditions((list) => [...list, { field: 'from', op: 'contains', value: '' }])}>
                  {conditions.length === 0 ? t('Add a condition') : t('Add another condition')}
                </button>
              )}
            </fieldset>

            <fieldset className="flex flex-col gap-2.5">
              <legend className="pb-2.5 text-[13px] text-fg-2">{t('Never reply when any of these are true')}</legend>
              {exceptions.map((condition, index) => (
                <ConditionRow
                  key={index}
                  condition={condition}
                  accounts={accounts}
                  onChange={(next) => setExceptions((list) => replaceAt(list, index, next))}
                  onRemove={() => setExceptions((list) => removeAt(list, index))}
                />
              ))}
              {exceptions.length < 10 && (
                <button type="button" className={linkButton} onClick={() => setExceptions((list) => [...list, { field: 'from', op: 'contains', value: '' }])}>
                  {exceptions.length === 0 ? t('Add an exception') : t('Add another exception')}
                </button>
              )}
            </fieldset>

            <label className="flex flex-wrap items-center gap-2.5">
              {t('Tell the same person again after')}
              <input
                type="number"
                min="1"
                max="30"
                aria-label={t('Days before the same sender is answered again')}
                value={intervalDays}
                onChange={(e) => setIntervalDays(e.target.value)}
                className={boxInput + ' w-20'}
              />
              days
            </label>
          </div>
        )}

        {(problem || save.error) && <ErrorNote>{problem ?? save.error?.message}</ErrorNote>}
        <div className="flex items-center gap-3">
          <PrimaryButton type="submit" disabled={save.isPending} className="h-9">
            {save.isPending ? t('Saving') : t('Save')}
          </PrimaryButton>
          {save.isSuccess && !save.isPending && (
            <span role="status" className="text-[13px] text-fg-3">
              {t('Saved')}
            </span>
          )}
        </div>
      </form>
    </section>
  );
}

function AutoReplies({ accounts }: { accounts: Account[] }) {
  const query = useAutoReplies();
  const save = useSaveAutoReply();
  if (query.error) return <ErrorNote>{query.error.message}</ErrorNote>;
  if (!query.data) return <p className="text-fg-3">{t('Loading')}</p>;
  const { all, autoReplies } = query.data;
  // Forms are keyed by the saved state, so each picks up what the server stored.
  const keyOf = (prefix: string, settings: AutoReplyOptions) => `${prefix}:${JSON.stringify(settings)}`;

  /** The switch saves at once; everything else about the shared reply is kept as it was. */
  function setApplyToAll(applyToAll: boolean) {
    const { applyToAll: _previous, startsAt, endsAt, ...kept } = all;
    save.mutate({ target: 'all', ...kept, startsAt: startsAt ?? null, endsAt: endsAt ?? null, applyToAll });
  }

  return (
    <>
      <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line p-4">
        <input type="checkbox" checked={all.applyToAll} disabled={save.isPending} onChange={(e) => setApplyToAll(e.target.checked)} className={check + ' mt-[3px] flex-none'} />
        <span className="flex flex-col gap-0.5">
          <span className="font-medium">{t('Use one automatic reply for every account')}</span>
          <span className="text-[13px] text-fg-3">
            {all.applyToAll
              ? t('Each account\'s own reply is set aside while this is on, and comes back unchanged when you turn it off.')
              : t('Off: each account below has its own reply.')}
          </span>
        </span>
      </label>
      {save.error && <ErrorNote>{save.error.message}</ErrorNote>}

      {all.applyToAll ? (
        <AutoReplyForm key={keyOf('all', all)} target="all" heading={<span className="font-medium text-fg">{t('All accounts')}</span>} settings={all} accounts={accounts} />
      ) : (
        accounts.map((account) => {
          const settings = autoReplies.find((s) => s.accountId === account.id);
          if (!settings) return null;
          return (
            <AutoReplyForm
              key={keyOf(account.id, settings)}
              target={account.id}
              heading={
                <span className="flex min-w-0 items-center gap-2.5">
                  <AccountMark color={account.color} />
                  <span className="min-w-0 truncate font-medium text-fg">{account.address}</span>
                </span>
              }
              settings={settings}
              accounts={accounts}
            />
          );
        })
      )}
    </>
  );
}

/** One appearance setting: a heading, then a card holding its choices. */
function AppearanceGroup({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      <GroupHeading>
        <span className="font-medium text-fg">{title}</span>
      </GroupHeading>
      <Card>{children}</Card>
      {note && <p className="px-1 text-[13px] text-fg-3">{note}</p>}
    </section>
  );
}

interface ChoiceOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
  preview?: ReactNode;
}

/**
 * A set of either-or choices. Normally each is a full-width row of the card.
 * With `tile` set they become tiles, several to a row, which is how the theme
 * styles are shown: there are many of them and each has a thumbnail.
 */
function Choice<T extends string>({ title, value, options, onChange, note, tile }: {
  title: string;
  value: T;
  options: ChoiceOption<T>[];
  onChange: (value: T) => void;
  note?: string;
  /** Lays the options out as tiles at least this many pixels wide. */
  tile?: number;
}) {
  const name = useId();
  return (
    <AppearanceGroup title={title} {...(note ? { note } : {})}>
      {tile ? (
        <div role="radiogroup" aria-label={title} className="grid gap-2 p-3" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${tile}px, 1fr))` }}>
          {options.map((option) => {
            const selected = value === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                title={option.hint}
                onClick={() => onChange(option.value)}
                className={
                  'flex min-w-0 flex-col gap-1.5 rounded-lg border p-2.5 text-left ' +
                  (selected ? 'border-fg-2 bg-selected' : 'border-line hover:border-line-strong hover:bg-hover')
                }
              >
                {option.preview}
                <span className={'truncate ' + (selected ? 'font-medium' : '')}>{option.label}</span>
              </button>
            );
          })}
        </div>
      ) : (
        options.map((option) => (
          <label key={option.value} className={'flex min-h-11 cursor-pointer items-center gap-3 px-4 py-2 ' + (value === option.value ? 'bg-hover' : 'hover:bg-hover')}>
            <input type="radio" name={name} checked={value === option.value} onChange={() => onChange(option.value)} className={check + ' flex-none'} />
            {option.preview}
            <span className="min-w-0 flex-1">{option.label}</span>
            {option.hint && <span className="flex-none text-[13px] text-fg-3 max-sm:hidden">{option.hint}</span>}
            {value === option.value && <Badge strong>{t('Selected')}</Badge>}
          </label>
        ))
      )}
    </AppearanceGroup>
  );
}

/*
 * Appearance pages. Every choice takes effect at once and is kept on this device.
 */

/**
 * A thumbnail of a theme style. The attributes make the theme tokens resolve to
 * that style inside the thumbnail, so it always shows the real colours.
 */
function StylePreview({ theme, dark, light }: { theme: 'dark' | 'light'; dark?: string; light?: string }) {
  return (
    <span data-theme={theme} data-dark={dark} data-light={light} aria-hidden="true" className="flex h-11 w-full gap-1 rounded-md border border-line-strong bg-bg p-1.5">
      <span className="w-3 rounded-sm bg-selected" />
      <span className="flex flex-1 flex-col justify-center gap-1 rounded-sm border border-line bg-panel px-1.5">
        <span className="h-0.5 w-full rounded-full bg-fg" />
        <span className="h-0.5 w-2/3 rounded-full bg-fg-3" />
      </span>
    </span>
  );
}

/** General › Appearance › Theme: light or dark, the style of each, and the finer points of colour and type. */
function ThemeSettings() {
  const prefs = usePrefs();
  const customAccent = !(ACCENTS as readonly string[]).includes(prefs.accent);
  return (
    <div className="flex flex-col gap-7">
      <Choice
        title={t('Mode')}
        value={prefs.theme}
        onChange={(theme) => setPrefs({ theme })}
        options={[
          { value: 'dark', label: t('Dark') },
          { value: 'light', label: t('Light') },
          { value: 'system', label: t('Match this device'), hint: t('Follows its light or dark setting') },
        ]}
      />

      {/* Only the styles of the mode in use are offered; "Match this device" uses both, so it shows both. */}
      {prefs.theme !== 'light' && (
        <Choice
          title={t('Dark style')}
          tile={104}
          value={prefs.darkStyle}
          onChange={(darkStyle) => setPrefs({ darkStyle })}
          {...(prefs.theme === 'system' ? { note: t('Used when this device is in its dark setting.') } : {})}
          options={[
            { value: 'graphite', label: t('Graphite'), hint: t('Neutral dark grey'), preview: <StylePreview theme="dark" dark="graphite" /> },
            { value: 'carbon', label: t('Carbon'), hint: t('Plain charcoal'), preview: <StylePreview theme="dark" dark="carbon" /> },
            { value: 'black', label: t('Black'), hint: t('True black, suits OLED screens'), preview: <StylePreview theme="dark" dark="black" /> },
            { value: 'slate', label: t('Slate'), hint: t('Cool blue-grey'), preview: <StylePreview theme="dark" dark="slate" /> },
            { value: 'nord', label: t('Nord'), hint: t('Soft arctic blue-grey'), preview: <StylePreview theme="dark" dark="nord" /> },
            { value: 'midnight', label: t('Midnight'), hint: t('Dark with a blue tint'), preview: <StylePreview theme="dark" dark="midnight" /> },
            { value: 'dusk', label: t('Dusk'), hint: t('Dark with an indigo tint'), preview: <StylePreview theme="dark" dark="dusk" /> },
            { value: 'plum', label: t('Plum'), hint: t('Dark with a purple tint'), preview: <StylePreview theme="dark" dark="plum" /> },
            { value: 'ocean', label: t('Ocean'), hint: t('Dark with a teal tint'), preview: <StylePreview theme="dark" dark="ocean" /> },
            { value: 'forest', label: t('Forest'), hint: t('Dark with a green tint'), preview: <StylePreview theme="dark" dark="forest" /> },
            { value: 'mocha', label: t('Mocha'), hint: t('Warm dark brown'), preview: <StylePreview theme="dark" dark="mocha" /> },
            { value: 'ember', label: t('Ember'), hint: t('Dark with a red tint'), preview: <StylePreview theme="dark" dark="ember" /> },
          ]}
        />
      )}

      {prefs.theme !== 'dark' && (
        <Choice
          title={t('Light style')}
          tile={104}
          value={prefs.lightStyle}
          onChange={(lightStyle) => setPrefs({ lightStyle })}
          {...(prefs.theme === 'system' ? { note: t('Used when this device is in its light setting.') } : {})}
          options={[
            { value: 'paper', label: t('Paper'), hint: t('Warm off-white'), preview: <StylePreview theme="light" light="paper" /> },
            { value: 'stone', label: t('Stone'), hint: t('Plain light grey'), preview: <StylePreview theme="light" light="stone" /> },
            { value: 'cool', label: t('Cool'), hint: 'Blue-grey white', preview: <StylePreview theme="light" light="cool" /> },
            { value: 'sky', label: t('Sky'), hint: t('Light with a blue tint'), preview: <StylePreview theme="light" light="sky" /> },
            { value: 'mint', label: t('Mint'), hint: t('Light with a green tint'), preview: <StylePreview theme="light" light="mint" /> },
            { value: 'lavender', label: t('Lavender'), hint: t('Light with a purple tint'), preview: <StylePreview theme="light" light="lavender" /> },
            { value: 'rose', label: t('Rose'), hint: t('Light with a pink tint'), preview: <StylePreview theme="light" light="rose" /> },
            { value: 'peach', label: t('Peach'), hint: t('Light with an orange tint'), preview: <StylePreview theme="light" light="peach" /> },
            { value: 'sand', label: t('Sand'), hint: t('Warm beige'), preview: <StylePreview theme="light" light="sand" /> },
            { value: 'butter', label: t('Butter'), hint: t('Light with a yellow tint'), preview: <StylePreview theme="light" light="butter" /> },
          ]}
        />
      )}

      <AppearanceGroup title={t('Accent colour')} note={t('Used for unread dots, tick boxes and other small highlights. The last button opens your browser\'s colour picker for any other colour.')}>
        <div role="group" aria-label={t('Accent colour')} className="flex flex-wrap items-center gap-1.5 px-3 py-3">
          {ACCENTS.map((color) => (
            <button
              key={color}
              type="button"
              aria-label={t('Accent {color}', { color })}
              aria-pressed={prefs.accent === color}
              onClick={() => setPrefs({ accent: color })}
              className={'flex size-8 items-center justify-center rounded-full border-[1.5px] ' + (prefs.accent === color ? 'border-fg-2' : 'border-transparent')}
            >
              {/* A colour the reader picks is their data, so it is set inline like account and folder colours. */}
              <span className="size-5 rounded-full" style={{ backgroundColor: color }} />
            </button>
          ))}
          <ColorPicker
            value={prefs.accent}
            label={t('Another accent colour')}
            onPick={(accent) => accent !== prefs.accent && setPrefs({ accent })}
            className={'flex size-8 items-center justify-center rounded-full border-[1.5px] text-fg-2 hover:text-fg ' + (customAccent ? 'border-fg-2' : 'border-line-strong')}
          >
            {customAccent ? <span className="size-5 rounded-full" style={{ backgroundColor: prefs.accent }} /> : <PlusIcon size={13} strokeWidth={2} />}
          </ColorPicker>
        </div>
      </AppearanceGroup>

      <Choice
        title={t('Contrast')}
        value={prefs.contrast}
        onChange={(contrast) => setPrefs({ contrast })}
        options={[
          { value: 'normal', label: t('Normal') },
          { value: 'high', label: t('Higher'), hint: t('Stronger secondary text and lines') },
        ]}
      />

      <Choice
        title={t('Motion')}
        value={prefs.motion}
        onChange={(motion) => setPrefs({ motion })}
        note={t('Reduced, drawers and menus appear without sliding, and nothing on screen moves for show.')}
        options={[
          { value: 'system', label: t('As this device asks'), hint: t('Follows its reduce motion setting') },
          { value: 'reduce', label: t('Reduced'), hint: t('Always') },
          { value: 'full', label: t('Full'), hint: t('Always') },
        ]}
      />

      <Choice
        title={t('Font')}
        value={prefs.font}
        onChange={(font) => setPrefs({ font })}
        options={[
          { value: 'geist', label: t('Geist'), hint: t('Dakiya\'s own typeface') },
          { value: 'system', label: t('This device\'s font'), hint: t('Matches your other apps') },
        ]}
      />

      <div>
        <QuietButton onClick={() => setPrefs({ theme: 'dark', darkStyle: 'graphite', lightStyle: 'paper', accent: ACCENTS[0], contrast: 'normal', font: 'geist' })} className="-ml-2.5">
          {t('Reset theme to defaults')}
        </QuietButton>
      </div>
    </div>
  );
}

/** An on/off setting as a full-width row of a card. */
function ToggleRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-3 px-4 py-2 hover:bg-hover">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className={check + ' flex-none'} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span>{label}</span>
        {hint && <span className="text-[13px] text-fg-3">{hint}</span>}
      </span>
      <Badge strong={checked}>{checked ? t('On') : t('Off')}</Badge>
    </label>
  );
}

/** General › Appearance › Message list: how much each row shows and how much room it takes. */
function MessageListSettings() {
  const prefs = usePrefs();
  return (
    <div className="flex flex-col gap-7">
      <AppearanceGroup title={t('Inbox')}>
        <ToggleRow
          label={t('Inbox sections')}
          hint={t('Newsletters, receipts and automatic notifications get tabs of their own, so Primary holds mail from people.')}
          checked={prefs.inboxSections}
          onChange={(inboxSections) => setPrefs({ inboxSections })}
        />
        <ToggleRow
          label={t('Screen first-time senders')}
          hint={t('Mail from someone you have never written to, and who is not in your contacts or safe senders, waits under Screener until you let them in or block them.')}
          checked={prefs.screener}
          onChange={(screener) => setPrefs({ screener })}
        />
      </AppearanceGroup>

      <Choice
        title={t('Row height')}
        value={prefs.density}
        onChange={(density) => setPrefs({ density })}
        note={t('Applies to the list on wide screens. On a phone, messages always use the taller stacked layout.')}
        options={[
          { value: 'comfortable', label: t('Comfortable rows') },
          { value: 'compact', label: t('Compact rows'), hint: t('Fits more messages') },
        ]}
      />

      <AppearanceGroup title={t('What each row shows')}>
        <ToggleRow
          label={t('Group conversations')}
          hint={t('A message and its replies in the same folder share one row, showing who wrote and how many messages there are.')}
          checked={prefs.conversations}
          onChange={(conversations) => setPrefs({ conversations })}
        />
        <ToggleRow
          label={t('Preview text')}
          hint={t('The start of the message, after its subject.')}
          checked={prefs.showPreview}
          onChange={(showPreview) => setPrefs({ showPreview })}
        />
        <ToggleRow
          label={t('Account colour')}
          hint={t('A ring in the colour of the account the message belongs to, around the sender\'s picture (or a small mark at the end of the row, without pictures).')}
          checked={prefs.accountMarks}
          onChange={(accountMarks) => setPrefs({ accountMarks })}
        />
        <ToggleRow
          label={t('Sender pictures')}
          hint={t('Each row starts with the sender\'s picture from your contacts, or their initials.')}
          checked={prefs.senderPictures}
          onChange={(senderPictures) => setPrefs({ senderPictures })}
        />
        <ToggleRow
          label={t('Attachment names')}
          hint={t('A message with attachments shows their names on a line beneath it.')}
          checked={prefs.attachmentChips}
          onChange={(attachmentChips) => setPrefs({ attachmentChips })}
        />
      </AppearanceGroup>

      <AppearanceGroup title={t('Grouping')}>
        <ToggleRow
          label={t('Bundle messages by sender')}
          hint={t('Messages from the same sender share one row, where their newest is; open it to see them all. Applies to the messages loaded so far, not while searching.')}
          checked={prefs.bundleSenders}
          onChange={(bundleSenders) => setPrefs({ bundleSenders })}
        />
        <ToggleRow
          label={t('Date headings')}
          hint={t('Break the list up under Today, Yesterday and earlier dates.')}
          checked={prefs.dateHeadings}
          onChange={(dateHeadings) => setPrefs({ dateHeadings })}
        />
      </AppearanceGroup>

      <AppearanceGroup title={t('Swiping a row on a touch screen')} note={t('Drag a row sideways and let go past the halfway mark of its label to do it. On a mouse or trackpad, rows are not swiped.')}>
        {(['swipeLeft', 'swipeRight'] as const).map((side) => (
          <label key={side} className="flex min-h-11 flex-wrap items-center gap-3 px-4 py-2">
            <span className="min-w-0 flex-1">{side === 'swipeLeft' ? t('Swipe left') : t('Swipe right')}</span>
            <select
              value={prefs[side]}
              onChange={(e) => setPrefs({ [side]: e.target.value as SwipeAction })}
              className="h-9 min-w-[180px] rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none focus:border-fg-3"
            >
              <option value="none">{t('Does nothing')}</option>
              <option value="archive">{t('Archive')}</option>
              <option value="trash">{t('Delete')}</option>
              <option value="read">{t('Mark as read or unread')}</option>
              <option value="flag">{t('Flag or remove the flag')}</option>
              <option value="later">{t('Reply later')}</option>
            </select>
          </label>
        ))}
      </AppearanceGroup>
    </div>
  );
}

/** General › Appearance › Reading: how an open message is drawn and what opening it does. */
function SendingSettings() {
  const prefs = usePrefs();
  const ai = useAi();
  return (
    <div className="flex flex-col gap-7">
      <Choice
        title={t('Undo send')}
        value={prefs.undoSend}
        onChange={(undoSend) => setPrefs({ undoSend })}
        note={t('A sent message waits this long before it leaves, with an Undo button, in case you spot a mistake. It waits on the server, so closing the tab does not lose it; it still goes.')}
        options={[
          { value: 'off', label: t('Off'), hint: t('Send at once') },
          { value: '5', label: '5 seconds' },
          { value: '10', label: '10 seconds' },
          { value: '20', label: '20 seconds' },
          { value: '30', label: '30 seconds' },
        ]}
      />
      {ai.available && (
        <AppearanceGroup title={t('AI help')}>
          <ToggleRow
            label={t('Offer AI help')}
            hint={t('Summaries of conversations, replies drafted for you to edit, and rewriting what you wrote, from {service}. Mail is sent to it only when you ask for help with it.', { service: ai.provider === 'openai' ? 'ChatGPT' : ai.provider === 'gemini' ? 'Gemini' : ai.provider === 'ollama' ? t('Ollama, on a server of your organisation') : 'Claude' })}
            checked={prefs.aiHelp}
            onChange={(aiHelp) => setPrefs({ aiHelp })}
          />
        </AppearanceGroup>
      )}
    </div>
  );
}

/** Mail › Offline: keeping mail in this browser to read, and write, with no connection. */
function OfflineSettings() {
  const prefs = usePrefs();
  return (
    <div className="flex flex-col gap-7">
      <AppearanceGroup title={t('This device')}>
        <ToggleRow
          label={t('Keep mail on this device')}
          hint={t('The newest messages and what you have opened are kept in this browser, so they can be read with no connection. Messages written offline are sent once the connection is back. Kept mail is wiped when you sign out or turn this off. Leave it off on a shared computer.')}
          checked={prefs.offlineMail}
          onChange={(offlineMail) => {
            setPrefs({ offlineMail });
            if (!offlineMail) void forgetMail();
          }}
        />
      </AppearanceGroup>
    </div>
  );
}

/** What each source of sender pictures is, as the list says it. */
function sourceText(id: SenderPictureSource): { label: string; hint: string } {
  switch (id) {
    case 'contact':
      return { label: t('Contact photo'), hint: t('Their photo in your contacts.') };
    case 'domain':
      return { label: t('Your domain pictures'), hint: t('A picture you set below for everyone at a domain.') };
    case 'bimi':
      return { label: t('Brand logo (BIMI)'), hint: t('The logo a company publishes for its mail.') };
    case 'website':
      return { label: t('Website icon'), hint: t('The icon of the company\'s website, fetched by Dakiya\'s server from its homepage.') };
    case 'simpleicons':
      return { label: t('Simple Icons'), hint: t('A brand mark from a set kept with Dakiya, matched by the company\'s name. Nothing is looked up.') };
    case 'brandfetch':
      return { label: t('Brandfetch'), hint: t('Logos from Brandfetch, loaded by your browser: Brandfetch learns which companies mail you, and your address.') };
    case 'gravatar':
      return { label: t('Gravatar'), hint: t('The picture a person keeps at Gravatar. Dakiya\'s server asks Gravatar for your senders\' addresses and keeps what it finds.') };
  }
}

/** Mail › Sender pictures: where pictures come from, in the order tried, each on or off; and pictures for whole domains. */
function SenderPictureSettings() {
  const prefs = usePrefs();
  const me = useMe().data?.senderPictures;
  const update = useUpdateMe();
  const sources = me?.sources ?? [];
  const save = (next: { id: SenderPictureSource; on: boolean }[]) => update.mutate({ pictureSources: next });
  const move = (index: number, by: number) => {
    const next = [...sources];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    save(next);
  };
  return (
    <div className="flex flex-col gap-7">
      <AppearanceGroup
        title={t('Where pictures come from')}
        note={t('Tried from the top: the first that has a picture for a sender is shown; with none, their initials. Every source but the contact photo is used only on mail your mail server found really came from that sender.')}
      >
        {sources.map((source, index) => {
          const text = sourceText(source.id);
          const unavailable = source.id === 'brandfetch' && !me?.brandfetchReady;
          return (
            <div key={source.id} className="flex min-h-11 items-center gap-2 px-4 py-2">
              <input
                type="checkbox"
                aria-label={text.label}
                checked={source.on && !unavailable}
                disabled={unavailable || update.isPending}
                onChange={(e) => save(sources.map((s) => (s.id === source.id ? { ...s, on: e.target.checked } : s)))}
                className={check + ' flex-none'}
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span>{text.label}</span>
                <span className="text-[13px] text-fg-3">{unavailable ? t('An administrator sets Brandfetch up first, under Administration.') : text.hint}</span>
              </span>
              <RowIconButton label={t('Move {label} up', { label: text.label })} Icon={ChevronUpIcon} disabled={index === 0 || update.isPending} onClick={() => move(index, -1)} />
              <RowIconButton label={t('Move {label} down', { label: text.label })} Icon={ChevronDownIcon} disabled={index === sources.length - 1 || update.isPending} onClick={() => move(index, 1)} />
            </div>
          );
        })}
      </AppearanceGroup>
      {update.error && <ErrorNote>{update.error.message}</ErrorNote>}
      <DomainPictures />
      {!prefs.senderPictures && (
        <p className="text-[13px] text-fg-3">{t('Pictures are turned off in the message list (Message list, Sender pictures); they still show in an open message.')}</p>
      )}
    </div>
  );
}

/** Pictures set for every sender at a domain, such as a company's or a family's own. */
function DomainPictures() {
  const client = useQueryClient();
  const list = useQuery({ queryKey: ['domain-pictures'], queryFn: () => request<{ domains: DomainPicture[] }>('GET', '/api/sender-pictures/domains') });
  const [domain, setDomain] = useState('');
  const [file, setFile] = useState<File>();
  const [problem, setProblem] = useState<string>();
  const changed = () => void client.invalidateQueries({ queryKey: ['domain-pictures'] }).then(() => client.invalidateQueries({ queryKey: ['emails'] }));
  const put = useMutation({
    mutationFn: ({ name, photo }: { name: string; photo: string }) => request('PUT', `/api/sender-pictures/domains/${encodeURIComponent(name)}`, { photo }),
    onSuccess: () => {
      setDomain('');
      changed();
    },
    onError: (err: Error) => setProblem(err.message),
  });
  const remove = useMutation({ mutationFn: (name: string) => request('DELETE', `/api/sender-pictures/domains/${encodeURIComponent(name)}`), onSuccess: changed });
  const name = domain.trim().toLowerCase().replace(/^.*@/, '');
  return (
    <AppearanceGroup title={t('Pictures for whole domains')} note={t('Shown for everyone who writes from that domain or the domains inside it, where Your domain pictures is on.')}>
      {(list.data?.domains ?? []).map((d) => (
        <div key={d.domain} className="flex min-h-11 items-center gap-3 px-4 py-2">
          <Avatar name={d.domain} address={d.domain} src={d.url} size={28} />
          <span className="min-w-0 flex-1 truncate">{d.domain}</span>
          <RowIconButton label={t('Remove {name}', { name: d.domain })} Icon={TrashIcon} disabled={remove.isPending} onClick={() => remove.mutate(d.domain)} />
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <input
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder={t('example.com')}
          aria-label={t('Domain')}
          className="h-10 min-w-0 flex-[1_1_200px] rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
        />
        <label className={'flex h-10 cursor-pointer items-center rounded-[10px] border border-line-strong px-3 text-[13px] ' + (/\./.test(name) ? 'hover:bg-hover' : 'pointer-events-none opacity-50')}>
          {t('Choose picture')}
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="sr-only"
            disabled={!/\./.test(name)}
            onChange={(e) => {
              setProblem(undefined);
              const chosen = e.target.files?.[0];
              e.target.value = '';
              if (chosen) setFile(chosen);
            }}
          />
        </label>
      </div>
      {problem && <div className="px-4 pb-3"><ErrorNote>{problem}</ErrorNote></div>}
      {file && (
        <PhotoCropper
          file={file}
          onDone={(photo) => {
            setFile(undefined);
            put.mutate({ name, photo });
          }}
          onCancel={() => setFile(undefined)}
        />
      )}
    </AppearanceGroup>
  );
}

function ReadingSettings() {
  const prefs = usePrefs();
  return (
    <div className="flex flex-col gap-7">
      <Choice
        title={t('Text size')}
        value={prefs.readingSize}
        onChange={(readingSize) => setPrefs({ readingSize })}
        note={t('Sets the base size of a message\'s text. Messages that fix their own sizes, as many newsletters do, are not changed.')}
        options={[
          { value: 'small', label: t('Small') },
          { value: 'medium', label: t('Medium') },
          { value: 'large', label: t('Large') },
        ]}
      />

      <Choice
        title={t('Where an open message goes')}
        value={prefs.readingPane}
        onChange={(readingPane) => setPrefs({ readingPane })}
        note={t('Beside or beneath the list, the list stays in view while you read, and choosing another message opens it in place. This applies on a wide window; on a phone or a narrow window an open message always fills the screen.')}
        options={[
          { value: 'full', label: t('In place of the list'), hint: t('The most room to read') },
          { value: 'right', label: t('Beside the list'), hint: t('List on the left') },
          { value: 'below', label: t('Beneath the list'), hint: t('List at the top') },
        ]}
      />

      <Choice
        title={t('How wide an open message is')}
        value={prefs.readingWidth}
        onChange={(readingWidth) => setPrefs({ readingWidth })}
        note={t('This only makes a difference on a wide window. In a column, long lines of text are easier to read and the rest of the panel stays empty. Edge to edge suits wide newsletters and tables.')}
        options={[
          { value: 'comfortable', label: t('A column on the left'), hint: t('Easier to read') },
          { value: 'full', label: t('Edge to edge'), hint: t('Fills the whole panel') },
        ]}
      />

      <Choice
        title={t('Pictures from the sender')}
        value={prefs.remoteImages}
        onChange={(remoteImages) => setPrefs({ remoteImages })}
        note={
          prefs.imageProxy
            ? t('Pictures are fetched by Dakiya and passed on, so the sender does not see your address; they can still tell the message was opened, and when. Pictures attached to the message itself are always shown.')
            : t('Loading a sender\'s pictures tells them that you opened the message, when, and roughly where from. Pictures attached to the message itself are always shown.')
        }
        options={[
          { value: 'ask', label: t('Hide until I ask'), hint: t('A "Show images" link appears') },
          { value: 'always', label: t('Always show') },
        ]}
      />
      <ToggleRow
        label={t('Remove tracking codes from links')}
        hint={t('Takes utm_ codes, click ids (fbclid, gclid) and similar off links in mail, so the sender\'s analytics learn less about your click. The page opens the same.')}
        checked={prefs.cleanLinks}
        onChange={(cleanLinks) => setPrefs({ cleanLinks })}
      />
      <ToggleRow
        label={t('Load pictures through Dakiya')}
        hint={t('Keeps your address from senders. Off loads them straight from the sender, which can be a little faster.')}
        checked={prefs.imageProxy}
        onChange={(imageProxy) => setPrefs({ imageProxy })}
      />

      <AppearanceGroup title={t('Opening a message')}>
        <ToggleRow
          label={t('Mark it as read')}
          hint={t('Off leaves a message unread until you mark it yourself.')}
          checked={prefs.markReadOnOpen}
          onChange={(markReadOnOpen) => setPrefs({ markReadOnOpen })}
        />
      </AppearanceGroup>

      <AppearanceGroup
        title={t('HTML messages in the dark theme')}
        note={t('Off shows them on a white page, as their senders designed them. Either way, a link under each message switches that one message. Plain-text messages always follow the theme.')}
      >
        <ToggleRow label={t('Recolour HTML messages to match the dark theme')} checked={prefs.darkenMail} onChange={(darkenMail) => setPrefs({ darkenMail })} />
      </AppearanceGroup>
    </div>
  );
}

/** General › Appearance › Language, date and time: the words of Dakiya, how dates and times are written, and in which time zone. */
function DateTimeSettings() {
  const prefs = usePrefs();
  const zones = timeZones();
  // A sample a few hours old, so every setting on this page has something to show.
  const sample = new Date(Date.now() - 3 * 3_600_000 - 12 * 60_000).toISOString();
  const older = new Date(Date.now() - 40 * 86_400_000).toISOString();

  return (
    <div className="flex flex-col gap-7">
      <Choice
        title={t('Language')}
        value={chosenLanguage()}
        // The page reloads in the new language.
        onChange={(lang) => setLanguage(lang)}
        options={[
          { value: 'auto', label: t('Automatic'), hint: t('This browser\'s language, when Dakiya has it; otherwise English') },
          // Each named in itself, so it can be found by someone who does not read the one on screen.
          ...LANGUAGES.map((l) => ({ value: l.id, label: l.name })),
        ]}
        note={t('The translations were made by machine and may read awkwardly in places. Mail itself is never translated unless you ask.')}
      />

      <AppearanceGroup title={t('How it looks now')}>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-1.5 px-4 py-3 text-[13px]">
          <dt className="text-fg-3">{t('In the list, today')}</dt>
          <dd>{shortTime(sample)}</dd>
          <dt className="text-fg-3">{t('In the list, older')}</dt>
          <dd>{shortTime(older)}</dd>
          <dt className="text-fg-3">{t('On an open message')}</dt>
          <dd>{longTime(sample)}</dd>
        </dl>
      </AppearanceGroup>

      <Choice
        title={t('Time format')}
        value={prefs.timeFormat}
        onChange={(timeFormat) => setPrefs({ timeFormat })}
        options={[
          { value: 'auto', label: t('Automatic'), hint: t('This browser\'s language') },
          { value: '12h', label: t('12-hour'), hint: '2:30 PM' },
          { value: '24h', label: t('24-hour'), hint: '14:30' },
        ]}
      />

      <Choice
        title={t('Date format')}
        value={prefs.dateFormat}
        onChange={(dateFormat) => setPrefs({ dateFormat })}
        options={[
          { value: 'auto', label: t('Automatic'), hint: t('This browser\'s language') },
          { value: 'dmy', label: t('Day first'), hint: '7 Oct' },
          { value: 'mdy', label: t('Month first'), hint: t('Oct 7') },
          { value: 'iso', label: t('Numeric'), hint: '2026-10-07' },
        ]}
      />

      <AppearanceGroup title={t('Time zone')} note={t('This device is set to {value}.', { value: deviceTimeZone() })}>
        <label className="flex flex-wrap items-center gap-3 px-4 py-3">
          <span className="flex-none">{t('Show times in')}</span>
          <select
            value={prefs.timeZone}
            onChange={(e) => setPrefs({ timeZone: e.target.value })}
            className="h-10 min-w-0 flex-[1_1_220px] rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none focus:border-fg-3"
          >
            <option value="auto">{t('This device\'s time zone')}</option>
            {/* Keeps a saved zone selectable even if this browser cannot list zones. */}
            {prefs.timeZone !== 'auto' && !zones.includes(prefs.timeZone) && <option value={prefs.timeZone}>{prefs.timeZone}</option>}
            {zones.map((name) => (
              <option key={name} value={name}>
                {name.replace(/_/g, ' ')}
              </option>
            ))}
          </select>
        </label>
      </AppearanceGroup>

      <AppearanceGroup title={t('In the message list')}>
        <ToggleRow
          label={t('Relative times for today')}
          hint={t('Show "5 min ago" or "3 h ago" for today\'s messages instead of a clock time.')}
          checked={prefs.relativeTimes}
          onChange={(relativeTimes) => setPrefs({ relativeTimes })}
        />
      </AppearanceGroup>

      <AppearanceGroup title={t('On an open message')}>
        <ToggleRow label={t('Day of the week')} hint={t('Start the date with Mon, Tue and so on.')} checked={prefs.showWeekday} onChange={(showWeekday) => setPrefs({ showWeekday })} />
        <ToggleRow
          label={t('How long ago')}
          hint={t('Add "(3 hours ago)" after the date, for messages from the last month.')}
          checked={prefs.showAgo}
          onChange={(showAgo) => setPrefs({ showAgo })}
        />
      </AppearanceGroup>
    </div>
  );
}

const PUSH_UNAVAILABLE: Record<Extract<PushState, { kind: 'unsupported' }>['why'], string> = {
  insecure: t('Not available here. Browsers only allow this on a secure page, one opened over HTTPS. This page is not, so Dakiya would need HTTPS set up first.'),
  browser: t('This browser cannot receive notifications in the background.'),
  development: t('Not available while Dakiya runs from its development server. It works once the built app is served over HTTPS.'),
  server: t('This Dakiya server has not been given the keys it needs to send notifications.'),
};

/** Sends a test to every phone and browser the person turned notifications on in. */
function TestNotification() {
  const [state, setState] = useState<{ busy?: boolean; said?: string }>({});
  async function send() {
    setState({ busy: true });
    try {
      const phones = await sendTestNotification();
      setState({ said: phones === 0 ? t('Sent to your browsers.') : tn(phones, 'Sent to one phone and your browsers.', 'Sent to {n} phones and your browsers.') });
    } catch (err) {
      setState({ said: err instanceof Error ? err.message : t('That did not work.') });
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-3">
      <QuietButton onClick={() => void send()} disabled={state.busy} className="-ml-2.5">
        {state.busy ? t('Sending') : t('Send a test notification')}
      </QuietButton>
      {state.said && <span className="text-[13px] text-fg-3">{state.said}</span>}
    </div>
  );
}

/** The switch for notifications that arrive while Dakiya is closed. */
function ClosedNotifications() {
  const [state, setState] = useState<PushState>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    void pushState().then(setState);
  }, []);

  async function toggle(on: boolean) {
    setBusy(true);
    setProblem(undefined);
    try {
      setState(await (on ? enablePush() : disablePush()));
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t('That did not work.'));
    } finally {
      setBusy(false);
    }
  }

  if (!state) return <CardRow className="text-[13px] text-fg-3">{t('Checking what this browser can do.')}</CardRow>;
  if (state.kind === 'unsupported') return <CardRow className="text-[13px] text-fg-3">{PUSH_UNAVAILABLE[state.why]}</CardRow>;
  return (
    <>
      <ToggleRow
        label={t('Notify me when Dakiya is closed')}
        hint={t('New mail is announced by your browser or phone even with no Dakiya tab open. Set per browser, so turn it on in each one you want it in.')}
        checked={state.kind === 'on'}
        onChange={(on) => !busy && void toggle(on)}
      />
      {state.kind === 'blocked' && (
        <CardRow className="text-[13px] text-fg-3">{t('Your browser is set to block notifications from this site. Allow them in the browser\'s site settings, then turn this on.')}</CardRow>
      )}
      {problem && <CardRow className="text-[13px] text-fg-2">{problem}</CardRow>}
    </>
  );
}

/** Each mail account announced or not, on every device: one full of automatic mail can stay silent. */
function AnnouncedAccounts({ muted, onChange }: { muted: string[]; onChange: (muted: string[]) => void }) {
  const accounts = useAccounts().data ?? [];
  if (accounts.length < 2) return null;
  return (
    <AppearanceGroup title={t('Accounts announced')} note={t('Kept with your sign-in, so it holds on every device, phones included. Mail in an account turned off still arrives and shows in the list.')}>
      {accounts.map((account) => (
        <ToggleRow
          key={account.id}
          label={account.address}
          hint={muted.includes(account.id) ? t('Silent: nothing is announced from it') : t('New mail is announced')}
          checked={!muted.includes(account.id)}
          onChange={(on) => onChange(on ? muted.filter((id) => id !== account.id) : [...muted, account.id])}
        />
      ))}
    </AppearanceGroup>
  );
}

/** Mail › Team mailboxes: your name on replies from mailboxes shared with a team. */
/** General › Your picture: the person's own, beside their sign-in. */
function PictureSettings({ user }: { user: User }) {
  const photo = useMyPhoto();
  if (user.photoLocked)
    return (
      <Card>
        <CardRow className="flex items-center gap-3.5">
          {user.photoUrl ? (
            <img src={user.photoUrl} alt="" width={56} height={56} className="size-14 flex-none rounded-[14px] object-cover" />
          ) : (
            <span aria-hidden="true" className="flex size-14 flex-none items-center justify-center rounded-[14px] bg-hover text-[22px] font-semibold text-fg-2">
              {(user.email[0] ?? '?').toUpperCase()}
            </span>
          )}
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-[13px] text-fg-2">{user.email}</span>
            <span className="text-[13px] text-fg-3">{t('Your organisation sets your picture, in its directory.')}</span>
          </span>
        </CardRow>
      </Card>
    );
  return (
    <Card>
      <CardRow>
        <AccountPicture url={user.photoUrl} address={user.email} name={user.email} color="#7c7f88" label={user.email} onSet={(value) => photo.mutateAsync(value)} />
      </CardRow>
      {user.photoFromDirectory && <CardRow className="text-[13px] text-fg-3">{t('Until you choose one, your picture is the one in your organisation\'s directory, if it has one.')}</CardRow>}
    </Card>
  );
}

function TeamMailboxSettings({ user }: { user: User }) {
  const updateMe = useUpdateMe();
  const [name, setName] = useState(user.replyName ?? '');
  const local = user.email.split('@')[0]!;
  const standIn = local.charAt(0).toUpperCase() + local.slice(1);
  return (
    <div className="flex flex-col gap-7">
      <AppearanceGroup
        title={t('Your name on team replies')}
        note={t('Where a team mailbox is set to say who sent a reply (in its signature, or in the name the mail comes from), this is the name it uses. Until you set one, it is "{standIn}". A name only: not an address.', { standIn })}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            updateMe.mutate({ replyName: name.trim() || null });
          }}
          className="flex flex-wrap items-center gap-2 px-4 py-3"
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
            placeholder={standIn}
            aria-label={t('Your name on team replies')}
            className="h-9 min-w-0 flex-1 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none focus:border-fg-3"
          />
          <button type="submit" disabled={updateMe.isPending || name.trim() === (user.replyName ?? '')} className="h-9 rounded-lg bg-primary px-3 text-[13px] font-medium text-on-primary disabled:cursor-not-allowed disabled:opacity-50">
            {t('Save')}
          </button>
        </form>
        {updateMe.error && <CardRow className="text-[13px] text-fg-2">{updateMe.error.message}</CardRow>}
      </AppearanceGroup>
    </div>
  );
}

/** General › Notifications: how Dakiya tells you that mail has arrived. */
function NotificationSettings({ user }: { user: User }) {
  const prefs = usePrefs();
  const updateMe = useUpdateMe();
  const [permission, setPermission] = useState(desktopPermission());

  async function setDesktop(on: boolean) {
    if (!on) return setPrefs({ notifyDesktop: false });
    // Turning it on is the moment the browser asks whether Dakiya may show notifications.
    const granted = permission === 'granted' || (await askDesktopPermission());
    setPermission(desktopPermission());
    setPrefs({ notifyDesktop: granted });
  }

  const notify = user.notify;
  const quiet = notify.quietHours;
  const setQuiet = (next: QuietHours | null) => updateMe.mutate({ quietHours: next });
  return (
    <div className="flex flex-col gap-7">
      <Choice
        title={t('Which new mail to announce')}
        value={notify.mode}
        onChange={(notifyMode) => updateMe.mutate({ notifyMode })}
        note={t('Kept with your sign-in, so it holds on every device. Muted conversations are never announced. Whatever you choose, all mail still arrives and shows in the list.')}
        options={[
          { value: 'all', label: t('All new mail'), hint: t('Unread mail arriving in an inbox') },
          { value: 'chosen', label: t('Only VIPs, mentions of me and conversations I follow'), hint: t('Make someone a VIP from their card; follow a conversation with the bell above it') },
          { value: 'none', label: t('None'), hint: t('No pop-ups, sounds or notifications for new mail') },
        ]}
      />

      <AnnouncedAccounts muted={notify.mutedAccounts ?? []} onChange={(mutedAccounts) => updateMe.mutate({ mutedAccounts })} />

      <AppearanceGroup title={t('Quiet hours')} note={t('During these hours new mail makes no sound and sends no notification, here or to a closed browser. It still arrives. Times are in the time zone under Date and time; a stretch past midnight belongs to the day it starts.')}>
        <ToggleRow
          label={t('Keep quiet at set times')}
          hint={quiet ? t('{start} to {end}', { start: quiet.start, end: quiet.end }) : t('Off: mail is announced at any hour')}
          checked={quiet !== undefined}
          onChange={(on) => setQuiet(on ? { start: '22:00', end: '07:00', days: [0, 1, 2, 3, 4, 5, 6] } : null)}
        />
        {quiet && (
          <div className="flex flex-col gap-3 px-4 py-3">
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2">
                <span className="text-fg-3">{t('From')}</span>
                <input type="time" value={quiet.start} onChange={(e) => e.target.value && setQuiet({ ...quiet, start: e.target.value })} className="h-9 rounded-[10px] border border-line-strong bg-panel-2 px-2 text-fg outline-none focus:border-fg-3" />
              </label>
              <label className="flex items-center gap-2">
                <span className="text-fg-3">until</span>
                <input type="time" value={quiet.end} onChange={(e) => e.target.value && setQuiet({ ...quiet, end: e.target.value })} className="h-9 rounded-[10px] border border-line-strong bg-panel-2 px-2 text-fg outline-none focus:border-fg-3" />
              </label>
            </div>
            <div role="group" aria-label={t('On these days')} className="flex flex-wrap gap-1.5">
              {[t('Sun'), t('Mon'), t('Tue'), t('Wed'), t('Thu'), t('Fri'), t('Sat')].map((name, day) => {
                const on = quiet.days.includes(day);
                return (
                  <button
                    key={name}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setQuiet({ ...quiet, days: on ? quiet.days.filter((d) => d !== day) : [...quiet.days, day] })}
                    className={'h-8 min-w-12 rounded-lg px-2.5 text-[13px] ' + (on ? 'bg-selected font-medium text-fg' : 'border border-line-strong text-fg-2 hover:bg-hover')}
                  >
                    {name}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {updateMe.error && <CardRow className="text-[13px] text-fg-2">{updateMe.error.message}</CardRow>}
      </AppearanceGroup>

      <AppearanceGroup title={t('While Dakiya is open')} note={t('These apply to unread mail arriving in an inbox. Mail that a rule files away, or that arrives already read, is not announced.')}>
        <ToggleRow
          label={t('Pop-up in Dakiya')}
          hint={t('A short message at the bottom of the window saying who wrote and about what.')}
          checked={prefs.notifyToast}
          onChange={(notifyToast) => setPrefs({ notifyToast })}
        />
        <ToggleRow
          label={t('Unread count in the browser tab')}
          hint={t('The tab reads "(3) Dakiya" while three inbox messages are unread.')}
          checked={prefs.notifyTitle}
          onChange={(notifyTitle) => setPrefs({ notifyTitle })}
        />
        <ToggleRow label={t('Sound')} hint={t('A short, soft chime.')} checked={prefs.notifySound} onChange={(notifySound) => setPrefs({ notifySound })} />
        <div className="flex px-4 py-2">
          <QuietButton onClick={chime} className="-ml-2.5">
            {t('Play the sound')}
          </QuietButton>
        </div>
      </AppearanceGroup>

      <AppearanceGroup title={t('From the browser, when Dakiya is in the background')}>
        {permission === 'unsupported' ? (
          <CardRow className="text-[13px] text-fg-3">
            {t('Not available here. Browsers only allow desktop notifications on a secure page: one opened over HTTPS, or on the same computer as the Dakiya server. This page is neither, so it would need HTTPS set up first.')}
          </CardRow>
        ) : (
          <>
            <ToggleRow
              label={t('Desktop notifications')}
              hint={t('Shown by your browser when new mail arrives and this tab is not the one in front.')}
              checked={prefs.notifyDesktop && permission === 'granted'}
              onChange={(on) => void setDesktop(on)}
            />
            {permission === 'denied' && (
              <CardRow className="text-[13px] text-fg-3">
                {t('Your browser is set to block notifications from this site. Allow them in the browser\'s site settings, then turn this on.')}
              </CardRow>
            )}
          </>
        )}
      </AppearanceGroup>

      {allows(user.permissions, 'calendar', 'view') && (
        <AppearanceGroup title={t('Calendar reminders')} note={t('This one is kept with your sign-in, not this browser, so it is the same on every device.')}>
          <ToggleRow
            label={t('Also send reminders by email')}
            hint={t('A reminder set on an event is mailed to you when it comes due, so it reaches you with Dakiya closed. It goes to your own mailbox.')}
            checked={user.emailReminders}
            onChange={(emailReminders) => updateMe.mutate({ emailReminders })}
          />
        </AppearanceGroup>
      )}

      <AppearanceGroup title={t('When Dakiya is closed')}>
        <ClosedNotifications />
      </AppearanceGroup>

      <TestNotification />
    </div>
  );
}

/** Mail › VIPs: the people whose mail the reader wants first. */
function VipSettings() {
  const vips = useVips().data ?? [];
  const { add, remove } = useVipMutations();
  const [address, setAddress] = useState('');
  const error = add.error ?? remove.error;
  return (
    <div className="flex flex-col gap-4">
      <Card>
        {vips.length === 0 && <CardRow className="text-[13px] text-fg-3">{t('No VIPs yet. Add one here, or with the star on someone\'s card in an open message.')}</CardRow>}
        {vips.map((value) => (
          <CardRow key={value}>
            <span className="min-w-0 flex-1 truncate">{value}</span>
            <RowIconButton label={t('Remove {value} from your VIPs', { value })} Icon={TrashIcon} disabled={remove.isPending} onClick={() => remove.mutate(value)} />
          </CardRow>
        ))}
      </Card>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          add.mutate(address.trim(), { onSuccess: () => setAddress('') });
        }}
      >
        <Field label={t('Add a VIP')} type="email" required placeholder="someone@example.com" className="min-w-0 flex-[1_1_260px]" value={address} onChange={(e) => setAddress(e.target.value)} />
        <PrimaryButton type="submit" disabled={add.isPending || !address.trim()} className="h-10">
          {t('Add')}
        </PrimaryButton>
      </form>
      {error && <ErrorNote>{error.message}</ErrorNote>}
    </div>
  );
}

/** General › Keyboard shortcuts: the switch, and the list of keys. */
function ShortcutSettings() {
  const prefs = usePrefs();
  return (
    <div className="flex flex-col gap-7">
      <AppearanceGroup title={t('Shortcuts')}>
        <ToggleRow
          label={t('Use keyboard shortcuts')}
          hint={t('Single keys act on mail whenever you are not typing in a box. Press ? at any time to see the list.')}
          checked={prefs.shortcuts}
          onChange={(shortcuts) => setPrefs({ shortcuts })}
        />
      </AppearanceGroup>
      <AppearanceGroup title={t('The keys')}>
        <div className="p-4">
          <ShortcutList />
        </div>
      </AppearanceGroup>
    </div>
  );
}

type PageId = 'picture' | 'team' | 'tags' | 'sender-pictures' | 'quarantine' | 'aliases' | 'agents' | 'vips' | 'links' | 'offline' | 'app-passwords' | 'smime' | 'passkeys' | 'google' | 'sending' | 'password' | 'two-step' | 'activity' | 'import' | 'senders' | 'templates' | 'notifications' | 'shortcuts' | 'email-accounts' | 'sending-addresses' | 'signatures' | 'folders' | 'rules' | 'auto-replies' | 'theme' | 'message-list' | 'reading' | 'date-time';

interface Page {
  id: PageId;
  label: string;
  /** Pages sharing a group are listed together, indented under the group's name. */
  group?: string;
  /** A line under the page title saying what the page is for. */
  blurb?: string;
  /** The permission a role must have for the page to be offered. */
  needs?: [PermissionArea, PermissionLevel];
  /** Offered only while Dakiya is connected to mailcow. */
  mailcow?: boolean;
  /** Offered only to someone who has a mailbox of the organisation's. */
  team?: boolean;
}

/** Categories on the left, each with its pages in the middle column. */
const CATEGORIES: { id: string; label: string; Icon: ComponentType<{ size?: number }>; pages: Page[] }[] = [
  {
    id: 'account',
    label: t('Accounts'),
    Icon: MailIcon,
    pages: [
      { id: 'email-accounts', label: t('Email accounts'), blurb: t('The mail accounts connected to Dakiya.') },
      { id: 'sending-addresses', needs: ['accounts', 'edit'], label: t('Sending addresses'), blurb: t('The addresses you can send from. The default is the one new messages from that account start with.') },
      { id: 'signatures', needs: ['accounts', 'edit'], label: t('Signatures'), blurb: t('Text added to the end of new messages. Each sending address has its own.') },
      { id: 'team', team: true, label: t('Team mailboxes'), blurb: t('The name on the replies you send from mailboxes you share with a team. Kept with your sign-in, so it holds on every device.') },
      { id: 'aliases', needs: ['accounts', 'edit'], mailcow: true, label: t('Temporary addresses'), blurb: t('Addresses that deliver to your mailbox until they expire, made by your mailcow server: give one out where you would rather not give your own.') },
      { id: 'import', needs: ['import', 'edit'], label: t('Import mail'), blurb: t('Bring in mail from a file (mbox, .eml, Outlook .pst) or an old account.') },
    ],
  },
  {
    id: 'mail',
    label: t('Mail'),
    Icon: InboxIcon,
    pages: [
      { id: 'folders', needs: ['folders', 'edit'], label: t('Folders'), blurb: t('Add, colour, rename or delete your folders. The plus button beside an account adds a folder there; the plus on a folder adds one inside it. Click a colour again to remove it.') },
      { id: 'tags', needs: ['mail', 'edit'], label: t('Tags'), blurb: t('Labels you put on messages, several to a message, each with a colour. They are kept on the mail server where it can keep them, so other mail apps such as Thunderbird show them too. Each tag gathers its mail in the sidebar, and tag: finds it in a search.') },
      { id: 'rules', needs: ['rules', 'view'], label: t('Rules') },
      {
        id: 'auto-replies',
        needs: ['rules', 'view'],
        label: t('Automatic replies'),
        blurb:
          t('Tell people you are away. While it is on, people who write get your message, at most once every few days. Mailing lists and automated senders are never answered.'),
      },
      { id: 'vips', needs: ['mail', 'view'], label: t('VIPs'), blurb: t('People whose mail matters most to you. Their mail is marked with a star, gathered under VIPs in the sidebar, and announced even when only chosen mail is.') },
      { id: 'senders', needs: ['rules', 'view'], label: t('Blocked and safe senders'), blurb: t('People whose mail you never want in your inbox, and people whose mail must never be treated as spam.') },
      { id: 'quarantine', needs: ['mail', 'view'], mailcow: true, label: t('Quarantine'), blurb: t('Mail your mailcow server held back as spam or dangerous, for your mailboxes. Let through what should not have been held.') },
    ],
  },
  {
    id: 'writing',
    label: t('Writing'),
    Icon: ComposeIcon,
    pages: [
      { id: 'sending', label: t('Sending'), blurb: t('What happens when you press Send. Kept by this browser, so each device can have its own.') },
      { id: 'templates', needs: ['templates', 'view'], label: t('Templates'), blurb: t('Messages you write often, saved once and dropped into a new message when you need them.') },
      { id: 'links', needs: ['mail', 'edit'], label: t('Files and protected messages'), blurb: t('Files you sent as links, and protected messages, that can still be reached. Take one back here before its time.') },
    ],
  },
  {
    id: 'appearance',
    label: t('Appearance'),
    Icon: SunIcon,
    pages: [
      { id: 'theme', label: t('Theme'), blurb: t('Light or dark, the style of each, and the finer points of colour and type. Kept by this browser, so each device can have its own.') },
      { id: 'message-list', label: t('Message list'), blurb: t('How the list of messages is laid out and what each row shows. Kept by this browser, so each device can have its own.') },
      { id: 'reading', label: t('Reading'), blurb: t('How an open message is shown, and what opening it does. Kept by this browser, so each device can have its own.') },
      { id: 'sender-pictures', needs: ['mail', 'view'], label: t('Sender pictures'), blurb: t('The picture beside each sender: their photo in your contacts, or a company’s logo or website icon. Kept with your sign-in, so the app on your phone follows it too.') },
      { id: 'date-time', label: t('Language, date and time'), blurb: t('The language of Dakiya, how dates and times are written, and in which time zone. Kept by this browser, so each device can have its own.') },
    ],
  },
  {
    id: 'general',
    label: t('General'),
    Icon: SettingsIcon,
    pages: [
      { id: 'picture', label: t('Your picture'), blurb: t('Your picture in the corner of Dakiya and in the list of accounts signed in, on this device and your others.') },
      { id: 'notifications', label: t('Notifications'), blurb: t('How Dakiya tells you that mail has arrived. Kept by this browser, so each device can have its own.') },
      { id: 'offline', needs: ['mail', 'view'], label: t('Offline'), blurb: t('Read mail and write messages with no connection, in this browser.') },
      { id: 'shortcuts', label: t('Keyboard shortcuts'), blurb: t('Act on mail without the mouse. The keys are the same as Gmail\'s.') },
    ],
  },
  {
    id: 'security',
    label: t('Security'),
    Icon: ShieldIcon,
    pages: [
      { id: 'password', label: t('Password'), blurb: t('The password you sign in to Dakiya with. It is separate from the passwords of your mail accounts.') },
      { id: 'two-step', label: t('Two-step sign-in'), blurb: t('A code from your phone as well as your password, so a stolen password alone is not enough.') },
      { id: 'passkeys', label: t('Passkeys'), blurb: t('Sign in with your fingerprint, face or device PIN instead of a password.') },
      { id: 'google', label: t('Sign in with Google'), blurb: t('Sign in to Dakiya with your Google account instead of a password.') },
      { id: 'app-passwords', label: t('App passwords'), blurb: t('Passwords for apps that cannot use two-step sign-in, such as a phone syncing your calendar and contacts.') },
      { id: 'smime', needs: ['smime', 'edit'], label: t('S/MIME'), blurb: t('Sign and encrypt mail with a certificate, and read mail others signed and encrypted.') },
      { id: 'agents', needs: ['ai_agents', 'edit'], label: t('AI agents'), blurb: t('Keys that let an AI agent, such as Claude, work with your mail over MCP: search and read it, and if you allow, write drafts, send and file. Each key is limited to what you choose.') },
      { id: 'activity', label: t('Activity'), blurb: t('Where you are signed in, and recent sign-ins and changes to how you sign in.') },
    ],
  },
];

/** The page of Settings the address names, as #settings/rules; undefined when it names none. */
export const settingsPageInAddress = (): string | undefined => /^#settings(?:\/([a-z-]+))?$/.exec(location.hash)?.[1];
/** Whether the address asks for Settings to be open. */
export const settingsInAddress = () => /^#settings(?:\/[a-z-]+)?$/.test(location.hash);

const navItem = (active: boolean) =>
  'flex h-9 flex-none items-center gap-3 rounded-lg px-2.5 text-left whitespace-nowrap ' + (active ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover');

export function SettingsDialog({ user, accounts, identities, mailboxes, onAddAccount, onClose, newRule }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  // Opened at the page the address names (#settings/rules), so a reload or a link comes back to it.
  const [categoryId, setCategoryId] = useState(() => (newRule ? 'mail' : (CATEGORIES.find((c) => c.pages.some((p) => p.id === settingsPageInAddress()))?.id ?? 'account')));
  const [pageId, setPageId] = useState<PageId>(() => (newRule ? 'rules' : (CATEGORIES.flatMap((c) => c.pages).find((p) => p.id === settingsPageInAddress())?.id ?? 'email-accounts')));
  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  // Only what the user's role allows is offered; a category left with no pages is not shown at all.
  const mailcow = useMailcow().data === true;
  const categories = CATEGORIES.map((c) => ({ ...c, pages: c.pages.filter((p) => (!p.needs || allows(user.permissions, p.needs[0], p.needs[1])) && (!p.mailcow || mailcow) && (!p.team || accounts.some((a) => a.shared))) })).filter((c) => c.pages.length > 0);
  const category = categories.find((c) => c.id === categoryId) ?? categories[0]!;
  const page = category.pages.find((p) => p.id === pageId) ?? category.pages[0]!;
  useEffect(() => {
    const named = `#settings/${page.id}`;
    if (location.hash !== named) history.replaceState(history.state, '', named);
  }, [page.id]);
  // Closed, the address no longer names a page of it.
  useEffect(() => () => {
    if (location.hash.startsWith('#settings')) history.replaceState(history.state, '', location.pathname + location.search);
  }, []);
  const needsAccount = <p className="text-fg-3">{t('There is no mail account here that you manage. One you connect yourself, or one given to you to manage, appears here.')}</p>;
  // Sending addresses, signatures, folders and automatic replies belong to a mailbox, and are set by whoever manages it.
  const managed = accounts.filter((account) => account.access === 'full');

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-labelledby="settings-title"
      className="m-auto h-[min(760px,calc(100dvh-32px))] w-[min(1080px,calc(100%-32px))] overflow-hidden rounded-2xl bg-panel-2 p-0 text-fg shadow-pop backdrop:bg-scrim"
    >
      {/* One menu beside the page on a wide screen: each category, with its pages beneath it when open. On a phone it becomes two rows across the top. */}
      <div className="flex h-full flex-col sm:flex-row">
        <nav aria-label={t('Settings')} className="flex flex-none flex-col gap-4 bg-bg p-5 max-sm:pb-2 sm:w-[248px] sm:overflow-y-auto">
          <h2 id="settings-title" className="px-2 text-[20px] leading-tight font-semibold tracking-[-0.03em]">
            {t('Settings')}
          </h2>
          <ul className="flex gap-1 max-sm:overflow-x-auto sm:flex-col sm:gap-px">
            {categories.map(({ id, label, Icon, pages }) => {
              const open = id === category.id;
              return (
                <li key={id} className="flex flex-none flex-col sm:gap-px">
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => {
                      if (open) return;
                      setCategoryId(id);
                      setPageId(pages[0]!.id);
                    }}
                    className={'flex h-9 flex-none items-center gap-3 rounded-lg px-2.5 text-left whitespace-nowrap ' + (open ? 'font-medium text-fg max-sm:bg-selected' : 'text-fg-2 hover:bg-hover')}
                  >
                    <Icon size={16} />
                    <span className="flex-1">{label}</span>
                    <ChevronDownIcon size={14} className={'text-fg-3 transition-transform max-sm:hidden ' + (open ? '' : '-rotate-90')} />
                  </button>
                  {open && (
                    <ul aria-label={t('{label} settings', { label })} className="flex flex-col gap-px max-sm:hidden">
                      {pages.map(({ id: pid, label: pageLabel, group }, index) => (
                        <Fragment key={pid}>
                          {/* The first page of a group is preceded by the group's name; its pages sit further in. */}
                          {group && pages[index - 1]?.group !== group && <li className="flex h-8 items-center pl-[38px] text-[13px] text-fg-3">{group}</li>}
                          <li>
                            <button type="button" aria-current={pid === page.id ? 'page' : undefined} onClick={() => setPageId(pid)} className={navItem(pid === page.id) + ' h-8 w-full ' + (group ? 'pl-[50px]' : 'pl-[38px]')}>
                              {pageLabel}
                            </button>
                          </li>
                        </Fragment>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
          {/* On a phone, the open category's pages as a second row. */}
          <div aria-label={t('{label} settings', { label: category.label })} role="group" className="flex gap-1 overflow-x-auto sm:hidden">
            {category.pages.map(({ id, label }) => (
              <button key={id} type="button" aria-current={id === page.id ? 'page' : undefined} onClick={() => setPageId(id)} className={navItem(id === page.id)}>
                {label}
              </button>
            ))}
          </div>
          <a href={SOURCE_URL} target="_blank" rel="noreferrer" className="mt-auto px-2.5 max-sm:hidden text-[13px] text-fg-3 underline underline-offset-4 hover:text-fg">
            {t('Source code')}
          </a>
        </nav>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex flex-none items-center gap-3 border-b border-line py-4 pr-4 pl-7 max-sm:pl-5">
            <h3 className="min-w-0 flex-1 truncate text-[18px] font-semibold tracking-[-0.02em]">
              {page.group && <span className="font-normal text-fg-3">{page.group} › </span>}
              {page.label}
            </h3>
            <button type="button" onClick={onClose} aria-label={t('Close settings')} className="flex size-8 flex-none items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg">
              <CloseIcon size={14} strokeWidth={1.8} />
            </button>
          </header>

          {/* Keyed by page so each page starts scrolled to its top. */}
          <div key={page.id} className="relative flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-7 max-sm:p-5">
            {page.blurb && <p className="text-fg-3">{page.blurb}</p>}

            {page.id === 'email-accounts' && (
              <EmailAccounts
                accounts={accounts}
                onAddAccount={allows(user.permissions, 'accounts', 'edit') ? onAddAccount : undefined}
                canEdit={allows(user.permissions, 'accounts', 'edit')}
                canRemove={allows(user.permissions, 'accounts_remove', 'edit')}
              />
            )}

            {page.id === 'sending-addresses' &&
              (managed.length === 0
                ? needsAccount
                : (
                    <div className="flex flex-col gap-7">
                      {managed.map((account) => (
                        <SendingAddresses key={account.id} account={account} identities={identities.filter((i) => i.accountId === account.id)} />
                      ))}
                    </div>
                  ))}

            {page.id === 'signatures' &&
              (managed.length === 0 ? (
                needsAccount
              ) : (
                <div className="flex flex-col gap-7">
                  {managed.map((account) => (
                    <AccountSignatures key={account.id} account={account} identities={identities.filter((i) => i.accountId === account.id)} />
                  ))}
                </div>
              ))}

            {page.id === 'folders' &&
              (managed.length === 0 ? (
                needsAccount
              ) : (
                <div className="flex flex-col gap-7">
                  {managed.map((account) => (
                    <AccountFolders key={account.id} account={account} mailboxes={mailboxes} />
                  ))}
                </div>
              ))}

            {page.id === 'tags' && <TagSettings />}
            {page.id === 'rules' && <RulesSettings accounts={accounts} mailboxes={mailboxes} prefill={newRule} />}
            {page.id === 'auto-replies' &&
              (managed.length === 0 ? (
                needsAccount
              ) : (
                <div className="flex flex-col gap-7">
                  <AutoReplies accounts={managed} />
                </div>
              ))}
            {page.id === 'password' && <PasswordSettings />}
            {page.id === 'two-step' && <TwoStepSettings user={user} />}
            {page.id === 'passkeys' && <PasskeySettings />}
            {page.id === 'google' && <GoogleSignInSettings user={user} />}
            {page.id === 'app-passwords' && <AppPasswordSettings user={user} />}
            {page.id === 'smime' && <SmimeSettings />}
            {page.id === 'agents' && <AgentSettings accounts={accounts} />}
            {page.id === 'quarantine' && <QuarantineSettings accounts={accounts} />}
            {page.id === 'aliases' && (managed.length === 0 ? needsAccount : <TemporaryAddresses accounts={managed} />)}
            {page.id === 'activity' && <ActivitySettings />}
            {page.id === 'import' && <ImportSettings accounts={managed} />}
            {page.id === 'senders' && <SenderSettings />}
            {page.id === 'templates' && <TemplateSettings />}
            {page.id === 'offline' && <OfflineSettings />}
            {page.id === 'links' && <SharedLinksSettings />}
            {page.id === 'vips' && <VipSettings />}
            {page.id === 'theme' && <ThemeSettings />}
            {page.id === 'message-list' && <MessageListSettings />}
            {page.id === 'reading' && <ReadingSettings />}
            {page.id === 'sender-pictures' && <SenderPictureSettings />}
            {page.id === 'date-time' && <DateTimeSettings />}
            {page.id === 'sending' && <SendingSettings />}
            {page.id === 'notifications' && <NotificationSettings user={user} />}
            {page.id === 'picture' && <PictureSettings user={user} />}
            {page.id === 'team' && <TeamMailboxSettings user={user} />}
            {page.id === 'shortcuts' && <ShortcutSettings />}
          </div>
        </div>
      </div>
    </dialog>
  );
}
