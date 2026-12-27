import { allows, MAX_ATTACHMENT_BYTES, type Account, type CollisionError, type DraftAttachment, type Identity, type SendRequest, type TeamInfo, type User } from '@dakiya/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { getPrefs, setPrefs, usePrefs } from '../lib/prefs';
import { ApiRequestError, draftsApi, fetchEmail, request, uploadLinkFile, useContacts, useLinks, useMe, usePresence, useReportPresence, useSend, useSmime, useTemplateMutations, useTemplates } from '../lib/api';
import { sendLater as keepToSend } from '../lib/offline';
import { shortClock, shortTime } from '../lib/format';
import { describePresence, describeTeamChange } from './TeamBar';
import { draftPictureUrl, fillTemplate, formatSize, mentionsAttachment, swapCopies, templateValues, htmlForSending, isInlinePicture, parseRecipients, signatureOf, textToHtml, textWithQuote, toInput, withMentioned, withQuote, type ComposeDraft } from '../lib/compose';
import { ArchiveIcon, PencilIcon, ChevronDownIcon, ClockIcon, CloseIcon, ExpandIcon, ImportantIcon, LinkIcon, MoreIcon, PaperclipIcon, ShieldIcon, ShrinkIcon, TemplateIcon } from './icons';
import { useAi } from '../lib/ai';
import { SubjectSparkle } from './SubjectSparkle';
import { AiMenu } from './AiMenu';
import { HelpMeWrite } from './HelpMeWrite';
import { TypedWhen } from './TypedWhen';
import { RecipientField } from './RecipientField';
import { RichEditor, type EditorHandle } from './RichEditor';
import { AccountMark, ErrorNote, GhostButton, PrimaryButton } from './ui';
import { formatLocale, t, tn } from '../lib/i18n';

interface Props {
  initial: ComposeDraft;
  identities: Identity[];
  accounts: Account[];
  onClose: () => void;
  /** `later` when there was no connection, and the message waits on this device to be sent once there is. */
  onSent: (later?: boolean) => void;
  /** Called once the message has been set to send itself at `when`. */
  onScheduled: (when: Date) => void;
  /** Called when the message is held back for undo, to leave at `until` unless it is undone. */
  onHeld: (held: { id: string; subject: string; until: Date }) => void;
}

const SERVER_NAME: Record<Account['kind'], string> = { imap: '', gmail: t('Gmail'), microsoft: t('Microsoft') };
const AUTOSAVE_MS = 1000;
const SAVE_LABEL = { idle: '', saving: t('Saving'), saved: t('Draft saved'), error: t('Draft not saved') } as const;

function LineField({ label, value, onChange, type = 'text', autoFocus, aside }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoFocus?: boolean;
  /** Controls at the end of the line. */
  aside?: React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="mx-5 flex items-center gap-3 border-b border-line">
      <label htmlFor={id} className="flex-[0_0_56px] text-[13px] text-fg-3">
        {label}
      </label>
      <input
        id={id}
        type={type}
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-11 min-w-0 flex-1 bg-transparent text-fg outline-none"
      />
      {aside}
    </div>
  );
}

/** Times offered for sending later, worked out from now. */
function laterChoices(now = new Date()): { label: string; when: Date }[] {
  const at = (daysAhead: number, hour: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + daysAhead);
    d.setHours(hour, 0, 0, 0);
    return d;
  };
  // Days until the next Monday, counting a full week when today is Monday.
  const toMonday = (8 - now.getDay()) % 7 || 7;
  return [
    { label: t('In one hour'), when: new Date(now.getTime() + 3_600_000) },
    ...(now.getHours() < 17 ? [{ label: t('This evening'), when: at(0, 18) }] : []),
    { label: t('Tomorrow morning'), when: at(1, 8) },
    { label: t('Tomorrow afternoon'), when: at(1, 13) },
    { label: t('Monday morning'), when: at(toMonday, 8) },
  ];
}

/** How long a protected message or a file sent as a link can be reached. */
const LINK_DAYS = [
  { days: 1, label: t('A day') },
  { days: 7, label: t('A week') },
  { days: 30, label: t('A month') },
  { days: 90, label: t('Three months') },
] as const;

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);

const whenLabel = (when: Date) => `${when.toLocaleDateString(formatLocale(), { weekday: 'short', month: 'short', day: 'numeric' })}, ${shortClock(when)}`;

/**
 * The message being answered or forwarded, shown beneath the editor as it will be sent: with its own
 * formatting, which the editor could not keep. It can be looked at or left off, but not changed.
 */
function QuotedOriginal({ html, onRemove, onEdit }: { html: string; onRemove: () => void; onEdit: () => void }) {
  const [open, setOpen] = useState(false);
  const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  // Shown on a light page as mail is, in a frame where nothing can run and no picture is fetched.
  const page = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><base target="_blank"><style>html{background:${token('--dk-paper')}}body{margin:16px 18px;color:${token('--dk-paper-text')};font:14px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}</style></head><body>${html}</body></html>`;
  return (
    <div className="flex flex-none flex-col gap-2 border-t border-line px-5 py-2.5">
      <div className="flex items-center gap-1">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="-ml-2 h-8 rounded-lg px-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
          {open ? t('Hide the quoted message') : t('Show the quoted message')}
        </button>
        <span className="min-w-0 flex-1 truncate text-[13px] text-fg-3">{t('Sent beneath your message, with its formatting.')}</span>
        <button
          type="button"
          onClick={onEdit}
          title={t('Brings the original into your message as a quotation, to answer between its lines. Layouts the editor cannot show are simplified.')}
          className="h-8 flex-none rounded-lg px-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg"
        >
          {t('Edit in message')}
        </button>
        <button type="button" onClick={onRemove} className="h-8 flex-none rounded-lg px-2 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
          {t('Leave it out')}
        </button>
      </div>
      {open && <iframe title={t('Quoted message')} sandbox="" srcDoc={page} className="h-[240px] w-full rounded-lg border border-line bg-paper" />}
    </div>
  );
}

/** Said where Send would be, for a role that may write but not send. */
const NO_SENDING = t('Your role lets you write this, not send it. It is kept in Drafts for someone who may send it.');

export function Compose({ initial, identities, accounts, onClose, onSent, onScheduled, onHeld }: Props) {
  const me = useMe().data;
  // A role may write drafts without sending them; the draft is kept for someone who may.
  const maySend = !me || allows(me.permissions, 'mail_send', 'edit');
  const [draft, setDraft] = useState(initial);
  // Remembered in this browser, so the next message opens the same way.
  const expanded = usePrefs().composeExpanded;
  const [attachments, setAttachments] = useState<DraftAttachment[]>(initial.attachments);
  const [showCopies, setShowCopies] = useState(Boolean(initial.cc || initial.bcc));
  const [pickerOpen, setPickerOpen] = useState(false);
  const [problem, setProblem] = useState<string>();
  // A reply in a team conversation: when its writer last looked at it, and what came in since, if the server stopped it.
  const seen = useRef<string | undefined>(undefined);
  const [collision, setCollision] = useState<CollisionError & { retry: () => void }>();
  useEffect(() => {
    const emailId = draft.inReplyTo;
    if (!emailId || !accounts.some((a) => a.shared)) return;
    let gone = false;
    void request<TeamInfo>('GET', `/api/emails/${emailId}/team`)
      .then((info) => {
        if (gone || seen.current) return;
        // The conversation as it is on screen, when it is: that is what the writer was shown.
        const shown = client
          .getQueriesData<TeamInfo>({ queryKey: ['team', 'conversation'] })
          .map(([, data]) => data)
          .filter((data): data is TeamInfo => data?.conversationId === info.conversationId)
          .map((data) => data.asOf)
          .sort()
          .at(-1);
        seen.current = shown ?? info.asOf;
      })
      // Not a team mailbox's mail: there is nothing to check.
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [draft.inReplyTo]); // eslint-disable-line react-hooks/exhaustive-deps
  const [saveState, setSaveState] = useState<keyof typeof SAVE_LABEL>(initial.saved ? 'saved' : 'idle');
  const [uploading, setUploading] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);
  const [customWhen, setCustomWhen] = useState('');
  const [scheduling, setScheduling] = useState(false);
  const [holding, setHolding] = useState(false);
  const editor = useRef<EditorHandle | undefined>(undefined);
  const templates = useTemplates().data ?? [];
  const contacts = useContacts().data ?? [];
  const { create: saveTemplate } = useTemplateMutations();
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [templateName, setTemplateName] = useState('');
  // More ways of sending: receipts, protection, files as links.
  const links = useLinks().data?.settings;
  const [optionsOpen, setOptionsOpen] = useState(false);
  /** Kept on Dakiya and read there by following a link, for so many days, with a password if one is given. */
  const [protect, setProtect] = useState<{ days: number; password: string }>();
  // S/MIME for this message: as the sending address is set to, until changed here.
  const smimeOverview = useSmime(me ? allows(me.permissions, 'smime', 'edit') : false).data;
  // Kept with the draft, so a message sent later or held back for undo goes as chosen.
  const smimeChosen = draft.smime;
  const setSmimeChosen = (smime: { sign: boolean; encrypt: boolean }) => set({ smime });
  const [linkDays, setLinkDays] = useState(30);
  const [linkProgress, setLinkProgress] = useState<number>();
  const linkInput = useRef<HTMLInputElement>(null);
  /** Files too large to attach, waiting for the writer to say whether to send them as links. */
  const [tooBig, setTooBig] = useState<File[]>();
  /** Set while the writer is told the message mentions an attachment it does not have. */
  const [noFile, setNoFile] = useState(false);
  const sendAnyway = useRef(false);
  /** Archive the conversation being answered once the reply has gone. */
  const archiveAfter = useRef(false);

  function insertTemplate(template: (typeof templates)[number]) {
    setTemplatesOpen(false);
    // Its fields, such as {first name}, are filled from the To line, the sending address and today's date.
    const values = templateValues(draft.to, identity ? { name: identity.displayName } : undefined, contacts);
    editor.current?.insert(fillTemplate(template.html || textToHtml(template.text), values, true));
    // The template's subject fills an empty subject line, and never replaces one already written.
    if (template.subject && !draft.subject.trim()) set({ subject: fillTemplate(template.subject, values, false) });
  }

  function saveAsTemplate() {
    if (!templateName.trim() || !draft.text.trim()) return;
    saveTemplate.mutate(
      { name: templateName, subject: draft.subject.trim(), text: draft.text, html: draft.html },
      {
        onSuccess: () => {
          setTemplateName('');
          setTemplatesOpen(false);
        },
      },
    );
  }
  const send = useSend();
  const client = useQueryClient();
  const ai = useAi();
  const bodyId = useId();
  const fileInput = useRef<HTMLInputElement>(null);

  // Saving is tracked outside React state: it must be readable from timers and page-close handlers.
  const latest = useRef(draft);
  latest.current = draft;
  const template = useRef(JSON.stringify(toInput(initial)));
  const lastSaved = useRef(initial.saved ? template.current : undefined);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const finished = useRef(false);

  /** What is saved on the server. */
  const stored = useCallback((d: ComposeDraft) => toInput(d), []);

  /** True when the server's copy is missing or behind what is on screen. */
  const needsSave = useCallback(() => {
    const current = JSON.stringify(stored(latest.current));
    // An untouched new message is not worth saving; anything typed is.
    return lastSaved.current === undefined ? current !== template.current : current !== lastSaved.current;
  }, [stored]);

  /** Saves what is on screen. Saves run one after another so an older one can never land last. */
  const save = useCallback(
    (opts?: { keepalive?: boolean }) => {
      const run = chain.current.then(async () => {
        if (finished.current) return;
        const input = stored(latest.current);
        const snapshot = JSON.stringify(input);
        if (snapshot === lastSaved.current) return;
        setSaveState('saving');
        try {
          // Browsers refuse a request meant to outlive its page once it is over 64 KB: a long one goes as any other.
          const small = new TextEncoder().encode(snapshot).length < 60_000;
          await draftsApi.save(latest.current.id, input, small ? opts : undefined);
          lastSaved.current = snapshot;
          setSaveState('saved');
          void client.invalidateQueries({ queryKey: ['drafts'] });
        } catch (err) {
          setSaveState(takenOver(err) ? 'idle' : 'error');
          throw err;
        }
      });
      chain.current = run.catch(() => {});
      return run;
    },
    [client, stored],
  );

  // Save a moment after the last change.
  useEffect(() => {
    if (!needsSave()) return;
    const timer = setTimeout(() => void save().catch(() => {}), AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [draft, needsSave, save]);

  // Closing the tab or switching away saves whatever the timer has not yet.
  useEffect(() => {
    const flush = () => {
      if (!finished.current && needsSave()) void save({ keepalive: true }).catch(() => {});
    };
    const onVisibility = () => document.visibilityState === 'hidden' && flush();
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      // Another draft opened in its place: what the timer has not saved yet goes now.
      flush();
    };
  }, [needsSave, save]);

  // A forwarded message brings its attachments along, once, when the window opens.
  const copied = useRef(false);
  useEffect(() => {
    const source = initial.attachFrom;
    if (!source || copied.current) return;
    copied.current = true;
    setUploading(true);
    void (async () => {
      try {
        template.current = '';
        await save();
        setAttachments(await draftsApi.attachFrom(initial.id, source));
      } catch (err) {
        setProblem(err instanceof Error ? t('The original attachments were not added: {message}', { message: err.message }) : t('The original attachments were not added.'));
      } finally {
        setUploading(false);
      }
    })();
  }, [initial.attachFrom, initial.id, save]);

  const accountOf = (identity: Identity | undefined) => accounts.find((a) => a.id === identity?.accountId);
  const identity = identities.find((i) => i.id === draft.identityId);
  // A reply from a team mailbox: the team sees it being written, and the writer sees who else is replying.
  const teamReply = Boolean(draft.inReplyTo && accountOf(identity)?.shared);
  useReportPresence(draft.inReplyTo, teamReply, 'replying');
  const teamNow = usePresence(draft.inReplyTo, teamReply).data;
  const othersReplying = (teamNow?.people ?? []).filter((p) => p.state === 'replying');
  // A teammate took this reply over: it is theirs now, and nothing here is saved or sent any more.
  const [takenNote, setTakenNote] = useState<string>();
  const takenBy = teamNow?.drafts.find((d) => d.id === draft.id)?.by.email;
  const taken = takenNote ?? (takenBy ? t('{name} took over this reply.', { name: takenBy }) : undefined);
  useEffect(() => {
    if (taken) finished.current = true;
  }, [taken]);
  /** The server said a teammate took the reply over. */
  function takenOver(err: unknown): boolean {
    if (!(err instanceof ApiRequestError) || err.code !== 'taken_over') return false;
    finished.current = true;
    setTakenNote(err.message);
    return true;
  }
  const account = accountOf(identity);
  const set = (patch: Partial<ComposeDraft>) => setDraft((d) => ({ ...d, ...patch }));
  // Writing a new message with AI fills an empty subject line; one already written is changed only from its own sparkle.
  const aiSubject = (subject: string) => set({ subject });
  const via = (a: Account | undefined) => (a ? SERVER_NAME[a.kind] || a.smtp.host : '');

  /** Closes the window and keeps the draft for later. One that cannot be saved stays open, unless closed again. */
  const unsaved = useRef<string>(undefined);
  async function close() {
    const text = JSON.stringify(stored(latest.current));
    if (!finished.current && needsSave() && unsaved.current !== text) {
      try {
        await save({ keepalive: true });
      } catch (err) {
        if (finished.current) return;
        unsaved.current = text;
        setProblem(t('This message could not be saved: {message} Close it again to lose what was written since it last was.', { message: err instanceof Error ? err.message : '' }));
        return;
      }
    }
    if (unsaved.current === text) finished.current = true;
    onClose();
  }

  function discard() {
    finished.current = true;
    // Also when its first save is still on its way, which would bring it back: deleting one never saved does nothing.
    if (lastSaved.current !== undefined || attachments.length > 0 || saveState !== 'idle') {
      void chain.current
        .then(() => draftsApi.remove(draft.id))
        .catch(() => {})
        .then(() => client.invalidateQueries({ queryKey: ['drafts'] }));
    }
    onClose();
  }

  /** Attaches files. With `inText`, pictures among them are also placed in the message where the cursor is. */
  async function attach(chosen: FileList | File[] | null, inText = false) {
    const files = [...(chosen ?? [])];
    if (files.length === 0) return;
    setProblem(undefined);
    const total = attachments.reduce((sum, a) => sum + a.size, 0) + files.reduce((sum, f) => sum + f.size, 0);
    if (total > MAX_ATTACHMENT_BYTES) {
      // Too large to attach: where the server keeps files, they can go as links instead.
      if (links?.files) return setTooBig(files);
      return setProblem(t('Attachments on one message can total 25 MB at most.'));
    }

    setUploading(true);
    try {
      // Files belong to the saved draft, so it has to exist first.
      if (lastSaved.current === undefined) {
        template.current = '';
        await save();
      }
      for (const file of files) {
        const added = await draftsApi.attach(draft.id, file);
        setAttachments((list) => [...list, added]);
        if (inText && isInlinePicture(added.mimeType)) {
          editor.current?.insert(`<img src="${draftPictureUrl(draft.id, added.id)}" alt="${added.filename.replace(/[<>"&]/g, '')}">`);
        }
      }
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t('Could not attach the file.'));
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
      void client.invalidateQueries({ queryKey: ['drafts'] });
    }
  }

  /** Uploads files to be sent as links, and puts a link to each into the message where the cursor is. */
  async function sendAsLinks(chosen: FileList | File[] | null) {
    const files = [...(chosen ?? [])];
    setTooBig(undefined);
    if (files.length === 0 || !links) return;
    setProblem(undefined);
    const large = files.find((f) => f.size > links.maxFileBytes);
    if (large) return setProblem(t('{name} is larger than this server takes ({value}).', { name: large.name, value: formatSize(links.maxFileBytes) }));
    try {
      for (const file of files) {
        setLinkProgress(0);
        const shared = await uploadLinkFile(file, linkDays, setLinkProgress);
        const until = new Date(shared.expiresAt).toLocaleDateString(formatLocale(), { day: 'numeric', month: 'short', year: 'numeric' });
        editor.current?.insert(`<p><a href="${escapeHtml(shared.url)}">${escapeHtml(shared.filename)}</a> (${formatSize(shared.size)}, to download until ${escapeHtml(until)})</p>`);
      }
      void client.invalidateQueries({ queryKey: ['links'] });
    } catch (err) {
      setProblem(err instanceof Error ? t('The file could not be sent as a link: {message}', { message: err.message }) : t('The file could not be sent as a link.'));
    } finally {
      setLinkProgress(undefined);
      if (linkInput.current) linkInput.current.value = '';
    }
  }

  /** After a reply goes, with "Send and archive": the conversation it answers leaves the inbox. */
  async function archiveOriginal() {
    const id = draft.inReplyTo;
    if (!archiveAfter.current || !id) return;
    try {
      const { email, thread } = await fetchEmail(client, id);
      const ids = thread.filter((item) => item.mailboxId === email.mailboxId).map((item) => item.id);
      await request('POST', '/api/emails/bulk', { ids: ids.length > 0 ? ids : [id], move: { to: 'archive' } });
      await Promise.all(['emails', 'email', 'mailboxes', 'accounts'].map((key) => client.invalidateQueries({ queryKey: [key] })));
    } catch {
      // The reply went; leaving the conversation where it was is no reason to say it failed.
    }
  }

  function removeAttachment(id: string) {
    const before = attachments;
    setAttachments((list) => list.filter((a) => a.id !== id));
    // Still on the draft, it would still be sent: it is shown again, in its place.
    void draftsApi.removeAttachment(draft.id, id).catch(() => {
      setAttachments((list) => [...before.filter((a) => a.id === id || list.some((b) => b.id === a.id)), ...list.filter((b) => !before.some((a) => a.id === b.id))]);
      setProblem(t('Could not remove the attachment.'));
    });
  }

  /** Saves the message as it stands and sets it to send itself at `when`. The server checks it is complete. */
  async function sendLater(when: Date) {
    setProblem(undefined);
    setLaterOpen(false);
    if (Number.isNaN(when.getTime())) return setProblem(t('Choose a date and time.'));
    if (when.getTime() <= Date.now()) return setProblem(t('Choose a time in the future.'));
    setScheduling(true);
    try {
      // A scheduled message lives on the server as a draft, so it has to be saved even if nothing was typed since.
      if (lastSaved.current === undefined) template.current = '';
      await save();
      await chain.current;
      // From here on nothing may save again: the server refuses changes to a scheduled message.
      finished.current = true;
      await draftsApi.schedule(draft.id, when.toISOString(), draft.inReplyTo ? seen.current : undefined);
      void client.invalidateQueries({ queryKey: ['drafts'] });
      onScheduled(when);
    } catch (err) {
      finished.current = false;
      if (collided(err, () => void sendLater(when))) return;
      setProblem(err instanceof Error ? err.message : t('The message could not be scheduled.'));
    } finally {
      setScheduling(false);
    }
  }

  /** Sends again as the writer last chose: the form's own submit keeps Send and archive, and the rest. */
  const form = useRef<HTMLFormElement>(null);
  const resend = () => form.current?.requestSubmit();

  /** A reply the server stopped because its conversation changed: shown, to send anyway or look first. */
  function collided(err: unknown, retry: () => void): boolean {
    if (!(err instanceof ApiRequestError) || err.code !== 'conversation_changed') return false;
    setCollision({ ...(err.details as unknown as CollisionError), retry });
    return true;
  }

  /** Set from the moment it is on its way, before anything on screen shows it: a second click must not send it twice. */
  const going = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setProblem(undefined);
    if (taken || going.current) return;
    if (!maySend) return setProblem(NO_SENDING);
    if (!identity) return setProblem(t('Choose an address to send from.'));

    const lists = { to: parseRecipients(draft.to), cc: parseRecipients(draft.cc), bcc: parseRecipients(draft.bcc) };
    for (const list of Object.values(lists)) {
      if ('invalid' in list) return setProblem(t('"{invalid}" is not an email address.', { invalid: list.invalid }));
    }
    const [to, cc, bcc] = [lists.to, lists.cc, lists.bcc].map((l) => ('addresses' in l ? l.addresses : []));
    if (to!.length + cc!.length + bcc!.length === 0) return setProblem(t('Add at least one recipient.'));
    // Words such as "attached" with nothing attached: asked once, in case the file was forgotten.
    if (!sendAnyway.current && attachments.length === 0 && mentionsAttachment(draft.text)) return setNoFile(true);
    sendAnyway.current = false;
    setNoFile(false);
    if (protect && attachments.length > 0) return setProblem(t('A protected message cannot carry attachments. Send the files as links, or turn protection off.'));
    if (protect && protect.password && protect.password.length < 4) return setProblem(t('A password for the message needs at least 4 characters.'));

    const body: SendRequest = {
      identityId: identity.id,
      to: to!,
      cc: cc!,
      bcc: bcc!,
      subject: draft.subject.trim(),
      text: textWithQuote(draft),
      ...(draft.html || draft.quote ? { html: withQuote(htmlForSending(draft.html), draft.quote) } : {}),
      ...(draft.important ? { important: true } : {}),
      draftId: draft.id,
      ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo } : {}),
      ...(draft.inReplyTo && seen.current ? { seen: seen.current } : {}),
      ...(draft.followUpDays ? { followUpDays: draft.followUpDays } : {}),
      ...(draft.readReceipt ? { readReceipt: true } : {}),
      ...(draft.deliveryReceipt ? { deliveryReceipt: true } : {}),
      ...(protect ? { protect: { days: protect.days, ...(protect.password ? { password: protect.password } : {}) } } : {}),
      ...(smimeChosen && !protect ? { smime: smimeChosen } : {}),
    };

    // With no connection, and mail kept on this device, the message waits here and goes once the connection is back.
    const userId = client.getQueryData<User | null>(['me'])?.id;
    const later = async () => {
      await keepToSend(userId!, body);
      onSent(true);
    };
    if (getPrefs().offlineMail && userId && !navigator.onLine) {
      finished.current = true;
      try {
        await later();
      } catch {
        finished.current = false;
        setProblem(t('This browser would not keep the message to send later. Try again once you are back online.'));
      }
      return;
    }

    // With undo on, the message is saved and held back on the server for a few seconds instead of sent now.
    // So does a protected message: what is held back is the draft, which does not know it is to be protected.
    const undoSeconds = getPrefs().undoSend === 'off' || protect ? 0 : Number(getPrefs().undoSend);
    if (undoSeconds > 0) {
      setHolding(true);
      try {
        if (lastSaved.current === undefined) template.current = '';
        await save();
        await chain.current;
        finished.current = true;
        await draftsApi.holdBack(draft.id, undoSeconds, draft.inReplyTo ? seen.current : undefined);
        void client.invalidateQueries({ queryKey: ['drafts'] });
        void archiveOriginal();
        onHeld({ id: draft.id, subject: draft.subject.trim(), until: new Date(Date.now() + undoSeconds * 1000) });
      } catch (err) {
        finished.current = false;
        if (collided(err, resend)) return;
        setProblem(err instanceof Error ? err.message : t('The message could not be sent.'));
      } finally {
        setHolding(false);
      }
      return;
    }

    // Let any save in flight finish, then stop saving: a late save would bring the draft back after it is sent.
    going.current = true;
    await chain.current;
    finished.current = true;
    send.mutate(body, {
      onSettled: () => {
        going.current = false;
      },
      onSuccess: () => {
        void archiveOriginal();
        onSent();
      },
      onError: (err) => {
        if (collided(err, resend) || takenOver(err)) {
          send.reset();
          return;
        }
        // The connection dropped on the way: kept to send later, as if it had been gone all along.
        if (err instanceof ApiRequestError && err.status === 0 && getPrefs().offlineMail && userId) {
          send.reset();
          void later().catch(() => {
            finished.current = false;
          });
          return;
        }
        finished.current = false;
      },
    });
  }

  // Taken over by a teammate: nothing more goes from here.
  const busy = send.isPending || uploading || scheduling || holding || Boolean(taken);
  // A picture shown in the text is not also listed underneath as a file.
  const listed = attachments.filter((a) => !draft.html.includes(draftPictureUrl(draft.id, a.id)));
  const [dropping, setDropping] = useState(false);
  const carriesFiles = (event: DragEvent) => [...event.dataTransfer.types].includes('Files');
  const title = draft.inReplyTo ? t('Reply') : /^fwd?:/i.test(draft.subject) ? t('Forward') : t('New message');

  return (
    <>
      {/* Full screen, the mail behind is dimmed; it is still the message window that has the keyboard. */}
      {expanded && <div aria-hidden="true" className="fixed inset-0 z-30 bg-scrim max-sm:hidden" />}
    {/* The window is the dialog; the form inside it fills it. */}
    <div
      role="dialog"
      aria-label={title}
      // A floating window on larger screens; the whole screen on a phone, clear of the notch and home bar.
      className={
        'fixed z-40 flex flex-col bg-panel-2 shadow-pop max-sm:inset-0 max-sm:pt-[env(safe-area-inset-top)] max-sm:pb-[env(safe-area-inset-bottom)] sm:rounded-2xl ' +
        (expanded
          ? // Nearly the whole window, centred, with a readable line length.
            'sm:inset-y-6 sm:left-1/2 sm:w-[min(1100px,calc(100%-48px))] sm:-translate-x-1/2'
          : 'sm:right-7 sm:bottom-7 sm:max-h-[calc(100dvh-56px)] sm:w-[min(560px,calc(100%-32px))]')
      }
    >
    <form
      ref={form}
      onSubmit={(e) => void submit(e)}
      // Shortcuts while writing, caught before the editor sees them: Ctrl/⌘+Enter sends, Ctrl/⌘+Shift+C or B shows Cc and Bcc.
      onKeyDownCapture={(e) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          archiveAfter.current = false;
          if (!busy) e.currentTarget.requestSubmit();
        } else if (e.shiftKey && (e.key.toLowerCase() === 'c' || e.key.toLowerCase() === 'b')) {
          e.preventDefault();
          setShowCopies(true);
        }
      }}
      // Files dragged onto the window are attached.
      onDragOver={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        setDropping(false);
        void attach(e.dataTransfer.files);
      }}
      aria-label={title}
      className="relative flex min-h-0 flex-1 flex-col"
    >
      <div className="flex items-center justify-between gap-3 pt-2 pr-2 pl-5">
        <span className="text-[13px] text-fg-3">{title}</span>
        <span role="status" className="ml-auto text-xs text-fg-3">
          {SAVE_LABEL[saveState]}
        </span>
        <button
          type="button"
          onClick={() => setPrefs({ composeExpanded: !expanded })}
          aria-label={expanded ? t('Smaller window') : t('Full screen')}
          title={expanded ? t('Smaller window') : t('Full screen')}
          className="flex size-8 items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg max-sm:hidden"
        >
          {expanded ? <ShrinkIcon size={14} strokeWidth={1.8} /> : <ExpandIcon size={14} strokeWidth={1.8} />}
        </button>
        <button
          type="button"
          onClick={close}
          aria-label={t('Close and keep draft')}
          title={t('Close and keep draft')}
          className="flex size-8 items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg"
        >
          <CloseIcon size={14} strokeWidth={1.8} />
        </button>
      </div>

      <div className="relative mx-5 flex items-center gap-3 border-b border-line">
        <span className="flex-[0_0_56px] text-[13px] text-fg-3">{t('From')}</span>
        <button
          type="button"
          // Named for what it shows, so the address read aloud is the one seen.
          aria-label={t('From {address}, choose another', { address: identity?.address ?? t('no sending address') })}
          aria-expanded={pickerOpen}
          onClick={() => setPickerOpen((open) => !open)}
          className="flex h-11 min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          {account && <AccountMark color={account.color} />}
          <span className="min-w-0 flex-1 truncate">{identity?.address ?? t('No sending address')}</span>
          <ChevronDownIcon size={14} strokeWidth={1.8} className="flex-none text-fg-3" />
        </button>
        {pickerOpen && (
          <div className="absolute top-[46px] right-[-8px] left-[60px] z-20 flex max-h-64 flex-col gap-px overflow-y-auto rounded-xl border border-line bg-panel p-1 shadow-menu">
            {identities.map((option) => {
              const optionAccount = accountOf(option);
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={option.id === draft.identityId}
                  onClick={() => {
                    // The signature follows the address it is sent from; everything else written stays as it is.
                    if (option.id !== draft.identityId && signatureOf(option) !== signatureOf(identity)) editor.current?.setSignature(signatureOf(option));
                    // So do the copies an address adds to every message; anyone typed in by hand stays.
                    const cc = swapCopies(draft.cc, identity?.autoCc, option.autoCc);
                    const bcc = swapCopies(draft.bcc, identity?.autoBcc, option.autoBcc);
                    if (cc || bcc) setShowCopies(true);
                    set({ identityId: option.id, cc, bcc });
                    setPickerOpen(false);
                  }}
                  className={
                    'flex min-h-9 items-center gap-3 rounded-md px-2.5 text-left text-[13px] ' +
                    (option.id === draft.identityId ? 'bg-selected' : 'hover:bg-hover')
                  }
                >
                  {optionAccount && <AccountMark color={optionAccount.color} />}
                  <span className="min-w-0 flex-1 truncate">{option.address}</span>
                  <span className="flex-none text-xs text-fg-3">{via(optionAccount)}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="relative">
        <RecipientField label={t('To')} value={draft.to} onChange={(to) => set({ to })} autoFocus={!draft.inReplyTo && !initial.saved} />
        {!showCopies && (
          <button type="button" onClick={() => setShowCopies(true)} className="absolute top-0 right-5 h-11 text-[13px] text-fg-3 hover:text-fg">
            {t('Cc Bcc')}
          </button>
        )}
      </div>
      {showCopies && <RecipientField label={t('Cc')} value={draft.cc} onChange={(cc) => set({ cc })} />}
      {showCopies && <RecipientField label={t('Bcc')} value={draft.bcc} onChange={(bcc) => set({ bcc })} />}
      <LineField
        label={t('Subject')}
        value={draft.subject}
        onChange={(subject) => set({ subject })}
        // A reply keeps its subject, so the conversation stays one.
        aside={ai.on && !draft.inReplyTo ? <SubjectSparkle subject={draft.subject} onSubject={(subject) => set({ subject })} bodyText={() => editor.current?.bodyText() ?? ''} disabled={busy} /> : undefined}
      />

      <RichEditor
        initialHtml={initial.html}
        placeholder={t('Write your message')}
        autoFocus={Boolean(draft.inReplyTo) || initial.saved}
        onChange={(html, text) => set({ html, text })}
        handleRef={editor}
        onPictures={(files) => void attach(files, true)}
        // Someone mentioned with @ is added to To, unless they are already among the recipients.
        onMention={(address) => setDraft((d) => ({ ...d, to: withMentioned(d.to, address, [d.cc, d.bcc]) }))}
        // A signature's pictures are carried inside it; they are attached properly when the message is sent.
        dataPictures
      />
      {draft.quote && (
        <QuotedOriginal
          html={draft.quote}
          onRemove={() => setDraft(({ quote: _quote, ...rest }) => rest)}
          onEdit={() => {
            const quote = draft.quote!;
            setDraft(({ quote: _quote, ...rest }) => rest);
            // An empty line first, so there is somewhere to write after the quotation too.
            editor.current?.append(`<blockquote>${quote}</blockquote><p></p>`);
          }}
        />
      )}
      {dropping && (
        <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-xl border-2 border-dashed border-accent bg-panel-2 text-fg-2 opacity-95">
          {t('Drop files to attach them')}
        </div>
      )}

      {listed.length > 0 && (
        <ul className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto px-5 pb-2">
          {listed.map((a) => (
            <li key={a.id} className="flex h-8 max-w-full items-center gap-2 rounded-lg border border-line-strong pr-1 pl-2.5 text-[13px] text-fg-2">
              <span className="min-w-0 truncate">{a.filename}</span>
              <span className="flex-none text-xs text-fg-3">{formatSize(a.size)}</span>
              <button
                type="button"
                aria-label={t('Remove {filename}', { filename: a.filename })}
                onClick={() => removeAttachment(a.id)}
                className="flex size-6 flex-none items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg"
              >
                <CloseIcon size={12} strokeWidth={1.8} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {(problem || send.error) && (
        <div className="px-5 pb-1">
          <ErrorNote>{problem ?? send.error?.message}</ErrorNote>
        </div>
      )}
      {tooBig && (
        <div role="alert" className="mx-5 mb-1 flex flex-wrap items-center gap-2 rounded-[10px] border border-line-strong px-3 py-2 text-[13px]">
          <span className="min-w-0 flex-[1_1_220px] text-fg-2">
            {tn(
              tooBig.length,
              '{name} is too large to attach (25 MB in all). Send it as a link instead? Whoever has the link can download it for {period}.',
              'These files are too large to attach (25 MB in all). Send them as a link instead? Whoever has the link can download them for {period}.',
              { name: tooBig[0]!.name, period: LINK_DAYS.find((d) => d.days === linkDays)?.label.toLowerCase() ?? tn(linkDays, '{n} day', '{n} days') },
            )}
          </span>
          <button type="button" onClick={() => void sendAsLinks(tooBig)} className="h-8 rounded-lg bg-primary px-3 font-medium text-on-primary">
            {t('Send as a link')}
          </button>
          <button type="button" onClick={() => setTooBig(undefined)} className="h-8 rounded-lg px-2.5 text-fg-2 hover:bg-hover hover:text-fg">
            {t('Cancel')}
          </button>
        </div>
      )}
      {collision && (
        <div role="alert" className="mx-5 mb-1 flex flex-col gap-1.5 rounded-[10px] border border-line-strong px-3 py-2 text-[13px]">
          <span className="text-fg-2">{t('Since you started this reply:')}</span>
          <ul className="flex flex-col gap-0.5 text-fg">
            {collision.changes.map((change, n) => (
              <li key={n}>
                {describeTeamChange(change)} <span className="text-fg-3">· {shortTime(change.at)}</span>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                seen.current = collision.asOf;
                setCollision(undefined);
              }}
              title={t('Keep the reply; the conversation shows what came in')}
              className="h-8 rounded-lg px-2.5 font-medium text-fg hover:bg-hover"
            >
              {t('Look first')}
            </button>
            <button
              type="button"
              onClick={() => {
                seen.current = collision.asOf;
                setCollision(undefined);
                collision.retry();
              }}
              className="h-8 rounded-lg px-2.5 text-fg-2 hover:bg-hover hover:text-fg"
            >
              {t('Send anyway')}
            </button>
          </div>
        </div>
      )}
      {noFile && (
        <div role="alert" className="mx-5 mb-1 flex flex-wrap items-center gap-2 rounded-[10px] border border-line-strong px-3 py-2 text-[13px]">
          <span className="min-w-0 flex-[1_1_220px] text-fg-2">{t('Your message mentions an attachment, but nothing is attached.')}</span>
          <button type="button" onClick={() => (setNoFile(false), fileInput.current?.click())} className="h-8 rounded-lg px-2.5 font-medium text-fg hover:bg-hover">
            {t('Attach a file')}
          </button>
          <button
            type="button"
            onClick={(e) => {
              sendAnyway.current = true;
              setNoFile(false);
              e.currentTarget.closest('form')?.requestSubmit();
            }}
            className="h-8 rounded-lg px-2.5 text-fg-2 hover:bg-hover hover:text-fg"
          >
            {t('Send anyway')}
          </button>
        </div>
      )}
      {linkProgress !== undefined && (
        <p role="status" className="px-5 pb-1 text-[13px] text-fg-3">
          {t('Uploading the file to send as a link:')} {Math.round(linkProgress * 100)}%
        </p>
      )}
      {protect && (
        <p className="px-5 pb-1 text-[13px] text-fg-3">
          {t('Protected: recipients get a link to read it on Dakiya for {value}', { value: LINK_DAYS.find((d) => d.days === protect.days)?.label.toLowerCase() })}
          {protect.password ? t(', with the password you give them yourself') : ''}. The subject still goes in the email.
        </p>
      )}
      {!maySend && <p className="px-5 pb-1 text-[13px] text-fg-3">{NO_SENDING}</p>}
      {taken && (
        <p role="alert" className="flex items-start gap-1.5 px-5 pb-1 text-[13px] text-fg">
          <PencilIcon size={13} className="mt-0.5 flex-none" />
          <span>
            {taken} {t('What you write here is no longer saved. Copy anything you want to keep, then close.')}
          </span>
        </p>
      )}
      {!taken && othersReplying.length > 0 && (
        <p role="status" className="flex items-center gap-1.5 px-5 pb-1 text-[13px] text-fg-2">
          <PencilIcon size={13} />
          {describePresence(othersReplying)} too.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-3 pb-3.5">
        <PrimaryButton type="submit" disabled={busy || !maySend} title={maySend ? t('Send (Ctrl+Enter)') : NO_SENDING} className="h-9 rounded-[9px] px-4" onClick={() => {
          archiveAfter.current = false;
        }}>
          {send.isPending || holding ? t('Sending') : protect ? t('Send protected') : t('Send')}
        </PrimaryButton>
        {draft.inReplyTo && maySend && (
          <button
            type="submit"
            disabled={busy}
            aria-label={t('Send and archive')}
            title={t('Send, then archive the conversation you are answering')}
            onClick={() => {
              archiveAfter.current = true;
                }}
            className="flex h-9 items-center gap-2 rounded-[9px] px-2.5 text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ArchiveIcon />
            <span className="max-sm:hidden">{t('Send and archive')}</span>
          </button>
        )}
        <div className="relative">
          <button
            type="button"
            aria-label={t('Send later')}
            title={protect ? t('A protected message is sent at once') : t('Send later')}
            aria-expanded={laterOpen}
            disabled={busy || protect !== undefined || !maySend}
            onClick={() => setLaterOpen((open) => !open)}
            className="flex h-9 items-center gap-2 rounded-[9px] px-2.5 text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ClockIcon />
            <span className="max-sm:hidden">{scheduling ? t('Scheduling') : t('Send later')}</span>
          </button>
          {laterOpen && (
            <div role="menu" aria-label={t('When to send')} className="absolute bottom-full left-0 z-20 mb-1.5 flex w-72 flex-col gap-px rounded-xl border border-line bg-panel p-1 shadow-menu">
              {laterChoices().map(({ label, when }) => (
                <button
                  key={label}
                  type="button"
                  role="menuitem"
                  onClick={() => void sendLater(when)}
                  className="flex min-h-8 items-center justify-between gap-3 rounded-md px-2.5 text-left text-[13px] hover:bg-hover max-lg:min-h-10"
                >
                  <span>{label}</span>
                  <span className="flex-none text-xs text-fg-3">{whenLabel(when)}</span>
                </button>
              ))}
              <div className="mt-1 border-t border-line px-2.5 pt-2.5">
                <TypedWhen label={t('Or type when')} action={t('Schedule')} onChoose={(when) => void sendLater(when)} />
              </div>
              <div className="mt-1 flex flex-col gap-2 px-2.5 pt-1.5 pb-1.5">
                <label htmlFor={bodyId + '-when'} className="text-[13px] text-fg-3">
                  {t('Or pick a date and time')}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id={bodyId + '-when'}
                    type="datetime-local"
                    value={customWhen}
                    onChange={(e) => setCustomWhen(e.target.value)}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-line-strong bg-transparent px-2 text-fg outline-none focus:border-fg-3"
                  />
                  <PrimaryButton type="button" disabled={!customWhen} onClick={() => void sendLater(new Date(customWhen))} className="h-9 rounded-[9px] px-3">
                    {t('Schedule')}
                  </PrimaryButton>
                </div>
              </div>
            </div>
          )}
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          tabIndex={-1}
          aria-hidden="true"
          className="hidden"
          onChange={(e) => void attach(e.target.files)}
        />
        <button
          type="button"
          aria-label={t('Attach files')}
          title={t('Attach files')}
          disabled={busy}
          onClick={() => fileInput.current?.click()}
          className="flex size-9 items-center justify-center rounded-[9px] text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
        >
          <PaperclipIcon />
        </button>
        {/* An empty subject line is filled with the one AI suggests; one already written, or a reply's, is left alone. */}
        {ai.on && <HelpMeWrite editor={editor} replyTo={draft.inReplyTo} name={identity?.displayName} subject={draft.subject} to={draft.to} disabled={busy} onSubject={aiSubject} />}
        {ai.on && <AiMenu editor={editor} disabled={busy} />}
        <button
          type="button"
          aria-label={t('Mark as important')}
          title={draft.important ? t('Marked as important. Click to send it as normal.') : t('Mark as important')}
          aria-pressed={draft.important ?? false}
          disabled={busy}
          onClick={() => set({ important: !draft.important })}
          className={
            'flex h-9 items-center gap-1.5 rounded-[9px] px-2 disabled:cursor-not-allowed disabled:opacity-50 ' +
            (draft.important ? 'bg-selected text-important' : 'text-fg-2 hover:bg-hover hover:text-fg')
          }
        >
          <ImportantIcon />
          {draft.important && <span className="pr-1 text-[13px] max-sm:hidden">{t('Important')}</span>}
        </button>
        {/* Reminds the writer if nobody has answered after this long; an answer in the conversation cancels it. */}
        <select
          aria-label={t('Remind me if nobody replies')}
          title={t('Remind me if nobody replies')}
          value={draft.followUpDays ?? ''}
          disabled={busy}
          onChange={(e) => (e.target.value ? set({ followUpDays: Number(e.target.value) }) : setDraft(({ followUpDays: _off, ...rest }) => rest))}
          className={
            'h-9 max-w-[150px] rounded-[9px] bg-transparent px-1.5 text-[13px] outline-none hover:bg-hover disabled:opacity-50 ' +
            (draft.followUpDays ? 'bg-selected text-fg' : 'text-fg-2')
          }
        >
          <option value="">{t('No reminder')}</option>
          <option value="1">{t('Remind if no reply in 1 day')}</option>
          <option value="3">{t('Remind if no reply in 3 days')}</option>
          <option value="7">{t('Remind if no reply in a week')}</option>
          <option value="14">{t('Remind if no reply in 2 weeks')}</option>
        </select>
        <div className="relative">
          <button
            type="button"
            aria-label={t('Templates')}
            title={t('Templates')}
            aria-expanded={templatesOpen}
            disabled={busy}
            onClick={() => setTemplatesOpen((open) => !open)}
            className="flex size-9 items-center justify-center rounded-[9px] text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
          >
            <TemplateIcon />
          </button>
          {templatesOpen && (
            <div role="menu" aria-label={t('Templates')} className="absolute bottom-full left-0 z-20 mb-1.5 flex w-72 max-w-[calc(100vw-48px)] flex-col gap-px rounded-xl border border-line bg-panel p-1 shadow-menu max-sm:left-auto max-sm:right-[-80px]">
              <div className="flex max-h-56 flex-col gap-px overflow-y-auto">
                {templates.length === 0 && <p className="px-2.5 py-2 text-[13px] text-fg-3">{t('No templates yet. Save this message as one below, or add them in Settings, under Mail.')}</p>}
                {templates.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    role="menuitem"
                    onClick={() => insertTemplate(template)}
                    className="flex min-h-9 flex-none flex-col justify-center rounded-md px-2.5 py-1 text-left text-[13px] hover:bg-hover"
                  >
                    <span className="truncate">{template.name}</span>
                    <span className="truncate text-xs text-fg-3">{template.text.trim().replace(/\s+/g, ' ')}</span>
                  </button>
                ))}
              </div>
              <div className="mt-1 flex flex-col gap-2 border-t border-line px-2.5 pt-2.5 pb-1.5">
                <label htmlFor={bodyId + '-template'} className="text-[13px] text-fg-3">
                  {t('Save this message as a template')}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id={bodyId + '-template'}
                    value={templateName}
                    onChange={(e) => setTemplateName(e.target.value)}
                    onKeyDown={(e) => {
                      // Enter here saves the template; it must not send the message.
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      saveAsTemplate();
                    }}
                    maxLength={80}
                    placeholder={t('Name')}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-line-strong bg-transparent px-2 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
                  />
                  <PrimaryButton type="button" disabled={saveTemplate.isPending || !templateName.trim() || !draft.text.trim()} onClick={saveAsTemplate} className="h-9 rounded-[9px] px-3">
                    {t('Save')}
                  </PrimaryButton>
                </div>
                {saveTemplate.error && <p role="alert" className="text-[13px] text-fg-2">{saveTemplate.error.message}</p>}
              </div>
            </div>
          )}
        </div>
        <div className="relative">
          <button
            type="button"
            aria-label={t('More sending options')}
            title={t('Receipts, protection and files sent as links')}
            aria-expanded={optionsOpen}
            disabled={busy}
            onClick={() => setOptionsOpen((open) => !open)}
            className={
              'flex size-9 items-center justify-center rounded-[9px] hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50 ' +
              (draft.readReceipt || draft.deliveryReceipt || protect || smimeChosen?.sign || smimeChosen?.encrypt ? 'bg-selected text-fg' : 'text-fg-2')
            }
          >
            <MoreIcon />
          </button>
          {optionsOpen && (
            <div role="dialog" aria-label={t('More sending options')} className="absolute bottom-full left-0 z-20 mb-1.5 flex w-80 max-w-[calc(100vw-48px)] flex-col gap-1 rounded-xl bg-panel-2 p-2 text-[13px] shadow-pop max-sm:right-[-120px] max-sm:left-auto">
              <label className="flex min-h-9 cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 hover:bg-hover">
                <input type="checkbox" className="mt-0.5 accent-accent" checked={draft.readReceipt ?? false} onChange={(e) => set({ readReceipt: e.target.checked })} />
                <span className="flex flex-col">
                  <span className="text-fg">{t('Ask for a read receipt')}</span>
                  <span className="text-fg-3">{t('Their mail app may say when it was opened. Many never do, and people can decline.')}</span>
                </span>
              </label>
              <label className="flex min-h-9 cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 hover:bg-hover">
                <input type="checkbox" className="mt-0.5 accent-accent" checked={draft.deliveryReceipt ?? false} onChange={(e) => set({ deliveryReceipt: e.target.checked })} />
                <span className="flex flex-col">
                  <span className="text-fg">{t('Ask for delivery reports')}</span>
                  <span className="text-fg-3">{t('Mail servers that offer them report back when the message reaches the recipient\'s server.')}</span>
                </span>
              </label>
              {smimeOverview && smimeOverview.certificates.length > 0 && (() => {
                const own = smimeOverview.identities.find((i) => i.id === identity?.id);
                // An administrator's rule signs everything from an address with a certificate; it cannot be unticked.
                const ruled = smimeOverview.policy !== 'off' && smimeOverview.certificates.some((c) => c.emails.includes((identity?.address ?? '').toLowerCase()));
                const chosen = smimeChosen ?? { sign: own?.sign ?? false, encrypt: own?.encrypt ?? false };
                const now = ruled ? { ...chosen, sign: true } : chosen;
                return (
                  <>
                    <div className="my-1 border-t border-line" />
                    <label className="flex min-h-9 cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 hover:bg-hover">
                      <input type="checkbox" className="mt-0.5 accent-accent" checked={now.sign} disabled={ruled} onChange={(e) => setSmimeChosen({ ...now, sign: e.target.checked })} />
                      <span className="flex flex-col">
                        <span className="text-fg">{t('Sign with S/MIME')}</span>
                        <span className="text-fg-3">{ruled ? t('Always signed: your administrator asks for it.') : t('Recipients can tell it is from you and was not changed on the way.')}</span>
                      </span>
                    </label>
                    <label className="flex min-h-9 cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 hover:bg-hover">
                      <input type="checkbox" className="mt-0.5 accent-accent" checked={now.encrypt} onChange={(e) => setSmimeChosen({ ...now, encrypt: e.target.checked })} />
                      <span className="flex flex-col">
                        <span className="text-fg">{t('Encrypt with S/MIME')}</span>
                        <span className="text-fg-3">{t('Only the recipients can read it. Each needs a certificate known to Dakiya, learned from their signed mail.')}</span>
                      </span>
                    </label>
                  </>
                );
              })()}
              <div className="my-1 border-t border-line" />
              <label className={'flex min-h-9 items-start gap-2.5 rounded-lg px-2 py-1.5 ' + (links?.protect ? 'cursor-pointer hover:bg-hover' : 'opacity-60')}>
                <input
                  type="checkbox"
                  className="mt-0.5 accent-accent"
                  disabled={!links?.protect}
                  checked={protect !== undefined}
                  onChange={(e) => setProtect(e.target.checked ? { days: 7, password: '' } : undefined)}
                />
                <span className="flex flex-col">
                  <span className="text-fg">
                    <ShieldIcon size={13} className="mr-1 inline align-[-2px]" />
                    {t('Protect this message')}
                  </span>
                  <span className="text-fg-3">
                    {!links?.protect
                      ? t('Not available: the server needs to know its own web address first.')
                      : t('Recipients get a link and read it on Dakiya, where it stops working after a while. No attachments; send files as links.')}
                  </span>
                </span>
              </label>
              {protect && (
                <div className="flex flex-col gap-2 px-2 pb-1.5 pl-8">
                  <label className="flex items-center gap-2">
                    <span className="flex-none text-fg-3">{t('Readable for')}</span>
                    <select
                      value={protect.days}
                      onChange={(e) => setProtect({ ...protect, days: Number(e.target.value) })}
                      className="h-8 min-w-0 flex-1 rounded-lg border border-line-strong bg-panel-2 px-1.5 text-fg outline-none"
                    >
                      {LINK_DAYS.map((d) => (
                        <option key={d.days} value={d.days}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <input
                    type="text"
                    autoComplete="off"
                    aria-label={t('Password to open it (optional)')}
                    placeholder={t('Password to open it (optional)')}
                    value={protect.password}
                    maxLength={200}
                    onChange={(e) => setProtect({ ...protect, password: e.target.value })}
                    className="h-8 rounded-lg border border-line-strong bg-transparent px-2 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
                  />
                  <span className="text-fg-3">{t('Give them the password some other way: by phone or a message, never in this email.')}</span>
                </div>
              )}
              {links?.files && (
                <>
                  <div className="my-1 border-t border-line" />
                  <div className="flex flex-col gap-2 px-2 py-1.5">
                    <span className="text-fg">
                      <LinkIcon size={13} className="mr-1 inline align-[-2px]" />
                      {t('Send a file as a link')}
                    </span>
                    <span className="text-fg-3">{t('For files too large to attach, up to {value}. Anyone with the link can download it until it expires.', { value: formatSize(links.maxFileBytes) })}</span>
                    <div className="flex items-center gap-2">
                      <select value={linkDays} onChange={(e) => setLinkDays(Number(e.target.value))} aria-label={t('How long the link works')} className="h-8 min-w-0 flex-1 rounded-lg border border-line-strong bg-panel-2 px-1.5 text-fg outline-none">
                        {LINK_DAYS.map((d) => (
                          <option key={d.days} value={d.days}>
                            {t('Works for {value}', { value: d.label.toLowerCase() })}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => {
                          setOptionsOpen(false);
                          linkInput.current?.click();
                        }}
                        className="h-8 flex-none rounded-lg bg-primary px-3 font-medium text-on-primary"
                      >
                        {t('Choose a file')}
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
        <input ref={linkInput} type="file" multiple tabIndex={-1} aria-hidden="true" className="hidden" onChange={(e) => void sendAsLinks(e.target.files)} />
        {uploading && <span className="text-xs text-fg-3">{t('Uploading')}</span>}
        <GhostButton type="button" onClick={discard} disabled={send.isPending} className="h-9 rounded-[9px] px-3">
          {t('Discard')}
        </GhostButton>
        {account && <span className="ml-auto truncate pr-1.5 text-xs text-fg-3">via {via(account)}</span>}
      </div>
    </form>
    </div>
    </>
  );
}
