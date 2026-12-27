import type { Template } from '@dakiya/shared';
import { useRef, useState, type FormEvent } from 'react';
import { useTemplateMutations, useTemplates } from '../lib/api';
import { TEMPLATE_FIELDS, textToHtml } from '../lib/compose';
import { PencilIcon, TrashIcon } from './icons';
import { RichEditor, type EditorHandle } from './RichEditor';
import { AddRow, Card, CardRow, Confirm, GroupHeading, RowIconButton } from './settings-ui';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';
import { t, tn } from '../lib/i18n';

const input = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';

function TemplateForm({ template, onDone }: { template?: Template; onDone: () => void }) {
  const { create, update } = useTemplateMutations();
  const [name, setName] = useState(template?.name ?? '');
  const [subject, setSubject] = useState(template?.subject ?? '');
  const [body, setBody] = useState({ html: template?.html || textToHtml(template?.text ?? ''), text: template?.text ?? '' });
  const editor = useRef<EditorHandle | undefined>(undefined);
  const [problem, setProblem] = useState<string>();
  const saving = create.isPending || update.isPending;
  const error = problem ?? (create.error ?? update.error)?.message;

  function submit(event: FormEvent) {
    event.preventDefault();
    setProblem(undefined);
    if (!name.trim()) return setProblem(t('Give the template a name.'));
    if (!body.text.trim()) return setProblem(t('Write the text of the template.'));
    const input = { name, subject, text: body.text, html: body.html };
    if (template) update.mutate({ id: template.id, ...input }, { onSuccess: onDone });
    else create.mutate(input, { onSuccess: onDone });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded-[10px] bg-panel p-4">
      <label className="flex flex-col gap-1.5">
        <span className="text-[13px] text-fg-3">{t('Name, to find it by')}</span>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder={t('Thanks for your order')} className={input} />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-[13px] text-fg-3">{t('Subject (optional). Used when the message has no subject yet.')}</span>
        <input value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={300} className={input} />
      </label>
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] text-fg-3">{t('Text')}</span>
        <div className="flex h-64 flex-col overflow-hidden rounded-[10px] border border-line-strong bg-panel-2">
          <RichEditor initialHtml={body.html} placeholder={t('Write the text to reuse')} autoFocus={false} onChange={(html, text) => setBody({ html, text })} handleRef={editor} />
        </div>
        {/* Filled in when the template is used; one that cannot be filled is left as written, to fill by hand. */}
        <div className="flex flex-wrap items-center gap-1 text-[13px]">
          <span className="pr-1 text-fg-3">{t('Insert a field:')}</span>
          {TEMPLATE_FIELDS.map((field) => (
            <button
              key={field}
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => editor.current?.insert(`{${field}}`)}
              className="h-7 rounded-md border border-line-strong px-2 text-fg-2 hover:bg-hover hover:text-fg"
            >
              {`{${field}}`}
            </button>
          ))}
        </div>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="flex items-center gap-2">
        <PrimaryButton type="submit" disabled={saving} className="h-9 rounded-[9px] px-4">
          {saving ? t('Saving') : template ? t('Save changes') : t('Save template')}
        </PrimaryButton>
        <GhostButton type="button" onClick={onDone} className="h-9 rounded-[9px] px-3">
          {t('Cancel')}
        </GhostButton>
      </div>
    </form>
  );
}

/** Mail › Templates. */
export function TemplateSettings() {
  const query = useTemplates();
  const { remove } = useTemplateMutations();
  const templates = query.data ?? [];
  // 'new' while adding, a template id while editing one.
  const [editing, setEditing] = useState<string>();
  const [removing, setRemoving] = useState<string>();

  return (
    <div className="flex flex-col gap-4">
      <section className="flex flex-col gap-2.5">
        <GroupHeading
          aside={
            <span className="flex-none text-xs text-fg-3">
              {tn(templates.length, '{n} template', '{n} templates')}
            </span>
          }
        >
          <span className="font-medium text-fg">{t('Your templates')}</span>
        </GroupHeading>
        <Card>
          {templates.length === 0 && editing !== 'new' && !query.isPending && <CardRow className="text-[13px] text-fg-3">{t('No templates yet.')}</CardRow>}
          {templates.map((template) =>
            editing === template.id ? (
              <div key={template.id} className="p-2">
                <TemplateForm template={template} onDone={() => setEditing(undefined)} />
              </div>
            ) : (
              <CardRow key={template.id}>
                <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
                  <span className="truncate font-medium">{template.name}</span>
                  <span className="truncate text-[13px] text-fg-3">
                    {template.subject && <span className="text-fg-2">{template.subject} · </span>}
                    {template.text.trim().replace(/\s+/g, ' ')}
                  </span>
                </div>
                {removing === template.id ? (
                  <Confirm
                    question={t('Delete this template?')}
                    yes={t('Delete')}
                    busy={remove.isPending}
                    onYes={() => remove.mutate(template.id, { onSettled: () => setRemoving(undefined) })}
                    onNo={() => setRemoving(undefined)}
                  />
                ) : (
                  <span className="flex flex-none items-center">
                    <RowIconButton label={t('Edit {name}', { name: template.name })} Icon={PencilIcon} onClick={() => setEditing(template.id)} />
                    <RowIconButton label={t('Delete {name}', { name: template.name })} Icon={TrashIcon} onClick={() => setRemoving(template.id)} />
                  </span>
                )}
              </CardRow>
            ),
          )}
          {editing === 'new' ? (
            <div className="p-2">
              <TemplateForm onDone={() => setEditing(undefined)} />
            </div>
          ) : (
            <AddRow onClick={() => setEditing('new')}>{t('New template')}</AddRow>
          )}
        </Card>
        {remove.error && <ErrorNote>{remove.error.message}</ErrorNote>}
      </section>
      <p className="px-1 text-[13px] text-fg-3">
        {t('To use one, press the Templates button at the bottom of a message you are writing. The text goes in where the cursor is. That button can also save the message you are writing as a new template. Fields such as')} {t('{first name}')} {t('are filled from the first address on the To line (and your contacts), the address you send from, and today\'s date; fill in the To line first.')}
      </p>
    </div>
  );
}
