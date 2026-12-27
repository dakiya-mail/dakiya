import type { AccountKind, Attribution } from '@dakiya/shared';
import type { TransactionSql } from 'postgres';
import type { Sql } from '../db.js';

/**
 * Saying who sent a reply from a mailbox of the organisation's, as the mailbox is set to: in a line at the top of its
 * signature, which every recipient sees; in the name the mail comes from ("Acme Support – Maya"), where the provider
 * allows it (Microsoft keeps a mailbox's own name, whatever is sent); both; or not at all. `{sender_name}` in a team
 * mailbox's signature is always filled in. Never a Sender header, never a changed Reply-To: replies still go to the
 * mailbox. Who sent each reply is noted in Dakiya whatever is shown outside.
 */

type Db = Sql | TransactionSql;

/** The variable a team mailbox's signature can carry, for the name of whoever sends the reply. */
export const SENDER_NAME = '{sender_name}';

/** The name someone signs team replies with: the one they chose, or the start of their address, capitalised. */
export async function replyNameOf(sql: Db, userId: string): Promise<string> {
  const [row] = await sql<{ reply_name: string | null; email: string }[]>`SELECT reply_name, email FROM users WHERE id = ${userId}`;
  if (!row) return '';
  if (row.reply_name) return row.reply_name;
  const local = row.email.split('@')[0]!;
  return local.charAt(0).toUpperCase() + local.slice(1);
}

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const inSignature = (mode: Attribution) => mode === 'signature' || mode === 'both';

/**
 * A team mailbox's signature as it goes on one person's replies: their name for {sender_name}, and, when the mailbox
 * says who sent a reply in the signature and the signature does not place the name itself, the name as its first line.
 */
export function signatureFor(signature: string | undefined, html: string | undefined, name: string, mode: Attribution): { text?: string; html?: string } {
  const placed = (signature ?? '').includes(SENDER_NAME) || (html ?? '').includes(SENDER_NAME);
  let text = signature?.split(SENDER_NAME).join(name);
  let formatted = html?.split(SENDER_NAME).join(escapeHtml(name));
  if (inSignature(mode) && !placed && name) {
    text = text ? `${name}\n${text}` : name;
    if (formatted) formatted = `<p>${escapeHtml(name)}</p>${formatted}`;
  }
  return { ...(text ? { text } : {}), ...(formatted ? { html: formatted } : {}) };
}

/** Whether the name mail comes from can say who sent it: not on Microsoft, which keeps the mailbox's own name. */
export const nameCanChange = (kind: AccountKind) => kind !== 'microsoft';

/** The name a team reply comes from, when the mailbox says who sent it there; undefined to keep the address's own. */
export function fromNameFor(mode: Attribution, kind: AccountKind, template: string, mailboxName: string, name: string): string | undefined {
  if ((mode !== 'display_name' && mode !== 'both') || !nameCanChange(kind) || !name) return undefined;
  return template.split('{mailbox}').join(mailboxName).split('{name}').join(name).replace(/\s+/g, ' ').trim();
}

/** Fills {sender_name} in what is sent, for a signature put in by an app that did not fill it itself. */
export function fillSenderName(text: string, html: string | undefined, name: string): { text: string; html: string | undefined } {
  return { text: text.split(SENDER_NAME).join(name), html: html?.split(SENDER_NAME).join(escapeHtml(name)) };
}
