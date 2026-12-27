import type { Calendar } from '@dakiya/shared';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { eventFileUrl, useEventMutations } from '../lib/api';
import { formatSize } from '../lib/compose';
import { reminderLabel, repeatLabel, type Occurrence } from '../lib/calendar';
import { linkify, shortClock } from '../lib/format';
import { BellIcon, CalendarIcon, CloseIcon, ContactsIcon, NoteIcon, PaperclipIcon, PencilIcon, PinIcon, RepeatIcon, TrashIcon, VideoIcon } from './icons';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';
import { formatLocale, t, tn } from '../lib/i18n';

const DAY = 86_400_000;
const WIDTH = 440;

/** A link to join a video call, in the place or the notes: Teams, Meet, Zoom, Webex, Whereby or Jitsi. */
const MEETING = /https?:\/\/(?:[\w-]+\.)*(?:teams\.microsoft\.com|teams\.live\.com|meet\.google\.com|zoom\.us|webex\.com|whereby\.com|meet\.jit\.si)\/[^\s<>"')\]]+/i;

/** When it happens, as two lines: the day or days, then the hours (absent for all day). */
function when(occurrence: Occurrence): [string, string | undefined] {
  const { start, end, event } = occurrence;
  const long = (d: Date, utc: boolean) => d.toLocaleDateString(formatLocale(), { weekday: 'long', month: 'long', day: 'numeric', ...(utc ? { timeZone: 'UTC' } : {}) });
  const short = (d: Date, utc: boolean) => d.toLocaleDateString(formatLocale(), { month: 'short', day: 'numeric', ...(utc ? { timeZone: 'UTC' } : {}) });
  if (event.allDay) {
    // Kept as whole days in UTC, ending at the start of the day after.
    const last = new Date(Math.max(start.getTime(), end.getTime() - DAY));
    return [last.getTime() === start.getTime() ? long(start, true) : `${short(start, true)} – ${short(last, true)}`, undefined];
  }
  if (start.toDateString() === end.toDateString()) return [long(start, false), `${shortClock(start)} – ${shortClock(end)}`];
  return [`${short(start, false)}, ${shortClock(start)} – ${short(end, false)}, ${shortClock(end)}`, undefined];
}

/** Text with its web and email addresses as links. */
function Linked({ text }: { text: string }) {
  return (
    <>
      {linkify(text, true).map((piece, i) =>
        piece.href ? (
          <a key={i} href={piece.href} target="_blank" rel="noopener noreferrer" className="break-all text-fg underline decoration-line-strong underline-offset-2 hover:decoration-fg">
            {piece.text}
          </a>
        ) : (
          <span key={i}>{piece.text}</span>
        ),
      )}
    </>
  );
}

function Row({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex gap-3.5">
      <span className="flex h-5 w-5 flex-none items-center justify-center text-fg-3">{icon}</span>
      <div className="min-w-0 flex-1 text-[13px] leading-5 text-fg-2">{children}</div>
    </div>
  );
}

const ANSWER = { 'needs-action': t('No answer yet'), accepted: t('Going'), declined: t('Not going'), tentative: t('Maybe') } as const;

/**
 * What opens when an event is clicked: a card beside it saying everything about it, with edit and delete for one the
 * reader may change. The full form opens from the pencil.
 */
export function EventCard({
  occurrence,
  calendar,
  anchor,
  canEdit,
  onEdit,
  onClose,
}: {
  occurrence: Occurrence;
  calendar: Calendar | undefined;
  /** Where the event that was clicked is on screen; the card goes beside it. */
  anchor: DOMRect | undefined;
  canEdit: boolean;
  onEdit: () => void;
  onClose: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number }>();
  const [confirming, setConfirming] = useState(false);
  const { remove, skip, answer } = useEventMutations();
  const { event } = occurrence;
  const series = occurrence.source ?? event;
  const [day, hours] = when(occurrence);
  const first = new Date(series.start);
  const repeats = series.repeat
    ? repeatLabel(
        series.repeat,
        series.allDay ? { year: first.getUTCFullYear(), month: first.getUTCMonth(), day: first.getUTCDate() } : { year: first.getFullYear(), month: first.getMonth(), day: first.getDate() },
        series.allDay,
      )
    : '';
  // Without a sentence's last stop after it ("Join at https://meet.google.com/abc.").
  const meeting = MEETING.exec(`${event.location}\n${event.notes}`)?.[0]?.replace(/[.,;:!?]+$/, '');
  // Required guests first, then optional ones.
  const guests = [...(series.attendees ?? [])].sort((a, b) => Number(Boolean(a.optional)) - Number(Boolean(b.optional)));
  const own = calendar?.syncedWith?.account.toLowerCase();
  const optional = guests.filter((g) => g.optional).length;
  const error = (remove.error ?? skip.error ?? answer.error)?.message;
  // Someone else's invitation in one's own calendar can be answered from here.
  const invited = Boolean(series.organizer) && series.organizer !== own && Boolean(calendar) && !calendar?.shared && !calendar?.subscription;
  const mine = answer.data?.response ?? series.myStatus;

  // Beside the event: to its right when there is room, else to its left, else over it; never off the window.
  useLayoutEffect(() => {
    const height = card.current?.offsetHeight ?? 0;
    const width = Math.min(WIDTH, window.innerWidth - 16);
    const from = anchor ?? new DOMRect(window.innerWidth / 2, window.innerHeight / 3, 0, 0);
    const left =
      from.right + 8 + width <= window.innerWidth - 8 ? from.right + 8 : from.left - 8 - width >= 8 ? from.left - 8 - width : Math.max(8, Math.min(from.left, window.innerWidth - width - 8));
    const beside = left === from.right + 8 || left === from.left - 8 - width;
    const top = beside ? from.top - 12 : from.bottom + 8;
    setPlace({ left, top: Math.max(8, Math.min(top, window.innerHeight - height - 8)) });
  }, [anchor, confirming, error]);

  // Closes on Escape, and on a click anywhere else (a click on another event opens that one instead).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) onClose();
    };
    const onPointer = (e: PointerEvent) => {
      if (!card.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer, true);
    };
  }, [onClose]);
  useEffect(() => card.current?.focus(), []);

  const action = 'flex size-9 items-center justify-center rounded-full text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-40';
  const choice = 'h-8 rounded-lg px-2.5 text-[13px] hover:bg-hover';

  return (
    <div
      ref={card}
      role="dialog"
      aria-label={event.title}
      tabIndex={-1}
      style={{ left: place?.left ?? 0, top: place?.top ?? 0, width: `min(${WIDTH}px, calc(100vw - 16px))`, visibility: place ? 'visible' : 'hidden' }}
      className="fixed z-40 flex max-h-[min(640px,calc(100dvh-16px))] flex-col overflow-hidden rounded-2xl bg-panel-2 text-fg shadow-pop outline-none"
    >
      <div className="flex flex-none items-center justify-end gap-0.5 px-2 pt-2">
        {canEdit && (
          <>
            <button type="button" aria-label={t('Edit event')} title={t('Edit')} onClick={onEdit} className={action}>
              <PencilIcon size={16} />
            </button>
            <button type="button" aria-label={t('Delete event')} title={t('Delete')} disabled={remove.isPending || skip.isPending} onClick={() => setConfirming(true)} className={action}>
              <TrashIcon size={16} />
            </button>
          </>
        )}
        <button type="button" aria-label={t('Close')} title={t('Close')} onClick={onClose} className={action}>
          <CloseIcon size={15} strokeWidth={1.8} />
        </button>
      </div>

      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 pt-1 pb-5">
        <div className="flex gap-3.5">
          <span aria-hidden="true" className="mt-[7px] size-3.5 flex-none rounded-[4px]" style={{ backgroundColor: calendar?.color }} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="text-[20px] leading-tight font-semibold tracking-[-0.02em] break-words">{event.title}</h2>
            <p className="text-[13px] text-fg-2">
              {day}
              {hours && <span className="text-fg-3"> · {hours}</span>}
            </p>
            {repeats && (
              <p className="flex items-center gap-1.5 text-[13px] text-fg-3">
                <RepeatIcon size={13} />
                {repeats}
              </p>
            )}
          </div>
        </div>

        {meeting && (
          <a
            href={meeting}
            target="_blank"
            rel="noopener noreferrer"
            className="ml-[28px] flex h-9 items-center gap-2 self-start rounded-[9px] bg-primary px-3.5 text-[13px] font-medium text-on-primary hover:opacity-90"
          >
            <VideoIcon size={16} />
            {t('Join the call')}
          </a>
        )}

        {invited && (
          <div className="ml-[28px] flex flex-col gap-2">
            <span role="status" className="text-[13px] text-fg-2">
              {mine && mine !== 'needs-action' ? mine === 'accepted' ? t('You accepted. The organiser has been told.') : mine === 'declined' ? t('You declined. The organiser has been told.') : t('You answered maybe. The organiser has been told.') : t('Going?')}
            </span>
            <span className="flex flex-wrap gap-1.5">
              {(['accepted', 'tentative', 'declined'] as const).map((response) => {
                const Button = mine === response ? PrimaryButton : GhostButton;
                return (
                  <Button
                    key={response}
                    type="button"
                    disabled={answer.isPending}
                    aria-pressed={mine === response}
                    // A declined invitation leaves the calendar, so the card goes with it.
                    onClick={() => answer.mutate({ id: series.id, response }, { onSuccess: () => response === 'declined' && onClose() })}
                    className={'h-9 rounded-[9px] px-3 ' + (mine === response ? '' : 'border border-line-strong')}
                  >
                    {{ accepted: t('Accept'), tentative: t('Maybe'), declined: t('Decline') }[response]}
                  </Button>
                );
              })}
            </span>
          </div>
        )}

        {confirming && (
          <div role="alertdialog" aria-label={t('Delete')} className="ml-[28px] flex flex-col gap-2 rounded-xl border border-line-strong p-3 text-[13px]">
            <span className="text-fg-2">{series.repeat ? t('Delete this date, or every date?') : guests.length ? t('Delete it? The guests are told it is cancelled.') : t('Delete this event?')}</span>
            <span className="flex flex-wrap gap-1">
              {series.repeat && (
                <button type="button" className={choice + ' text-fg'} onClick={() => skip.mutate({ id: series.id, start: (occurrence.original ?? occurrence.start).toISOString() }, { onSuccess: onClose })}>
                  {t('This date')}
                </button>
              )}
              <button type="button" className={choice + ' text-fg'} onClick={() => remove.mutate(series.id, { onSuccess: onClose })}>
                {series.repeat ? t('Every date') : t('Delete')}
              </button>
              <button type="button" className={choice + ' text-fg-2'} onClick={() => setConfirming(false)}>
                {t('Keep')}
              </button>
            </span>
          </div>
        )}
        {error && <ErrorNote>{error}</ErrorNote>}

        <div className="flex flex-col gap-3">
          {event.location && (
            <Row icon={<PinIcon size={16} />}>
              <span className="break-words">
                <Linked text={event.location} />
              </span>
            </Row>
          )}
          {(guests.length > 0 || series.organizer) && (
            <Row icon={<ContactsIcon size={16} />}>
              <div className="flex flex-col gap-1">
                <span className="text-fg">
                  {tn(guests.length, '{n} guest', '{n} guests')}
                  {guests.length > 0 && (
                    <span className="text-fg-3">
                      {' '}
                      · {guests.filter((g) => g.status === 'accepted').length} going{optional > 0 ? t(' · {optional} optional', { optional }) : ''}
                    </span>
                  )}
                </span>
                {series.organizer && <span>{t('Organised by')} {series.organizer === own ? t('you') : series.organizer}</span>}
                {guests.slice(0, 12).map((guest) => (
                  <span key={guest.email} className="flex gap-2" title={guest.email}>
                    <span className="min-w-0 flex-1 truncate">
                      {guest.name ?? guest.email}
                      {guest.optional && <span className="text-fg-3"> {t('· optional')}</span>}
                    </span>
                    <span className={'flex-none ' + (guest.status === 'declined' ? 'text-important' : 'text-fg-3')}>{ANSWER[guest.status]}</span>
                  </span>
                ))}
                {guests.length > 12 && <span className="text-fg-3">and {guests.length - 12} more</span>}
                {series.myStatus && <span className="text-fg-3">{t('Your answer:')} {ANSWER[series.myStatus]}</span>}
              </div>
            </Row>
          )}
          {event.notes && (
            <Row icon={<NoteIcon size={16} />}>
              <p className="max-h-[220px] overflow-y-auto break-words whitespace-pre-wrap">
                <Linked text={event.notes} />
              </p>
            </Row>
          )}
          {(series.attachments ?? []).length > 0 && (
            <Row icon={<PaperclipIcon size={16} />}>
              <div className="flex min-w-0 flex-col gap-1">
                {series.attachments!.map((file) => (
                  <a
                    key={file.id}
                    href={file.url ?? eventFileUrl(series.id, file.id)}
                    {...(file.url ? { target: '_blank', rel: 'noopener noreferrer' } : { download: file.name })}
                    className="flex min-w-0 gap-2 text-fg hover:underline"
                  >
                    <span className="min-w-0 truncate">{file.name}</span>
                    {file.size > 0 && <span className="flex-none text-fg-3">{formatSize(file.size)}</span>}
                    {file.url && <span className="flex-none text-fg-3">link</span>}
                  </a>
                ))}
              </div>
            </Row>
          )}
          {series.reminderMinutes !== undefined && <Row icon={<BellIcon size={16} />}>{reminderLabel(series.reminderMinutes, series.allDay)}</Row>}
          {calendar && (
            <Row icon={<CalendarIcon size={16} />}>
              <span className="text-fg">{calendar.name}</span>
              {calendar.syncedWith && <span className="text-fg-3"> · {calendar.syncedWith.account || calendar.syncedWith.name}</span>}
              {calendar.subscription && <span className="text-fg-3"> {t('· from a link')}</span>}
              {calendar.shared && <span className="text-fg-3"> {t('· shared')}</span>}
              {!canEdit && <span className="block text-fg-3">{t('You can look at this event but not change it.')}</span>}
            </Row>
          )}
        </div>
      </div>
    </div>
  );
}
