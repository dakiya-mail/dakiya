import type { EmailAddress, RuleCondition } from '@dakiya/shared';

/** The parts of a message a rule can look at. All of them are known without downloading the message. */
export interface Matchable {
  /** The account the message arrived in. */
  accountId: string;
  from: EmailAddress[];
  to: EmailAddress[];
  subject: string;
  preview: string;
  hasAttachment: boolean;
  /** The sender marked the message as important. */
  important: boolean;
  /** Size in bytes. */
  size: number;
}

export interface MatchRule {
  match: 'all' | 'any';
  conditions: RuleCondition[];
  /** Any one of these holding keeps the rule from applying. */
  exceptions: RuleCondition[];
  /** Whether a message this rule matches is withheld from later rules. */
  stopProcessing: boolean;
}

const MEGABYTE = 1024 * 1024;
const lower = (text: string) => text.toLowerCase();

/** The text values a text condition's field refers to. A condition holds if any one of them satisfies it. */
function values(message: Matchable, field: 'from' | 'to' | 'subject' | 'text'): string[] {
  switch (field) {
    case 'from':
      return message.from.flatMap((a) => (a.name ? [a.address, a.name] : [a.address]));
    case 'to':
      return message.to.flatMap((a) => (a.name ? [a.address, a.name] : [a.address]));
    case 'subject':
      return [message.subject];
    case 'text':
      return [message.subject, message.preview];
  }
}

function textHolds(haystack: string[], op: RuleCondition['op'], needle: string): boolean {
  switch (op) {
    case 'contains':
      return haystack.some((v) => v.includes(needle));
    case 'not_contains':
      return !haystack.some((v) => v.includes(needle));
    case 'equals':
      return haystack.some((v) => v.trim() === needle);
    case 'not_equals':
      return !haystack.some((v) => v.trim() === needle);
    case 'starts_with':
      return haystack.some((v) => v.trimStart().startsWith(needle));
    case 'ends_with':
      return haystack.some((v) => v.trimEnd().endsWith(needle));
    default:
      return false;
  }
}

/** Whether one condition is true of a message. A condition that makes no sense for its field is simply false. */
export function conditionHolds(message: Matchable, condition: RuleCondition): boolean {
  const value = condition.value.trim();
  if (!value) return false;

  switch (condition.field) {
    case 'account':
      if (condition.op === 'equals') return message.accountId === value;
      if (condition.op === 'not_equals') return message.accountId !== value;
      return false;
    case 'attachment':
      return condition.op === 'equals' && message.hasAttachment === (value === 'yes');
    case 'importance':
      return condition.op === 'equals' && message.important === (value === 'yes');
    case 'size': {
      const bytes = Number(value) * MEGABYTE;
      if (!Number.isFinite(bytes)) return false;
      if (condition.op === 'greater') return message.size > bytes;
      if (condition.op === 'less') return message.size < bytes;
      return false;
    }
    default:
      return textHolds(values(message, condition.field).map(lower), condition.op, lower(value));
  }
}

export function ruleMatches(message: Matchable, rule: MatchRule): boolean {
  // A rule with no conditions would catch all mail; treat it as catching none.
  if (rule.conditions.length === 0) return false;
  const matched =
    rule.match === 'any'
      ? rule.conditions.some((c) => conditionHolds(message, c))
      : rule.conditions.every((c) => conditionHolds(message, c));
  return matched && !rule.exceptions.some((c) => conditionHolds(message, c));
}

/**
 * The rules that apply to a message, in order. It normally stops at the first
 * match; a rule with `stopProcessing` off lets later rules have their say too.
 */
export function rulesFor<R extends MatchRule>(message: Matchable, rules: R[]): R[] {
  const applied: R[] = [];
  for (const rule of rules) {
    if (!ruleMatches(message, rule)) continue;
    applied.push(rule);
    if (rule.stopProcessing) break;
  }
  return applied;
}
