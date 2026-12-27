import { usePopover } from '../lib/popover';
import { ChevronDownIcon } from './icons';

/** One choice of the switcher: an account, a book, a group of calendars. */
export interface ScopeOption {
  key: string;
  label: string;
  /** Said under it: where the account is. */
  detail?: string;
  /** Up to three are shown as dots before it. */
  colors?: string[];
}

/**
 * A rounded button in a page's header that narrows what is on show: everything (`all`), or one account's at a time.
 * Used by the calendar (which calendars) and the contacts (which address book).
 */
export function ScopeSwitcher({ label, all, options, value, onChange, more }: {
  /** What the button does, for a screen reader and as its tooltip. */
  label: string;
  /** What everything is called: "All calendars". */
  all: string;
  options: ScopeOption[];
  /** `all`, or one option's key. */
  value: string;
  onChange: (key: string) => void;
  /** A last entry, under a line, for finer choices. */
  more?: { label: string; onPick: () => void };
}) {
  const { open, setOpen, anchor, panel, style } = usePopover<HTMLButtonElement>(280);
  const current = options.find((o) => o.key === value);
  const item = 'flex min-h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left hover:bg-hover max-lg:min-h-10';
  const dots = (colors: string[] | undefined) => (
    <span aria-hidden="true" className="flex w-[26px] flex-none -space-x-1">
      {(colors ?? []).slice(0, 3).map((color, i) => (
        <span key={i} className="size-2.5 rounded-full ring-2 ring-panel-2" style={{ backgroundColor: color }} />
      ))}
    </span>
  );
  const choose = (key: string) => {
    onChange(key);
    setOpen(false);
  };
  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${label}: ${current ? current.label : all}`}
        title={label}
        onClick={() => setOpen(!open)}
        className="flex h-9 max-w-[240px] min-w-0 flex-none items-center gap-1.5 rounded-full border border-line-strong pr-2.5 pl-3.5 text-[13px] text-fg-2 hover:text-fg"
      >
        <span className="min-w-0 truncate">{current ? current.label : all}</span>
        <ChevronDownIcon size={14} className="flex-none" />
      </button>
      {open && (
        <div ref={panel} role="menu" aria-label={label} style={style} className="fixed z-40 max-w-[calc(100vw-16px)] rounded-xl border border-line bg-panel p-1 text-[13px] text-fg shadow-menu">
          <button type="button" role="menuitemradio" aria-checked={value === 'all'} onClick={() => choose('all')} className={item}>
            {dots(options.flatMap((o) => o.colors ?? []))}
            <span className="min-w-0 flex-1 truncate">{all}</span>
            {value === 'all' && <span className="text-fg-3">✓</span>}
          </button>
          {options.map((option) => (
            <button key={option.key} type="button" role="menuitemradio" aria-checked={value === option.key} onClick={() => choose(option.key)} className={item}>
              {dots(option.colors)}
              <span className="flex min-w-0 flex-1 flex-col leading-tight">
                <span className="truncate">{option.label}</span>
                {option.detail && <span className="truncate text-xs text-fg-3">{option.detail}</span>}
              </span>
              {value === option.key && <span className="text-fg-3">✓</span>}
            </button>
          ))}
          {more && (
            <>
              <div className="my-1 h-px bg-line" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  more.onPick();
                }}
                className={item + ' text-fg-2'}
              >
                <span className="w-[26px] flex-none" />
                {more.label}
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
}
