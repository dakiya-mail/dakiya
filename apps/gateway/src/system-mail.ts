import type { Sql } from './db.js';
import type { AccountRow, CredentialStore } from './credentials.js';
import type { SecretBox } from './crypto.js';
import type { ConnectionSecurity } from '@dakiya/shared';
import type { MailCredentials, OutgoingMessage } from './mail/backend.js';
import { sendMessage } from './mail/imap.js';
import { describeError } from './sync.js';
import { say } from './said.js';

/**
 * An SMTP server set aside for Dakiya's own messages (Administration, Outgoing mail): a relay such as the
 * organisation's mail server or a sending service, signed in to with a username and password. Used before the
 * mailbox chosen under Mailboxes. The password is kept sealed and never shown again.
 */
export interface SystemSmtp {
  host: string;
  port: number;
  security: ConnectionSecurity;
  /** Empty for a relay that takes mail without signing in, trusting where the connection comes from. */
  username: string;
  /** The address Dakiya's messages come from; the server must allow sending as it. */
  from: string;
  /** The password, sealed with the server's secret; empty without a sign-in. */
  secret: string;
}

export const SYSTEM_SMTP_KEY = 'system_smtp';

export async function systemSmtp(sql: Sql): Promise<SystemSmtp | undefined> {
  const [row] = await sql<{ value: SystemSmtp }[]>`SELECT value FROM settings WHERE key = ${SYSTEM_SMTP_KEY}`;
  return row?.value;
}

/** How to sign in to the server: the password opened, nothing to read mail with. */
export function systemSmtpCredentials(smtp: Omit<SystemSmtp, 'secret'>, password: string): MailCredentials {
  return {
    username: smtp.username,
    auth: { type: 'password', password },
    smtp: { host: smtp.host, port: smtp.port, security: smtp.security },
    // Only sent through; never read.
    imap: { host: smtp.host, port: 993, security: 'tls' },
  };
}

/** Where Dakiya's own messages go out from: its SMTP server if one is set, else the chosen mailbox; nothing if neither. */
export async function systemSender(deps: { sql: Sql; secrets: SecretBox; credentials: CredentialStore }): Promise<{ creds: MailCredentials; address: string } | undefined> {
  const smtp = await systemSmtp(deps.sql);
  if (smtp) return { creds: systemSmtpCredentials(smtp, smtp.secret ? deps.secrets.open(smtp.secret, SYSTEM_SMTP_KEY) : ''), address: smtp.from };
  const mailbox = await systemMailbox(deps.sql);
  return mailbox ? { creds: await deps.credentials.of(mailbox), address: mailbox.address } : undefined;
}

/** Whether Dakiya can send its own messages at all. */
export async function canSendSystemMail(sql: Sql): Promise<boolean> {
  return Boolean((await systemSmtp(sql)) ?? (await systemMailbox(sql)));
}

/** The organisation mailbox Dakiya sends its own messages from, when one has been chosen and still exists. */
export async function systemMailbox(sql: Sql): Promise<(AccountRow & { address: string; display_name: string }) | undefined> {
  const [row] = await sql<(AccountRow & { address: string; display_name: string })[]>`
    SELECT a.* FROM settings s JOIN accounts a ON a.id::text = s.value #>> '{}' WHERE s.key = 'system_mailbox' AND a.user_id IS NULL`;
  return row;
}

/**
 * Sends one of Dakiya's own messages (a welcome, a password reset link, a test) through its SMTP server or the chosen mailbox, as plain text.
 * Returns why it could not be sent, if it could not.
 */
export async function sendSystemMail(
  deps: { sql: Sql; secrets: SecretBox; credentials: CredentialStore; send?: ((creds: MailCredentials, message: OutgoingMessage) => Promise<Buffer>) | undefined },
  message: { to: string; subject: string; text: string },
): Promise<string | undefined> {
  try {
    const from = await systemSender(deps);
    if (!from) return say('No mailbox has been chosen for Dakiya to send its own messages from. Choose one under Mailboxes.');
    await (deps.send ?? sendMessage)(from.creds, {
      from: { address: from.address, name: 'Dakiya' },
      to: [message.to],
      cc: [],
      bcc: [],
      subject: message.subject,
      text: message.text,
      // Marked as automatic, so no automatic reply answers it.
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    return undefined;
  } catch (err) {
    return describeError(err);
  }
}
