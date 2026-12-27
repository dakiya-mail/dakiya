import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { usePopover } from '../lib/popover';
import { useAccounts, useMailboxes, useSavedSearchMutations, useTags } from '../lib/api';
import { buildSearch, NO_FIELDS, readSearch, type SearchFields } from '../lib/search';
import { FiltersIcon } from './icons';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

const field = 'h-9 min-w-0 flex-1 rounded-lg border border-line-strong bg-transparent px-2.5 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3 max-lg:h-11';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex items-center gap-3">
      <span className="w-[72px] flex-none text-[13px] text-fg-3">{label}</span>
      {children}
    </label>
  );
}

/**
 * The button at the end of the search box that opens a panel for searching precisely: who a message
 * is from or to, its subject, the days it arrived between, and so on. The panel writes ordinary
 * search text, so what it did stays visible in the box and can be changed there by hand.
 */
export function SearchFilters({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  const { open, setOpen, anchor, panel, style } = usePopover<HTMLButtonElement>(380);
  const [fields, setFields] = useState<SearchFields>(NO_FIELDS);
  const set = (patch: Partial<SearchFields>) => setFields((current) => ({ ...current, ...patch }));
  // Opens showing whatever is already being searched for.
  useEffect(() => {
    if (open) setFields(readSearch(value));
    // Only when it opens: typing in the panel must not be overwritten by the search it produces.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const accounts = useAccounts().data ?? [];
  const mailboxes = useMailboxes().data ?? [];
  // Folder names once each, across accounts: in: matches a name in any account, narrowed by the account choice.
  const folderNames = [...new Set(mailboxes.filter((m) => !m.role).map((m) => m.name))].sort((a, b) => a.localeCompare(b));
  const { save } = useSavedSearchMutations();
  const [saveName, setSaveName] = useState('');
  const current = buildSearch(fields);

  const narrowed = /(?:^|\s)(from|to|subject|is|has|after|before|in|account|tag|label|larger|smaller):\S/i.test(value);
  const tags = useTags().data?.tags ?? [];
  const backwards = fields.since !== '' && fields.until !== '' && fields.since > fields.until;

  function submit(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (backwards) return;
    onChange(buildSearch(fields));
    setOpen(false);
  }

  const tick = (label: string, key: 'attachment' | 'unread' | 'flagged' | 'mentioned') => (
    <label className="flex h-8 cursor-pointer items-center gap-2 text-fg-2">
      <input type="checkbox" checked={fields[key]} onChange={(e) => set({ [key]: e.target.checked })} className="size-4 flex-none accent-accent" />
      {label}
    </label>
  );

  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-label={t('Search precisely: by sender, date and more')}
        title={t('Search by sender, date and more')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={'flex size-7 flex-none items-center justify-center rounded-md hover:bg-hover hover:text-fg max-lg:size-9 ' + (open || narrowed ? 'text-accent-fg' : '')}
      >
        <FiltersIcon size={15} strokeWidth={1.8} />
      </button>
      {open && (
        <div ref={panel} role="dialog" aria-label={t('Search precisely')} style={style} className="fixed z-40 max-h-[calc(100dvh-16px)] max-w-[calc(100vw-16px)] overflow-y-auto rounded-xl bg-panel-2 p-4 text-[14px] text-fg shadow-pop">
          <form onSubmit={submit} className="flex flex-col gap-2.5">
            <Row label={t('From')}>
              <input autoFocus value={fields.from} onChange={(e) => set({ from: e.target.value })} placeholder={t('Name or address')} className={field} />
            </Row>
            <Row label={t('To')}>
              <input value={fields.to} onChange={(e) => set({ to: e.target.value })} placeholder={t('Name or address')} className={field} />
            </Row>
            <Row label={t('Subject')}>
              <input value={fields.subject} onChange={(e) => set({ subject: e.target.value })} className={field} />
            </Row>
            <Row label={t('Has words')}>
              <input value={fields.words} onChange={(e) => set({ words: e.target.value })} className={field} />
            </Row>
            <Row label={t('From date')}>
              <input type="date" value={fields.since} max={fields.until || undefined} onChange={(e) => set({ since: e.target.value })} className={field} />
            </Row>
            <Row label={t('To date')}>
              <input type="date" value={fields.until} min={fields.since || undefined} onChange={(e) => set({ until: e.target.value })} className={field} />
            </Row>
            {backwards && (
              <p role="alert" className="pl-[84px] text-[13px] text-fg-2">
                {t('The first date is after the last.')}
              </p>
            )}
            <Row label={t('Folder')}>
              <select value={fields.folder} onChange={(e) => set({ folder: e.target.value })} className={field}>
                <option value="">{t('Every folder but Trash and Spam')}</option>
                <option value="inbox">{t('Inbox')}</option>
                <option value="sent">{t('Sent')}</option>
                <option value="drafts">{t('Drafts')}</option>
                <option value="archive">{t('Archive')}</option>
                <option value="trash">{t('Trash')}</option>
                <option value="spam">{t('Spam')}</option>
                {folderNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </Row>
            {accounts.length > 1 && (
              <Row label={t('Account')}>
                <select value={fields.account} onChange={(e) => set({ account: e.target.value })} className={field}>
                  <option value="">{t('Every account')}</option>
                  {accounts.map((account) => (
                    <option key={account.id} value={account.address}>
                      {account.address}
                    </option>
                  ))}
                </select>
              </Row>
            )}
            {tags.length > 0 && (
              <Row label={t('Tag')}>
                <select value={fields.tag} onChange={(e) => set({ tag: e.target.value })} className={field}>
                  <option value="">{t('Any, or none')}</option>
                  {tags.map((tag) => (
                    <option key={tag.id} value={tag.name}>
                      {tag.name}
                    </option>
                  ))}
                  {fields.tag && !tags.some((t) => t.name.toLowerCase() === fields.tag.toLowerCase()) && <option value={fields.tag}>{fields.tag}</option>}
                </select>
              </Row>
            )}
            <Row label={t('Size')}>
              <select value={fields.sizeOp} onChange={(e) => set({ sizeOp: e.target.value as SearchFields['sizeOp'] })} className={field + ' flex-[0_1_140px]'}>
                <option value="">{t('Any size')}</option>
                <option value="larger">{t('Larger than')}</option>
                <option value="smaller">{t('Smaller than')}</option>
              </select>
              <input
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                aria-label={t('Size in megabytes')}
                disabled={!fields.sizeOp}
                value={fields.sizeMb}
                onChange={(e) => set({ sizeMb: e.target.value })}
                className={field + ' flex-[0_1_80px] disabled:opacity-50'}
              />
              <span className="flex-none text-[13px] text-fg-3">{t('MB')}</span>
            </Row>
            <div className="flex flex-wrap gap-x-5 pt-1 pl-[84px]">
              {tick(t('Has an attachment'), 'attachment')}
              {tick(t('Unread'), 'unread')}
              {tick(t('Flagged'), 'flagged')}
              {tick(t('Mentions me'), 'mentioned')}
            </div>
            <div className="flex items-center gap-2 pt-2 pl-[84px]">
              <PrimaryButton type="submit" disabled={backwards} className="h-9">
                {t('Search')}
              </PrimaryButton>
              <GhostButton
                type="button"
                className="h-9"
                onClick={() => {
                  setFields(NO_FIELDS);
                  onChange('');
                  setOpen(false);
                }}
              >
                {t('Clear')}
              </GhostButton>
            </div>
            {/* Kept in the sidebar, under Saved searches, to run again with one click. */}
            {current && (
              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3 pl-[84px]">
                <input
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                  maxLength={80}
                  aria-label={t('Name for this search')}
                  placeholder={t('Name, to keep this search')}
                  className={field}
                />
                <GhostButton
                  type="button"
                  className="h-9 flex-none"
                  disabled={!saveName.trim() || save.isPending}
                  onClick={() => save.mutate({ name: saveName.trim(), query: current }, { onSuccess: () => setSaveName('') })}
                >
                  {save.isSuccess && !saveName ? t('Kept') : t('Keep')}
                </GhostButton>
                {save.error && (
                  <div className="basis-full">
                    <ErrorNote>{save.error.message}</ErrorNote>
                  </div>
                )}
              </div>
            )}
          </form>
        </div>
      )}
    </>
  );
}
