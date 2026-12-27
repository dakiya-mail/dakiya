import { FOLDER_COLORS, type Tag } from '@dakiya/shared';
import { useState, type FormEvent } from 'react';
import { useTagMutations, useTags } from '../lib/api';
import { ColorPicker } from './ColorPicker';
import { PencilIcon, PlusIcon, TrashIcon } from './icons';
import { AddRow, Card, CardRow, Confirm, GroupHeading, QuietButton, RowIconButton } from './settings-ui';
import { TagDot } from './Tags';
import { ErrorNote } from './ui';
import { t } from '../lib/i18n';
import { colourName } from '../lib/colours';

/** The reader's tags, to make, rename, colour and delete; and keywords found on their mail, to take up as tags. */
export function TagSettings() {
  const query = useTags(true);
  const tags = query.data?.tags ?? [];
  const found = query.data?.found ?? [];
  const { create, update, remove } = useTagMutations();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState<string>();
  const [newName, setNewName] = useState('');
  const [deleting, setDeleting] = useState<string>();
  const error = create.error ?? update.error ?? remove.error;

  function add(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    create.mutate({ name: name.trim() }, { onSuccess: () => (setName(''), setAdding(false)) });
  }

  function saveName(event: FormEvent, tag: Tag) {
    event.preventDefault();
    if (!newName.trim() || newName.trim() === tag.name) return setRenaming(undefined);
    update.mutate({ id: tag.id, name: newName.trim() }, { onSuccess: () => setRenaming(undefined) });
  }

  return (
    <>
      <section className="flex flex-col gap-2.5">
        <GroupHeading>{t('Your tags')}</GroupHeading>
        <Card>
          {tags.map((tag) => (
            <CardRow key={tag.id}>
              {renaming === tag.id ? (
                <form onSubmit={(e) => saveName(e, tag)} className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <input
                    autoFocus
                    aria-label={t('New name for {name}', { name: tag.name })}
                    value={newName}
                    maxLength={60}
                    onChange={(e) => setNewName(e.target.value)}
                    onKeyDown={(e) => e.key === 'Escape' && setRenaming(undefined)}
                    className="h-9 min-w-0 flex-[1_1_200px] rounded-lg border border-line-strong bg-transparent px-2.5 text-fg outline-none focus:border-fg-3"
                  />
                  <QuietButton type="submit" disabled={update.isPending} className="text-fg">
                    {t('Rename')}
                  </QuietButton>
                  <QuietButton onClick={() => setRenaming(undefined)}>{t('Cancel')}</QuietButton>
                </form>
              ) : (
                <>
                  <span className="flex min-w-0 flex-[1_1_180px] items-center gap-2.5">
                    <TagDot color={tag.color} size={10} />
                    <span className="min-w-0 truncate font-medium">{tag.name}</span>
                  </span>
                  {deleting === tag.id ? (
                    <Confirm
                      question={t('Delete it, and take it off all your mail?')}
                      yes={t('Delete')}
                      busy={remove.isPending}
                      onYes={() => remove.mutate(tag.id, { onSuccess: () => setDeleting(undefined) })}
                      onNo={() => setDeleting(undefined)}
                    />
                  ) : (
                    <>
                      <span role="group" aria-label={t('Colour for {name}', { name: tag.name })} className="flex max-w-[224px] flex-none flex-wrap items-center gap-1">
                        {FOLDER_COLORS.map((color) => (
                          <button
                            key={color}
                            type="button"
                            aria-label={colourName(color)}
                            aria-pressed={tag.color === color}
                            disabled={update.isPending}
                            onClick={() => tag.color !== color && update.mutate({ id: tag.id, color })}
                            className={'flex size-6 items-center justify-center rounded-full border-[1.5px] ' + (tag.color === color ? 'border-fg-2' : 'border-transparent')}
                          >
                            <span className="size-3.5 rounded-full" style={{ backgroundColor: color }} />
                          </button>
                        ))}
                        <ColorPicker
                          value={tag.color}
                          label={t('Another colour for {name}', { name: tag.name })}
                          onPick={(color) => color !== tag.color && update.mutate({ id: tag.id, color })}
                          className={
                            'flex size-6 items-center justify-center rounded-full border-[1.5px] text-fg-2 hover:text-fg ' +
                            (!(FOLDER_COLORS as readonly string[]).includes(tag.color) ? 'border-fg-2' : 'border-line-strong')
                          }
                        >
                          <PlusIcon size={11} strokeWidth={2} />
                        </ColorPicker>
                      </span>
                      <span className="flex flex-none items-center gap-1">
                        <RowIconButton
                          label={t('Rename {name}', { name: tag.name })}
                          Icon={PencilIcon}
                          onClick={() => {
                            update.reset();
                            setNewName(tag.name);
                            setRenaming(tag.id);
                          }}
                        />
                        <RowIconButton label={t('Delete {name}', { name: tag.name })} Icon={TrashIcon} onClick={() => setDeleting(tag.id)} />
                      </span>
                    </>
                  )}
                </>
              )}
            </CardRow>
          ))}
          {adding ? (
            <form onSubmit={add} className="flex flex-wrap items-center gap-2 py-3 pr-2.5 pl-4">
              <input
                autoFocus
                aria-label={t('Name of the new tag')}
                placeholder={t('Tag name')}
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && setAdding(false)}
                className="h-9 min-w-0 flex-[1_1_200px] rounded-lg border border-line-strong bg-transparent px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
              />
              <QuietButton type="submit" disabled={create.isPending || !name.trim()} className="text-fg">
                {create.isPending ? t('Making it') : t('Make tag')}
              </QuietButton>
              <QuietButton onClick={() => setAdding(false)}>{t('Cancel')}</QuietButton>
            </form>
          ) : (
            <AddRow
              onClick={() => {
                create.reset();
                setAdding(true);
              }}
            >
              {t('New tag')}
            </AddRow>
          )}
        </Card>
        {error && <ErrorNote>{error.message}</ErrorNote>}
      </section>

      {found.length > 0 && (
        <section className="flex flex-col gap-2.5">
          <GroupHeading>{t('Found on your mail')}</GroupHeading>
          <p className="px-1 text-[13px] text-fg-3">{t('Tags another mail app put on your mail, or someone else who shares a mailbox with you. Add one to see it here too.')}</p>
          <Card>
            {found.map((entry) => (
              <CardRow key={entry.keyword}>
                <span className="flex min-w-0 flex-[1_1_180px] items-baseline gap-2.5">
                  <span className="min-w-0 truncate font-medium">{entry.name}</span>
                  {entry.name.toLowerCase() !== entry.keyword && <span className="min-w-0 truncate font-mono text-xs text-fg-3">{entry.keyword}</span>}
                </span>
                <QuietButton disabled={create.isPending} onClick={() => create.mutate({ name: entry.name, keyword: entry.keyword })}>
                  {t('Add to my tags')}
                </QuietButton>
              </CardRow>
            ))}
          </Card>
        </section>
      )}
    </>
  );
}
