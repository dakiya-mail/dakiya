import { contactAddresses, type Contact, type EmailAddress } from '@dakiya/shared';
import { copyText } from '../lib/clipboard';
import type { ComponentType, ReactNode } from 'react';
import { useContactMutations, useVipMutations, useVips } from '../lib/api';
import { usePopover } from '../lib/popover';
import { AddPersonIcon, CopyIcon, MailIcon, OpenIcon, PersonCheckIcon, SearchIcon, StarIcon } from './icons';
import { Avatar } from './ui';
import { t } from '../lib/i18n';

/** What a person's card can do, handed down from the mail window. */
export interface PersonActions {
  /** The reader's own and shared contacts, to recognise people in. */
  contacts: Contact[];
  /** Starts a new message to an address. Absent when there is no address to send from. */
  onWrite: ((address: string) => void) | undefined;
  /** Lists the mail exchanged with an address. */
  onSearch: (address: string) => void;
  /** Opens the address book at a person. Absent when the reader's role has no contacts. */
  onOpenContact: ((address: string) => void) | undefined;
  /** Whether the reader's role lets them add to their contacts. */
  canAdd: boolean;
  /** Shows a short message at the bottom of the window. */
  onNotice: (text: string) => void;
}

interface Props extends PersonActions {
  person: EmailAddress;
  /** How the name looks in the line it sits in. */
  className?: string;
  /** Shown instead of the person's name or address. */
  children?: ReactNode;
}

function RoundButton({ label, Icon, onClick, disabled, active }: { label: string; Icon: ComponentType<{ size?: number; fill?: string }>; onClick: () => void; disabled?: boolean; active?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      aria-pressed={active}
      onClick={onClick}
      className={
        'flex size-10 flex-none items-center justify-center rounded-full border border-line-strong hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50 ' +
        (active ? 'text-accent-fg' : 'text-fg-2')
      }
    >
      <Icon size={17} {...(active ? { fill: 'currentColor' } : {})} />
    </button>
  );
}

/**
 * Someone a message is from or to. Their name is a button that opens a small card:
 * who they are, what the address book knows of them, and what can be done.
 */
export function PersonCard({ person, contacts, onWrite, onSearch, onOpenContact, canAdd, onNotice, className = '', children }: Props) {
  const { open, setOpen, anchor, panel, style } = usePopover<HTMLButtonElement>(340);
  const { create } = useContactMutations();

  const address = person.address.toLowerCase();
  const vipList = useVipMutations();
  const vip = (useVips().data ?? []).includes(address);
  // Their entry in the reader's own contacts first, else in a shared book.
  const mine = contacts.filter((c) => contactAddresses(c).includes(address));
  const contact = mine.find((c) => !c.bookId) ?? mine[0];
  const name = contact?.name || person.name || '';
  const details = contact ? [[contact.jobTitle, contact.company].filter(Boolean).join(', '), contact.phone].filter(Boolean) : [];

  async function copy() {
    try {
      await copyText(person.address);
      onNotice(t('Copied {address}.', { address: person.address }));
    } catch {
      onNotice(t('The address could not be copied. Select it and copy it by hand.'));
    }
    setOpen(false);
  }

  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={person.address}
        onClick={() => setOpen(!open)}
        className={'max-w-full min-h-[24px] min-w-[24px] truncate rounded-sm text-left underline-offset-4 hover:underline ' + (open ? 'underline ' : '') + className}
      >
        {children ?? (person.name || person.address)}
      </button>
      {open && (
        <div
          ref={panel}
          role="dialog"
          aria-label={name || person.address}
          style={style}
          className="fixed z-40 flex max-w-[calc(100vw-16px)] flex-col gap-3.5 rounded-2xl bg-panel-2 p-4 text-[14px] font-normal text-fg shadow-pop"
        >
          <div className="flex items-center gap-3.5">
            <Avatar name={name} address={person.address} src={contact?.photoUrl} size={64} />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-[16px] font-semibold tracking-[-0.01em]">{name || person.address}</span>
              {name && <span className="truncate text-[13px] text-fg-3 select-all" title={person.address}>{person.address}</span>}
              {details.map((line) => (
                <span key={line} className="truncate text-[13px] text-fg-3">
                  {line}
                </span>
              ))}
            </div>
            {/* Top right, as in other mail apps: add them, or see that they are already there. */}
            {contact ? (
              <span title={contact.bookId ? t('In a shared address book') : t('In your contacts')} className="flex size-9 flex-none items-center justify-center self-start text-fg-3">
                <PersonCheckIcon size={18} />
                <span className="sr-only">{contact.bookId ? t('In a shared address book') : t('In your contacts')}</span>
              </span>
            ) : (
              canAdd && (
                <button
                  type="button"
                  aria-label={t('Add to contacts')}
                  title={t('Add to contacts')}
                  disabled={create.isPending}
                  onClick={() =>
                    create.mutate(
                      { name: person.name ?? '', email: address, phone: '', company: '', notes: '', jobTitle: '', address: '', website: '', birthday: '', moreEmails: [], morePhones: [] },
                      { onSuccess: () => onNotice(t('{name} is now in your contacts.', { name: person.name || person.address })) },
                    )
                  }
                  className="flex size-9 flex-none items-center justify-center self-start rounded-full text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <AddPersonIcon size={18} />
                </button>
              )
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!onWrite}
              title={onWrite ? undefined : t('Add an account to start writing')}
              onClick={() => {
                setOpen(false);
                onWrite?.(person.address);
              }}
              className="flex h-10 min-w-0 flex-1 items-center justify-center gap-2 rounded-full bg-primary px-4 font-medium text-on-primary disabled:cursor-not-allowed disabled:opacity-50"
            >
              <MailIcon size={16} />
              {t('Send mail')}
            </button>
            <RoundButton
              label={vip ? t('Remove from your VIPs') : t('Make a VIP: their mail is marked, gathered under VIPs, and always announced')}
              Icon={StarIcon}
              active={vip}
              onClick={() =>
                vip
                  ? vipList.remove.mutate(address, { onSuccess: () => onNotice(t('{name} is no longer a VIP.', { name: person.name || person.address })) })
                  : vipList.add.mutate(address, { onSuccess: () => onNotice(t('{name} is a VIP now.', { name: person.name || person.address })) })
              }
            />
            <RoundButton label={t('Copy address')} Icon={CopyIcon} onClick={() => void copy()} />
            <RoundButton
              label={t('Show mail with this person')}
              Icon={SearchIcon}
              onClick={() => {
                setOpen(false);
                onSearch(person.address);
              }}
            />
          </div>

          {contact && onOpenContact && (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onOpenContact(person.address);
              }}
              className="flex h-10 items-center gap-2 rounded-xl bg-panel px-3.5 text-left text-fg-2 hover:bg-hover hover:text-fg"
            >
              <span className="min-w-0 flex-1 truncate">{t('Open in contacts')}</span>
              <OpenIcon size={15} />
            </button>
          )}
          {create.error && <span role="alert" className="text-[13px] text-fg-2">{create.error.message}</span>}
        </div>
      )}
    </>
  );
}
