import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { hexToHsv, hsvToHex, normalizeHex, type Hsv } from '../lib/color';
import { usePopover } from '../lib/popover';
import { PrimaryButton } from './ui';
import { t } from '../lib/i18n';

const clamp = (n: number) => Math.min(1, Math.max(0, n));

/**
 * "Another colour": a button that opens Dakiya's own picker beside it, a square of shades, a strip of hues and the
 * colour as #rrggbb to read or type. Nothing is kept until Use colour; Escape or a click elsewhere leaves it as it was.
 * `children` is what the button shows.
 */
export function ColorPicker({ value, onPick, label, className, children }: { value: string; onPick: (color: string) => void; label: string; className: string; children: ReactNode }) {
  const { open, setOpen, anchor, panel, style } = usePopover<HTMLButtonElement>(248);
  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(value));
  const [typed, setTyped] = useState(value);
  const color = hsvToHex(hsv);

  function show(next: boolean) {
    if (next) {
      setHsv(hexToHsv(value));
      setTyped(normalizeHex(value) ?? value);
    }
    setOpen(next);
  }
  function change(next: Hsv) {
    setHsv(next);
    setTyped(hsvToHex(next));
  }

  return (
    <>
      <button ref={anchor} type="button" title={label} aria-label={label} aria-expanded={open} onClick={() => show(!open)} className={className}>
        {children}
      </button>
      {open && (
        <div ref={panel} role="dialog" aria-label={label} style={style} className="fixed z-50 flex max-w-[calc(100vw-16px)] flex-col gap-3 rounded-xl bg-panel-2 p-3 text-fg shadow-pop">
          <ShadeSquare hsv={hsv} onChange={change} />
          <HueStrip hsv={hsv} onChange={change} />
          <div className="flex items-center gap-2">
            <span className="size-9 flex-none rounded-[9px]" style={{ backgroundColor: color }} />
            <input
              aria-label={t('Colour as #rrggbb')}
              value={typed}
              spellCheck={false}
              autoCapitalize="off"
              maxLength={7}
              onChange={(e) => {
                setTyped(e.target.value);
                const hex = normalizeHex(e.target.value);
                if (hex) setHsv(hexToHsv(hex));
              }}
              onKeyDown={(e) => e.key === 'Enter' && (onPick(color), setOpen(false))}
              className="h-9 min-w-0 flex-1 rounded-[9px] border border-line-strong bg-panel px-2.5 font-mono text-[13px] text-fg outline-none focus:border-fg-3"
            />
          </div>
          <PrimaryButton type="button" onClick={() => (onPick(color), setOpen(false), anchor.current?.focus())} className="h-9 rounded-[9px] px-4">
            {t('Use colour')}
          </PrimaryButton>
        </div>
      )}
    </>
  );
}

/** Follows a press and drag across an element, as fractions of its width and height. */
function useDrag(onMove: (x: number, y: number) => void) {
  const box = useRef<HTMLDivElement>(null);
  const at = (e: PointerEvent) => {
    const r = box.current!.getBoundingClientRect();
    onMove(clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height));
  };
  return {
    ref: box,
    onPointerDown: (e: PointerEvent) => {
      e.currentTarget.setPointerCapture(e.pointerId);
      at(e);
    },
    onPointerMove: (e: PointerEvent) => e.buttons > 0 && at(e),
  };
}

/** Saturation across, brightness down, for the hue chosen. Arrow keys move the marker too. */
function ShadeSquare({ hsv, onChange }: { hsv: Hsv; onChange: (hsv: Hsv) => void }) {
  const drag = useDrag((x, y) => onChange({ ...hsv, s: x, v: 1 - y }));
  const onKey = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    const moves: Record<string, Partial<Hsv>> = { ArrowLeft: { s: hsv.s - step }, ArrowRight: { s: hsv.s + step }, ArrowUp: { v: hsv.v + step }, ArrowDown: { v: hsv.v - step } };
    const move = moves[e.key];
    if (!move) return;
    e.preventDefault();
    onChange({ ...hsv, s: clamp(move.s ?? hsv.s), v: clamp(move.v ?? hsv.v) });
  };
  return (
    <div
      {...drag}
      role="slider"
      tabIndex={0}
      aria-label={t('Shade')}
      aria-valuetext={t('{colour}% colour, {bright}% bright', { colour: Math.round(hsv.s * 100), bright: Math.round(hsv.v * 100) })}
      onKeyDown={onKey}
      className="relative h-36 w-full cursor-crosshair touch-none rounded-[9px] outline-none focus-visible:ring-2 focus-visible:ring-fg-3"
      style={{ backgroundColor: hsvToHex({ h: hsv.h, s: 1, v: 1 }), backgroundImage: 'linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)' }}
    >
      <span
        className="pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.35)]"
        style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, backgroundColor: hsvToHex(hsv) }}
      />
    </div>
  );
}

const RAINBOW = 'linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)';

function HueStrip({ hsv, onChange }: { hsv: Hsv; onChange: (hsv: Hsv) => void }) {
  const drag = useDrag((x) => onChange({ ...hsv, h: Math.min(359.9, x * 360) }));
  const onKey = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 15 : 3;
    const delta = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -step : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? step : 0;
    if (!delta) return;
    e.preventDefault();
    onChange({ ...hsv, h: (hsv.h + delta + 360) % 360 });
  };
  return (
    <div
      {...drag}
      role="slider"
      tabIndex={0}
      aria-label={t('Hue')}
      aria-valuemin={0}
      aria-valuemax={360}
      aria-valuenow={Math.round(hsv.h)}
      onKeyDown={onKey}
      className="relative h-3 w-full cursor-pointer touch-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-fg-3"
      style={{ backgroundImage: RAINBOW }}
    >
      <span
        className="pointer-events-none absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.35)]"
        style={{ left: `${(hsv.h / 360) * 100}%`, backgroundColor: hsvToHex({ h: hsv.h, s: 1, v: 1 }) }}
      />
    </div>
  );
}
