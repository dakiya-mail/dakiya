/**
 * Types shared by the gateway API and the web app. The shapes follow JMAP's
 * concepts (accounts, mailboxes, threads, emails, identities) so the API stays
 * stable if a JMAP backend is added next to IMAP/SMTP.
 */

/**
 * Where the source of this Dakiya is, linked from the sign-in page and Settings. The licence (AGPL, section 13) asks that
 * whoever uses it over a network can get it: if you change Dakiya and let others use it, put your own address here.
 */
export const SOURCE_URL = 'https://github.com/dakiya-mail/dakiya';

/** How much of one area of Dakiya a role may use. Each level includes the ones before it. */
export type PermissionLevel = 'none' | 'view' | 'edit';

/** The headings the areas are set out under when a role is edited, each with who it is typically for. */
export const PERMISSION_CATEGORIES = [
  { id: 'mail', label: 'Mail', example: 'Reading only for a trainee who follows a shared inbox; reading and sending for staff who answer it.' },
  { id: 'accounts', label: 'Accounts and folders', example: 'Connecting accounts is left off where people use only the mailboxes they are given.' },
  { id: 'automation', label: 'Rules and templates', example: 'Everyone may use templates; whoever owns the wording may change them.' },
  { id: 'contacts', label: 'Contacts', example: 'A junior sees names, addresses and phone numbers in the shared address books; managers also see dates of birth and notes, and may export.' },
  { id: 'calendar', label: 'Calendar', example: 'Viewing only for someone who needs to know when people are busy.' },
  { id: 'people', label: 'Running Dakiya: people', example: 'An office manager who adds users and puts them in groups, without changing the roles.' },
  { id: 'organisation', label: 'Running Dakiya: the organisation', example: 'Whoever looks after the shared mailboxes, calendars and address books, and an auditor who only reads the log.' },
] as const;
export type PermissionCategory = (typeof PERMISSION_CATEGORIES)[number]['id'];

/**
 * The areas a role's access is set for, one by one. `levels` are the choices
 * that make sense for the area; `view` and `edit` say what each lets someone do.
 */
export const PERMISSION_AREAS = [
  { id: 'mail', category: 'mail', label: 'Mail', levels: ['none', 'view', 'edit'], view: 'Read mail and search it.', edit: 'Also write drafts, and archive, move, flag and snooze. Sending and deleting are allowed apart, below.' },
  { id: 'mail_send', category: 'mail', label: 'Sending mail', levels: ['none', 'edit'], view: '', edit: 'Send messages: new ones, replies and forwards, at once or later, files and protected messages as links, and read receipts. Left off, someone can still read, sort and write drafts for another to send.' },
  { id: 'mail_delete', category: 'mail', label: 'Deleting mail', levels: ['none', 'edit'], view: '', edit: 'Move mail to Trash, delete it for good and empty folders. Left off, someone can archive and move mail but not throw it away.' },
  { id: 'smime', category: 'mail', label: 'S/MIME', levels: ['none', 'edit'], view: '', edit: 'Add their own certificates, and sign and encrypt what they send with them. Signed and encrypted mail they receive is opened and checked either way, with certificates they already have.' },
  { id: 'accounts', category: 'accounts', label: 'Mail accounts', levels: ['view', 'edit'], view: 'Use the mail accounts already connected.', edit: 'Also connect accounts, edit them, and change sending addresses and signatures.' },
  { id: 'accounts_remove', category: 'accounts', label: 'Removing mail accounts', levels: ['none', 'edit'], view: '', edit: 'Disconnect a mail account they connected. Left off, someone can add an account but not take one away.' },
  { id: 'folders', category: 'accounts', label: 'Folders', levels: ['view', 'edit'], view: 'See folders.', edit: 'Also create, rename, colour and delete folders.' },
  { id: 'rules', category: 'automation', label: 'Rules, automatic replies and blocked senders', levels: ['none', 'view', 'edit'], view: 'See them.', edit: 'Also create and change them.' },
  { id: 'ai_agents', category: 'automation', label: 'AI agents', levels: ['none', 'edit'], view: '', edit: 'Make their own keys for AI agents (over MCP) to work with their mail, within what the role allows of mail. Administrators can make keys for anyone either way.' },
  { id: 'templates', category: 'automation', label: 'Templates', levels: ['none', 'view', 'edit'], view: 'Use templates in messages.', edit: 'Also create, change and delete templates.' },
  { id: 'contacts', category: 'contacts', label: 'Contacts', levels: ['none', 'view', 'edit'], view: 'See the address book.', edit: 'Also add, change, delete and import contacts.' },
  { id: 'contact_phone', category: 'contacts', label: 'Phone numbers', levels: ['none', 'view'], view: 'See phone numbers in shared address books.', edit: '' },
  { id: 'contact_company', category: 'contacts', label: 'Company', levels: ['none', 'view'], view: 'See the company someone works for in shared address books.', edit: '' },
  { id: 'contact_job', category: 'contacts', label: 'Job title', levels: ['none', 'view'], view: 'See job titles in shared address books.', edit: '' },
  { id: 'contact_website', category: 'contacts', label: 'Website', levels: ['none', 'view'], view: 'See websites in shared address books.', edit: '' },
  { id: 'contact_address', category: 'contacts', label: 'Postal address', levels: ['none', 'view'], view: 'See postal addresses in shared address books.', edit: '' },
  { id: 'contact_birthday', category: 'contacts', label: 'Date of birth', levels: ['none', 'view'], view: 'See dates of birth, and the birthdays they put in the calendar in shared address books.', edit: '' },
  { id: 'contact_notes', category: 'contacts', label: 'Notes', levels: ['none', 'view'], view: 'See the notes kept about a contact in shared address books.', edit: '' },
  { id: 'contact_photo', category: 'contacts', label: 'Picture', levels: ['none', 'view'], view: 'See contacts\' pictures in shared address books.', edit: '' },
  { id: 'contacts_export', category: 'contacts', label: 'Exporting contacts', levels: ['none', 'view'], view: 'Save an address book to a file, which takes every contact in it away at once.', edit: '' },
  { id: 'contact_accounts', category: 'contacts', label: 'Contact accounts', levels: ['none', 'edit'], view: '', edit: 'Connect address books elsewhere (Google, Microsoft, iCloud, Yahoo, a mail server) and keep them in step both ways. Without it, nothing is connected, not even from their Microsoft mailboxes.' },
  { id: 'calendar', category: 'calendar', label: 'Calendar', levels: ['none', 'view', 'edit'], view: 'See calendars and events.', edit: 'Also add, change and delete events and calendars.' },
  { id: 'calendar_accounts', category: 'calendar', label: 'Calendar accounts and links', levels: ['none', 'edit'], view: '', edit: 'Connect calendars elsewhere (Google, Microsoft, iCloud, Yahoo, a mail server) and keep them in step both ways, and add calendars from links. Without it, nothing is connected, not even from their Microsoft mailboxes.' },
  { id: 'import', category: 'accounts', label: 'Importing mail', levels: ['none', 'edit'], view: '', edit: 'Copy mail from one account into another.' },
  { id: 'users', category: 'people', label: 'Users', levels: ['none', 'view', 'edit'], view: 'See who uses Dakiya.', edit: 'Also add, disable and delete users, reset passwords and assign roles.' },
  { id: 'user_email', category: 'people', label: 'Changing a user\'s sign-in email', levels: ['none', 'edit'], view: '', edit: 'Change the email a user signs in with.' },
  { id: 'groups', category: 'people', label: 'Groups', levels: ['none', 'view', 'edit'], view: 'See the groups and who is in them.', edit: 'Also create and remove groups, and put people in and out of them.' },
  { id: 'roles', category: 'people', label: 'Roles and sign-up', levels: ['none', 'view', 'edit'], view: 'See the roles.', edit: 'Also create and change roles, and open or close sign-up.' },
  { id: 'mailboxes', category: 'organisation', label: 'Organisation mailboxes', levels: ['none', 'view', 'edit'], view: 'See the mailboxes and who has them.', edit: 'Also connect and remove mailboxes, and give them to people.' },
  { id: 'org_calendars', category: 'organisation', label: 'Organisation calendars', levels: ['none', 'view', 'edit'], view: 'See the shared calendars and who has them.', edit: 'Also create and remove shared calendars, and give them to people.' },
  { id: 'org_contacts', category: 'organisation', label: 'Organisation address books', levels: ['none', 'view', 'edit'], view: 'See the shared address books and who has them.', edit: 'Also create and remove shared address books, and give them to groups and people.' },
  { id: 'audit', category: 'organisation', label: 'Audit log', levels: ['none', 'view'], view: 'See what administrators have done.', edit: '' },
] as const satisfies readonly { id: string; category: PermissionCategory; label: string; levels: readonly PermissionLevel[]; view: string; edit: string }[];

export type PermissionArea = (typeof PERMISSION_AREAS)[number]['id'];
export type Permissions = Record<PermissionArea, PermissionLevel>;

const LEVEL_RANK: Record<PermissionLevel, number> = { none: 0, view: 1, edit: 2 };

/** The details of a contact that a role may be kept from seeing in shared address books, each with the permission that shows it. */
export const CONTACT_FIELD_AREAS = {
  phone: 'contact_phone',
  company: 'contact_company',
  jobTitle: 'contact_job',
  website: 'contact_website',
  address: 'contact_address',
  birthday: 'contact_birthday',
  notes: 'contact_notes',
  photo: 'contact_photo',
} as const satisfies Record<string, PermissionArea>;
export type ContactField = keyof typeof CONTACT_FIELD_AREAS;

/** The details of contacts in shared address books that these permissions keep out of sight. */
export function hiddenContactFields(permissions: Permissions): Set<ContactField> {
  return new Set((Object.keys(CONTACT_FIELD_AREAS) as ContactField[]).filter((field) => !allows(permissions, CONTACT_FIELD_AREAS[field], 'view')));
}

/** Whether permissions reach a level in an area. */
export function allows(permissions: Permissions, area: PermissionArea, level: PermissionLevel): boolean {
  return LEVEL_RANK[permissions[area] ?? 'none'] >= LEVEL_RANK[level];
}

/** Whether `mine` is at least `theirs` in every area. Nobody may hand out more than they hold. */
export function covers(mine: Permissions, theirs: Permissions): boolean {
  return PERMISSION_AREAS.every((area) => allows(mine, area.id, theirs[area.id] ?? 'none'));
}

/** The areas that make a role an administrative one. Such a role runs Dakiya and holds no mail of its own. */
export const ADMIN_AREAS: readonly PermissionArea[] = ['users', 'user_email', 'groups', 'roles', 'mailboxes', 'org_calendars', 'org_contacts', 'audit'];

/** Whether a role is for running Dakiya: it has a say in any administrative area. */
export function isAdministrative(permissions: Permissions): boolean {
  return ADMIN_AREAS.some((area) => permissions[area] !== 'none');
}

/**
 * Whether `mine` reaches as far as `theirs` in the administrative areas. Those
 * are the ones that cannot be handed out beyond what one holds: an administrator
 * has no mail, yet must be able to give others a role that does.
 */
export function coversAdmin(mine: Permissions, theirs: Permissions): boolean {
  return ADMIN_AREAS.every((area) => allows(mine, area, theirs[area] ?? 'none'));
}

/** What the built-in Administrator role allows: everything administrative, and nothing else. */
export function administratorPermissions(): Permissions {
  return Object.fromEntries(
    PERMISSION_AREAS.map((area) => {
      const levels: readonly PermissionLevel[] = area.levels;
      return [area.id, ADMIN_AREAS.includes(area.id) ? levels[levels.length - 1]! : levels[0]!];
    }),
  ) as Permissions;
}

/** Every area at one level. */
export function allPermissions(level: PermissionLevel): Permissions {
  return Object.fromEntries(PERMISSION_AREAS.map((area) => [area.id, level])) as Permissions;
}

/**
 * Permissions as stored made whole: an area that is missing (added to Dakiya
 * after the role was made) or holds a level it does not offer gets the least it allows.
 */
export function completePermissions(stored: Partial<Record<string, unknown>> | null | undefined): Permissions {
  return Object.fromEntries(
    PERMISSION_AREAS.map((area) => {
      const levels: readonly PermissionLevel[] = area.levels;
      const value = stored?.[area.id];
      return [area.id, levels.includes(value as PermissionLevel) ? (value as PermissionLevel) : levels[0]!];
    }),
  ) as Permissions;
}

export interface User {
  id: string;
  email: string;
  /** Holds the built-in Administrator role, which may do everything. */
  isAdmin: boolean;
  role: { id: string; name: string };
  permissions: Permissions;
  /** Signing in also asks for a code from their authenticator app. */
  twoStep: boolean;
  /** How many passkeys they can sign in with. A passkey also counts as two-step sign-in. */
  passkeys: number;
  /** The Google account they can sign in with instead of their password, once linked. */
  google?: { email: string };
  /** They sign in with the organisation's directory (LDAP), which keeps their password. */
  directory?: boolean;
  /**
   * Two-step sign-in is required of them by an administrator and they have neither an authenticator app nor
   * a passkey yet: nothing opens until they set one up.
   */
  mustSetUpTwoStep?: boolean;
  /** Calendar reminders are also sent to them by email. */
  emailReminders: boolean;
  /** Which new mail they are told about, and when to keep quiet. Kept with the sign-in, so it holds for every device. */
  notify: NotifySettings;
  /**
   * The picture beside each sender, chosen on the web and followed on every device: brand logos (BIMI) shown or not,
   * and which comes first when a sender also has a photo in contacts. The other fills in; with neither, initials.
   */
  /** Their own picture, shown beside their sign-in; absent for none. */
  photoUrl?: string;
  /** Their organisation's directory sets their picture, and they cannot change it. */
  photoLocked?: boolean;
  /** Until they choose their own, their picture is the one in their organisation's directory (if it has one). */
  photoFromDirectory?: boolean;
  /** The language their app last said it uses, for what the server writes them. */
  language?: 'en' | 'fr' | 'hi' | 'pa';
  senderPictures: {
    brandLogos: boolean;
    order: 'contact' | 'logo';
    /** Every source, in the order tried, each on or off. Read this; the two above are for older apps. */
    sources: { id: SenderPictureSource; on: boolean }[];
    /** Whether an administrator has set Brandfetch up, so it can be turned on. */
    brandfetchReady: boolean;
  };
  /** They were given a password by someone else and must choose their own before doing anything. */
  mustChangePassword?: boolean;
  /**
   * An administrator from before administrators stopped holding mail, who still has mail accounts.
   * They must split into two sign-ins: a new one for administration, and this one keeping the mail.
   */
  needsSplit?: boolean;
  /** The account new mail goes out from when no one account is on show; absent for none in particular. */
  mainAccountId?: string;
  /** Their name on replies from team mailboxes that say who sent them; absent for the start of their address. */
  replyName?: string;
}

/**
 * Which new mail someone is told about: all of it, only mail from VIPs and conversations they follow, or none;
 * and a stretch of the day when nothing makes a sound or a notification, though mail still arrives.
 */
export interface NotifySettings {
  mode: 'all' | 'chosen' | 'none';
  quietHours?: QuietHours;
  /** Mail accounts nothing is announced from, by id. */
  mutedAccounts?: string[];
}

/** How a team mailbox says who sent a reply: a line at the top of the signature, the name it comes from, both, or not at all. */
export type Attribution = 'off' | 'signature' | 'display_name' | 'both';

/** One new message as a phone notification shows it. */
export interface PhoneMailItem {
  id: string;
  from: EmailAddress;
  subject: string;
  preview: string;
  receivedAt: string;
}

/**
 * What a notification on a phone says. Firebase wakes the app with only its id; the app fetches this from Dakiya,
 * so no mail passes through Google.
 */
export type PhoneNotification =
  | { kind: 'mail'; title: string; body: string; accountId: string; accountAddress: string; messages: PhoneMailItem[] }
  | { kind: 'reminder'; title: string; body: string; eventId: string }
  | { kind: 'problem'; title: string; body: string; accountId?: string }
  | { kind: 'test'; title: string; body: string };

/** Administration › Phone notifications: the Firebase project the app is woken through. The key itself is never shown. */
export interface FirebaseSettings {
  /** Null until set up. */
  projectId: string | null;
  appId?: string;
  apiKey?: string;
  /** The service account the server sends as. */
  clientEmail?: string;
  /** Phones signed in with notifications allowed, for everyone. */
  devices: number;
}

/** From `start` to `end` ("22:00" to "07:00") in the person's time zone, on the days it starts (0 Sunday to 6 Saturday). */
export interface QuietHours {
  start: string;
  end: string;
  days: number[];
}

/** Whether a moment falls in quiet hours, given the person's time zone. A stretch past midnight belongs to the day it starts. */
export function inQuietHours(quiet: QuietHours | undefined, at: Date, timeZone: string): boolean {
  if (!quiet || quiet.days.length === 0) return false;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(part('weekday'));
  const minutes = Number(part('hour')) * 60 + Number(part('minute'));
  const toMinutes = (clock: string) => {
    const [h, m] = clock.split(':').map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);
  if (start === end) return quiet.days.includes(weekday);
  if (start < end) return quiet.days.includes(weekday) && minutes >= start && minutes < end;
  // Past midnight: the evening part belongs to today, the early hours to yesterday's start.
  if (minutes >= start) return quiet.days.includes(weekday);
  if (minutes < end) return quiet.days.includes((weekday + 6) % 7);
  return false;
}

/** How far someone may use a mail account: read it; also send and organise; or also manage its rules, folders and addresses. */
export type AccessLevel = 'read' | 'send' | 'full';

/** A named set of permissions given to users. */
export interface Role {
  id: string;
  name: string;
  permissions: Permissions;
  /** The Administrator role: always everything, and cannot be changed or deleted. */
  builtIn: boolean;
  /** The role people get when they sign up by themselves. */
  isDefault: boolean;
  /** How many users hold it. */
  users: number;
  /** Which AI service and model help its users; null for the one in use for everyone. */
  ai: RoleAi | null;
}

/**
 * AI help for a role: none (`provider: null`), or one of the services set up, with a model of its own if not that
 * service's, and a daily allowance of its own if not everyone's.
 */
export interface RoleAi {
  provider: AiProvider | null;
  model?: string;
  dailyLimit?: number;
}

export interface RoleInput {
  name: string;
  permissions: Permissions;
  /** Left out to keep what the role has. */
  ai?: RoleAi | null;
}

/** A user as an administrator sees them. Nothing of their mail, contacts or calendar is included. */
export interface ManagedUser {
  id: string;
  email: string;
  roleId: string;
  roleName: string;
  disabled: boolean;
  createdAt: string;
  /** When they last signed in, if they ever have. */
  lastSignInAt?: string;
  /** How many mail accounts they can use, their own and those given to them. */
  accounts: number;
  /** They have yet to replace the password they were given. */
  mustChangePassword: boolean;
  /** An address outside Dakiya they can be reached at. */
  contactEmail?: string;
  /** Their role runs Dakiya, so they hold no mail. */
  administrative: boolean;
  /** They sign in with a code from an authenticator app as well as their password. */
  twoStep: boolean;
  /** How many passkeys they sign in with. One is enough where two-step sign-in is required. */
  passkeys: number;
  /** An administrator turned S/MIME off for them, whatever their role allows. Their certificates are kept. */
  smimeOff: boolean;
  /** They sign in with the organisation's directory, which keeps their password and email. */
  directory: boolean;
  /** The directory disabled them (gone or disabled there), not an administrator. */
  disabledByDirectory: boolean;
}

/** A mailbox that belongs to the organisation, as an administrator sees it: its settings and who has it, never its mail. */
export interface OrgMailbox {
  id: string;
  address: string;
  displayName: string;
  color: string;
  keep: AccountKeep;
  /** Days after which its Trash and Spam are emptied; absent for never. */
  emptyTrashDays?: number;
  /** How it connects, so that an administrator can correct it. Present for mailboxes that sign in with a password. */
  connection?: { username: string; imap: ServerSettings; smtp: ServerSettings };
  lastSyncAt?: string;
  lastError?: string;
  /** People it was given to one by one. */
  access: { userId: string; email: string; level: AccessLevel }[];
  /** Groups it was given to: everyone in each has it. */
  groups: { groupId: string; name: string; level: AccessLevel }[];
  kind: AccountKind;
  /** How replies say who sent them; display_name does nothing for Microsoft mailboxes, which keep their own name. */
  attribution: Attribution;
  /** The name replies come from with display_name: {mailbox} and {name}, such as "{mailbox} – {name}". */
  attributionTemplate: string;
}

/** A named set of users. Giving a mailbox or calendar to a group gives it to everyone in it, now and later. */
export interface Group {
  id: string;
  name: string;
  members: { userId: string; email: string }[];
}

/** One thing an administrator did. */
export interface AuditEntry {
  id: string;
  at: string;
  actor: string;
  action: string;
  target: string;
  detail: Record<string, unknown>;
}

/** A browser the signed-in user is signed in on. */
export interface SignInSession {
  id: string;
  /** The browser asking. */
  current: boolean;
  createdAt: string;
  lastSeenAt: string;
  ip: string;
  userAgent: string;
}

export type SecurityEventKind =
  | 'sign_in'
  | 'sign_in_failed'
  | 'code_failed'
  | 'password_changed'
  | 'password_reset'
  | 'two_step_on'
  | 'two_step_off'
  | 'two_step_reset'
  | 'signed_out_elsewhere'
  | 'signed_out_by_admin'
  | 'password_reset_requested'
  | 'password_reset_by_link'
  | 'passkey_added'
  | 'passkey_removed'
  | 'browser_trusted'
  | 'app_password_added'
  | 'app_password_removed'
  | 'agent_added'
  | 'agent_removed'
  | 'google_linked'
  | 'google_removed';

/** Something that happened to the signed-in user's sign-in, shown to them under Security › Activity. */
export interface SecurityEvent {
  id: string;
  at: string;
  kind: SecurityEventKind;
  ip: string;
  userAgent: string;
}

/** How hard signing in is made for someone guessing passwords. Set by an administrator. */
export interface SignInLimits {
  /** Attempts from one network address, at signing in and the other password and code checks. */
  perAddress: { attempts: number; minutes: number };
  /** Failed passwords and codes for one user, from anywhere, before their sign-ins are refused for a while. 0 attempts turns it off. */
  perUser: { attempts: number; minutes: number };
}

export interface SecurityActivity {
  sessions: SignInSession[];
  events: SecurityEvent[];
}

/** Which section of the inbox a message belongs in, when sections are on. Primary is everything else. */
export type MailCategory = 'newsletter' | 'receipt' | 'notification';

export type AccountKind = 'imap' | 'gmail' | 'microsoft';

/** How a connection to a mail server is protected. `none` is for local testing only. */
export type ConnectionSecurity = 'tls' | 'starttls' | 'none';

export interface ServerSettings {
  host: string;
  port: number;
  security: ConnectionSecurity;
}

/** How much of an account's space on its mail server is used, in bytes. `limit` is absent when the server sets none. */
export interface AccountStorage {
  used: number;
  limit?: number;
}

export interface Account {
  id: string;
  kind: AccountKind;
  /** The address the account receives mail at. */
  address: string;
  displayName: string;
  /** User-chosen marker colour, one of ACCOUNT_COLORS or any CSS colour. */
  color: string;
  /** The account's own picture, where one was set: shown for it in Dakiya in place of its first letter. */
  photoUrl?: string;
  /** The name the account signs in to its mail servers with. */
  username: string;
  /** How much of its mail Dakiya loads. */
  keep: AccountKeep;
  /** Messages in Trash and Spam are deleted for good after this many days there. Absent: never. */
  emptyTrashDays?: number;
  /** How many of its messages are loaded so far, and how many its folders hold on the mail server. */
  loadedEmails: number;
  serverEmails: number;
  imap: ServerSettings;
  smtp: ServerSettings;
  /** Unread messages in the account's inbox. */
  unread: number;
  /** ISO 8601, absent until the first sync finishes. */
  lastSyncAt?: string;
  /** Why the last sync failed, when it did. */
  lastError?: string;
  /**
   * The mail server refused the account's password, which usually means it was changed elsewhere.
   * Background sync is paused until a new one is entered.
   */
  signInRefused?: boolean;
  /** How it signs in when not with a password: through Microsoft or Yahoo, where reconnecting means signing in there again. */
  signIn?: 'microsoft' | 'yahoo' | 'google';
  /** How far the signed-in user may use it. */
  access: AccessLevel;
  /** It belongs to the organisation and was given to this user, rather than connected by them. */
  shared: boolean;
  /**
   * Connected by the organisation's directory with the password the person signs in with: a password changed there
   * reaches it when they next sign in to Dakiya.
   */
  directory?: boolean;
}

export interface CreateAccountRequest {
  kind: AccountKind;
  address: string;
  displayName: string;
  color: string;
  /** Login name on the mail server; defaults to the address. */
  username?: string;
  password: string;
  imap: ServerSettings;
  smtp: ServerSettings;
}

/** What the browser shows while the user signs in on Microsoft's page. */
export interface MicrosoftStartResponse {
  flowId: string;
  /** The short code to type on Microsoft's page. */
  userCode: string;
  verificationUri: string;
  /** Seconds until the code stops working. */
  expiresIn: number;
  /** Seconds to wait between polls. */
  interval: number;
}

export type MicrosoftPollResponse =
  | { status: 'pending' }
  | { status: 'done'; accountId: string }
  | { status: 'failed'; message: string };

/** This server's Microsoft app registration, as an administrator sees it. */
export interface MicrosoftSettings {
  /** The Application (client) ID from the Entra portal. Null when Microsoft sign-in is not set up. */
  clientId: string | null;
  /** `common`, `organizations`, `consumers`, or one organisation's directory ID or domain. */
  tenant: string;
  /** Where the values come from: this page, the server's environment file, or nowhere. */
  source: 'console' | 'environment' | 'none';
  /** How many mailboxes are signed in through Microsoft. They stop working if the application ID changes. */
  mailboxes: number;
}

/**
 * How much of an account's mail is loaded into Dakiya: `recent` is the newest of each folder, with older
 * mail brought in on request; `year` and `all` go on loading in the background until they are reached.
 */
export type AccountKeep = 'recent' | 'year' | 'all';

/** Changes to a connected account. Anything left out stays as it is. */
export interface UpdateAccountRequest {
  displayName?: string;
  color?: string;
  keep?: AccountKeep;
  /** Days after which Trash and Spam are emptied, or null to never empty them. */
  emptyTrashDays?: number | null;
  /** The rest applies to accounts that sign in with a password, and is checked against the mail servers before it is kept. */
  username?: string;
  password?: string;
  imap?: ServerSettings;
  smtp?: ServerSettings;
}

export interface DiscoverResponse {
  kind: AccountKind;
  /** False when this kind of account cannot be added with a password. */
  supported: boolean;
  imap?: ServerSettings;
  smtp?: ServerSettings;
  /** Where the settings came from: a built-in provider entry, DNS records (or a server of the domain's that answered), or a guess. */
  source: 'provider' | 'dns' | 'guess';
  note?: string;
  /** A provider Dakiya knows, for its own guidance during setup. */
  provider?: 'gmail' | 'microsoft' | 'yahoo' | 'icloud';
  /** The mailbox can be added by signing in with that service on this server, instead of with a password. */
  signIn?: 'yahoo' | 'google';
}

/** An address a user may send from. Each belongs to the account whose server sends it. */
export interface Identity {
  id: string;
  accountId: string;
  address: string;
  displayName: string;
  replyTo?: string;
  signature?: string;
  /** The signature with its formatting. `signature` is always kept alongside as its plain text. */
  signatureHtml?: string;
  /**
   * From a team mailbox: the signature as it goes on the reader's own replies, with their name filled in for
   * {sender_name}, and at its top when the mailbox says who sent a reply in the signature. Compose uses these.
   */
  replySignature?: string;
  replySignatureHtml?: string;
  isDefault: boolean;
  /** Addresses put on the Cc line of every message written from this address, as typed. */
  autoCc?: string;
  /** Addresses put on the Bcc line of every message written from this address, as typed. */
  autoBcc?: string;
}

export interface CreateIdentityRequest {
  accountId: string;
  address: string;
  displayName?: string;
  replyTo?: string;
  signature?: string;
}

/** Fields left out are unchanged; an empty string clears reply-to or the signature. */
export interface UpdateIdentityRequest {
  displayName?: string;
  replyTo?: string;
  signature?: string;
  signatureHtml?: string;
  /** Makes this the address new messages from its account start with. */
  isDefault?: true;
  /** Copies added to every message from this address; an empty string stops them. */
  autoCc?: string;
  autoBcc?: string;
}

export type MailboxRole = 'inbox' | 'drafts' | 'sent' | 'archive' | 'junk' | 'trash' | 'all';

export interface Mailbox {
  id: string;
  accountId: string;
  /** Full server path, for example "INBOX" or "Projects/2026". */
  path: string;
  name: string;
  role?: MailboxRole;
  /** The character the server puts between a folder and its subfolder, usually "/" or ".". */
  delimiter: string;
  /** A colour the reader gave the folder, kept by Dakiya (mail servers have no such thing). */
  color?: string;
  totalEmails: number;
  unreadEmails: number;
}

export interface EmailAddress {
  name?: string;
  address: string;
}

export interface EmailSummary {
  id: string;
  accountId: string;
  mailboxId: string;
  threadId: string;
  from: EmailAddress[];
  to: EmailAddress[];
  subject: string;
  preview: string;
  /** ISO 8601. */
  receivedAt: string;
  isUnread: boolean;
  isFlagged: boolean;
  hasAttachment: boolean;
  /** The file names of its attachments, in order. Empty when it has none, or when they have not been read yet. */
  attachmentNames: string[];
  /** The sender marked the message as important. */
  isImportant: boolean;
  /** Its section of the inbox; absent for an ordinary message. */
  category?: MailCategory;
  /** ISO 8601. Set while the message is snoozed: it is out of its list until then. */
  snoozedUntil?: string;
  /** Set when the reader renamed the conversation for themselves: `subject` is then their name for it, and this the subject it was sent with. */
  originalSubject?: string;
  /** The reader muted the conversation: it stays out of their inbox, and new mail in it is not announced to them. */
  muted?: boolean;
  /** The reader keeps a note of their own on the message. */
  hasNote?: boolean;
  /** The sender is one of the reader's VIPs. */
  isVip?: boolean;
  /**
   * Where the sender's BIMI logo is served from, when the message passed DMARC and the sender's domain publishes
   * one (with a DMARC policy that turns failing mail away). Not checked against a trademark certificate.
   */
  senderLogo?: string;
  /** Every picture found for the sender other than a contact photo, in the reader's order; the first that loads is used. */
  senderLogos?: { source: SenderPictureSource; url: string }[];
  /** The reader put the message on their pile to reply to later. */
  replyLater?: boolean;
  /** It mentions the reader's mailbox with @ (as Dakiya, Outlook and Gmail write a mention): looked for in mail as it arrives. */
  mentionsMe?: boolean;
  /** In a mailbox of the organisation's: the teammate who sent it from Dakiya. */
  sentBy?: TeamPerson;
  /** True once a snooze has run out and the message is back in its list. */
  backFromSnooze?: boolean;
  /**
   * The tags on the message, by keyword (see `Tag`), absent when it has none. For a conversation's row, those on
   * any of its messages here.
   */
  tags?: string[];
  /**
   * Present when the list groups conversations and this row stands for one: the
   * rest of the summary then describes its newest message, with the unread,
   * flagged, attachment and importance marks true if they are for any message in it.
   */
  conversation?: ConversationInfo;
}

export interface ConversationInfo {
  /** Messages of the conversation in this list, including the one the row shows. */
  count: number;
  /** Their ids; an action on the row applies to all of them. */
  ids: string[];
  /** Who wrote them, oldest first, each person once. */
  senders: string[];
}

export interface AttachmentInfo {
  /** Position among the message's attachments; used in the download URL. */
  index: number;
  filename: string;
  mimeType: string;
  size: number;
  /** True for images referenced from the HTML body. */
  inline: boolean;
  contentId?: string;
  /** Small inline images are embedded so the body can show them without another request. */
  dataUrl?: string;
}

export interface EmailDetail extends EmailSummary {
  /** What S/MIME it carried: encrypted to the reader, signed, and whether the signature holds. */
  smime?: SmimeStatus;
  /** The mailbox's own addresses it mentions with @, in lower case: their mentions are picked out in the message. */
  mentionsOf?: string[];
  cc: EmailAddress[];
  /** Blind copies. Only the sender's own copy of a message, in Sent, has any. */
  bcc: EmailAddress[];
  replyTo: EmailAddress[];
  messageId?: string;
  text?: string;
  /** Untrusted HTML exactly as sent. The client must sanitise and sandbox it before display. */
  html?: string;
  attachments: AttachmentInfo[];
  /** Reasons to doubt the message is what it claims to be, worst first. Empty for most mail. */
  cautions: Caution[];
  /** Where the message came from, as far as its headers say. */
  origin: MessageOrigin;
  /** An event sent with the message, when it carries a calendar file. */
  invitation?: Invitation;
  /** How to stop getting mail like this, when the sender says (List-Unsubscribe). */
  unsubscribe?: Unsubscribe;
  /**
   * The sender asked to be told when the message is read (Disposition-Notification-To): where the receipt would go,
   * and whether the reader already answered that, by sending one or declining.
   */
  receiptRequest?: { to: string; answered: boolean };
}

/**
 * The ways a sender offers to be unsubscribed from. `oneClick` means the web address may be told so
 * directly, with no page to visit (RFC 8058); otherwise the page is opened, or an email is sent.
 */
export interface Unsubscribe {
  url?: string;
  mailto?: string;
  oneClick: boolean;
}

/** What unsubscribing did: told the sender's server, or sent the sender an email. */
export interface UnsubscribeResponse {
  done: 'one_click' | 'email';
}

/** How a message reached the mailbox. Each part is absent when the message does not say. */
export interface MessageOrigin {
  /** The domain bounces go back to: the service that actually sent it. */
  mailedBy?: string;
  /** The domain whose signature on the message the receiving server checked and accepted. */
  signedBy?: string;
  /** The mailing list it was sent through. */
  mailingList?: string;
  /**
   * Set when the user's mail provider recorded that the message reached it over an encrypted connection:
   * the TLS version when given, such as `1.3`, else an empty string. Absent when the provider did not say.
   */
  tls?: string;
  /** How spam-like the receiving mail server's filter scored the message (rspamd, SpamAssassin), and where it starts calling mail spam. */
  spam?: { score: number; threshold?: number };
}

/** Something about a message the reader should know before trusting it. */
export interface Caution {
  /** `warning` for signs of forgery; `note` for things that are often innocent. */
  level: 'warning' | 'note';
  text: string;
}

export interface EmailDetailResponse {
  email: EmailDetail;
  /** Every message of the conversation in this account, oldest first, including this one. */
  thread: EmailSummary[];
  /** The reader's own note on this message, which nobody else sees. */
  note?: string;
  /** The reader muted the conversation. */
  muted: boolean;
  /** The reader merged other conversations into this one, so its messages come from more than one. */
  merged: boolean;
  /** The reader split this conversation off from another (a message and the replies to it), so it can be put back. */
  split?: boolean;
  /** The reader asked to be told of new mail in this conversation, even when they hear only about chosen mail. */
  followed: boolean;
}

/** Kinds of file, by the ends of their names, for finding attachments. */
export const ATTACHMENT_KINDS = {
  image: { label: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif', 'svg', 'bmp', 'tif', 'tiff'] },
  pdf: { label: 'PDFs', extensions: ['pdf'] },
  document: { label: 'Documents', extensions: ['doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'pages'] },
  spreadsheet: { label: 'Spreadsheets', extensions: ['xls', 'xlsx', 'ods', 'csv', 'numbers'] },
  presentation: { label: 'Presentations', extensions: ['ppt', 'pptx', 'odp', 'key'] },
  archive: { label: 'Archives', extensions: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz'] },
  media: { label: 'Sound and video', extensions: ['mp3', 'm4a', 'wav', 'ogg', 'flac', 'aac', 'mp4', 'mov', 'm4v', 'webm', 'avi', 'mkv'] },
} as const;
export type AttachmentKind = keyof typeof ATTACHMENT_KINDS;

/** Which kind a file is, by the end of its name; undefined for anything else. */
export function attachmentKind(filename: string): AttachmentKind | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  if (!extension) return undefined;
  return (Object.keys(ATTACHMENT_KINDS) as AttachmentKind[]).find((kind) => (ATTACHMENT_KINDS[kind].extensions as readonly string[]).includes(extension));
}

/** One action applied to many messages. Give either `move` or `flags`. */
export interface BulkRequest {
  ids: string[];
  /** A well-known folder of each message's own account, or one specific folder. */
  move?: { to: MoveTarget } | { mailboxId: string };
  flags?: FlagsRequest;
  /** Tags put on the messages, and taken off, by keyword. Those put on must be the reader's own tags. */
  tags?: { add?: string[]; remove?: string[] };
}

/**
 * A tag the reader can put on messages, several to a message. On the mail server it is an IMAP keyword, so other
 * mail apps (Thunderbird among them) see it; a folder whose server keeps no keywords has its tags kept by Dakiya.
 * The name and colour are the reader's own; the keyword is what is on the mail, and stays when the tag is renamed.
 */
export interface Tag {
  id: string;
  name: string;
  keyword: string;
  /** A hex colour, such as #3b82f6. */
  color: string;
}

export interface TagsResponse {
  tags: Tag[];
  /**
   * Keywords on mail the reader can see that are not among their tags, put there by another mail app or by someone
   * else who has the mailbox, each with the name it would be given. Only when asked for, with `found=1`.
   */
  found?: { keyword: string; name: string }[];
}

/**
 * One test a rule makes on a message. Which comparisons and values make sense depends on the field:
 * - `from`, `to`, `subject`, `text` (subject or preview): any of the text comparisons, with the words to look for.
 * - `account`: `equals` or `not_equals`, with the id of the account the mail arrived in.
 * - `attachment`: `equals`, with `yes` or `no`.
 * - `size`: `greater` or `less`, with a size in megabytes.
 * - `importance`: `equals`, with `yes` (the sender marked it important) or `no`.
 */
export interface RuleCondition {
  field: 'from' | 'to' | 'subject' | 'text' | 'account' | 'attachment' | 'size' | 'importance';
  op: 'contains' | 'not_contains' | 'equals' | 'not_equals' | 'starts_with' | 'ends_with' | 'greater' | 'less';
  value: string;
}

/**
 * How long a rule snoozes what it matches: a number of hours, or until the next evening (18:00), tomorrow morning,
 * the weekend or Monday (8:00), in the rule owner's time zone.
 */
export type RuleSnooze = { hours: number } | { next: 'evening' | 'tomorrow' | 'weekend' | 'monday' };

/** A rule as kept in a file, to carry rules to another Dakiya or back. Accounts are named by address, not by id. */
export interface RuleExport {
  name: string;
  enabled: boolean;
  match: 'all' | 'any';
  conditions: RuleCondition[];
  exceptions: RuleCondition[];
  stopProcessing: boolean;
  moveTo: RuleDestination | null;
  markRead: boolean;
  star: boolean;
  forwardTo: string[];
  snooze: RuleSnooze | null;
  /** Tags it puts on what it matches, by keyword; absent in files from before tags. */
  tags?: string[];
  /** The organisation mailbox it is for, by address; absent for the person's own. */
  mailbox?: string;
}

/** What a rule would catch among recent inbox mail, without doing anything to it. */
export interface RuleTestResult {
  /** How many inbox messages were looked at. */
  checked: number;
  /** How many of them it matches. */
  matched: number;
  /** Whether older inbox mail was left out; asking with further looks through far more. */
  more?: boolean;
  /** The newest of those, to show. */
  examples: { id: string; subject: string; from: string; receivedAt: string }[];
  /** When one message was asked about: whether it matches. */
  matches?: boolean;
}

/** Where a rule files mail: a well-known folder, or a folder by the name people see. */
export type RuleDestination = { role: 'archive' | 'junk' | 'trash' } | { folder: string };

/**
 * Sorts mail arriving in the inbox of every account. Rules are tried in order;
 * the first that matches a message is the only one applied to it.
 */
export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  /** Whether every condition must hold, or any one of them. */
  match: 'all' | 'any';
  conditions: RuleCondition[];
  /** A message that meets any of these is left alone by this rule, even when the conditions hold. */
  exceptions: RuleCondition[];
  /**
   * When true (the usual case), a message this rule matches is not offered to later rules.
   * When false, later rules that match also apply; the first rule with a folder decides where it goes.
   */
  stopProcessing: boolean;
  /**
   * Where matching mail is moved. A named folder is looked up in the account the
   * mail arrived in, and created there if that account does not have it yet.
   * Absent for a rule that only marks mail.
   */
  moveTo?: RuleDestination;
  markRead: boolean;
  star: boolean;
  /** Addresses a copy of each matching message is forwarded to as it arrives. */
  forwardTo: string[];
  /** Snoozes matching mail that stays in the inbox, for the rule's owner. */
  snooze?: RuleSnooze;
  /** Tags put on matching mail, by keyword. */
  tags: string[];
  /** Set when the rule belongs to one organisation mailbox. Absent for the user's own rule, which covers the accounts they connected. */
  accountId?: string;
}

export interface RuleInput {
  name: string;
  enabled?: boolean;
  match: 'all' | 'any';
  conditions: RuleCondition[];
  exceptions?: RuleCondition[];
  stopProcessing?: boolean;
  /** null leaves matching mail in the inbox. */
  moveTo: RuleDestination | null;
  markRead: boolean;
  star: boolean;
  forwardTo?: string[];
  /** null for no snooze. */
  snooze?: RuleSnooze | null;
  /** Tags to put on matching mail, by keyword: the rule owner's own tags. */
  tags?: string[];
  /** An organisation mailbox the rule is for. Fixed once the rule is made. */
  accountId?: string;
}

/**
 * An account's "I am away" reply. While it is on, and within its dates, people
 * who write to the account are answered with the message, once every few days.
 */
export interface AutoReplyOptions {
  enabled: boolean;
  message: string;
  /** ISO 8601. Absent means it applies from now. */
  startsAt?: string;
  /** ISO 8601. Absent means it applies until switched off. */
  endsAt?: string;
  /** Whether every condition must hold, or any one of them. */
  match: 'all' | 'any';
  /** Only mail meeting these is answered. Empty means everyone is answered. */
  conditions: RuleCondition[];
  /** Mail meeting any of these is not answered. */
  exceptions: RuleCondition[];
  /** How many days pass before the same sender is answered again. */
  intervalDays: number;
}

export interface AutoReplySettings extends AutoReplyOptions {
  accountId: string;
}

/** One automatic reply for every account. While `applyToAll` is on it replaces each account's own. */
export interface GlobalAutoReply extends AutoReplyOptions {
  applyToAll: boolean;
}

export interface AutoReplyInput {
  enabled: boolean;
  message: string;
  startsAt: string | null;
  endsAt: string | null;
  match?: 'all' | 'any';
  conditions?: RuleCondition[];
  exceptions?: RuleCondition[];
  intervalDays?: number;
}

export interface AutoRepliesResponse {
  all: GlobalAutoReply;
  autoReplies: AutoReplySettings[];
}

export interface RuleRunResponse {
  /** Inbox messages the rule acted on, across all accounts. */
  matched: number;
  /** How many of those were moved. */
  moved: number;
  /** Accounts the rule could not be run on, each with the reason. */
  failed: string[];
}

export interface BulkResponse {
  done: number;
  /** Messages left alone: already gone, already there, or the account has no such folder. */
  skipped: number;
}

export interface CreateFolderRequest {
  accountId: string;
  name: string;
  /** Creates the folder inside this one. */
  parentId?: string;
}

export interface FlagsRequest {
  unread?: boolean;
  flagged?: boolean;
}

/** Where a message can be moved with one action. */
export type MoveTarget = 'archive' | 'trash' | 'junk' | 'inbox';

/** Someone in the address book. */
export interface Contact {
  id: string;
  name: string;
  email: string;
  phone: string;
  company: string;
  notes: string;
  jobTitle: string;
  /** A postal address, written as one would on an envelope. */
  address: string;
  website: string;
  /** `YYYY-MM-DD`, or empty when not known. */
  birthday: string;
  /** Further email addresses, after the main one. */
  moreEmails: string[];
  /** Further phone numbers, after the main one. */
  morePhones: string[];
  /**
   * What each address is, in the same order as the main one and then the further ones: home, work, other,
   * or a word of the user's own. Empty for one without a label.
   */
  emailLabels?: string[];
  /** What each phone number is, the main one first: home, work, mobile, other, or the user's own word. */
  phoneLabels?: string[];
  /** Where the contact's picture is served from. Absent when they have none. */
  photoUrl?: string;
  /** The shared address book it is in. Absent for one of the user's own contacts. */
  bookId?: string;
  /** The address book elsewhere (iCloud, Google…) it is kept in step with. Absent for one kept in Dakiya alone. */
  sourceId?: string;
}

/** An address book elsewhere kept in step with the person's own contacts, both ways. */
export interface ContactSource {
  id: string;
  kind: 'carddav' | 'google' | 'microsoft';
  /** As the person named it: "iCloud". */
  name: string;
  /** The account there: an email address or user name. */
  account: string;
  serverUrl: string;
  /** The address books found there; all of them are kept in step. */
  books: { href: string; name: string }[];
  contacts: number;
  lastSyncAt?: string;
  lastError?: string;
}

/** Address books Dakiya knows how to reach, with where their CardDAV server is. `other` asks for the address. */
export const CONTACT_PROVIDERS = {
  icloud: { label: 'iCloud', url: 'https://contacts.icloud.com', hint: 'Your Apple ID, and an app-specific password from account.apple.com.' },
  yahoo: { label: 'Yahoo', url: 'https://carddav.address.yahoo.com', hint: 'Your Yahoo address, and an app password from Yahoo account security.' },
  mailcow: { label: 'Your mail server (mailcow)', url: '', hint: "The server's address, such as https://mail.example.com/SOGo/dav/, your mailbox and its password." },
  other: { label: 'Another CardDAV server', url: '', hint: 'The address of its CardDAV server or address book, your user name and password.' },
} as const;
export type ContactProvider = keyof typeof CONTACT_PROVIDERS;

/** Every address a contact can be reached at, the main one first. */
export function contactAddresses(contact: Pick<Contact, 'email' | 'moreEmails'>): string[] {
  return [contact.email, ...contact.moreEmails];
}

export type ContactInput = Omit<Contact, 'id' | 'photoUrl' | 'sourceId'> & {
  /** For a new contact: the address book elsewhere it is made in, and kept in step with. */
  sourceId?: string;
  /** For a new contact: in Dakiya only, whatever the default. With neither this, `sourceId` nor `bookId`, the default. */
  local?: boolean;
  /** A new picture as a `data:image/…;base64,` address, or null to remove it. Left out, the picture stays as it is. */
  photo?: string | null;
};

/** The labels offered for addresses and phone numbers; any other short word may be typed too. */
export const CONTACT_LABELS = ['home', 'work', 'mobile', 'other'] as const;

/** A named set of the user's contacts, to write to all at once. */
export interface ContactGroup {
  id: string;
  name: string;
  /** The contacts in it that the user can still see. */
  contactIds: string[];
}

/** A shared address book as one of its users sees it. */
export interface AddressBook {
  id: string;
  name: string;
  /** Whether the user may change the contacts in it, or only see them. */
  access: 'view' | 'edit';
}

/** A shared address book as an administrator sees it: its name and who has it, never the contacts in it. */
export interface OrgAddressBook {
  id: string;
  name: string;
  /** How many contacts it holds. The contacts themselves are not shown to administrators. */
  contacts: number;
  /** The directory keeps it: its people, read-only for everyone. */
  directory: boolean;
  access: { userId: string; email: string; level: 'view' | 'edit' }[];
  groups: { groupId: string; name: string; level: 'view' | 'edit' }[];
}

/** One of the user's calendars. Each event belongs to one, and is drawn in its colour. */
export interface Calendar {
  id: string;
  name: string;
  /** `#rrggbb`. */
  color: string;
  /** It belongs to the organisation and was given to this user, who cannot rename, recolour or delete it. */
  shared: boolean;
  /** Whether the user may change its events, or only see them. */
  access: 'view' | 'edit';
  /** New events, and invitations added from mail, go here unless another calendar is chosen. */
  isDefault: boolean;
  /** Kept in step with a calendar published elsewhere, by its link. Its events cannot be changed here. */
  subscription?: CalendarSubscription;
  /** One of the calendars of an account elsewhere, kept in step both ways. */
  syncedWith?: { sourceId: string; name: string; account: string };
}

/** A calendar account elsewhere whose calendars are kept in step with Dakiya, both ways. */
export interface CalendarSource {
  id: string;
  kind: 'caldav' | 'google' | 'microsoft';
  /** As the person named it: "iCloud". */
  name: string;
  /** The account there: an email address or user name. */
  account: string;
  serverUrl: string;
  /** How many of its calendars are kept, and how many events they hold. */
  calendars: number;
  events: number;
  lastSyncAt?: string;
  lastError?: string;
}

/** Calendar servers Dakiya knows how to reach over CalDAV, with where they are. `other` asks for the address. */
export const CALENDAR_PROVIDERS = {
  icloud: { label: 'iCloud', url: 'https://caldav.icloud.com', hint: 'Your Apple ID, and an app-specific password from account.apple.com.' },
  yahoo: { label: 'Yahoo', url: 'https://caldav.calendar.yahoo.com', hint: 'Your Yahoo address, and an app password from Yahoo account security.' },
  mailcow: { label: 'Your mail server (mailcow)', url: '', hint: "The server's address, such as https://mail.example.com/SOGo/dav/, your mailbox and its password." },
  other: { label: 'Another CalDAV server', url: '', hint: 'The address of its CalDAV server or calendar, your user name and password.' },
} as const;
export type CalendarProvider = keyof typeof CALENDAR_PROVIDERS;

/** Where a calendar from a link comes from, and how its last refresh went. */
export interface CalendarSubscription {
  url: string;
  /** How often it is fetched again. */
  refreshMinutes: number;
  /** ISO 8601, absent until the first fetch. */
  syncedAt?: string;
  error?: string;
}

/** A calendar that belongs to the organisation, as an administrator sees it: its name and who has it, never its events. */
export interface OrgCalendar {
  id: string;
  name: string;
  color: string;
  access: { userId: string; email: string; level: 'view' | 'edit' }[];
  groups: { groupId: string; name: string; level: 'view' | 'edit' }[];
}

/** What someone invited to an event has answered. */
export type AttendeeStatus = 'needs-action' | 'accepted' | 'declined' | 'tentative';

/** Someone invited to an event. */
export interface Attendee {
  email: string;
  name?: string;
  status: AttendeeStatus;
  /** Invited as optional rather than required. */
  optional?: boolean;
}

/** How an event repeats. */
export interface EventRepeat {
  freq: 'daily' | 'weekly' | 'monthly' | 'yearly';
  /** Every how many days, weeks, months or years. */
  interval: number;
  /** ISO 8601. No occurrence starts after this. */
  until?: string;
  /** The event happens this many times in all. */
  count?: number;
  /** Weekly: the days of the week it happens on, 0 for Sunday to 6 for Saturday. Absent: the first date's own day. */
  weekdays?: number[];
  /**
   * Monthly: on its weekday's place in the month instead of on the same date: 1 to 4 for the first to the fourth
   * (the second Tuesday), -1 for the last (the last Friday). The weekday is the first date's own.
   */
  weekOfMonth?: number;
}

/** A day on the calendar, apart from any time zone. `month` counts from 0, as in Date. */
export interface CalendarDay {
  year: number;
  month: number;
  day: number;
}

const DAY_MS = 86_400_000;
const dayIndex = (d: CalendarDay) => Math.round(Date.UTC(d.year, d.month, d.day) / DAY_MS);
const dayAt = (index: number): CalendarDay => {
  const at = new Date(index * DAY_MS);
  return { year: at.getUTCFullYear(), month: at.getUTCMonth(), day: at.getUTCDate() };
};
/** 0 for Sunday to 6 for Saturday. */
export const weekdayOf = (d: CalendarDay): number => new Date(Date.UTC(d.year, d.month, d.day)).getUTCDay();
/** Days counted from Monday, which starts the week for "every other week". */
const fromMonday = (weekday: number) => (weekday + 6) % 7;

/** Which of its month's weekdays a date is: 1 to 4, or -1 when it is the fifth (and so the last). */
export function weekOfMonthOf(d: CalendarDay): number {
  const nth = Math.ceil(d.day / 7);
  return nth >= 5 ? -1 : nth;
}

/** Whether a date is the last of its weekday in its month, so "the last" can be offered for it as well as "the fourth". */
export function isLastWeekdayOfMonth(d: CalendarDay): boolean {
  return d.day + 7 > new Date(Date.UTC(d.year, d.month + 1, 0)).getUTCDate();
}

/** The nth (1 to 4) or last (-1) of a weekday in a month. */
function nthWeekday(year: number, month: number, weekday: number, nth: number): CalendarDay {
  if (nth === -1) {
    const last = new Date(Date.UTC(year, month + 1, 0));
    const back = (last.getUTCDay() - weekday + 7) % 7;
    return dayAt(Math.round(last.getTime() / DAY_MS) - back);
  }
  const first = new Date(Date.UTC(year, month, 1));
  const ahead = (weekday - first.getUTCDay() + 7) % 7;
  return dayAt(Math.round(first.getTime() / DAY_MS) + ahead + (nth - 1) * 7);
}

/** How far a repeat is followed before giving up. */
const MAX_REPEAT_STEPS = 50_000;

/**
 * The days a repeating event happens on, in order, from its first day. A date the calendar does not have
 * (the 31st of a short month, 29 February in most years) is passed over and not counted, as in iCalendar.
 * `notBefore` lets a long-running daily or weekly repeat start close to where it is wanted; it is ignored
 * when the repeat has a count, which must be counted from the start. `until` is left to the caller, who
 * knows the time of day.
 */
export function* repeatDays(first: CalendarDay, repeat: EventRepeat, notBefore?: CalendarDay): Generator<CalendarDay> {
  const step = Math.max(1, repeat.interval);
  const start = dayIndex(first);
  const jump = repeat.count === undefined && notBefore ? Math.max(0, dayIndex(notBefore) - start) : 0;
  let produced = 0;
  const give = function* (d: CalendarDay): Generator<CalendarDay> {
    produced += 1;
    yield d;
  };
  const done = () => repeat.count !== undefined && produced >= repeat.count;

  if (repeat.freq === 'daily') {
    for (let n = Math.max(0, Math.floor(jump / step) - 1); n < MAX_REPEAT_STEPS && !done(); n += 1) yield* give(dayAt(start + n * step));
    return;
  }

  if (repeat.freq === 'weekly') {
    const days = [...new Set(repeat.weekdays?.length ? repeat.weekdays : [weekdayOf(first)])].filter((w) => w >= 0 && w <= 6).sort((a, b) => fromMonday(a) - fromMonday(b));
    const weekStart = start - fromMonday(weekdayOf(first));
    for (let k = Math.max(0, Math.floor(jump / (7 * step)) - 1); k < MAX_REPEAT_STEPS && !done(); k += 1) {
      for (const weekday of days) {
        const index = weekStart + k * 7 * step + fromMonday(weekday);
        if (index < start) continue;
        yield* give(dayAt(index));
        if (done()) return;
      }
    }
    return;
  }

  // Monthly and yearly: by months, from the first date's month.
  const months = repeat.freq === 'yearly' ? 12 * step : step;
  const byWeekday = repeat.freq === 'monthly' && repeat.weekOfMonth !== undefined;
  const weekday = weekdayOf(first);
  for (let n = 0; n < MAX_REPEAT_STEPS / 10 && !done(); n += 1) {
    const anchor = new Date(Date.UTC(first.year, first.month + n * months, 1));
    let date: CalendarDay;
    if (byWeekday) {
      date = nthWeekday(anchor.getUTCFullYear(), anchor.getUTCMonth(), weekday, repeat.weekOfMonth!);
    } else {
      const exact = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), first.day));
      if (exact.getUTCDate() !== first.day) continue;
      date = { year: exact.getUTCFullYear(), month: exact.getUTCMonth(), day: first.day };
    }
    if (dayIndex(date) < start) continue;
    yield* give(date);
  }
}

const RRULE_DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/**
 * A repeat as an iCalendar RRULE value, without the "RRULE:" name: FREQ=WEEKLY;BYDAY=MO,WE,FR and so on.
 * `untilText` is the end already written as iCalendar wants it (a date for all-day events, else a UTC time).
 */
export function repeatToRrule(repeat: EventRepeat, first: CalendarDay, untilText?: string): string {
  const parts = [`FREQ=${repeat.freq.toUpperCase()}`];
  if (repeat.interval > 1) parts.push(`INTERVAL=${repeat.interval}`);
  if (repeat.freq === 'weekly' && repeat.weekdays?.length) parts.push(`BYDAY=${repeat.weekdays.map((d) => RRULE_DAYS[d]).join(',')}`);
  if (repeat.freq === 'monthly' && repeat.weekOfMonth !== undefined) parts.push(`BYDAY=${repeat.weekOfMonth}${RRULE_DAYS[weekdayOf(first)]}`);
  if (untilText) parts.push(`UNTIL=${untilText}`);
  else if (repeat.count) parts.push(`COUNT=${repeat.count}`);
  return parts.join(';');
}

/**
 * The repeat an iCalendar rule describes, from its parts as an iCalendar library splits them (BYDAY as
 * ['MO', '2TU', '-1FR'], and so on). `exact` is false when the rule says more than Dakiya can keep, and a
 * simpler pattern was made of it.
 */
export function repeatFromRule(rule: { freq: string; interval?: number; count?: number; until?: string; byDay?: string[]; other?: string[] }, first: CalendarDay): { repeat: EventRepeat; exact: boolean } | undefined {
  const freqs: Record<string, EventRepeat['freq']> = { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly' };
  const freq = freqs[rule.freq.toUpperCase()];
  if (!freq) return undefined;
  const repeat: EventRepeat = {
    freq,
    interval: Math.min(Math.max(rule.interval ?? 1, 1), 99),
    ...(rule.until ? { until: rule.until } : {}),
    ...(rule.count ? { count: Math.min(rule.count, 999) } : {}),
  };
  let exact = (rule.other ?? []).length === 0;
  const byDay = (rule.byDay ?? []).map((d) => /^([+-]?\d)?([A-Z]{2})$/i.exec(d.trim())).filter((m): m is RegExpExecArray => m !== null);
  if (byDay.length > 0) {
    if (freq === 'weekly' && byDay.every((m) => !m[1])) {
      repeat.weekdays = byDay.map((m) => RRULE_DAYS.indexOf(m[2]!.toUpperCase())).filter((d) => d >= 0);
    } else if (freq === 'monthly' && byDay.length === 1 && byDay[0]![1] && RRULE_DAYS.indexOf(byDay[0]![2]!.toUpperCase()) === weekdayOf(first)) {
      const nth = Number(byDay[0]![1]);
      if (nth === -1 || (nth >= 1 && nth <= 4)) repeat.weekOfMonth = nth;
      else exact = false;
    } else {
      exact = false;
    }
  }
  return { repeat, exact };
}


/**
 * An entry in the calendar. For an all-day event, `start` and `end` are midnights in UTC and `end` is the
 * day after the last day. A repeating event is stored once: `start` and `end` describe its first occurrence.
 */
/** A file attached to an event. One with `url` is a link to the file elsewhere rather than a copy. */
export interface EventAttachment {
  id: string;
  name: string;
  contentType: string;
  /** Bytes; 0 when the calendar did not say. */
  size: number;
  url?: string;
}

/** The largest file that can be attached to an event. */
export const MAX_EVENT_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export interface CalendarEvent {
  id: string;
  calendarId: string;
  title: string;
  /** ISO 8601. */
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  notes: string;
  repeat?: EventRepeat;
  /**
   * Remind this many minutes before the event starts; for an all-day event, before the start of its day,
   * so a negative number is a time on the day itself (-540 is 9:00 that morning). Absent for no reminder.
   */
  reminderMinutes?: number;
  /** Starts of the occurrences of a repeating event that were removed one by one. */
  skipped?: string[];
  /** Single dates of a repeating event that were changed by themselves: moved, retitled, given another place or notes. */
  overrides?: EventOverride[];
  /** Set when the event came from an invitation or an imported calendar. */
  uid?: string;
  /** The people invited, with what each has answered. Empty for an event that is the user's alone. */
  attendees?: Attendee[];
  /** Who organises it, when that is someone else: the event came from their invitation and is theirs to change. */
  organizer?: string;
  /** For someone else's event: what the user answered. */
  myStatus?: AttendeeStatus;
  /** The sending address invitations go out from, for an event the user organises. */
  identityId?: string;
  /** Files attached to it. */
  attachments?: EventAttachment[];
}

/** One date of a repeating event, changed by itself. `original` is when it would have started; the rest replace the event's own. */
export interface EventOverride {
  original: string;
  start: string;
  end: string;
  title?: string;
  location?: string;
  notes?: string;
}

export type CalendarEventInput = Omit<CalendarEvent, 'id' | 'calendarId' | 'skipped' | 'overrides' | 'attendees' | 'organizer' | 'myStatus'> & {
  /** The people to invite. Each is sent the invitation, and told of changes and of its cancelling. */
  attendees?: { email: string; name?: string }[];
  /** Left out, the event goes in the user's first calendar. */
  calendarId?: string;
};

/** What importing a calendar file did. */
export interface CalendarImportResult {
  added: number;
  /** Events already in the calendar, brought up to date. */
  updated: number;
  /** Events whose repeat pattern Dakiya cannot express, imported with a simpler one. */
  simplified: number;
}

/** An event someone sent with a message, as a calendar file. */
export interface Invitation {
  uid: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  organizer?: string;
  /** What the message is doing with the event: REQUEST invites or updates, REPLY carries someone's answer, CANCEL calls it off. */
  method: string;
  attendees: Attendee[];
  /** Which version of the event this is; a higher number replaces a lower. */
  sequence: number;
  /** What this user has already answered, if they have. */
  myResponse?: AttendeeStatus;
  /** The event repeats. Only its first occurrence is described here. */
  recurring: boolean;
  /** Set when the message is about one date of a repeating event, not all of it: which one. */
  recurrenceId?: string;
  /** The sender is calling the event off. */
  cancelled: boolean;
}

/** Copying one account's mail into another. */
export interface MailImport {
  id: string;
  /** The account copied from; absent when the mail came from a file. */
  fromAccountId?: string;
  /** The file the mail came from, for an import from a file. */
  file?: { name: string; kind: 'mbox' | 'eml' | 'pst' };
  toAccountId: string;
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';
  /** Messages found in the account or file being copied from. */
  total: number;
  copied: number;
  /** Already copied by an earlier run, or the same message seen in a second folder. */
  skipped: number;
  failed: number;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export type SenderListKind = 'blocked' | 'safe';

/**
 * A blocked or safe sender: one address, or a whole domain written "@example.com".
 * New inbox mail from a blocked sender goes to Spam; mail from a safe sender that
 * the mail server put in Spam is brought back to the inbox.
 */
export interface SenderEntry {
  kind: SenderListKind;
  value: string;
  /** Blocked only: their mail goes to Trash instead of Spam, from the inbox and from Spam alike. Set when blocking from Spam. */
  trash?: boolean;
}

/** A message written once and reused. */
export interface Template {
  id: string;
  name: string;
  /** Used for a new message's subject when it has none yet. May be empty. */
  subject: string;
  text: string;
  html: string;
}

export type TemplateInput = Omit<Template, 'id'>;

/** Someone the user has corresponded with, offered while a recipient is being typed. */
export interface RecipientSuggestion {
  /** For a group, every member's address, separated by commas: choosing it writes them all. */
  address: string;
  name?: string;
  /** Set for a contact group: how many people are in it. */
  group?: number;
  /** Pictures of the person to try in turn, as the message list would show them: contact photo, domain picture, logos. */
  pictures?: string[];
}

export interface SendRequest {
  identityId: string;
  /** A reply in a team conversation: when the writer last looked at it (TeamInfo.asOf). Anything newer stops it. */
  seen?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  /** The formatted version of the message. `text` is sent alongside it for readers without HTML. */
  html?: string;
  /** Marks the message as important for whoever receives it. */
  important?: boolean;
  /** The message being answered, so the reply joins its conversation. */
  inReplyTo?: string;
  /** The saved draft this message was written in. Its attachments are sent, and it is removed afterwards. */
  draftId?: string;
  /** Remind the writer this many days after sending if nobody has answered by then. */
  followUpDays?: number;
  /** Asks the recipients' mail apps to say when the message is opened (a read receipt). They may decline. */
  readReceipt?: boolean;
  /** Asks the mail servers on the way to report when the message is delivered, where they support it. */
  deliveryReceipt?: boolean;
  /**
   * Kept on Dakiya instead of sent: recipients get a link to read it there, which stops working after the days
   * given, and asks for the password when there is one. Needs `PUBLIC_URL`, and cannot carry attachments.
   */
  protect?: { days: number; password?: string };
  /** Signed and/or encrypted with S/MIME; absent, as the sending address is set to. */
  smime?: { sign: boolean; encrypt: boolean };
  /**
   * Signed in this browser, with a key kept here only: which content the server gave to be signed (SmimeSignHere),
   * and the detached signature made over it.
   */
  smimeSigned?: SmimeSigned;
}

/**
 * Content signed in the browser with a key kept there: its SHA-256 (hex), by which the server finds the content it
 * gave, and the detached signature (CMS, DER) in base64.
 */
export interface SmimeSigned {
  digest: string;
  signature: string;
}

/**
 * The reply (409, error `smime_sign_here`) to sending or holding back a message to be signed with a key kept in a
 * browser: the content to sign, in base64. Sent again with `smimeSigned`, it goes.
 */
export interface SmimeSignHere {
  error: 'smime_sign_here';
  message: string;
  template?: string;
  vars?: Record<string, string>;
  entity: string;
  /** The sending address, whose key signs it. */
  address: string;
}

/** A file kept on Dakiya and sent as a link, for files too large to attach. */
export interface SharedFile {
  id: string;
  filename: string;
  size: number;
  /** Where anyone with the link downloads it. */
  url: string;
  createdAt: string;
  /** ISO 8601. The link stops working and the file is deleted then. */
  expiresAt: string;
  downloads: number;
}

/** A message sent as a link to read it on Dakiya, as its writer sees it. */
export interface ProtectedMessage {
  id: string;
  subject: string;
  /** Who it went to, as written. */
  to: string;
  createdAt: string;
  expiresAt: string;
  hasPassword: boolean;
  /** How many times it was opened. */
  opened: number;
}

/** Whether files can be sent as links and messages protected on this server, and the limits. */
export interface LinkSettings {
  /** Off when the server has nowhere to keep files, or does not know its own address. */
  files: boolean;
  /** Off when the server does not know its own address. */
  protect: boolean;
  /** The largest file that may be sent as a link, in bytes. */
  maxFileBytes: number;
}

/** The AI services Dakiya can ask for help with writing and reading mail. */
/** ChatGPT, Claude, Gemini, or Ollama: models run on a server of the organisation's own. */
export type AiProvider = 'anthropic' | 'openai' | 'gemini' | 'ollama';

/** How AI help is set up on this server. The API key itself is never sent back, only whether one is set and its last characters. */
export interface AiSettings {
  /** Null when AI help is off. */
  provider: AiProvider | null;
  model: string;
  keySet: boolean;
  /** The last four characters of the key, to tell which one is in use. */
  keyHint?: string;
  /** How many requests each person may make a day. */
  dailyLimit: number;
  /** Each service set up, whether or not it is the one answering. `provider` above is the one that answers. */
  services: Partial<Record<AiProvider, { model: string; keySet: boolean; keyHint?: string; /** Ollama's: the server's address. */ url?: string }>>;
}

/** Whether AI help can be used now, for the signed-in user. */
export interface AiStatus {
  available: boolean;
  provider?: AiProvider;
  /** Requests left today. */
  remaining?: number;
}

/** An answer to a question about the reader's mail, from the messages it was found in. */
export interface AiAnswer {
  answer: string;
  /** The messages given to the service to answer from, numbered as the answer cites them: [1] is the first. */
  sources: { id: string; subject: string; from: string; receivedAt: string }[];
}

/** Where AI help suggests a message be filed, of the folders its account has. */
export interface AiSortSuggestion {
  emailId: string;
  /** The folder to move it to; absent to leave it where it is. */
  mailboxId?: string;
  /** The reader's tags that fit it, by keyword; absent when none do (or they have no tags). */
  tags?: string[];
  /** In a few words, why. */
  reason: string;
}

/** A message put into another language by AI help. */
export interface AiTranslation {
  /** The language it was written in, by its English name ("French"), as the service judged it. */
  from: string;
  /** True when it is already in the language asked for: nothing else comes back. */
  same?: boolean;
  subject?: string;
  text?: string;
}

/** A teammate: someone who has a mailbox of the organisation's. */
export interface TeamPerson {
  id: string;
  email: string;
}

/** A conversation in a mailbox of the organisation's, as its team shares it. */
export interface TeamInfo {
  conversationId: string;
  /**
   * When this was read, by the server's clock: a reply sent with it as `seen` is stopped if anything came into the
   * conversation since (see TeamChange).
   */
  asOf: string;
}

/** Something that came into a team conversation after the writer of a reply last looked. */
export interface TeamChange {
  /** message: someone outside wrote; reply: the mailbox answered (a teammate, or another mail app). */
  kind: 'message' | 'reply';
  at: string;
  /** The sender's name or address, or the teammate's address. */
  who: string;
  /** The message, to show it. */
  emailId?: string;
}

/** Someone else with a team conversation open: looking at it, or writing a reply to it. */
export interface TeamPresence {
  id: string;
  email: string;
  state: 'viewing' | 'replying';
}

/**
 * A reply a teammate is writing in a team conversation, as far as they have saved it: shown to everyone who has the
 * mailbox, and taken over (POST /api/drafts/:id/take-over) by someone who may send from it, who then writes it on.
 */
export interface TeamDraft {
  id: string;
  /** Who is writing it. */
  by: TeamPerson;
  to: string;
  cc: string;
  subject: string;
  /** Its text, as last saved. */
  text: string;
  attachments: { filename: string; size: number }[];
  updatedAt: string;
  /** Set to be sent (sent later, or held back for undo): it cannot be taken over until that is cancelled. */
  scheduled?: boolean;
  /** Whether the one asking may take it over: they may send from the mailbox, and it is not set to be sent. */
  mayTakeOver: boolean;
}

/** Who else is in a team conversation, replying first, and the replies they are writing to it. */
export interface PresenceResponse {
  conversationId: string;
  people: TeamPresence[];
  /** Replies others are writing, newest first. Your own are not among them. */
  drafts?: TeamDraft[];
}

/** A reply stopped because its conversation changed since the writer looked; sent again with `seen: asOf`, it goes. */
export interface CollisionError {
  error: 'conversation_changed';
  message: string;
  changes: TeamChange[];
  asOf: string;
}

/** Ways of rewriting a draft. */
export const AI_REWRITES = ['shorter', 'longer', 'formal', 'friendly', 'proofread'] as const;
export type AiRewrite = (typeof AI_REWRITES)[number];

/** A password for one app that signs in with a password alone, such as a phone's calendar or contacts. */
export interface AppPassword {
  id: string;
  /** What it is for, as the user named it: "iPhone calendar". */
  name: string;
  createdAt: string;
  lastUsedAt?: string;
}

/** What an AI agent may do with someone's mail through Dakiya's MCP server. Reading is always included. */
export const AGENT_SCOPES = ['read', 'draft', 'send', 'organize'] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

/** A key an AI agent uses to work with someone's mail, over MCP, within the limits it was given. */
/** An agent key as an administrator sees it: whose it is, too. */
export interface ManagedAgentToken extends AgentToken {
  userId: string;
  userEmail: string;
}

export interface AgentToken {
  id: string;
  /** What it is for, as its owner named it: "Claude on my laptop". */
  name: string;
  scopes: AgentScope[];
  /** The only accounts it can reach; absent for all of them. */
  accountIds?: string[];
  createdAt: string;
  lastUsedAt?: string;
  /** ISO 8601; absent when it does not expire. */
  expiresAt?: string;
}

/** The mailcow server Dakiya is connected to, as an administrator sees it. The API key itself is never sent back. */
export interface MailcowSettings {
  /** Null when Dakiya is not connected to mailcow. */
  url: string | null;
  keySet: boolean;
  keyHint?: string;
}

/** A message mailcow holds in its quarantine, for one of the reader's mailboxes. */
export interface MailcowQuarantineItem {
  id: string;
  /** The reader's account it was for. */
  accountId: string;
  subject: string;
  sender: string;
  recipient: string;
  /** How spam-like mailcow's filter found it. */
  score?: number;
  /** It carried a virus. */
  virus: boolean;
  at: string;
}

/** A temporary address mailcow delivers to a mailbox until it expires. */
export interface MailcowAlias {
  address: string;
  description?: string;
  expiresAt: string;
}

/** A passkey someone can sign in with. */
export interface Passkey {
  /** The credential's id, as the device knows it. */
  id: string;
  /** The name given when it was added, such as "Laptop" or "Phone". */
  name: string;
  createdAt: string;
  lastUsedAt?: string;
}

/** A search a person kept, to run again from the sidebar. */
export interface SavedSearch {
  id: string;
  name: string;
  /** The search text, operators and all, as typed in the search box. */
  query: string;
}

/** A sent message that has had no answer in the time its writer chose, waiting for them to follow it up. */
export interface FollowUp {
  id: string;
  subject: string;
  /** Who it was sent to, as typed. */
  to: string;
  accountId: string;
  /** ISO 8601. */
  sentAt: string;
  /** The sent message in Sent, to open it; absent until its folder has been read. */
  emailId?: string;
}

/** Which list of mail to show: a role across all accounts, starred mail, or one mailbox. */
export type EmailView = MailboxRole | 'starred' | 'snoozed' | 'mailbox' | 'attachments' | 'vip' | 'later' | 'mentions' | 'tag';

/** Hides messages from their lists until a time, or with `until: null` brings them back now. */
export interface SnoozeRequest {
  ids: string[];
  /** ISO 8601, in the future. */
  until: string | null;
}

export interface EmailListResponse {
  emails: EmailSummary[];
  /** Pass as `before` to load the next page; absent on the last page. */
  nextBefore?: string;
  /** On the last page of a folder: the mail server holds older messages that have not been loaded yet. */
  olderOnServer?: boolean;
  /** A search sorted best match first, as asked: the best matches, as one page. Absent when sorted by date. */
  ranked?: boolean;
}

/** What came of asking the mail servers for older messages of a folder. */
export interface LoadOlderResponse {
  /** How many messages were added. */
  loaded: number;
  /** Whether still older ones remain on the mail server. */
  more: boolean;
}

/** What the mail servers themselves found for a search, whole messages included. */
export interface ServerSearchResponse {
  emails: EmailSummary[];
  /** How many folders were searched. */
  folders: number;
  /** Accounts whose mail server could not be searched, with the reason. */
  problems: { address: string; reason: string }[];
}

/** Pushed to the browser over the event stream. */
export type ServerEvent =
  /** An account finished syncing; its lists and counts may have changed. */
  | { type: 'synced'; accountId: string }
  /** A draft was saved or removed, possibly on another device. */
  | { type: 'drafts' }
  /** Unread mail has just arrived in an inbox and stayed there. `quiet` during the person's quiet hours: nothing should make a sound. */
  | { type: 'new_mail'; accountId: string; /** `from` is empty when the message has no sender. */ messages: { id: string; from: string; subject: string; /** It mentions the reader with @. */ mentionsMe?: boolean }[]; /** A link to the sender's picture when it is all from one sender. */ icon?: string; quiet?: boolean }
  /** A message scheduled to be sent later could not be sent; it is back among the drafts. */
  | { type: 'send_failed'; subject: string; reason: string; /** Held back because its conversation changed, not refused. */ held?: boolean }
  /** Snoozed messages are due and back in their lists. */
  | { type: 'snooze_over'; messages: { id: string; from: string; subject: string }[] }
  /** Sent messages have had no answer in the time their writer chose. */
  | { type: 'follow_ups'; subjects: string[] }
  /** A calendar or address book kept in step elsewhere brought changes in. */
  | { type: 'calendar' }
  | { type: 'contacts' }
  /** The team merged or separated conversations in a mailbox of the organisation's. */
  | { type: 'team'; accountId: string }
  | { type: 'presence'; accountId: string; conversationId: string };

export interface DraftAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
}

/** Largest total size of the files attached to one message. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** An unsent message, saved on the server as it is written. */
export interface Draft {
  /** Chosen by the client when the message is started. */
  id: string;
  identityId?: string;
  /** Recipient lines exactly as typed. */
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  /** The message as plain text. Always present; it is what recipients without HTML see. */
  text: string;
  /** The message with its formatting, as written in the editor. */
  html?: string;
  /** The message will be sent marked as important. */
  important?: boolean;
  /** Id of the message being answered. */
  inReplyTo?: string;
  /** Remind the writer this many days after sending if nobody has answered by then. */
  followUpDays?: number;
  /** The message asks for a read receipt, and for delivery reports. */
  readReceipt?: boolean;
  deliveryReceipt?: boolean;
  /** Signing and encrypting with S/MIME chosen for this message; absent, as its sending address is set to. */
  smime?: { sign: boolean; encrypt: boolean };
  attachments: DraftAttachment[];
  /** When the message is scheduled to be sent, ISO 8601. A scheduled draft cannot be edited until the send is cancelled. */
  sendAt?: string;
  /** Why a scheduled send did not happen. */
  sendError?: string;
  /** ISO 8601. */
  updatedAt: string;
}

export type DraftInput = Omit<Draft, 'id' | 'updatedAt' | 'attachments' | 'sendAt' | 'sendError'>;

const RECIPIENT = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/** Splits a typed recipient line. Returns the addresses, or the first entry that is not one. */
export function parseRecipients(input: string): { addresses: string[] } | { invalid: string } {
  const addresses: string[] = [];
  for (const part of input.split(/[,;\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // Accept "Name <a@b.c>" as pasted from another mail client.
    const address = (/<([^<>]+)>\s*$/.exec(trimmed)?.[1] ?? trimmed).trim();
    if (!RECIPIENT.test(address)) return { invalid: trimmed };
    addresses.push(address);
  }
  return { addresses };
}

export interface HealthResponse {
  status: 'ok';
  /** The web app this server sends now, by its script's address; an open page running another is out of date. */
  build?: string;
}

export interface ApiError {
  error: string;
  /** In English, filled in: what older apps show. */
  message: string;
  /** With `vars`: the message with `{name}` where each goes, the key to translate it by before filling it in. */
  template?: string;
  vars?: Record<string, string>;
  /** A mail server refused the password itself, rather than not being reached: the apps then mention app passwords. */
  passwordRefused?: boolean;
}

/** Colours offered for folders. */
export const FOLDER_COLORS = [
  '#e5604d', '#e8894a', '#d9a938', '#a8b545', '#58b368', '#3fb7a0', '#4bb4d1', '#6fb1ff',
  '#6f8df7', '#8f8df5', '#b07fe8', '#d58fd0', '#e57fa3', '#b98a6a', '#8c98a8', '#c9ccd2',
] as const;

/** Marker colours offered for an account. The first ones, far apart, go to new accounts in turn. */
export const ACCOUNT_COLORS = [
  '#8f8df5', '#e8894a', '#d58fd0', '#3fb7a0', '#6fb1ff', '#e5604d', '#d9a938', '#58b368',
  '#4bb4d1', '#b07fe8', '#e57fa3', '#a8b545', '#6f8df7', '#b98a6a', '#8c98a8', '#c9ccd2',
] as const;

/** Runs of marks, such as "________" or "-----", that newsletters draw lines with. */
const DRAWN_LINES = /[_=*~#-]{3,}/g;

/** A message preview with drawn lines taken out, or "" when nothing but lines was left. */
export function cleanPreview(text: string): string {
  return text.replace(DRAWN_LINES, ' ').replace(/\s+/g, ' ').trim().replace(/^[|.: ]+/, '').trim();
}


/** Where a sender's picture can come from; see the gateway's mail/sender-sources.ts. */
export type SenderPictureSource = 'contact' | 'domain' | 'bimi' | 'website' | 'simpleicons' | 'brandfetch' | 'gravatar';

/** A picture set for every sender at a domain. */
export interface DomainPicture {
  domain: string;
  url: string;
}

/** What S/MIME a message carried, once opened: encrypted to the reader, signed, and whether the signature holds. */
export interface SmimeStatus {
  encrypted: boolean;
  /**
   * valid: whole and from a trusted authority; untrusted: whole, but its certificate is not from one; invalid: changed
   * or broken; revoked: from a trusted authority that has since revoked the certificate (its key lost or stolen, say).
   */
  signed?: { status: 'valid' | 'untrusted' | 'invalid' | 'revoked'; signer?: string; matchesSender: boolean };
  /**
   * not_for_you: encrypted, and none of the reader's certificates opens it. in_browser: encrypted, and not opened by
   * the server, which holds none of the reader's keys that are kept in a browser: one may open it there.
   */
  problem?: 'not_for_you' | 'in_browser';
}

/** A person's own S/MIME certificate, kept with its key. */
export interface SmimeCertificate {
  id: string;
  emails: string[];
  subject: string;
  notAfter: string;
  fingerprint: string;
  /** Its authority has revoked it: it no longer signs. */
  revoked?: boolean;
  /** Its key is kept in a browser only, never on the server: mail to it is opened, and mail from it signed, there. */
  inBrowser?: boolean;
}

/** One's S/MIME certificates, others' certificates known, and how each of one's addresses sends by default. */
/** How an administrator wants mail signed: not at all by rule, whenever the sender has a certificate, or always. */
export type SmimeSignPolicy = 'off' | 'available' | 'required';

/** A root certificate an administrator added, trusted for signatures besides the ones this machine trusts. */
export interface SmimeRoot {
  fingerprint: string;
  subject: string;
  notAfter: string;
}

/** Administration › S/MIME: the policy, the extra authorities, and who has a certificate until when. */
export interface SmimeAdminOverview {
  policy: SmimeSignPolicy;
  roots: SmimeRoot[];
  certificates: { id: string; userId: string; userEmail: string; emails: string[]; subject: string; notAfter: string; revoked?: boolean; inBrowser?: boolean }[];
}

export interface SmimeOverview {
  certificates: SmimeCertificate[];
  contacts: { email: string; notAfter: string; revoked?: boolean }[];
  identities: { id: string; address: string; sign: boolean; encrypt: boolean }[];
  /** What an administrator set: with 'available' or 'required', every address with a certificate signs. */
  policy: SmimeSignPolicy;
}

/** One backup of the server, and how it went; `ok` is null while it is being made. */
export interface BackupRun {
  id: string;
  /** At its time every night, asked for on the page, before a new version of Dakiya, or by a command on the server. */
  kind: 'nightly' | 'asked' | 'upgrade' | 'manual';
  startedAt: string;
  finishedAt: string | null;
  ok: boolean | null;
  bytes: number | null;
  /** What went wrong, as the program said it. */
  error: string | null;
}

/** A second copy, away from the server: fetched by another machine, or sent to S3 storage or over SSH. */
export interface BackupCopy {
  kind: 'fetched' | 's3' | 'sftp';
  place: string | null;
  /** When it last worked. */
  at: string | null;
  ok: boolean;
  error: string | null;
}

/** Administration › Backups. */
export interface BackupOverview {
  /** Whether this installation makes backups by itself; one run from the source tree does not. */
  managed: boolean;
  /** When, as "03:15", in `timeZone`. */
  time: string;
  timeZone: string;
  keepDays: number;
  next: string;
  running: boolean;
  state: 'ok' | 'failed' | 'overdue' | 'none';
  lastGood: BackupRun | null;
  /** How many are on the server. */
  kept: number | null;
  /** The latest first. */
  runs: BackupRun[];
  copies: BackupCopy[];
}
