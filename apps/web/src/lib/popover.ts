import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/**
 * A small panel that opens beside the button that asked for it. It is placed against the window
 * rather than the line the button sits in, so nothing that clips that line can cut it off, and it
 * closes on a click elsewhere, on Escape, and when the page moves under it.
 */
export function usePopover<A extends HTMLElement>(width: number): {
  open: boolean;
  setOpen: (open: boolean) => void;
  anchor: RefObject<A | null>;
  panel: RefObject<HTMLDivElement | null>;
  /** Where the panel goes. Hidden for the one frame it takes to measure it. */
  style: { left: number; top: number; width: number; visibility: 'visible' | 'hidden' };
} {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ left: number; top: number }>();
  const anchor = useRef<A>(null);
  const panel = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) return setPlace(undefined);
    if (!anchor.current) return;
    const from = anchor.current.getBoundingClientRect();
    const height = panel.current?.offsetHeight ?? 0;
    const left = Math.max(8, Math.min(from.left, window.innerWidth - Math.min(width, window.innerWidth - 16) - 8));
    const below = from.bottom + 6;
    // Above the button when there is no room beneath it.
    setPlace({ left, top: below + height > window.innerHeight - 8 ? Math.max(8, from.top - height - 6) : below });
  }, [open, width]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !anchor.current?.contains(target)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      close();
      anchor.current?.focus();
    };
    const onScroll = (event: Event) => !panel.current?.contains(event.target as Node) && close();
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  return { open, setOpen, anchor, panel, style: { left: place?.left ?? 0, top: place?.top ?? 0, width, visibility: place ? 'visible' : 'hidden' } };
}
