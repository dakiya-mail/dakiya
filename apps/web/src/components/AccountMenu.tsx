import { isAdministrative, type User } from '@dakiya/shared';
import { useState } from 'react';
import { useSignIns, useSignOut } from '../lib/api';
import { t } from '../lib/i18n';
import { openInNewTab, switchTo } from '../lib/sign-ins';
import { AddPersonIcon, CheckIcon, OpenIcon, SignOutIcon } from './icons';
import { useDismiss } from './MessageMenu';

const itemClass = 'flex min-h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg max-lg:min-h-10';

/**
 * Who this tab is signed in as, and everyone else signed in in this browser: switch this tab to one of them, open one
 * in a new tab (an administrator's console beside their mail, say), add another sign-in, or sign out of this one or
 * all of them.
 */
export function AccountMenu({ user, placement, className, pictured = false, named = true, wrapperClassName = 'relative flex-none', children }: {
  user: User;
  /** Where the menu opens from the button. */
  placement: 'right' | 'up' | 'down';
  className: string;
  /** The button shows the person's picture, when they have one, in place of what it holds. */
  pictured?: boolean;
  /** The button is labelled Accounts; off where it says so in words of its own. */
  named?: boolean;
  wrapperClassName?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const container = useDismiss(open, () => setOpen(false));
  const signIns = useSignIns();
  const signOut = useSignOut();
  const others = (signIns.data ?? []).filter((s) => s.id !== user.id);
  const where = placement === 'right' ? 'left-full bottom-0 ml-2' : placement === 'up' ? 'bottom-full left-0 mb-1.5' : 'top-full right-0 mt-1';

  return (
    <div ref={container} className={wrapperClassName}>
      <button
        type="button"
        {...(named ? { 'aria-label': t('Accounts') } : {})}
        title={t('Signed in as {email}', { email: user.email })}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          setOpen((value) => !value);
          void signIns.refetch();
        }}
        className={className}
      >
        {user.photoUrl && pictured ? <img src={user.photoUrl} alt="" width={26} height={26} className="size-[26px] rounded-full object-cover" /> : children}
      </button>
      {open && (
        <div role="menu" aria-label={t('Accounts')} className={`absolute ${where} z-30 flex w-72 max-w-[calc(100vw-24px)] flex-col gap-px rounded-xl border border-line bg-panel p-1 shadow-menu`}>
          <div className="flex items-center gap-2.5 px-2.5 py-2">
            <SignInPicture url={user.photoUrl} email={user.email} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[13px] font-medium text-fg">{user.email}</span>
              <span className="truncate text-xs text-fg-3">{t('In this tab')} · {isAdministrative(user.permissions) ? t('Administration') : t('Mail')}</span>
            </span>
            <CheckIcon size={16} />
          </div>
          {others.map((other) => (
            <div key={other.id} className="flex items-center gap-1">
              <button type="button" role="menuitem" onClick={() => switchTo(other.id)} className={itemClass + ' min-w-0 flex-1'} title={t('Switch this tab to {email}', { email: other.email })}>
                <SignInPicture url={other.photoUrl} email={other.email} />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{other.email}</span>
                  <span className="truncate text-xs text-fg-3">{other.administrative ? t('Administration') : t('Mail')}</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                aria-label={t('Open {email} in a new tab', { email: other.email })}
                title={t('Open in a new tab')}
                onClick={() => {
                  setOpen(false);
                  openInNewTab(other.id);
                }}
                className="flex size-9 flex-none items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg"
              >
                <OpenIcon size={16} />
              </button>
            </div>
          ))}
          <div className="my-1 border-t border-line" />
          <button type="button" role="menuitem" onClick={() => location.assign('/?add=1')} className={itemClass}>
            <AddPersonIcon size={16} />
            {t('Add another account')}
          </button>
          <button type="button" role="menuitem" disabled={signOut.isPending} onClick={() => signOut.mutate()} className={itemClass}>
            <SignOutIcon size={16} />
            {others.length > 0 ? t('Sign out of {email}', { email: user.email }) : t('Sign out')}
          </button>
          {others.length > 0 && (
            <button type="button" role="menuitem" disabled={signOut.isPending} onClick={() => signOut.mutate(true)} className={itemClass}>
              <span className="size-4 flex-none" />
              {t('Sign out of all accounts')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** A sign-in's picture, or its first letter. */
export function SignInPicture({ url, email, size = 28 }: { url: string | undefined; email: string; size?: number }) {
  return url ? (
    <img src={url} alt="" width={size} height={size} style={{ width: size, height: size }} className="flex-none rounded-full object-cover" />
  ) : (
    <span aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * 0.42) }} className="flex flex-none items-center justify-center rounded-full bg-selected font-semibold text-fg-2">
      {(email[0] ?? '?').toUpperCase()}
    </span>
  );
}
