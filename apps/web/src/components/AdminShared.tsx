import { allows, type AccessLevel, type Attribution, type Group, type OrgAddressBook, type OrgCalendar, type OrgMailbox, type User } from '@dakiya/shared';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useAdminMutations, useAdminSettings, useAdminUsers, useGroups, useOrgAddressBooks, useOrgCalendars, useOrgMailboxes } from '../lib/api';
import { dayAndTime } from '../lib/format';
import { t, tn } from '../lib/i18n';
import { colourName } from '../lib/colours';
import { AccountEditForm } from './AccountEdit';
import { AddAccountDialog } from './AddAccountDialog';
import { SidePanel, StateDot } from './AdminOverview';
import { SearchIcon } from './icons';
import { Badge, Card, CardRow, Confirm, GroupHeading, QuietButton } from './settings-ui';
import { ErrorNote, PrimaryButton } from './ui';

/*
 * Administration's shared things (groups, mailboxes, calendars and address books), each page the same way: a table
 * searched and narrowed, one row opening in a panel beside it with all that may be done to it, and a new one made
 * from a panel of its own, which then opens it.
 */

const input = 'h-9 min-w-0 rounded-[9px] border border-line-strong bg-panel-2 px-2.5 text-[13px] text-fg outline-none focus:border-fg-3';
export const filter = 'h-[34px] rounded-[9px] border border-line-strong bg-panel px-2 text-[13px] text-fg-2 outline-none focus:border-fg-3';
export const cell = 'px-3 py-2.5';
const action = 'flex h-9 w-full items-center rounded-[9px] border border-line-strong px-3 text-left text-[13px] hover:bg-hover disabled:opacity-50';

export const LEVELS: { level: AccessLevel; label: string; means: string }[] = [
  { level: 'read', label: t('Read'), means: t('Read the mail.') },
  { level: 'send', label: t('Read and send'), means: t('Also send from it, and archive, delete, move and flag.') },
  { level: 'full', label: t('Manage'), means: t('Also manage its rules, automatic reply, folders, sending addresses and signatures.') },
];
const BOOK_LEVELS: { level: 'view' | 'edit'; label: string }[] = [
  { level: 'view', label: t('See contacts') },
  { level: 'edit', label: t('See and change contacts') },
];
const CALENDAR_LEVELS: { level: 'view' | 'edit'; label: string }[] = [
  { level: 'view', label: t('See events') },
  { level: 'edit', label: t('See and change events') },
];
const SWATCHES = ['#8f8df5', '#4f9cf0', '#3fb5a3', '#5fb760', '#e0a040', '#e8825a', '#e2637f', '#b47ad8'];

/** "2 groups, 3 people", or nobody. */
function holders(groups: number, people: number) {
  if (!groups && !people) return t('Nobody');
  return [groups ? tn(groups, '{n} group', '{n} groups') : '', people ? tn(people, '{n} person', '{n} people') : ''].filter(Boolean).join(', ');
}

/** The search box and narrowing choices above a table, and what may be made at its end. */
export function Toolbar({ label, placeholder, text, onText, children, make }: { label: string; placeholder: string; text: string; onText: (text: string) => void; children?: ReactNode; make?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex h-[34px] max-w-[340px] min-w-0 flex-[1_1_220px] items-center gap-2 rounded-[9px] border border-line-strong px-2.5 text-fg-3 focus-within:border-fg-3">
        <SearchIcon size={15} strokeWidth={1.8} className="flex-none" />
        <input type="search" aria-label={label} placeholder={placeholder} value={text} onChange={(e) => onText(e.target.value)} className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-fg-3" />
      </label>
      {children}
      <span className="flex-1" />
      {make}
    </div>
  );
}

export function MakeButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <PrimaryButton type="button" onClick={onClick} className="h-[34px] rounded-[9px] px-3.5">
      {children}
    </PrimaryButton>
  );
}

/** Left out on a phone: a column of `lesser` and its cells, so what matters fits. */
export const narrow = ' max-sm:hidden';

/** A table of things, one row each; its first cell opens the thing. Columns named in `lesser` are left out on a phone. */
export function Table({ caption, heads, lesser = [], children, empty }: { caption: string; heads: string[]; lesser?: string[]; children: ReactNode; empty?: string | false }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-line">
      <table className="w-full border-collapse text-[13px]">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="bg-panel-2 text-left text-[12px] text-fg-3">
            {heads.map((head) => (
              <th key={head} scope="col" className={cell + ' font-normal' + (lesser.includes(head) ? narrow : '')}>
                {head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {children}
          {empty && (
            <tr>
              <td colSpan={heads.length} className="px-4 py-6 text-center text-fg-3">
                {empty}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

export const rowClass = (open: boolean) => 'border-t border-line ' + (open ? 'bg-selected' : 'hover:bg-hover');
// Grey on the chosen row's shade is too faint in the light theme: one step darker there.
export const dimOn = (open: boolean) => (open ? 'text-fg-2' : 'text-fg-3');

export function OpenButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="flex min-w-0 items-center gap-2.5 text-left font-medium">
      {children}
    </button>
  );
}

/** How many there are (said by the caller, so its words are found for translating), and how many are shown. */
export function Counted({ total, all, shown }: { total: string; all: number; shown: number }) {
  return <p className="text-[13px] text-fg-3">{total + (shown !== all ? ' · ' + tn(shown, '{n} shown', '{n} shown') : '')}</p>;
}

/** A name changed in place, kept when one leaves the box or presses Enter. */
function NameField({ label, value, disabled, onSave }: { label: string; value: string; disabled: boolean; onSave: (name: string) => void }) {
  const [name, setName] = useState(value);
  useEffect(() => setName(value), [value]);
  const save = () => {
    const trimmed = name.trim();
    if (trimmed && trimmed !== value) onSave(trimmed);
    else setName(value);
  };
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-[13px] text-fg-2">{label}</span>
      <input value={name} disabled={disabled} maxLength={60} onChange={(e) => setName(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} className={input + ' h-10 text-[14px] disabled:opacity-60'} />
    </label>
  );
}

/** Deleting the thing open, asked once more first; at the panel's foot. */
export function DeleteSection({ label, question, busy, onYes, yes = t('Delete') }: { label: string; question: string; busy: boolean; onYes: () => void; yes?: string }) {
  const [asking, setAsking] = useState(false);
  return (
    <section className="flex flex-col gap-1.5 border-t border-line pt-5">
      {asking ? <Confirm question={question} yes={yes} busy={busy} onYes={onYes} onNo={() => setAsking(false)} /> : (
        <button type="button" onClick={() => setAsking(true)} className={action + ' text-important'}>
          {label}
        </button>
      )}
    </section>
  );
}

/** A panel for making a new one by its name; once made, the new one opens. */
function MakePanel({ title, label, placeholder, busy, error, onMake, onClose, children }: { title: string; label: string; placeholder: string; busy: boolean; error?: Error | null; onMake: (name: string) => void; onClose: () => void; children?: ReactNode }) {
  const [name, setName] = useState('');
  return (
    <SidePanel title={title} width="w-[min(460px,100vw)]" onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) onMake(name.trim());
        }}
      >
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] text-fg-2">{label}</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={placeholder} className={input + ' h-10 text-[14px]'} />
        </label>
        {children}
        {error && <ErrorNote>{error.message}</ErrorNote>}
        <PrimaryButton type="submit" disabled={!name.trim() || busy} className="self-start">
          {title}
        </PrimaryButton>
      </form>
    </SidePanel>
  );
}

/** The one of `after` not among `before`: what was just made. */
const madeNow = <T extends { id: string }>(before: T[], after: T[]) => after.find((x) => !before.some((b) => b.id === x.id));

/** Closes the panel of something no longer there (deleted here, or by someone else). */
function useGone(loaded: boolean, open: string | undefined, found: boolean, onSelect: (id: string | undefined) => void) {
  useEffect(() => {
    if (loaded && open && !found) onSelect(undefined);
  }, [loaded, open, found, onSelect]);
}

/**
 * Who has a mailbox, a calendar or an address book, and giving it to more: to a group, which covers everyone in it
 * now and later, or to one person.
 */
function Grants<L extends string>({
  kind,
  id,
  what,
  levels,
  initial,
  people,
  groups: granted,
  canEdit,
  onPerson,
  onPersonRemoved,
  busy,
}: {
  kind: 'mailboxes' | 'calendars' | 'address-books';
  id: string;
  what: string;
  levels: { level: L; label: string }[];
  initial: L;
  people: { userId: string; email: string; level: L }[];
  groups: { groupId: string; name: string; level: L }[];
  canEdit: boolean;
  onPerson: (userId: string, level: L) => void;
  onPersonRemoved: (userId: string) => void;
  busy: boolean;
}) {
  const users = useAdminUsers().data ?? [];
  const allGroups = useGroups(true).data ?? [];
  const { setGroupAccess } = useAdminMutations();
  const [target, setTarget] = useState('');
  const [level, setLevel] = useState<L>(initial);
  const freeGroups = allGroups.filter((g) => !granted.some((x) => x.groupId === g.id));
  const freeUsers = users.filter((u) => !u.administrative && !u.disabled && !people.some((x) => x.userId === u.id));
  const levelSelect = (value: L, label: string, onChange: (next: L) => void) => (
    <select aria-label={label} value={value} disabled={!canEdit || busy || setGroupAccess.isPending} onChange={(e) => onChange(e.target.value as L)} className={input + ' disabled:opacity-60'}>
      {levels.map((option) => (
        <option key={option.level} value={option.level}>
          {option.label}
        </option>
      ))}
    </select>
  );

  return (
    <Card>
      {granted.length === 0 && people.length === 0 && <CardRow className="text-[13px] text-fg-3">{t('Nobody has this {what} yet.', { what })}</CardRow>}
      {granted.map((grant) => {
        const size = allGroups.find((g) => g.id === grant.groupId)?.members.length ?? 0;
        return (
          <CardRow key={grant.groupId} className="py-1.5">
            <span className="flex min-w-0 flex-[1_1_160px] items-center gap-2">
              <span className="min-w-0 truncate">{grant.name}</span>
              <Badge>{tn(size, 'Group, {n} person', 'Group, {n} people')}</Badge>
            </span>
            {levelSelect(grant.level, t('What the group {name} may do', { name: grant.name }), (next) => setGroupAccess.mutate({ kind, id, groupId: grant.groupId, level: next }))}
            {canEdit && (
              <QuietButton disabled={setGroupAccess.isPending} onClick={() => setGroupAccess.mutate({ kind, id, groupId: grant.groupId })}>
                {t('Take away')}
              </QuietButton>
            )}
          </CardRow>
        );
      })}
      {people.map((grant) => (
        <CardRow key={grant.userId} className="py-1.5">
          <span className="min-w-0 flex-[1_1_160px] truncate">{grant.email}</span>
          {levelSelect(grant.level, t('What {email} may do', { email: grant.email }), (next) => onPerson(grant.userId, next))}
          {canEdit && (
            <QuietButton disabled={busy} onClick={() => onPersonRemoved(grant.userId)}>
              {t('Take away')}
            </QuietButton>
          )}
        </CardRow>
      ))}
      {canEdit && (
        <form
          className="flex flex-wrap items-center gap-2 p-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            const [type, targetId] = target.split(':');
            if (!targetId) return;
            if (type === 'group') setGroupAccess.mutate({ kind, id, groupId: targetId, level }, { onSuccess: () => setTarget('') });
            else {
              onPerson(targetId, level);
              setTarget('');
            }
          }}
        >
          <select aria-label={t('Who to give the {what} to', { what })} value={target} onChange={(e) => setTarget(e.target.value)} className={input + ' flex-[1_1_180px]'}>
            <option value="">{freeGroups.length + freeUsers.length ? t('Give it to…') : t('No one left to give it to')}</option>
            {freeGroups.length > 0 && (
              <optgroup label={t('Groups')}>
                {freeGroups.map((g) => (
                  <option key={g.id} value={`group:${g.id}`}>
                    {g.name} ({g.members.length})
                  </option>
                ))}
              </optgroup>
            )}
            {freeUsers.length > 0 && (
              <optgroup label={t('People')}>
                {freeUsers.map((u) => (
                  <option key={u.id} value={`user:${u.id}`}>
                    {u.email}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          {levelSelect(level, t('What they may do'), setLevel)}
          <PrimaryButton type="submit" disabled={!target || busy || setGroupAccess.isPending} className="h-9 rounded-[9px] px-3 text-[13px]">
            {t('Give')}
          </PrimaryButton>
        </form>
      )}
      {setGroupAccess.error && (
        <div className="p-2.5">
          <ErrorNote>{setGroupAccess.error.message}</ErrorNote>
        </div>
      )}
    </Card>
  );
}

function WhoHasIt({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <GroupHeading>
        <span className="font-medium text-fg">{t('Who has it')}</span>
      </GroupHeading>
      {aside}
      {children}
    </section>
  );
}

interface PageProps {
  me: User;
  selected: string | undefined;
  onSelect: (id: string | undefined) => void;
}

// Groups

/** One group, opened beside the list: its name, who is in it, what it has been given, and deleting it. */
function GroupPanel({ group, me, canEdit, onDeleted }: { group: Group; me: User; canEdit: boolean; onDeleted: () => void }) {
  const users = useAdminUsers().data ?? [];
  const { renameGroup, removeGroup, addMember, removeMember } = useAdminMutations();
  const [userId, setUserId] = useState('');
  const candidates = users.filter((u) => !u.administrative && !group.members.some((m) => m.userId === u.id));
  const error = renameGroup.error ?? removeGroup.error ?? addMember.error ?? removeMember.error;
  const given = useGiven(me, group.id);

  return (
    <div className="flex flex-col gap-6">
      <NameField label={t('Group name')} value={group.name} disabled={!canEdit} onSave={(name) => renameGroup.mutate({ id: group.id, name })} />
      <section className="flex flex-col gap-2">
        <GroupHeading aside={<Badge>{group.members.length}</Badge>}>
          <span className="font-medium text-fg">{t('Members')}</span>
        </GroupHeading>
        <Card>
          {group.members.length === 0 && <CardRow className="text-[13px] text-fg-3">{t('Nobody is in this group yet.')}</CardRow>}
          {group.members.map((member) => (
            <CardRow key={member.userId} className="py-1.5">
              <span className="min-w-0 flex-1 truncate">{member.email}</span>
              {canEdit && (
                <QuietButton disabled={removeMember.isPending} onClick={() => removeMember.mutate({ groupId: group.id, userId: member.userId })}>
                  {t('Remove')}
                </QuietButton>
              )}
            </CardRow>
          ))}
          {canEdit && (
            <form
              className="flex flex-wrap items-center gap-2 p-2.5"
              onSubmit={(event) => {
                event.preventDefault();
                if (userId) addMember.mutate({ groupId: group.id, userId }, { onSuccess: () => setUserId('') });
              }}
            >
              <select aria-label={t('User to add to {name}', { name: group.name })} value={userId} onChange={(e) => setUserId(e.target.value)} className={input + ' flex-[1_1_220px]'}>
                <option value="">{candidates.length ? t('Add a person…') : t('Everyone is already in it')}</option>
                {candidates.map((user) => (
                  <option key={user.id} value={user.id}>
                    {user.email}
                  </option>
                ))}
              </select>
              <PrimaryButton type="submit" disabled={!userId || addMember.isPending} className="h-9 rounded-[9px] px-3 text-[13px]">
                {t('Add')}
              </PrimaryButton>
            </form>
          )}
        </Card>
      </section>
      {given.shown && (
        <section className="flex flex-col gap-2">
          <GroupHeading>
            <span className="font-medium text-fg">{t('What the group has')}</span>
          </GroupHeading>
          <Card>
            {given.items.length === 0 && <CardRow className="text-[13px] text-fg-3">{t('Nothing yet. Give it a mailbox, a calendar or an address book on their pages.')}</CardRow>}
            {given.items.map((item) => (
              <CardRow key={item.key} className="py-2">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{item.name}</span>
                  <span className="text-[12px] text-fg-3">{item.kind}</span>
                </span>
                <span className="flex-none text-[13px] text-fg-2">{item.level}</span>
              </CardRow>
            ))}
          </Card>
        </section>
      )}
      {error && <ErrorNote>{error.message}</ErrorNote>}
      {canEdit && <DeleteSection label={t('Delete {name}', { name: group.name })} question={t('Delete this group? Its members lose what they had only through it.')} busy={removeGroup.isPending} onYes={() => removeGroup.mutate(group.id, { onSuccess: onDeleted })} />}
    </div>
  );
}

/** The mailboxes, calendars and address books given to a group, of those one's role may see. */
function useGiven(me: User, groupId?: string) {
  const seesMailboxes = allows(me.permissions, 'mailboxes', 'view');
  const seesCalendars = allows(me.permissions, 'org_calendars', 'view');
  const seesBooks = allows(me.permissions, 'org_contacts', 'view');
  const mailboxes = useOrgMailboxes(seesMailboxes).data ?? [];
  const calendars = useOrgCalendars(seesCalendars).data ?? [];
  const books = useOrgAddressBooks(seesBooks).data ?? [];
  const label = (levels: { level: string; label: string }[], level: string) => levels.find((l) => l.level === level)?.label ?? level;
  const of = (id: string) => [
    ...mailboxes.flatMap((m) => m.groups.filter((g) => g.groupId === id).map((g) => ({ key: 'm' + m.id, name: m.address, kind: t('Mailbox'), level: label(LEVELS, g.level) }))),
    ...calendars.flatMap((c) => c.groups.filter((g) => g.groupId === id).map((g) => ({ key: 'c' + c.id, name: c.name, kind: t('Calendar'), level: label(CALENDAR_LEVELS, g.level) }))),
    ...books.flatMap((b) => b.groups.filter((g) => g.groupId === id).map((g) => ({ key: 'b' + b.id, name: b.name, kind: t('Address book'), level: label(BOOK_LEVELS, g.level) }))),
  ];
  return { shown: seesMailboxes || seesCalendars || seesBooks, items: groupId ? of(groupId) : [], of };
}

export function GroupsPage({ me, selected, onSelect }: PageProps) {
  const query = useGroups();
  const { createGroup } = useAdminMutations();
  const [making, setMaking] = useState(false);
  const [text, setText] = useState('');
  const canEdit = allows(me.permissions, 'groups', 'edit');
  const groups = query.data ?? [];
  const given = useGiven(me);
  const typed = text.trim().toLowerCase();
  const shown = groups.filter((g) => !typed || g.name.toLowerCase().includes(typed) || g.members.some((m) => m.email.includes(typed)));
  const open = groups.find((g) => g.id === selected);
  useGone(query.isSuccess, selected, Boolean(open), onSelect);

  return (
    <div className="flex flex-col gap-4">
      <Toolbar label={t('Search groups')} placeholder={t('Search by name or member')} text={text} onText={setText} make={canEdit && <MakeButton onClick={() => setMaking(true)}>{t('Create group')}</MakeButton>} />
      {query.isError && <ErrorNote>{query.error.message}</ErrorNote>}
      <Table caption={t('Groups')} heads={[t('Group'), t('Members'), ...(given.shown ? [t('Has')] : [])]} lesser={[t('Has')]} empty={shown.length === 0 && !query.isPending && (groups.length ? t('No group matches.') : t('No groups yet.'))}>
        {shown.map((group) => {
          const isOpen = group.id === selected;
          const has = given.of(group.id);
          return (
            <tr key={group.id} className={rowClass(isOpen)}>
              <td className={cell}>
                <OpenButton onClick={() => onSelect(group.id)}>
                  <span className="truncate">{group.name}</span>
                </OpenButton>
              </td>
              <td className={cell + ' ' + dimOn(isOpen)}>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="flex-none text-fg-2">{group.members.length}</span>
                  <span className="max-w-[320px] truncate max-sm:hidden">{group.members.slice(0, 3).map((m) => m.email).join(', ')}{group.members.length > 3 ? ' …' : ''}</span>
                </span>
              </td>
              {given.shown && <td className={cell + ' whitespace-nowrap' + narrow + ' ' + (has.length ? 'text-fg-2' : dimOn(isOpen))}>{has.length ? tn(has.length, '{n} thing', '{n} things') : t('Nothing yet')}</td>}
            </tr>
          );
        })}
      </Table>
      <Counted total={tn(groups.length, '{n} group', '{n} groups')} all={groups.length} shown={shown.length} />
      <p className="text-[13px] text-fg-3">
        {t('A group is a set of people, such as Accounting. Give a mailbox or a calendar to the group, under Mailboxes or Calendars, and everyone in it has it. Adding someone to the group gives them all of it at once; removing them takes it away. Someone given a thing both directly and through a group has the higher of the two.')}
      </p>
      {open && (
        <SidePanel title={open.name} width="w-[min(560px,100vw)]" onClose={() => onSelect(undefined)}>
          <GroupPanel key={open.id} group={open} me={me} canEdit={canEdit} onDeleted={() => onSelect(undefined)} />
        </SidePanel>
      )}
      {making && (
        <MakePanel
          title={t('Create group')}
          label={t('New group name')}
          placeholder={t('New group, such as Accounting')}
          busy={createGroup.isPending}
          error={createGroup.error}
          onClose={() => setMaking(false)}
          onMake={(name) =>
            createGroup.mutate(name, {
              onSuccess: (reply) => {
                setMaking(false);
                const made = madeNow(groups, (reply as { groups: Group[] }).groups);
                if (made) onSelect(made.id);
              },
            })
          }
        />
      )}
    </div>
  );
}

// Mailboxes

function mailboxState(mailbox: OrgMailbox): { label: string; dot: 'on' | 'attention' | 'problem' } {
  if (mailbox.lastError) return { label: t('Not connecting'), dot: 'problem' };
  if (!mailbox.lastSyncAt) return { label: t('Loading for the first time'), dot: 'attention' };
  return { label: t('Connected'), dot: 'on' };
}

const ATTRIBUTIONS: { value: Attribution; label: string }[] = [
  { value: 'off', label: t('Not at all') },
  { value: 'signature', label: t('In the signature') },
  { value: 'display_name', label: t('In the name it comes from') },
  { value: 'both', label: t('Both') },
];

/**
 * How a shared mailbox's replies say which person sent them. The signature line is seen by everyone; the name the mail
 * comes from only where the provider lets it change (Microsoft keeps a mailbox's own name). Never a Sender header.
 */
function ReplyAttribution({ mailbox, canEdit }: { mailbox: OrgMailbox; canEdit: boolean }) {
  const { setAttribution } = useAdminMutations();
  const [template, setTemplate] = useState(mailbox.attributionTemplate);
  const named = mailbox.attribution === 'display_name' || mailbox.attribution === 'both';
  const fixedName = mailbox.kind === 'microsoft';
  const example = template.split('{mailbox}').join(mailbox.displayName || mailbox.address.split('@')[0]!).split('{name}').join(t('Maya'));
  return (
    <section className="flex flex-col gap-2">
      <GroupHeading>
        <span className="font-medium text-fg">{t('Say who sent a reply')}</span>
      </GroupHeading>
      <Card>
        <CardRow className="flex-col items-stretch gap-2 py-3">
          <span className="text-[13px] text-fg-3">
            {mailbox.attribution === 'off'
              ? t('Replies go as the mailbox, with nothing to say which person wrote them.')
              : t('Each person sets their name under Settings › Mail › Team mailboxes; until then, the start of their address. Signatures can also place it with {sender_name}.')}
          </span>
          <select
            aria-label={t('How replies from {address} say who sent them', { address: mailbox.address })}
            value={mailbox.attribution}
            disabled={!canEdit || setAttribution.isPending}
            onChange={(e) => setAttribution.mutate({ mailboxId: mailbox.id, attribution: e.target.value as Attribution })}
            className={input + ' self-start'}
          >
            {ATTRIBUTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          {named && fixedName && <span className="text-[13px] text-fg-3">{t('Microsoft sends mail from this mailbox under its own name whatever Dakiya asks, so only the signature line shows who sent a reply.')}</span>}
          {named && !fixedName && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setAttribution.mutate({ mailboxId: mailbox.id, attribution: mailbox.attribution, template });
              }}
              className="flex flex-wrap items-center gap-2"
            >
              <input value={template} disabled={!canEdit} onChange={(e) => setTemplate(e.target.value)} maxLength={80} aria-label={t('The name replies come from')} className={input + ' flex-[1_1_220px]'} />
              {canEdit && (
                <QuietButton type="submit" disabled={setAttribution.isPending || template === mailbox.attributionTemplate}>
                  {t('Save')}
                </QuietButton>
              )}
              <span className="basis-full text-[13px] text-fg-3">{t('{mailbox} is the mailbox\'s name, {name} the person\'s. Shown as "{example}".', { example })}</span>
            </form>
          )}
          {setAttribution.error && <ErrorNote>{setAttribution.error.message}</ErrorNote>}
        </CardRow>
      </Card>
    </section>
  );
}

/** One organisation mailbox, opened beside the list: how it stands, its connection, who has it, and removing it. */
function MailboxPanel({ mailbox, canEdit, isSystem, onDeleted }: { mailbox: OrgMailbox; canEdit: boolean; isSystem: boolean; onDeleted: () => void }) {
  const { setAccess, removeAccess, removeMailbox, setSystemMailbox, changeMailbox } = useAdminMutations();
  const [editing, setEditing] = useState(false);
  const error = setAccess.error ?? removeAccess.error ?? removeMailbox.error ?? setSystemMailbox.error;
  const state = mailboxState(mailbox);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-3">
        <span aria-hidden="true" className="size-3 flex-none rounded-full" style={{ background: mailbox.color }} />
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-medium">{mailbox.displayName || mailbox.address}</span>
          {isSystem && (
            <span className="flex">
              <Badge>{t('Dakiya sends from this')}</Badge>
            </span>
          )}
        </span>
      </div>
      <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[13px]">
        <dt className="text-fg-3">{t('Address')}</dt>
        <dd className="min-w-0 truncate">{mailbox.address}</dd>
        <dt className="text-fg-3">{t('Status')}</dt>
        <dd className="flex items-center gap-1.5">
          <StateDot state={state.dot} />
          {state.label}
        </dd>
        {mailbox.lastError && (
          <>
            <dt className="text-fg-3">{t('Problem')}</dt>
            <dd className="text-fg-2">{mailbox.lastError}</dd>
          </>
        )}
        <dt className="text-fg-3">{t('Last checked')}</dt>
        <dd>{mailbox.lastSyncAt ? dayAndTime(new Date(mailbox.lastSyncAt)) : t('Never')}</dd>
        {mailbox.connection && (
          <>
            <dt className="text-fg-3">{t('Mail server')}</dt>
            <dd className="min-w-0 truncate">{mailbox.connection.imap.host}</dd>
          </>
        )}
      </dl>

      {canEdit && (
        <section aria-labelledby="mailbox-actions" className="flex flex-col gap-1.5">
          <h3 id="mailbox-actions" className="sr-only">
            {t('Actions')}
          </h3>
          <button type="button" aria-expanded={editing} onClick={() => setEditing(!editing)} className={action}>
            {t('Edit {address}', { address: mailbox.address })}
          </button>
          {/* Its name, colour, password and servers. Changing them shows nothing of its mail. */}
          {editing && (
            <div className="rounded-[10px] border border-line p-3">
              <AccountEditForm
                account={{ displayName: mailbox.displayName, color: mailbox.color, keep: mailbox.keep, emptyTrashDays: mailbox.emptyTrashDays, connection: mailbox.connection }}
                onSave={(changes) => changeMailbox.mutateAsync({ id: mailbox.id, ...changes })}
                onDone={() => setEditing(false)}
              />
            </div>
          )}
          {!isSystem && (
            <button type="button" disabled={setSystemMailbox.isPending} title={t('Welcome messages to new users are sent from the mailbox chosen here')} onClick={() => setSystemMailbox.mutate(mailbox.id)} className={action}>
              {t('Send Dakiya\'s messages from this')}
            </button>
          )}
        </section>
      )}

      <WhoHasIt
        aside={
          <div className="flex flex-col gap-1 px-1 text-[12px] text-fg-3">
            {LEVELS.map((option) => (
              <span key={option.level}>
                <span className="text-fg-2">{option.label}:</span> {option.means}
              </span>
            ))}
          </div>
        }
      >
        <Grants
          kind="mailboxes"
          id={mailbox.id}
          what="mailbox"
          levels={LEVELS}
          initial="send"
          people={mailbox.access}
          groups={mailbox.groups}
          canEdit={canEdit}
          busy={setAccess.isPending || removeAccess.isPending}
          onPerson={(userId, level) => setAccess.mutate({ mailboxId: mailbox.id, userId, level })}
          onPersonRemoved={(userId) => removeAccess.mutate({ mailboxId: mailbox.id, userId })}
        />
      </WhoHasIt>

      <ReplyAttribution mailbox={mailbox} canEdit={canEdit} />
      {error && <ErrorNote>{error.message}</ErrorNote>}
      {canEdit && <DeleteSection label={t('Remove {address}', { address: mailbox.address })} question={t('Remove this mailbox from Dakiya for everyone?')} yes={t('Remove')} busy={removeMailbox.isPending} onYes={() => removeMailbox.mutate(mailbox.id, { onSuccess: onDeleted })} />}
    </div>
  );
}

export function MailboxesPage({ me, selected, onSelect }: PageProps) {
  const query = useOrgMailboxes();
  const settings = useAdminSettings(allows(me.permissions, 'roles', 'view'));
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [stateFilter, setStateFilter] = useState<'' | 'problem' | 'on'>('');
  const canEdit = allows(me.permissions, 'mailboxes', 'edit');
  const mailboxes = query.data ?? [];
  const typed = text.trim().toLowerCase();
  const shown = mailboxes.filter(
    (m) =>
      (!typed || m.address.includes(typed) || m.displayName.toLowerCase().includes(typed) || m.access.some((a) => a.email.includes(typed)) || m.groups.some((g) => g.name.toLowerCase().includes(typed))) &&
      (!stateFilter || (stateFilter === 'problem') === Boolean(m.lastError)),
  );
  const open = mailboxes.find((m) => m.id === selected);
  useGone(query.isSuccess, selected, Boolean(open), onSelect);

  return (
    <div className="flex flex-col gap-4">
      <Toolbar label={t('Search mailboxes')} placeholder={t('Search by address, person or group')} text={text} onText={setText} make={canEdit && <MakeButton onClick={() => setAdding(true)}>{t('Connect a mailbox')}</MakeButton>}>
        <select aria-label={t('Status')} value={stateFilter} onChange={(e) => setStateFilter(e.target.value as typeof stateFilter)} className={filter}>
          <option value="">{t('Any status')}</option>
          <option value="problem">{t('Not connecting')}</option>
          <option value="on">{t('Connecting')}</option>
        </select>
      </Toolbar>
      {query.isError && <ErrorNote>{query.error.message}</ErrorNote>}
      <Table caption={t('Mailboxes')} heads={[t('Mailbox'), t('Status'), t('Last checked'), t('Who has it')]} lesser={[t('Last checked'), t('Who has it')]} empty={shown.length === 0 && !query.isPending && (mailboxes.length ? t('No mailbox matches.') : t('No mailboxes yet. Connect one, then give it to a user.'))}>
        {shown.map((mailbox) => {
          const isOpen = mailbox.id === selected;
          const state = mailboxState(mailbox);
          return (
            <tr key={mailbox.id} className={rowClass(isOpen)}>
              <td className={cell}>
                <OpenButton onClick={() => onSelect(mailbox.id)}>
                  <span aria-hidden="true" className="size-2.5 flex-none rounded-full" style={{ background: mailbox.color }} />
                  <span className="truncate">{mailbox.address}</span>
                  {settings.data?.systemMailboxId === mailbox.id && <Badge>{t('Dakiya sends from this')}</Badge>}
                </OpenButton>
              </td>
              {/* Red is too faint on the chosen row's shade in the light theme; the dot stays red there. */}
              <td className={cell + ' whitespace-nowrap ' + (mailbox.lastError && !isOpen ? 'text-important' : 'text-fg-2')}>
                <span className="flex items-center gap-1.5">
                  <StateDot state={state.dot} />
                  {state.label}
                </span>
              </td>
              <td className={cell + ' whitespace-nowrap' + narrow + ' ' + dimOn(isOpen)}>{mailbox.lastSyncAt ? dayAndTime(new Date(mailbox.lastSyncAt)) : t('Never')}</td>
              <td className={cell + ' whitespace-nowrap' + narrow + ' ' + (mailbox.groups.length + mailbox.access.length ? 'text-fg-2' : dimOn(isOpen))}>{holders(mailbox.groups.length, mailbox.access.length)}</td>
            </tr>
          );
        })}
      </Table>
      <Counted total={tn(mailboxes.length, '{n} mailbox', '{n} mailboxes')} all={mailboxes.length} shown={shown.length} />
      <p className="text-[13px] text-fg-3">
        {t('These mailboxes belong to the organisation. You connect one with its mail server settings and password, then give it to the people who should use it; they never see the password. Giving one mailbox to several people makes it a shared mailbox. You cannot read the mail in them from here.')}
      </p>
      {open && (
        <SidePanel title={open.address} width="w-[min(560px,100vw)]" onClose={() => onSelect(undefined)}>
          <MailboxPanel key={open.id} mailbox={open} canEdit={canEdit} isSystem={settings.data?.systemMailboxId === open.id} onDeleted={() => onSelect(undefined)} />
        </SidePanel>
      )}
      {adding && <AddAccountDialog organisation usedColors={[]} onClose={() => setAdding(false)} />}
    </div>
  );
}

// Calendars

function Swatches({ value, disabled, onChange }: { value: string; disabled?: boolean; onChange: (color: string) => void }) {
  return (
    <div role="group" aria-label={t('Colour')} className="flex flex-wrap items-center gap-2">
      {SWATCHES.map((color) => (
        <button
          key={color}
          type="button"
          disabled={disabled}
          aria-label={colourName(color)}
          aria-pressed={value === color}
          onClick={() => onChange(color)}
          style={{ background: color }}
          className={'size-5 rounded-full disabled:opacity-60 ' + (value === color ? 'ring-2 ring-fg ring-offset-2 ring-offset-panel' : '')}
        />
      ))}
    </div>
  );
}

/** One organisation calendar, opened beside the list: its name and colour, who has it, and deleting it. */
function CalendarPanel({ calendar, canEdit, onDeleted }: { calendar: OrgCalendar; canEdit: boolean; onDeleted: () => void }) {
  const { updateCalendar, removeCalendar, setCalendarAccess, removeCalendarAccess } = useAdminMutations();
  const error = updateCalendar.error ?? removeCalendar.error ?? setCalendarAccess.error ?? removeCalendarAccess.error;
  return (
    <div className="flex flex-col gap-6">
      <NameField label={t('Calendar name')} value={calendar.name} disabled={!canEdit} onSave={(name) => updateCalendar.mutate({ id: calendar.id, name, color: calendar.color })} />
      <div className="flex flex-col gap-2">
        <span className="text-[13px] text-fg-2">{t('Colour')}</span>
        <Swatches value={calendar.color} disabled={!canEdit || updateCalendar.isPending} onChange={(color) => updateCalendar.mutate({ id: calendar.id, name: calendar.name, color })} />
      </div>
      <WhoHasIt>
        <Grants
          kind="calendars"
          id={calendar.id}
          what="calendar"
          levels={CALENDAR_LEVELS}
          initial="view"
          people={calendar.access}
          groups={calendar.groups}
          canEdit={canEdit}
          busy={setCalendarAccess.isPending || removeCalendarAccess.isPending}
          onPerson={(userId, level) => setCalendarAccess.mutate({ calendarId: calendar.id, userId, level })}
          onPersonRemoved={(userId) => removeCalendarAccess.mutate({ calendarId: calendar.id, userId })}
        />
      </WhoHasIt>
      {error && <ErrorNote>{error.message}</ErrorNote>}
      {canEdit && <DeleteSection label={t('Delete {name}', { name: calendar.name })} question={t('Delete this calendar and all its events, for everyone?')} busy={removeCalendar.isPending} onYes={() => removeCalendar.mutate(calendar.id, { onSuccess: onDeleted })} />}
    </div>
  );
}

export function CalendarsPage({ me, selected, onSelect }: PageProps) {
  const query = useOrgCalendars();
  const { createCalendar } = useAdminMutations();
  const [making, setMaking] = useState(false);
  const [text, setText] = useState('');
  const canEdit = allows(me.permissions, 'org_calendars', 'edit');
  const calendars = query.data ?? [];
  const [color, setColor] = useState(SWATCHES[0]!);
  const typed = text.trim().toLowerCase();
  const shown = calendars.filter((c) => !typed || c.name.toLowerCase().includes(typed) || c.access.some((a) => a.email.includes(typed)) || c.groups.some((g) => g.name.toLowerCase().includes(typed)));
  const open = calendars.find((c) => c.id === selected);
  useGone(query.isSuccess, selected, Boolean(open), onSelect);

  return (
    <div className="flex flex-col gap-4">
      <Toolbar
        label={t('Search calendars')}
        placeholder={t('Search by name, person or group')}
        text={text}
        onText={setText}
        make={
          canEdit && (
            <MakeButton
              onClick={() => {
                setColor(SWATCHES[calendars.length % SWATCHES.length]!);
                setMaking(true);
              }}
            >
              {t('Create calendar')}
            </MakeButton>
          )
        }
      />
      {query.isError && <ErrorNote>{query.error.message}</ErrorNote>}
      <Table caption={t('Calendars')} heads={[t('Calendar'), t('Who has it')]} empty={shown.length === 0 && !query.isPending && (calendars.length ? t('No calendar matches.') : t('No organisation calendars yet.'))}>
        {shown.map((calendar) => {
          const isOpen = calendar.id === selected;
          return (
            <tr key={calendar.id} className={rowClass(isOpen)}>
              <td className={cell}>
                <OpenButton onClick={() => onSelect(calendar.id)}>
                  <span aria-hidden="true" className="size-2.5 flex-none rounded-full" style={{ background: calendar.color }} />
                  <span className="truncate">{calendar.name}</span>
                </OpenButton>
              </td>
              <td className={cell + ' whitespace-nowrap ' + (calendar.groups.length + calendar.access.length ? 'text-fg-2' : dimOn(isOpen))}>{holders(calendar.groups.length, calendar.access.length)}</td>
            </tr>
          );
        })}
      </Table>
      <Counted total={tn(calendars.length, '{n} calendar', '{n} calendars')} all={calendars.length} shown={shown.length} />
      <p className="text-[13px] text-fg-3">
        {t('Calendars that belong to the organisation, such as holidays or a meeting room. Give one to people to see, or to see and change; it then appears beside their own calendars. A user\'s role must also allow the calendar. You cannot see the events in them from here.')}
      </p>
      {open && (
        <SidePanel title={open.name} width="w-[min(560px,100vw)]" onClose={() => onSelect(undefined)}>
          <CalendarPanel key={open.id} calendar={open} canEdit={canEdit} onDeleted={() => onSelect(undefined)} />
        </SidePanel>
      )}
      {making && (
        <MakePanel
          title={t('Create calendar')}
          label={t('New calendar name')}
          placeholder={t('New calendar, such as Holidays')}
          busy={createCalendar.isPending}
          error={createCalendar.error}
          onClose={() => setMaking(false)}
          onMake={(name) =>
            createCalendar.mutate(
              { name, color },
              {
                onSuccess: (reply) => {
                  setMaking(false);
                  const made = madeNow(calendars, (reply as { calendars: OrgCalendar[] }).calendars);
                  if (made) onSelect(made.id);
                },
              },
            )
          }
        >
          <div className="flex flex-col gap-2">
            <span className="text-[13px] text-fg-2">{t('Colour')}</span>
            <Swatches value={color} onChange={setColor} />
          </div>
        </MakePanel>
      )}
    </div>
  );
}

// Address books

/** One shared address book, opened beside the list: its name, a vCard file put into it, who has it, and deleting it. */
function BookPanel({ book, canEdit, onDeleted }: { book: OrgAddressBook; canEdit: boolean; onDeleted: () => void }) {
  const { renameBook, removeBook, setBookAccess, importBook } = useAdminMutations();
  const [imported, setImported] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);
  const error = renameBook.error ?? removeBook.error ?? setBookAccess.error ?? importBook.error;

  async function readFile(file: File | undefined) {
    if (!file) return;
    setImported(undefined);
    importBook.mutate(
      { id: book.id, vcard: await file.text() },
      {
        onSuccess: ({ added, skipped }) =>
          setImported(added + skipped === 0 ? t('No contacts with an email address were found in that file.') : `${added} added${skipped ? t(', {skipped} already in the book', { skipped }) : ''}.`),
      },
    );
  }
  return (
    <div className="flex flex-col gap-6">
      <NameField label={t('Address book name')} value={book.name} disabled={!canEdit} onSave={(name) => renameBook.mutate({ id: book.id, name })} />
      <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[13px]">
        <dt className="text-fg-3">{t('Contacts')}</dt>
        <dd>{tn(book.contacts, '{n} contact', '{n} contacts')}</dd>
        {book.directory && (
          <>
            <dt className="text-fg-3">{t('Kept by')}</dt>
            <dd className="text-fg-2">{t('Its people come from the directory, brought up to date every quarter of an hour. Everyone given it can only read it.')}</dd>
          </>
        )}
      </dl>
      {canEdit && !book.directory && (
        <section className="flex flex-col gap-1.5">
          <button type="button" disabled={importBook.isPending} title={t('Add the contacts of a vCard file exported from another address book')} onClick={() => fileInput.current?.click()} className={action}>
            {importBook.isPending ? t('Importing') : t('Import a vCard file')}
          </button>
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
          {imported && (
            <span role="status" className="px-1 text-[13px] text-fg-3">
              {imported}
            </span>
          )}
        </section>
      )}
      <WhoHasIt>
        <Grants
          kind="address-books"
          id={book.id}
          what="address book"
          levels={BOOK_LEVELS}
          initial="view"
          people={book.access}
          groups={book.groups}
          canEdit={canEdit}
          busy={setBookAccess.isPending}
          onPerson={(userId, level) => setBookAccess.mutate({ bookId: book.id, userId, level })}
          onPersonRemoved={(userId) => setBookAccess.mutate({ bookId: book.id, userId })}
        />
      </WhoHasIt>
      {error && <ErrorNote>{error.message}</ErrorNote>}
      {canEdit && <DeleteSection label={t('Delete {name}', { name: book.name })} question={t('Delete this address book and every contact in it, for everyone?')} busy={removeBook.isPending} onYes={() => removeBook.mutate(book.id, { onSuccess: onDeleted })} />}
    </div>
  );
}

export function AddressBooksPage({ me, selected, onSelect }: PageProps) {
  const query = useOrgAddressBooks();
  const { createBook } = useAdminMutations();
  const [making, setMaking] = useState(false);
  const [text, setText] = useState('');
  const canEdit = allows(me.permissions, 'org_contacts', 'edit');
  const books = query.data ?? [];
  const typed = text.trim().toLowerCase();
  const shown = books.filter((b) => !typed || b.name.toLowerCase().includes(typed) || b.access.some((a) => a.email.includes(typed)) || b.groups.some((g) => g.name.toLowerCase().includes(typed)));
  const open = books.find((b) => b.id === selected);
  useGone(query.isSuccess, selected, Boolean(open), onSelect);

  return (
    <div className="flex flex-col gap-4">
      <Toolbar label={t('Search address books')} placeholder={t('Search by name, person or group')} text={text} onText={setText} make={canEdit && <MakeButton onClick={() => setMaking(true)}>{t('Create address book')}</MakeButton>} />
      {query.isError && <ErrorNote>{query.error.message}</ErrorNote>}
      <Table caption={t('Address books')} heads={[t('Address book'), t('Contacts'), t('Who has it')]} empty={shown.length === 0 && !query.isPending && (books.length ? t('No address book matches.') : t('No shared address books yet.'))}>
        {shown.map((book) => {
          const isOpen = book.id === selected;
          return (
            <tr key={book.id} className={rowClass(isOpen)}>
              <td className={cell}>
                <OpenButton onClick={() => onSelect(book.id)}>
                  <span className="truncate">{book.name}</span>
                  {book.directory && <Badge>{t('Kept by the directory')}</Badge>}
                </OpenButton>
              </td>
              <td className={cell + ' whitespace-nowrap text-fg-2'}>{book.contacts}</td>
              <td className={cell + ' whitespace-nowrap ' + (book.groups.length + book.access.length ? 'text-fg-2' : dimOn(isOpen))}>{holders(book.groups.length, book.access.length)}</td>
            </tr>
          );
        })}
      </Table>
      <Counted total={tn(books.length, '{n} address book', '{n} address books')} all={books.length} shown={shown.length} />
      <p className="text-[13px] text-fg-3">
        {t('Address books that belong to the organisation, such as Suppliers or Staff. Give one to a group or to people, to see or to see and change; it then appears beside their own contacts, and its people are suggested when they write. A user\'s role must also allow contacts. You can put a starting list in from a vCard file and see how many contacts a book holds, but not the contacts themselves; someone given the book to change keeps it up.')}
      </p>
      {open && (
        <SidePanel title={open.name} width="w-[min(560px,100vw)]" onClose={() => onSelect(undefined)}>
          <BookPanel key={open.id} book={open} canEdit={canEdit} onDeleted={() => onSelect(undefined)} />
        </SidePanel>
      )}
      {making && (
        <MakePanel
          title={t('Create address book')}
          label={t('New address book name')}
          placeholder={t('New address book, such as Suppliers')}
          busy={createBook.isPending}
          error={createBook.error}
          onClose={() => setMaking(false)}
          onMake={(name) =>
            createBook.mutate(name, {
              onSuccess: (reply) => {
                setMaking(false);
                const made = madeNow(books, (reply as { books: OrgAddressBook[] }).books);
                if (made) onSelect(made.id);
              },
            })
          }
        />
      )}
    </div>
  );
}
