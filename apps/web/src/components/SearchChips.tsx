import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { recipientsApi, useAccounts, useMailboxes, useTags } from '../lib/api';
import { formatLocale, t } from '../lib/i18n';
import { usePopover } from '../lib/popover';
import { buildSearch, readSearch, type SearchFields } from '../lib/search';
import { AtIcon, CheckIcon, ChevronDownIcon, CloseIcon, PaperclipIcon } from './icons';
import { Avatar, PrimaryButton } from './ui';

/** How far back the Date chip offers, in days; 0 for any time. */
const PAST = [0, 7, 30, 90, 365];

const pastLabel = (days: number) =>
  days === 0 ? t('Any time') : days === 7 ? t('Past week') : days === 30 ? t('Past month') : days === 90 ? t('Past 3 months') : t('Past year');

/** A YYYY-MM-DD day, so many days before today where the reader is. */
function daysAgo(days: number): string {
  const day = new Date();
  day.setDate(day.getDate() - days);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
}

const shownDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(formatLocale(), { day: 'numeric', month: 'short', year: 'numeric' });

/** What a set Date chip says, or undefined while it is not set. */
export function dateLabel(f: SearchFields): string | undefined {
  if (!f.since && !f.until) return undefined;
  if (!f.until) {
    const preset = PAST.slice(1).find((days) => daysAgo(days) === f.since);
    if (preset) return pastLabel(preset);
    return t('Since {day}', { day: shownDay(f.since) });
  }
  if (!f.since) return t('Until {day}', { day: shownDay(f.until) });
  return `${shownDay(f.since)} – ${shownDay(f.until)}`;
}

/** A folder named in a search, as people say it. */
const folderLabel = (value: string) =>
  ({ inbox: t('Inbox'), sent: t('Sent'), drafts: t('Drafts'), archive: t('Archive'), trash: t('Trash'), bin: t('Trash'), spam: t('Spam'), junk: t('Spam') })[value.toLowerCase()] ?? value;

/** What a set Size chip says. */
function sizeLabel(f: SearchFields): string | undefined {
  const mb = Number(f.sizeMb);
  if (!f.sizeOp || !(mb > 0)) return undefined;
  return f.sizeOp === 'larger' ? t('Larger than {size}', { size: `${mb} MB` }) : t('Smaller than {size}', { size: `${mb} MB` });
}

/** A search as people read it: the words, then each field set apart ("amazon · From: ana · Past month"). */
export function describeSearch(text: string): string {
  const f = readSearch(text);
  const parts = [
    f.words.trim() || undefined,
    f.from ? t('From: {who}', { who: f.from }) : undefined,
    f.to ? t('To: {who}', { who: f.to }) : undefined,
    dateLabel(f),
    f.attachment ? t('Attachments') : undefined,
    f.unread ? t('Unread') : undefined,
    f.mentioned ? t('Mentions me') : undefined,
    f.flagged ? t('Flagged') : undefined,
    f.tag || undefined,
    f.folder ? folderLabel(f.folder) : undefined,
    f.account || undefined,
    f.subject ? t('Subject: {words}', { words: f.subject }) : undefined,
    sizeLabel(f),
  ].filter((part): part is string => part !== undefined);
  return parts.join(' · ') || text;
}

const chip = 'flex h-8 max-w-[260px] flex-none items-center gap-1.5 rounded-lg border px-2.5 text-[13px] whitespace-nowrap';
const off = ' border-line-strong text-fg-2 hover:bg-hover hover:text-fg';
const on = ' border-transparent bg-selected font-medium text-fg';

/** A chip that is on or off. */
function Toggle({ label, pressed, icon, onPress }: { label: string; pressed: boolean; icon?: ReactNode; onPress: (on: boolean) => void }) {
  return (
    <button type="button" aria-pressed={pressed} onClick={() => onPress(!pressed)} className={chip + (pressed ? on : off)}>
      {pressed ? <CheckIcon size={14} /> : icon}
      {label}
    </button>
  );
}

/**
 * A chip that opens a small panel: its name while unset, what it is set to once set, with a × to take that off.
 * The panel is given a way to close itself.
 */
function Choice({ name, set, width = 300, onClear, children }: { name: string; set: string | undefined; width?: number; onClear: () => void; children: (close: () => void) => ReactNode }) {
  const { open, setOpen, anchor, panel, style } = usePopover<HTMLButtonElement>(width);
  return (
    <span className={chip + (set ? on : off) + ' p-0'}>
      <button ref={anchor} type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)} className={'flex h-full min-w-0 items-center gap-1 ' + (set ? 'pl-2.5' : 'px-2.5')}>
        <span className="min-w-0 truncate">{set ?? name}</span>
        {!set && <ChevronDownIcon size={14} />}
      </button>
      {set && (
        <button type="button" aria-label={t('Take off {name}', { name })} onClick={onClear} className="flex h-full items-center pr-2 pl-1 text-fg-2 hover:text-fg">
          <CloseIcon size={12} strokeWidth={2} />
        </button>
      )}
      {open && (
        <div ref={panel} role="dialog" aria-label={name} style={style} className="fixed z-40 max-h-[calc(100dvh-16px)] max-w-[calc(100vw-16px)] overflow-y-auto rounded-xl bg-panel-2 p-1.5 text-[14px] font-normal text-fg shadow-pop">
          {children(() => setOpen(false))}
        </div>
      )}
    </span>
  );
}

/** One choice in a chip's panel, with a tick on the one chosen. */
function Option({ label, chosen, detail, picture, onPick }: { label: string; chosen?: boolean; detail?: string | undefined; picture?: ReactNode; onPick: () => void }) {
  return (
    <button type="button" onClick={onPick} className="flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-1 text-left hover:bg-hover">
      {picture}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        {detail && <span className="truncate text-[12px] text-fg-3">{detail}</span>}
      </span>
      {chosen && <CheckIcon size={15} className="flex-none" />}
    </button>
  );
}

const input = 'h-9 w-full min-w-0 rounded-lg border border-line-strong bg-transparent px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';

/** Who it is from or to: typed, or one of the people offered for what is typed (before anything is, those written to most). */
function PersonPanel({ current, onPick }: { current: string; onPick: (value: string) => void }) {
  const [text, setText] = useState(current);
  const [lookup, setLookup] = useState(current.trim());
  useEffect(() => {
    const timer = setTimeout(() => setLookup(text.trim()), 200);
    return () => clearTimeout(timer);
  }, [text]);
  const people = useQuery({
    queryKey: ['recipients', lookup ? 'q' : 'frequent', lookup],
    queryFn: () => (lookup ? recipientsApi.suggest(lookup) : recipientsApi.frequent()),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  }).data?.filter((p) => p.group === undefined) ?? [];
  function submit(event: FormEvent) {
    event.preventDefault();
    onPick(text.trim());
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-1">
      <input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={t('Name or address')} aria-label={t('Name or address')} className={input} />
      {people.slice(0, 8).map((p) => (
        <Option
          key={p.address}
          label={p.name ?? p.address}
          detail={p.name && p.name.toLowerCase() !== p.address ? p.address : undefined}
          chosen={p.address.toLowerCase() === current.toLowerCase()}
          picture={<Avatar name={p.name ?? ''} address={p.address} src={p.pictures} size={26} />}
          onPick={() => onPick(p.address)}
        />
      ))}
    </form>
  );
}

/** Words for one field (the subject). */
function WordsPanel({ current, label, onPick }: { current: string; label: string; onPick: (value: string) => void }) {
  const [text, setText] = useState(current);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onPick(text.trim());
      }}
      className="flex gap-2 p-1"
    >
      <input autoFocus value={text} onChange={(e) => setText(e.target.value)} aria-label={label} placeholder={t('Words in the subject')} className={input} />
      <PrimaryButton type="submit" className="h-9 flex-none">
        {t('Search')}
      </PrimaryButton>
    </form>
  );
}

/** When it came: so far back, or between two days. */
function DatePanel({ fields, onPick }: { fields: SearchFields; onPick: (since: string, until: string) => void }) {
  const preset = !fields.until ? PAST.find((days) => (days === 0 ? '' : daysAgo(days)) === fields.since) : undefined;
  const [since, setSince] = useState(preset === undefined ? fields.since : '');
  const [until, setUntil] = useState(preset === undefined ? fields.until : '');
  const backwards = since !== '' && until !== '' && since > until;
  return (
    <div className="flex flex-col">
      {PAST.map((days) => (
        <Option key={days} label={pastLabel(days)} chosen={preset === days} onPick={() => onPick(days === 0 ? '' : daysAgo(days), '')} />
      ))}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!backwards && (since || until)) onPick(since, until);
        }}
        className="mt-1 flex flex-col gap-2 border-t border-line p-2"
      >
        <span className="text-[13px] text-fg-3">{t('Between days…')}</span>
        <div className="flex gap-2">
          <input type="date" aria-label={t('From date')} value={since} max={until || undefined} onChange={(e) => setSince(e.target.value)} className={input} />
          <input type="date" aria-label={t('To date')} value={until} min={since || undefined} onChange={(e) => setUntil(e.target.value)} className={input} />
        </div>
        {backwards && <p role="alert" className="text-[13px] text-fg-2">{t('The first date is after the last.')}</p>}
        <PrimaryButton type="submit" disabled={backwards || (!since && !until)} className="h-9">
          {t('Search')}
        </PrimaryButton>
      </form>
    </div>
  );
}

/**
 * The ways to narrow a search, as a row of chips under the search box: who it is from or to, when, whether it
 * has files, is unread, mentions the reader or is flagged, its tag, folder, account, subject and size. Each writes the
 * search text, which stays in the box to change by hand, and each change searches again.
 */
export function SearchChips({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  const f = readSearch(value);
  const change = (patch: Partial<SearchFields>) => onChange(buildSearch({ ...f, ...patch }));
  const accounts = useAccounts().data ?? [];
  const mailboxes = useMailboxes().data ?? [];
  const tags = useTags().data?.tags ?? [];
  const folders = [...new Set(mailboxes.filter((m) => !m.role).map((m) => m.name))].sort((a, b) => a.localeCompare(b));
  const sizes: [SearchFields['sizeOp'], string][] = [['larger', '1'], ['larger', '5'], ['larger', '10'], ['larger', '25'], ['smaller', '1']];
  return (
    <div role="group" aria-label={t('Narrow the search')} className="flex flex-none gap-2 overflow-x-auto px-4 pb-2 [scrollbar-width:none]">
      <Choice name={t('From')} set={f.from ? t('From: {who}', { who: f.from }) : undefined} onClear={() => change({ from: '' })}>
        {(close) => <PersonPanel current={f.from} onPick={(from) => { close(); change({ from }); }} />}
      </Choice>
      <Choice name={t('Date')} set={dateLabel(f)} width={320} onClear={() => change({ since: '', until: '' })}>
        {(close) => <DatePanel fields={f} onPick={(since, until) => { close(); change({ since, until }); }} />}
      </Choice>
      <Toggle label={t('Attachments')} pressed={f.attachment} icon={<PaperclipIcon size={14} />} onPress={(attachment) => change({ attachment })} />
      <Toggle label={t('Unread')} pressed={f.unread} onPress={(unread) => change({ unread })} />
      <Toggle label={t('Mentions me')} pressed={f.mentioned} icon={<AtIcon size={14} />} onPress={(mentioned) => change({ mentioned })} />
      <Toggle label={t('Flagged')} pressed={f.flagged} onPress={(flagged) => change({ flagged })} />
      <Choice name={t('To')} set={f.to ? t('To: {who}', { who: f.to }) : undefined} onClear={() => change({ to: '' })}>
        {(close) => <PersonPanel current={f.to} onPick={(to) => { close(); change({ to }); }} />}
      </Choice>
      {(tags.length > 0 || f.tag) && (
        <Choice name={t('Tag')} set={f.tag || undefined} width={240} onClear={() => change({ tag: '' })}>
          {(close) => tags.map((tag) => <Option key={tag.id} label={tag.name} chosen={tag.name.toLowerCase() === f.tag.toLowerCase()} onPick={() => { close(); change({ tag: tag.name }); }} />)}
        </Choice>
      )}
      <Choice name={t('Folder')} set={f.folder ? folderLabel(f.folder) : undefined} width={240} onClear={() => change({ folder: '' })}>
        {(close) =>
          ['inbox', 'sent', 'drafts', 'archive', 'trash', 'spam', ...folders].map((folder) => (
            <Option key={folder} label={folderLabel(folder)} chosen={folder.toLowerCase() === f.folder.toLowerCase()} onPick={() => { close(); change({ folder }); }} />
          ))
        }
      </Choice>
      {(accounts.length > 1 || f.account) && (
        <Choice name={t('Account')} set={f.account || undefined} width={280} onClear={() => change({ account: '' })}>
          {(close) => accounts.map((a) => <Option key={a.id} label={a.address} chosen={a.address.toLowerCase() === f.account.toLowerCase()} onPick={() => { close(); change({ account: a.address }); }} />)}
        </Choice>
      )}
      <Choice name={t('Subject')} set={f.subject ? t('Subject: {words}', { words: f.subject }) : undefined} width={320} onClear={() => change({ subject: '' })}>
        {(close) => <WordsPanel current={f.subject} label={t('Subject')} onPick={(subject) => { close(); change({ subject }); }} />}
      </Choice>
      <Choice name={t('Size')} set={sizeLabel(f)} width={220} onClear={() => change({ sizeOp: '', sizeMb: '' })}>
        {(close) =>
          sizes.map(([sizeOp, sizeMb]) => (
            <Option
              key={sizeOp + sizeMb}
              label={sizeLabel({ ...f, sizeOp, sizeMb })!}
              chosen={f.sizeOp === sizeOp && Number(f.sizeMb) === Number(sizeMb)}
              onPick={() => { close(); change({ sizeOp, sizeMb }); }}
            />
          ))
        }
      </Choice>
    </div>
  );
}
