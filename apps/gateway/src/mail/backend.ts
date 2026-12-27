import type { ConnectionSecurity, EmailAddress, MailboxRole, MailCategory } from '@dakiya/shared';

/**
 * What the gateway needs from a mail server. IMAP/SMTP is the first
 * implementation; anything provider-specific (Gmail's label folders,
 * Microsoft's OAuth, mailcow's alias API) stays behind these types.
 */

export interface MailCredentials {
  username: string;
  /** A password, or a short-lived OAuth access token presented with XOAUTH2. */
  auth: { type: 'password'; password: string } | { type: 'oauth'; accessToken: string };
  imap: { host: string; port: number; security: ConnectionSecurity };
  smtp: { host: string; port: number; security: ConnectionSecurity };
}

/** One open connection to an account's mailbox store. */
export interface MailSession {
  /** False once the connection has dropped; the session must then be replaced. */
  readonly alive: boolean;
  listMailboxes(): Promise<RemoteMailbox[]>;
  readMailbox(path: string, opts: ReadMailboxOptions): Promise<MailboxSnapshot>;
  /**
   * Messages older than the ones already known: up to `limit` of those with a UID below `beforeUid`,
   * the newest of them. `more` says whether still older ones remain on the server.
   */
  readOlder(path: string, beforeUid: number, limit: number): Promise<{ added: RemoteEmail[]; more: boolean }>;
  /** Asks the mail server which messages of a folder match, whole text included. Returns the UIDs of the newest `limit`. */
  search(path: string, query: RemoteSearch, limit: number): Promise<number[]>;
  /** The given messages of a folder, as a sync would read them. */
  readUids(path: string, uids: number[]): Promise<RemoteEmail[]>;
  /**
   * The readable text of each message, from the first `maxBytes` of its text part, cut to `maxLength` characters.
   * A message with no text, or no longer in the folder, is left out.
   */
  readBodies(path: string, uids: number[], maxBytes: number, maxLength: number): Promise<Map<number, string>>;
  /**
   * The attachments of messages that `want` says to read, decoded, by message. A file of a kind that must be whole to
   * be read is left out when it is larger than `maxBytes`; any other is cut there.
   */
  readAttachments(
    path: string,
    uids: number[],
    maxBytes: number,
    want: (file: { filename: string; type: string }) => 'whole' | 'start' | undefined,
  ): Promise<Map<number, { filename: string; type: string; data: Buffer }[]>>;
  /** The complete RFC 5322 message, or undefined when it no longer exists. */
  fetchRaw(path: string, uid: number): Promise<Buffer | undefined>;
  setFlags(path: string, uids: number[], flags: Partial<Omit<EmailFlags, 'keywords'> & { answered: boolean }>): Promise<void>;
  /**
   * Puts keywords on messages and takes others off. False when the folder keeps no keywords of its own (and then
   * nothing was put on), so they must be kept elsewhere.
   */
  setKeywords(path: string, uids: number[], add: string[], remove: string[]): Promise<boolean>;
  move(path: string, uids: number[], toPath: string): Promise<void>;
  /** Permanently removes messages. */
  expunge(path: string, uids: number[]): Promise<void>;
  /** Adds a message to a folder. `date` is when it should be shown as received; without it, now. */
  append(path: string, raw: Buffer, flags: string[], date?: Date): Promise<void>;
  /** Every message in a folder, briefly: enough to copy it elsewhere. */
  listAll(path: string): Promise<{ uid: number; flags: string[]; date?: Date; messageId?: string }[]>;
  createMailbox(path: string): Promise<void>;
  renameMailbox(path: string, newPath: string): Promise<void>;
  /** Deletes a folder together with the mail in it. */
  deleteMailbox(path: string): Promise<void>;
  /** How much of the account's space is used, where the server says (IMAP QUOTA); undefined otherwise. */
  storage(): Promise<{ used: number; limit?: number } | undefined>;
  close(): Promise<void>;
}

export interface OutgoingMessage {
  /** Envelope sender and header From. Must be one of the account's identities. */
  from: EmailAddress;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  html?: string;
  /** Marks the message as important for the recipient's mail app. */
  important?: boolean;
  /** Its Message-ID, when the sender chooses it; otherwise one is made. */
  messageId?: string;
  /** An invitation, an answer to one, or its cancelling, carried as a calendar part mail apps act on. */
  calendar?: { method: 'REQUEST' | 'REPLY' | 'CANCEL'; content: string };
  replyTo?: string;
  inReplyTo?: string;
  references?: string[];
  /** `cid` marks a picture the HTML body shows inline. */
  attachments?: { filename: string; contentType: string; content: Buffer; cid?: string }[];
  /** Extra headers, for mail a rule sends on its own. */
  headers?: Record<string, string>;
  /** Asks for a read receipt, to this address (Disposition-Notification-To). */
  readReceiptTo?: string;
  /** Asks the mail servers on the way for delivery reports (DSN), where they offer them. */
  deliveryReport?: boolean;
  /**
   * A read receipt (RFC 8098) being sent: a multipart/report of a sentence for people and the machine-readable
   * notification, in place of a body.
   */
  report?: { text: string; notification: string };
  /** Changes the message as built, before it goes and before its Sent copy is kept: S/MIME signing and encrypting. */
  wrap?: (raw: Buffer) => Promise<Buffer>;
}

export interface RemoteMailbox {
  path: string;
  name: string;
  /** The character between a folder and its subfolder. */
  delimiter: string;
  role?: MailboxRole;
  /** Folders that only contain other folders cannot be opened. */
  selectable: boolean;
  uidValidity?: bigint;
  uidNext?: number;
  /** Present when the server supports CONDSTORE. */
  highestModseq?: bigint;
  total: number;
  unread: number;
}

/** A search the mail server can run itself. Every part must match. */
export interface RemoteSearch {
  /** Words or phrases anywhere in the message, its text included. */
  text: string[];
  from: string[];
  to: string[];
  subject: string[];
  /** Received on this day or later, and before this day. Mail servers compare whole days. */
  since?: Date;
  before?: Date;
  unread?: boolean;
  flagged?: boolean;
  /** Keywords it must carry: tags. */
  keyword?: string[];
}

export interface ReadMailboxOptions {
  /** Fetch messages with a UID above this. 0 means first sync. */
  afterUid: number;
  /** On first sync, take only this many of the newest messages. */
  initialLimit: number;
  /** Report current flags for already-known messages from this UID up. 0 skips it. */
  flagsFromUid: number;
  /**
   * The folder's change counter at the last read. Given, and understood by the server, only the flags
   * changed since then are reported, and the folder is looked through for deletions only when its
   * size says some happened: the work then follows what changed, not how much mail is kept.
   */
  changedSince?: string | undefined;
  /** How many messages the folder held at the last read, to tell whether any were deleted since. */
  knownTotal?: number | undefined;
  /** Also report which already-known messages their senders marked important. */
  recheckImportance?: boolean;
  /** Also report the attachment names of already-known messages. */
  recheckAttachments?: boolean;
  /** Look through the HTML of the new messages for the people they mention (see mentions.ts). */
  mentions?: boolean;
}

export interface MailboxSnapshot {
  added: RemoteEmail[];
  /** Flags to bring up to date, for messages at or above `flagsFromUid`: all of them, or with `changedSince` only those that changed. */
  flags: Map<number, EmailFlags>;
  /**
   * Every UID at or above `flagsFromUid` still in the folder: a known message missing from it was deleted.
   * Absent when the folder's size shows nothing was deleted, so there is nothing to compare.
   */
  existing?: number[];
  /** How many messages the folder holds now. */
  total: number;
  /** With `recheckImportance`: the UIDs at or above `flagsFromUid` marked important. */
  important?: number[];
  /** Read with them: the section each such message belongs in, for those that are not ordinary. */
  categories?: Map<number, MailCategory>;
  /** With a recheck: each message that passed DMARC, and the sender's domain it passed for. */
  verified?: Map<number, string>;
  /** With `recheckAttachments`: the attachment names of each message at or above `flagsFromUid` that has any. */
  attachments?: Map<number, string[]>;
}

export interface EmailFlags {
  unread: boolean;
  flagged: boolean;
  /** Its tags: the keywords on it that are tags, in lower case and in order. */
  keywords: string[];
}

export interface RemoteEmail extends EmailFlags {
  uid: number;
  messageId?: string;
  /** Root of the conversation: first References id, else In-Reply-To, else the message's own id. */
  threadKey: string;
  /** What the message is known by in its conversation: its Message-ID, else the server's id or a key made from what it says. */
  messageKey?: string | undefined;
  /** The Message-ID it was sent with, where the mail server gave it another (Microsoft's X-Microsoft-Original-Message-ID). */
  originalMessageId?: string | undefined;
  /** The message it answers, by Message-ID. */
  inReplyTo?: string | undefined;
  /** The conversation it belongs to, by Message-ID, oldest first: its References, then In-Reply-To if not among them. */
  refs?: string[] | undefined;
  /** The mail server's own id for the message, the same in every folder (Gmail's X-GM-MSGID, or OBJECTID's EMAILID). */
  serverId?: string | undefined;
  /** The mail server's own id for the conversation (Gmail's X-GM-THRID, or OBJECTID's THREADID). */
  serverThreadId?: string | undefined;
  /** Written by a machine in answer to something (an automatic reply, an out-of-office, a bounce), not by a person. */
  automatic?: boolean | undefined;
  from: EmailAddress[];
  to: EmailAddress[];
  subject: string;
  preview: string;
  receivedAt: Date;
  hasAttachment: boolean;
  /** The file names of its attachments, in order. */
  attachmentNames: string[];
  /** The addresses it mentions with @, in lower case, where it was looked through for them. */
  mentioned?: string[] | undefined;
  /** It carries a calendar part: an invitation, or someone's answer to one. */
  calendarPart: boolean;
  /** The sender marked it as important. */
  important: boolean;
  /** Its section of the inbox, worked out from its headers and subject; absent for an ordinary message. */
  category?: MailCategory | undefined;
  /** The sender's domain, when the user's mail server found the message passed DMARC for it. */
  verifiedDomain?: string | undefined;
  size: number;
}
