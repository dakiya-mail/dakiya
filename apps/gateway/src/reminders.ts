import type { EventOverride, EventRepeat } from '@dakiya/shared';
import { describeWhen, occurrenceStarts, reminderInstant } from './calendar-time.js';
import type { AccountRow, CredentialStore } from './credentials.js';
import type { SecretBox } from './crypto.js';
import type { Sql } from './db.js';
import { AUTO_HEADER } from './mail/auto-actions.js';
import type { MailCredentials, OutgoingMessage } from './mail/backend.js';
import { sendMessage } from './mail/imap.js';
import { describeError } from './sync.js';
import { asLanguage, tr } from './i18n.js';
import { systemSender } from './system-mail.js';

const MINUTE = 60_000;
const DAY = 86_400_000;
/** A reminder that came due while the server was stopped is still sent if this little time has passed. */
const GRACE_MS = 30 * MINUTE;

export interface ReminderDeps {
  sql: Sql;
  secrets: SecretBox;
  credentials: CredentialStore;
  log?: { warn: (obj: object, msg: string) => void };
  /** Replaced in tests. */
  send?: (creds: MailCredentials, message: OutgoingMessage) => Promise<Buffer>;
  /** Shows a reminder on the person's phones and browsers. Returns how many phones it reached. */
  notify?: (userId: string, reminder: { eventId: string; title: string; when: string; location: string }) => Promise<number>;
}

interface Due {
  event_id: string;
  user_id: string;
  title: string;
  starts_at: Date;
  ends_at: Date;
  all_day: boolean;
  location: string;
  notes: string;
  repeat: EventRepeat | null;
  skipped: Date[];
  overrides: EventOverride[];
  reminder_minutes: number;
  time_zone: string;
  contact_email: string | null;
  language: string | null;
  email_reminders: boolean;
}

/**
 * Sends calendar reminders by email, for those who want them so, and to their
 * phones and browsers, so they arrive whether or not Dakiya is open. By email, Each goes to the person's own mailbox, from that mailbox; someone with
 * no mailbox gets it at their contact address, from the organisation's.
 */
export class Reminders {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<number> | undefined;

  constructor(private readonly deps: ReminderDeps) {}

  /** Sends every reminder that has come due and not been sent. Returns how many went out. */
  sendDue(now = new Date()): Promise<number> {
    this.running ??= this.pass(now).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async pass(now: Date): Promise<number> {
    const { sql, log } = this.deps;
    // Every event with a reminder, once for each person who has its calendar: by mail for those who want that, and to their devices.
    const candidates = await sql<Due[]>`
      SELECT e.id AS event_id, u.id AS user_id, e.title, e.starts_at, e.ends_at, e.all_day, e.location, e.notes, e.repeat, e.skipped, e.overrides,
        e.reminder_minutes, u.time_zone, u.contact_email, u.email_reminders, u.language
      FROM events e JOIN calendars c ON c.id = e.calendar_id
      JOIN users u ON u.id = c.user_id OR u.id IN (SELECT user_id FROM calendar_access x WHERE x.calendar_id = c.id)
      WHERE e.reminder_minutes IS NOT NULL AND NOT u.disabled
        -- An invitation one declined is not on the calendar shown, so it reminds of nothing.
        AND e.my_status IS DISTINCT FROM 'declined'
        AND (u.email_reminders ${this.deps.notify ? sql`OR EXISTS (SELECT 1 FROM device_tokens d WHERE d.user_id = u.id) OR EXISTS (SELECT 1 FROM push_subscriptions p JOIN sessions s ON s.token_hash = p.session_hash AND s.expires_at > now() WHERE p.user_id = u.id)` : sql``})
        AND e.starts_at < ${new Date(now.getTime() + 30 * DAY)}
        AND (e.repeat IS NOT NULL OR e.ends_at > ${new Date(now.getTime() - DAY)})`;

    let sent = 0;
    for (const due of candidates) {
      const length = due.ends_at.getTime() - due.starts_at.getTime();
      const starts = occurrenceStarts({ start: due.starts_at, end: due.ends_at, allDay: due.all_day, repeat: due.repeat, skipped: due.skipped, overrides: due.overrides }, new Date(now.getTime() - 2 * DAY), new Date(now.getTime() + 30 * DAY), due.time_zone);
      for (const start of starts) {
        const at = reminderInstant(start, due.all_day, due.reminder_minutes, due.time_zone);
        const waited = now.getTime() - at.getTime();
        if (waited < 0 || waited > GRACE_MS) continue;
        // Written down first: if two servers share the database, only one of them sends.
        const claimed = await sql`
          INSERT INTO reminder_log (user_id, event_id, occurrence) VALUES (${due.user_id}, ${due.event_id}, ${start})
          ON CONFLICT DO NOTHING RETURNING 1`;
        if (claimed.length === 0) continue;
        try {
          // A date changed by itself is told as it was changed: its own title, place and length.
          const own = due.overrides.find((o) => new Date(o.start).getTime() === start.getTime());
          const shown = own ? { ...due, title: own.title ?? due.title, location: own.location ?? due.location, notes: own.notes ?? due.notes } : due;
          if (await this.deliver(shown, start, own ? new Date(own.end) : new Date(start.getTime() + length))) sent += 1;
        } catch (err) {
          log?.warn({ eventId: due.event_id, err: describeError(err) }, 'a calendar reminder could not be sent');
        }
      }
    }
    // The record only has to outlast the time in which a reminder could be sent again.
    await sql`DELETE FROM reminder_log WHERE sent_at < ${new Date(now.getTime() - 40 * DAY)}`;
    return sent;
  }

  private async deliver(due: Due, start: Date, end: Date): Promise<boolean> {
    const when = describeWhen(start, end, due.all_day, due.time_zone, asLanguage(due.language));
    const [emailed, phones] = await Promise.all([
      due.email_reminders ? this.email(due, when) : false,
      this.deps.notify?.(due.user_id, { eventId: due.event_id, title: due.title, when, location: due.location }) ?? 0,
    ]);
    return emailed || phones > 0;
  }

  private async email(due: Due, when: string): Promise<boolean> {
    const { sql, credentials } = this.deps;
    const lang = asLanguage(due.language);
    // The person's own mailbox: one they connected, or one of the organisation's that nobody else has. Never one shared
    // with others, who would read it there.
    const [own] = await sql<(AccountRow & { address: string })[]>`
      SELECT a.* FROM accounts a JOIN account_access x ON x.account_id = a.id
      WHERE x.user_id = ${due.user_id} AND x.level IN ('send', 'full')
        AND (a.user_id = ${due.user_id} OR NOT EXISTS (SELECT 1 FROM account_access y WHERE y.account_id = a.id AND y.user_id <> ${due.user_id}))
      ORDER BY (a.user_id IS NULL), a.created_at LIMIT 1`;
    // Else Dakiya's own sender (its SMTP server, or the mailbox chosen for it), to the person's contact address.
    const to = own ? own.address : due.contact_email;
    if (!to) return false;
    const from = own ? { creds: await credentials.of(own), address: own.address } : await systemSender(this.deps);
    if (!from) return false;

    await (this.deps.send ?? sendMessage)(from.creds, {
      from: { address: from.address, name: tr(lang, 'Dakiya reminders') },
      to: [to],
      cc: [],
      bcc: [],
      subject: tr(lang, 'Reminder: {title}', { title: due.title }),
      text:
        `${due.title}\n` +
        tr(lang, 'When: {when}', { when: when + (due.all_day ? '' : ` (${due.time_zone})`) }) + '\n' +
        (due.location ? tr(lang, 'Where: {location}', { location: due.location }) + '\n' : '') +
        (due.notes ? `\n${due.notes}\n` : '') +
        '\n' + tr(lang, 'This reminder was sent by your Dakiya calendar.') + '\n',
      // Marked as automatic, so no rule forwards it and no automatic reply answers it.
      headers: { [AUTO_HEADER]: 'reminder', 'Auto-Submitted': 'auto-generated' },
    });
    return true;
  }

  start(intervalSeconds: number): void {
    if (intervalSeconds <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.sendDue().catch(() => {}), intervalSeconds * 1000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => {});
  }
}
