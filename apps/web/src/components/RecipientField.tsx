import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import { recipientsApi } from '../lib/api';
import { completeRecipient, typedRecipient } from '../lib/compose';
import { t, tn } from '../lib/i18n';
import { Avatar } from './ui';

interface Props {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  /** `box` is a bordered field with the label hidden, as in the event window; `line` is a row of the compose window. */
  look?: 'line' | 'box';
  placeholder?: string;
  /** Classes for the bordered field, in the `box` look. */
  boxClassName?: string;
}

/**
 * A To, Cc or Bcc line. Addresses are typed separated by commas; while one is
 * being typed, people from the user's own mail are offered underneath.
 */
export function RecipientField({ label, value, onChange, autoFocus, look = 'line', placeholder, boxClassName = '' }: Props) {
  const id = useId();
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(0);

  // Only the address being typed, the part after the last comma, is looked up.
  const { term, others } = typedRecipient(value);
  // A short pause, so a lookup is not made for every key of a quickly typed name.
  const [lookup, setLookup] = useState(term);
  useEffect(() => {
    const timer = setTimeout(() => setLookup(term), 120);
    return () => clearTimeout(timer);
  }, [term]);

  const found = useQuery({
    queryKey: ['recipients', lookup],
    queryFn: () => recipientsApi.suggest(lookup),
    enabled: focused && lookup.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  // Nobody already on this line is offered again, and nothing is offered once the address is complete.
  const options = (term && found.data ? found.data : []).filter((r) => !others.has(r.address) && r.address !== term.toLowerCase());
  const open = focused && !dismissed && options.length > 0;
  const current = Math.min(active, options.length - 1);

  function choose(address: string) {
    onChange(completeRecipient(value, address));
    setActive(0);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!open) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((current + (event.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      // Taking a suggestion must not also send the message or leave the field.
      event.preventDefault();
      choose(options[current]!.address);
    } else if (event.key === 'Escape') {
      // Closes the list only; the compose window stays open.
      event.preventDefault();
      event.stopPropagation();
      setDismissed(true);
    }
  }

  return (
    <div className={look === 'line' ? 'relative mx-5 flex items-center gap-3 border-b border-line' : 'relative flex'}>
      <label htmlFor={id} className={look === 'line' ? 'flex-[0_0_56px] text-[13px] text-fg-3' : 'sr-only'}>
        {label}
      </label>
      <input
        id={id}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={id + '-list'}
        aria-autocomplete="list"
        aria-activedescendant={open ? `${id}-option-${current}` : undefined}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setDismissed(false);
          setActive(0);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        className={look === 'line' ? 'h-11 min-w-0 flex-1 bg-transparent text-fg outline-none' : `min-w-0 flex-1 ${boxClassName}`}
      />
      {open && (
        <ul id={id + '-list'} role="listbox" aria-label={t('Suggestions for {label}', { label })} className={(look === 'line' ? 'top-[46px] right-[-8px] left-[60px] ' : 'top-full right-0 left-0 mt-1 ') + 'absolute z-20 flex max-h-72 flex-col gap-px overflow-y-auto rounded-xl bg-panel-2 p-1.5 shadow-pop'}>
          {options.map((option, index) => (
            <li
              key={option.address}
              id={`${id}-option-${index}`}
              role="option"
              aria-selected={index === current}
              // Keeps the cursor in the field while a suggestion is clicked.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(option.address)}
              onMouseEnter={() => setActive(index)}
              className={'flex min-h-10 cursor-pointer items-center gap-3 rounded-lg px-2.5 ' + (index === current ? 'bg-hover' : '')}
            >
              {option.group !== undefined ? (
                <>
                  <span className="min-w-0 flex-none truncate font-medium text-fg">{option.name}</span>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-fg-3">
                    {tn(option.group, 'Group · {n} person', 'Group · {n} people')}
                  </span>
                </>
              ) : option.name ? (
                <>
                  <Avatar name={option.name} address={option.address} src={option.pictures} size={26} />
                  <span className="min-w-0 flex-none truncate text-fg">{option.name}</span>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-fg-3">{option.address}</span>
                </>
              ) : (
                <>
                  <Avatar name="" address={option.address} src={option.pictures} size={26} />
                  <span className="min-w-0 flex-1 truncate text-fg">{option.address}</span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
