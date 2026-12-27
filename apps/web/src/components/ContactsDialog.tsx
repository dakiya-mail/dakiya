import { allows, contactAddresses, hiddenContactFields, type Contact, type ContactField, type ContactInput, type EmailSummary, type Permissions } from '@dakiya/shared';
import { copyText } from '../lib/clipboard';
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useAddressBooks, useEmails, useContactDefault, useContactGroupMutations, useContactGroups, useContactMutations, useContacts, useContactSources, type ContactPlace } from '../lib/api';
import { usePopover } from '../lib/popover';
import { BackIcon, CalendarIcon, ChevronDownIcon, SettingsIcon, ContactsIcon, CopyIcon, LinkIcon, MailIcon, NoteIcon, PencilIcon, PhoneIcon, PinIcon, PlusIcon, TrashIcon } from './icons';
import { shortTime } from '../lib/format';
import { PhotoCropper } from './PhotoCropper';
import { ScopeSwitcher, type ScopeOption } from './ScopeSwitcher';
import { Confirm, QuietButton, RowIconButton } from './settings-ui';
import { Avatar, ErrorNote, GhostButton, PrimaryButton } from './ui';
import { ContactSources } from './ContactSources';
import { formatLocale, serverText, t, tn } from '../lib/i18n';
import { withAs } from '../lib/sign-ins';

const input = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';
const NOTHING_HIDDEN: ReadonlySet<ContactField> = new Set();
const EMPTY: ContactInput = { name: '', email: '', phone: '', company: '', notes: '', jobTitle: '', address: '', website: '', birthday: '', moreEmails: [], morePhones: [] };

/** A stored birthday as a date in the reader's own language, such as 15 January 1990. */
function birthdayText(birthday: string): string {
  const [year, month, day] = birthday.split('-').map(Number);
  return new Date(year!, month! - 1, day!).toLocaleDateString(formatLocale(), { day: 'numeric', month: 'long', year: 'numeric' });
}

/** One kind of detail: its icon in the gutter, then its values, each on a line. */
function DetailRow({ icon, label, children }: { icon: React.ReactNode; label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-4">
      <span title={label} className="flex h-6 w-5 flex-none items-center justify-center text-fg-3">
        {icon}
        <span className="sr-only">{label}</span>
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">{children}</div>
    </div>
  );
}

/** A value of a detail, with its label and a button to copy it that shows on hover. */
function DetailValue({ value, label, href, onPick, copy }: { value: React.ReactNode; label?: string | undefined; href?: string; onPick?: () => void; copy?: string }) {
  const [copied, setCopied] = useState(false);
  const text = copy ?? (typeof value === 'string' ? value : '');
  const link = 'text-left underline-offset-4 hover:underline';
  return (
    <span className="group flex min-w-0 items-baseline gap-2">
      <span className="min-w-0 break-words">
        {onPick ? (
          <button type="button" onClick={onPick} className={link}>
            {value}
          </button>
        ) : href ? (
          <a href={href} target={href.startsWith('http') ? '_blank' : undefined} rel="noreferrer" className={link}>
            {value}
          </a>
        ) : (
          value
        )}
        {label && <span className="text-[13px] text-fg-3"> · {labelText(label)}</span>}
      </span>
      <button
        type="button"
        aria-label={t('Copy {text}', { text })}
        title={copied ? t('Copied') : t('Copy')}
        onClick={() => void copyText(text).then(() => setCopied(true), () => {})}
        onBlur={() => setCopied(false)}
        className="flex size-6 flex-none items-center justify-center self-center rounded-md text-fg-3 opacity-0 group-hover:opacity-100 hover:bg-hover hover:text-fg focus-visible:opacity-100 max-md:hidden"
      >
        <CopyIcon size={13} />
      </button>
    </span>
  );
}

/** Days until a birthday (`YYYY-MM-DD` or `--MM-DD`) comes round again, or undefined when the date cannot be read. */
function daysToBirthday(value: string, now = new Date()): number | undefined {
  const match = /(\d{2})-(\d{2})$/.exec(value);
  if (!match) return undefined;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let next = new Date(now.getFullYear(), Number(match[1]) - 1, Number(match[2]));
  if (next < today) next = new Date(now.getFullYear() + 1, Number(match[1]) - 1, Number(match[2]));
  return Math.round((next.getTime() - today.getTime()) / 86_400_000);
}

/** Everything kept about a contact, each kind of detail on a line of its own with an icon, and each value usable. */
function ContactDetails({ contact, onWrite }: { contact: Contact; onWrite: ((address: string) => void) | undefined }) {
  const website = /^https?:\/\//i.test(contact.website) ? contact.website : contact.website && `https://${contact.website}`;
  const emails = contactAddresses(contact).map((address, i) => ({ address, label: contact.emailLabels?.[i] })).filter((e) => e.address);
  const phones = [contact.phone, ...contact.morePhones].map((phone, i) => ({ phone, label: contact.phoneLabels?.[i] ?? '' })).filter((p) => p.phone);
  const soon = contact.birthday ? daysToBirthday(contact.birthday) : undefined;
  return (
    <div className="flex flex-col gap-4 border-t border-line pt-6">
      {emails.length > 0 && (
        <DetailRow icon={<MailIcon size={16} />} label={emails.length > 1 ? t('Emails') : t('Email')}>
          {emails.map(({ address, label }) => (
            <DetailValue key={address} value={address} label={label} {...(onWrite ? { onPick: () => onWrite(address) } : { href: `mailto:${address}` })} />
          ))}
        </DetailRow>
      )}
      {phones.length > 0 && (
        <DetailRow icon={<PhoneIcon size={16} />} label={phones.length > 1 ? t('Phones') : t('Phone')}>
          {phones.map(({ phone, label }) => (
            <DetailValue key={phone} value={phone} label={label} href={`tel:${phone.replace(/[^+\d]/g, '')}`} />
          ))}
        </DetailRow>
      )}
      {contact.address && (
        <DetailRow icon={<PinIcon size={16} />} label={t('Address')}>
          <DetailValue value={<span className="whitespace-pre-line">{contact.address}</span>} copy={contact.address} href={`https://www.openstreetmap.org/search?query=${encodeURIComponent(contact.address)}`} />
        </DetailRow>
      )}
      {website && (
        <DetailRow icon={<LinkIcon size={16} />} label={t('Website')}>
          <DetailValue value={contact.website} href={website} />
        </DetailRow>
      )}
      {contact.birthday && (
        <DetailRow icon={<CalendarIcon size={16} />} label={t('Birthday')}>
          <span>
            {birthdayText(contact.birthday)}
            {soon !== undefined && soon <= 30 && <span className="text-[13px] text-fg-3"> · {soon === 0 ? t('today') : soon === 1 ? t('tomorrow') : tn(soon, 'in {n} day', 'in {n} days')}</span>}
          </span>
        </DetailRow>
      )}
      {contact.notes && (
        <DetailRow icon={<NoteIcon size={16} />} label={t('Notes')}>
          <span className="break-words whitespace-pre-line text-fg-2">{contact.notes}</span>
        </DetailRow>
      )}
    </div>
  );
}

/** The latest mail from or to a person, newest first, to open with one click. */
function RecentMail({ address, onOpen }: { address: string; onOpen: (email: EmailSummary) => void }) {
  const found = useEmails('inbox', undefined, address).data?.pages[0]?.emails ?? [];
  const mine = found.filter((e) => [...e.from, ...e.to].some((a) => a.address.toLowerCase() === address.toLowerCase())).slice(0, 6);
  if (mine.length === 0) return null;
  return (
    <section aria-label={t('Recent mail')} className="flex flex-col gap-1 border-t border-line pt-5">
      <h4 className="pb-1 text-[13px] text-fg-3">{t('Recent mail')}</h4>
      {mine.map((email) => {
        const fromThem = email.from.some((a) => a.address.toLowerCase() === address.toLowerCase());
        return (
          <button key={email.id} type="button" onClick={() => onOpen(email)} className="-mx-2 flex items-center gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-hover">
            <span className="w-10 flex-none text-[11px] text-fg-3">{fromThem ? t('From') : t('To')}</span>
            <span className={'min-w-0 flex-1 truncate ' + (email.isUnread ? 'font-medium text-fg' : 'text-fg-2')}>{email.subject || t('(no subject)')}</span>
            <span className="flex-none text-xs text-fg-3">{shortTime(email.receivedAt)}</span>
          </button>
        );
      })}
    </section>
  );
}

/** A contact's further email addresses or phone numbers: a box for each, and a way to add another. */
const LABEL_TEXT: Record<string, string> = { home: t('Home'), work: t('Work'), mobile: t('Mobile'), other: t('Other') };
const labelText = (label: string) => LABEL_TEXT[label] ?? label;

/** What an address or number is: home, work, mobile (numbers only), other. A word from elsewhere is kept as it is. */
function LabelSelect({ value, phone, what, onChange }: { value: string; phone: boolean; what: string; onChange: (label: string) => void }) {
  const choices = phone ? ['mobile', 'home', 'work', 'other'] : ['home', 'work', 'other'];
  return (
    <select aria-label={t('What this {what} is', { what })} value={value} onChange={(e) => onChange(e.target.value)} className={input + ' w-[108px] flex-none'}>
      <option value="">{t('No label')}</option>
      {choices.map((choice) => (
        <option key={choice} value={choice}>
          {LABEL_TEXT[choice]}
        </option>
      ))}
      {value && !choices.includes(value) && <option value={value}>{value}</option>}
    </select>
  );
}

/** A label list with one entry set, as long as it needs to be. */
const withLabel = (labels: string[] | undefined, at: number, label: string) => {
  const next = [...(labels ?? [])];
  while (next.length <= at) next.push('');
  next[at] = label;
  return next;
};

function MoreValues({ label, type, placeholder, values, onChange, labels, onLabels }: {
  label: string;
  type: 'email' | 'tel';
  placeholder: string;
  values: string[];
  onChange: (next: string[]) => void;
  /** The labels of these values, in the same order. */
  labels: string[];
  onLabels: (next: string[]) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      {values.map((value, at) => (
        <div key={at} className="flex items-center gap-1.5">
          <input
            aria-label={t('Another {label}', { label })}
            type={type}
            value={value}
            onChange={(e) => onChange(values.map((v, i) => (i === at ? e.target.value : v)))}
            placeholder={placeholder}
            className={input + ' flex-1'}
          />
          <LabelSelect value={labels[at] ?? ''} phone={type === 'tel'} what={label} onChange={(next) => onLabels(withLabel(labels, at, next))} />
          <RowIconButton
            label={t('Remove this {label}', { label })}
            Icon={TrashIcon}
            onClick={() => {
              onChange(values.filter((_, i) => i !== at));
              onLabels(labels.filter((_, i) => i !== at));
            }}
          />
        </div>
      ))}
      {values.length < 10 && (
        <QuietButton onClick={() => onChange([...values, ''])} className="-ml-2.5 self-start">
          {t('Add another {label}', { label })}
        </QuietButton>
      )}
    </div>
  );
}

/** Where a new contact can be saved: `local` (Dakiya only), `s:<id>` (an address book kept in step), `b:<id>` (a shared book). */
interface Place {
  key: string;
  label: string;
  /** Short, for the sidebar: "Dakiya", an account's address, a book's name. */
  short: string;
  /** Said under it in the menu: where it is. */
  detail?: string;
}

/**
 * Where new contacts go, as a quiet line of the sidebar that opens a small menu of the places, the chosen one ticked.
 */
function PlacePicker({ places, value, busy, onChange }: { places: Place[]; value: string; busy: boolean; onChange: (key: string) => void }) {
  const { open, setOpen, anchor, panel, style } = usePopover<HTMLButtonElement>(260);
  const current = places.find((p) => p.key === value) ?? places[0]!;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('New contacts go in {short}', { short: current.short })}
        disabled={busy}
        onClick={() => setOpen(!open)}
        className="flex h-9 w-full flex-none items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] whitespace-nowrap text-fg-3 hover:bg-hover hover:text-fg disabled:opacity-50"
      >
        <PlusIcon size={16} className="flex-none" />
        <span className="min-w-0 flex-1 truncate">
          {t('New contacts go in')} <span className="text-fg-2">{current.short}</span>
        </span>
        <ChevronDownIcon size={13} className="flex-none" />
      </button>
      {open && (
        <div ref={panel} role="menu" aria-label={t('Where new contacts go')} style={style} className="fixed z-40 max-w-[calc(100vw-16px)] rounded-xl border border-line bg-panel p-1 text-[13px] text-fg shadow-menu">
          {places.map((place) => (
            <button
              key={place.key}
              type="button"
              role="menuitemradio"
              aria-checked={place.key === current.key}
              onClick={() => {
                setOpen(false);
                if (place.key !== current.key) onChange(place.key);
              }}
              className="flex min-h-8 w-full items-center gap-2.5 rounded-md px-2.5 py-1 text-left hover:bg-hover max-lg:min-h-10"
            >
              <span className="flex min-w-0 flex-1 flex-col leading-tight">
                <span className="truncate">{place.short}</span>
                {place.detail && <span className="truncate text-xs text-fg-3">{place.detail}</span>}
              </span>
              {place.key === current.key && <span className="text-fg-3">✓</span>}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

/** A place as the server takes it. */
const placeBody = (key: string): ContactPlace & { local?: boolean } =>
  key.startsWith('s:') ? { sourceId: key.slice(2) } : key.startsWith('b:') ? { bookId: key.slice(2) } : { local: true };
const placeKey = (place: ContactPlace | undefined) => (place?.sourceId ? `s:${place.sourceId}` : place?.bookId ? `b:${place.bookId}` : 'local');

function ContactForm({ contact, place, places, hidden, hiddenInBooks, onDone }: {
  contact?: Contact;
  /** For a new contact: where it is saved, to start with. */
  place?: string;
  /** For a new contact: everywhere it could be saved. */
  places?: Place[];
  /** Details the reader's role does not show for this contact. They are left off the form, and saving leaves them as they are. */
  hidden: ReadonlySet<ContactField>;
  /** For a new contact: what is not shown of contacts in shared books, should it be saved in one. */
  hiddenInBooks?: ReadonlySet<ContactField>;
  onDone: () => void;
}) {
  const { create, update } = useContactMutations();
  const [where, setWhere] = useState(place ?? 'local');
  const hiding = !contact && where.startsWith('b:') && hiddenInBooks ? hiddenInBooks : hidden;
  const [fields, setFields] = useState<ContactInput>(() => {
    if (!contact) return EMPTY;
    const { id: _id, photoUrl: _photoUrl, bookId: _bookId, sourceId: _sourceId, ...rest } = contact;
    return rest;
  });
  const set = (patch: Partial<ContactInput>) => setFields((current) => ({ ...current, ...patch }));
  // The picture on show: one just chosen, else the saved one unless it is being removed.
  const picture = fields.photo ?? (fields.photo === null ? undefined : contact?.photoUrl);
  const photoInput = useRef<HTMLInputElement>(null);
  // A picture just chosen, while the reader decides which part of it to keep.
  const [cropping, setCropping] = useState<File>();
  const saving = create.isPending || update.isPending;
  const error = create.error ?? update.error;

  function submit(event: FormEvent) {
    event.preventDefault();
    // Boxes left empty are not further addresses or numbers; each label stays with its own.
    const pairs = (values: string[], labels: string[] | undefined) => values.map((v, i) => ({ v: v.trim(), l: labels?.[i + 1] ?? '' })).filter((p) => p.v);
    const emails = pairs(fields.moreEmails, fields.emailLabels);
    const phones = pairs(fields.morePhones, fields.phoneLabels);
    const filled = {
      ...fields,
      moreEmails: emails.map((p) => p.v),
      morePhones: phones.map((p) => p.v),
      emailLabels: [fields.emailLabels?.[0] ?? '', ...emails.map((p) => p.l)],
      phoneLabels: [fields.phoneLabels?.[0] ?? '', ...phones.map((p) => p.l)],
    };
    if (contact) update.mutate({ id: contact.id, ...filled }, { onSuccess: onDone });
    else create.mutate({ ...filled, ...placeBody(where) }, { onSuccess: onDone });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2.5">
      {!contact && places && places.length > 1 && (
        <label className="flex items-center gap-2.5 pb-1 text-[13px] text-fg-2">
          {t('Save in')}
          <select value={where} onChange={(e) => setWhere(e.target.value)} className="h-9 min-w-0 flex-1 rounded-lg border border-line-strong bg-panel-2 px-2.5 text-fg outline-none focus:border-fg-3">
            {places.map((p) => (
              <option key={p.key} value={p.key}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="flex items-center gap-3 pb-1">
        <Avatar name={fields.name} address={fields.email} src={picture} size={56} />
        <div className={'flex-wrap items-center gap-1 ' + (hiding.has('photo') ? 'hidden' : 'flex')}>
          <QuietButton onClick={() => photoInput.current?.click()}>{picture ? t('Change picture') : t('Add a picture')}</QuietButton>
          {picture && <QuietButton onClick={() => set({ photo: null })}>{t('Remove')}</QuietButton>}
        </div>
        <input
          ref={photoInput}
          type="file"
          accept="image/*"
          className="hidden"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            setCropping(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      {cropping && (
        <PhotoCropper
          file={cropping}
          onDone={(photo) => {
            set({ photo });
            setCropping(undefined);
          }}
          onCancel={() => setCropping(undefined)}
        />
      )}
      <div className="flex flex-wrap gap-2.5">
        <input autoFocus aria-label={t('Name')} value={fields.name} onChange={(e) => set({ name: e.target.value })} placeholder={t('Name')} className={input + ' flex-[1_1_200px]'} />
        <span className="flex flex-[1_1_260px] gap-1.5">
          <input aria-label={t('Email address')} type="email" required value={fields.email} onChange={(e) => set({ email: e.target.value })} placeholder="name@example.com" className={input + ' min-w-0 flex-1'} />
          <LabelSelect value={fields.emailLabels?.[0] ?? ''} phone={false} what="email address" onChange={(label) => set({ emailLabels: withLabel(fields.emailLabels, 0, label) })} />
        </span>
      </div>
      <div className="flex flex-wrap gap-2.5">
        {!hiding.has('phone') && (
          <span className="flex flex-[1_1_260px] gap-1.5">
            <input aria-label={t('Phone')} value={fields.phone} onChange={(e) => set({ phone: e.target.value })} placeholder={t('Phone')} className={input + ' min-w-0 flex-1'} />
            <LabelSelect value={fields.phoneLabels?.[0] ?? ''} phone what="phone number" onChange={(label) => set({ phoneLabels: withLabel(fields.phoneLabels, 0, label) })} />
          </span>
        )}
        {!hiding.has('company') && <input aria-label={t('Company')} value={fields.company} onChange={(e) => set({ company: e.target.value })} placeholder={t('Company')} className={input + ' flex-[1_1_200px]'} />}
      </div>
      <MoreValues
        label={t('email address')}
        type="email"
        placeholder="another@example.com"
        values={fields.moreEmails}
        onChange={(moreEmails) => set({ moreEmails })}
        labels={(fields.emailLabels ?? []).slice(1)}
        onLabels={(more) => set({ emailLabels: [fields.emailLabels?.[0] ?? '', ...more] })}
      />
      {!hiding.has('phone') && (
        <MoreValues
          label={t('phone number')}
          type="tel"
          placeholder={t('Another phone')}
          values={fields.morePhones}
          onChange={(morePhones) => set({ morePhones })}
          labels={(fields.phoneLabels ?? []).slice(1)}
          onLabels={(more) => set({ phoneLabels: [fields.phoneLabels?.[0] ?? '', ...more] })}
        />
      )}
      <div className="flex flex-wrap gap-2.5">
        {!hiding.has('jobTitle') && <input aria-label={t('Job title')} value={fields.jobTitle} onChange={(e) => set({ jobTitle: e.target.value })} placeholder={t('Job title')} className={input + ' flex-[1_1_200px]'} />}
        {!hiding.has('website') && <input aria-label={t('Website')} value={fields.website} onChange={(e) => set({ website: e.target.value })} placeholder={t('Website')} className={input + ' flex-[1_1_200px]'} />}
      </div>
      <div className="flex flex-wrap gap-2.5">
        {!hiding.has('address') && <input aria-label={t('Address')} value={fields.address} onChange={(e) => set({ address: e.target.value })} placeholder={t('Address')} className={input + ' flex-[2_1_260px]'} />}
        {!hiding.has('birthday') && (
          <label className="flex flex-[1_1_170px] items-center gap-2 text-[13px] text-fg-3">
            <span className="flex-none">{t('Birthday')}</span>
            <input type="date" value={fields.birthday} onChange={(e) => set({ birthday: e.target.value })} className={input + ' flex-1'} />
          </label>
        )}
      </div>
      {!hiding.has('notes') && <textarea aria-label={t('Notes')} rows={2} value={fields.notes} onChange={(e) => set({ notes: e.target.value })} placeholder={t('Notes')} className={input + ' h-auto resize-y py-2'} />}
      {error && <ErrorNote>{error.message}</ErrorNote>}
      <div className="flex items-center gap-2">
        <PrimaryButton type="submit" disabled={saving || !fields.email.trim()} className="h-9 rounded-[9px] px-4">
          {saving ? t('Saving') : contact ? t('Save changes') : t('Add contact')}
        </PrimaryButton>
        <GhostButton type="button" onClick={onDone} className="h-9 rounded-[9px] px-3">
          {t('Cancel')}
        </GhostButton>
      </div>
    </form>
  );
}

interface Props {
  /** The user's role lets them look but not change. */
  readOnly: boolean;
  /** What the reader's role allows: which details of shared contacts they see, and whether they may export. */
  permissions: Permissions;
  /** An address to open at: the list starts out narrowed to that person, in the book they are in. */
  startAt?: string | undefined;
  onClose: () => void;
  /** Starts a new message to an address. Absent when there is no account to send from. */
  onWrite: ((address: string) => void) | undefined;
  /** Opens a message in the mail. */
  onOpenMessage?: (email: EmailSummary) => void;
}

/** The address book, as a page of its own. */
export function ContactsDialog({ readOnly, permissions, startAt, onClose, onWrite, onOpenMessage }: Props) {
  const hiddenInBooks = useMemo(() => hiddenContactFields(permissions), [permissions]);
  const mayExport = allows(permissions, 'contacts_export', 'view');
  // Connecting address books elsewhere is allowed apart from changing contacts.
  const mayConnect = allows(permissions, 'contact_accounts', 'edit');
  // Escape goes back to the mail, unless it is being used to leave a field or a window on top.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLElement && event.target.matches('input, textarea, select');
      if (event.key === 'Escape' && !typing && !document.querySelector('dialog[open]')) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const query = useContacts();
  const { remove, importFile } = useContactMutations();
  const [search, setSearch] = useState(startAt ?? '');
  // 'new' while adding, a contact id while editing one.
  const [editing, setEditing] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  // The contact chosen from the list.
  const [opened, setOpened] = useState<string>();
  const [imported, setImported] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);

  // Which address book is on show: the user's own (''), or one of the shared ones given to them.
  const books = useAddressBooks().data ?? [];
  const [shown, setShown] = useState('');
  // Opened at someone who is only in a shared book: show that book, once the contacts have loaded.
  const located = useRef(false);
  useEffect(() => {
    if (located.current || !startAt || !query.data) return;
    located.current = true;
    const matches = query.data.filter((c) => contactAddresses(c).includes(startAt.toLowerCase()));
    if (matches.length > 0 && !matches.some((c) => !c.bookId)) setShown(matches[0]!.bookId ?? '');
  }, [startAt, query.data]);
  const book = books.find((b) => b.id === shown);
  // Every contact the user can see at once, from all their address books.
  const everything = shown === '*';
  // Within the user's own contacts: only those kept in step with one address book elsewhere.
  const contactSourcesData = useContactSources().data;
  const sources = contactSourcesData?.sources ?? [];
  const [sourceId, setSourceId] = useState<string>();
  const source = book ? undefined : sources.find((s) => s.id === sourceId);
  // Coming back from signing in with Google opens the address books to say how it went.
  const [syncing, setSyncing] = useState<{ google?: string } | undefined>(() => {
    const google = new URLSearchParams(location.search).get('google');
    return google ? { google } : undefined;
  });
  useEffect(() => {
    if (new URLSearchParams(location.search).has('google')) history.replaceState(history.state, '', '/contacts');
  }, []);
  // A shared book the user was only given sight of cannot be changed, whatever their role allows of their own.
  const locked = readOnly || (book !== undefined && book.access === 'view');

  // A contact group on show instead of an address book: its people, from whichever books they are in.
  const groups = useContactGroups().data ?? [];
  const groupMutations = useContactGroupMutations();
  const [groupId, setGroupId] = useState<string>();
  const group = groups.find((g) => g.id === groupId);
  const [naming, setNaming] = useState<{ id?: string; name: string }>();
  const [deletingGroup, setDeletingGroup] = useState(false);

  const needle = search.trim().toLowerCase();
  const all = group
    ? (query.data ?? []).filter((c) => group.contactIds.includes(c.id))
    : everything
      ? (query.data ?? [])
      : (query.data ?? []).filter((c) => (c.bookId ?? '') === (book?.id ?? '') && (!source || c.sourceId === source.id));

  // Where a new contact can go, and where it goes unless another is chosen.
  const contactDefault = useContactDefault();
  const places: Place[] = [
    { key: 'local', label: t('My contacts, in Dakiya only'), short: t('Dakiya'), detail: t('Kept in Dakiya only') },
    ...sources.map((s) => ({ key: `s:${s.id}`, label: `${s.name} (${s.account})`, short: s.account || s.name, detail: s.name })),
    ...books.filter((b) => b.access === 'edit').map((b) => ({ key: `b:${b.id}`, label: b.name, short: b.name, detail: t('Shared address book') })),
  ];
  const defaultKey = places.some((p) => p.key === placeKey(contactDefault.query.data)) ? placeKey(contactDefault.query.data) : 'local';
  const newPlace = book ? `b:${book.id}` : source ? `s:${source.id}` : defaultKey;
  const contacts = needle ? all.filter((c) => [c.name, c.email, c.company, c.jobTitle, c.phone, ...c.moreEmails, ...c.morePhones].some((v) => v.toLowerCase().includes(needle))) : all;

  async function readFile(file: File | undefined) {
    if (!file) return;
    setImported(undefined);
    importFile.mutate({ vcard: await file.text(), ...(book ? { bookId: book.id } : {}) }, {
      onSuccess: ({ added, skipped }) =>
        setImported(
          added + skipped === 0
            ? t('No contacts with an email address were found in that file.')
            : `${tn(added, '{n} contact added', '{n} contacts added')}${skipped ? t(', {skipped} already in your contacts', { skipped }) : ''}.`,
        ),
    });
  }

  // The person on show beside the list. On a wide screen the first of the list stands in until one is chosen.
  const chosen = contacts.find((c) => c.id === opened);
  const shownContact = chosen ?? contacts[0];
  // On a narrow screen the list and the person take turns; this says whose turn it is.
  const reading = chosen !== undefined || editing !== undefined;
  const bookChoices = [
    ...(books.length > 0 || sources.length > 0 ? [{ id: '*', name: t('All contacts'), access: 'view' as const }] : []),
    { id: '', name: t('My contacts'), access: 'edit' as const },
    ...books,
  ];
  const countIn = (id: string) => (id === '*' ? (query.data ?? []).length : (query.data ?? []).filter((c) => (c.bookId ?? '') === id).length);
  function showBook(id: string, keptWith?: string) {
    setGroupId(undefined);
    setShown(id);
    setSourceId(keptWith);
    setEditing(undefined);
    setOpened(undefined);
    setRemoving(undefined);
  }
  // The header's switcher: one's own contacts, each address book kept in step, each shared book.
  const switchable: ScopeOption[] = [
    { key: '', label: t('My contacts'), detail: t('In Dakiya') },
    ...sources.map((s) => ({ key: `s:${s.id}`, label: s.account || s.name, detail: s.name })),
    ...books.map((b) => ({ key: `b:${b.id}`, label: b.name, detail: b.access === 'view' ? t('Shared, view only') : t('Shared') })),
  ];
  // Which address book a contact is in, said under their name.
  const whereKept = (contact: Contact) => {
    if (contact.bookId) return t('In {book}', { book: books.find((b) => b.id === contact.bookId)?.name ?? t('a shared address book') });
    const keptWith = sources.find((s) => s.id === contact.sourceId);
    return keptWith ? t('In {name} · {account}', { name: keptWith.name, account: keptWith.account }) : t('In Dakiya');
  };
  const nameOf = (contact: Contact) => contact.name || contact.email || contact.phone || t('No name');
  const edited = all.find((c) => c.id === editing);

  return (
    // A page of its own, over the mail. Marked as a dialog so the mail shortcuts underneath stay quiet while it is open.
    <div role="dialog" aria-labelledby="contacts-title" className="fixed inset-0 z-30 flex bg-bg pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] text-fg max-lg:flex-col">
      {/* Beside the list on a wide screen; a strip above it on a narrow one. */}
      <aside className="flex flex-none gap-5 p-4 max-lg:flex-wrap max-lg:items-center max-lg:gap-2 max-lg:pb-2 lg:w-[272px] lg:flex-col lg:overflow-y-auto">
        <button type="button" onClick={onClose} className="flex h-10 flex-none items-center gap-2.5 rounded-lg px-2 text-fg-2 hover:bg-hover hover:text-fg">
          <BackIcon size={17} />
          {t('Back to mail')}
        </button>
        {!locked && (
          <PrimaryButton
            type="button"
            onClick={() => {
              setEditing('new');
              setRemoving(undefined);
            }}
            className="flex h-11 flex-none items-center justify-center gap-2 rounded-xl max-lg:order-last max-lg:ml-auto max-lg:h-10"
          >
            <PlusIcon size={16} strokeWidth={2} />
            {t('New contact')}
          </PrimaryButton>
        )}

        <nav aria-label={t('Address books')} className="flex min-w-0 gap-px max-lg:flex-1 max-lg:overflow-x-auto lg:flex-col">
          <div className="flex items-center pb-2 pl-2 max-lg:hidden">
            <h2 id="contacts-title" className="min-w-0 flex-1 text-[13px] text-fg-3">
              {t('Contacts')}
            </h2>
            {!readOnly && mayConnect && (
              <button
                type="button"
                aria-label={t('Contact accounts')}
                title={t('Keep the contacts of a Google, iCloud, Yahoo or mail server account in step')}
                onClick={() => setSyncing({})}
                className="flex size-7 items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg"
              >
                <SettingsIcon size={15} />
              </button>
            )}
          </div>
          {bookChoices.map((option) => {
            const active = !group && option.id === (book?.id ?? '') && !source;
            return (
              <Fragment key={option.id}>
              <button
                key={option.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => showBook(option.id)}
                className={'flex h-9 flex-none items-center gap-2.5 rounded-lg px-2.5 text-left whitespace-nowrap ' + (active ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
              >
                <ContactsIcon size={16} />
                <span className="min-w-0 flex-1 truncate">{option.name}</span>
                {option.id !== '' && option.id !== '*' && option.access === 'view' && <span className="flex-none text-[11px] font-normal text-fg-3 max-lg:hidden">{t('view only')}</span>}
                <span className="flex-none text-xs font-normal text-fg-3">{countIn(option.id)}</span>
              </button>
              {/* Under the user's own contacts, those kept in step with each address book elsewhere. */}
              {option.id === '' &&
                sources.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    aria-current={!group && source?.id === s.id ? 'page' : undefined}
                    onClick={() => showBook('', s.id)}
                    title={s.lastError ? t('Last sync failed: {lastError}', { lastError: serverText(s.lastError) }) : t('Kept in step with {name} ({account})', { name: s.name, account: s.account })}
                    className={'flex h-9 flex-none items-center gap-2.5 rounded-lg pr-2.5 pl-[38px] text-left whitespace-nowrap ' + (!group && source?.id === s.id ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
                  >
                    <span className="min-w-0 flex-1 truncate">{s.name}</span>
                    {s.lastError && <span className="flex-none text-[11px] font-normal text-fg-2">{t('not syncing')}</span>}
                    <span className="flex-none text-xs font-normal text-fg-3">{s.contacts}</span>
                  </button>
                ))}
              </Fragment>
            );
          })}
          {!readOnly && mayConnect && (
            <button
              type="button"
              onClick={() => setSyncing({})}
              title={t('Keep the contacts of a Google, iCloud, Yahoo or mail server account in step')}
              className="flex h-9 flex-none items-center gap-2.5 rounded-lg px-2.5 text-left whitespace-nowrap text-fg-2 hover:bg-hover hover:text-fg"
            >
              <SettingsIcon size={16} />
              <span className="min-w-0 flex-1 truncate">{t('Contact accounts')}</span>
              {sources.some((s) => s.lastError) ? (
                <span className="flex-none text-[11px] text-fg-2">{t('not syncing')}</span>
              ) : (contactSourcesData?.awaitingPermission.length ?? 0) > 0 ? (
                <span className="flex-none text-[11px] text-fg-2">{t('{length} to allow', { length: contactSourcesData!.awaitingPermission.length })}</span>
              ) : (
                sources.length > 0 && <span className="flex-none text-xs text-fg-3">{sources.length}</span>
              )}
            </button>
          )}
          {!readOnly && places.length > 1 && (
            <div className="max-lg:hidden">
              <PlacePicker
                places={places}
                value={defaultKey}
                busy={contactDefault.choose.isPending}
                onChange={(key) => {
                  const { local: _local, ...place } = placeBody(key);
                  contactDefault.choose.mutate(place);
                }}
              />
            </div>
          )}
        </nav>

        {/* The user's own groups of contacts, to see together and to write to at once. */}
        <nav aria-label={t('Groups')} className="flex min-w-0 gap-px max-lg:flex-1 max-lg:overflow-x-auto lg:flex-col">
          <div className="flex items-center px-2 pb-2 max-lg:hidden">
            <h2 className="flex-1 text-[13px] text-fg-3">{t('Groups')}</h2>
            <button type="button" aria-label={t('New group')} title={t('New group')} onClick={() => setNaming({ name: '' })} className="flex size-7 items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg">
              <PlusIcon size={15} strokeWidth={1.8} />
            </button>
          </div>
          {naming && naming.id === undefined && (
            <form
              className="flex gap-1.5 px-1 pb-1"
              onSubmit={(e) => {
                e.preventDefault();
                groupMutations.create.mutate({ name: naming.name.trim() }, { onSuccess: () => setNaming(undefined) });
              }}
            >
              <input autoFocus aria-label={t('Group name')} value={naming.name} maxLength={80} onChange={(e) => setNaming({ name: e.target.value })} placeholder={t('Family, Book club…')} className={input + ' h-9 min-w-0 flex-1'} />
              <QuietButton type="submit" disabled={!naming.name.trim() || groupMutations.create.isPending}>
                {t('Add')}
              </QuietButton>
            </form>
          )}
          {groupMutations.create.error && <span role="alert" className="px-2.5 text-[13px] text-fg-2">{groupMutations.create.error.message}</span>}
          {groups.map((g) => (
            <button
              key={g.id}
              type="button"
              aria-current={g.id === group?.id ? 'page' : undefined}
              onClick={() => {
                setGroupId(g.id);
                setEditing(undefined);
                setOpened(undefined);
                setDeletingGroup(false);
              }}
              className={'flex h-9 flex-none items-center gap-2.5 rounded-lg px-2.5 text-left whitespace-nowrap ' + (g.id === group?.id ? 'bg-selected font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
            >
              <span className="min-w-0 flex-1 truncate">{g.name}</span>
              <span className="flex-none text-xs font-normal text-fg-3">{g.contactIds.length}</span>
            </button>
          ))}
          {groups.length === 0 && !naming && <p className="px-2.5 text-[13px] text-fg-3 max-lg:hidden">{t('None yet. A group lets you write to several people at once.')}</p>}
        </nav>

        <div className={'mt-auto flex-col gap-px text-[13px] max-lg:hidden ' + (locked ? 'hidden' : 'flex')}>
          <QuietButton onClick={() => fileInput.current?.click()} disabled={importFile.isPending} className="text-left">
            {importFile.isPending ? t('Importing') : t('Import a vCard file')}
          </QuietButton>
          {mayExport && (
            <a href={withAs(book ? `/api/contacts/export?bookId=${book.id}` : '/api/contacts/export')} download className="flex h-8 items-center rounded-lg px-2.5 text-fg-2 hover:bg-hover hover:text-fg">
              {book ? t('Export this address book') : t('Export my contacts')}
            </a>
          )}
          <input
            ref={fileInput}
            type="file"
            accept=".vcf,text/vcard,text/x-vcard"
            className="hidden"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              void readFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          {imported && <span role="status" className="px-2.5 pt-1 text-fg-3">{imported}</span>}
          {importFile.error && <span role="alert" className="px-2.5 pt-1 text-fg-2">{importFile.error.message}</span>}
        </div>
      </aside>

      <main className="flex min-h-0 min-w-0 flex-1 p-2 max-lg:pt-0 lg:pl-0">
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-[14px] border border-line bg-panel">
          {/* The list of people. */}
          <section aria-label={t('People')} className={'min-h-0 flex-col md:flex md:w-[min(400px,40%)] md:flex-none md:border-r md:border-line ' + (reading ? 'max-md:hidden' : 'flex max-md:flex-1')}>
            {/* A group's own bar: write to everyone in it, rename it, or delete it (its people stay). */}
            {group && (
              <div className="flex flex-none flex-wrap items-center gap-1.5 border-b border-line px-3 py-2">
                {naming?.id === group.id ? (
                  <form
                    className="flex min-w-0 flex-1 gap-1.5"
                    onSubmit={(e) => {
                      e.preventDefault();
                      groupMutations.update.mutate({ id: group.id, name: naming.name.trim() }, { onSuccess: () => setNaming(undefined) });
                    }}
                  >
                    <input autoFocus aria-label={t('Group name')} value={naming.name} maxLength={80} onChange={(e) => setNaming({ id: group.id, name: e.target.value })} className={input + ' h-9 min-w-0 flex-1'} />
                    <QuietButton type="submit" disabled={!naming.name.trim()}>
                      {t('Save')}
                    </QuietButton>
                  </form>
                ) : (
                  <span className="min-w-0 flex-1 truncate font-medium">{group.name}</span>
                )}
                {onWrite && all.length > 0 && (
                  <QuietButton
                    onClick={() => {
                      onClose();
                      onWrite(all.map((c) => c.email).join(', '));
                    }}
                  >
                    {t('Write to group')}
                  </QuietButton>
                )}
                {naming?.id !== group.id && <QuietButton onClick={() => setNaming({ id: group.id, name: group.name })}>{t('Rename')}</QuietButton>}
                {deletingGroup ? (
                  <Confirm
                    question={t('Delete this group? Its people stay.')}
                    yes={t('Delete')}
                    busy={groupMutations.remove.isPending}
                    onYes={() => groupMutations.remove.mutate(group.id, { onSuccess: () => (setGroupId(undefined), setDeletingGroup(false)) })}
                    onNo={() => setDeletingGroup(false)}
                  />
                ) : (
                  <QuietButton onClick={() => setDeletingGroup(true)}>{t('Delete')}</QuietButton>
                )}
                {(groupMutations.update.error ?? groupMutations.remove.error) && (
                  <span role="alert" className="basis-full text-[13px] text-fg-2">
                    {(groupMutations.update.error ?? groupMutations.remove.error)!.message}
                  </span>
                )}
              </div>
            )}
            <div className="flex flex-none items-center gap-2 border-b border-line p-3">
              {!group && switchable.length > 1 && (
                <ScopeSwitcher
                  label={t('Which address book to show')}
                  all={t('All contacts')}
                  options={switchable}
                  value={everything ? 'all' : book ? `b:${book.id}` : source ? `s:${source.id}` : ''}
                  onChange={(key) => (key === 'all' ? showBook('*') : key.startsWith('b:') ? showBook(key.slice(2)) : key.startsWith('s:') ? showBook('', key.slice(2)) : showBook(''))}
                  {...(readOnly || !mayConnect ? {} : { more: { label: t('Contact accounts…'), onPick: () => setSyncing({}) } })}
                />
              )}
              <input type="search" aria-label={t('Search contacts')} value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('Search by name, address, company or job')} className={input + ' flex-1 bg-transparent'} />
            </div>
            <div className="relative flex min-h-0 flex-1 flex-col gap-px overflow-y-auto p-1.5">
              {contacts.length === 0 && !query.isPending && (
                <p className="px-2.5 py-3 text-[13px] text-fg-3">
                  {needle
                    ? t('Nobody matches that search.')
                    : group
                      ? t('Nobody in this group yet. Open a contact and tick the group to add them.')
                      : book
                        ? t('Nothing in this address book yet.')
                        : t('No contacts yet. Add one, or import a file from another address book.')}
                </p>
              )}
              {contacts.map((contact, index) => {
                const active = editing === undefined ? contact.id === shownContact?.id : contact.id === editing;
                // A letter above the first person of each, so a long list can be scanned.
                const letterOf = (c: Contact) => {
                  const first = nameOf(c).trim().charAt(0).toLocaleUpperCase();
                  return /\p{L}/u.test(first) ? first : '#';
                };
                const letter = letterOf(contact);
                const heading = !group && (index === 0 || letterOf(contacts[index - 1]!) !== letter);
                return (
                  <Fragment key={contact.id}>
                  {heading && <div aria-hidden="true" className="sticky top-0 z-[1] bg-panel px-2.5 pt-3 pb-1 text-xs font-medium text-fg-3">{letter}</div>}
                  <button
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => {
                      setOpened(contact.id);
                      setEditing(undefined);
                      setRemoving(undefined);
                    }}
                    className={'flex flex-none items-center gap-3 rounded-lg px-2.5 py-2 text-left ' + (active ? 'md:bg-selected' : 'hover:bg-hover')}
                  >
                    <Avatar name={contact.name} address={contact.email} src={contact.photoUrl} size={36} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium">{nameOf(contact)}</span>
                      {/* On the chosen row's tint the faintest grey is too faint to read, so a step darker there. */}
                      <span className={'truncate text-[13px] ' + (active ? 'text-fg-3 md:text-fg-2' : 'text-fg-3')}>
                        {contact.name ? [contact.jobTitle && contact.company ? `${contact.jobTitle}, ${contact.company}` : contact.company || contact.jobTitle, contact.email || contact.phone].filter(Boolean).join(' · ') : contact.company}
                      </span>
                    </span>
                  </button>
                  </Fragment>
                );
              })}
            </div>
            <div className="flex-none border-t border-line px-4 py-2 text-xs text-fg-3">
              {needle ? tn(all.length, '{shown} of {n} person', '{shown} of {n} people', { shown: contacts.length }) : tn(all.length, '{n} person', '{n} people')}
            </div>
          </section>

          {/* The person chosen, or the form for a new or changed one. */}
          <section aria-label={t('Contact')} className={'min-h-0 min-w-0 flex-1 flex-col overflow-y-auto md:flex ' + (reading ? 'flex' : 'max-md:hidden')}>
            <button
              type="button"
              onClick={() => {
                setOpened(undefined);
                setEditing(undefined);
              }}
              className="m-2 flex h-10 flex-none items-center gap-2.5 self-start rounded-lg px-2 text-fg-2 hover:bg-hover hover:text-fg md:hidden"
            >
              <BackIcon size={17} />
              {t('All contacts')}
            </button>
            {editing !== undefined ? (
              <div className="flex w-full max-w-[720px] flex-col gap-4 p-8 max-md:p-4">
                <h3 className="text-[20px] leading-tight font-semibold tracking-[-0.03em]">{editing === 'new' ? book ? t('New contact in {name}', { name: book.name }) : t('New contact') : t('Edit contact')}</h3>
                {editing === 'new' ? (
                  <ContactForm key="new" place={newPlace} places={places} hidden={NOTHING_HIDDEN} hiddenInBooks={hiddenInBooks} onDone={() => setEditing(undefined)} />
                ) : (
                  edited && <ContactForm key={edited.id} contact={edited} hidden={edited.bookId ? hiddenInBooks : NOTHING_HIDDEN} onDone={() => setEditing(undefined)} />
                )}
              </div>
            ) : shownContact ? (
              <div className="flex w-full max-w-[720px] flex-col gap-7 p-8 max-md:p-4">
                <div className="flex flex-wrap items-center gap-5">
                  <Avatar name={shownContact.name} address={shownContact.email} src={shownContact.photoUrl} size={88} />
                  <div className="flex min-w-0 flex-[1_1_220px] flex-col gap-1">
                    <h3 className="text-[26px] leading-tight font-semibold tracking-[-0.03em] break-words">{nameOf(shownContact)}</h3>
                    {(shownContact.jobTitle || shownContact.company) && <span className="text-fg-2">{[shownContact.jobTitle, shownContact.company].filter(Boolean).join(' · ')}</span>}
                    <span className="text-[13px] text-fg-3">{whereKept(shownContact)}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {onWrite && shownContact.email && (
                    <PrimaryButton
                      type="button"
                      onClick={() => {
                        // The message is written in the mail, so leave for it first.
                        onClose();
                        onWrite(shownContact.email);
                      }}
                      className="h-9 gap-2 rounded-full px-4"
                    >
                      <MailIcon size={16} />
                      {t('Send mail')}
                    </PrimaryButton>
                  )}
                  {shownContact.phone && (
                    <a href={`tel:${shownContact.phone.replace(/[^+\d]/g, '')}`} className="inline-flex h-9 items-center gap-2 rounded-full border border-line-strong px-4 text-fg-2 hover:bg-hover hover:text-fg">
                      <PhoneIcon size={15} />
                      {t('Call')}
                    </a>
                  )}
                  {!locked && (
                    <GhostButton type="button" onClick={() => setEditing(shownContact.id)} className="h-9 gap-2 rounded-full border border-line-strong px-4">
                      <PencilIcon size={15} />
                      {t('Edit')}
                    </GhostButton>
                  )}
                  <span className="flex-1" />
                  {!locked &&
                    (removing === shownContact.id ? (
                      <Confirm
                        question={t('Delete this contact?')}
                        yes={t('Delete')}
                        busy={remove.isPending}
                        onYes={() =>
                          remove.mutate(shownContact.id, {
                            onSettled: () => {
                              setRemoving(undefined);
                              setOpened(undefined);
                            },
                          })
                        }
                        onNo={() => setRemoving(undefined)}
                      />
                    ) : (
                      <button
                        type="button"
                        aria-label={t('Delete contact')}
                        title={t('Delete contact')}
                        onClick={() => setRemoving(shownContact.id)}
                        className="flex size-9 items-center justify-center rounded-full text-fg-3 hover:bg-hover hover:text-fg"
                      >
                        <TrashIcon size={16} />
                      </button>
                    ))}
                </div>
                {remove.error && <ErrorNote>{remove.error.message}</ErrorNote>}

                <ContactDetails
                  contact={shownContact}
                  onWrite={
                    onWrite &&
                    ((address) => {
                      onClose();
                      onWrite(address);
                    })
                  }
                />
                {/* Someone known only by their address: a nudge to fill them in, instead of empty space. */}
                {!locked && !shownContact.phone && !shownContact.company && !shownContact.jobTitle && !shownContact.address && !shownContact.birthday && !shownContact.notes && (
                  <button type="button" onClick={() => setEditing(shownContact.id)} className="-mt-3 self-start rounded-md px-1.5 py-1 pl-9 text-[13px] text-fg-3 hover:text-fg">
                    {t('Add a phone, company, birthday…')}
                  </button>
                )}
                {onOpenMessage && shownContact.email && <RecentMail key={shownContact.id} address={shownContact.email} onOpen={onOpenMessage} />}

                {/* Which of the user's groups this person is in. */}
                {groups.length > 0 && (
                  <fieldset className="flex flex-col gap-1.5 border-t border-line pt-5">
                    <legend className="pb-1.5 text-[13px] text-fg-3">{t('Groups')}</legend>
                    <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                      {groups.map((g) => {
                        const inIt = g.contactIds.includes(shownContact.id);
                        return (
                          <label key={g.id} className="flex cursor-pointer items-center gap-2 text-fg-2">
                            <input
                              type="checkbox"
                              checked={inIt}
                              disabled={groupMutations.update.isPending}
                              onChange={() =>
                                groupMutations.update.mutate({ id: g.id, contactIds: inIt ? g.contactIds.filter((id) => id !== shownContact.id) : [...g.contactIds, shownContact.id] })
                              }
                              className="size-4 flex-none accent-accent"
                            />
                            {g.name}
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                )}
              </div>
            ) : (
              <p className="m-auto px-6 text-center text-[13px] text-fg-3">{query.isPending ? t('Loading contacts') : t('Nobody to show here yet.')}</p>
            )}
          </section>
        </div>
      </main>
      {syncing && <ContactSources googleOutcome={syncing.google} onClose={() => setSyncing(undefined)} />}
    </div>
  );
}
