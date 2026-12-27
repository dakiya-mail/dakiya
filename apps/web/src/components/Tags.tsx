import { FOLDER_COLORS, type EmailSummary, type Tag } from '@dakiya/shared';
import { useMemo, useState, type FormEvent } from 'react';
import { useTagMutations, useTags } from '../lib/api';
import { usePopover } from '../lib/popover';
import { CloseIcon, TagIcon } from './icons';
import { t } from '../lib/i18n';
import { colourName } from '../lib/colours';

/** The reader's tags by keyword. A keyword on mail that is not one of them is not shown. */
export function useTagLookup(): Map<string, Tag> {
  const tags = useTags().data?.tags;
  return useMemo(() => new Map((tags ?? []).map((t) => [t.keyword, t])), [tags]);
}

/** A tag's pill in its own colour: a faint fill, a border and words tinted with it, readable in either theme. */
export const tagPill = (color: string) => ({
  backgroundColor: `color-mix(in srgb, ${color} 16%, transparent)`,
  borderColor: `color-mix(in srgb, ${color} 45%, transparent)`,
  color: `color-mix(in srgb, ${color} 65%, var(--dk-text))`,
});

/** The colours offered for a tag, as swatches; the chosen one ringed. */
function Swatches({ value, onPick, label }: { value?: string | undefined; onPick: (color: string) => void; label: string }) {
  return (
    <span role="group" aria-label={label} className="flex flex-wrap items-center gap-1 px-1.5 py-1">
      {FOLDER_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          aria-label={colourName(color)}
          aria-pressed={value === color}
          onClick={() => onPick(color)}
          className={'flex size-6 items-center justify-center rounded-full border-[1.5px] ' + (value === color ? 'border-fg-2' : 'border-transparent')}
        >
          <span className="size-3.5 rounded-full" style={{ backgroundColor: color }} />
        </button>
      ))}
    </span>
  );
}

/** A tag's mark: a dot in its colour. */
export function TagDot({ color, size = 8 }: { color: string; size?: number }) {
  return <span aria-hidden="true" className="flex-none rounded-full" style={{ backgroundColor: color, width: size, height: size }} />;
}

/**
 * A message's tags as small pills: a dot in each tag's colour and its name. Up to `max` are shown, then how many more.
 * With `onRemove` each has a button that takes it off.
 */
export function TagChips({ keywords, max = 3, onRemove }: { keywords: string[] | undefined; max?: number; onRemove?: (tag: Tag) => void }) {
  const lookup = useTagLookup();
  const tags = (keywords ?? []).flatMap((k) => lookup.get(k) ?? []).sort((a, b) => a.name.localeCompare(b.name));
  if (tags.length === 0) return null;
  const shown = tags.slice(0, max);
  return (
    <span className="flex min-w-0 flex-none items-center gap-1">
      {shown.map((tag) => (
        <span key={tag.id} title={tag.name} style={tagPill(tag.color)} className="flex h-5 max-w-[140px] min-w-0 items-center gap-1 rounded-full border px-1.5 text-[11px] font-medium">
          <span className="min-w-0 truncate">{tag.name}</span>
          {onRemove && (
            <button type="button" aria-label={t('Remove the tag {name}', { name: tag.name })} title={t('Remove this tag')} onClick={() => onRemove(tag)} className="-mr-0.5 flex size-4 flex-none items-center justify-center rounded-full opacity-70 hover:bg-hover hover:opacity-100">
              <CloseIcon size={9} strokeWidth={2} />
            </button>
          )}
        </span>
      ))}
      {tags.length > max && <span className="text-[11px] font-normal text-fg-3" title={tags.slice(max).map((t) => t.name).join(', ')}>+{tags.length - max}</span>}
    </span>
  );
}

/**
 * A toolbar button that opens the reader's tags, each ticked when every one of the messages has it, to put on or
 * take off all of them, and a field to make a new tag and put it on. L opens it.
 */
export function TagMenu({ emails, disabled, onChange, className }: {
  emails: EmailSummary[];
  disabled?: boolean;
  onChange: (change: { add?: string[]; remove?: string[] }) => void;
  className?: string;
}) {
  const { open, setOpen, anchor, panel, style } = usePopover<HTMLButtonElement>(256);
  const tags = useTags().data?.tags ?? [];
  const { create, update } = useTagMutations();
  const [name, setName] = useState('');
  // The colour a new tag gets, when one is picked; and the tag whose colours are open, to change its colour.
  const [newColor, setNewColor] = useState<string>();
  const [coloring, setColoring] = useState<string>();
  const [filter, setFilter] = useState('');
  const has = (tag: Tag) => emails.filter((e) => e.tags?.includes(tag.keyword)).length;
  const shown = tags.filter((t) => t.name.toLowerCase().includes(filter.trim().toLowerCase()));

  function submit(event: FormEvent) {
    event.preventDefault();
    const wanted = name.trim();
    if (!wanted) return;
    const existing = tags.find((t) => t.name.toLowerCase() === wanted.toLowerCase());
    if (existing) {
      onChange({ add: [existing.keyword] });
      setName('');
      return;
    }
    create.mutate({ name: wanted, ...(newColor ? { color: newColor } : {}) }, { onSuccess: ({ tag }) => (onChange({ add: [tag.keyword] }), setName(''), setNewColor(undefined)) });
  }

  return (
    <>
      <button
        ref={anchor}
        type="button"
        data-shortcut="tags"
        aria-label={t('Tags')}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t('Tags (L)')}
        disabled={disabled || emails.length === 0}
        onClick={() => {
          create.reset();
          setFilter('');
          setOpen(!open);
        }}
        className={className ?? 'flex size-[34px] flex-none items-center justify-center rounded-lg text-fg-2 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 max-lg:size-10'}
      >
        <TagIcon size={17} />
      </button>
      {open && (
        <div ref={panel} role="menu" aria-label={t('Tags')} style={style} className="fixed z-50 flex max-h-[60vh] max-w-[calc(100vw-16px)] flex-col gap-px overflow-y-auto rounded-xl border border-line bg-panel p-1 text-fg shadow-menu">
          {tags.length > 8 && (
            <input
              autoFocus
              aria-label={t('Find a tag')}
              placeholder={t('Find a tag')}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="mb-1 h-9 flex-none rounded-lg border border-line-strong bg-transparent px-2.5 text-[13px] text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
            />
          )}
          {tags.length === 0 && <p className="px-2.5 py-2 text-[13px] text-fg-3">{t('No tags yet. Name one below to make it.')}</p>}
          {shown.map((tag) => {
            const count = has(tag);
            const all = count === emails.length;
            return (
              <div key={tag.id} className="flex flex-none flex-col">
                <div className="flex items-center">
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={all ? true : count > 0 ? 'mixed' : false}
                    onClick={() => onChange(all ? { remove: [tag.keyword] } : { add: [tag.keyword] })}
                    className="flex min-h-8 min-w-0 flex-1 items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg max-lg:min-h-10"
                  >
                    <span aria-hidden="true" className={'flex size-4 flex-none items-center justify-center rounded border text-[11px] leading-none ' + (count > 0 ? 'border-fg-2 text-fg' : 'border-line-strong')}>
                      {all ? '✓' : count > 0 ? '–' : ''}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{tag.name}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t('Colour of {name}', { name: tag.name })}
                    aria-expanded={coloring === tag.id}
                    title={t('Change its colour')}
                    onClick={() => setColoring(coloring === tag.id ? undefined : tag.id)}
                    className="flex size-9 flex-none items-center justify-center rounded-lg hover:bg-hover max-lg:size-11"
                  >
                    <TagDot color={tag.color} size={12} />
                  </button>
                </div>
                {coloring === tag.id && <Swatches label={t('Colour for {name}', { name: tag.name })} value={tag.color} onPick={(color) => (update.mutate({ id: tag.id, color }), setColoring(undefined))} />}
              </div>
            );
          })}
          <form onSubmit={submit} className="mt-1 flex flex-none flex-col gap-1 border-t border-line pt-1.5">
            <input
              {...(tags.length <= 8 ? { autoFocus: true } : {})}
              aria-label={t('New tag')}
              placeholder={t('New tag')}
              value={name}
              maxLength={60}
              onChange={(e) => setName(e.target.value)}
              className="h-9 rounded-lg border border-line-strong bg-transparent px-2.5 text-[13px] text-fg outline-none placeholder:text-fg-3 focus:border-fg-3 max-lg:h-11"
            />
            {name.trim() && !tags.some((t) => t.name.toLowerCase() === name.trim().toLowerCase()) && <Swatches label={t('Colour for the new tag')} value={newColor} onPick={setNewColor} />}
            {name.trim() && (
              <button type="submit" disabled={create.isPending} className="flex min-h-9 items-center rounded-lg px-2.5 text-left text-[13px] text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-50">
                {create.isPending ? t('Making the tag') : tags.some((t) => t.name.toLowerCase() === name.trim().toLowerCase()) ? t('Tag with "{value}"', { value: name.trim() }) : t('Make "{value}" and tag with it', { value: name.trim() })}
              </button>
            )}
            {create.error && <p role="alert" className="px-2.5 text-xs text-fg-2">{create.error.message}</p>}
          </form>
        </div>
      )}
    </>
  );
}
