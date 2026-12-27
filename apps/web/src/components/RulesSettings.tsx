import type { Account, Mailbox, Rule, RuleCondition, RuleDestination, RuleInput, RuleSnooze } from '@dakiya/shared';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useRuleMutations, useRules, useTags } from '../lib/api';
import { TagDot, useTagLookup } from './Tags';
import { folderNames } from '../lib/folders';
import { ChevronDownIcon, ChevronUpIcon, CloseIcon, DownloadIcon, PencilIcon, TrashIcon } from './icons';
import { shortTime } from '../lib/format';
import { useAi, useAiRule } from '../lib/ai';
import { CHECKBOX_CLASS } from './MessageList';
import { AddRow, Badge, Card, CardRow, GroupHeading, QuietButton, quietLink, RowIconButton } from './settings-ui';
import { ErrorNote, Field, GhostButton, PrimaryButton } from './ui';
import { t, tn } from '../lib/i18n';
import { withAs } from '../lib/sign-ins';

const select = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-panel-2 px-2.5 text-fg outline-none focus:border-fg-3';
const textInput = 'h-10 min-w-0 rounded-[10px] border border-line-strong bg-transparent px-3 text-fg outline-none placeholder:text-fg-3 focus:border-fg-3';

type Field = RuleCondition['field'];
type Op = RuleCondition['op'];

const FIELD_LABEL: Record<Field, string> = {
  from: t('From'),
  to: t('To'),
  subject: t('Subject'),
  text: t('Subject or preview'),
  account: t('Account'),
  attachment: t('Attachments'),
  importance: t('Importance'),
  size: t('Size'),
};

const TEXT_OPS: Partial<Record<Op, string>> = {
  contains: t('contains'),
  not_contains: t('does not contain'),
  equals: t('is exactly'),
  not_equals: t('is not'),
  starts_with: t('starts with'),
  ends_with: t('ends with'),
};
const ACCOUNT_OPS: Partial<Record<Op, string>> = { equals: t('is'), not_equals: t('is not') };
const SIZE_OPS: Partial<Record<Op, string>> = { greater: t('is larger than'), less: t('is smaller than') };

/** The comparisons that make sense for a field. Attachments have none: the value says it all. */
function opsFor(field: Field): Partial<Record<Op, string>> {
  if (field === 'account') return ACCOUNT_OPS;
  if (field === 'size') return SIZE_OPS;
  if (field === 'attachment' || field === 'importance') return {};
  return TEXT_OPS;
}

const isText = (field: Field) => field === 'from' || field === 'to' || field === 'subject' || field === 'text';

/** A sensible starting condition when the field changes, keeping typed text where it still applies. */
function resetFor(field: Field, previous: RuleCondition, accounts: Account[]): RuleCondition {
  if (field === 'account') return { field, op: 'equals', value: accounts[0]?.id ?? '' };
  if (field === 'attachment' || field === 'importance') return { field, op: 'equals', value: 'yes' };
  if (field === 'size') return { field, op: 'greater', value: '5' };
  return isText(previous.field) ? { ...previous, field } : { field, op: 'contains', value: '' };
}

const ROLE_LABEL = { archive: t('Archive'), junk: t('Spam'), trash: t('Trash') } as const;

/** How the folder menu encodes its choice: nothing, a well-known folder, a named folder, or "type a new name". */
type Choice = '' | `role:${keyof typeof ROLE_LABEL}` | `folder:${string}` | 'new';

function choiceOf(moveTo: RuleDestination | undefined): Choice {
  if (!moveTo) return '';
  return 'role' in moveTo ? `role:${moveTo.role}` : `folder:${moveTo.folder}`;
}

/** The snoozes a rule can give, as the menu offers them. */
const SNOOZES: { value: string; label: string; snooze: RuleSnooze | null }[] = [
  { value: '', label: t('Don\'t snooze it'), snooze: null },
  { value: 'h1', label: t('For an hour'), snooze: { hours: 1 } },
  { value: 'h3', label: t('For three hours'), snooze: { hours: 3 } },
  { value: 'evening', label: t('Until this evening (18:00)'), snooze: { next: 'evening' } },
  { value: 'tomorrow', label: t('Until tomorrow morning (8:00)'), snooze: { next: 'tomorrow' } },
  { value: 'weekend', label: t('Until the weekend (Saturday 8:00)'), snooze: { next: 'weekend' } },
  { value: 'monday', label: t('Until Monday morning (8:00)'), snooze: { next: 'monday' } },
];
const snoozeValue = (snooze: RuleSnooze | undefined | null) =>
  !snooze ? '' : 'hours' in snooze ? (SNOOZES.find((s) => s.snooze && 'hours' in s.snooze && s.snooze.hours === snooze.hours)?.value ?? `h${snooze.hours}`) : snooze.next;
const snoozeLabel = (snooze: RuleSnooze) =>
  'hours' in snooze
    ? tn(snooze.hours, 'snooze for {n} hour', 'snooze for {n} hours')
    : { evening: t('snooze until the evening'), tomorrow: t('snooze until tomorrow morning'), weekend: t('snooze until the weekend'), monday: t('snooze until Monday morning') }[snooze.next];

/** What a new rule starts with when it is made from a message or a search. */
export interface RulePrefill extends Partial<Omit<RuleInput, 'name' | 'conditions' | 'accountId'>> {
  name?: string;
  conditions: RuleCondition[];
  /** A message the rule is meant for, to say whether it matches. */
  emailId?: string;
}

function destinationLabel(moveTo: RuleDestination): string {
  return 'role' in moveTo ? ROLE_LABEL[moveTo.role] : moveTo.folder;
}

function describeCondition(c: RuleCondition, accounts: Account[]): string {
  if (c.field === 'attachment') return c.value === 'yes' ? t('it has an attachment') : t('it has no attachment');
  if (c.field === 'importance') return c.value === 'yes' ? t('the sender marked it important') : t('the sender did not mark it important');
  if (c.field === 'size') return t('its size {op} {value} MB', { op: SIZE_OPS[c.op] ?? c.op, value: c.value });
  if (c.field === 'account') {
    const address = accounts.find((a) => a.id === c.value)?.address ?? t('an account that was removed');
    return t('the account {op} {address}', { op: ACCOUNT_OPS[c.op] ?? c.op, address });
  }
  return t('{field} {op} "{value}"', { field: FIELD_LABEL[c.field], op: TEXT_OPS[c.op] ?? c.op, value: c.value });
}

/** A rule in one sentence, for the list. */
function describe(rule: Rule, accounts: Account[], tagName: (keyword: string) => string): string {
  const tests = rule.conditions.map((c) => describeCondition(c, accounts)).join(rule.match === 'all' ? t(' and ') : t(' or '));
  const unless = rule.exceptions.length ? t(', unless {exceptions}', { exceptions: rule.exceptions.map((c) => describeCondition(c, accounts)).join(t(' or ')) }) : '';
  const actions = [
    ...(rule.moveTo ? [t('move to {value}', { value: destinationLabel(rule.moveTo) })] : []),
    ...(rule.markRead ? [t('mark as read')] : []),
    ...(rule.star ? [t('flag')] : []),
    ...(rule.tags.length ? [t('tag {tags}', { tags: rule.tags.map(tagName).join(', ') })] : []),
    ...(rule.forwardTo.length ? [t('forward to {addresses}', { addresses: rule.forwardTo.join(', ') })] : []),
    ...(rule.snooze ? [snoozeLabel(rule.snooze)] : []),
  ];
  return t('If {tests}{unless}: {actions}', { tests, unless, actions: actions.join(', ') }) + (rule.stopProcessing ? '' : t(', then keep checking later rules'));
}

/** One editable condition: what to look at, how to compare, and the value, each shaped by the field. */
export function ConditionRow({ condition, accounts, onChange, onRemove }: {
  condition: RuleCondition;
  accounts: Account[];
  onChange: (next: RuleCondition) => void;
  /** Absent when this row may not be removed. */
  onRemove: (() => void) | undefined;
}) {
  const ops = Object.entries(opsFor(condition.field));
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label={t('Part of the message')}
        value={condition.field}
        onChange={(e) => onChange(resetFor(e.target.value as Field, condition, accounts))}
        className={select + ' flex-[1_1_130px]'}
      >
        {Object.entries(FIELD_LABEL).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>

      {ops.length > 0 && (
        <select aria-label={t('Comparison')} value={condition.op} onChange={(e) => onChange({ ...condition, op: e.target.value as Op })} className={select + ' flex-[1_1_130px]'}>
          {ops.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      )}

      {condition.field === 'account' ? (
        <select aria-label={t('Account')} value={condition.value} onChange={(e) => onChange({ ...condition, value: e.target.value })} className={select + ' flex-[2_1_160px]'}>
          {!accounts.some((a) => a.id === condition.value) && <option value={condition.value}>{t('Choose an account')}</option>}
          {accounts.map((account) => (
            <option key={account.id} value={account.id}>
              {account.address}
            </option>
          ))}
        </select>
      ) : condition.field === 'attachment' ? (
        <select aria-label={t('Attachments')} value={condition.value} onChange={(e) => onChange({ ...condition, value: e.target.value })} className={select + ' flex-[3_1_200px]'}>
          <option value="yes">{t('The message has an attachment')}</option>
          <option value="no">{t('The message has no attachment')}</option>
        </select>
      ) : condition.field === 'importance' ? (
        <select aria-label={t('Importance')} value={condition.value} onChange={(e) => onChange({ ...condition, value: e.target.value })} className={select + ' flex-[3_1_200px]'}>
          <option value="yes">{t('The sender marked it important')}</option>
          <option value="no">{t('The sender did not mark it important')}</option>
        </select>
      ) : condition.field === 'size' ? (
        <span className="flex flex-[2_1_160px] items-center gap-2">
          <input
            aria-label={t('Size in megabytes')}
            type="number"
            min="0.1"
            max="1000"
            step="0.1"
            value={condition.value}
            onChange={(e) => onChange({ ...condition, value: e.target.value })}
            className={textInput + ' w-24 flex-1'}
          />
          <span className="flex-none text-fg-3">{t('MB')}</span>
        </span>
      ) : (
        <input
          aria-label={t('Text to look for')}
          value={condition.value}
          onChange={(e) => onChange({ ...condition, value: e.target.value })}
          placeholder={condition.field === 'from' || condition.field === 'to' ? t('name or address') : t('words')}
          className={textInput + ' flex-[2_1_160px]'}
        />
      )}

      <button
        type="button"
        aria-label={t('Remove this condition')}
        disabled={!onRemove}
        onClick={onRemove}
        className="flex size-9 flex-none items-center justify-center rounded-lg text-fg-3 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
      >
        <CloseIcon size={13} strokeWidth={1.8} />
      </button>
    </div>
  );
}

function RuleForm({ accounts, mailboxes, rule, prefill, onDone, onMade, beforeButtons }: {
  accounts: Account[];
  mailboxes: Mailbox[];
  rule?: Rule;
  prefill?: RulePrefill | undefined;
  onDone: () => void;
  /** Told of a new rule once it is saved, before onDone. */
  onMade?: (rule: Rule) => void;
  /** Shown above Add and Cancel. */
  beforeButtons?: ReactNode;
}) {
  const { create, update, test } = useRuleMutations();
  const [name, setName] = useState(rule?.name ?? prefill?.name ?? '');
  // Organisation mailboxes the user manages can have rules of their own, which act for everyone who uses them.
  const sharedMailboxes = accounts.filter((a) => a.shared && a.access === 'full');
  const ownAccounts = accounts.filter((a) => !a.shared);
  const [scope, setScope] = useState(rule?.accountId ?? (ownAccounts.length === 0 ? (sharedMailboxes[0]?.id ?? '') : ''));
  const [match, setMatch] = useState<Rule['match']>(rule?.match ?? prefill?.match ?? 'all');
  const [conditions, setConditions] = useState<RuleCondition[]>(rule?.conditions ?? (prefill?.conditions.length ? prefill.conditions : [{ field: 'from', op: 'contains', value: '' }]));
  const [exceptions, setExceptions] = useState<RuleCondition[]>(rule?.exceptions ?? prefill?.exceptions ?? []);
  const [choice, setChoice] = useState<Choice>(choiceOf(rule?.moveTo ?? prefill?.moveTo ?? undefined));
  const [newFolder, setNewFolder] = useState('');
  const [markRead, setMarkRead] = useState(rule?.markRead ?? prefill?.markRead ?? false);
  const [star, setStar] = useState(rule?.star ?? prefill?.star ?? false);
  const tags = useTags().data?.tags ?? [];
  const [tagging, setTagging] = useState<string[]>(rule?.tags ?? prefill?.tags ?? []);
  const startForward = rule?.forwardTo ?? prefill?.forwardTo ?? [];
  const [forwardOn, setForwardOn] = useState(startForward.length > 0);
  const [forwardTo, setForwardTo] = useState(startForward.join(', '));
  const [keepChecking, setKeepChecking] = useState(rule ? !rule.stopProcessing : prefill?.stopProcessing === false);
  const [snooze, setSnooze] = useState(snoozeValue(rule?.snooze ?? prefill?.snooze));
  const [problem, setProblem] = useState<string>();
  const pending = create.isPending || update.isPending;
  const error = create.error ?? update.error;

  // The rule's own folder stays in the menu even if no account has it right now.
  const existing = folderNames(mailboxes);
  const wanted = rule?.moveTo ?? prefill?.moveTo ?? undefined;
  const current = wanted && 'folder' in wanted ? wanted.folder : undefined;
  const names = current && !existing.some((n) => n.toLowerCase() === current.toLowerCase()) ? [current, ...existing] : existing;

  const replaceAt = (list: RuleCondition[], index: number, next: RuleCondition) => list.map((c, i) => (i === index ? next : c));
  const removeAt = (list: RuleCondition[], index: number) => list.filter((_, i) => i !== index);

  function destination(): RuleDestination | null {
    if (choice === 'new') return newFolder.trim() ? { folder: newFolder.trim() } : null;
    if (choice.startsWith('role:')) return { role: choice.slice(5) as keyof typeof ROLE_LABEL };
    if (choice.startsWith('folder:')) return { folder: choice.slice(7) };
    return null;
  }

  /** Tries the conditions on the newest inbox mail, or, further back, on far more of it. */
  function tryIt(further: boolean) {
    test.mutate({ match, conditions, exceptions, ...(scope ? { accountId: scope } : {}), ...(prefill?.emailId ? { emailId: prefill.emailId } : {}), ...(further ? { further } : {}) });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    // A form inside the settings window must not submit anything around it.
    event.stopPropagation();
    setProblem(undefined);
    if ([...conditions, ...exceptions].some((c) => !c.value.trim())) return setProblem(t('Fill in every condition and exception, or remove the empty ones.'));
    if (choice === 'new' && !newFolder.trim()) return setProblem(t('Type a name for the new folder.'));
    const moveTo = destination();
    const addresses = forwardOn ? forwardTo.split(/[,;\s]+/).map((a) => a.trim()).filter(Boolean) : [];
    if (forwardOn && addresses.length === 0) return setProblem(t('Type the address to forward to, or untick forwarding.'));
    const badAddress = addresses.find((a) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a));
    if (badAddress) return setProblem(t('"{badAddress}" is not an email address.', { badAddress }));
    if (addresses.length > 5) return setProblem(t('A rule can forward to five addresses at most.'));
    const snoozed = SNOOZES.find((s) => s.value === snooze)?.snooze ?? rule?.snooze ?? prefill?.snooze ?? null;
    if (!moveTo && !markRead && !star && addresses.length === 0 && !snoozed && tagging.length === 0) return setProblem(t('Choose what the rule should do with matching mail.'));
    const input: RuleInput = {
      name: name.trim(),
      match,
      conditions,
      exceptions,
      stopProcessing: !keepChecking,
      moveTo,
      markRead,
      star,
      tags: tagging,
      forwardTo: addresses,
      snooze: snooze ? snoozed : null,
      // Where a rule applies is settled when it is made.
      ...(!rule && scope ? { accountId: scope } : {}),
    };
    if (rule) update.mutate({ id: rule.id, ...input }, { onSuccess: onDone });
    else
      create.mutate(input, {
        onSuccess: ({ rule: made }) => {
          onMade?.(made);
          onDone();
        },
      });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-5 rounded-lg bg-panel p-4">
      <Field label={t('Rule name')} required autoFocus placeholder={t('Shopping receipts')} value={name} onChange={(e) => setName(e.target.value)} />
      {sharedMailboxes.length > 0 && (
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] text-fg-3">{t('Applies to')}</span>
          <select value={scope} disabled={Boolean(rule)} onChange={(e) => setScope(e.target.value)} className={select + ' disabled:opacity-60'}>
            {ownAccounts.length > 0 && <option value="">{t('The mail accounts I connected myself')}</option>}
            {sharedMailboxes.map((account) => (
              <option key={account.id} value={account.id}>
                {t('{address}, for everyone who uses it', { address: account.address })}
              </option>
            ))}
          </select>
          {rule && <span className="text-[13px] text-fg-3">{t('This cannot be changed once the rule is made.')}</span>}
        </label>
      )}

      <fieldset className="flex flex-col gap-2.5">
        <legend className="flex flex-wrap items-center gap-2 pb-2.5 text-[13px] text-fg-2">
          {t('When mail arrives and')}
          <select aria-label={t('How conditions combine')} value={match} onChange={(e) => setMatch(e.target.value as Rule['match'])} className={select + ' h-8'}>
            <option value="all">{t('all')}</option>
            <option value="any">{t('any')}</option>
          </select>
          {t('of these are true')}
        </legend>
        {conditions.map((condition, index) => (
          <ConditionRow
            key={index}
            condition={condition}
            accounts={accounts}
            onChange={(next) => setConditions((list) => replaceAt(list, index, next))}
            onRemove={conditions.length > 1 ? () => setConditions((list) => removeAt(list, index)) : undefined}
          />
        ))}
        {conditions.length < 10 && (
          <button type="button" className={quietLink} onClick={() => setConditions((list) => [...list, { field: 'subject', op: 'contains', value: '' }])}>
            {t('Add another condition')}
          </button>
        )}
      </fieldset>

      <fieldset className="flex flex-col gap-2.5">
        <legend className="pb-2.5 text-[13px] text-fg-2">{t('Except when any of these are true')}</legend>
        {exceptions.map((condition, index) => (
          <ConditionRow
            key={index}
            condition={condition}
            accounts={accounts}
            onChange={(next) => setExceptions((list) => replaceAt(list, index, next))}
            onRemove={() => setExceptions((list) => removeAt(list, index))}
          />
        ))}
        {exceptions.length < 10 && (
          <button type="button" className={quietLink} onClick={() => setExceptions((list) => [...list, { field: 'from', op: 'contains', value: '' }])}>
            {exceptions.length === 0 ? t('Add an exception') : t('Add another exception')}
          </button>
        )}
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className="pb-2.5 text-[13px] text-fg-2">{t('Do this')}</legend>
        <div className="flex flex-wrap items-center gap-2.5">
          <label htmlFor="rule-folder" className="flex-none">
            {t('Move it to')}
          </label>
          <select id="rule-folder" value={choice} onChange={(e) => setChoice(e.target.value as Choice)} className={select + ' flex-[1_1_200px]'}>
            <option value="">{t('Leave it in the inbox')}</option>
            {Object.entries(ROLE_LABEL).map(([role, label]) => (
              <option key={role} value={`role:${role}`}>
                {label}
              </option>
            ))}
            {names.map((folder) => (
              <option key={folder} value={`folder:${folder}`}>
                {folder}
              </option>
            ))}
            <option value="new">{t('A new folder…')}</option>
          </select>
          {choice === 'new' && (
            <input aria-label={t('New folder name')} autoFocus value={newFolder} onChange={(e) => setNewFolder(e.target.value)} placeholder={t('Folder name')} className={textInput + ' flex-[1_1_180px]'} />
          )}
        </div>
        {(choice === 'new' || choice.startsWith('folder:')) && (
          <p className="text-[13px] text-fg-3">
            {t('The folder is looked up by name in whichever account the mail arrives in, and made there the first time it is needed.')}
          </p>
        )}
        <label className="flex cursor-pointer items-center gap-2.5">
          <input type="checkbox" checked={markRead} onChange={(e) => setMarkRead(e.target.checked)} className={CHECKBOX_CLASS} />
          {t('Mark it as read')}
        </label>
        <label className="flex cursor-pointer items-center gap-2.5">
          <input type="checkbox" checked={star} onChange={(e) => setStar(e.target.checked)} className={CHECKBOX_CLASS} />
          {t('Flag it')}
        </label>
        {tags.length > 0 && (
          <div role="group" aria-label={t('Tag it with')} className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 flex-none">{t('Tag it with')}</span>
            {tags.map((tag) => {
              const on = tagging.includes(tag.keyword);
              return (
                <button
                  key={tag.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setTagging(on ? tagging.filter((k) => k !== tag.keyword) : [...tagging, tag.keyword])}
                  className={'flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[13px] ' + (on ? 'border-fg-2 bg-selected text-fg' : 'border-line-strong text-fg-2 hover:bg-hover hover:text-fg')}
                >
                  <TagDot color={tag.color} />
                  {tag.name}
                </button>
              );
            })}
          </div>
        )}

        <label className="flex cursor-pointer items-center gap-2.5">
          <input type="checkbox" checked={forwardOn} onChange={(e) => setForwardOn(e.target.checked)} className={CHECKBOX_CLASS} />
          {t('Forward a copy to')}
        </label>
        {forwardOn && (
          <div className="flex flex-col gap-1.5 pl-[26px]">
            <input
              aria-label={t('Addresses to forward to')}
              autoFocus={!rule?.forwardTo.length}
              value={forwardTo}
              onChange={(e) => setForwardTo(e.target.value)}
              placeholder={t('name@example.com, another@example.com')}
              className={textInput}
            />
            <p className="text-[13px] text-fg-3">
              {t('Sent from the account the mail arrived in, with the original\'s text and attachments. Up to five addresses.')}
            </p>
          </div>
        )}

        {forwardOn && (
          <p className="text-[13px] text-fg-3">
            {t('Forwarding happens only for mail as it arrives. "Run on inbox now" does not forward mail already there.')}
          </p>
        )}
      </fieldset>

      <div className="flex flex-wrap items-center gap-2.5">
        <label htmlFor="rule-snooze" className="flex-none">
          {t('Snooze it')}
        </label>
        <select id="rule-snooze" value={snooze} onChange={(e) => setSnooze(e.target.value)} className={select + ' flex-[1_1_220px]'}>
          {SNOOZES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
          {snooze && !SNOOZES.some((s) => s.value === snooze) && <option value={snooze}>{rule?.snooze ? snoozeLabel(rule.snooze) : snooze}</option>}
        </select>
      </div>
      {snooze && (
        <p className="-mt-3 text-[13px] text-fg-3">
          {t('Only mail that stays in the inbox is snoozed, and for you alone: it comes back at the top of the inbox at that time, in your time zone.')}
        </p>
      )}

      <section aria-label={t('Test this rule')} className="flex flex-col gap-2 rounded-[10px] border border-line px-3.5 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 text-[13px] text-fg-2">{t('Try the conditions on your recent inbox mail first. Nothing is changed.')}</span>
          <QuietButton
            disabled={test.isPending || [...conditions, ...exceptions].some((c) => !c.value.trim())}
            onClick={() => tryIt(false)}
          >
            {test.isPending ? t('Testing') : t('Test it')}
          </QuietButton>
        </div>
        {test.error && <span className="text-[13px] text-fg-2">{test.error.message}</span>}
        {test.data && (
          <div role="status" className="flex flex-col gap-1 text-[13px]">
            {test.data.matches !== undefined && (
              <span className="font-medium text-fg">{test.data.matches ? t('It matches the message you made it from.') : t('It does not match the message you made it from.')}</span>
            )}
            <span className="text-fg-2">
              {test.data.matched === 0
                ? t('None of the newest {checked} inbox messages match.', { checked: test.data.checked })
                : test.data.matched > test.data.examples.length ? t('{matched} of the newest {checked} inbox messages match; the newest {shown}:', { matched: test.data.matched, checked: test.data.checked, shown: test.data.examples.length }) : t('{matched} of the newest {checked} inbox messages match:', { matched: test.data.matched, checked: test.data.checked })}
            </span>
            {test.data.more && !test.variables?.further && (
              <button type="button" onClick={() => tryIt(true)} disabled={test.isPending} className={quietLink}>
                {t('Look further back')}
              </button>
            )}
            {test.data.examples.length > 0 && (
              <ul className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
                {test.data.examples.map((e) => (
                  <li key={e.id} className="flex gap-2 text-fg-3">
                    <span className="w-[140px] flex-none truncate">{e.from}</span>
                    <span className="min-w-0 flex-1 truncate text-fg-2">{e.subject || t('(no subject)')}</span>
                    <span className="flex-none">{shortTime(e.receivedAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      <fieldset className="flex flex-col gap-1.5">
        <legend className="pb-2.5 text-[13px] text-fg-2">{t('Afterwards')}</legend>
        <label className="flex cursor-pointer items-center gap-2.5">
          <input type="checkbox" checked={keepChecking} onChange={(e) => setKeepChecking(e.target.checked)} className={CHECKBOX_CLASS} />
          {t('Keep checking the rules below this one')}
        </label>
        <p className="pl-[26px] text-[13px] text-fg-3">
          {t('Normally a message stops at the first rule it matches. With this on, later rules that match also apply; if several would move it, the first one decides where it goes.')}
        </p>
      </fieldset>

      {beforeButtons}
      {(problem || error) && <ErrorNote>{problem ?? error?.message}</ErrorNote>}
      <div className="flex items-center gap-2">
        <PrimaryButton type="submit" disabled={pending} className="h-9">
          {pending ? t('Saving') : rule ? t('Save rule') : t('Add rule')}
        </PrimaryButton>
        <GhostButton type="button" onClick={onDone} className="h-9">
          {t('Cancel')}
        </GhostButton>
      </div>
    </form>
  );
}

/** Rules that sort mail as it arrives in the inbox of every account. */
export function RulesSettings({ accounts, mailboxes, prefill }: { accounts: Account[]; mailboxes: Mailbox[]; prefill?: RulePrefill | undefined }) {
  const query = useRules();
  const tagLookup = useTagLookup();
  const { update, remove, reorder, run, importRules } = useRuleMutations();
  const ai = useAi();
  const fromWords = useAiRule();
  const [words, setWords] = useState('');
  // 'new' while adding a rule, a rule id while editing one. Opened from a message or a search, a new rule is started at once.
  const [editing, setEditing] = useState<string | undefined>(prefill ? 'new' : undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const [importNote, setImportNote] = useState<string>();
  const [startWith, setStartWith] = useState(prefill);
  useEffect(() => {
    if (!editing) setStartWith(undefined);
  }, [editing]);

  async function importFile(file: File | undefined) {
    if (!file) return;
    setImportNote(undefined);
    try {
      const data = JSON.parse(await file.text()) as { dakiya?: string; rules?: unknown[] };
      if (data.dakiya !== 'rules' || !Array.isArray(data.rules)) return setImportNote(t('That file is not a set of rules saved from Dakiya.'));
      const result = await importRules.mutateAsync(data.rules);
      setImportNote(
        tn(result.added, 'One rule was added after the ones you had.', '{n} rules were added after the ones you had.') +
          (result.skipped.length ? ' ' + t('Left out: {rules}.', { rules: result.skipped.map((s) => t('"{name}", because {reason}', { name: s.name, reason: s.reason })).join('; ') }) : ''),
      );
    } catch (err) {
      setImportNote(err instanceof SyntaxError ? t('That file could not be read as rules.') : err instanceof Error ? err.message : t('The rules could not be imported.'));
    } finally {
      if (fileInput.current) fileInput.current.value = '';
    }
  }
  const [ran, setRan] = useState<{ id: string; text: string }>();
  const rules = query.data ?? [];
  const error = query.error ?? update.error ?? remove.error ?? reorder.error ?? run.error;

  function move(index: number, by: -1 | 1) {
    const ids = rules.map((r) => r.id);
    const [id] = ids.splice(index, 1);
    ids.splice(index + by, 0, id!);
    reorder.mutate(ids);
  }

  function runNow(rule: Rule) {
    run.mutate(rule.id, {
      onSuccess: (result) => {
        const done =
          result.matched === 0
            ? t('Nothing in your inboxes matches this rule.')
            : tn(result.matched, 'Applied to {n} inbox message; {moved} moved.', 'Applied to {n} inbox messages; {moved} moved.', { moved: result.moved });
        setRan({ id: rule.id, text: result.failed.length ? t('{done} Could not run on {value}.', { done, value: result.failed.join('; ') }) : done });
      },
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-fg-3">
        {t('Rules act on mail as it arrives in the inbox of')} {accounts.length > 1 ? t('all {length} of your accounts', { length: accounts.length }) : t('your account, and of any account you add later')}.
        They are tried from the top, and a message normally stops at the first rule it matches. They run on the Dakiya server, so they work while
        this page is closed.
      </p>

      <section className="flex flex-col gap-2.5">
        <GroupHeading
          aside={
            <span className="flex-none text-xs text-fg-3">
              {tn(rules.length, '{n} rule', '{n} rules')}
            </span>
          }
        >
          <span className="font-medium text-fg">{t('Rules, in the order they are tried')}</span>
        </GroupHeading>

        <Card>
          {rules.length === 0 && editing !== 'new' && !query.isPending && <CardRow className="text-[13px] text-fg-3">{t('No rules yet.')}</CardRow>}

          {rules.map((rule, index) =>
            editing === rule.id ? (
              <div key={rule.id} className="p-2">
                <RuleForm accounts={accounts} mailboxes={mailboxes} rule={rule} onDone={() => setEditing(undefined)} />
              </div>
            ) : (
              <CardRow key={rule.id} className="items-start">
                <input
                  type="checkbox"
                  aria-label={t('Rule "{name}" is on', { name: rule.name })}
                  checked={rule.enabled}
                  disabled={update.isPending}
                  onChange={(e) => update.mutate({ id: rule.id, enabled: e.target.checked })}
                  className={CHECKBOX_CLASS + ' mt-[7px] flex-none'}
                />
                <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-1 py-0.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={'min-w-0 truncate font-medium ' + (rule.enabled ? '' : 'text-fg-3')}>{rule.name}</span>
                    <Badge strong={rule.enabled}>{rule.enabled ? t('On') : t('Off')}</Badge>
                    {rule.accountId && <Badge>{accounts.find((a) => a.id === rule.accountId)?.address ?? t('A shared mailbox')}</Badge>}
                    {!rule.stopProcessing && <Badge>{t('Continues to later rules')}</Badge>}
                  </div>
                  <span className="text-[13px] text-fg-3">{describe(rule, accounts, (keyword) => tagLookup.get(keyword)?.name ?? keyword)}</span>
                  {ran?.id === rule.id && (
                    <span role="status" className="text-[13px] text-fg-2">
                      {ran.text}
                    </span>
                  )}
                </div>

                {/* Fixed slots, so the buttons line up from row to row. */}
                <div className="flex flex-none items-center gap-1">
                  <QuietButton disabled={run.isPending} onClick={() => runNow(rule)}>
                    {run.isPending && run.variables === rule.id ? t('Running') : t('Run on inbox now')}
                  </QuietButton>
                  <RowIconButton label={t('Move "{name}" up', { name: rule.name })} Icon={ChevronUpIcon} disabled={index === 0 || reorder.isPending} onClick={() => move(index, -1)} />
                  <RowIconButton label={t('Move "{name}" down', { name: rule.name })} Icon={ChevronDownIcon} disabled={index === rules.length - 1 || reorder.isPending} onClick={() => move(index, 1)} />
                  <RowIconButton label={t('Edit "{name}"', { name: rule.name })} Icon={PencilIcon} onClick={() => setEditing(rule.id)} />
                  <RowIconButton label={t('Delete "{name}"', { name: rule.name })} Icon={TrashIcon} disabled={remove.isPending} onClick={() => remove.mutate(rule.id)} />
                </div>
              </CardRow>
            ),
          )}

          {editing === 'new' ? (
            <div className="p-2">
              <RuleForm key={JSON.stringify(startWith ?? null)} accounts={accounts} mailboxes={mailboxes} prefill={startWith} onDone={() => setEditing(undefined)} />
            </div>
          ) : (
            <AddRow onClick={() => setEditing('new')}>{t('Add a rule')}</AddRow>
          )}
          {ai.on && editing !== 'new' && (
            <form
              className="flex flex-col gap-2 p-4"
              onSubmit={(event) => {
                event.preventDefault();
                event.stopPropagation();
                fromWords.mutate(
                  { description: words.trim() },
                  {
                    onSuccess: ({ rule }) => {
                      setStartWith({ ...rule });
                      setEditing('new');
                      setWords('');
                    },
                  },
                );
              }}
            >
              <label htmlFor="rule-words" className="text-[13px] text-fg-2">
                {t('Or describe a rule in your own words, and AI fills in the form for you to check')}
              </label>
              <div className="flex flex-wrap gap-2">
                <input
                  id="rule-words"
                  value={words}
                  maxLength={1000}
                  onChange={(e) => setWords(e.target.value)}
                  placeholder={t('Put invoices from Acme in Accounts and flag them')}
                  className={textInput + ' flex-[1_1_280px]'}
                />
                <PrimaryButton type="submit" disabled={fromWords.isPending || words.trim().length < 5} className="h-10">
                  {fromWords.isPending ? t('Writing it') : t('Make the rule')}
                </PrimaryButton>
              </div>
              {fromWords.error && <ErrorNote>{fromWords.error.message}</ErrorNote>}
            </form>
          )}
        </Card>
      </section>

      <section className="flex flex-col gap-2.5">
        <GroupHeading>
          <span className="font-medium text-fg">{t('Keep or move your rules')}</span>
        </GroupHeading>
        <Card>
          <CardRow>
            <span className="min-w-0 flex-[1_1_240px] text-[13px] text-fg-3">
              {t('Save every rule to a file, to keep or to bring to another Dakiya. Importing adds the file\'s rules after yours; accounts are matched by address.')}
            </span>
            <a href={withAs('/api/rules/export')} download="dakiya-rules.json" className="flex h-8 flex-none items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-fg-2 hover:bg-hover hover:text-fg">
              <DownloadIcon size={14} />
              {t('Export')}
            </a>
            <QuietButton disabled={importRules.isPending} onClick={() => fileInput.current?.click()}>
              {importRules.isPending ? t('Importing') : t('Import')}
            </QuietButton>
            <input ref={fileInput} type="file" accept="application/json,.json" tabIndex={-1} aria-hidden="true" className="hidden" onChange={(e) => void importFile(e.target.files?.[0])} />
          </CardRow>
          {importNote && <CardRow className="text-[13px] text-fg-2">{importNote}</CardRow>}
        </Card>
      </section>

      {error && <ErrorNote>{error.message}</ErrorNote>}
    </div>
  );
}

/**
 * A rule started from a search or a message, made over the mail rather than in Settings: the whole of the rule form,
 * and whether to run it on the inbox at once, as the phone offers. What happened is told through onNotice.
 */
export function RuleDialog({ accounts, mailboxes, prefill, title, onClose, onNotice }: {
  accounts: Account[];
  mailboxes: Mailbox[];
  prefill: RulePrefill;
  title: string;
  onClose: () => void;
  onNotice: (text: string) => void;
}) {
  const { run } = useRuleMutations();
  const [runNow, setRunNow] = useState(true);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // Ahead of the mail's own keys, which would clear the search or close the message.
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  function made(rule: Rule) {
    if (!runNow) return onNotice(t('Rule made. It works on new mail as it arrives.'));
    // As a promise, which settles though the dialog closes as soon as the rule is saved (mutate's callbacks would not).
    run.mutateAsync(rule.id).then(
      (result) => onNotice(tn(result.matched, 'Rule made. It matched {n} message in the inbox.', 'Rule made. It matched {n} messages in the inbox.')),
      () => onNotice(t('Rule made. It could not be run on the inbox now; it works on new mail.')),
    );
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4 sm:pt-[6vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby="rule-dialog-title" className="flex w-full max-w-[640px] flex-col gap-1 rounded-xl bg-panel-2 p-3 text-[14px] text-fg shadow-pop">
        <div className="flex items-center gap-2 px-2 pt-1">
          <h2 id="rule-dialog-title" className="min-w-0 flex-1 text-[16px] font-semibold">
            {title}
          </h2>
          <button type="button" aria-label={t('Close')} onClick={onClose} className="flex size-8 items-center justify-center rounded-md text-fg-3 hover:bg-hover hover:text-fg">
            <CloseIcon size={14} strokeWidth={1.8} />
          </button>
        </div>
        <RuleForm
          accounts={accounts}
          mailboxes={mailboxes}
          prefill={prefill}
          onDone={onClose}
          onMade={made}
          beforeButtons={
            <label className="flex cursor-pointer items-center gap-2.5">
              <input type="checkbox" checked={runNow} onChange={(e) => setRunNow(e.target.checked)} className={CHECKBOX_CLASS} />
              {t('Also run it on the inbox now')}
            </label>
          }
        />
      </div>
    </div>,
    document.body,
  );
}
