import type { ButtonHTMLAttributes, ImgHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';
import { usePictureBacking } from '../lib/picture';
import { useId, useState } from 'react';
import { initials } from '../lib/format';
import { FolderIcon } from './icons';
import { withAs } from '../lib/sign-ins';

/**
 * For a field that holds a service's key or address rather than a sign-in: password managers are asked not to offer
 * to fill or save it. Browsers' own managers act on any password field whatever it says, so a key is typed into a text
 * field drawn as dots (`masked`) instead.
 */
export const notForPasswordManagers = {
  autoComplete: 'off',
  'data-1p-ignore': true,
  'data-lpignore': 'true',
  'data-bwignore': true,
  'data-protonpass-ignore': 'true',
  'data-form-type': 'other',
} as const;
export const masked = '[-webkit-text-security:disc]';

export function Field({
  label,
  mono,
  className = '',
  ...input
}: InputHTMLAttributes<HTMLInputElement> & { label: string; mono?: boolean }) {
  const id = useId();
  return (
    <div className={'flex min-w-0 flex-col gap-[7px] ' + className}>
      <label htmlFor={id} className="text-[13px] text-fg-2">
        {label}
      </label>
      <input
        id={id}
        className={
          'h-11 rounded-[10px] border border-line-strong bg-transparent px-3.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3 ' +
          (mono ? 'font-mono text-[13px]' : '')
        }
        {...input}
      />
    </div>
  );
}

export function PrimaryButton({ className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      className={
        'inline-flex h-10 items-center justify-center rounded-[10px] bg-primary px-[18px] font-medium text-on-primary disabled:cursor-not-allowed disabled:opacity-50 ' +
        className
      }
      {...props}
    />
  );
}

export function GhostButton({ className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      className={
        'inline-flex h-10 items-center justify-center rounded-[10px] px-3.5 text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50 ' +
        className
      }
      {...props}
    />
  );
}

/** An inline problem report. Announced to screen readers when it appears. */
export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="rounded-[10px] border border-line-strong px-3.5 py-2.5 text-[13px] text-fg-2">
      {children}
    </p>
  );
}

/** A folder icon, tinted when the reader has given the folder a colour. The colour is user data, so it is set inline. */
export function FolderGlyph({ color, size = 16 }: { color?: string | undefined; size?: number }) {
  return color ? (
    <FolderIcon size={size} className="flex-none" style={{ color }} fill="currentColor" fillOpacity={0.22} />
  ) : (
    <FolderIcon size={size} className="flex-none" />
  );
}

/** A small square in an account's colour. The colour is user data, so it is set inline. */
export function AccountMark({ color, title, photo }: { color: string; title?: string; photo?: string | undefined }) {
  // An account with a picture of its own shows it, a little larger than the colour square it stands in for.
  if (photo) return <Picture src={photo} title={title} width={16} height={16} className="size-4 flex-none rounded-[4px] object-cover" />;
  return <span title={title} className="size-2 flex-none rounded-[3px]" style={{ backgroundColor: color }} />;
}

/** A person's picture in a circle, or their initials when there is none. */
/** A picture of a person, account or sender: with a backing its artwork shows on, when it has see-through parts. */
export function Picture({ src, style, ...img }: ImgHTMLAttributes<HTMLImageElement> & { src: string }) {
  const backing = usePictureBacking(src);
  return <img src={src} alt="" {...img} onLoad={backing.onLoad} style={{ ...style, ...backing.style }} />;
}

export function Avatar({ name, address, src, size = 36, className = '', ring }: {
  name: string;
  address: string;
  /** A picture, or several to try in turn: the first that loads is shown, and with none, their initials. */
  src?: string | string[] | undefined;
  size?: number;
  className?: string;
  /** A ring in this colour around it, a little apart: whose account the message is in. */
  ring?: string | undefined;
}) {
  const frame = {
    width: size,
    height: size,
    fontSize: Math.max(11, Math.round(size * 0.36)),
    ...(ring ? { boxShadow: `0 0 0 2px var(--dk-bg), 0 0 0 3.5px ${ring}` } : {}),
  };
  const list = (src === undefined ? [] : Array.isArray(src) ? src : [src]).map(withAs);
  // Those that failed to load, so the next is tried; started again when the list itself changes.
  const key = list.join('\n');
  const [failed, setFailed] = useState<{ key: string; count: number }>({ key, count: 0 });
  const tried = failed.key === key ? failed.count : 0;
  const shown = list[tried];
  // A picture with see-through parts gets a backing its artwork shows on, in either theme.
  const backing = usePictureBacking(shown);
  return shown ? (
    <img
      key={shown}
      src={shown}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      onLoad={backing.onLoad}
      onError={() => setFailed({ key, count: tried + 1 })}
      style={{ ...frame, ...backing.style }}
      className={'flex-none rounded-full bg-selected object-cover ' + className}
    />
  ) : (
    <span aria-hidden="true" style={frame} className={'flex flex-none items-center justify-center rounded-full bg-selected font-semibold text-fg-2 ' + className}>
      {initials([{ name, address }])}
    </span>
  );
}
