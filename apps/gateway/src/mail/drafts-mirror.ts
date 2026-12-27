import type { Sql } from '../db.js';
import { describeError } from '../sync.js';
import { buildMessage } from './imap.js';
import { embeddedPictures, inlinePictures } from './outbox.js';
import type { SessionPool } from './pool.js';

/** The Message-ID a draft's copy carries, which is also how its older copies are found and hidden from lists. */
export const mirrorMessageId = (draftId: string, domain: string) => `<dakiya-draft-${draftId}@${domain}>`;
/** Matches the Message-ID of any draft copy Dakiya keeps on a mail server. */
export const MIRROR_PATTERN = '%dakiya-draft-%';

interface MirrorRow {
  id: string;
  to_line: string;
  cc_line: string;
  bcc_line: string;
  subject: string;
  body: string;
  body_html: string | null;
  important: boolean;
  mirrored_account_id: string | null;
  account_id: string | null;
  identity_address: string | null;
  identity_name: string | null;
}

/**
 * Keeps a copy of each draft in its account's Drafts folder on the mail server, so other mail apps (a phone,
 * say) see it too. Dakiya's own draft stays the one that is edited and sent; the server copy follows it a
 * little after each save, and is removed when the draft is sent or discarded. The copy is one way: a change
 * made to it in another app is replaced by Dakiya's next save.
 */
export class DraftMirror {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** One change at a time per draft, so a late copy can never land after the draft was removed. */
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly deps: { sql: Sql; pool: SessionPool; log?: { warn: (obj: object, msg: string) => void } | undefined; delayMs?: number }) {}

  /** Copies the draft to its mail server a little after the last save, so typing does not mean a copy per keystroke. */
  later(draftId: string): void {
    clearTimeout(this.timers.get(draftId));
    const timer = setTimeout(() => {
      this.timers.delete(draftId);
      void this.push(draftId);
    }, this.deps.delayMs ?? 15_000);
    timer.unref();
    this.timers.set(draftId, timer);
  }

  /** Copies the draft now, replacing its older copy. */
  push(draftId: string): Promise<void> {
    return this.queue(draftId, () => this.copy(draftId));
  }

  /** Removes the draft's copy from `accountId`, once the draft itself is gone (sent or discarded). */
  remove(draftId: string, accountId: string | null): Promise<void> {
    clearTimeout(this.timers.get(draftId));
    this.timers.delete(draftId);
    if (!accountId) return Promise.resolve();
    return this.queue(draftId, () => this.removeFrom(accountId, draftId));
  }

  /** Waits for every change under way, and drops the ones still waiting for their delay. */
  async stop(): Promise<void> {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.all([...this.chains.values()]);
  }

  private queue(draftId: string, run: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(draftId) ?? Promise.resolve())
      .then(run)
      .catch((err: unknown) => this.deps.log?.warn({ draftId, err: describeError(err) }, 'draft copy on the mail server could not be updated'));
    this.chains.set(draftId, next);
    void next.finally(() => {
      if (this.chains.get(draftId) === next) this.chains.delete(draftId);
    });
    return next;
  }

  private async copy(draftId: string): Promise<void> {
    const { sql, pool } = this.deps;
    const [draft] = await sql<MirrorRow[]>`
      SELECT d.id, d.to_line, d.cc_line, d.bcc_line, d.subject, d.body, d.body_html, d.important, d.mirrored_account_id,
        i.account_id, i.address AS identity_address, i.display_name AS identity_name
      FROM drafts d LEFT JOIN identities i ON i.id = d.identity_id
        -- Nothing more is put in a mailbox its writer no longer sends from.
        AND EXISTS (SELECT 1 FROM account_access x WHERE x.account_id = i.account_id AND x.user_id = d.user_id AND x.level IN ('send', 'full'))
      WHERE d.id = ${draftId}`;
    if (!draft) return;
    // Written from another account now: the copy moves with it.
    if (draft.mirrored_account_id && draft.mirrored_account_id !== draft.account_id) {
      await this.removeFrom(draft.mirrored_account_id, draftId);
      await sql`UPDATE drafts SET mirrored_account_id = NULL WHERE id = ${draftId}`;
    }
    if (!draft.account_id || !draft.identity_address) return;
    const [box] = await sql<{ path: string }[]>`SELECT path FROM mailboxes WHERE account_id = ${draft.account_id} AND role = 'drafts' LIMIT 1`;
    if (!box) return;

    const attachments = await sql<{ id: string; filename: string; contentType: string; content: Buffer }[]>`
      SELECT id, filename, mime_type AS "contentType", content FROM draft_attachments WHERE draft_id = ${draftId} ORDER BY created_at, id`;
    // Pictures placed in the text point at Dakiya while it is written; in the copy, at the attached picture, as when sent.
    const placed = inlinePictures(draft.body_html ?? undefined, draftId, attachments.map((a) => a.id));
    const embedded = embeddedPictures(placed.html);
    const domain = draft.identity_address.slice(draft.identity_address.lastIndexOf('@') + 1);
    // The address lines go as typed: an unfinished draft may not be valid yet, and the mail server does not mind.
    const line = (text: string) => (text.trim() ? [text.trim()] : []);
    const raw = await buildMessage(
      {
        from: { address: draft.identity_address, ...(draft.identity_name ? { name: draft.identity_name } : {}) },
        to: line(draft.to_line),
        cc: line(draft.cc_line),
        bcc: line(draft.bcc_line),
        subject: draft.subject,
        text: draft.body,
        ...(embedded.html ? { html: embedded.html } : {}),
        ...(draft.important ? { important: true } : {}),
        ...(attachments.length || embedded.files.length
          ? { attachments: [...attachments.map(({ id, ...file }) => (placed.cids.has(id) ? { ...file, cid: placed.cids.get(id)! } : file)), ...embedded.files] }
          : {}),
      },
      mirrorMessageId(draftId, domain),
    );

    await pool.use(draft.account_id, async (session) => {
      const older = (await session.listAll(box.path)).filter((m) => m.messageId?.includes(`dakiya-draft-${draftId}@`)).map((m) => m.uid);
      await session.append(box.path, raw, ['\\Draft', '\\Seen']);
      if (older.length > 0) await session.expunge(box.path, older);
    });
    await sql`UPDATE drafts SET mirrored_account_id = ${draft.account_id} WHERE id = ${draftId}`;
  }

  private async removeFrom(accountId: string, draftId: string): Promise<void> {
    const { sql, pool } = this.deps;
    const [box] = await sql<{ path: string }[]>`SELECT path FROM mailboxes WHERE account_id = ${accountId} AND role = 'drafts' LIMIT 1`;
    if (!box) return;
    await pool.use(accountId, async (session) => {
      const copies = (await session.listAll(box.path)).filter((m) => m.messageId?.includes(`dakiya-draft-${draftId}@`)).map((m) => m.uid);
      if (copies.length > 0) await session.expunge(box.path, copies);
    });
  }
}
