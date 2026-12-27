import { RecipientField } from './RecipientField';
import { FOLDER_COLORS, isLastWeekdayOfMonth, MAX_EVENT_ATTACHMENT_BYTES, parseRecipients, weekdayOf, weekOfMonthOf, type AttendeeStatus, type Calendar, type CalendarEvent } from '@dakiya/shared';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { attachToEvent, eventFileUrl, removeEventFile, useBusy, useCalendarMutations, useCalendars, useCalendarSources, useContacts, useEventMutations, useEvents } from '../lib/api';
import { formatSize } from '../lib/compose';
import { useQueryClient } from '@tanstack/react-query';
import { ScopeSwitcher } from './ScopeSwitcher';
import { CalendarSources } from './CalendarSources';
import { EventCard } from './EventCard';
import {
  ALL_DAY_REMINDERS,
  allOccurrences,
  BIRTHDAYS,
  birthdayEvents,
  dateValue,
  dayNumberOf,
  eventWhen,
  fieldsOf,
  layoutDay,
  layoutRow,
  monthGrid,
  newFields,
  reminderLabel,
  REPEAT_LABEL,
  TIMED_REMINDERS,
  repeatLabel,
  calendarDayOf,
  weekdayPlace,
  WEEKDAY_NAMES,
  toInstants,
  toRepeat,
  type EventFields,
  type Occurrence,
  type RepeatChoice,
} from '../lib/calendar';
import { shortClock } from '../lib/format';
import { BackIcon, BellIcon, CalendarIcon, ChevronDownIcon, ClockIcon, CloseIcon, ContactsIcon, LinkIcon, MenuIcon, NoteIcon, PaperclipIcon, PencilIcon, PinIcon, PlusIcon, RepeatIcon, SettingsIcon } from './icons';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';
import { formatLocale, locale, serverText, t, tn } from '../lib/i18n';
import { colourName } from '../lib/colours';
import { withAs } from '../lib/sign-ins';

type View = 'month' | 'week' | 'day';
const VIEWS: { id: View; label: string }[] = [
  { id: 'month', label: t('Month') },
  { id: 'week', label: t('Week') },
  { id: 'day', label: t('Day') },
];
const WEEKDAYS = [t('Mon'), t('Tue'), t('Wed'), t('Thu'), t('Fri'), t('Sat'), t('Sun')];
const DAY_MS = 86_400_000;
/** Height of one hour in the week and day views, in pixels. */
const HOUR = 48;
/** How many lines of events a day shows in the month view before "more". */
const MONTH_LANES = 3;
const input = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';

/** A line of the event form: an icon in the gutter, the fields beside it. */
function FormRow({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <span title={label} className="flex h-10 w-5 flex-none items-center justify-center text-fg-3">
        {icon}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}
const iconButton = 'flex size-9 flex-none items-center justify-center rounded-lg text-fg-2 hover:bg-hover hover:text-fg';

const addDays = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
const sameDay = (a: Date, b: Date) => dateValue(a) === dateValue(b);
/** The Monday of the week a date is in. */
const weekStart = (date: Date) => addDays(date, -((date.getDay() + 6) % 7));

/** What was remembered about the calendar in this browser. */
function remembered<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function remember(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The choice simply is not kept.
  }
}

/** A calendar's colour as a soft fill that reads in both themes. The colour itself is the user's choice. */
const tint = (color: string, strength = 30) => `color-mix(in srgb, ${color} ${strength}%, var(--dk-panel))`;

/** One event in a month cell or an all-day strip. Bars are filled; a timed event is a dot, its time and its title. */
/** The type under which an event being dragged in the month view carries its key. */
const DRAG_TYPE = 'application/x-dakiya-event';

/** A date moved by whole days on the calendar, keeping its time on the clock (or, for an all-day event, its UTC midnight). */
function shiftDays(date: Date, days: number, allDay: boolean): Date {
  const moved = new Date(date);
  if (allDay) moved.setUTCDate(moved.getUTCDate() + days);
  else moved.setDate(moved.getDate() + days);
  return moved;
}

/** How the reader answered an invitation, as a sentence. */
function answered(status: AttendeeStatus): string {
  return status === 'accepted' ? t('You accepted.') : status === 'declined' ? t('You declined.') : status === 'tentative' ? t('You answered maybe.') : '';
}

function Chip({ occurrence, color, onOpen, squareLeft, squareRight, draggable }: { occurrence: Occurrence; color: string; onOpen: () => void; squareLeft?: boolean; squareRight?: boolean; draggable?: boolean }) {
  const { event } = occurrence;
  const when = eventWhen({ start: occurrence.start.toISOString(), end: occurrence.end.toISOString(), allDay: event.allDay });
  return (
    <button
      type="button"
      title={`${event.title}, ${when}`}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
      draggable={draggable}
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, occurrence.key);
        e.dataTransfer.effectAllowed = 'move';
      }}
      style={occurrence.banner ? { background: tint(color, 34) } : undefined}
      className={
        // 24 pixels tall, the smallest a pointer or finger target should be.
        'flex h-[24px] min-w-0 items-center gap-1.5 px-1.5 text-left text-xs hover:brightness-110 ' +
        (occurrence.banner ? 'text-fg ' : 'text-fg-2 hover:bg-hover ') +
        (squareLeft ? 'rounded-l-none ' : 'rounded-l-md ') +
        (squareRight ? 'rounded-r-none' : 'rounded-r-md')
      }
    >
      {!occurrence.banner && <span className="size-2 flex-none rounded-full" style={{ background: color }} />}
      {!event.allDay && !squareLeft && <span className="flex-none text-fg-3">{shortClock(occurrence.start)}</span>}
      <span className="min-w-0 truncate">{event.title}</span>
      {/* Its name read aloud starts with what is shown, then says when in full. */}
      <span className="sr-only">, {when}</span>
    </button>
  );
}

/** The small month in the side column, for jumping to a date. */
function MiniMonth({ selected, today, onPick }: { selected: Date; today: Date; onPick: (day: Date) => void }) {
  const [shown, setShown] = useState({ year: selected.getFullYear(), month: selected.getMonth() });
  // Follow the main view when it moves to another month.
  useEffect(() => setShown({ year: selected.getFullYear(), month: selected.getMonth() }), [selected]);
  const grid = monthGrid(shown.year, shown.month);
  const step = (by: number) => {
    const next = new Date(shown.year, shown.month + by, 1);
    setShown({ year: next.getFullYear(), month: next.getMonth() });
  };
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1 pl-1.5">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{new Date(shown.year, shown.month, 1).toLocaleDateString(formatLocale(), { month: 'long', year: 'numeric' })}</span>
        <button type="button" aria-label={t('Previous month')} onClick={() => step(-1)} className="flex size-7 items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg">
          <ChevronDownIcon size={14} className="rotate-90" />
        </button>
        <button type="button" aria-label={t('Next month')} onClick={() => step(1)} className="flex size-7 items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg">
          <ChevronDownIcon size={14} className="-rotate-90" />
        </button>
      </div>
      <div className="grid grid-cols-7 text-center text-[11px] text-fg-3">
        {WEEKDAYS.map((name) => (
          <span key={name} className="py-1">
            {name[0]}
          </span>
        ))}
        {grid.map((cell) => {
          const isToday = sameDay(cell, today);
          const chosen = sameDay(cell, selected);
          return (
            <button
              key={cell.getTime()}
              type="button"
              aria-label={cell.toLocaleDateString(formatLocale(), { weekday: 'long', month: 'long', day: 'numeric' })}
              aria-pressed={chosen}
              onClick={() => onPick(cell)}
              className={
                'mx-auto flex size-7 items-center justify-center rounded-full text-xs ' +
                (isToday ? 'bg-primary font-semibold text-on-primary' : chosen ? 'bg-selected text-fg' : cell.getMonth() === shown.month ? 'text-fg-2 hover:bg-hover' : 'text-fg-3 hover:bg-hover')
              }
            >
              {cell.getDate()}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Swatches({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  return (
    <div role="radiogroup" aria-label={t('Colour')} className="flex flex-wrap gap-1.5">
      {FOLDER_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          role="radio"
          aria-checked={value.toLowerCase() === color.toLowerCase()}
          aria-label={colourName(color)}
          onClick={() => onChange(color)}
          style={{ background: color }}
          className={'size-5 rounded-full ' + (value.toLowerCase() === color.toLowerCase() ? 'ring-2 ring-fg ring-offset-2 ring-offset-panel-2' : '')}
        />
      ))}
    </div>
  );
}

/** Adding a calendar, or changing one: its name and colour, bringing a file into it, and deleting it. */
/** How often a calendar from a link may be fetched again. */
const REFRESH_CHOICES = [
  { minutes: 15, label: t('Every 15 minutes') },
  { minutes: 60, label: t('Every hour') },
  { minutes: 360, label: t('Every 6 hours') },
  { minutes: 1440, label: t('Once a day') },
];

function CalendarForm({ calendar, onlyOne, fromLink, onDone }: { calendar?: Calendar; onlyOne: boolean; /** A new calendar kept from a link. */ fromLink?: boolean; onDone: () => void }) {
  const { create, update, remove, importFile, subscribe, refreshLink } = useCalendarMutations();
  const [name, setName] = useState(calendar?.name ?? '');
  const [color, setColor] = useState(calendar?.color ?? FOLDER_COLORS[3]!);
  const [link, setLink] = useState('');
  const [refreshMinutes, setRefreshMinutes] = useState(calendar?.subscription?.refreshMinutes ?? 60);
  const linked = Boolean(fromLink || calendar?.subscription);
  const [confirming, setConfirming] = useState(false);
  const [imported, setImported] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);
  const error = create.error ?? update.error ?? remove.error ?? importFile.error ?? subscribe.error ?? refreshLink.error;
  const busy = create.isPending || update.isPending || remove.isPending || subscribe.isPending;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    if (calendar) update.mutate({ id: calendar.id, name, color, ...(calendar.subscription ? { refreshMinutes } : {}) }, { onSuccess: onDone });
    else if (fromLink) subscribe.mutate({ name, color, url: link.trim(), refreshMinutes }, { onSuccess: onDone });
    else create.mutate({ name, color }, { onSuccess: onDone });
  }

  async function readFile(file: File | undefined) {
    if (!file || !calendar) return;
    setImported(undefined);
    importFile.mutate(
      { ics: await file.text(), calendarId: calendar.id },
      {
        onSuccess: ({ added, updated, simplified }) =>
          setImported(
            added + updated === 0
              ? t('No events were found in that file.')
              : `${tn(added, '{n} event added', '{n} events added')}${updated ? t(', {updated} brought up to date', { updated }) : ''}.${simplified ? t(' {simplified} repeat in a way Dakiya cannot show exactly, and were given a simpler pattern.', { simplified }) : ''}`,
          ),
      },
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2.5 rounded-[10px] bg-panel p-3">
      {fromLink && (
        <>
          <input
            autoFocus
            aria-label={t('The calendar\'s link')}
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://calendar.google.com/…/basic.ics"
            className={input + ' h-9'}
          />
          <p className="text-xs text-fg-3">
            {t('A link to an .ics file, or webcal://. In Google Calendar: the calendar\'s settings, then "Secret address in iCal format" (or the public address of a public calendar). Dakiya keeps a copy, read-only.')}
          </p>
        </>
      )}
      <input autoFocus={!fromLink} aria-label={t('Calendar name')} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={t('Calendar name')} className={input + ' h-9'} />
      <Swatches value={color} onChange={setColor} />
      {linked && (
        <select aria-label={t('How often to fetch it again')} value={refreshMinutes} onChange={(e) => setRefreshMinutes(Number(e.target.value))} className={input + ' h-9'}>
          {REFRESH_CHOICES.map((c) => (
            <option key={c.minutes} value={c.minutes}>
              {c.label}
            </option>
          ))}
        </select>
      )}
      {error && <ErrorNote>{error.message}</ErrorNote>}
      <div className="flex flex-wrap items-center gap-1.5">
        <PrimaryButton type="submit" disabled={busy || !name.trim() || (fromLink === true && !link.trim())} className="h-8 rounded-lg px-3 text-[13px]">
          {subscribe.isPending ? t('Reading the link') : calendar ? t('Save') : t('Add')}
        </PrimaryButton>
        <GhostButton type="button" onClick={onDone} className="h-8 rounded-lg px-2.5 text-[13px]">
          {t('Cancel')}
        </GhostButton>
      </div>
      {calendar?.subscription && (
        <div className="flex flex-col gap-1 border-t border-line pt-2 text-xs text-fg-3">
          <span className="break-all">{t('From {url}', { url: calendar.subscription.url })}</span>
          <span>
            {calendar.subscription.syncedAt ? t('Last fetched {when}', { when: new Date(calendar.subscription.syncedAt).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' }) }) : t('Not fetched yet')}
            {calendar.subscription.error ? `: ${serverText(calendar.subscription.error)}` : '.'}
          </span>
          <button type="button" disabled={refreshLink.isPending} onClick={() => refreshLink.mutate(calendar.id)} className="self-start rounded-md px-1.5 py-1 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
            {refreshLink.isPending ? t('Fetching') : t('Fetch it now')}
          </button>
        </div>
      )}
      {calendar && (
        <div className="flex flex-col items-start gap-1 border-t border-line pt-2 text-[13px]">
          {!calendar.subscription && calendar.access === 'edit' && (
            <button type="button" disabled={importFile.isPending} onClick={() => fileInput.current?.click()} className="rounded-md px-1.5 py-1 text-fg-2 hover:bg-hover hover:text-fg">
              {importFile.isPending ? t('Importing') : t('Import a calendar file (.ics) into it')}
            </button>
          )}
          <a href={withAs(`/api/calendar/calendars/${calendar.id}/export`)} download className="rounded-md px-1.5 py-1 text-fg-2 hover:bg-hover hover:text-fg">
            {t('Download it as a calendar file (.ics)')}
          </a>
          <input
            ref={fileInput}
            type="file"
            accept=".ics,text/calendar"
            className="hidden"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              void readFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          {imported && (
            <span role="status" className="px-1.5 text-fg-3">
              {imported}
            </span>
          )}
          {calendar.syncedWith && (
            <span className="px-1.5 text-fg-3">
              {t('Kept in step with {name} ({account}). Its name and colour here are your own; to remove it, disconnect the account under Calendar accounts.', { name: calendar.syncedWith.name, account: calendar.syncedWith.account })}
            </span>
          )}
          {(!onlyOne || calendar.subscription) &&
            !calendar.syncedWith &&
            (confirming ? (
              <span className="flex flex-wrap items-center gap-1 px-1.5 text-fg-3">
                {t('Delete it and all its events?')}
                <button type="button" disabled={remove.isPending} onClick={() => remove.mutate(calendar.id, { onSuccess: onDone })} className="rounded-md px-1.5 py-1 text-fg hover:bg-hover">
                  {t('Delete')}
                </button>
                <button type="button" onClick={() => setConfirming(false)} className="rounded-md px-1.5 py-1 text-fg-2 hover:bg-hover">
                  {t('Keep')}
                </button>
              </span>
            ) : (
              <button type="button" onClick={() => setConfirming(true)} className="rounded-md px-1.5 py-1 text-fg-2 hover:bg-hover hover:text-fg">
                {t('Delete this calendar')}
              </button>
            ))}
        </div>
      )}
    </form>
  );
}

/** What the event window is working on: a new event, or one date of an existing one. */
/** An event as it would be saved again unchanged: what "this and later dates" keeps of the dates before. */
function seriesInput(event: CalendarEvent) {
  return {
    title: event.title,
    start: event.start,
    end: event.end,
    allDay: event.allDay,
    location: event.location,
    notes: event.notes,
    calendarId: event.calendarId,
    ...(event.reminderMinutes !== undefined ? { reminderMinutes: event.reminderMinutes } : {}),
  };
}

/**
 * Under the guests: when those who use this Dakiya are busy on the event's day, and whether the time chosen
 * clashes. Only times are shown, never what they are doing; guests from elsewhere are not looked up.
 */
function GuestAvailability({ guests, fields }: { guests: string; fields: EventFields }) {
  const parsed = parseRecipients(guests);
  const emails = 'addresses' in parsed ? parsed.addresses.map((a) => a.toLowerCase()) : [];
  const day = /^\d{4}-\d{2}-\d{2}$/.test(fields.startDate) ? new Date(`${fields.startDate}T00:00`) : undefined;
  const found = useBusy(emails, day, day && addDays(day, 1)).data;
  const chosen = toInstants(fields);
  if (!found || Object.keys(found.busy).length === 0) return null;
  const clashes = (spans: { start: string; end: string }[]) =>
    !fields.allDay && !('problem' in chosen) && spans.some((s) => new Date(s.start) < new Date(chosen.end) && new Date(s.end) > new Date(chosen.start));
  return (
    <ul aria-label={t('When guests are busy')} className="flex flex-col gap-0.5 text-[13px]">
      {Object.entries(found.busy).map(([email, spans]) => (
        <li key={email} className={clashes(spans) ? 'text-fg' : 'text-fg-3'}>
          <span className="font-medium">{email}</span>
          {spans.length === 0 ? t(' is free that day') : t(': busy {value}', { value: spans.map((s) => `${shortClock(new Date(s.start))}–${shortClock(new Date(s.end))}`).join(', ') })}
          {clashes(spans) && <span className="font-medium"> {t('· busy at the time you chose')}</span>}
        </li>
      ))}
    </ul>
  );
}

type Editing = { fields: EventFields; event?: undefined; occurrence?: undefined } | { fields: EventFields; event: CalendarEvent; occurrence: Occurrence };

function EventEditor({ editing, calendars, readOnly, onClose }: { editing: Editing; calendars: Calendar[]; readOnly: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);
  const { create, update, remove, skip, occurrence: changeOne } = useEventMutations();
  const { event, occurrence } = editing;
  const [fields, setFields] = useState(editing.fields);
  // The account elsewhere the event's calendar is kept in step with, whose guest list it is.
  const keptBy = calendars.find((c) => c.id === event?.calendarId)?.syncedWith;
  // For a date of a repeating event: change it alone, it and those after, or every date. With guests, every date.
  const canSplit = Boolean(event?.repeat) && !event?.attendees?.length && !event?.organizer;
  const [scope, setScope] = useState<'one' | 'following' | 'all'>(canSplit ? 'one' : 'all');
  const [problem, setProblem] = useState<string>();
  // Files picked to attach, and attached ones to take off: both happen when the event is saved.
  const [pending, setPending] = useState<File[]>([]);
  const [dropped, setDropped] = useState<string[]>([]);
  const [sendingFiles, setSendingFiles] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const client = useQueryClient();
  const set = (patch: Partial<EventFields>) => setFields((current) => ({ ...current, ...patch }));
  const saving = create.isPending || update.isPending || changeOne.isPending || sendingFiles;
  const removing = remove.isPending || skip.isPending;
  const error = problem ?? (create.error ?? update.error ?? changeOne.error ?? remove.error ?? skip.error)?.message;
  const done = () => dialogRef.current?.close();
  // The usual choices, plus the event's own reminder when it is an unusual one from an imported calendar.
  const usual = fields.allDay ? ALL_DAY_REMINDERS : TIMED_REMINDERS;
  const reminderChoices =
    fields.reminder !== '' && !usual.some((r) => String(r.minutes) === fields.reminder)
      ? [...usual, { minutes: Number(fields.reminder), label: reminderLabel(Number(fields.reminder), fields.allDay) }]
      : usual;

  /** Attaches the files picked and takes off those dropped, on the event saved. False when one could not be. */
  /** The event a new one became once it was made, should anything after that need another try. */
  const madeId = useRef<string>(undefined);

  async function sendFiles(id: string): Promise<boolean> {
    if (pending.length === 0 && dropped.length === 0) return true;
    setSendingFiles(true);
    try {
      for (const fileId of dropped) await removeEventFile(id, fileId);
      setDropped([]);
      for (const file of pending) {
        await attachToEvent(id, file);
        setPending((left) => left.filter((f) => f !== file));
      }
      return true;
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t('A file could not be attached.'));
      return false;
    } finally {
      setSendingFiles(false);
      void client.invalidateQueries({ queryKey: ['events'] });
    }
  }

  function pick(files: FileList | null) {
    const chosen = [...(files ?? [])];
    const tooBig = chosen.find((f) => f.size > MAX_EVENT_ATTACHMENT_BYTES);
    if (tooBig) setProblem(t('{name} is larger than 10 MB, the most a file on an event can be.', { name: tooBig.name }));
    setPending((current) => [...current, ...chosen.filter((f) => f.size > 0 && f.size <= MAX_EVENT_ATTACHMENT_BYTES)]);
    if (picker.current) picker.current.value = '';
  }

  async function submit(submitted: FormEvent) {
    submitted.preventDefault();
    setProblem(undefined);
    if (!fields.title.trim()) return setProblem(t('Give the event a title.'));
    const instants = toInstants(fields);
    if ('problem' in instants) return setProblem(instants.problem);
    const repeat = toRepeat(fields, event?.repeat);
    if (repeat?.until && new Date(repeat.until).getTime() < new Date(instants.start).getTime()) return setProblem(t('The repeat ends before the event begins.'));
    // Guests are typed as addresses; anything that is not one is pointed out before the invitations go.
    const guests = parseRecipients(fields.guests);
    if ('invalid' in guests) return setProblem(t('"{invalid}" is not an email address.', { invalid: guests.invalid }));
    const body = {
      title: fields.title,
      allDay: fields.allDay,
      location: fields.location,
      notes: fields.notes,
      calendarId: fields.calendarId,
      ...instants,
      ...(repeat ? { repeat } : {}),
      ...(fields.reminder !== '' ? { reminderMinutes: Number(fields.reminder) } : {}),
      // Left out for someone else's event, whose guest list is theirs.
      ...(event?.organizer ? {} : { attendees: guests.addresses.map((email) => ({ email: email.toLowerCase() })) }),
    };
    // The event is saved either way; if the guests could not be told, the window stays open to say so.
    const settle = ({ problem: unsent }: { problem?: string }) => (unsent ? setProblem(serverText(unsent)) : done());
    if (!event) {
      // Already made by an earlier press, when only its files or telling its guests failed: that one is finished.
      if (madeId.current) {
        if (!(await sendFiles(madeId.current))) return;
        return update.mutate({ id: madeId.current, ...body }, { onSuccess: settle });
      }
      if (pending.length === 0) {
        return create.mutate(body, {
          onSuccess: (made) => {
            madeId.current = made.event.id;
            settle(made);
          },
        });
      }
      // With files, the event is made first without its guests, then given its files, then its guests: so the
      // invitations they are sent carry the files.
      const guestsToo = (body.attendees?.length ?? 0) > 0;
      return create.mutate(guestsToo ? { ...body, attendees: [] } : body, {
        onSuccess: async (made) => {
          madeId.current = made.event.id;
          if (!(await sendFiles(made.event.id))) return;
          if (guestsToo) update.mutate({ id: made.event.id, ...body }, { onSuccess: settle });
          else settle(made);
        },
      });
    }
    // Files go on before the change is saved, so any invitation the change sends carries them.
    if (!(await sendFiles(event.id))) return;
    if (!event.repeat || !occurrence) return update.mutate({ id: event.id, ...body }, { onSuccess: settle });

    // A date of a repeating event. `original` is when this date falls in the series, wherever it was moved to.
    const original = occurrence.original ?? occurrence.start;
    if (scope === 'one') {
      return changeOne.mutate(
        { id: event.id, original: original.toISOString(), start: instants.start, end: instants.end, title: fields.title.trim(), location: fields.location.trim(), notes: fields.notes.trim() },
        { onSuccess: done },
      );
    }
    const isFirst = original.getTime() === new Date(event.start).getTime();
    if (scope === 'following' && !isFirst) {
      // The series so far ends the moment before this date; a new one starts here, as the form now says.
      const { count: _count, ...earlier } = event.repeat;
      const ended = { ...seriesInput(event), repeat: { ...earlier, until: new Date(original.getTime() - 1000).toISOString() } };
      const { count: _left, ...later } = repeat ?? event.repeat;
      return update.mutate(
        { id: event.id, ...ended },
        { onSuccess: () => create.mutate({ ...body, repeat: later }, { onSuccess: settle }) },
      );
    }
    // Every date: the change made to this date is made to the first, so the series moves as a whole.
    const shift = new Date(instants.start).getTime() - occurrence.start.getTime();
    const length = new Date(instants.end).getTime() - new Date(instants.start).getTime();
    const seriesStart = new Date(new Date(event.start).getTime() + shift);
    update.mutate({ id: event.id, ...body, start: seriesStart.toISOString(), end: new Date(seriesStart.getTime() + length).toISOString() }, { onSuccess: settle });
  }

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-label={event ? t('Edit event') : t('New event')}
      className="m-auto max-h-[calc(100dvh-32px)] w-[min(600px,calc(100%-32px))] overflow-y-auto rounded-2xl bg-panel-2 p-0 text-fg shadow-pop backdrop:bg-scrim"
    >
      <form onSubmit={submit} className="flex flex-col gap-3 p-6 max-sm:p-4">
        {/* Outside the part switched off for someone who may only look: closing must always work. */}
        <div className="flex items-center gap-2">
          <h2 className="min-w-0 flex-1 text-[13px] text-fg-3">{readOnly ? t('Event') : event ? t('Edit event') : t('New event')}</h2>
          <button type="button" onClick={done} aria-label={t('Close')} className="flex size-8 flex-none items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg">
            <CloseIcon size={14} strokeWidth={1.8} />
          </button>
        </div>
        {/* Someone who may only look gets the same window with nothing in it able to change. */}
        <fieldset disabled={readOnly} className="contents">
        <input
          autoFocus
          aria-label={t('Title')}
          value={fields.title}
          onChange={(e) => set({ title: e.target.value })}
          placeholder={t('Add a title')}
          maxLength={300}
          className="h-12 w-full min-w-0 border-0 border-b border-line bg-transparent px-0 text-[22px] font-semibold tracking-[-0.02em] text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
        />
        {event?.repeat && (
          <p className="rounded-[10px] border border-line-strong px-3 py-2 text-[13px] text-fg-2">
            {t('This event repeats ({value}).', { value: repeatLabel(event.repeat, calendarDayOf(fieldsOf(event)), event.allDay).toLowerCase() })}
            {canSplit ? '' : t(' It has guests, so a change applies to every date and they are all told.')}
          </p>
        )}
        {canSplit && (
          <div role="radiogroup" aria-label={t('Change which dates')} className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-fg-2">
            {(
              [
                ['one', t('This date only')],
                ['following', t('This and later dates')],
                ['all', t('Every date')],
              ] as const
            ).map(([value, label]) => (
              <label key={value} className="flex cursor-pointer items-center gap-1.5">
                <input type="radio" name="scope" checked={scope === value} onChange={() => setScope(value)} className="accent-accent" />
                {label}
              </label>
            ))}
          </div>
        )}
        <FormRow icon={<ClockIcon size={17} />} label={t('When')}>
          <input type="date" aria-label={t('Start date')} required value={fields.startDate} onChange={(e) => set({ startDate: e.target.value, ...(fields.endDate < e.target.value ? { endDate: e.target.value } : {}) })} className={input} />
          {!fields.allDay && <input type="time" aria-label={t('Start time')} required value={fields.startTime} onChange={(e) => set({ startTime: e.target.value })} className={input} />}
          <span className="text-[13px] text-fg-3">to</span>
          {!fields.allDay && <input type="time" aria-label={t('End time')} required value={fields.endTime} onChange={(e) => set({ endTime: e.target.value })} className={input} />}
          <input type="date" aria-label={t('End date')} required value={fields.endDate} onChange={(e) => set({ endDate: e.target.value })} className={input} />
        </FormRow>
        <FormRow icon={<RepeatIcon size={16} />} label={t('Repeat')}>
          <label className="flex h-10 items-center gap-2 pr-2 text-fg-2">
            <input
              type="checkbox"
              checked={fields.allDay}
              // The reminder choices differ for whole days and for times, so a reminder is carried over as the nearest plain one.
              onChange={(e) => set({ allDay: e.target.checked, reminder: fields.reminder === '' ? '' : e.target.checked ? '-540' : '30' })}
              className="size-4 accent-accent"
            />
            {t('All day')}
          </label>
          <select aria-label={t('Repeat')} value={fields.repeat} onChange={(e) => set({ repeat: e.target.value as RepeatChoice | 'keep' })} className={input + ' flex-[1_1_160px]'}>
            {fields.repeat === 'keep' && <option value="keep">{repeatLabel(event?.repeat, calendarDayOf(fields), fields.allDay).split(', until')[0]}</option>}
            {(Object.keys(REPEAT_LABEL) as RepeatChoice[]).map((choice) => (
              <option key={choice} value={choice}>
                {REPEAT_LABEL[choice]}
              </option>
            ))}
          </select>
          {fields.repeat !== 'none' && (
            <label className="flex items-center gap-2 text-[13px] text-fg-3">
              until
              <input type="date" aria-label={t('Repeat until')} value={fields.until} min={fields.startDate} onChange={(e) => set({ until: e.target.value })} className={input} />
            </label>
          )}
        </FormRow>
        {/* Which days of the week, for a weekly repeat; the first date's own day is always among them. */}
        {(fields.repeat === 'weekly' || fields.repeat === 'biweekly') && calendarDayOf(fields) && (
          <div role="group" aria-label={t('Days of the week')} className="flex flex-wrap items-center gap-1 pl-8">
            {[1, 2, 3, 4, 5, 6, 0].map((day) => {
              const own = weekdayOf(calendarDayOf(fields)!);
              const chosen = day === own || fields.weekdays.includes(day);
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={chosen}
                  disabled={day === own}
                  title={day === own ? t('{day}: the day it starts', { day: WEEKDAY_NAMES[day] }) : WEEKDAY_NAMES[day]}
                  onClick={() => set({ weekdays: chosen ? fields.weekdays.filter((d) => d !== day) : [...new Set([...fields.weekdays, own, day])] })}
                  className={'size-8 rounded-full text-[13px] ' + (chosen ? 'bg-selected font-medium text-fg' : 'text-fg-3 hover:bg-hover hover:text-fg')}
                >
                  {WEEKDAY_NAMES[day]![0]}
                </button>
              );
            })}
          </div>
        )}
        {/* For a monthly repeat: the same date, or the same weekday's place in the month. */}
        {fields.repeat === 'monthly' && calendarDayOf(fields) && (
          <div className="flex flex-wrap items-center gap-2 pl-8">
            <select aria-label={t('Monthly on')} value={fields.monthlyBy} onChange={(e) => set({ monthlyBy: e.target.value as EventFields['monthlyBy'] })} className={input + ' flex-[1_1_200px]'}>
              <option value="date">{t('On day {day}', { day: calendarDayOf(fields)!.day })}</option>
              {weekOfMonthOf(calendarDayOf(fields)!) !== -1 && <option value="nth">{t('On')} {weekdayPlace(calendarDayOf(fields)!, weekOfMonthOf(calendarDayOf(fields)!))}</option>}
              {isLastWeekdayOfMonth(calendarDayOf(fields)!) && <option value="last">{t('On')} {weekdayPlace(calendarDayOf(fields)!, -1)}</option>}
            </select>
          </div>
        )}
        <FormRow icon={<BellIcon size={16} />} label={t('Reminder')}>
          <select aria-label={t('Reminder')} value={fields.reminder} onChange={(e) => set({ reminder: e.target.value })} className={input + ' flex-[1_1_160px]'}>
            <option value="">{t('No reminder')}</option>
            {reminderChoices.map((choice) => (
              <option key={choice.minutes} value={choice.minutes}>
                {choice.label}
              </option>
            ))}
          </select>
        </FormRow>
        <FormRow icon={<CalendarIcon size={16} />} label={t('Calendar')}>
          <span className="size-2.5 flex-none rounded-full" style={{ background: calendars.find((c) => c.id === fields.calendarId)?.color }} />
          <select aria-label={t('Calendar')} value={fields.calendarId} onChange={(e) => set({ calendarId: e.target.value })} className={input + ' flex-[1_1_160px]'}>
            {/* Only calendars the user may add to, plus the one the event is in now. */}
            {calendars
              .filter((calendar) => calendar.access === 'edit' || calendar.id === fields.calendarId)
              .map((calendar) => (
                <option key={calendar.id} value={calendar.id}>
                  {calendar.name}
                  {calendar.shared ? t(' (shared)') : calendar.syncedWith ? ` (${calendar.syncedWith.account || calendar.syncedWith.name})` : ''}
                </option>
              ))}
          </select>
        </FormRow>
        {event?.organizer ? (
          <div className="ml-8 flex flex-col gap-1 rounded-[10px] border border-line-strong px-3 py-2 text-[13px] text-fg-2">
            {keptBy ? (
              <span>
                {t('Organised by')} <span className="text-fg">{event.organizer === keptBy.account.toLowerCase() ? t('you') : event.organizer}</span>.{' '}
                {event.myStatus && answered(event.myStatus)} {t('Its guests are kept in {name}; invite or remove people there.', { name: keptBy.name })}
              </span>
            ) : (
              <span>
                {t('Organised by')} <span className="text-fg">{event.organizer}</span>.{' '}
                {event.myStatus && answered(event.myStatus)} {t('Its time and guests are theirs to change; answer it from the event in the calendar.')}
              </span>
            )}
            {(event.attendees ?? []).length > 0 && (
              <span className="text-fg-3">
                {t('Guests: {value}', { value: (event.attendees ?? []).map((a) => `${a.name || a.email}${a.optional ? ' (optional)' : ''}`).join(', ') })}
              </span>
            )}
          </div>
        ) : (
          <div className="relative flex flex-col gap-1.5 pl-8">
            <span title={t('Guests')} className="absolute top-0 left-0 flex h-10 w-5 items-center justify-center text-fg-3">
              <ContactsIcon size={16} />
            </span>
            <RecipientField
              look="box"
              label={t('Guests')}
              value={fields.guests}
              onChange={(guests) => set({ guests })}
              placeholder={t('Guests: email addresses, separated by commas')}
              boxClassName={input}
            />
            <GuestAvailability guests={fields.guests} fields={fields} />
            {fields.guests.trim() && <span className="text-[13px] text-fg-3">{t('Saving sends each guest an invitation by mail, and tells them of later changes or if you delete the event.')}</span>}
            {(event?.attendees ?? []).length > 0 && (
              <ul className="flex flex-col gap-0.5 text-[13px]">
                {(event?.attendees ?? []).map((guest) => (
                  <li key={guest.email} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-fg-2">{guest.name ? `${guest.name} (${guest.email})` : guest.email}</span>
                    <span className={'flex-none ' + (guest.status === 'accepted' ? 'text-fg' : guest.status === 'declined' ? 'text-important' : 'text-fg-3')}>
                      {{ 'needs-action': t('No answer yet'), accepted: t('Accepted'), declined: t('Declined'), tentative: t('Maybe') }[guest.status]}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <FormRow icon={<PinIcon size={16} />} label={t('Location')}>
          <input aria-label={t('Location')} value={fields.location} onChange={(e) => set({ location: e.target.value })} placeholder={t('Add a place or a meeting link')} className={input + ' flex-1'} />
        </FormRow>
        <FormRow icon={<NoteIcon size={16} />} label={t('Notes')}>
          <textarea aria-label={t('Notes')} rows={4} value={fields.notes} onChange={(e) => set({ notes: e.target.value })} placeholder={t('Add notes')} className={input + ' h-auto flex-1 resize-y py-2'} />
        </FormRow>
        <FormRow icon={<PaperclipIcon size={16} />} label={t('Files')}>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {(event?.attachments ?? []).filter((f) => !dropped.includes(f.id)).map((file) => (
              <span key={file.id} className="flex min-h-9 min-w-0 items-center gap-2 text-[13px]">
                <a href={file.url ?? eventFileUrl(event!.id, file.id)} {...(file.url ? { target: '_blank', rel: 'noopener noreferrer' } : { download: file.name })} className="min-w-0 truncate text-fg hover:underline">
                  {file.name}
                </a>
                {file.size > 0 && <span className="flex-none text-fg-3">{formatSize(file.size)}</span>}
                <button type="button" aria-label={t('Take {name} off', { name: file.name })} onClick={() => setDropped((d) => [...d, file.id])} className={iconButton + ' ml-auto size-8'}>
                  <CloseIcon size={13} strokeWidth={1.8} />
                </button>
              </span>
            ))}
            {pending.map((file, i) => (
              <span key={`${file.name}-${i}`} className="flex min-h-9 min-w-0 items-center gap-2 text-[13px]">
                <span className="min-w-0 truncate text-fg-2">{file.name}</span>
                <span className="flex-none text-fg-3">{t('{value} · added when saved', { value: formatSize(file.size) })}</span>
                <button type="button" aria-label={t('Leave {name} out', { name: file.name })} onClick={() => setPending((p) => p.filter((f) => f !== file))} className={iconButton + ' ml-auto size-8'}>
                  <CloseIcon size={13} strokeWidth={1.8} />
                </button>
              </span>
            ))}
            <input ref={picker} type="file" multiple hidden onChange={(e) => pick(e.target.files)} />
            <GhostButton type="button" onClick={() => picker.current?.click()} className="h-9 self-start rounded-[9px] border border-line-strong px-3 text-[13px]">
              {t('Attach files')}
            </GhostButton>
          </div>
        </FormRow>
        </fieldset>
        {error && <ErrorNote>{error}</ErrorNote>}
        <div className={'flex-wrap items-center gap-2 ' + (readOnly ? 'hidden' : 'flex')}>
          <PrimaryButton type="submit" disabled={saving || removing} className="h-9 rounded-[9px] px-4">
            {saving ? t('Saving') : event ? t('Save changes') : t('Add event')}
          </PrimaryButton>
          <GhostButton type="button" onClick={done} className="h-9 rounded-[9px] px-3">
            {t('Cancel')}
          </GhostButton>
          <span className="flex-1" />
          {event && event.repeat && (
            <GhostButton type="button" disabled={removing} onClick={() => skip.mutate({ id: event.id, start: (occurrence.original ?? occurrence.start).toISOString() }, { onSuccess: done })} className="h-9 rounded-[9px] px-3">
              {t('Delete this date')}
            </GhostButton>
          )}
          {event && (
            <GhostButton type="button" disabled={removing} onClick={() => remove.mutate(event.id, { onSuccess: done })} className="h-9 rounded-[9px] px-3">
              {event.repeat ? t('Delete every date') : t('Delete')}
            </GhostButton>
          )}
        </div>
      </form>
    </dialog>
  );
}

interface GridProps {
  items: Occurrence[];
  colorOf: (occurrence: Occurrence) => string;
  today: Date;
  onOpen: (occurrence: Occurrence) => void;
  onNew: (day: Date, hour?: number) => void;
  onShowDay: (day: Date) => void;
  /** Moves a date to a new time, by dragging. Absent where nothing may be moved. */
  onMove?: ((occurrence: Occurrence, start: Date, end: Date) => void) | undefined;
}

/** Six weeks, each a row of days with its events laid over it. */
function MonthView({ year, month, ...props }: GridProps & { year: number; month: number }) {
  const grid = monthGrid(year, month);
  const weeks = Array.from({ length: 6 }, (_, w) => grid.slice(w * 7, w * 7 + 7));
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-line">
      <div className="grid flex-none grid-cols-7 border-b border-line text-center text-[11px] tracking-wide text-fg-3 uppercase">
        {WEEKDAYS.map((name) => (
          <span key={name} className="py-1.5">
            {name}
          </span>
        ))}
      </div>
      <div className="grid min-h-0 flex-1 grid-rows-6 divide-y divide-line">
        {weeks.map((week) => {
          const segments = layoutRow(props.items, week[0]!);
          const shown = segments.filter((s) => s.lane < MONTH_LANES);
          // How many events each day has beyond the lines that fit.
          const hidden = week.map((_, column) => segments.filter((s) => s.lane >= MONTH_LANES && s.column <= column && column < s.column + s.span).length);
          return (
            <div key={week[0]!.getTime()} className="relative min-h-[84px]">
              <div className="absolute inset-0 grid grid-cols-7 divide-x divide-line">
                {week.map((day) => (
                  <button
                    key={day.getTime()}
                    type="button"
                    aria-label={t('New event on {day}', { day: day.toLocaleDateString(locale(), { weekday: 'long', month: 'long', day: 'numeric' }) })}
                    onClick={() => props.onNew(day)}
                    // An event dragged here moves to this day, at the same time of day.
                    onDragOver={(e) => props.onMove && e.dataTransfer.types.includes(DRAG_TYPE) && e.preventDefault()}
                    onDrop={(e) => {
                      const occurrence = props.items.find((o) => o.key === e.dataTransfer.getData(DRAG_TYPE));
                      if (!occurrence || !props.onMove) return;
                      e.preventDefault();
                      const first = occurrence.event.allDay ? new Date(occurrence.start.getUTCFullYear(), occurrence.start.getUTCMonth(), occurrence.start.getUTCDate()) : occurrence.start;
                      const days = dayNumberOf(day) - dayNumberOf(first);
                      if (days !== 0) props.onMove(occurrence, shiftDays(occurrence.start, days, occurrence.event.allDay), shiftDays(occurrence.end, days, occurrence.event.allDay));
                    }}
                    className="hover:bg-hover"
                  />
                ))}
              </div>
              <div className="pointer-events-none relative grid grid-cols-7 gap-y-0.5 pb-1" style={{ gridTemplateRows: `28px repeat(${MONTH_LANES + 1}, 24px)` }}>
                {week.map((day, column) => (
                  <div key={day.getTime()} className="flex items-center justify-center" style={{ gridColumn: column + 1, gridRow: 1 }}>
                    <button
                      type="button"
                      title={t('Show this day')}
                      onClick={() => props.onShowDay(day)}
                      className={
                        // 24 pixels each way, the smallest a pointer or finger target should be.
                        'pointer-events-auto flex h-[24px] min-w-[24px] items-center justify-center rounded-full px-1.5 text-xs hover:bg-selected ' +
                        (sameDay(day, props.today) ? 'bg-primary font-semibold text-on-primary hover:bg-primary' : day.getMonth() === month ? 'text-fg-2' : 'text-fg-3')
                      }
                    >
                      {day.getDate() === 1 ? day.toLocaleDateString(formatLocale(), { month: 'short', day: 'numeric' }) : day.getDate()}
                    </button>
                  </div>
                ))}
                {shown.map((segment) => (
                  <div
                    key={segment.occurrence.key}
                    className={'pointer-events-auto flex min-w-0 flex-col ' + (segment.fromBefore ? '' : 'pl-1 ') + (segment.toAfter ? '' : 'pr-1')}
                    style={{ gridColumn: `${segment.column + 1} / span ${segment.span}`, gridRow: segment.lane + 2 }}
                  >
                    <Chip
                      occurrence={segment.occurrence}
                      color={props.colorOf(segment.occurrence)}
                      onOpen={() => props.onOpen(segment.occurrence)}
                      squareLeft={segment.fromBefore}
                      squareRight={segment.toAfter}
                      draggable={Boolean(props.onMove)}
                    />
                  </div>
                ))}
                {hidden.map(
                  (count, column) =>
                    count > 0 && (
                      <button
                        key={column}
                        type="button"
                        onClick={() => props.onShowDay(week[column]!)}
                        className="pointer-events-auto mx-1 truncate rounded-md px-1.5 text-left text-xs text-fg-3 hover:bg-hover hover:text-fg"
                        style={{ gridColumn: column + 1, gridRow: MONTH_LANES + 2 }}
                      >
                        {count} more
                      </button>
                    ),
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** One day or seven, hour by hour, with all-day events in a strip above. */
function TimeView({ start, days, ...props }: GridProps & { start: Date; days: number }) {
  const columns = Array.from({ length: days }, (_, i) => addDays(start, i));
  const banners = layoutRow(props.items.filter((o) => o.banner), start, days);
  const lanes = Math.max(0, ...banners.map((s) => s.lane + 1));
  const scroller = useRef<HTMLDivElement>(null);
  // Open on the working day rather than at midnight.
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 7 * HOUR;
  }, []);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const template = { gridTemplateColumns: `52px repeat(${days}, minmax(0, 1fr))` };

  // Dragging an event: by its body to move it (across days too), by its lower edge to change when it ends.
  const [drag, setDrag] = useState<{ key: string; mode: 'move' | 'resize'; x: number; y: number; dx: number; dy: number; width: number }>();
  const justDragged = useRef(false);
  const snap = (dy: number) => Math.round(((dy / HOUR) * 60) / 15) * 15;
  const moved = (d: NonNullable<typeof drag>) => Math.abs(d.dx) > 4 || Math.abs(d.dy) > 4;
  const startDrag = (e: React.PointerEvent<HTMLElement>, key: string, mode: 'move' | 'resize') => {
    if (!props.onMove || e.button !== 0) return;
    e.stopPropagation();
    const column = (e.currentTarget.closest('[data-day-column]') as HTMLElement | null)?.getBoundingClientRect().width ?? 1;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ key, mode, x: e.clientX, y: e.clientY, dx: 0, dy: 0, width: column });
  };
  const followDrag = (e: React.PointerEvent) => setDrag((d) => (d ? { ...d, dx: e.clientX - d.x, dy: e.clientY - d.y } : d));
  const endDrag = (occurrence: Occurrence) => {
    const d = drag;
    setDrag(undefined);
    if (!d || !props.onMove || !moved(d)) return;
    justDragged.current = true;
    const minutes = snap(d.dy);
    if (d.mode === 'resize') {
      const end = new Date(occurrence.end.getTime() + minutes * 60_000);
      // At least a quarter of an hour long.
      if (end.getTime() - occurrence.start.getTime() >= 15 * 60_000) props.onMove(occurrence, occurrence.start, end);
      return;
    }
    const days = Math.round(d.dx / d.width);
    const start = shiftDays(occurrence.start, days, false);
    start.setMinutes(start.getMinutes() + minutes);
    if (start.getTime() !== occurrence.start.getTime()) props.onMove(occurrence, start, new Date(start.getTime() + occurrence.end.getTime() - occurrence.start.getTime()));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-line">
      <div className="grid flex-none border-b border-line" style={template}>
        <span />
        {columns.map((day) => (
          <button key={day.getTime()} type="button" onClick={() => props.onShowDay(day)} className="flex flex-col items-center gap-0.5 py-1.5 hover:bg-hover">
            <span className="text-[11px] tracking-wide text-fg-3 uppercase">{WEEKDAYS[(day.getDay() + 6) % 7]}</span>
            <span className={'flex size-7 items-center justify-center rounded-full text-[13px] ' + (sameDay(day, props.today) ? 'bg-primary font-semibold text-on-primary' : 'text-fg-2')}>{day.getDate()}</span>
          </button>
        ))}
        {lanes > 0 && (
          <>
            <span className="self-center pr-2 text-right text-[11px] text-fg-3" style={{ gridColumn: 1, gridRow: `2 / span ${lanes}` }}>
              {t('All day')}
            </span>
            {banners.map((segment) => (
              <div
                key={segment.occurrence.key}
                className={'flex min-w-0 flex-col pb-0.5 ' + (segment.fromBefore ? '' : 'pl-1 ') + (segment.toAfter ? '' : 'pr-1')}
                style={{ gridColumn: `${segment.column + 2} / span ${segment.span}`, gridRow: segment.lane + 2 }}
              >
                <Chip occurrence={segment.occurrence} color={props.colorOf(segment.occurrence)} onOpen={() => props.onOpen(segment.occurrence)} squareLeft={segment.fromBefore} squareRight={segment.toAfter} />
              </div>
            ))}
          </>
        )}
      </div>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        <div className="relative grid" style={{ ...template, height: 24 * HOUR }}>
          <div className="relative">
            {Array.from({ length: 23 }, (_, h) => (
              <span key={h} className="absolute right-2 -translate-y-1/2 text-[11px] text-fg-3" style={{ top: (h + 1) * HOUR }}>
                {shortClock(new Date(2000, 0, 1, h + 1))}
              </span>
            ))}
          </div>
          {columns.map((day) => {
            const blocks = layoutDay(props.items, day);
            return (
              <div
                key={day.getTime()}
                data-day-column=""
                role="button"
                tabIndex={-1}
                aria-label={t('New event on {day}', { day: day.toLocaleDateString(locale(), { weekday: 'long', month: 'long', day: 'numeric' }) })}
                onClick={(e) => {
                  const offset = e.clientY - e.currentTarget.getBoundingClientRect().top;
                  props.onNew(day, Math.min(23, Math.max(0, Math.floor(offset / HOUR))));
                }}
                className="relative cursor-pointer border-l border-line"
                // A faint line at every hour.
                style={{ backgroundImage: 'linear-gradient(to bottom, var(--dk-line) 1px, transparent 1px)', backgroundSize: `100% ${HOUR}px` }}
              >
                {blocks.map((block) => {
                  const color = props.colorOf(block.occurrence);
                  const { event } = block.occurrence;
                  const dragging = drag?.key === block.occurrence.key && moved(drag) ? drag : undefined;
                  const shiftY = dragging?.mode === 'move' ? (snap(dragging.dy) / 60) * HOUR : 0;
                  const shiftX = dragging?.mode === 'move' ? Math.round(dragging.dx / dragging.width) * dragging.width : 0;
                  const grow = dragging?.mode === 'resize' ? (snap(dragging.dy) / 60) * HOUR : 0;
                  return (
                    <button
                      key={block.occurrence.key}
                      type="button"
                      title={`${event.title}, ${shortClock(block.occurrence.start)} – ${shortClock(block.occurrence.end)}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        // The click that ends a drag does not also open the event.
                        if (justDragged.current) {
                          justDragged.current = false;
                          return;
                        }
                        props.onOpen(block.occurrence);
                      }}
                      onPointerDown={(e) => startDrag(e, block.occurrence.key, 'move')}
                      onPointerMove={followDrag}
                      onPointerUp={() => endDrag(block.occurrence)}
                      onPointerCancel={() => setDrag(undefined)}
                      className={
                        'absolute flex touch-none flex-col overflow-hidden rounded-md border-l-[3px] px-1.5 py-0.5 text-left text-xs hover:brightness-110 ' +
                        (dragging ? 'z-20 opacity-90 shadow-pop' : '') +
                        (props.onMove ? ' cursor-grab active:cursor-grabbing' : '')
                      }
                      style={{
                        top: (block.top / 60) * HOUR,
                        height: Math.max((block.height / 60) * HOUR - 2 + grow, 18),
                        transform: shiftX || shiftY ? `translate(${shiftX}px, ${shiftY}px)` : undefined,
                        left: `calc(${(block.column / block.columns) * 100}% + 2px)`,
                        width: `calc(${100 / block.columns}% - 4px)`,
                        background: tint(color, 30),
                        borderColor: color,
                      }}
                    >
                      <span className="truncate font-medium text-fg">{event.title}</span>
                      {block.height >= 45 && (
                        <span className="truncate text-fg-2">
                          {shortClock(block.occurrence.start)} – {shortClock(block.occurrence.end)}
                        </span>
                      )}
                      {props.onMove && (
                        <span
                          aria-hidden="true"
                          onPointerDown={(e) => startDrag(e, block.occurrence.key, 'resize')}
                          className="absolute right-0 bottom-0 left-0 h-1.5 cursor-ns-resize"
                        />
                      )}
                    </button>
                  );
                })}
                {sameDay(day, now) && (
                  <span className="pointer-events-none absolute right-0 left-0 z-10 flex items-center" style={{ top: ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR }}>
                    <span className="-ml-1 size-2 rounded-full bg-important" />
                    <span className="h-px flex-1 bg-important" />
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** What a search found, as a list by date. */
function SearchResults({ items, colorOf, onOpen, query }: { items: Occurrence[]; colorOf: (o: Occurrence) => string; onOpen: (o: Occurrence) => void; query: string }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto rounded-xl border border-line">
      {items.length === 0 && <p className="p-5 text-fg-3">{t('No events match "{query}" between a year ago and two years from now.', { query })}</p>}
      {items.slice(0, 300).map((occurrence) => (
        <button key={occurrence.key} type="button" onClick={() => onOpen(occurrence)} className="flex items-center gap-3 border-b border-line px-4 py-2.5 text-left last:border-b-0 hover:bg-hover">
          <span className="size-2.5 flex-none rounded-full" style={{ background: colorOf(occurrence) }} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-medium">{occurrence.event.title}</span>
            {occurrence.event.location && <span className="truncate text-[13px] text-fg-3">{occurrence.event.location}</span>}
          </span>
          <span className="flex-none text-right text-[13px] text-fg-3">
            {eventWhen({ start: occurrence.start.toISOString(), end: occurrence.end.toISOString(), allDay: occurrence.event.allDay })}
            {occurrence.start.getFullYear() !== new Date().getFullYear() && `, ${occurrence.start.getFullYear()}`}
          </span>
        </button>
      ))}
    </div>
  );
}

interface CalendarGroup {
  key: string;
  /** What the group is called in the switcher: an account's address, or "In Dakiya". */
  label: string;
  /** Said beside it: where the account is. */
  detail?: string;
  calendars: Calendar[];
}

/** Calendars side by side by where they come from: Dakiya, each account kept in step, shared, from links. */
function calendarGroups(calendars: Calendar[]): CalendarGroup[] {
  const groups = new Map<string, CalendarGroup>();
  for (const calendar of calendars) {
    const [key, label, detail] = calendar.syncedWith
      ? [calendar.syncedWith.sourceId, calendar.syncedWith.account || calendar.syncedWith.name, calendar.syncedWith.name]
      : calendar.subscription
        ? ['links', t('From links')]
        : calendar.shared && calendar.id !== BIRTHDAYS.id
          ? ['shared', t('Shared with you')]
          : ['dakiya', t('In Dakiya')];
    if (!groups.has(key)) groups.set(key, { key, label, ...(detail ? { detail } : {}), calendars: [] });
    groups.get(key)!.calendars.push(calendar);
  }
  const order = (key: string) => (key === 'dakiya' ? 0 : key === 'shared' ? 2 : key === 'links' ? 3 : 1);
  return [...groups.values()].sort((a, b) => order(a.key) - order(b.key));
}

/** The calendar, filling the window: a month, week or day, with the user's calendars down the side. */
export function CalendarPage({ onClose, readOnly, mayConnect }: {
  onClose: () => void;
  /** The user's role lets them look but not change. */
  readOnly: boolean;
  /** The user's role lets them connect calendar accounts and add calendars from links. */
  mayConnect: boolean;
}) {
  const today = useMemo(() => new Date(), []);
  const [view, setView] = useState<View>(() => remembered<View>('dakiya.calendar.view', 'month'));
  const [cursor, setCursor] = useState(today);
  const [hidden, setHidden] = useState<string[]>(() => remembered<string[]>('dakiya.calendar.hidden', []));
  // Every calendar ('all'), or the calendars of one account (a group's key), as chosen in the header.
  const [scope, setScope] = useState<string>(() => remembered<string>('dakiya.calendar.scope', 'all'));
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<Editing>();
  // 'new' while adding a calendar, a calendar id while changing one.
  const [calendarForm, setCalendarForm] = useState<string>();
  const [sideOpen, setSideOpen] = useState(false);
  // The calendar accounts window, open; and what coming back from Google's sign-in said.
  const [accounts, setAccounts] = useState<{ google?: string } | undefined>(() => {
    const google = new URLSearchParams(location.search).get('google');
    return google ? { google } : undefined;
  });
  useEffect(() => {
    if (new URLSearchParams(location.search).has('google')) history.replaceState(history.state, '', '/calendar');
  }, []);
  // Asking for the calendar accounts connects the calendars of Microsoft mailboxes that can be; new ones then show.
  const client = useQueryClient();
  const calendarSources = useCalendarSources(!readOnly && mayConnect).data;
  const sourceIds = (calendarSources?.sources ?? []).map((s) => s.id).join(',');
  useEffect(() => {
    if (!sourceIds) return;
    void client.invalidateQueries({ queryKey: ['calendars'] });
    void client.invalidateQueries({ queryKey: ['events'] });
  }, [sourceIds, client]);
  const awaiting = calendarSources?.awaitingPermission ?? [];
  // "Choose calendars…" in the header's switcher: the ticks down the side, opened on a narrow screen and brought into view.
  const calendarList = useRef<HTMLElement>(null);
  const chooseCalendars = () => {
    setSideOpen(true);
    requestAnimationFrame(() => {
      calendarList.current?.scrollIntoView({ block: 'nearest' });
      calendarList.current?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.focus();
    });
  };
  const contactList = useContacts().data;
  // Contacts' birthdays are shown as a calendar of their own, when anyone has one.
  const birthdays = useMemo(() => birthdayEvents(contactList ?? []), [contactList]);
  const ownCalendars = useCalendars().data;
  const calendars = useMemo(() => [...(ownCalendars ?? []), ...(birthdays.length > 0 ? [BIRTHDAYS] : [])], [ownCalendars, birthdays]);
  const groups = useMemo(() => calendarGroups(calendars), [calendars]);
  // A scope whose account was disconnected is every calendar again.
  const scoped = groups.find((g) => g.key === scope);
  const shownGroups = scoped ? [scoped] : groups;
  useEffect(() => remember('dakiya.calendar.view', view), [view]);
  useEffect(() => remember('dakiya.calendar.hidden', hidden), [hidden]);
  useEffect(() => remember('dakiya.calendar.scope', scope), [scope]);

  // Escape closes the calendar, unless a window on top of it is open and takes the key itself.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open], [role="dialog"]')) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const searching = search.trim().length > 0;
  // What is on screen, and so what has to be loaded.
  const span = useMemo(() => {
    if (searching) return { from: addDays(today, -365), to: addDays(today, 730) };
    if (view === 'month') {
      const grid = monthGrid(cursor.getFullYear(), cursor.getMonth());
      return { from: grid[0]!, to: addDays(grid[41]!, 1) };
    }
    const from = view === 'week' ? weekStart(cursor) : new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate());
    return { from, to: addDays(from, view === 'week' ? 7 : 1) };
  }, [searching, view, cursor, today]);
  // A day of slack either side, so all-day events (kept in UTC) at the edges are not missed.
  const loadFrom = useMemo(() => new Date(span.from.getTime() - DAY_MS), [span]);
  const loadTo = useMemo(() => new Date(span.to.getTime() + DAY_MS), [span]);
  const stored = useEvents(loadFrom, loadTo).data;
  const events = useMemo(() => [...(stored ?? []), ...birthdays], [stored, birthdays]);

  const items = useMemo(() => {
    const inScope = scoped ? new Set(scoped.calendars.map((c) => c.id)) : undefined;
    const visible = events.filter((event) => !hidden.includes(event.calendarId) && (!inScope || inScope.has(event.calendarId)));
    const first = dayNumberOf(span.from);
    const last = dayNumberOf(span.to) - 1;
    const found = allOccurrences(visible, loadFrom, loadTo).filter((o) => o.last >= first && o.first <= last);
    const needle = search.trim().toLowerCase();
    return needle ? found.filter((o) => [o.event.title, o.event.location, o.event.notes].some((text) => text.toLowerCase().includes(needle))) : found;
  }, [events, hidden, scoped, span, loadFrom, loadTo, search]);

  const colorOf = (occurrence: Occurrence) => calendars.find((c) => c.id === occurrence.event.calendarId)?.color ?? FOLDER_COLORS[0]!;
  // New events go in the user's default calendar.
  const firstVisible = calendars.find((c) => c.isDefault) ?? calendars.find((c) => c.access === 'edit');
  const { makeDefault } = useCalendarMutations();
  // A click on an event opens a card beside it; the full form opens from the card's pencil.
  const [card, setCard] = useState<{ occurrence: Occurrence; anchor: DOMRect | undefined }>();
  const lastPointer = useRef<DOMRect>(undefined);
  const open = (occurrence: Occurrence) => setCard({ occurrence, anchor: lastPointer.current });
  // The form shows the date that was clicked, not the first of the series.
  const edit = (occurrence: Occurrence) =>
    setEditing({ fields: fieldsOf({ ...occurrence.event, start: occurrence.start.toISOString(), end: occurrence.end.toISOString() }), event: occurrence.source ?? occurrence.event, occurrence });
  const create = (day: Date, hour?: number) => {
    if (!firstVisible || readOnly) return;
    const fields = newFields(day, firstVisible.id, new Date(), hour);
    // A day picked in the month view is most often a whole-day entry; a time picked in the week view is not.
    setEditing({ fields: hour === undefined && view === 'month' ? { ...fields, allDay: true } : fields });
  };
  const showDay = (day: Date) => {
    setCursor(day);
    setView('day');
  };
  const step = (by: number) => setCursor(view === 'month' ? new Date(cursor.getFullYear(), cursor.getMonth() + by, 1) : addDays(cursor, by * (view === 'week' ? 7 : 1)));

  const title = searching
    ? t('Search')
    : view === 'month'
      ? cursor.toLocaleDateString(formatLocale(), { month: 'long', year: 'numeric' })
      : view === 'day'
        ? cursor.toLocaleDateString(formatLocale(), { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
        : (() => {
            const from = weekStart(cursor);
            const to = addDays(from, 6);
            const month = (d: Date) => d.toLocaleDateString(formatLocale(), { month: 'short' });
            return from.getMonth() === to.getMonth() ? `${month(from)} ${from.getDate()} – ${to.getDate()}, ${to.getFullYear()}` : `${month(from)} ${from.getDate()} – ${month(to)} ${to.getDate()}, ${to.getFullYear()}`;
          })();

  // Dragging a date to a new time: a one-off event moves (its guests are told); a date of a repeating event moves
  // by itself, unless the event has guests, which opens it to choose. Nothing moves in a calendar only to look at.
  const { update: updateEvent, occurrence: changeOccurrence } = useEventMutations();
  const move = (occurrence: Occurrence, start: Date, end: Date) => {
    const event = occurrence.source ?? occurrence.event;
    const calendar = calendars.find((c) => c.id === event.calendarId);
    if (readOnly || calendar?.access !== 'edit' || event.organizer) return;
    if (!event.repeat) {
      updateEvent.mutate({
        id: event.id,
        title: event.title,
        allDay: event.allDay,
        location: event.location,
        notes: event.notes,
        calendarId: event.calendarId,
        ...(event.reminderMinutes !== undefined ? { reminderMinutes: event.reminderMinutes } : {}),
        start: start.toISOString(),
        end: end.toISOString(),
      });
      return;
    }
    if (event.attendees?.length) return edit(occurrence);
    changeOccurrence.mutate({
      id: event.id,
      original: (occurrence.original ?? occurrence.start).toISOString(),
      start: start.toISOString(),
      end: end.toISOString(),
      // What was already changed about this date (its title, place, notes) stays changed.
      title: occurrence.event.title,
      location: occurrence.event.location,
      notes: occurrence.event.notes,
    });
  };
  const grid: GridProps = { items, colorOf, today, onOpen: open, onNew: create, onShowDay: showDay, onMove: readOnly ? undefined : move };
  let body: ReactNode;
  if (searching) body = <SearchResults items={items} colorOf={colorOf} onOpen={open} query={search.trim()} />;
  else if (view === 'month') body = <MonthView {...grid} year={cursor.getFullYear()} month={cursor.getMonth()} />;
  else body = <TimeView key={view} {...grid} start={span.from} days={view === 'week' ? 7 : 1} />;

  return (
    // Marked as a dialog so the mail shortcuts underneath stay quiet while it is open.
    <div role="dialog" aria-label={t('Calendar')} className="fixed inset-0 z-30 flex bg-bg pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] text-fg">
      {sideOpen && <button type="button" aria-label={t('Close the side panel')} onClick={() => setSideOpen(false)} className="fixed inset-0 z-10 bg-scrim lg:hidden" />}
      <aside className={'z-20 flex w-[272px] flex-none flex-col gap-5 overflow-y-auto bg-bg p-4 max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:shadow-pop ' + (sideOpen ? 'max-lg:flex' : 'max-lg:hidden')}>
        <button type="button" onClick={onClose} className="flex h-10 flex-none items-center gap-2.5 rounded-lg px-2 text-fg-2 hover:bg-hover hover:text-fg">
          <BackIcon size={17} />
          {t('Back to mail')}
        </button>
        <PrimaryButton
          type="button"
          disabled={!firstVisible || readOnly}
          title={readOnly ? t('Your role lets you see the calendar but not change it') : undefined}
          onClick={() => {
            setSideOpen(false);
            create(view === 'month' && cursor.getMonth() !== today.getMonth() ? cursor : view === 'month' ? today : cursor);
          }}
          className="flex h-11 flex-none items-center justify-center gap-2 rounded-xl"
        >
          <PlusIcon size={16} strokeWidth={2} />
          {t('New event')}
        </PrimaryButton>
        <MiniMonth
          selected={cursor}
          today={today}
          onPick={(day) => {
            setCursor(day);
            setSearch('');
          }}
        />

        <section ref={calendarList} className="flex flex-col gap-1">
          <div className="flex items-center pl-1.5">
            <h3 className="min-w-0 flex-1 text-[13px] text-fg-3">{t('Calendars')}</h3>
            <button type="button" hidden={readOnly || !mayConnect} aria-label={t('Calendar accounts')} title={t('Keep the calendars of a Google, Microsoft, iCloud or other account in step')} onClick={() => setAccounts({})} className="flex size-7 items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg">
              <SettingsIcon size={15} />
            </button>
            <button type="button" hidden={readOnly || !mayConnect} aria-label={t('Add a calendar from a link')} title={t('Add a calendar from a link, such as a shared Google calendar')} onClick={() => setCalendarForm('link')} className="flex size-7 items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg">
              <LinkIcon size={15} />
            </button>
            <button type="button" hidden={readOnly} aria-label={t('Add a calendar')} title={t('Add a calendar')} onClick={() => setCalendarForm('new')} className="flex size-7 items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg">
              <PlusIcon size={15} strokeWidth={1.8} />
            </button>
          </div>
          {calendarForm === 'new' && <CalendarForm onlyOne={false} onDone={() => setCalendarForm(undefined)} />}
          {calendarForm === 'link' && <CalendarForm onlyOne={false} fromLink onDone={() => setCalendarForm(undefined)} />}
          {scoped && (
            <p className="flex items-center gap-1 pl-1.5 text-xs text-fg-3">
              <span className="min-w-0 flex-1 truncate">{t('Only {label}', { label: scoped.label })}</span>
              <button type="button" onClick={() => setScope('all')} className="h-6 flex-none rounded-md px-1.5 text-[11px] hover:bg-hover hover:text-fg">
                {t('show all')}
              </button>
            </p>
          )}
          {shownGroups.map((group) => {
            return (
              <div key={group.key} role="group" aria-label={group.label} className="flex flex-col gap-1">
                {shownGroups.length > 1 && (
                  <div className="flex h-7 items-center gap-1 pt-1 pl-1.5">
                    <span className="min-w-0 flex-1 truncate text-xs text-fg-3" title={group.detail ? `${group.detail} · ${group.label}` : group.label}>
                      {group.detail ? `${group.detail} · ${group.label}` : group.label}
                    </span>
                  </div>
                )}
                {group.calendars.map((calendar) =>
                  calendarForm === calendar.id ? (
                    <CalendarForm key={calendar.id} calendar={calendar} onlyOne={calendars.length === 1} onDone={() => setCalendarForm(undefined)} />
                  ) : (
                  <div key={calendar.id} className="group flex h-9 items-center gap-2.5 rounded-lg pr-1 pl-1.5 hover:bg-hover">
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={!hidden.includes(calendar.id)}
                        onChange={(e) => setHidden((current) => (e.target.checked ? current.filter((id) => id !== calendar.id) : [...current, calendar.id]))}
                        style={{ accentColor: calendar.color }}
                        className="size-4 flex-none cursor-pointer"
                      />
                      <span className="min-w-0 truncate">{calendar.name}</span>
                      {calendar.shared && calendar.id !== BIRTHDAYS.id && <span className="flex-none text-[11px] text-fg-3">{calendar.access === 'edit' ? t('shared') : t('shared, view only')}</span>}
                      {calendar.syncedWith && calendar.access === 'view' && <span className="flex-none text-[11px] text-fg-3">{t('view only')}</span>}
                      {calendar.subscription && (
                        <span title={calendar.subscription.error ? serverText(calendar.subscription.error) : t('Kept from {url}', { url: calendar.subscription.url })} className={'flex-none text-[11px] ' + (calendar.subscription.error ? 'text-fg-2' : 'text-fg-3')}>
                          {calendar.subscription.error ? t('link not working') : t('from a link')}
                        </span>
                      )}
                    </label>
                    {calendar.isDefault ? (
                      <span title={t('Your default calendar: new events go here')} className="flex h-7 flex-none items-center px-1 text-[11px] text-fg-3">
                        default
                      </span>
                    ) : (
                      calendar.access === 'edit' &&
                      !readOnly && (
                        <button
                          type="button"
                          title={t('Make this the calendar new events go in')}
                          disabled={makeDefault.isPending}
                          onClick={() => makeDefault.mutate(calendar.id)}
                          className="h-7 flex-none rounded-md px-1.5 text-[11px] text-fg-3 opacity-0 group-hover:opacity-100 hover:bg-selected hover:text-fg focus-visible:opacity-100 max-lg:opacity-100"
                        >
                          {t('make default')}
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      // A shared calendar is the organisation's: an administrator names, colours and removes it.
                      hidden={readOnly || calendar.shared}
                      aria-label={t('Change {name}', { name: calendar.name })}
                      title={t('Rename, recolour, import or delete')}
                      onClick={() => setCalendarForm(calendar.id)}
                      className="flex size-7 flex-none items-center justify-center rounded-md text-fg-3 opacity-60 hover:bg-selected hover:text-fg hover:opacity-100 focus-visible:opacity-100"
                    >
                      <PencilIcon size={13} />
                    </button>
                  </div>
                  ),
                )}
              </div>
            );
          })}
          {awaiting.length > 0 && (
            <button
              type="button"
              title={t('Show the calendar of {value} here too: Microsoft asks for your permission once.', { value: awaiting.map((m) => m.address).join(' and ') })}
              onClick={() => setAccounts({})}
              className="mt-1 self-start rounded-md px-1.5 py-1 text-left text-[13px] text-fg-3 hover:bg-hover hover:text-fg"
            >
              {awaiting.length === 1 ? t('1 more calendar to allow') : t('{length} more calendars to allow', { length: awaiting.length })}
            </button>
          )}
          {hidden.length > 0 && (
            <button type="button" onClick={() => setHidden([])} className="mt-1 self-start rounded-md px-1.5 py-1 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
              {t('Show every calendar')}
            </button>
          )}
        </section>
      </aside>
      {accounts && <CalendarSources googleOutcome={accounts.google} onClose={() => setAccounts(undefined)} />}

      <main
        // Where an event was clicked, so its card opens beside it.
        onPointerDownCapture={(e) => {
          lastPointer.current = (e.target as Element).closest('button, [role="button"]')?.getBoundingClientRect();
        }}
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 p-3 max-sm:p-2 lg:pl-0"
      >
        <header className="flex flex-none flex-wrap items-center gap-x-1.5 gap-y-2">
          <button type="button" aria-label={t('Calendars and dates')} onClick={() => setSideOpen(true)} className={iconButton + ' lg:hidden'}>
            <MenuIcon size={19} />
          </button>
          <GhostButton
            type="button"
            className="h-9 rounded-full border border-line-strong px-4"
            onClick={() => {
              setCursor(today);
              setSearch('');
            }}
          >
            {t('Today')}
          </GhostButton>
          <button type="button" aria-label={t('Previous {view}', { view })} disabled={searching} onClick={() => step(-1)} className={iconButton + ' disabled:opacity-40'}>
            <ChevronDownIcon size={16} className="rotate-90" />
          </button>
          <button type="button" aria-label={t('Next {view}', { view })} disabled={searching} onClick={() => step(1)} className={iconButton + ' disabled:opacity-40'}>
            <ChevronDownIcon size={16} className="-rotate-90" />
          </button>
          <h1 className="min-w-0 flex-[1_1_180px] truncate pl-1.5 text-[20px] font-semibold tracking-[-0.02em]">{title}</h1>
          <input type="search" aria-label={t('Search events')} value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('Search events')} className={input + ' h-9 w-[200px] max-sm:flex-1'} />
          {groups.length > 1 && (
            <ScopeSwitcher
              label={t('Which calendars to show')}
              all={t('All calendars')}
              options={groups.map((g) => ({ key: g.key, label: g.label, ...(g.detail ? { detail: g.detail } : {}), colors: g.calendars.map((c) => c.color) }))}
              value={scoped ? scope : 'all'}
              onChange={setScope}
              more={{ label: t('Choose calendars…'), onPick: chooseCalendars }}
            />
          )}
          <div role="radiogroup" aria-label={t('View')} className="flex flex-none rounded-full border border-line-strong p-0.5">
            {VIEWS.map((option) => (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={view === option.id && !searching}
                onClick={() => {
                  setView(option.id);
                  setSearch('');
                }}
                className={'h-8 rounded-full px-3.5 text-[13px] ' + (view === option.id && !searching ? 'bg-selected text-fg' : 'text-fg-2 hover:text-fg')}
              >
                {option.label}
              </button>
            ))}
          </div>
        </header>
        {body}
      </main>

      {card && (
        <EventCard
          key={card.occurrence.key}
          occurrence={card.occurrence}
          calendar={calendars.find((c) => c.id === card.occurrence.event.calendarId)}
          anchor={card.anchor}
          canEdit={!readOnly && calendars.find((c) => c.id === card.occurrence.event.calendarId)?.access === 'edit' && card.occurrence.event.calendarId !== BIRTHDAYS.id}
          onEdit={() => {
            edit(card.occurrence);
            setCard(undefined);
          }}
          onClose={() => setCard(undefined)}
        />
      )}
      {editing && (
        <EventEditor
          key={editing.occurrence?.key ?? 'new'}
          editing={editing}
          calendars={calendars}
          // An event in a calendar the user was only given sight of opens with nothing in it able to change.
          readOnly={readOnly || calendars.find((c) => c.id === editing.fields.calendarId)?.access === 'view'}
          onClose={() => setEditing(undefined)}
        />
      )}
    </div>
  );
}
