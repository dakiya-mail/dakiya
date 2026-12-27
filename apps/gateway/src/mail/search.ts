/** A search typed by the user, split into what each part must match. */
export interface SearchQuery {
  /** Words or quoted phrases that may appear in the subject, preview, sender or recipients. */
  text: string[];
  from: string[];
  to: string[];
  subject: string[];
  unread?: boolean;
  starred?: boolean;
  attachment?: boolean;
  /** Mentions the mailbox with @ (is:mentioned). */
  mentioned?: boolean;
  /** `YYYY-MM-DD`: received on this day or later. */
  after?: string;
  /** `YYYY-MM-DD`: received before this day began. */
  before?: string;
  /** Folders to look in, by name, or by kind: inbox, sent, drafts, archive, trash, spam. */
  folder: string[];
  /** Accounts to look in, by address or name. */
  account: string[];
  /** Tags the message must have, by name (or, once looked up, by keyword). */
  tag: string[];
  /** Sizes in bytes the message must be over, or under. */
  larger?: number;
  smaller?: number;
}

const FIELD = /^(from|to|subject|is|has|after|before|in|account|larger|smaller|tag|label):(.*)$/i;

/** What `in:` means when it names a kind of folder rather than one folder. */
export const FOLDER_KINDS: Record<string, string> = { inbox: 'inbox', sent: 'sent', drafts: 'drafts', archive: 'archive', trash: 'trash', bin: 'trash', spam: 'junk', junk: 'junk', all: 'all' };

/** A size as typed after `larger:` or `smaller:`, such as 5M, 500K, 2MB or 1048576, in bytes. */
export function searchSize(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|m|mb|g|gb)?$/i.exec(value.trim());
  if (!match) return undefined;
  const unit = (match[2] ?? 'b').toLowerCase()[0]!;
  return Math.round(Number(match[1]) * ({ b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as Record<string, number>)[unit]!);
}

/** A date as typed after `after:` or `before:`, with dashes or slashes, as YYYY-MM-DD. Undefined when it is not a real date. */
function searchDate(value: string): string | undefined {
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(value);
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  // 31 February and the like roll over into another month.
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return date.toISOString().slice(0, 10);
}

/**
 * Parses search text: plain words, "quoted phrases", and the
 * operators from:, to:, subject:, is:unread, is:read, is:starred, is:mentioned,
 * has:attachment, after:2026-10-01, before:2026-10-08, in:Work (a folder, or a kind
 * of folder such as in:sent), account:work@example.com, tag:Receipts (or label:), larger:5M and smaller:100K. Anything
 * unrecognised is treated as plain text.
 */
export function parseSearch(input: string): SearchQuery {
  const query: SearchQuery = { text: [], from: [], to: [], subject: [], folder: [], account: [], tag: [] };
  // A token is an optional field prefix followed by a quoted phrase or a bare word.
  const tokens = input.match(/(?:[a-z]+:)?"[^"]*"|\S+/gi) ?? [];

  for (const token of tokens) {
    const field = FIELD.exec(token);
    const value = (field ? field[2]! : token).replace(/^"|"$/g, '').trim();
    if (!value) continue;
    const key = field?.[1]!.toLowerCase();

    if (key === 'from' || key === 'to' || key === 'subject') query[key].push(value);
    else if (key === 'is' && /^unread$/i.test(value)) query.unread = true;
    else if (key === 'is' && /^read$/i.test(value)) query.unread = false;
    else if (key === 'is' && /^(starred|flagged)$/i.test(value)) query.starred = true;
    else if (key === 'is' && /^(mentioned|mentions?)$/i.test(value)) query.mentioned = true;
    else if (key === 'has' && /^attachments?$/i.test(value)) query.attachment = true;
    else if ((key === 'after' || key === 'before') && searchDate(value)) query[key] = searchDate(value)!;
    else if (key === 'in') query.folder.push(value);
    else if (key === 'account') query.account.push(value);
    else if (key === 'tag' || key === 'label') query.tag.push(value);
    else if ((key === 'larger' || key === 'smaller') && searchSize(value) !== undefined) query[key] = searchSize(value)!;
    else query.text.push(field ? token.replace(/"/g, '') : value);
  }
  return query;
}

export function isEmptySearch(q: SearchQuery): boolean {
  return (
    q.text.length + q.from.length + q.to.length + q.subject.length + q.folder.length + q.account.length + q.tag.length === 0 &&
    q.larger === undefined &&
    q.smaller === undefined &&
    q.unread === undefined &&
    q.starred === undefined &&
    q.attachment === undefined &&
    q.mentioned === undefined &&
    q.after === undefined &&
    q.before === undefined
  );
}

/** A "contains" pattern with the user's text taken literally. */
export function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}
