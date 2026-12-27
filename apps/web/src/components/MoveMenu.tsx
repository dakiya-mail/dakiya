import type { Mailbox } from '@dakiya/shared';
import { useEffect, useRef, useState } from 'react';
import { moveTargets } from '../lib/folders';
import { MoveIcon } from './icons';
import { FolderGlyph } from './ui';
import { t } from '../lib/i18n';

interface Props {
  mailboxes: Mailbox[];
  /** The account the messages belong to. Absent when a selection spans several accounts. */
  accountId: string | undefined;
  /** The folder the messages are in now; it is left out of the choices. */
  currentMailboxId?: string | undefined;
  disabled?: boolean;
  onMove: (mailbox: Mailbox) => void;
}

/** A toolbar button that opens the list of folders a message can be moved to. */
export function MoveMenu({ mailboxes, accountId, currentMailboxId, disabled, onMove }: Props) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const targets = accountId ? moveTargets(mailboxes, accountId).filter((t) => t.mailbox.id !== currentMailboxId) : [];
  const unavailable = disabled || !accountId;

  // Close when the reader clicks elsewhere or presses Escape.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Taken: only the menu closes, not the message under it.
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={container} className="relative flex-none">
      <button
        type="button"
        aria-label={t('Move to folder')}
        aria-haspopup="menu"
        aria-expanded={open}
        title={accountId ? t('Move to folder') : t('Select messages from one account to move them to a folder')}
        disabled={unavailable}
        onClick={() => setOpen((value) => !value)}
        className="flex size-[34px] items-center justify-center rounded-lg text-fg-2 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 max-lg:size-10"
      >
        <MoveIcon size={17} />
      </button>
      {open && (
        <div role="menu" className="absolute top-full left-0 z-20 mt-1 flex max-h-[60vh] w-64 flex-col gap-px overflow-y-auto rounded-xl border border-line bg-panel p-1 shadow-menu">
          {targets.length === 0 && <p className="px-2.5 py-2 text-[13px] text-fg-3">{t('No other folders in this account.')}</p>}
          {targets.map(({ mailbox, label, depth }) => (
            <button
              key={mailbox.id}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onMove(mailbox);
              }}
              style={{ paddingLeft: 10 + depth * 16 }}
              className="flex min-h-8 items-center gap-2.5 rounded-md pr-2.5 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg max-lg:min-h-10"
            >
              <span className="flex flex-none text-fg-3">
                <FolderGlyph color={mailbox.color} size={15} />
              </span>
              <span className="min-w-0 truncate">{label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
