import type { AttachmentInfo } from '@dakiya/shared';
import { useEffect, useRef, useState } from 'react';
import { attachmentUrl } from '../lib/api';
import { formatSize } from '../lib/compose';
import { BackIcon, CloseIcon } from './icons';
import { ErrorNote } from './ui';
import { t } from '../lib/i18n';

type Kind = 'image' | 'pdf' | 'text' | 'audio' | 'video';

const TEXT_NAMES = /\.(txt|csv|tsv|md|log|json|xml|ya?ml|ini|ics|vcf)$/i;
/** Text files are shown up to this size; anything longer is cut off with a note. */
const TEXT_LIMIT = 512 * 1024;

/** How an attachment can be looked at here, or undefined when it can only be downloaded. */
export function previewKind(attachment: Pick<AttachmentInfo, 'mimeType' | 'filename'>): Kind | undefined {
  const type = attachment.mimeType.toLowerCase().split(';')[0]!.trim();
  if (/^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/.test(type)) return 'image';
  if (type === 'application/pdf' || (type === 'application/octet-stream' && /\.pdf$/i.test(attachment.filename))) return 'pdf';
  if (/^audio\/(mpeg|mp4|ogg|wav|x-wav|webm|aac|flac)$/.test(type)) return 'audio';
  if (/^video\/(mp4|webm|ogg)$/.test(type)) return 'video';
  if (type.startsWith('text/') ? type !== 'text/html' : TEXT_NAMES.test(attachment.filename) && type === 'application/octet-stream') return 'text';
  if (/^application\/(json|xml)$/.test(type)) return 'text';
  return undefined;
}

/** The type the browser is told the bytes are. Only ever one of the kinds shown here, never a web page. */
function shownAs(kind: Kind, attachment: AttachmentInfo): string {
  if (kind === 'pdf') return 'application/pdf';
  if (kind === 'text') return 'text/plain';
  return attachment.mimeType.toLowerCase().split(';')[0]!.trim();
}

interface Props {
  emailId: string;
  /** The message's attachments that can be shown, in order. */
  attachments: AttachmentInfo[];
  /** Which of them to open on. */
  startAt: number;
  onClose: () => void;
}

/**
 * Shows a picture, PDF, text, sound or video attachment without downloading it to a file.
 * The server only ever hands attachments over as downloads, so the bytes are fetched and
 * shown from memory: a picture as a picture, a PDF in the browser's own reader.
 */
export function AttachmentViewer({ emailId, attachments, startAt, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [at, setAt] = useState(startAt);
  const attachment = attachments[at]!;
  const kind = previewKind(attachment)!;
  const [loaded, setLoaded] = useState<{ index: number; url: string; text?: string; cut?: boolean }>();
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  useEffect(() => {
    let url: string | undefined;
    let gone = false;
    setProblem(undefined);
    void (async () => {
      try {
        const response = await fetch(attachmentUrl(emailId, attachment.index), { credentials: 'same-origin' });
        if (!response.ok) throw new Error(t('The attachment could not be loaded.'));
        const bytes = await response.arrayBuffer();
        if (gone) return;
        url = URL.createObjectURL(new Blob([bytes], { type: shownAs(kind, attachment) }));
        const text = kind === 'text' ? new TextDecoder('utf-8').decode(bytes.slice(0, TEXT_LIMIT)) : undefined;
        setLoaded({ index: attachment.index, url, ...(text === undefined ? {} : { text, cut: bytes.byteLength > TEXT_LIMIT }) });
      } catch (err) {
        if (!gone) setProblem(err instanceof Error ? err.message : t('The attachment could not be loaded.'));
      }
    })();
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [emailId, attachment, kind]);

  const ready = loaded?.index === attachment.index ? loaded : undefined;
  const step = (by: number) => setAt((current) => (current + by + attachments.length) % attachments.length);
  const tool = 'flex h-9 flex-none items-center justify-center rounded-lg px-2.5 text-fg-2 hover:bg-hover hover:text-fg';

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-label={attachment.filename}
      onKeyDown={(event) => {
        if (attachments.length < 2) return;
        if (event.key === 'ArrowLeft') step(-1);
        else if (event.key === 'ArrowRight') step(1);
      }}
      className="m-auto flex h-[calc(100dvh-32px)] max-h-none w-[min(1100px,calc(100%-32px))] max-w-none flex-col overflow-hidden rounded-2xl bg-panel-2 p-0 text-fg shadow-pop backdrop:bg-scrim [&:not([open])]:hidden"
    >
      <div className="flex flex-none items-center gap-2 border-b border-line py-2 pr-2 pl-4">
        <span className="flex min-w-0 flex-1 items-baseline gap-2.5">
          <span className="min-w-0 truncate font-medium">{attachment.filename}</span>
          <span className="flex-none text-xs text-fg-3">{formatSize(attachment.size)}</span>
        </span>
        {attachments.length > 1 && (
          <>
            <span className="flex-none text-xs text-fg-3">
              {at + 1} of {attachments.length}
            </span>
            <button type="button" aria-label={t('Previous attachment')} title={t('Previous')} onClick={() => step(-1)} className={tool}>
              <BackIcon size={16} />
            </button>
            <button type="button" aria-label={t('Next attachment')} title={t('Next')} onClick={() => step(1)} className={tool}>
              <BackIcon size={16} className="rotate-180" />
            </button>
          </>
        )}
        <a href={attachmentUrl(emailId, attachment.index)} download={attachment.filename} className={tool + ' text-[13px]'}>
          {t('Download')}
        </a>
        <button type="button" aria-label={t('Close')} onClick={() => dialogRef.current?.close()} className={tool}>
          <CloseIcon size={14} strokeWidth={1.8} />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-bg">
        {problem ? (
          <div className="p-6">
            <ErrorNote>{problem}</ErrorNote>
          </div>
        ) : !ready ? (
          <p className="text-[13px] text-fg-3">{t('Loading')}</p>
        ) : kind === 'image' ? (
          // As a picture, nothing inside the file can run, whatever kind of picture it is.
          <img src={ready.url} alt={attachment.filename} className="max-h-full max-w-full object-contain" />
        ) : kind === 'pdf' ? (
          <iframe src={ready.url} title={attachment.filename} className="size-full bg-paper" />
        ) : kind === 'audio' ? (
          <audio src={ready.url} controls autoPlay={false} className="w-[min(520px,90%)]" />
        ) : kind === 'video' ? (
          <video src={ready.url} controls className="max-h-full max-w-full" />
        ) : (
          <pre className="size-full overflow-auto p-5 font-mono text-[13px] leading-[1.6] break-words whitespace-pre-wrap select-text">
            {ready.text}
            {ready.cut && t('\n\n… The rest of this file is not shown. Download it to see all of it.')}
          </pre>
        )}
      </div>
    </dialog>
  );
}
