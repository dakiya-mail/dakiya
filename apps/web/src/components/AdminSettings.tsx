import { ADMIN_AREAS, allows, CONTACT_FIELD_AREAS, coversAdmin as covers, isAdministrative, PERMISSION_AREAS, PERMISSION_CATEGORIES, type ManagedUser, type PermissionArea, type PermissionLevel, type Permissions, type Role, type RoleAi, type AiProvider, type SignInLimits, type User } from '@dakiya/shared';
import { Fragment, useEffect, useState } from 'react';
import { useAiModels, useAiSettings } from '../lib/ai';
import { useAdminMutations, useAdminRoles, useAdminSettings, useAdminUsers } from '../lib/api';
import { dayAndTime } from '../lib/format';
import { PencilIcon, SearchIcon, TrashIcon } from './icons';
import { hasTwoStep, SidePanel, StateDot, type Integration, type ServiceState } from './AdminOverview';
import { AddRow, Badge, Card, CardRow, Confirm, GroupHeading, QuietButton, RowIconButton } from './settings-ui';
import { ActivitySettings } from './SecuritySettings';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';
import { t, tn } from '../lib/i18n';

const input = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';
const LEVEL_LABEL: Record<PermissionLevel, string> = { none: t('None'), view: t('View'), edit: t('Change') };

function UserForm({ roles, canEmail, onDone }: { roles: Role[]; canEmail: boolean; onDone: () => void }) {
  const { createUser } = useAdminMutations();
  const [email, setEmail] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [password, setPassword] = useState('');
  const [delivery, setDelivery] = useState<'password' | 'email'>('password');
  const [roleId, setRoleId] = useState(roles.find((r) => r.isDefault)?.id ?? roles[0]?.id ?? '');
  return (
    <form
      className="flex flex-col gap-3 rounded-[10px] bg-panel p-4"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        createUser.mutate(
          { email, roleId, delivery, ...(delivery === 'password' ? { password } : {}), ...(contactEmail.trim() ? { contactEmail: contactEmail.trim() } : {}) },
          { onSuccess: onDone },
        );
      }}
    >
      <div className="flex flex-wrap gap-2.5">
        <input autoFocus type="email" required aria-label={t('Email')} value={email} onChange={(e) => setEmail(e.target.value)} placeholder={t('Email they will sign in with')} className={input + ' flex-[1_1_220px]'} />
        <select aria-label={t('Role')} value={roleId} onChange={(e) => setRoleId(e.target.value)} className={input + ' flex-[1_1_160px]'}>
          {roles.map((role) => (
            <option key={role.id} value={role.id}>
              {role.name}
            </option>
          ))}
        </select>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="pb-1.5 text-[13px] text-fg-3">{t('Their first password')}</legend>
        <label className="flex cursor-pointer items-start gap-2.5">
          <input type="radio" name="delivery" checked={delivery === 'password'} onChange={() => setDelivery('password')} className="mt-1 size-4 flex-none accent-accent" />
          <span className="flex min-w-0 flex-1 flex-col gap-1.5">
            <span>{t('I will give it to them myself')}</span>
            {delivery === 'password' && (
              <input type="text" required minLength={10} aria-label={t('First password')} value={password} onChange={(e) => setPassword(e.target.value)} placeholder={t('A first password, at least 10 characters')} autoComplete="off" className={input} />
            )}
          </span>
        </label>
        <label className={'flex items-start gap-2.5 ' + (canEmail ? 'cursor-pointer' : 'opacity-60')}>
          <input type="radio" name="delivery" disabled={!canEmail} checked={delivery === 'email'} onChange={() => setDelivery('email')} className="mt-1 size-4 flex-none accent-accent" />
          <span className="flex min-w-0 flex-1 flex-col gap-1.5">
            <span>{t('Send them a welcome message with one')}</span>
            {!canEmail && <span className="text-[13px] text-fg-3">{t('Set up Outgoing mail, or choose a mailbox for Dakiya to send from under Mailboxes, to use this.')}</span>}
            {delivery === 'email' && (
              <input type="email" required aria-label={t('Their personal email')} value={contactEmail} onChange={(e) => setContactEmail(e.target.value)} placeholder={t('Their personal email, outside Dakiya')} className={input} />
            )}
          </span>
        </label>
      </fieldset>
      <p className="text-[13px] text-fg-3">{t('Either way, they must choose a password of their own the first time they sign in.')}</p>
      {createUser.error && <ErrorNote>{createUser.error.message}</ErrorNote>}
      <div className="flex items-center gap-2">
        <PrimaryButton type="submit" disabled={createUser.isPending} className="h-9 rounded-[9px] px-4">
          {createUser.isPending ? t('Adding') : t('Add user')}
        </PrimaryButton>
        <GhostButton type="button" onClick={onDone} className="h-9 rounded-[9px] px-3">
          {t('Cancel')}
        </GhostButton>
      </div>
    </form>
  );
}

/** Initials for someone known by their email alone. */
const initialsOf = (email: string) => {
  const name = email.split('@')[0] ?? '';
  const parts = name.split(/[._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? parts[0]?.[1] ?? '')).toUpperCase() || '?';
};

/** Where someone stands, in a word, and the dot beside it. */
function standing(user: ManagedUser): { label: string; dot: 'on' | 'off' | 'attention' } {
  if (user.disabled) return { label: user.disabledByDirectory ? t('Disabled in the directory') : t('Disabled'), dot: 'off' };
  if (user.mustChangePassword) return { label: t('Has not chosen a password yet'), dot: 'attention' };
  return { label: t('Active'), dot: 'on' };
}

const dotClass = { on: 'bg-accent', off: 'bg-line-strong', attention: 'bg-flag' } as const;

/** How someone signs in beyond a password, in a word or two. */
function twoStepWay(user: ManagedUser): string {
  if (user.twoStep && user.passkeys > 0) return t('App and passkey');
  if (user.twoStep) return t('Authenticator app');
  if (user.passkeys > 0) return tn(user.passkeys, 'Passkey', '{n} passkeys');
  return t('Off');
}

/** One user, opened beside the list: who they are, their role, and everything that may be done to them. */
function UserPanel({ user, roles, me, canEdit, directoryOn }: { user: ManagedUser; roles: Role[]; me: User; canEdit: boolean; directoryOn: boolean }) {
  const { changeUser, changeEmail, signOutUser, deleteUser, resetTwoStep } = useAdminMutations();
  const [mode, setMode] = useState<'password' | 'email' | 'delete'>();
  const [showActivity, setShowActivity] = useState(false);
  const [newEmail, setNewEmail] = useState(user.email);
  // Changing who someone signs in as has a permission of its own.
  const mayChangeEmail = allows(me.permissions, 'user_email', 'edit');
  const [password, setPassword] = useState('');
  const [note, setNote] = useState<string>();
  const self = user.id === me.id;
  const role = roles.find((r) => r.id === user.roleId);
  // Someone whose role allows more than yours is not yours to change.
  const within = role !== undefined && covers(me.permissions, role.permissions);
  const editable = canEdit && within;
  // While the directory is on, it keeps the password and email of the people it signs in.
  const directoryKeeps = user.directory && directoryOn;
  const error = changeUser.error ?? changeEmail.error ?? signOutUser.error ?? deleteUser.error ?? resetTwoStep.error;
  const state = standing(user);
  const action = 'flex h-9 w-full items-center rounded-[9px] border border-line-strong px-3 text-left text-[13px] hover:bg-hover disabled:opacity-50';

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-3">
        <span aria-hidden="true" className="flex size-11 flex-none items-center justify-center rounded-full bg-selected text-[15px] font-semibold text-fg-2">
          {initialsOf(user.email)}
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-medium">{user.email}</span>
          <span className="flex flex-wrap gap-1.5">
            {self && <Badge>{t('You')}</Badge>}
            {user.directory && <Badge>{t('Directory')}</Badge>}
            {user.administrative && <Badge>{t('Runs Dakiya')}</Badge>}
            {user.smimeOff && <Badge>{t('S/MIME off')}</Badge>}
          </span>
        </span>
      </div>

      <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[13px]">
        <dt className="text-fg-3">{t('Role')}</dt>
        <dd>
          <select
            aria-label={t('Role of {email}', { email: user.email })}
            value={user.roleId}
            disabled={!editable || changeUser.isPending}
            onChange={(e) => changeUser.mutate({ id: user.id, roleId: e.target.value })}
            className={input + ' h-8 text-[13px] disabled:opacity-60'}
          >
            {roles.map((option) => (
              // A role beyond your own cannot be handed out.
              <option key={option.id} value={option.id} disabled={!covers(me.permissions, option.permissions)}>
                {option.name}
              </option>
            ))}
          </select>
        </dd>
        <dt className="text-fg-3">{t('Status')}</dt>
        <dd className="flex items-center gap-1.5">
          <span aria-hidden="true" className={'size-[7px] rounded-full ' + dotClass[state.dot]} />
          {state.label}
        </dd>
        <dt className="text-fg-3">{t('Two-step sign-in')}</dt>
        <dd>{twoStepWay(user)}</dd>
        <dt className="text-fg-3">{t('Last sign-in')}</dt>
        <dd>{user.lastSignInAt ? dayAndTime(new Date(user.lastSignInAt)) : t('has never signed in')}</dd>
        <dt className="text-fg-3">{t('Mail')}</dt>
        <dd>{user.administrative ? t('No mail') : tn(user.accounts, '{n} mail account', '{n} mail accounts')}</dd>
        <dt className="text-fg-3">{t('Added')}</dt>
        <dd>{dayAndTime(new Date(user.createdAt))}</dd>
      </dl>

      {mode === 'email' && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            changeEmail.mutate(
              { id: user.id, email: newEmail },
              {
                onSuccess: () => {
                  setMode(undefined);
                  setNote(t('Email changed. They sign in with the new one from now on; their password is the same.'));
                },
              },
            );
          }}
        >
          <input autoFocus type="email" required aria-label={t('New sign-in email')} value={newEmail} onChange={(e) => setNewEmail(e.target.value)} className={input + ' h-9 flex-[1_1_220px]'} />
          <PrimaryButton type="submit" disabled={changeEmail.isPending || newEmail.trim().toLowerCase() === user.email} className="h-9 rounded-[9px] px-3">
            {t('Change email')}
          </PrimaryButton>
          <GhostButton type="button" onClick={() => setMode(undefined)} className="h-9 rounded-[9px] px-3">
            {t('Cancel')}
          </GhostButton>
        </form>
      )}
      {mode === 'password' && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            changeUser.mutate(
              { id: user.id, password },
              {
                onSuccess: () => {
                  setMode(undefined);
                  setPassword('');
                  setNote(t('Password replaced. They have been signed out everywhere, their passkeys, app passwords, agent keys and Google sign-in taken back, and must choose their own password when they next sign in.'));
                },
              },
            );
          }}
        >
          <input autoFocus type="text" required minLength={10} aria-label={t('New password')} value={password} onChange={(e) => setPassword(e.target.value)} placeholder={t('New password, at least 10 characters')} autoComplete="off" className={input + ' h-9 flex-[1_1_220px]'} />
          <PrimaryButton type="submit" disabled={changeUser.isPending} className="h-9 rounded-[9px] px-3">
            {t('Set password')}
          </PrimaryButton>
          <GhostButton type="button" onClick={() => setMode(undefined)} className="h-9 rounded-[9px] px-3">
            {t('Cancel')}
          </GhostButton>
        </form>
      )}
      {note && (
        <p role="status" className="text-[13px] text-fg-3">
          {note}
        </p>
      )}
      {error && <ErrorNote>{error.message}</ErrorNote>}
      {canEdit && !within && <p className="text-[13px] text-fg-3">{t('Their role has more say over Dakiya than yours, so you cannot change them.')}</p>}

      {(editable || (within && mayChangeEmail && !directoryKeeps)) && (
        <section aria-labelledby="user-actions" className="flex flex-col gap-1.5">
          <h3 id="user-actions" className="pb-1 text-[13px] font-semibold">
            {t('Actions')}
          </h3>
          {editable && !self && !directoryKeeps && (
            <button type="button" className={action} onClick={() => setMode('password')}>
              {t('Set a new password')}
            </button>
          )}
          {editable && !self && user.twoStep && (
            <button
              type="button"
              className={action}
              disabled={resetTwoStep.isPending}
              title={t('For someone who lost their phone and their recovery codes')}
              onClick={() => resetTwoStep.mutate(user.id, { onSuccess: () => setNote(t('Two-step sign-in turned off for them, and they have been signed out. They can set it up again.')) })}
            >
              {t('Reset two-step')}
            </button>
          )}
          {editable && !self && (
            <button type="button" className={action} disabled={signOutUser.isPending} onClick={() => signOutUser.mutate(user.id, { onSuccess: () => setNote(t('Signed out of every browser.')) })}>
              {t('Sign out everywhere')}
            </button>
          )}
          {within && mayChangeEmail && !directoryKeeps && (
            <button type="button" className={action} onClick={() => setMode('email')}>
              {t('Change email')}
            </button>
          )}
          {/* Whoever runs Dakiya holds no mail, so S/MIME means nothing for them. */}
          {editable && !self && !user.administrative && (
            <button
              type="button"
              className={action}
              disabled={changeUser.isPending}
              title={user.smimeOff ? t('Let them use S/MIME again, as their role allows') : t('They can no longer add certificates, sign or encrypt. Their certificates are kept, so mail already encrypted to them still opens.')}
              onClick={() => changeUser.mutate({ id: user.id, smimeOff: !user.smimeOff })}
            >
              {user.smimeOff ? t('Allow S/MIME') : t('Turn off S/MIME')}
            </button>
          )}
          {editable && !self && (
            <button type="button" className={action} disabled={changeUser.isPending} onClick={() => changeUser.mutate({ id: user.id, disabled: !user.disabled })}>
              {user.disabled ? t('Enable') : t('Disable')}
            </button>
          )}
          {editable && !self &&
            (mode === 'delete' ? (
              <Confirm
                question={t('Delete this user and everything of theirs in Dakiya?')}
                yes={t('Delete')}
                busy={deleteUser.isPending}
                onYes={() => deleteUser.mutate(user.id, { onSettled: () => setMode(undefined) })}
                onNo={() => setMode(undefined)}
              />
            ) : (
              <button type="button" className={action + ' border-transparent text-important'} onClick={() => setMode('delete')}>
                {t('Delete {email}', { email: user.email })}
              </button>
            ))}
        </section>
      )}

      {within && !self && (
        <section className="flex flex-col gap-2">
          <button type="button" aria-expanded={showActivity} onClick={() => setShowActivity(!showActivity)} className="self-start text-[13px] font-semibold hover:text-fg">
            {t('Activity')} {showActivity ? '▴' : '▾'}
          </button>
          {showActivity && <ActivitySettings userId={user.id} canEnd={editable} />}
        </section>
      )}
    </div>
  );
}

const TWO_STEP_CHOICES: { id: 'none' | 'administrators' | 'everyone'; label: string; detail: string }[] = [
  { id: 'none', label: t('No one: each person decides'), detail: t('Anyone may turn it on for themselves.') },
  { id: 'administrators', label: t('Everyone who runs any part of Dakiya'), detail: t('Those whose role may see or change anything under Administration.') },
  { id: 'everyone', label: t('Everyone'), detail: t('Every user, whatever their role.') },
];

/**
 * Who must use two-step sign-in: nobody, those who run any part of Dakiya, or everyone; and, for the choice being
 * made, how many it would hold to it who have not set it up (an authenticator app or a passkey both count).
 */
function RequireTwoStepCard({ saved, me, canEdit, people, onSeePeople }: {
  saved: 'none' | 'administrators' | 'everyone';
  me: User;
  canEdit: boolean;
  /** Everyone who can sign in, when one's role may see them. */
  people: ManagedUser[] | undefined;
  onSeePeople: () => void;
}) {
  const { setRequireTwoStep } = useAdminMutations();
  const [choice, setChoice] = useState(saved);
  useEffect(() => setChoice(saved), [saved]);
  // Asking for it of others, while not using it oneself, holds oneself to it at once.
  const appliesToMe = choice !== 'none' && !me.twoStep && me.passkeys === 0;
  const held = (people ?? []).filter((u) => !u.disabled && (choice === 'everyone' || (choice === 'administrators' && u.administrative)));
  const without = held.filter((u) => !hasTwoStep(u)).length;
  return (
    <section className="flex flex-col gap-2.5">
      <GroupHeading>
        <span className="font-medium text-fg">{t('Two-step sign-in')}</span>
      </GroupHeading>
      <Card>
        <fieldset className="flex flex-col">
          <legend className="sr-only">{t('Required of')}</legend>
          {TWO_STEP_CHOICES.map((option) => (
            <label key={option.id} className={'flex min-h-11 items-start gap-3 border-b border-line px-4 py-2.5 last:border-b-0 ' + (canEdit ? 'cursor-pointer hover:bg-hover' : '')}>
              <input
                type="radio"
                name="require-two-step"
                value={option.id}
                checked={choice === option.id}
                disabled={!canEdit}
                onChange={() => setChoice(option.id)}
                className="mt-1 size-4 flex-none accent-accent"
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex flex-wrap items-center gap-2">
                  {option.label}
                  {option.id === saved && <Badge>{t('Now')}</Badge>}
                </span>
                <span className="text-[13px] text-fg-3">{option.detail}</span>
              </span>
            </label>
          ))}
        </fieldset>
      </Card>
      <div className="flex flex-col gap-2 px-1 text-[13px] text-fg-3">
        {people && choice !== 'none' && (
          <p role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className={without > 0 ? 'text-fg-2' : ''}>
              {without > 0
                ? tn(without, 'One person this holds to has not set it up yet.', '{n} people this holds to have not set it up yet.')
                : t('Everyone this holds to has set it up.')}
            </span>
            {without > 0 && (
              <button type="button" onClick={onSeePeople} className="text-fg-2 underline underline-offset-2 hover:text-fg">
                {t('See them in Users')}
              </button>
            )}
          </p>
        )}
        <p>
          {t('An authenticator app or a passkey both count. Those it applies to, without either yet, can do nothing else until they set one up, the next time they use Dakiya.')}
          {appliesToMe && choice !== saved && <strong className="font-medium text-fg"> {t('That includes you: you will be asked to set it up straight away.')}</strong>}
        </p>
        {setRequireTwoStep.error && <ErrorNote>{setRequireTwoStep.error.message}</ErrorNote>}
        {canEdit && choice !== saved && (
          <div className="flex items-center gap-3">
            <PrimaryButton type="button" disabled={setRequireTwoStep.isPending} onClick={() => setRequireTwoStep.mutate(choice)} className="h-9 rounded-[9px] px-4">
              {t('Save')}
            </PrimaryButton>
            <GhostButton type="button" onClick={() => setChoice(saved)} className="h-9 rounded-[9px] px-3">
              {t('Undo changes')}
            </GhostButton>
          </div>
        )}
      </div>
    </section>
  );
}

/** A number field for the sign-in limits, with what it counts written after it. */
function LimitField({ label, unit, value, min, max, disabled, onChange }: { label: string; unit: string; value: number; min: number; max: number; disabled: boolean; onChange: (value: number) => void }) {
  return (
    <label className="flex items-center gap-2">
      <input
        type="number"
        inputMode="numeric"
        aria-label={label}
        min={min}
        max={max}
        required
        disabled={disabled}
        value={Number.isNaN(value) ? '' : value}
        onChange={(e) => onChange(e.target.valueAsNumber)}
        className={input + ' h-9 w-20 text-right disabled:opacity-60'}
      />
      <span className="text-fg-2">{unit}</span>
    </label>
  );
}

/** How many sign-in attempts are allowed before Dakiya makes someone wait: from one address, and for one user. */
function SignInLimitsCard({ saved, canEdit }: { saved: SignInLimits; canEdit: boolean }) {
  const { setSignInLimits } = useAdminMutations();
  const [limits, setLimits] = useState(saved);
  const [done, setDone] = useState(false);
  const changed = JSON.stringify(limits) !== JSON.stringify(saved);
  const set = (group: keyof SignInLimits, field: 'attempts' | 'minutes') => (value: number) => {
    setDone(false);
    setLimits((current) => ({ ...current, [group]: { ...current[group], [field]: value } }));
  };
  const userOff = limits.perUser.attempts === 0;

  return (
    <section className="flex flex-col gap-2.5">
      <GroupHeading>
        <span className="font-medium text-fg">{t('Sign-in limits')}</span>
      </GroupHeading>
      <Card>
        <form
          className="flex flex-col gap-4 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setSignInLimits.mutate(limits, { onSuccess: () => setDone(true) });
          }}
        >
          <div className="flex flex-col gap-2">
            <span className="font-medium">{t('From one network address')}</span>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <LimitField label={t('Attempts from one address')} unit={t('attempts')} value={limits.perAddress.attempts} min={3} max={1000} disabled={!canEdit} onChange={set('perAddress', 'attempts')} />
              <LimitField label={t('Minutes, for one address')} unit={t('minutes')} value={limits.perAddress.minutes} min={1} max={1440} disabled={!canEdit} onChange={set('perAddress', 'minutes')} />
            </div>
            <span className="text-[13px] text-fg-3">{t('Counts every try at signing in, changing a password or entering a code. More than this and that address waits until the time is up.')}</span>
          </div>
          <div className="flex flex-col gap-2">
            <span className="font-medium">{t('For one user')}</span>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <LimitField label={t('Failed sign-ins for one user')} unit={t('failed sign-ins')} value={limits.perUser.attempts} min={0} max={1000} disabled={!canEdit} onChange={set('perUser', 'attempts')} />
              <LimitField label={t('Minutes, for one user')} unit={t('minutes')} value={limits.perUser.minutes} min={1} max={1440} disabled={!canEdit || userOff} onChange={set('perUser', 'minutes')} />
            </div>
            <span className="text-[13px] text-fg-3">
              {userOff
                ? t('Off. Someone guessing from many addresses at once is not slowed down.')
                : t('Stops guessing spread over many addresses. After this many wrong passwords or codes, that user cannot sign in, even with the right password, until the time is up. Signing in, or a new password from you, starts the count again. Someone who knows a sign-in email can keep its owner out this way, so keep the time short. 0 turns it off.')}
            </span>
          </div>
          {setSignInLimits.error && <ErrorNote>{setSignInLimits.error.message}</ErrorNote>}
          {canEdit && (
            <div className="flex items-center gap-3">
              <PrimaryButton type="submit" disabled={!changed || setSignInLimits.isPending} className="h-9 rounded-[9px] px-4">
                {setSignInLimits.isPending ? t('Saving') : t('Save limits')}
              </PrimaryButton>
              {changed && (
                <GhostButton type="button" onClick={() => setLimits(saved)} className="h-9 rounded-[9px] px-3">
                  {t('Undo changes')}
                </GhostButton>
              )}
              {done && !changed && (
                <span role="status" className="text-[13px] text-fg-3">
                  {t('Saved. They apply from the next sign-in.')}
                </span>
              )}
            </div>
          )}
        </form>
      </Card>
    </section>
  );
}

/** Admin › Users. */
/**
 * Everyone who can sign in, as a table that searches and narrows (by role, status and two-step sign-in), with
 * several chosen at once to change their role or disable them; one opened shows all about them in a panel.
 */
export function UsersSettings({ me, selected, onSelect }: { me: User; selected?: string | undefined; onSelect?: (id: string | undefined) => void }) {
  const users = useAdminUsers();
  // The list of roles is needed to show and change each user's; someone who cannot see roles sees names only.
  const roles = useAdminRoles(allows(me.permissions, 'roles', 'view')).data ?? [];
  const settings = useAdminSettings(allows(me.permissions, 'roles', 'view'));
  const { setShowStorage, changeUser } = useAdminMutations();
  const [adding, setAdding] = useState(false);
  const [own, setOwn] = useState<string>();
  const open = onSelect ? selected : own;
  const select = onSelect ?? setOwn;
  const [text, setText] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | 'active' | 'disabled' | 'new'>('');
  const [twoStepFilter, setTwoStepFilter] = useState<'' | 'on' | 'off'>('');
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [bulkRole, setBulkRole] = useState('');
  const canEdit = allows(me.permissions, 'users', 'edit');
  const list = users.data ?? [];
  const rolesOrOwn = (user: ManagedUser) => (roles.length ? roles : [{ id: user.roleId, name: user.roleName, permissions: me.permissions, builtIn: false, isDefault: false, users: 0, ai: null }]);
  const typed = text.trim().toLowerCase();
  const shown = list.filter(
    (u) =>
      (!typed || u.email.includes(typed) || u.roleName.toLowerCase().includes(typed)) &&
      (!roleFilter || u.roleId === roleFilter) &&
      (!statusFilter || (statusFilter === 'disabled' ? u.disabled : statusFilter === 'new' ? !u.disabled && u.mustChangePassword : !u.disabled)) &&
      (!twoStepFilter || (twoStepFilter === 'on') === hasTwoStep(u)),
  );
  // Only those one may change can be chosen: not oneself, nor someone whose role is beyond one's own.
  const changeable = (u: ManagedUser) => canEdit && u.id !== me.id && roles.some((r) => r.id === u.roleId && covers(me.permissions, r.permissions));
  const chosenUsers = shown.filter((u) => chosen.has(u.id));
  const openUser = list.find((u) => u.id === open);
  const filter = 'h-[34px] rounded-[9px] border border-line-strong bg-panel px-2 text-[13px] text-fg-2 outline-none focus:border-fg-3';
  const toggle = (id: string, on: boolean) => setChosen((set) => {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  });

  return (
    <div className="flex flex-col gap-7">
      <section aria-label={t('Everyone who can sign in')} className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex h-[34px] max-w-[340px] min-w-0 flex-[1_1_220px] items-center gap-2 rounded-[9px] border border-line-strong px-2.5 text-fg-3 focus-within:border-fg-3">
            <SearchIcon size={15} strokeWidth={1.8} className="flex-none" />
            <input type="search" aria-label={t('Search users')} placeholder={t('Search by email or role')} value={text} onChange={(e) => setText(e.target.value)} className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-fg-3" />
          </label>
          {roles.length > 0 && (
            <select aria-label={t('Role')} value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)} className={filter}>
              <option value="">{t('Any role')}</option>
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          )}
          <select aria-label={t('Status')} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} className={filter}>
            <option value="">{t('Any status')}</option>
            <option value="active">{t('Active')}</option>
            <option value="new">{t('Has not chosen a password yet')}</option>
            <option value="disabled">{t('Disabled')}</option>
          </select>
          <select aria-label={t('Two-step sign-in')} value={twoStepFilter} onChange={(e) => setTwoStepFilter(e.target.value as typeof twoStepFilter)} className={filter}>
            <option value="">{t('Two-step: any')}</option>
            <option value="on">{t('Two-step: on')}</option>
            <option value="off">{t('Two-step: off')}</option>
          </select>
          <span className="flex-1" />
          {canEdit && roles.length > 0 && (
            <PrimaryButton type="button" onClick={() => setAdding(true)} className="h-[34px] rounded-[9px] px-3.5">
              {t('Add a user')}
            </PrimaryButton>
          )}
        </div>

        {chosenUsers.length > 0 && (
          <div role="region" aria-label={t('Chosen users')} className="flex flex-wrap items-center gap-2 rounded-[10px] bg-panel-2 px-3 py-2 text-[13px]">
            <span className="text-fg-2">{tn(chosenUsers.length, 'One chosen', '{n} chosen')}</span>
            <select aria-label={t('Give them the role')} value={bulkRole} onChange={(e) => setBulkRole(e.target.value)} className={filter}>
              <option value="">{t('Change role to…')}</option>
              {roles.filter((r) => covers(me.permissions, r.permissions)).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
            <QuietButton
              disabled={!bulkRole || changeUser.isPending}
              onClick={() => {
                for (const u of chosenUsers) changeUser.mutate({ id: u.id, roleId: bulkRole });
                setBulkRole('');
                setChosen(new Set());
              }}
            >
              {t('Apply')}
            </QuietButton>
            <QuietButton disabled={changeUser.isPending} onClick={() => { for (const u of chosenUsers) if (!u.disabled) changeUser.mutate({ id: u.id, disabled: true }); setChosen(new Set()); }}>
              {t('Disable')}
            </QuietButton>
            <QuietButton disabled={changeUser.isPending} onClick={() => { for (const u of chosenUsers) if (u.disabled) changeUser.mutate({ id: u.id, disabled: false }); setChosen(new Set()); }}>
              {t('Enable')}
            </QuietButton>
            <span className="flex-1" />
            <QuietButton onClick={() => setChosen(new Set())}>{t('Clear')}</QuietButton>
          </div>
        )}
        {changeUser.error && <ErrorNote>{changeUser.error.message}</ErrorNote>}
        {users.isError && <ErrorNote>{users.error.message}</ErrorNote>}

        <div className="overflow-x-auto rounded-xl border border-line">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr className="bg-panel-2 text-left text-[12px] text-fg-3">
                <th scope="col" className="w-10 px-3 py-2.5 font-normal">
                  {canEdit && (
                    <input
                      type="checkbox"
                      aria-label={t('Choose all shown')}
                      checked={shown.filter(changeable).length > 0 && shown.filter(changeable).every((u) => chosen.has(u.id))}
                      onChange={(e) => setChosen(e.target.checked ? new Set(shown.filter(changeable).map((u) => u.id)) : new Set())}
                      className="size-4 accent-accent"
                    />
                  )}
                </th>
                <th scope="col" className="px-3 py-2.5 font-normal">{t('User')}</th>
                <th scope="col" className="px-3 py-2.5 font-normal">{t('Role')}</th>
                <th scope="col" className="px-3 py-2.5 font-normal max-sm:hidden">{t('Two-step')}</th>
                <th scope="col" className="px-3 py-2.5 font-normal max-sm:hidden">{t('Last sign-in')}</th>
                <th scope="col" className="px-3 py-2.5 font-normal">{t('Status')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((u) => {
                const state = standing(u);
                // Grey on the chosen row's shade is too faint in the light theme: one step darker there.
                const dim = u.id === open ? 'text-fg-2' : 'text-fg-3';
                return (
                  <tr key={u.id} className={'border-t border-line ' + (u.id === open ? 'bg-selected' : 'hover:bg-hover')}>
                    <td className="px-3 py-2">
                      {changeable(u) && <input type="checkbox" aria-label={t('Choose {email}', { email: u.email })} checked={chosen.has(u.id)} onChange={(e) => toggle(u.id, e.target.checked)} className="size-4 accent-accent" />}
                    </td>
                    <td className="px-3 py-2">
                      <button type="button" onClick={() => select(u.id)} className="flex min-w-0 items-center gap-2.5 text-left">
                        <span aria-hidden="true" className="flex size-[30px] flex-none items-center justify-center rounded-full bg-selected text-[11px] font-semibold text-fg-2">
                          {initialsOf(u.email)}
                        </span>
                        <span className={'truncate font-medium ' + (u.disabled ? 'text-fg-3' : '')}>{u.email}</span>
                        {u.id === me.id && <Badge>{t('You')}</Badge>}
                      </button>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-fg-2">{u.roleName}</td>
                    <td className={'px-3 py-2 whitespace-nowrap max-sm:hidden ' + (hasTwoStep(u) ? 'text-fg-2' : dim)}>{twoStepWay(u)}</td>
                    <td className={'px-3 py-2 whitespace-nowrap max-sm:hidden ' + dim}>{u.lastSignInAt ? dayAndTime(new Date(u.lastSignInAt)) : t('Never')}</td>
                    <td className="px-3 py-2 whitespace-nowrap text-fg-2">
                      <span className="flex items-center gap-1.5">
                        <span aria-hidden="true" className={'size-[7px] flex-none rounded-full ' + dotClass[state.dot]} />
                        {state.label}
                      </span>
                    </td>
                  </tr>
                );
              })}
              {shown.length === 0 && !users.isPending && (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-fg-3">
                    {list.length === 0 ? t('No users yet.') : t('No one matches.')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="text-[13px] text-fg-3">{tn(list.length, '{n} user', '{n} users') + (shown.length !== list.length ? ' · ' + tn(shown.length, '{n} shown', '{n} shown') : '')}</p>
        {canEdit && roles.length === 0 && <p className="px-1 text-[13px] text-fg-3">{t('Your role lets you manage users but not see roles, so roles cannot be assigned from here.')}</p>}
      </section>

      {settings.data && (
        <section className="flex flex-col gap-2.5">
          <GroupHeading>
            <span className="font-medium text-fg">{t('Mailbox storage')}</span>
          </GroupHeading>
          <Card>
            <label className="flex min-h-11 cursor-pointer items-center gap-3 px-4 py-2 hover:bg-hover">
              <input
                type="checkbox"
                checked={settings.data.showStorage}
                disabled={!allows(me.permissions, 'roles', 'edit') || setShowStorage.isPending}
                onChange={(e) => setShowStorage.mutate(e.target.checked)}
                className="size-4 flex-none accent-accent"
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span>{t('Show people how full their mailboxes are')}</span>
                <span className="text-[13px] text-fg-3">
                  {t('On unless you turn it off. Each account under Settings, Email accounts then says how much of its space on the mail server is used, where the server tells.')}
                </span>
              </span>
            </label>
          </Card>
          {setShowStorage.error && <ErrorNote>{setShowStorage.error.message}</ErrorNote>}
        </section>
      )}

      <p className="px-1 text-[13px] text-fg-3">
        {t('Managing a user does not let you see their mail, contacts or calendar. A disabled user cannot sign in, but mail keeps arriving in their mailboxes and rules and automatic replies keep running. Someone who runs Dakiya holds no mail; give them a second, ordinary sign-in for that.')}
      </p>

      {openUser && (
        <SidePanel title={openUser.email} width="w-[min(480px,100vw)]" onClose={() => select(undefined)}>
          <UserPanel key={openUser.id} user={openUser} roles={rolesOrOwn(openUser)} me={me} canEdit={canEdit && roles.length > 0} directoryOn={settings.data?.directoryOn ?? false} />
        </SidePanel>
      )}
      {adding && (
        <SidePanel title={t('Add a user')} width="w-[min(520px,100vw)]" onClose={() => setAdding(false)}>
          <UserForm roles={roles.filter((role) => covers(me.permissions, role.permissions))} canEmail={Boolean(settings.data?.canSendMail)} onDone={() => setAdding(false)} />
        </SidePanel>
      )}
    </div>
  );
}

/** One way of signing in, with how it stands and, for a service, a way to its settings. */
function WayRow({ label, detail, state, stateLabel, action }: { label: string; detail: string; state: ServiceState; stateLabel: string; action?: { label: string; go: () => void } }) {
  return (
    <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line px-4 py-2.5 last:border-b-0">
      <span className="flex min-w-0 flex-1 basis-60 flex-col">
        <span className="font-medium">{label}</span>
        <span className="text-[13px] text-fg-3">{detail}</span>
      </span>
      <span className="flex flex-none items-center gap-1.5 text-[13px] text-fg-2">
        <StateDot state={state} />
        {stateLabel}
      </span>
      {action && (
        <button type="button" aria-label={t('{action}: {name}', { action: action.label, name: label })} onClick={action.go} className="flex h-8 flex-none items-center rounded-lg border border-line-strong px-3 text-[13px] text-fg hover:bg-hover">
          {action.label}
        </button>
      )}
    </div>
  );
}

/**
 * Admin › Sign-in: the ways people sign in and how each stands, whether they may sign up themselves, who must use
 * two-step sign-in (and who that holds to without it), and how many tries are allowed.
 */
export function SignInRulesPage({ me, integrations, go }: {
  me: User;
  /** The services, as Integrations shows them: the directory and Google are ways of signing in. */
  integrations: Integration[];
  /** Opens a page of administration, and for Integrations one service in it. */
  go: (page: string, panel?: string) => void;
}) {
  const settings = useAdminSettings(true);
  const { setSignup } = useAdminMutations();
  const canEdit = allows(me.permissions, 'roles', 'edit');
  const mayPeople = allows(me.permissions, 'users', 'view');
  const users = useAdminUsers();
  const people = mayPeople ? users.data : undefined;
  const active = (people ?? []).filter((u) => !u.disabled);
  const service = (id: string) => integrations.find((i) => i.id === id);
  const directory = service('directory');
  const google = service('google');
  const manage = (item: Integration) => ({ label: item.state === 'on' ? t('Manage') : t('Set up'), go: () => go('integrations', item.id) });
  const counted = (n: number) => (!people ? t('On') : n === 0 ? t('No one yet') : tn(n, 'One person', '{n} people'));

  return (
    <div className="flex flex-col gap-7">
      <section className="flex flex-col gap-2.5">
        <GroupHeading>
          <span className="font-medium text-fg">{t('Ways to sign in')}</span>
        </GroupHeading>
        <Card>
          <WayRow label={t('Password')} detail={t('Every user has one: their own, or the directory’s for those it keeps.')} state="on" stateLabel={t('Always on')} />
          <WayRow
            label={t('Passkeys')}
            detail={t('Each person adds their own, in their settings. A passkey signs in without a password and counts as two-step sign-in. Only at the server’s own https address.')}
            state={people ? (active.some((u) => u.passkeys > 0) ? 'on' : 'off') : 'on'}
            stateLabel={people ? counted(active.filter((u) => u.passkeys > 0).length) : t('On')}
          />
          {directory && (
            <WayRow
              label={directory.label}
              detail={t('People sign in with their work name and password; roles and groups come from the directory.')}
              state={directory.state}
              stateLabel={directory.state === 'on' && people ? counted(active.filter((u) => u.directory).length) : directory.stateLabel}
              action={manage(directory)}
            />
          )}
          {google && (
            <WayRow
              label={t('Sign in with Google')}
              detail={t('For someone who linked their Google account first, in their own settings. Uses the Google client set up for contacts and calendars.')}
              state={google.state}
              stateLabel={google.stateLabel}
              action={manage(google)}
            />
          )}
        </Card>
      </section>

      {settings.data && (
        <section className="flex flex-col gap-2.5">
          <GroupHeading>
            <span className="font-medium text-fg">{t('Signing up')}</span>
          </GroupHeading>
          <Card>
            <label className="flex min-h-11 cursor-pointer items-center gap-3 px-4 py-2 hover:bg-hover">
              <input
                type="checkbox"
                checked={settings.data.allowSignup}
                disabled={!canEdit || setSignup.isPending}
                onChange={(e) => setSignup.mutate(e.target.checked)}
                className="size-4 flex-none accent-accent"
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span>{t('Let people create their own user')}</span>
                <span className="text-[13px] text-fg-3">
                  {t('Off unless you turn it on. When on, anyone who can reach the sign-in page can sign up, and gets the role marked "for newcomers" under Roles. When off, only users added here can sign in, and the sign-in page does not offer it.')}
                </span>
              </span>
            </label>
          </Card>
          {setSignup.error && <ErrorNote>{setSignup.error.message}</ErrorNote>}
        </section>
      )}

      {settings.data && <RequireTwoStepCard saved={settings.data.requireTwoStep} me={me} canEdit={canEdit} people={people} onSeePeople={() => go('users')} />}
      {settings.data && <SignInLimitsCard saved={settings.data.signInLimits} canEdit={canEdit} />}
    </div>
  );
}

/** The grid in which a role's access is set, one area per line. */
function PermissionGrid({ value, onChange, limit, readOnly = false }: { value: Permissions; onChange: (next: Permissions) => void; limit: Permissions; readOnly?: boolean }) {
  const administrative = isAdministrative(value);
  /** Choosing anything about running Dakiya takes the mail, contacts and calendar off the role, and the other way round. */
  function choose(area: PermissionArea, level: PermissionLevel) {
    const next = { ...value, [area]: level };
    const toAdmin = ADMIN_AREAS.includes(area) && level !== 'none';
    const toMail = !ADMIN_AREAS.includes(area) && level !== PERMISSION_AREAS.find((a) => a.id === area)!.levels[0];
    for (const other of PERMISSION_AREAS) {
      if (toAdmin && !ADMIN_AREAS.includes(other.id)) next[other.id] = other.levels[0];
      if (toMail && ADMIN_AREAS.includes(other.id)) next[other.id] = 'none';
    }
    // Giving contacts to a role that had none starts it off seeing every detail, to be narrowed from there;
    // taking contacts away takes the details and exporting with them.
    if (area === 'contacts' && (level === 'none') !== (value.contacts === 'none')) {
      for (const field of Object.values(CONTACT_FIELD_AREAS)) next[field] = level === 'none' ? 'none' : 'view';
      if (level === 'none') next.contacts_export = 'none';
    }
    // Connecting accounts elsewhere goes with being able to change what they bring in.
    if (area === 'contacts' && level !== 'edit') next.contact_accounts = 'none';
    if (area === 'calendar' && level !== 'edit') next.calendar_accounts = 'none';
    onChange(next);
  }
  return (
    <div className="flex flex-col gap-4">
      <p className="text-[13px] text-fg-3">
        {administrative
          ? t('This role runs Dakiya, so it holds no mail, contacts or calendar. Choosing any of those turns it back into an ordinary role.')
          : t('An ordinary role. Choosing anything under users, roles, mailboxes or the audit log turns it into one that runs Dakiya, which holds no mail.')}
      </p>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(360px,1fr))] items-start gap-4">
        {PERMISSION_CATEGORIES.map((category) => (
          <section key={category.id} role="group" aria-labelledby={`perm-${category.id}`} className="flex flex-col overflow-hidden rounded-xl border border-line">
            <div className="flex flex-col gap-0.5 border-b border-line bg-panel-2 px-3.5 py-2.5">
              <span id={`perm-${category.id}`} className="text-[14px] font-semibold">
                {category.label}
              </span>
              <span className="text-[12px] text-fg-3">{t('For example:')} {category.example[0]!.toLowerCase() + category.example.slice(1)}</span>
            </div>
            {PERMISSION_AREAS.filter((area) => area.category === category.id).map((area) => {
              const levels: readonly PermissionLevel[] = area.levels;
              const current = value[area.id as PermissionArea];
              return (
                <div key={area.id} className="flex items-center gap-3 border-b border-line px-3.5 py-2.5 last:border-b-0">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-[13px] font-medium">{area.label}</span>
                    <span className="text-[12px] text-fg-3">{current === 'none' ? t('Hidden and unavailable.') : current === 'view' ? area.view : `${area.view} ${area.edit}`.trim()}</span>
                  </div>
                  <div role="radiogroup" aria-label={area.label} className="flex flex-none gap-0.5 rounded-lg border border-line-strong p-0.5">
                    {levels.map((level) => {
                      // A level beyond your own role cannot be granted.
                      // Only the running of Dakiya is limited to what you hold yourself; mail and the rest you may give freely.
                      const needsContacts = area.category === 'contacts' && area.id !== 'contacts' && level !== 'none' && value.contacts === 'none';
                      const allowed = !readOnly && (!ADMIN_AREAS.includes(area.id) || allows(limit, area.id, level)) && !needsContacts;
                      return (
                        <button
                          key={level}
                          type="button"
                          role="radio"
                          aria-checked={current === level}
                          disabled={!allowed}
                          title={readOnly ? undefined : allowed ? undefined : needsContacts ? t('Give the role contacts first') : t('Your own role does not have this')}
                          onClick={() => choose(area.id, level)}
                          className={
                            'h-7 rounded-md px-2.5 text-[12px] whitespace-nowrap disabled:cursor-not-allowed ' +
                            (current === level ? 'bg-primary font-medium text-on-primary' : 'text-fg-2 hover:text-fg disabled:opacity-40')
                          }
                        >
                          {LEVEL_LABEL[level]}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}

/** A role with nothing switched on: every area at the least it offers. */
const leastPermissions = (): Permissions => Object.fromEntries(PERMISSION_AREAS.map((area) => [area.id, area.levels[0]])) as Permissions;

const AI_NAMES: Record<AiProvider, string> = { openai: 'ChatGPT', anthropic: t('Claude'), gemini: t('Gemini'), ollama: t('Ollama') };

/**
 * Which AI help a role's users get: the service in use for everyone, none, or ChatGPT, Claude, Gemini or Ollama (whichever is set up)
 * with a model and a daily allowance of the role's own.
 */
function RoleAiChoice({ value, onChange }: { value: RoleAi | null; onChange: (next: RoleAi | null) => void }) {
  const settings = useAiSettings().data;
  const models = useAiModels();
  const provider = value?.provider ?? undefined;
  useEffect(() => {
    if (provider) models.mutate({ provider });
    // Asked again only when the service changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider]);
  const ready = (['openai', 'anthropic', 'gemini', 'ollama'] as const).filter((p) => settings?.services[p]);
  const everyone = settings?.provider ? `${AI_NAMES[settings.provider]} · ${settings.model}` : t('none at present');
  const choice = value === null ? 'default' : value.provider === null ? 'none' : value.provider;
  const offered = models.data?.models ?? [];
  const model = value?.model ?? (provider ? settings?.services[provider]?.model : undefined) ?? '';
  const modelChoices = offered.some((m) => m.id === model) || !model ? offered : [{ id: model, name: model }, ...offered];
  const field = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-[14px] text-fg outline-none focus:border-fg-3';
  return (
    <fieldset className="flex flex-col gap-2 rounded-[10px] border border-line p-3">
      <legend className="px-1 text-[13px] font-medium">{t('AI help')}</legend>
      <div className="flex flex-wrap gap-2">
        <select
          aria-label={t('AI help for this role')}
          value={choice}
          onChange={(e) => {
            const next = e.target.value;
            if (next === 'default') onChange(null);
            else if (next === 'none') onChange({ provider: null });
            else onChange({ provider: next as AiProvider, ...(value?.dailyLimit ? { dailyLimit: value.dailyLimit } : {}) });
          }}
          className={field + ' flex-[1_1_220px]'}
        >
          <option value="default">{t('As everyone ({everyone})', { everyone })}</option>
          <option value="none">{t('No AI help')}</option>
          {ready.map((p) => (
            <option key={p} value={p}>
              {AI_NAMES[p]}
            </option>
          ))}
        </select>
        {provider && (
          <select
            aria-label={t('Model')}
            value={model}
            disabled={models.isPending}
            onChange={(e) => onChange({ ...value!, model: e.target.value })}
            className={field + ' flex-[1_1_220px]'}
          >
            {modelChoices.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name === m.id ? m.id : `${m.name} (${m.id})`}
              </option>
            ))}
          </select>
        )}
        {provider && (
          <input
            type="number"
            min={1}
            max={10000}
            aria-label={t('Requests each person may make a day')}
            placeholder={t('{n} a day', { n: settings?.dailyLimit ?? 100 })}
            value={value?.dailyLimit ?? ''}
            onChange={(e) => {
              const { dailyLimit: _limit, ...rest } = value!;
              onChange(e.target.value ? { ...rest, dailyLimit: Number(e.target.value) } : rest);
            }}
            className={field + ' w-[130px]'}
          />
        )}
      </div>
      <span className="text-[13px] text-fg-3">
        {ready.length === 0
          ? t('Set up ChatGPT, Claude, Gemini or Ollama under Integrations first.')
          : provider
            ? t('People with this role get this service and model, whichever one answers for everyone. Leave the number empty for everyone\'s daily allowance.')
            : choice === 'none'
              ? t('People with this role see no AI help.')
              : t('People with this role get the service, model and allowance set under Integrations.')}
      </span>
    </fieldset>
  );
}

/**
 * One role, changed in place: its name, area by area what it allows, and its AI help, saved or undone together. A
 * role that is built in, or allows more than one's own, is shown but not changed.
 */
function RoleEditor({ role, me, canEdit, onSaved, onCancel }: { role?: Role; me: User; canEdit: boolean; onSaved: (id: string) => void; onCancel?: () => void }) {
  const { createRole, updateRole, deleteRole, makeDefault } = useAdminMutations();
  const [name, setName] = useState(role?.name ?? '');
  const [permissions, setPermissions] = useState<Permissions>(role?.permissions ?? leastPermissions());
  const [ai, setAi] = useState<RoleAi | null>(role?.ai ?? null);
  const [removing, setRemoving] = useState(false);
  const saving = createRole.isPending || updateRole.isPending;
  const error = createRole.error ?? updateRole.error ?? deleteRole.error ?? makeDefault.error;
  const editable = canEdit && (!role || (!role.builtIn && covers(me.permissions, role.permissions)));
  const changed = !role || name !== role.name || JSON.stringify(permissions) !== JSON.stringify(role.permissions) || JSON.stringify(ai) !== JSON.stringify(role.ai ?? null);
  const undo = () => {
    setName(role?.name ?? '');
    setPermissions(role?.permissions ?? leastPermissions());
    setAi(role?.ai ?? null);
  };
  const what = role?.builtIn ? t('Runs everything about Dakiya. Holds no mail.') : isAdministrative(permissions) ? t('Runs Dakiya') : t('Works with mail');
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (role) updateRole.mutate({ id: role.id, name, permissions, ai }, { onSuccess: () => onSaved(role.id) });
        else createRole.mutate({ name, permissions, ai }, { onSuccess: (made) => onSaved((made as { roles?: Role[] } | undefined)?.roles?.find((r) => r.name.toLowerCase() === name.trim().toLowerCase())?.id ?? '') });
      }}
    >
      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-line bg-panel-2 px-4 py-3">
        <label className="flex min-w-0 flex-[1_1_220px] flex-col gap-1">
          <span className="text-[12px] text-fg-3">{t('Role name')}</span>
          <input autoFocus={!role} required disabled={!editable} aria-label={t('Role name')} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={t('Role name, such as Front desk')} className={input + ' h-9 disabled:opacity-70'} />
        </label>
        <span className="flex-[2_1_260px] pb-2 text-[13px] text-fg-3">
          {what}
          {role ? ' · ' + tn(role.users, '{n} user', '{n} users') : ''}
          {role?.isDefault ? ' · ' + t('For newcomers') : ''}
          {role && editable ? ' · ' + t('Changes take effect at once for everyone who holds the role.') : ''}
        </span>
        {editable && (
          <span className="flex flex-none items-center gap-2">
            {role && (
              <GhostButton type="button" disabled={!changed || saving} onClick={undo} className="h-9 rounded-[9px] px-3">
                {t('Undo changes')}
              </GhostButton>
            )}
            {!role && onCancel && (
              <GhostButton type="button" onClick={onCancel} className="h-9 rounded-[9px] px-3">
                {t('Cancel')}
              </GhostButton>
            )}
            <PrimaryButton type="submit" disabled={saving || !changed || !name.trim()} className="h-9 rounded-[9px] px-4">
              {saving ? t('Saving') : role ? t('Save role') : t('Add role')}
            </PrimaryButton>
          </span>
        )}
      </div>
      {canEdit && role && !editable && !role.builtIn && <p className="text-[13px] text-fg-3">{t('This role allows more than yours, so you cannot change it.')}</p>}
      {error && <ErrorNote>{error.message}</ErrorNote>}
      <PermissionGrid value={permissions} onChange={setPermissions} limit={me.permissions} readOnly={!editable} />
      {/* A role that runs Dakiya holds no mail, so there is nothing for AI help to help with. */}
      {!isAdministrative(permissions) && permissions.mail !== 'none' && (editable ? <RoleAiChoice value={ai} onChange={setAi} /> : null)}
      {role && editable && (
        <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
          {!role.isDefault && (
            <QuietButton disabled={makeDefault.isPending} onClick={() => makeDefault.mutate(role.id)}>
              {t('Use for newcomers')}
            </QuietButton>
          )}
          {removing ? (
            <Confirm question={t('Delete this role?')} yes={t('Delete')} busy={deleteRole.isPending} onYes={() => deleteRole.mutate(role.id, { onSettled: () => setRemoving(false) })} onNo={() => setRemoving(false)} />
          ) : (
            <QuietButton onClick={() => setRemoving(true)} className="text-important">
              {t('Delete {name}', { name: role.name })}
            </QuietButton>
          )}
        </div>
      )}
    </form>
  );
}

/** Every role side by side, area by area: what each allows. */
function CompareRoles({ roles }: { roles: Role[] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-line">
      <table className="w-full border-collapse text-[13px]">
        <caption className="sr-only">{t('Roles compared')}</caption>
        <thead>
          <tr className="bg-panel-2 text-left text-[12px] text-fg-3">
            <th scope="col" className="px-3 py-2.5 font-normal">{t('Area')}</th>
            {roles.map((r) => (
              <th key={r.id} scope="col" className="px-3 py-2.5 font-medium whitespace-nowrap text-fg-2">
                {r.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {PERMISSION_CATEGORIES.map((category) => (
            <Fragment key={category.id}>
              <tr className="border-t border-line">
                <th scope="colgroup" colSpan={roles.length + 1} className="bg-panel-2 px-3 py-2 text-left text-[12px] font-semibold">
                  {category.label}
                </th>
              </tr>
              {PERMISSION_AREAS.filter((area) => area.category === category.id).map((area) => (
                <tr key={area.id} className="border-t border-line">
                  <th scope="row" className="px-3 py-2 text-left font-normal">
                    {area.label}
                  </th>
                  {roles.map((r) => {
                    const level = r.permissions[area.id as PermissionArea];
                    return (
                      <td key={r.id} className={'px-3 py-2 whitespace-nowrap ' + (level === 'none' ? 'text-fg-3' : level === 'edit' ? 'font-medium' : 'text-fg-2')}>
                        {LEVEL_LABEL[level]}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Admin › Roles: the roles as tabs, the one chosen changed in place, or all of them compared. */
export function RolesSettings({ me }: { me: User }) {
  const query = useAdminRoles(true);
  const roles = query.data ?? [];
  const canEdit = allows(me.permissions, 'roles', 'edit');
  // A role's id, 'new' while adding one, or 'compare'.
  const [open, setOpen] = useState<string>();
  const current = open ?? roles.find((r) => !r.builtIn)?.id ?? roles[0]?.id;
  const role = roles.find((r) => r.id === current);
  const tab = (id: string, selected: boolean) =>
    'flex h-[34px] items-center gap-1.5 rounded-[9px] border px-3 text-[13px] whitespace-nowrap ' +
    (selected ? 'border-transparent bg-selected font-medium text-fg' : 'border-line-strong text-fg-2 hover:bg-hover hover:text-fg') +
    (id === 'new' ? ' border-dashed' : '');

  return (
    <div className="flex flex-col gap-5">
      {query.isError && <ErrorNote>{query.error.message}</ErrorNote>}
      <div className="flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label={t('Roles')} className="flex flex-wrap gap-2">
          {roles.map((r) => (
            <button key={r.id} type="button" role="tab" aria-selected={r.id === current} onClick={() => setOpen(r.id)} className={tab(r.id, r.id === current)}>
              {r.name}
              <span className={'font-normal ' + (r.id === current ? 'text-fg-2' : 'text-fg-3')}>
                {[r.builtIn ? t('Built in') : '', r.isDefault ? t('For newcomers') : '', String(r.users)].filter(Boolean).join(' · ')}
              </span>
            </button>
          ))}
          {canEdit && (
            <button type="button" role="tab" aria-selected={current === 'new'} onClick={() => setOpen('new')} className={tab('new', current === 'new')}>
              {t('New role')}
            </button>
          )}
        </div>
        <span className="flex-1" />
        <button type="button" aria-pressed={current === 'compare'} onClick={() => setOpen(current === 'compare' ? undefined : 'compare')} className={tab('compare', current === 'compare')}>
          {t('Compare roles')}
        </button>
      </div>
      {current === 'compare' ? (
        <CompareRoles roles={roles} />
      ) : current === 'new' ? (
        <RoleEditor key="new" me={me} canEdit={canEdit} onSaved={(id) => setOpen(id || undefined)} onCancel={() => setOpen(undefined)} />
      ) : role ? (
        <RoleEditor key={role.id + JSON.stringify(role.permissions) + role.name} role={role} me={me} canEdit={canEdit} onSaved={() => undefined} />
      ) : null}
    </div>
  );
}
