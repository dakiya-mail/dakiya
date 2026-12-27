import type { Caution, EmailDetail, Invitation } from '@dakiya/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { emailDocument, proxiedPictureSource, sanitizeEmailHtml } from '../lib/sanitize';
import { getPrefs, READING_PX, usePrefs } from '../lib/prefs';
import { useCurrentTheme } from '../lib/theme';
import { useAnswerInvitation, useEventMutations, useInvitedEvent, useSenderMutations, useSenders } from '../lib/api';
import { eventWhen } from '../lib/calendar';
import { linkify } from '../lib/format';
import { useConfirm } from './ConfirmDialog';
import { CalendarIcon, ImportantIcon, ShieldIcon } from './icons';
import { GhostButton, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

function token(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function HtmlBody({ email }: { email: EmailDetail & { html: string } }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  // Pictures from the sender's servers stay hidden until asked for, unless the reader chose otherwise.
  const [allowedHere, setAllowImages] = useState(() => getPrefs().remoteImages === 'always');
  // A safe sender's pictures are always shown.
  const sender = email.from[0]?.address.toLowerCase();
  const senders = useSenders().data ?? [];
  const { put: listSender } = useSenderMutations();
  const confirm = useConfirm();
  const trusted = sender !== undefined && senders.some((s) => s.kind === 'safe' && (s.value.startsWith('@') ? sender.endsWith(s.value) : s.value === sender));
  const allowImages = allowedHere || trusted;
  // Whether to recolour is switched from the toolbar above the message, and in Settings.
  const { readingSize, darkenMail: darkened, imageProxy } = usePrefs();
  const [height, setHeight] = useState(120);
  const theme = useCurrentTheme();
  // Mail is shown as sent, on a white page. In the dark theme the reader can recolour one to match.
  const darken = theme === 'dark' && darkened;

  const cleanLinks = usePrefs().cleanLinks;
  const safe = useMemo(
    () => sanitizeEmailHtml(email.html, email.attachments, { proxyImages: imageProxy, cleanLinks, ...(email.mentionsOf ? { mentionsOf: email.mentionsOf } : {}) }),
    [email.html, email.attachments, imageProxy, cleanLinks, email.mentionsOf],
  );
  const srcDoc = useMemo(
    () =>
      emailDocument(safe.body, {
        allowImages,
        // Through Dakiya, pictures can only come from Dakiya itself.
        ...(imageProxy ? { imageSource: proxiedPictureSource(location.origin) } : {}),
        fontSize: READING_PX[readingSize] - 0.5,
        darken,
        background: token(darken ? '--dk-panel' : '--dk-paper'),
        text: token(darken ? '--dk-text' : '--dk-paper-text'),
      }),
    [safe.body, allowImages, darken, readingSize, imageProxy],
  );

  // The frame cannot scroll on its own, so it is kept as tall as its content.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let observer: ResizeObserver | undefined;
    let watched: Document | undefined;
    const measure = () => {
      const doc = frame.contentDocument;
      const root = doc?.documentElement;
      if (!root || !doc.body) return;
      // scrollHeight is a whole number and can round a fractional height down, which would leave the
      // frame a hair too short. Take the largest measure, round up, and add a pixel of slack.
      const needed = Math.max(root.scrollHeight, doc.body.scrollHeight, root.getBoundingClientRect().height);
      setHeight(Math.ceil(needed) + 1);
    };
    // Much mail is laid out at a fixed width (often 600px) and would run off the side of a phone.
    // When the message is wider than the frame, shrink the whole message to fit, as phone mail apps do.
    const fit = () => {
      const doc = frame.contentDocument;
      const root = doc?.documentElement;
      if (!root || !doc.body) return;
      doc.body.style.zoom = '1';
      const natural = Math.max(root.scrollWidth, doc.body.scrollWidth);
      const available = frame.clientWidth;
      if (available > 0 && natural > available + 1) {
        doc.body.style.zoom = String(Math.max(0.25, available / natural));
      }
      measure();
    };
    const onLoad = () => {
      fit();
      observer?.disconnect();
      watched?.removeEventListener('load', fit, true);
      const doc = frame.contentDocument;
      if (!doc?.body) return;
      // Height only: refitting here would change the size being observed and loop.
      observer = new ResizeObserver(measure);
      observer.observe(doc.documentElement);
      observer.observe(doc.body);
      // Pictures change the size when they finish loading; their load events do not bubble, so capture them.
      doc.addEventListener('load', fit, true);
      watched = doc;
    };
    frame.addEventListener('load', onLoad);
    onLoad();
    // The message reflows when the window changes width or the device rotates.
    window.addEventListener('resize', fit);
    return () => {
      frame.removeEventListener('load', onLoad);
      window.removeEventListener('resize', fit);
      watched?.removeEventListener('load', fit, true);
      observer?.disconnect();
    };
  }, [srcDoc]);

  return (
    <div className="flex flex-col gap-3">
      {confirm.dialog}
      {safe.remoteImages > 0 && !allowImages && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-fg-3">
          <ShieldIcon size={14} className="flex-none" />
          <span className="min-w-0 flex-1">{t('Remote images are hidden so the sender cannot tell that you opened this.')}</span>
          <button type="button" onClick={() => setAllowImages(true)} className="flex-none text-fg-2 underline underline-offset-4 hover:text-fg">
            {t('Show images')}
          </button>
          {sender && (
            <button
              type="button"
              disabled={listSender.isPending}
              title={t('Adds {sender} to your safe senders', { sender })}
              onClick={() =>
                confirm.ask({
                  title: t('Always show images from {sender}?', { sender }),
                  detail: t('They become a safe sender: their pictures load without asking, and their mail is never left in Spam.'),
                  yes: t('Trust sender'),
                  onYes: () => listSender.mutate({ kind: 'safe', value: sender }),
                })
              }
              className="flex-none text-fg-2 underline underline-offset-4 hover:text-fg"
            >
              {t('Always show from this sender')}
            </button>
          )}
        </div>
      )}
      {safe.deceptiveLinks > 0 && (
        <Cautions
          cautions={[
            {
              level: 'warning',
              text:
                safe.deceptiveLinks === 1
                  ? t('A link in this message shows one web address but leads to another. Hover over a link to see where it really goes.')
                  : t('{deceptiveLinks} links in this message show one web address but lead to another. Hover over a link to see where it really goes.', { deceptiveLinks: safe.deceptiveLinks }),
            },
          ]}
        />
      )}
      {/* No scripts and no forms can run in this frame; same-origin is allowed only so its height can be read. */}
      <iframe
        ref={frameRef}
        title={t('Message body')}
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcDoc={srcDoc}
        style={{ height }}
        className={'block w-full ' + (darken ? 'bg-panel' : 'rounded-xl border border-line bg-paper')}
      />
    </div>
  );
}

/** Reasons to doubt a message, shown above it. */
function Cautions({ cautions }: { cautions: Caution[] }) {
  if (cautions.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1.5">
      {cautions.map((caution) => (
        <li
          key={caution.text}
          role={caution.level === 'warning' ? 'alert' : undefined}
          className={
            'flex items-start gap-2 rounded-[10px] border px-3 py-2 text-[13px] ' +
            (caution.level === 'warning' ? 'border-important text-fg' : 'border-line-strong text-fg-2')
          }
        >
          <ImportantIcon size={14} className={'mt-[3px] flex-none ' + (caution.level === 'warning' ? 'text-important' : 'text-fg-3')} />
          <span className="min-w-0">{caution.text}</span>
        </li>
      ))}
    </ul>
  );
}

const ANSWER_WORD = { accepted: 'accepted', declined: 'declined', tentative: t('answered maybe to'), 'needs-action': t('has not answered') } as const;

/** The event that came with a message: an invitation to answer, someone's answer to one of yours, or a cancelling. */
function InvitationCard({ invitation, emailId }: { invitation: Invitation; emailId: string }) {
  const added = useInvitedEvent(invitation.uid);
  const { create, remove } = useEventMutations();
  const answer = useAnswerInvitation();
  const inCalendar = added.data ?? undefined;
  const error = create.error ?? remove.error ?? answer.error;
  const isReply = invitation.method === 'REPLY';
  // An invitation proper names an organiser and asks for an answer; a plain calendar file only offers an event to keep.
  const answerable = invitation.method === 'REQUEST' && Boolean(invitation.organizer) && !invitation.cancelled;
  const mine = (answer.data?.response as Invitation['myResponse']) ?? invitation.myResponse;
  const guest = invitation.attendees[0];

  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-3 rounded-xl border border-line-strong p-4">
      <CalendarIcon size={20} className="mt-0.5 flex-none text-fg-3" />
      <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
        {isReply && guest && (
          <span className="text-[13px] text-fg-2">
            {guest.name || guest.email} {ANSWER_WORD[guest.status]} {t('your invitation.')}
          </span>
        )}
        <span className="font-medium break-words">
          {invitation.cancelled && <span className="text-important">{t('Cancelled:')} </span>}
          {invitation.title}
        </span>
        <span className="text-[13px] text-fg-2">{eventWhen(invitation)}</span>
        {invitation.location && <span className="text-[13px] break-words text-fg-3">{invitation.location}</span>}
        {!isReply && invitation.organizer && <span className="text-[13px] break-words text-fg-3">{t('Organised by {organizer}', { organizer: invitation.organizer })}</span>}
        {!isReply && invitation.attendees.length > 1 && <span className="text-[13px] break-words text-fg-3">{t('Also invited:')} {invitation.attendees.length - 1} more</span>}
        {invitation.recurring && <span className="text-[13px] text-fg-3">{t('This event repeats. Only its first date is kept in your calendar.')}</span>}
        {answerable && mine && mine !== 'needs-action' && (
          <span role="status" className="text-[13px] text-fg-2">
            {t('You')} {mine === 'tentative' ? t('answered maybe') : mine}. The organiser has been told.
          </span>
        )}
        {error && <span role="alert" className="text-[13px] text-fg-2">{error.message}</span>}
      </div>

      {answerable ? (
        <span className="flex flex-none flex-wrap items-center gap-1.5">
          {(['accepted', 'tentative', 'declined'] as const).map((response) => {
            const Button = mine === response ? PrimaryButton : GhostButton;
            return (
              <Button
                key={response}
                type="button"
                disabled={answer.isPending}
                aria-pressed={mine === response}
                onClick={() => answer.mutate({ emailId, response })}
                className={'h-9 rounded-[9px] px-3 ' + (mine === response ? '' : 'border border-line-strong')}
              >
                {{ accepted: t('Accept'), tentative: t('Maybe'), declined: t('Decline') }[response]}
              </Button>
            );
          })}
        </span>
      ) : isReply ? null : inCalendar ? (
        <span className="flex flex-none flex-wrap items-center gap-2">
          <span className="text-[13px] text-fg-3">{t('In your calendar')}</span>
          <GhostButton type="button" disabled={remove.isPending} onClick={() => remove.mutate(inCalendar.id)} className="h-9 rounded-[9px] px-3">
            {t('Remove')}
          </GhostButton>
        </span>
      ) : (
        !invitation.cancelled && (
          <PrimaryButton
            type="button"
            disabled={create.isPending || added.isPending}
            onClick={() => create.mutate({ title: invitation.title, start: invitation.start, end: invitation.end, allDay: invitation.allDay, location: invitation.location ?? '', notes: invitation.organizer ? t('From {organizer}', { organizer: invitation.organizer }) : '', uid: invitation.uid })}
            className="h-9 flex-none rounded-[9px] px-3"
          >
            {t('Add to calendar')}
          </PrimaryButton>
        )
      )}
    </div>
  );
}

function PlainText({ text }: { text: string }) {
  const { readingSize } = usePrefs();
  const cleanLinks = usePrefs().cleanLinks;
  const pieces = useMemo(() => linkify(text, cleanLinks), [text, cleanLinks]);
  // The size is the reader's own setting, so it is set inline.
  return (
    <div className="leading-[1.7] break-words whitespace-pre-wrap" style={{ fontSize: READING_PX[readingSize] }}>
      {pieces.map((piece, at) =>
        piece.href ? (
          // Opened in a new tab without telling the site where the reader came from.
          <a key={at} href={piece.href} target="_blank" rel="noopener noreferrer" className="text-accent-fg underline underline-offset-4">
            {piece.text}
          </a>
        ) : (
          piece.text
        ),
      )}
    </div>
  );
}

export function EmailBody({ email }: { email: EmailDetail }) {
  const body = email.html ? (
    <HtmlBody email={{ ...email, html: email.html }} />
  ) : email.text ? (
    <PlainText text={email.text.trimEnd()} />
  ) : (
    <p className="text-fg-3">{t('This message has no text.')}</p>
  );
  return (
    <div className="flex flex-col gap-3">
      <Cautions cautions={email.cautions} />
      {email.invitation && <InvitationCard invitation={email.invitation} emailId={email.id} />}
      {body}
    </div>
  );
}
