import { useEffect, useRef, useState, type ComponentType, type PointerEvent as ReactPointerEvent } from 'react';
import { MinusIcon, PlusIcon, RotateLeftIcon, RotateRightIcon } from './icons';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

/** The side of the picture that is kept. */
const OUTPUT = 256;
const MAX_ZOOM = 5;
/** Photos from a camera are far larger than needed; they are worked on at this size at most, which keeps dragging smooth. */
const WORKING_SIDE = 1600;

interface Props {
  /** The picture file the reader chose. */
  file: File;
  /** Called with the chosen part as a `data:` address, small enough to keep with a contact. */
  onDone: (photo: string) => void;
  onCancel: () => void;
}

interface Point {
  x: number;
  y: number;
}

/** The picture being positioned: its pixels, and an address to show them from. */
interface Working {
  canvas: HTMLCanvasElement;
  url: string;
}

/** Whether a picture has see-through parts anywhere: a logo on nothing, a cut-out. */
export function hasSeeThrough(data: ArrayLike<number>): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true;
  return false;
}

/** The most a contact's or account's picture may be, written out as the server takes it (a data: address of 350,000 characters). */
const MOST_CHARS = 340_000;

/**
 * A picture as it is kept: PNG when it has see-through parts, which JPEG would fill with black (and which then show
 * on either theme, on a backing that suits them); JPEG otherwise, being smaller. A PNG too large is made smaller.
 */
export function pictureData(canvas: HTMLCanvasElement): string {
  const context = canvas.getContext('2d');
  const clear = context ? hasSeeThrough(context.getImageData(0, 0, canvas.width, canvas.height).data) : false;
  if (!clear) return canvas.toDataURL('image/jpeg', 0.88);
  let png = canvas.toDataURL('image/png');
  for (let side = canvas.width; png.length > MOST_CHARS && side > 64; ) {
    side = Math.round(side * 0.75);
    const smaller = document.createElement('canvas');
    smaller.width = smaller.height = side;
    smaller.getContext('2d')?.drawImage(canvas, 0, 0, side, side);
    png = smaller.toDataURL('image/png');
  }
  return png;
}

function working(source: CanvasImageSource, width: number, height: number, quarterTurns = 0): Working {
  const shrink = Math.min(1, WORKING_SIDE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * shrink));
  const h = Math.max(1, Math.round(height * shrink));
  const sideways = quarterTurns % 2 !== 0;
  const canvas = document.createElement('canvas');
  canvas.width = sideways ? h : w;
  canvas.height = sideways ? w : h;
  const context = canvas.getContext('2d')!;
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate((quarterTurns * Math.PI) / 2);
  context.drawImage(source, -w / 2, -h / 2, w, h);
  // PNG, so a picture with see-through parts is not shown filled with black while it is being placed.
  return { canvas, url: canvas.toDataURL('image/png') };
}

function ToolButton({ label, Icon, onClick, disabled }: { label: string; Icon: ComponentType<{ size?: number }>; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-9 flex-none items-center justify-center rounded-lg text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
    >
      <Icon size={16} />
    </button>
  );
}

/**
 * Chooses which part of a picture becomes a contact's picture. Drag to move it under the circle;
 * zoom with the slider, the mouse wheel, two fingers or the + and − keys; turn it with the rotate buttons.
 */
export function PhotoCropper({ file, onDone, onCancel }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [picture, setPicture] = useState<Working>();
  const [problem, setProblem] = useState<string>();
  const [zoom, setZoom] = useState(1);
  // The point of the picture, in its own pixels, that sits at the middle of the circle.
  const [centre, setCentre] = useState<Point>({ x: 0, y: 0 });
  // The square the picture is positioned in, as large as the window allows.
  const [view] = useState(() => Math.max(200, Math.min(340, window.innerWidth - 80, window.innerHeight - 330)));
  // Fingers or the mouse on the picture, by pointer.
  const pointers = useRef(new Map<number, Point>());

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    const loading = new Image();
    loading.onload = () => {
      const next = working(loading, loading.naturalWidth, loading.naturalHeight);
      setPicture(next);
      setCentre({ x: next.canvas.width / 2, y: next.canvas.height / 2 });
      URL.revokeObjectURL(url);
    };
    loading.onerror = () => {
      setProblem(t('That file could not be read as a picture.'));
      URL.revokeObjectURL(url);
    };
    loading.src = url;
  }, [file]);

  const width = picture?.canvas.width ?? 1;
  const height = picture?.canvas.height ?? 1;
  // At zoom 1 the shorter side of the picture just fills the square.
  const fit = view / Math.min(width, height);
  const scale = fit * zoom;
  /** Keeps the square inside the picture, so no empty edge can be chosen. */
  const within = (point: Point, atScale: number): Point => {
    const half = view / (2 * atScale);
    return { x: Math.min(width - half, Math.max(half, point.x)), y: Math.min(height - half, Math.max(half, point.y)) };
  };
  const at = within(centre, scale);

  /** Zooms, keeping the point of the picture under `anchor` (measured from the middle of the square) where it is. */
  function zoomTo(next: number, anchor: Point = { x: 0, y: 0 }) {
    const clamped = Math.min(MAX_ZOOM, Math.max(1, next));
    const nextScale = fit * clamped;
    const held = { x: at.x + anchor.x / scale, y: at.y + anchor.y / scale };
    setZoom(clamped);
    setCentre(within({ x: held.x - anchor.x / nextScale, y: held.y - anchor.y / nextScale }, nextScale));
  }

  function turn(quarterTurns: number) {
    if (!picture) return;
    const next = working(picture.canvas, picture.canvas.width, picture.canvas.height, quarterTurns);
    setPicture(next);
    setZoom(1);
    setCentre({ x: next.canvas.width / 2, y: next.canvas.height / 2 });
  }

  function reset() {
    setZoom(1);
    setCentre({ x: width / 2, y: height / 2 });
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
  }
  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const before = pointers.current.get(event.pointerId);
    if (!before) return;
    const now = { x: event.clientX, y: event.clientY };
    const others = [...pointers.current.entries()].filter(([id]) => id !== event.pointerId).map(([, point]) => point);
    pointers.current.set(event.pointerId, now);
    const other = others[0];
    if (other) {
      // Two fingers: the change in the distance between them is the zoom.
      const was = Math.hypot(before.x - other.x, before.y - other.y);
      const is = Math.hypot(now.x - other.x, now.y - other.y);
      if (was > 0) zoomTo(zoom * (is / was));
      return;
    }
    setCentre(within({ x: at.x - (now.x - before.x) / scale, y: at.y - (now.y - before.y) / scale }, scale));
  }
  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => pointers.current.delete(event.pointerId);

  function save() {
    if (!picture) return;
    const side = view / scale;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = Math.round(Math.min(OUTPUT, side));
    const context = canvas.getContext('2d');
    if (!context) return setProblem(t('This browser cannot prepare pictures.'));
    context.imageSmoothingQuality = 'high';
    context.drawImage(picture.canvas, at.x - side / 2, at.y - side / 2, side, side, 0, 0, canvas.width, canvas.height);
    onDone(pictureData(canvas));
  }

  /** The picture as it will look in a circle of this size. */
  const preview = (size: number) => {
    const ratio = size / view;
    return (
      <span style={{ width: size, height: size }} className="relative block flex-none overflow-hidden rounded-full bg-bg">
        {picture && (
          <img
            src={picture.url}
            alt=""
            style={{ width: width * scale * ratio, height: height * scale * ratio, left: size / 2 - at.x * scale * ratio, top: size / 2 - at.y * scale * ratio }}
            className="absolute max-w-none"
          />
        )}
      </span>
    );
  };

  return (
    <dialog
      ref={dialogRef}
      onClose={onCancel}
      aria-labelledby="crop-title"
      style={{ width: view + 48 }}
      className="m-auto max-w-[calc(100%-16px)] overflow-hidden rounded-2xl bg-panel-2 p-0 text-fg shadow-pop backdrop:bg-scrim"
    >
      <div className="flex flex-col gap-4 p-6">
        <h2 id="crop-title" className="text-[17px] leading-tight font-semibold tracking-[-0.02em]">
          {t('Position the picture')}
        </h2>
        {problem && <ErrorNote>{problem}</ErrorNote>}
        {picture && (
          <>
            <div
              role="img"
              aria-label={t('The part of the picture that will be kept. Drag to move it; use the arrow keys, and plus and minus to zoom.')}
              tabIndex={0}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerEnd}
              onPointerCancel={onPointerEnd}
              onDoubleClick={() => zoomTo(zoom > 1.01 ? 1 : 2)}
              onWheel={(event) => {
                const box = event.currentTarget.getBoundingClientRect();
                zoomTo(zoom * Math.exp(-event.deltaY * 0.0015), { x: event.clientX - box.left - view / 2, y: event.clientY - box.top - view / 2 });
              }}
              onKeyDown={(event) => {
                const step = 16 / scale;
                const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
                const move = moves[event.key];
                if (move) {
                  event.preventDefault();
                  setCentre(within({ x: at.x + move[0], y: at.y + move[1] }, scale));
                } else if (event.key === '+' || event.key === '=') zoomTo(zoom * 1.1);
                else if (event.key === '-') zoomTo(zoom / 1.1);
              }}
              style={{ width: view, height: view }}
              className="relative flex-none cursor-grab touch-none overflow-hidden rounded-xl bg-bg select-none active:cursor-grabbing"
            >
              <img
                src={picture.url}
                alt=""
                draggable={false}
                style={{ width: width * scale, height: height * scale, left: view / 2 - at.x * scale, top: view / 2 - at.y * scale }}
                className="pointer-events-none absolute max-w-none"
              />
              {/* Everything outside the circle is dimmed: the picture is shown round wherever it is used. */}
              <div className="pointer-events-none absolute inset-0 rounded-full shadow-[0_0_0_9999px_var(--dk-scrim)] ring-1 ring-line-strong" />
            </div>

            <div className="flex items-center gap-1">
              <ToolButton label={t('Zoom out')} Icon={MinusIcon} disabled={zoom <= 1} onClick={() => zoomTo(zoom / 1.25)} />
              <input type="range" aria-label={t('Zoom')} min={1} max={MAX_ZOOM} step={0.01} value={zoom} onChange={(e) => zoomTo(Number(e.target.value))} className="min-w-0 flex-1 accent-accent" />
              <ToolButton label={t('Zoom in')} Icon={PlusIcon} disabled={zoom >= MAX_ZOOM} onClick={() => zoomTo(zoom * 1.25)} />
            </div>

            <div className="flex items-center gap-1">
              <ToolButton label={t('Turn left')} Icon={RotateLeftIcon} onClick={() => turn(-1)} />
              <ToolButton label={t('Turn right')} Icon={RotateRightIcon} onClick={() => turn(1)} />
              <button type="button" onClick={reset} disabled={zoom === 1 && at.x === width / 2 && at.y === height / 2} className="h-9 rounded-lg px-2.5 text-[13px] text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40">
                {t('Reset')}
              </button>
              <span className="flex-1" />
              {/* How it will look: beside a name on a contact's page, and in a list. */}
              <span className="flex items-end gap-2.5" aria-hidden="true">
                {preview(56)}
                {preview(32)}
              </span>
            </div>
          </>
        )}
        <div className="flex items-center gap-2 pt-1">
          <PrimaryButton type="button" disabled={!picture} onClick={save}>
            {t('Use this picture')}
          </PrimaryButton>
          <GhostButton type="button" onClick={() => dialogRef.current?.close()}>
            {t('Cancel')}
          </GhostButton>
        </div>
      </div>
    </dialog>
  );
}
