import { createContext, useContext, type ButtonHTMLAttributes, type ComponentType, type ReactNode } from 'react';

/**
 * The level of the headings above cards: under a page title that is itself an h3 (in settings) they are h4; the
 * administration console, whose page titles are h1, sets 2. Headings then never skip a level.
 */
export const HeadingLevel = createContext<2 | 3 | 4>(4);
import { PlusIcon } from './icons';
import { t } from '../lib/i18n';

/**
 * The shared look of the settings pages: things are listed as rows inside
 * bordered cards, with small badges for state and quiet buttons for actions.
 */

/** A bordered box whose direct children are separated by hairlines. */
export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={'flex flex-col divide-y divide-line overflow-hidden rounded-xl border border-line ' + className}>{children}</div>;
}

/** One line of a card: what it is on the left, what can be done to it on the right. */
export function CardRow({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={'flex flex-wrap items-center gap-x-3 gap-y-2 py-3 pr-2.5 pl-4 ' + className}>{children}</div>;
}

/** The line above a card saying what the card is about, with an optional note or control on the right. */
export function GroupHeading({ lead, children, aside }: { lead?: ReactNode; children: ReactNode; aside?: ReactNode }) {
  const Heading = `h${useContext(HeadingLevel)}` as 'h2' | 'h3' | 'h4';
  return (
    <div className="flex min-h-8 items-center gap-2.5 px-1">
      {lead}
      <Heading className="min-w-0 flex-1 truncate text-[13px] text-fg-2">{children}</Heading>
      {aside}
    </div>
  );
}

export function Badge({ strong, children }: { strong?: boolean; children: ReactNode }) {
  return (
    <span className={'flex h-5 flex-none items-center rounded-full px-2 text-[11px] font-medium whitespace-nowrap ' + (strong ? 'bg-selected text-fg' : 'border border-line-strong text-fg-3')}>
      {children}
    </span>
  );
}

/** A text action that sits quietly in a row until hovered. */
export function QuietButton({ className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={
        'h-8 flex-none rounded-lg px-2.5 text-[13px] whitespace-nowrap text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50 ' +
        className
      }
      {...props}
    />
  );
}

export function RowIconButton({ label, Icon, ...props }: { label: string; Icon: ComponentType<{ size?: number }> } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className="flex size-8 flex-none items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
      {...props}
    >
      <Icon size={15} />
    </button>
  );
}

/** The last row of a card, for adding another item to it. */
export function AddRow({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className="flex h-11 w-full items-center gap-2.5 px-4 text-left text-fg-2 hover:bg-hover hover:text-fg" {...props}>
      <PlusIcon size={14} strokeWidth={1.8} />
      {children}
    </button>
  );
}

/** "Are you sure?" shown in place of a row's buttons. */
export function Confirm({ question, yes, busy, onYes, onNo }: { question: string; yes: string; busy: boolean; onYes: () => void; onNo: () => void }) {
  return (
    <span className="flex flex-none flex-wrap items-center justify-end gap-1">
      <span className="px-1 text-[13px] text-fg-3">{question}</span>
      <QuietButton disabled={busy} onClick={onYes} className="text-fg">
        {busy ? t('Working') : yes}
      </QuietButton>
      <QuietButton onClick={onNo}>{t('Keep')}</QuietButton>
    </span>
  );
}

/** The style of small text actions inside forms, such as "Add another condition". */
export const quietLink = 'h-8 self-start rounded-lg px-2.5 -ml-2.5 text-[13px] text-fg-2 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50';
