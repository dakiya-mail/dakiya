import { allows, type PermissionArea, type PermissionLevel, type Permissions } from '@dakiya/shared';
import { say } from './said.js';

export interface Requirement {
  area: PermissionArea;
  level: PermissionLevel;
}

/**
 * What a signed-in user's role must allow for each route. Listed in one place
 * so nothing is protected by accident or left open by oversight: a route that
 * matches no line here needs only a sign-in, and the test suite checks that
 * every route was looked at.
 *
 * The first line that matches wins. `read` is the level for GET; `write` for everything else.
 */
const RULES: { path: RegExp; /** When set, the line is for this method only. */ method?: string; area: PermissionArea; read?: PermissionLevel; write?: PermissionLevel }[] = [
  // Administration.
  // Changing who someone signs in as is granted separately from the rest of managing users.
  { path: /^\/api\/admin\/users\/:id\/email$/, area: 'user_email' },
  { path: /^\/api\/admin\/users/, area: 'users' },
  // Agent keys reach a person's mail: seeing and making them for others goes with managing users.
  { path: /^\/api\/admin\/agents/, area: 'users' },
  { path: /^\/api\/admin\/calendars/, area: 'org_calendars' },
  { path: /^\/api\/admin\/groups/, area: 'groups' },
  { path: /^\/api\/admin\/address-books/, area: 'org_contacts' },
  { path: /^\/api\/admin\/mailboxes/, area: 'mailboxes' },
  { path: /^\/api\/admin\/audit/, area: 'audit' },
  // Who has an S/MIME certificate goes with seeing users; the policy and the trusted authorities with roles.
  { path: /^\/api\/admin\/smime$/, method: 'GET', area: 'users', read: 'view' },
  { path: /^\/api\/admin\/smime\/certificates/, area: 'users' },
  { path: /^\/api\/admin\/smime/, area: 'roles' },
  { path: /^\/api\/admin\/(roles|settings)/, area: 'roles' },

  // Connecting accounts and changing how mail is sent from them.
  { path: /^\/api\/accounts\/:id\/sync$/, area: 'mail', write: 'view' },
  // Yahoo sends the browser back here to finish adding a mailbox: a change, though it comes as a GET.
  { path: /^\/api\/accounts\/yahoo\/callback$/, area: 'accounts', read: 'edit' },
  // And Google, through the address shared with contacts and calendars, here (from the phone app, finished there).
  { path: /^\/api\/accounts\/google\/return$/, area: 'accounts', read: 'edit' },
  // Taking an account away is allowed apart from adding one.
  { path: /^\/api\/accounts\/:id$/, method: 'DELETE', area: 'accounts_remove' },
  { path: /^\/api\/accounts/, area: 'accounts', read: 'view' },
  { path: /^\/api\/identities/, area: 'accounts', read: 'view' },

  // Emptying a folder throws its mail away, which is deleting.
  { path: /^\/api\/mailboxes\/:id\/empty$/, area: 'mail_delete' },
  // Folders: seeing them comes with reading mail.
  { path: /^\/api\/mailboxes/, area: 'folders', read: 'view' },

  // Mail itself.
  // Fetching more of what is already theirs to read changes nothing on the mail server.
  { path: /^\/api\/emails\/(older|search-server)$/, area: 'mail', write: 'view' },
  // What a reader keeps for themselves (muting, notes, names and merges of conversations) changes nothing on the mail server.
  { path: /^\/api\/emails\/(:id\/(mute|note|thread-name|merge|follow)|merge|later)$/, area: 'mail', write: 'view' },
  { path: /^\/api\/vips$/, area: 'mail', write: 'view' },
  // Saying one has a team conversation open, or is replying to it.
  { path: /^\/api\/emails\/:id\/presence$/, area: 'mail', read: 'view', write: 'view' },
  // Sending is allowed apart from the rest of writing mail: drafts, yes; sending them, only with this.
  { path: /^\/api\/send$/, area: 'mail_send' },
  { path: /^\/api\/drafts\/:id\/schedule$/, method: 'POST', area: 'mail_send' },
  { path: /^\/api\/emails\/:id\/receipt$/, area: 'mail_send' },
  { path: /^\/api\/links/, method: 'POST', area: 'mail_send' },
  // A move to Trash is checked where it is made, as the folder is in the request; see mailDeleteAllowed.
  { path: /^\/api\/(emails|drafts|send|recipients)/, area: 'mail' },
  // Files sent as links and protected messages are part of writing mail.
  { path: /^\/api\/links/, area: 'mail' },
  // Putting away one's own reminder changes nothing on the mail server.
  { path: /^\/api\/follow-ups/, area: 'mail', write: 'view' },
  // A saved search is the person's own shortcut, not a change to any mail.
  { path: /^\/api\/saved-searches/, area: 'mail', write: 'view' },
  // Tags are each person's own, but they are there to change mail, and deleting one takes it off the mail it is on.
  { path: /^\/api\/tags/, area: 'mail', read: 'view' },
  // Pictures in mail, fetched for whoever may read it.
  { path: /^\/api\/image-proxy$/, area: 'mail', read: 'view' },

  // mailcow: temporary addresses belong to a mailbox, set by whoever manages it; its quarantine is mail like any other.
  { path: /^\/api\/mailcow\/aliases/, area: 'accounts', read: 'view' },
  { path: /^\/api\/mailcow/, area: 'mail' },
  // Senders' pictures: shown with the mail, and one's own choices of where they come from.
  { path: /^\/api\/senders\/(logo|icon)\//, area: 'mail', read: 'view' },
  { path: /^\/api\/sender-pictures/, area: 'mail', read: 'view', write: 'view' },
  // S/MIME certificates: one's own keys and others' certificates, and how one's addresses send.
  { path: /^\/api\/smime/, area: 'smime', read: 'edit', write: 'edit' },
  { path: /^\/api\/(rules|auto-replies|senders)/, area: 'rules' },
  { path: /^\/api\/templates/, area: 'templates' },
  // Exporting hands over the whole address book, so it is allowed by itself.
  { path: /^\/api\/contacts\/export$/, area: 'contacts_export', read: 'view' },
  { path: /^\/api\/contacts/, area: 'contacts' },
  // The address books kept in step, listed for whoever sees contacts; connecting, syncing and disconnecting them is allowed apart.
  { path: /^\/api\/contact-sources$/, method: 'GET', area: 'contacts', read: 'view' },
  { path: /^\/api\/contact-sources/, area: 'contact_accounts', read: 'edit' },
  { path: /^\/api\/contact-groups/, area: 'contacts' },
  // Likewise calendars kept in step elsewhere, and calendars kept from a link.
  { path: /^\/api\/calendar-sources$/, method: 'GET', area: 'calendar', read: 'view' },
  { path: /^\/api\/calendar-sources/, area: 'calendar_accounts', read: 'edit' },
  { path: /^\/api\/calendar\/(subscriptions|calendars\/:id\/refresh)$/, area: 'calendar_accounts' },
  { path: /^\/api\/calendar/, area: 'calendar' },
  { path: /^\/api\/imports/, area: 'import', read: 'edit' },
  // Help with reading and writing mail, from the service an administrator chose.
  { path: /^\/api\/ai(\/|$)/, area: 'mail', read: 'view', write: 'view' },
];

/** Routes any signed-in user may call whatever their role. */
// Google's sign-in comes back to one address for contacts and calendars alike; which it was for is checked there.
const OPEN = [/^\/api\/auth\//, /^\/api\/app-return\/finish$/, /^\/api\/events$/, /^\/api\/push/, /^\/api\/health$/, /^\/api\/contact-sources\/google\/callback$/];

/**
 * The permission a route needs, or undefined when signing in is enough.
 * `route` is the route's pattern (with `:id` placeholders), not the address requested.
 */
export function requirementFor(method: string, route: string): Requirement | undefined {
  if (OPEN.some((path) => path.test(route))) return undefined;
  const rule = RULES.find((r) => r.path.test(route) && (!r.method || r.method === method));
  if (!rule) return undefined;
  const reading = method === 'GET' || method === 'HEAD';
  return { area: rule.area, level: reading ? (rule.read ?? 'view') : (rule.write ?? 'edit') };
}

/** True when a route was considered when the list above was written. Used by the tests. */
export function isClassified(route: string): boolean {
  return OPEN.some((path) => path.test(route)) || RULES.some((r) => r.path.test(route));
}

/**
 * Whether a move may go ahead, given where it goes: into Trash (or out of it for good) is deleting, which a role
 * allows apart from moving mail. The route alone cannot say, as the folder is in the request.
 */
export function mailDeleteAllowed(permissions: Permissions, toTrash: boolean): boolean {
  return !toTrash || allows(permissions, 'mail_delete', 'edit');
}

export const DELETE_NOT_ALLOWED = say('Your role does not allow deleting mail. You can archive it or move it to a folder.');

/** Whether a role may send mail: anything that goes out by mail in the person's name, not only from Compose. */
export const mailSendAllowed = (permissions: Permissions) => allows(permissions, 'mail_send', 'edit');

export const SEND_NOT_ALLOWED = say('Your role does not allow sending mail, and this would send a message.');
