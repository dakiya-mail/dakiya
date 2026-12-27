import type { RuleCondition } from '@dakiya/shared';

/** A search as the "more ways to search" panel sets it out, one box per thing to match. */
export interface SearchFields {
  /** Words that may be anywhere: subject, preview, sender or recipients. */
  words: string;
  from: string;
  to: string;
  subject: string;
  /** `YYYY-MM-DD`: this day or later. Empty for no limit. */
  since: string;
  /** `YYYY-MM-DD`: up to and including this day. Empty for no limit. */
  until: string;
  attachment: boolean;
  unread: boolean;
  flagged: boolean;
  /** Mail that mentions the reader with @. */
  mentioned: boolean;
  /** A folder's name, or a kind of folder such as sent. Empty for the usual folders. */
  folder: string;
  /** An account's address. Empty for every account. */
  account: string;
  /** A tag's name. Empty for any mail, tagged or not. */
  tag: string;
  /** Messages over or under `sizeMb` megabytes. */
  sizeOp: '' | 'larger' | 'smaller';
  sizeMb: string;
}

export const NO_FIELDS: SearchFields = {
  words: '',
  from: '',
  to: '',
  subject: '',
  since: '',
  until: '',
  attachment: false,
  unread: false,
  flagged: false,
  mentioned: false,
  folder: '',
  account: '',
  tag: '',
  sizeOp: '',
  sizeMb: '',
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The day before or after a YYYY-MM-DD date. */
function shiftDay(day: string, by: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + by);
  return date.toISOString().slice(0, 10);
}

const quoted = (value: string) => (/\s/.test(value) ? `"${value.replace(/"/g, '')}"` : value.replace(/"/g, ''));

/**
 * The search text for a set of fields, in the operators the search box understands.
 * "Until" a day includes that day, which the text says as before: the day after.
 */
export function buildSearch(fields: SearchFields): string {
  const each = (operator: string, value: string) => (value.trim() ? [`${operator}:${quoted(value.trim())}`] : []);
  return [
    ...(fields.words.trim() ? [fields.words.trim()] : []),
    ...each('from', fields.from),
    ...each('to', fields.to),
    ...each('subject', fields.subject),
    ...(DAY.test(fields.since) ? [`after:${fields.since}`] : []),
    ...(DAY.test(fields.until) ? [`before:${shiftDay(fields.until, 1)}`] : []),
    ...(fields.attachment ? ['has:attachment'] : []),
    ...(fields.unread ? ['is:unread'] : []),
    ...(fields.flagged ? ['is:flagged'] : []),
    ...(fields.mentioned ? ['is:mentioned'] : []),
    ...each('in', fields.folder),
    ...each('account', fields.account),
    ...each('tag', fields.tag),
    ...(fields.sizeOp && Number(fields.sizeMb) > 0 ? [`${fields.sizeOp}:${Number(fields.sizeMb)}M`] : []),
  ].join(' ');
}

/**
 * The conditions of a rule that catches what a search finds, as far as a rule can: the people, subject, words,
 * attachments, size and account. Dates, folders and read or flagged state say nothing about mail still to come, so
 * they are left out. `accounts` turns an account's address into the account itself.
 */
export function ruleFromSearch(text: string, accounts: { id: string; address: string; displayName: string }[]): RuleCondition[] {
  const fields = readSearch(text);
  const conditions: RuleCondition[] = [];
  if (fields.from) conditions.push({ field: 'from', op: 'contains', value: fields.from });
  if (fields.to) conditions.push({ field: 'to', op: 'contains', value: fields.to });
  if (fields.subject) conditions.push({ field: 'subject', op: 'contains', value: fields.subject });
  if (fields.words.trim()) conditions.push({ field: 'text', op: 'contains', value: fields.words.replace(/"/g, '').trim() });
  if (fields.attachment) conditions.push({ field: 'attachment', op: 'equals', value: 'yes' });
  if (fields.sizeOp && Number(fields.sizeMb) > 0) conditions.push({ field: 'size', op: fields.sizeOp === 'larger' ? 'greater' : 'less', value: fields.sizeMb });
  const account = fields.account && accounts.find((a) => a.address.toLowerCase().includes(fields.account.toLowerCase()) || a.displayName.toLowerCase().includes(fields.account.toLowerCase()));
  if (account) conditions.push({ field: 'account', op: 'equals', value: account.id });
  return conditions.slice(0, 10);
}

/** Search text set back out into fields, so the panel opens showing what is already being searched for. */
export function readSearch(text: string): SearchFields {
  const fields = { ...NO_FIELDS };
  const words: string[] = [];
  for (const token of text.match(/(?:[a-z]+:)?"[^"]*"|\S+/gi) ?? []) {
    const match = /^(from|to|subject|is|has|after|before|in|account|tag|label|larger|smaller):(.*)$/i.exec(token);
    const key = match?.[1]!.toLowerCase();
    const value = (match ? match[2]! : token).replace(/^"|"$/g, '').trim();
    const day = value.replace(/\//g, '-').replace(/-(\d)(?=-|$)/g, '-0$1');
    if ((key === 'from' || key === 'to' || key === 'subject') && value && !fields[key]) fields[key] = value;
    else if (key === 'after' && DAY.test(day)) fields.since = day;
    else if (key === 'before' && DAY.test(day)) fields.until = shiftDay(day, -1);
    else if (key === 'has' && /^attachments?$/i.test(value)) fields.attachment = true;
    else if (key === 'is' && /^unread$/i.test(value)) fields.unread = true;
    else if (key === 'is' && /^(starred|flagged)$/i.test(value)) fields.flagged = true;
    else if (key === 'is' && /^(mentioned|mentions?)$/i.test(value)) fields.mentioned = true;
    else if (key === 'in' && value && !fields.folder) fields.folder = value;
    else if (key === 'account' && value && !fields.account) fields.account = value;
    else if ((key === 'tag' || key === 'label') && value && !fields.tag) fields.tag = value;
    else if ((key === 'larger' || key === 'smaller') && /^\d+(\.\d+)?\s*(m|mb)?$/i.test(value)) {
      fields.sizeOp = key;
      fields.sizeMb = String(Number.parseFloat(value));
    } else words.push(token);
  }
  fields.words = words.join(' ');
  return fields;
}
