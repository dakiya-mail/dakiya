import postgres from 'postgres';

export type Sql = postgres.Sql;

export function connect(databaseUrl: string): Sql {
  return postgres(databaseUrl, { max: 10, onnotice: () => {}, infer: true });
}

/** Applied in order, once each. Append new entries; never edit one that has shipped. */
const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: '001_init',
    sql: `
      CREATE TABLE users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text NOT NULL UNIQUE CHECK (email = lower(email)),
        password_hash text NOT NULL,
        is_admin boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE sessions (
        token_hash text PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX sessions_user_idx ON sessions(user_id);

      CREATE TABLE accounts (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind text NOT NULL,
        address text NOT NULL,
        display_name text NOT NULL,
        color text NOT NULL,
        username text NOT NULL,
        secret_enc text NOT NULL,
        imap_host text NOT NULL,
        imap_port integer NOT NULL,
        imap_security text NOT NULL,
        smtp_host text NOT NULL,
        smtp_port integer NOT NULL,
        smtp_security text NOT NULL,
        last_sync_at timestamptz,
        last_error text,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (user_id, address)
      );

      CREATE TABLE identities (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        address text NOT NULL,
        display_name text NOT NULL,
        reply_to text,
        signature text,
        is_default boolean NOT NULL DEFAULT false,
        UNIQUE (account_id, address)
      );

      CREATE TABLE mailboxes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        path text NOT NULL,
        name text NOT NULL,
        role text,
        uid_validity bigint,
        uid_next bigint,
        highest_modseq bigint,
        total_emails integer NOT NULL DEFAULT 0,
        unread_emails integer NOT NULL DEFAULT 0,
        UNIQUE (account_id, path)
      );

      CREATE TABLE emails (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        mailbox_id uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
        uid bigint NOT NULL,
        message_id text,
        thread_key text NOT NULL,
        from_addrs jsonb NOT NULL,
        to_addrs jsonb NOT NULL,
        subject text NOT NULL,
        preview text NOT NULL,
        received_at timestamptz NOT NULL,
        is_unread boolean NOT NULL,
        is_flagged boolean NOT NULL,
        has_attachment boolean NOT NULL,
        size_bytes integer NOT NULL DEFAULT 0,
        UNIQUE (mailbox_id, uid)
      );
      CREATE INDEX emails_mailbox_date_idx ON emails(mailbox_id, received_at DESC);
      CREATE INDEX emails_account_date_idx ON emails(account_id, received_at DESC);
      CREATE INDEX emails_thread_idx ON emails(account_id, thread_key);
    `,
  },
  {
    id: '002_drafts',
    sql: `
      CREATE TABLE drafts (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        identity_id uuid REFERENCES identities(id) ON DELETE SET NULL,
        to_line text NOT NULL DEFAULT '',
        cc_line text NOT NULL DEFAULT '',
        bcc_line text NOT NULL DEFAULT '',
        subject text NOT NULL DEFAULT '',
        body text NOT NULL DEFAULT '',
        in_reply_to uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX drafts_user_idx ON drafts(user_id, updated_at DESC);
    `,
  },
  {
    id: '003_draft_attachments',
    sql: `
      CREATE TABLE draft_attachments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        draft_id uuid NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        filename text NOT NULL,
        mime_type text NOT NULL,
        size_bytes integer NOT NULL,
        content bytea NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX draft_attachments_draft_idx ON draft_attachments(draft_id, created_at);
    `,
  },
  {
    id: '004_account_auth_type',
    // 'password': secret_enc is the mailbox password. 'oauth_microsoft': it is a Microsoft refresh token.
    sql: `ALTER TABLE accounts ADD COLUMN auth_type text NOT NULL DEFAULT 'password';`,
  },
  {
    id: '005_mailbox_delimiter',
    // The character the server uses between a folder and its subfolder.
    sql: `ALTER TABLE mailboxes ADD COLUMN delimiter text NOT NULL DEFAULT '/';`,
  },
  {
    id: '006_rules',
    sql: `
      CREATE TABLE rules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        name text NOT NULL,
        position integer NOT NULL DEFAULT 0,
        enabled boolean NOT NULL DEFAULT true,
        match_mode text NOT NULL DEFAULT 'all',
        conditions jsonb NOT NULL,
        move_to_path text,
        mark_read boolean NOT NULL DEFAULT false,
        star boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX rules_account_idx ON rules(account_id, position);
    `,
  },
  {
    id: '007_global_rules',
    // Rules now belong to the person and apply to every account. A rule's folder is kept by the
    // name people see, since each account stores it under its own path.
    sql: `
      ALTER TABLE rules ADD COLUMN user_id uuid REFERENCES users(id) ON DELETE CASCADE;
      ALTER TABLE rules ADD COLUMN move_to_role text;
      ALTER TABLE rules ADD COLUMN move_to_folder text;
      UPDATE rules r SET user_id = a.user_id FROM accounts a WHERE a.id = r.account_id;
      UPDATE rules r SET move_to_role = m.role FROM mailboxes m
        WHERE m.account_id = r.account_id AND m.path = r.move_to_path AND m.role IN ('archive', 'junk', 'trash');
      UPDATE rules SET move_to_folder = replace(regexp_replace(move_to_path, '^INBOX[./]', '', 'i'), '.', '/')
        WHERE move_to_path IS NOT NULL AND move_to_role IS NULL;
      DELETE FROM rules WHERE user_id IS NULL;
      ALTER TABLE rules ALTER COLUMN user_id SET NOT NULL;
      ALTER TABLE rules DROP COLUMN account_id;
      ALTER TABLE rules DROP COLUMN move_to_path;
      CREATE INDEX rules_user_idx ON rules(user_id, position);
    `,
  },
  {
    id: '008_folder_colors_rule_options',
    sql: `
      ALTER TABLE mailboxes ADD COLUMN color text;
      ALTER TABLE rules ADD COLUMN exceptions jsonb NOT NULL DEFAULT '[]';
      ALTER TABLE rules ADD COLUMN stop_processing boolean NOT NULL DEFAULT true;
    `,
  },
  {
    id: '009_rule_forward_and_reply',
    sql: `
      ALTER TABLE rules ADD COLUMN forward_to jsonb NOT NULL DEFAULT '[]';
      ALTER TABLE rules ADD COLUMN auto_reply text;
      -- When a rule last answered a sender, so nobody gets the same automatic reply over and over.
      CREATE TABLE rule_auto_replies (
        rule_id uuid NOT NULL REFERENCES rules(id) ON DELETE CASCADE,
        sender text NOT NULL,
        sent_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (rule_id, sender)
      );
    `,
  },
  {
    id: '010_account_auto_replies',
    // Automatic replies move from being a rule action to a setting of each account.
    sql: `
      DROP TABLE rule_auto_replies;
      DELETE FROM rules WHERE auto_reply IS NOT NULL AND move_to_role IS NULL AND move_to_folder IS NULL
        AND NOT mark_read AND NOT star AND forward_to = '[]'::jsonb;
      ALTER TABLE rules DROP COLUMN auto_reply;
      CREATE TABLE auto_replies (
        account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        enabled boolean NOT NULL DEFAULT false,
        message text NOT NULL DEFAULT '',
        starts_at timestamptz,
        ends_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      -- When each sender was last answered, so nobody is told the same thing with every message.
      CREATE TABLE auto_reply_log (
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        sender text NOT NULL,
        sent_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (account_id, sender)
      );
    `,
  },
  {
    id: '011_auto_reply_options',
    sql: `
      ALTER TABLE auto_replies ADD COLUMN match_mode text NOT NULL DEFAULT 'all';
      ALTER TABLE auto_replies ADD COLUMN conditions jsonb NOT NULL DEFAULT '[]';
      ALTER TABLE auto_replies ADD COLUMN exceptions jsonb NOT NULL DEFAULT '[]';
      ALTER TABLE auto_replies ADD COLUMN interval_days integer NOT NULL DEFAULT 4;
      -- One reply for every account of a person. While apply_to_all is on it replaces each account's own.
      CREATE TABLE auto_reply_global (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        apply_to_all boolean NOT NULL DEFAULT false,
        enabled boolean NOT NULL DEFAULT false,
        message text NOT NULL DEFAULT '',
        starts_at timestamptz,
        ends_at timestamptz,
        match_mode text NOT NULL DEFAULT 'all',
        conditions jsonb NOT NULL DEFAULT '[]',
        exceptions jsonb NOT NULL DEFAULT '[]',
        interval_days integer NOT NULL DEFAULT 4,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: '012_send_later',
    sql: `
      ALTER TABLE drafts ADD COLUMN send_at timestamptz;
      ALTER TABLE drafts ADD COLUMN send_error text;
      -- Set while a scheduled message is being sent, so it is never picked up twice.
      ALTER TABLE drafts ADD COLUMN send_claimed_at timestamptz;
      CREATE INDEX drafts_send_at_idx ON drafts(send_at) WHERE send_at IS NOT NULL;
    `,
  },
  {
    id: '013_draft_html',
    sql: `ALTER TABLE drafts ADD COLUMN body_html text;`,
  },
  {
    id: '014_importance',
    sql: `
      -- Set from the sender's Importance / X-Priority headers.
      ALTER TABLE emails ADD COLUMN is_important boolean NOT NULL DEFAULT false;
      -- False until mail cached before this column existed has had its headers read once.
      ALTER TABLE mailboxes ADD COLUMN importance_checked boolean NOT NULL DEFAULT false;
      ALTER TABLE drafts ADD COLUMN important boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '015_snooze',
    sql: `
      -- While set, the message is left out of the lists until this time.
      ALTER TABLE emails ADD COLUMN snoozed_until timestamptz;
      -- When a snooze ran out. The message is listed as if it arrived then, so it comes back at the top.
      ALTER TABLE emails ADD COLUMN woke_at timestamptz;
      CREATE INDEX emails_snoozed_idx ON emails(snoozed_until) WHERE snoozed_until IS NOT NULL;
    `,
  },
  {
    id: '016_senders_and_templates',
    sql: `
      -- Blocked and safe senders. An entry is one address, or a whole domain written "@example.com".
      CREATE TABLE sender_lists (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind text NOT NULL CHECK (kind IN ('blocked', 'safe')),
        value text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, value)
      );

      CREATE TABLE templates (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name text NOT NULL,
        subject text NOT NULL DEFAULT '',
        body text NOT NULL DEFAULT '',
        body_html text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX templates_user_idx ON templates(user_id);
    `,
  },
  {
    id: '017_signature_html',
    sql: `ALTER TABLE identities ADD COLUMN signature_html text;`,
  },
  {
    id: '018_contacts_calendar_import',
    sql: `
      CREATE TABLE contacts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name text NOT NULL DEFAULT '',
        email text NOT NULL,
        phone text NOT NULL DEFAULT '',
        company text NOT NULL DEFAULT '',
        notes text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (user_id, email)
      );

      CREATE TABLE events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title text NOT NULL,
        starts_at timestamptz NOT NULL,
        ends_at timestamptz NOT NULL,
        all_day boolean NOT NULL DEFAULT false,
        location text NOT NULL DEFAULT '',
        notes text NOT NULL DEFAULT '',
        -- The id an invitation gave the event, so the same invitation is never added twice.
        uid text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (user_id, uid)
      );
      CREATE INDEX events_user_time_idx ON events(user_id, starts_at);

      -- One run of copying an account's mail into another account.
      CREATE TABLE imports (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        from_account uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        to_account uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        status text NOT NULL DEFAULT 'running',
        total integer NOT NULL DEFAULT 0,
        copied integer NOT NULL DEFAULT 0,
        skipped integer NOT NULL DEFAULT 0,
        failed integer NOT NULL DEFAULT 0,
        error text,
        started_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz
      );
      -- What has been copied already, so running an import again never copies a message twice.
      CREATE TABLE imported_messages (
        from_account uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        to_account uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        message_key text NOT NULL,
        PRIMARY KEY (from_account, to_account, message_key)
      );
    `,
  },
  {
    id: '019_push',
    sql: `
      -- A browser that asked to be notified while Dakiya is closed.
      CREATE TABLE push_subscriptions (
        endpoint text PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        p256dh text NOT NULL,
        auth text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX push_subscriptions_user_idx ON push_subscriptions(user_id);
    `,
  },
  {
    id: '020_calendars_and_repeats',
    sql: `
      CREATE TABLE calendars (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name text NOT NULL,
        color text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX calendars_user_idx ON calendars(user_id, created_at);

      -- Everyone who already has events gets a first calendar to hold them.
      INSERT INTO calendars (user_id, name, color) SELECT DISTINCT user_id, 'Personal', '#8f8df5' FROM events;
      ALTER TABLE events ADD COLUMN calendar_id uuid REFERENCES calendars(id) ON DELETE CASCADE;
      UPDATE events e SET calendar_id = c.id FROM calendars c WHERE c.user_id = e.user_id;
      ALTER TABLE events ALTER COLUMN calendar_id SET NOT NULL;

      -- How the event repeats, and which of its occurrences were removed by hand.
      ALTER TABLE events ADD COLUMN repeat jsonb;
      ALTER TABLE events ADD COLUMN skipped timestamptz[] NOT NULL DEFAULT '{}';
    `,
  },
  {
    id: '021_event_reminders',
    sql: `ALTER TABLE events ADD COLUMN reminder_minutes integer;`,
  },
  {
    id: '022_roles',
    sql: `
      -- A named set of permissions. The built-in one is Administrator: it may do everything, whatever is stored here.
      CREATE TABLE roles (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        permissions jsonb NOT NULL DEFAULT '{}',
        built_in boolean NOT NULL DEFAULT false,
        -- The role given to people who sign up by themselves.
        is_default boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX roles_name_idx ON roles(lower(name));
      INSERT INTO roles (name, built_in) VALUES ('Administrator', true);
      INSERT INTO roles (name, is_default, permissions) VALUES ('Member', true,
        '{"mail":"edit","accounts":"edit","folders":"edit","rules":"edit","templates":"edit","contacts":"edit","calendar":"edit","import":"edit","users":"none","roles":"none"}');

      ALTER TABLE users ADD COLUMN role_id uuid REFERENCES roles(id);
      UPDATE users SET role_id = (SELECT id FROM roles WHERE built_in) WHERE is_admin;
      UPDATE users SET role_id = (SELECT id FROM roles WHERE is_default) WHERE role_id IS NULL;
      ALTER TABLE users ALTER COLUMN role_id SET NOT NULL;
      ALTER TABLE users DROP COLUMN is_admin;
      -- A disabled user cannot sign in. Their mail keeps syncing and their rules keep running.
      ALTER TABLE users ADD COLUMN disabled boolean NOT NULL DEFAULT false;
      ALTER TABLE users ADD COLUMN last_sign_in_at timestamptz;

      -- Choices made in the admin screens rather than in the server's configuration.
      CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL);
    `,
  },
  {
    id: '023_shared_mailboxes',
    sql: `
      -- Who may use which mail account, and how far: read it, also send and organise, or also manage it.
      CREATE TABLE account_access (
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        level text NOT NULL CHECK (level IN ('read', 'send', 'full')),
        granted_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (account_id, user_id)
      );
      CREATE INDEX account_access_user_idx ON account_access(user_id);
      INSERT INTO account_access (account_id, user_id, level) SELECT id, user_id, 'full' FROM accounts;

      -- An account with no owner belongs to the organisation: an administrator set it up and grants it to people.
      ALTER TABLE accounts ALTER COLUMN user_id DROP NOT NULL;
      CREATE UNIQUE INDEX accounts_org_address_idx ON accounts(lower(address)) WHERE user_id IS NULL;

      -- Snoozing is each person's own: in a shared mailbox, one person putting a message off does not hide it from the rest.
      CREATE TABLE snoozes (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email_id uuid NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
        until timestamptz,
        woke_at timestamptz,
        PRIMARY KEY (user_id, email_id)
      );
      CREATE INDEX snoozes_due_idx ON snoozes(until) WHERE until IS NOT NULL;
      INSERT INTO snoozes (user_id, email_id, until, woke_at)
        SELECT a.user_id, e.id, e.snoozed_until, e.woke_at FROM emails e JOIN accounts a ON a.id = e.account_id
        WHERE e.snoozed_until IS NOT NULL OR e.woke_at IS NOT NULL;
      DROP INDEX emails_snoozed_idx;
      ALTER TABLE emails DROP COLUMN snoozed_until, DROP COLUMN woke_at;

      -- A rule is either someone's own (for the accounts they connected) or belongs to one organisation mailbox.
      ALTER TABLE rules ADD COLUMN mailbox_account_id uuid REFERENCES accounts(id) ON DELETE CASCADE;

      ALTER TABLE users ADD COLUMN must_change_password boolean NOT NULL DEFAULT false;
      -- Somewhere other than Dakiya to reach the person, for their welcome message.
      ALTER TABLE users ADD COLUMN contact_email text;

      -- What administrators did, kept even after the people involved are gone.
      CREATE TABLE audit_log (
        id bigserial PRIMARY KEY,
        at timestamptz NOT NULL DEFAULT now(),
        actor_id uuid,
        actor_email text NOT NULL,
        action text NOT NULL,
        target text NOT NULL DEFAULT '',
        detail jsonb NOT NULL DEFAULT '{}'
      );
      CREATE INDEX audit_log_at_idx ON audit_log(at DESC);
    `,
  },
  {
    id: '024_shared_calendars',
    sql: `
      -- A calendar with no owner belongs to the organisation: an administrator makes it and gives it to people.
      ALTER TABLE calendars ALTER COLUMN user_id DROP NOT NULL;
      CREATE TABLE calendar_access (
        calendar_id uuid NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        level text NOT NULL CHECK (level IN ('view', 'edit')),
        PRIMARY KEY (calendar_id, user_id)
      );
      CREATE INDEX calendar_access_user_idx ON calendar_access(user_id);

      -- An event in a shared calendar outlives whoever added it. One in a personal calendar still goes with its calendar.
      ALTER TABLE events ALTER COLUMN user_id DROP NOT NULL;
      ALTER TABLE events DROP CONSTRAINT events_user_id_fkey;
      ALTER TABLE events ADD CONSTRAINT events_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

      -- Where a person's new events and accepted invitations go unless they say otherwise.
      ALTER TABLE users ADD COLUMN default_calendar_id uuid REFERENCES calendars(id) ON DELETE SET NULL;
    `,
  },
  {
    id: '025_groups',
    sql: `
      -- A named set of users, so a mailbox or calendar can be given to all of them at once.
      CREATE TABLE groups (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX groups_name_idx ON groups(lower(name));
      CREATE TABLE group_members (
        group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (group_id, user_id)
      );
      CREATE INDEX group_members_user_idx ON group_members(user_id);

      -- What was given directly to one person keeps its table under a clearer name...
      ALTER TABLE account_access RENAME TO account_grants;
      ALTER TABLE calendar_access RENAME TO calendar_grants;
      CREATE TABLE account_group_grants (
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        level text NOT NULL CHECK (level IN ('read', 'send', 'full')),
        PRIMARY KEY (account_id, group_id)
      );
      CREATE TABLE calendar_group_grants (
        calendar_id uuid NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
        group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        level text NOT NULL CHECK (level IN ('view', 'edit')),
        PRIMARY KEY (calendar_id, group_id)
      );

      -- ...and everything that asks "may this person use it?" reads these: what each person has in effect,
      -- directly or through any group they are in, at the highest level any of those gives.
      CREATE VIEW account_access AS
        SELECT account_id, user_id, (ARRAY['read', 'send', 'full'])[max(rank)] AS level FROM (
          SELECT account_id, user_id, array_position(ARRAY['read', 'send', 'full'], level) AS rank FROM account_grants
          UNION ALL
          SELECT g.account_id, m.user_id, array_position(ARRAY['read', 'send', 'full'], g.level)
          FROM account_group_grants g JOIN group_members m ON m.group_id = g.group_id
        ) every GROUP BY account_id, user_id;
      CREATE VIEW calendar_access AS
        SELECT calendar_id, user_id, (ARRAY['view', 'edit'])[max(rank)] AS level FROM (
          SELECT calendar_id, user_id, array_position(ARRAY['view', 'edit'], level) AS rank FROM calendar_grants
          UNION ALL
          SELECT g.calendar_id, m.user_id, array_position(ARRAY['view', 'edit'], g.level)
          FROM calendar_group_grants g JOIN group_members m ON m.group_id = g.group_id
        ) every GROUP BY calendar_id, user_id;
    `,
  },
  {
    id: '026_shared_contacts',
    sql: `
      -- An address book that belongs to the organisation: an administrator makes it and gives it to groups and people.
      CREATE TABLE address_books (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX address_books_name_idx ON address_books(lower(name));
      CREATE TABLE address_book_grants (
        book_id uuid NOT NULL REFERENCES address_books(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        level text NOT NULL CHECK (level IN ('view', 'edit')),
        PRIMARY KEY (book_id, user_id)
      );
      CREATE TABLE address_book_group_grants (
        book_id uuid NOT NULL REFERENCES address_books(id) ON DELETE CASCADE,
        group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        level text NOT NULL CHECK (level IN ('view', 'edit')),
        PRIMARY KEY (book_id, group_id)
      );
      -- What each person has of each book in effect, directly or through a group, at the higher level.
      CREATE VIEW address_book_access AS
        SELECT book_id, user_id, (ARRAY['view', 'edit'])[max(rank)] AS level FROM (
          SELECT book_id, user_id, array_position(ARRAY['view', 'edit'], level) AS rank FROM address_book_grants
          UNION ALL
          SELECT g.book_id, m.user_id, array_position(ARRAY['view', 'edit'], g.level)
          FROM address_book_group_grants g JOIN group_members m ON m.group_id = g.group_id
        ) every GROUP BY book_id, user_id;

      -- A contact is either one person's own, or in one shared book. In a book it belongs to nobody in particular.
      ALTER TABLE contacts ADD COLUMN book_id uuid REFERENCES address_books(id) ON DELETE CASCADE;
      ALTER TABLE contacts ALTER COLUMN user_id DROP NOT NULL;
      ALTER TABLE contacts ADD CONSTRAINT contacts_one_home CHECK ((user_id IS NULL) <> (book_id IS NULL));
      CREATE UNIQUE INDEX contacts_book_email_idx ON contacts(book_id, email) WHERE book_id IS NOT NULL;
    `,
  },
  {
    id: '027_two_step_reminders_invitations',
    sql: `
      -- Two-step sign-in. The secret is kept encrypted; it is "enabled" only once a first code proved the app was set up.
      ALTER TABLE users ADD COLUMN totp_secret_enc text;
      ALTER TABLE users ADD COLUMN totp_enabled boolean NOT NULL DEFAULT false;
      -- The half-minute of the last code accepted, so the same code is never accepted twice.
      ALTER TABLE users ADD COLUMN totp_last_step bigint NOT NULL DEFAULT -1;
      CREATE TABLE recovery_codes (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash text NOT NULL,
        PRIMARY KEY (user_id, code_hash)
      );

      -- Where the person is, as their browser last reported it, so reminders can be timed while it is closed.
      ALTER TABLE users ADD COLUMN time_zone text NOT NULL DEFAULT 'UTC';
      ALTER TABLE users ADD COLUMN email_reminders boolean NOT NULL DEFAULT true;
      -- Reminders already sent, so each goes out once.
      CREATE TABLE reminder_log (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        occurrence timestamptz NOT NULL,
        sent_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, event_id, occurrence)
      );

      -- Meetings: who was invited and what each answered, who organises it, and which version of it this is.
      ALTER TABLE events ADD COLUMN attendees jsonb NOT NULL DEFAULT '[]';
      ALTER TABLE events ADD COLUMN organizer text;
      ALTER TABLE events ADD COLUMN sequence integer NOT NULL DEFAULT 0;
      -- For an event someone else organises: what this user answered.
      ALTER TABLE events ADD COLUMN my_status text;
      -- The sending address invitations for it go out from.
      ALTER TABLE events ADD COLUMN identity_id uuid REFERENCES identities(id) ON DELETE SET NULL;
    `,
  },
  {
    id: '028_contact_details',
    sql: `
      ALTER TABLE contacts ADD COLUMN job_title text NOT NULL DEFAULT '';
      ALTER TABLE contacts ADD COLUMN address text NOT NULL DEFAULT '';
      ALTER TABLE contacts ADD COLUMN website text NOT NULL DEFAULT '';
      -- YYYY-MM-DD, or empty.
      ALTER TABLE contacts ADD COLUMN birthday text NOT NULL DEFAULT '';
      -- A small picture as a data: address. Never sent with the list of contacts; it has its own route.
      ALTER TABLE contacts ADD COLUMN photo text;
    `,
  },
  {
    id: '029_contact_more_addresses',
    sql: `
      -- Further email addresses and phone numbers, after the main one of each. Arrays of text.
      ALTER TABLE contacts ADD COLUMN more_emails jsonb NOT NULL DEFAULT '[]';
      ALTER TABLE contacts ADD COLUMN more_phones jsonb NOT NULL DEFAULT '[]';
    `,
  },
  {
    id: '030_attachment_names',
    sql: `
      -- The file names of a message's attachments, for the message list. An array of text.
      ALTER TABLE emails ADD COLUMN attachment_names jsonb NOT NULL DEFAULT '[]';
      -- False until the names have been read for mail that was loaded before they were kept.
      ALTER TABLE mailboxes ADD COLUMN attachments_checked boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '031_contact_detail_permissions',
    sql: `
      -- Each detail of a contact, and exporting, became a permission of its own. Roles keep what they could do:
      -- whoever could see contacts sees every detail, and whoever could change them could export.
      UPDATE roles SET permissions = permissions || '{"contact_phone":"view","contact_company":"view","contact_job":"view","contact_website":"view","contact_address":"view","contact_birthday":"view","contact_notes":"view","contact_photo":"view"}'::jsonb
      WHERE permissions->>'contacts' IN ('view', 'edit');
      UPDATE roles SET permissions = permissions || '{"contacts_export":"view"}'::jsonb WHERE permissions->>'contacts' = 'edit';
    `,
  },
  {
    id: '032_account_removal_permission',
    sql: `
      -- Removing a mail account became a permission apart from connecting one. Whoever could connect could remove, and still can.
      UPDATE roles SET permissions = permissions || '{"accounts_remove":"edit"}'::jsonb WHERE permissions->>'accounts' = 'edit';
    `,
  },
  {
    id: '033_account_keep',
    sql: `
      -- How much of an account's mail is loaded: the newest of each folder, the last year, or all of it.
      ALTER TABLE accounts ADD COLUMN keep text NOT NULL DEFAULT 'recent' CHECK (keep IN ('recent', 'year', 'all'));
    `,
  },
  {
    id: '034_security_activity',
    sql: `
      -- Where each browser signed in from and when it was last used, so a user can see their sign-ins and end one.
      ALTER TABLE sessions ADD COLUMN ip text NOT NULL DEFAULT '';
      ALTER TABLE sessions ADD COLUMN user_agent text NOT NULL DEFAULT '';
      ALTER TABLE sessions ADD COLUMN last_seen_at timestamptz NOT NULL DEFAULT now();

      -- A user's own record of sign-ins, failed attempts and changes to how they sign in.
      CREATE TABLE security_events (
        id bigserial PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        at timestamptz NOT NULL DEFAULT now(),
        kind text NOT NULL,
        ip text NOT NULL DEFAULT '',
        user_agent text NOT NULL DEFAULT ''
      );
      CREATE INDEX security_events_user_idx ON security_events(user_id, at DESC);
    `,
  },
  {
    id: '035_draft_mirror',
    sql: `
      -- The account whose Drafts folder holds a copy of this draft, so the copy can be found and removed.
      ALTER TABLE drafts ADD COLUMN mirrored_account_id uuid REFERENCES accounts(id) ON DELETE SET NULL;
    `,
  },
  {
    id: '036_account_auth_failed',
    sql: `
      -- The mail server refused the account's password. Background sync and watching pause until it is replaced,
      -- so Dakiya does not keep knocking with a wrong password and get the account locked.
      ALTER TABLE accounts ADD COLUMN auth_failed boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '037_follow_ups',
    sql: `
      ALTER TABLE drafts ADD COLUMN follow_up_days integer;

      -- Sent messages whose writer asked to be reminded if nobody answers. The conversation is how an answer is
      -- recognised: anything arriving in it after the message was sent, outside Sent, Drafts, Trash and Spam.
      CREATE TABLE follow_ups (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        thread_key text NOT NULL,
        message_id text NOT NULL,
        subject text NOT NULL,
        recipients text NOT NULL,
        sent_at timestamptz NOT NULL DEFAULT now(),
        due_at timestamptz NOT NULL,
        state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'due', 'answered', 'dismissed'))
      );
      CREATE INDEX follow_ups_waiting_idx ON follow_ups(due_at) WHERE state = 'waiting';
      CREATE INDEX follow_ups_user_idx ON follow_ups(user_id, state);
    `,
  },
  {
    id: '038_saved_searches',
    sql: `
      -- Searches a person keeps, to run again from the sidebar.
      CREATE TABLE saved_searches (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name text NOT NULL,
        query text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX saved_searches_user_idx ON saved_searches(user_id, name);
    `,
  },
  {
    id: '039_empty_trash',
    sql: `
      -- When Dakiya first held each message in its folder. A message moved to Trash arrives there with a new number,
      -- so for Trash this is about when it was thrown away; the mail server keeps no such date. Mail already held
      -- counts from now, so nothing is emptied sooner than asked.
      ALTER TABLE emails ADD COLUMN seen_at timestamptz NOT NULL DEFAULT now();
      -- Days a message may stay in Trash or Spam before it is deleted for good; NULL keeps it until removed by hand.
      ALTER TABLE accounts ADD COLUMN empty_trash_days integer;
    `,
  },
  {
    id: '040_password_resets',
    sql: `
      -- Links sent to a person's contact address to choose a new password. Only a hash of each is kept.
      CREATE TABLE password_resets (
        token_hash text PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX password_resets_user_idx ON password_resets(user_id);
    `,
  },
  {
    id: '041_two_step_more',
    sql: `
      -- Browsers a person chose to trust after entering their two-step code, so it is not asked there for a while.
      CREATE TABLE trusted_browsers (
        token_hash text PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        user_agent text NOT NULL DEFAULT ''
      );
      CREATE INDEX trusted_browsers_user_idx ON trusted_browsers(user_id);

      -- Passkeys: a device signs in by itself, with a key that never leaves it. Only the public half is kept.
      CREATE TABLE passkeys (
        id text PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        public_key bytea NOT NULL,
        counter bigint NOT NULL DEFAULT 0,
        transports text[] NOT NULL DEFAULT '{}',
        name text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz
      );
      CREATE INDEX passkeys_user_idx ON passkeys(user_id);

      -- The challenge a browser must sign, kept for the few minutes a passkey prompt is open.
      CREATE TABLE webauthn_challenges (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid REFERENCES users(id) ON DELETE CASCADE,
        purpose text NOT NULL CHECK (purpose IN ('register', 'sign_in')),
        challenge text NOT NULL,
        expires_at timestamptz NOT NULL
      );
    `,
  },
  {
    id: '042_event_overrides',
    sql: `
      -- Single dates of a repeating event changed by themselves, each with the start it replaces.
      ALTER TABLE events ADD COLUMN overrides jsonb NOT NULL DEFAULT '[]';
    `,
  },
  {
    id: '043_contact_labels_and_groups',
    sql: `
      -- What each address and phone number is (home, work…), in the same order as the contact's own lists.
      ALTER TABLE contacts ADD COLUMN email_labels jsonb NOT NULL DEFAULT '[]';
      ALTER TABLE contacts ADD COLUMN phone_labels jsonb NOT NULL DEFAULT '[]';

      -- Named sets of contacts, each person's own, to write to all at once.
      CREATE TABLE contact_groups (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX contact_groups_name_idx ON contact_groups(user_id, lower(name));
      CREATE TABLE contact_group_members (
        group_id uuid NOT NULL REFERENCES contact_groups(id) ON DELETE CASCADE,
        contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        PRIMARY KEY (group_id, contact_id)
      );
    `,
  },
  {
    id: '044_dav',
    sql: `
      -- Passwords for apps that cannot do two-step sign-in, such as a phone's calendar syncing over CalDAV.
      -- Each is made by Dakiya, shown once, and kept only as a hash.
      CREATE TABLE app_passwords (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name text NOT NULL,
        token_hash text NOT NULL UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz
      );
      CREATE INDEX app_passwords_user_idx ON app_passwords(user_id);

      -- The file name a calendar or contacts app gave an entry it created, so it finds it under that name again.
      ALTER TABLE events ADD COLUMN dav_name text;
      CREATE UNIQUE INDEX events_dav_name_idx ON events(calendar_id, dav_name) WHERE dav_name IS NOT NULL;
      ALTER TABLE contacts ADD COLUMN dav_name text;
      CREATE UNIQUE INDEX contacts_own_dav_name_idx ON contacts(user_id, dav_name) WHERE dav_name IS NOT NULL AND user_id IS NOT NULL;
      CREATE UNIQUE INDEX contacts_book_dav_name_idx ON contacts(book_id, dav_name) WHERE dav_name IS NOT NULL AND book_id IS NOT NULL;
    `,
  },
  {
    id: '045_contacts_without_email',
    sql: `
      -- A phone's address book has people with only a number. They may now be kept, with no email ('');
      -- an address that is given is still kept once per address book.
      ALTER TABLE contacts DROP CONSTRAINT contacts_user_id_email_key;
      CREATE UNIQUE INDEX contacts_user_email_idx ON contacts(user_id, email) WHERE user_id IS NOT NULL AND email <> '';
      DROP INDEX contacts_book_email_idx;
      CREATE UNIQUE INDEX contacts_book_email_idx ON contacts(book_id, email) WHERE book_id IS NOT NULL AND email <> '';
    `,
  },
  {
    id: '046_contact_uid',
    sql: `
      -- The UID a contacts app gave a card, so the card it gets back is the one it sent.
      ALTER TABLE contacts ADD COLUMN uid text;
    `,
  },
  {
    id: '047_inbox_sections',
    sql: `
      -- Which section of the inbox a message belongs in: newsletter, receipt or notification; NULL for ordinary mail.
      ALTER TABLE emails ADD COLUMN category text;
      -- Inboxes have their headers read once more, so mail already there is sorted too.
      UPDATE mailboxes SET importance_checked = false WHERE role = 'inbox';
    `,
  },
  {
    id: '048_file_imports',
    sql: `
      -- An import may also come from a file (mbox, a single message, an Outlook data file) instead of an account.
      ALTER TABLE imports ALTER COLUMN from_account DROP NOT NULL;
      ALTER TABLE imports ADD COLUMN source_name text, ADD COLUMN source_kind text;
      -- What has been brought in from files, so importing the same file again copies nothing twice.
      CREATE TABLE file_imported_messages (
        to_account uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        message_key text NOT NULL,
        PRIMARY KEY (to_account, message_key)
      );
    `,
  },
  {
    id: '049_pgp',
    sql: `
      -- A user's OpenPGP key pair. The private key is stored locked with a passphrase the server never sees.
      CREATE TABLE pgp_keys (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        public_key text NOT NULL,
        private_key text NOT NULL,
        fingerprint text NOT NULL,
        -- The user's own addresses the key names, by which others on this server find it.
        addresses text[] NOT NULL DEFAULT '{}',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX pgp_keys_addresses_idx ON pgp_keys USING gin (addresses);
      -- Other people's public keys: saved by the user, or found where their owner published them.
      CREATE TABLE pgp_contact_keys (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        address text NOT NULL,
        public_key text NOT NULL,
        fingerprint text NOT NULL,
        source text NOT NULL,
        added_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, address)
      );
    `,
  },
  {
    id: '050_ai_usage',
    sql: `
      -- How many requests for AI help each person made each day, to hold them to the daily allowance.
      CREATE TABLE ai_usage (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        day date NOT NULL,
        count integer NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, day)
      );
    `,
  },
  {
    id: '051_search_index',
    sql: `
      -- Finds the other copies of a message, which a search across folders lists once.
      CREATE INDEX emails_account_message_idx ON emails(account_id, message_id);

      -- Tells the search index which accounts gained or lost mail, however it happened, once the change is committed.
      CREATE FUNCTION emails_changed() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('emails_changed', account_id::text) FROM (SELECT DISTINCT account_id FROM changed) c;
        RETURN NULL;
      END $$;
      CREATE TRIGGER emails_added AFTER INSERT ON emails REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION emails_changed();
      CREATE TRIGGER emails_removed AFTER DELETE ON emails REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION emails_changed();
    `,
  },
  {
    id: '052_reader_conversations',
    sql: `
      -- What each reader keeps for themselves about conversations and messages; nobody else who has the mailbox sees it.
      -- A conversation is known by its thread key in its account; a message by its Message-ID (or, lacking one, its id
      -- here), so a note stays with the message wherever it is moved.

      -- Conversations muted: they stay out of the reader's inbox, and new mail in them is not announced to them.
      CREATE TABLE muted_threads (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        thread_key text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, account_id, thread_key)
      );
      -- A note on a message.
      CREATE TABLE email_notes (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        message_key text NOT NULL,
        note text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, account_id, message_key)
      );
      -- Conversations merged into another: for this reader, thread_key is part of into_key, which is never itself merged.
      CREATE TABLE thread_merges (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        thread_key text NOT NULL,
        into_key text NOT NULL,
        PRIMARY KEY (user_id, account_id, thread_key)
      );
      CREATE INDEX thread_merges_into_idx ON thread_merges(user_id, account_id, into_key);
      -- A name the reader gave a conversation, shown to them in place of its subject.
      CREATE TABLE thread_names (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        thread_key text NOT NULL,
        subject text NOT NULL,
        PRIMARY KEY (user_id, account_id, thread_key)
      );
    `,
  },
  {
    id: '053_writing',
    sql: `
      -- Copies put on every message written from a sending address, as typed.
      ALTER TABLE identities ADD COLUMN auto_cc text NOT NULL DEFAULT '', ADD COLUMN auto_bcc text NOT NULL DEFAULT '';
      -- A draft asks for a read receipt and delivery reports when it is sent.
      ALTER TABLE drafts ADD COLUMN read_receipt boolean NOT NULL DEFAULT false, ADD COLUMN delivery_receipt boolean NOT NULL DEFAULT false;

      -- Read receipts asked for by mail the reader received, once answered: sent, or declined. By Message-ID, or the id here.
      CREATE TABLE receipt_answers (
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        message_key text NOT NULL,
        sent boolean NOT NULL,
        answered_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (account_id, message_key)
      );

      -- Files kept on Dakiya and sent as links. Only a hash of each link's secret part is kept; the file is on disk.
      CREATE TABLE shared_files (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash text NOT NULL UNIQUE,
        filename text NOT NULL,
        mime_type text NOT NULL,
        size_bytes bigint NOT NULL,
        stored_as text NOT NULL,
        downloads integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL
      );
      CREATE INDEX shared_files_user_idx ON shared_files(user_id, created_at DESC);
      CREATE INDEX shared_files_expiry_idx ON shared_files(expires_at);

      -- Messages kept on Dakiya and read there by following a link, until they expire. A password, when given, is kept as a hash.
      CREATE TABLE protected_messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash text NOT NULL UNIQUE,
        sender text NOT NULL,
        recipients text NOT NULL,
        subject text NOT NULL,
        body text NOT NULL,
        body_html text,
        password_hash text,
        failed_attempts integer NOT NULL DEFAULT 0,
        locked_until timestamptz,
        opened integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL
      );
      CREATE INDEX protected_messages_user_idx ON protected_messages(user_id, created_at DESC);
      CREATE INDEX protected_messages_expiry_idx ON protected_messages(expires_at);
    `,
  },
  {
    id: '054_link_secrets',
    sql: `
      -- The link itself, sealed with the server's key, so its writer can copy it again later. The hash beside it is what a visitor is checked against.
      ALTER TABLE shared_files ADD COLUMN link_sealed text;
      ALTER TABLE protected_messages ADD COLUMN link_sealed text;
    `,
  },  {
    id: '055_triage',
    sql: `
      -- People whose mail matters most to someone: marked in the list, gathered in a view, and announced even when
      -- only chosen mail is. An address, in lower case.
      CREATE TABLE vip_senders (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        value text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, value)
      );
      -- Messages someone means to answer, by Message-ID (or the id here), until they do or take them off.
      CREATE TABLE reply_later (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        message_key text NOT NULL,
        added_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, account_id, message_key)
      );
      -- Conversations someone asked to hear about, even while they hear only about chosen mail.
      CREATE TABLE followed_threads (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        thread_key text NOT NULL,
        PRIMARY KEY (user_id, account_id, thread_key)
      );
      -- Which new mail a person is told about, and the hours to keep quiet.
      ALTER TABLE users ADD COLUMN notify_mode text NOT NULL DEFAULT 'all' CHECK (notify_mode IN ('all', 'chosen', 'none'));
      ALTER TABLE users ADD COLUMN quiet_hours jsonb;
    `,
  },  {
    id: '056_rule_snooze',
    sql: `
      -- How long a rule snoozes matching mail that stays in the inbox: {"hours": n} or {"next": "tomorrow"} and the like.
      ALTER TABLE rules ADD COLUMN snooze jsonb;
    `,
  },  {
    id: '057_agents',
    sql: `
      -- Keys AI agents use to reach someone's mail over MCP, each limited to what its owner allowed: what it may do,
      -- and which accounts. Only a hash of each is kept; it is shown once, when made.
      CREATE TABLE agent_tokens (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name text NOT NULL,
        token_hash text NOT NULL UNIQUE,
        scopes text[] NOT NULL,
        account_ids uuid[],
        created_at timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz,
        expires_at timestamptz
      );
      CREATE INDEX agent_tokens_user_idx ON agent_tokens(user_id);
    `,
  },  {
    id: '058_calendar_links_contact_sync',
    sql: `
      -- A calendar kept in step with one published elsewhere, from its link (an .ics address, such as Google
      -- Calendar's "secret address in iCal format"). Its events are the link's, refreshed every so many minutes,
      -- and cannot be changed in Dakiya.
      ALTER TABLE calendars ADD COLUMN source_url text, ADD COLUMN source_refresh_minutes integer,
        ADD COLUMN source_synced_at timestamptz, ADD COLUMN source_error text, ADD COLUMN source_etag text;

      -- Address books elsewhere kept in step with a person's own contacts, both ways: over CardDAV (iCloud, Yahoo,
      -- a mail server's own) with a password, or Google's, signed in with Google. The secret is sealed with the server's key.
      CREATE TABLE contact_sources (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind text NOT NULL CHECK (kind IN ('carddav', 'google')),
        name text NOT NULL,
        server_url text NOT NULL,
        username text NOT NULL,
        secret_sealed text NOT NULL,
        -- The address books found there: [{href, name}].
        books jsonb NOT NULL DEFAULT '[]',
        last_sync_at timestamptz,
        last_error text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX contact_sources_user_idx ON contact_sources(user_id);

      -- A contact from a source: where it lives there, the version last seen, the card as it was (so what Dakiya does
      -- not show is kept when it is written back), and whether it was changed here since.
      ALTER TABLE contacts ADD COLUMN source_id uuid REFERENCES contact_sources(id) ON DELETE CASCADE,
        ADD COLUMN remote_book text, ADD COLUMN remote_href text, ADD COLUMN remote_etag text, ADD COLUMN remote_card text,
        ADD COLUMN dirty boolean NOT NULL DEFAULT false;
      -- The same person may be in two address books kept in step, as in a phone's: one address per book still, but
      -- the books are told apart.
      DROP INDEX contacts_user_email_idx;
      CREATE UNIQUE INDEX contacts_user_email_idx ON contacts(user_id, email) WHERE user_id IS NOT NULL AND email <> '' AND source_id IS NULL;
      CREATE UNIQUE INDEX contacts_source_href_idx ON contacts(source_id, remote_href) WHERE remote_href IS NOT NULL;
      CREATE INDEX contacts_source_idx ON contacts(source_id) WHERE source_id IS NOT NULL;

      -- Contacts deleted here that are still to be deleted from their source.
      CREATE TABLE contact_tombstones (
        source_id uuid NOT NULL REFERENCES contact_sources(id) ON DELETE CASCADE,
        href text NOT NULL,
        etag text,
        PRIMARY KEY (source_id, href)
      );

      -- However a synced contact is changed or deleted here (the app, a phone over CardDAV, an import), it is noted, so
      -- the next sync sends it back. The sync itself says so with the dakiya.syncing setting and is not noted.
      CREATE FUNCTION contacts_changed_here() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF coalesce(current_setting('dakiya.syncing', true), '') = 'on' THEN
          RETURN coalesce(NEW, OLD);
        END IF;
        IF TG_OP = 'UPDATE' THEN
          IF NEW.source_id IS NOT NULL AND (NEW.name, NEW.email, NEW.phone, NEW.company, NEW.notes, NEW.job_title, NEW.address, NEW.website,
              NEW.birthday, NEW.more_emails, NEW.more_phones, NEW.email_labels, NEW.phone_labels, NEW.photo)
            IS DISTINCT FROM (OLD.name, OLD.email, OLD.phone, OLD.company, OLD.notes, OLD.job_title, OLD.address, OLD.website,
              OLD.birthday, OLD.more_emails, OLD.more_phones, OLD.email_labels, OLD.phone_labels, OLD.photo) THEN
            NEW.dirty := true;
          END IF;
          RETURN NEW;
        END IF;
        IF OLD.source_id IS NOT NULL AND OLD.remote_href IS NOT NULL THEN
          INSERT INTO contact_tombstones (source_id, href, etag) VALUES (OLD.source_id, OLD.remote_href, OLD.remote_etag) ON CONFLICT DO NOTHING;
        END IF;
        RETURN OLD;
      END $$;
      CREATE TRIGGER contacts_edited BEFORE UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION contacts_changed_here();
      CREATE TRIGGER contacts_deleted AFTER DELETE ON contacts FOR EACH ROW EXECUTE FUNCTION contacts_changed_here();

      -- A sign-in with Google under way: the state Google hands back, and the secret half of PKCE.
      CREATE TABLE oauth_states (
        state text PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        verifier text NOT NULL,
        expires_at timestamptz NOT NULL
      );
    `,
  },
  {
    id: '059_mailbox_in_trash',
    sql: `
      -- A folder inside Trash: Outlook and some other servers delete a folder by moving it into Deleted Items, where
      -- it waits with its mail until that is emptied. Its mail counts as in Trash. Kept up to date by each sync.
      ALTER TABLE mailboxes ADD COLUMN in_trash boolean NOT NULL DEFAULT false;
      UPDATE mailboxes m SET in_trash = true WHERE m.role IS NULL AND EXISTS (
        SELECT 1 FROM mailboxes t WHERE t.account_id = m.account_id AND t.role = 'trash' AND starts_with(m.path, t.path || t.delimiter));
    `,
  },
  {
    id: '060_calendar_sync_default_book',
    sql: `
      -- Calendar accounts elsewhere kept in step both ways: over CalDAV with a password (iCloud, Yahoo, a mail
      -- server's own), Google's signed in with Google, or Microsoft's through its calendar API. The secret (a password
      -- or a refresh token) is sealed with the server's key.
      CREATE TABLE calendar_sources (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind text NOT NULL CHECK (kind IN ('caldav', 'google', 'microsoft')),
        name text NOT NULL,
        server_url text NOT NULL,
        username text NOT NULL,
        secret_sealed text NOT NULL,
        last_sync_at timestamptz,
        last_error text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX calendar_sources_user_idx ON calendar_sources(user_id);

      -- Each calendar found there is one of the person's own calendars, tied to where it lives there. One the account
      -- may only look at there is only looked at here.
      ALTER TABLE calendars ADD COLUMN sync_source_id uuid REFERENCES calendar_sources(id) ON DELETE CASCADE,
        ADD COLUMN remote_href text, ADD COLUMN remote_writable boolean NOT NULL DEFAULT true;
      CREATE UNIQUE INDEX calendars_source_href_idx ON calendars(sync_source_id, remote_href) WHERE sync_source_id IS NOT NULL;

      -- An event of such a calendar: where it lives there, the version last seen, the event as it was there (so what
      -- Dakiya does not show is kept when it is written back), and whether it was changed here since.
      ALTER TABLE events ADD COLUMN remote_href text, ADD COLUMN remote_etag text, ADD COLUMN remote_data text,
        ADD COLUMN dirty boolean NOT NULL DEFAULT false;
      CREATE UNIQUE INDEX events_remote_href_idx ON events(calendar_id, remote_href) WHERE remote_href IS NOT NULL;

      -- Events deleted here (or moved out of a kept calendar) that are still to be deleted there.
      CREATE TABLE event_tombstones (
        source_id uuid NOT NULL REFERENCES calendar_sources(id) ON DELETE CASCADE,
        href text NOT NULL,
        PRIMARY KEY (source_id, href)
      );

      -- However an event of a kept calendar is made, changed, moved or deleted here (the app, a phone over CalDAV, an
      -- import, an answered invitation), it is noted for the next sync. The sync itself says so and is not noted.
      CREATE FUNCTION events_changed_here() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        kept_new uuid;
        kept_old uuid;
      BEGIN
        IF coalesce(current_setting('dakiya.syncing', true), '') = 'on' THEN
          RETURN coalesce(NEW, OLD);
        END IF;
        IF TG_OP IN ('UPDATE', 'DELETE') THEN
          SELECT sync_source_id INTO kept_old FROM calendars WHERE id = OLD.calendar_id;
        END IF;
        IF TG_OP IN ('INSERT', 'UPDATE') THEN
          SELECT sync_source_id INTO kept_new FROM calendars WHERE id = NEW.calendar_id;
        END IF;
        IF TG_OP = 'INSERT' THEN
          NEW.dirty := kept_new IS NOT NULL;
          RETURN NEW;
        END IF;
        IF TG_OP = 'DELETE' THEN
          IF kept_old IS NOT NULL AND OLD.remote_href IS NOT NULL THEN
            INSERT INTO event_tombstones (source_id, href) VALUES (kept_old, OLD.remote_href) ON CONFLICT DO NOTHING;
          END IF;
          RETURN OLD;
        END IF;
        IF NEW.calendar_id IS DISTINCT FROM OLD.calendar_id THEN
          -- Moved to another calendar: gone from the old one there, and new in the new one.
          IF kept_old IS NOT NULL AND OLD.remote_href IS NOT NULL THEN
            INSERT INTO event_tombstones (source_id, href) VALUES (kept_old, OLD.remote_href) ON CONFLICT DO NOTHING;
          END IF;
          NEW.remote_href := NULL;
          NEW.remote_etag := NULL;
          NEW.remote_data := NULL;
          NEW.dirty := kept_new IS NOT NULL;
        ELSIF kept_new IS NOT NULL AND (NEW.title, NEW.starts_at, NEW.ends_at, NEW.all_day, NEW.location, NEW.notes, NEW.repeat,
            NEW.skipped, NEW.overrides, NEW.reminder_minutes, NEW.attendees)
          IS DISTINCT FROM (OLD.title, OLD.starts_at, OLD.ends_at, OLD.all_day, OLD.location, OLD.notes, OLD.repeat,
            OLD.skipped, OLD.overrides, OLD.reminder_minutes, OLD.attendees) THEN
          NEW.dirty := true;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER events_kept_in_step BEFORE INSERT OR UPDATE OR DELETE ON events FOR EACH ROW EXECUTE FUNCTION events_changed_here();

      -- What a sign-in with Google is for: contacts or calendars.
      ALTER TABLE oauth_states ADD COLUMN purpose text NOT NULL DEFAULT 'contacts';

      -- Where a person's new contacts go when no address book is chosen: one kept in step elsewhere, a shared book, or
      -- (both empty) their own contacts in Dakiya.
      ALTER TABLE users ADD COLUMN default_contact_source_id uuid REFERENCES contact_sources(id) ON DELETE SET NULL,
        ADD COLUMN default_address_book_id uuid REFERENCES address_books(id) ON DELETE SET NULL;
    `,
  },
  {
    id: '061_mailbox_calendar_off',
    sql: `
      -- A Microsoft mailbox's calendar is connected by itself, from the mailbox's own sign-in, unless the person
      -- disconnected it: then it stays off until they connect it again.
      ALTER TABLE accounts ADD COLUMN calendar_off boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '062_synced_event_guests',
    sql: `
      -- Guests, organisers and one's own answer are now read from calendars kept in step: every event of theirs is
      -- read again at the next sync. Forgetting the version seen changes nothing about the event itself.
      UPDATE events SET remote_etag = NULL WHERE calendar_id IN (SELECT id FROM calendars WHERE sync_source_id IS NOT NULL);
    `,
  },
  {
    id: '063_calendar_quick_checks_push',
    sql: `
      -- What a kept calendar said of itself at the last sync (CalDAV's ctag or sync-token; for Microsoft, its most
      -- recently changed event), so a check every minute can tell cheaply whether anything changed there.
      ALTER TABLE calendars ADD COLUMN remote_ctag text;
      -- Microsoft tells Dakiya of changes the moment they happen, when Dakiya has a public https address: the
      -- subscription, until when it lasts, and the secret Microsoft says back, so a notification can be trusted.
      ALTER TABLE calendars ADD COLUMN push_id text, ADD COLUMN push_secret text, ADD COLUMN push_expires timestamptz;
      CREATE INDEX calendars_push_idx ON calendars(push_id) WHERE push_id IS NOT NULL;
    `,
  },
  {
    id: '064_microsoft_contacts',
    sql: `
      -- Microsoft's contacts, through its own API (Microsoft offers no CardDAV), signed in with Microsoft.
      ALTER TABLE contact_sources DROP CONSTRAINT contact_sources_kind_check;
      ALTER TABLE contact_sources ADD CONSTRAINT contact_sources_kind_check CHECK (kind IN ('carddav', 'google', 'microsoft'));
      -- A Microsoft mailbox's contacts are connected by themselves, from its own sign-in, unless disconnected on purpose.
      ALTER TABLE accounts ADD COLUMN contacts_off boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '065_contact_quick_checks',
    sql: `
      -- For address books kept in step: what each said of itself at the last sync (its ctag or sync-token), by its
      -- address, for the checks every minute. Only if missing: an early copy of 063 added it already.
      ALTER TABLE contact_sources ADD COLUMN IF NOT EXISTS ctags jsonb NOT NULL DEFAULT '{}';
    `,
  },
  {
    id: '066_account_permissions',
    sql: `
      -- Connecting calendars and address books elsewhere is now allowed by itself. Roles that could change their calendar
      -- or contacts keep doing what they did; the others are not given it.
      UPDATE roles SET permissions = permissions || jsonb_build_object(
        'calendar_accounts', CASE WHEN permissions ->> 'calendar' = 'edit' THEN 'edit' ELSE 'none' END,
        'contact_accounts', CASE WHEN permissions ->> 'contacts' = 'edit' THEN 'edit' ELSE 'none' END)
      WHERE NOT built_in;
    `,
  },
  {
    id: '067_oauth_state_data',
    sql: `
      -- What a sign-in elsewhere was started with (a Yahoo mailbox's name and colour, say), kept until it comes back.
      ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS data jsonb;
    `,
  },
  {
    id: '068_events_by_calendar',
    sql: `
      -- Events of calendars kept in step elsewhere belong to no one person, so the index by person does not find them;
      -- the calendar and its events by time are read on every page of the calendar and every sync.
      CREATE INDEX IF NOT EXISTS events_calendar_time_idx ON events(calendar_id, starts_at);
    `,
  },
  {
    id: '069_role_ai',
    sql: `
      -- Which AI service and model help a role's users: null for the one in use for everyone, {"provider": null} for
      -- none, or a service with its own model and daily allowance.
      ALTER TABLE roles ADD COLUMN ai jsonb;
    `,
  },
  {
    id: '070_main_account',
    sql: `
      -- The account a person's new mail goes out from when they are not looking at one account in particular.
      ALTER TABLE users ADD COLUMN main_account_id uuid REFERENCES accounts(id) ON DELETE SET NULL;
    `,
  },
  {
    id: '071_emails_received_idx',
    sql: `
      -- The newest messages across folders and accounts, as a conversation list starts from, without sorting them all.
      CREATE INDEX IF NOT EXISTS emails_received_idx ON emails (received_at DESC, id);
    `,
  },
  {
    id: '072_no_jit',
    sql: `
      -- Postgres compiles a query it guesses is costly; for the mail lists that compiling took seconds, far longer
      -- than running them. Dakiya's queries are short, so it is turned off for this database.
      DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET jit = off', current_database()); END $$;
    `,
  },
  {
    id: '073_preview_cut_codes',
    sql: `
      -- Previews made before cut-off HTML codes were dropped could end in one ("Notice &#84").
      UPDATE emails SET preview = regexp_replace(preview, '\\s*&#(x[0-9a-fA-F]{0,6}|[0-9]{0,7})$', '')
      WHERE preview ~ '&#(x[0-9a-fA-F]{0,6}|[0-9]{0,7})$';
    `,
  },
  {
    id: '074_bimi',
    sql: `
      -- The sender's domain when the user's mail server found the message passed DMARC for it: such mail may show
      -- the sender's BIMI logo.
      ALTER TABLE emails ADD COLUMN IF NOT EXISTS verified_domain text;
      CREATE INDEX IF NOT EXISTS emails_verified_domain_idx ON emails (verified_domain) WHERE verified_domain IS NOT NULL;
      -- Senders' logos as found and cleaned, or why there is none, and when that was last asked.
      CREATE TABLE IF NOT EXISTS bimi_logos (
        domain text PRIMARY KEY,
        svg text,
        problem text,
        checked_at timestamptz NOT NULL DEFAULT now()
      );
      -- Every folder reads its messages' headers once more, so mail already kept learns whether it passed DMARC.
      UPDATE mailboxes SET importance_checked = false;
    `,
  },
  {
    id: '075_event_attachments',
    sql: `
      -- Files attached to an event. Dakiya keeps the bytes of those added here or read from a calendar file; one in a
      -- Microsoft calendar is known by Microsoft's id and fetched from there when opened; one given as a link has only it.
      CREATE TABLE IF NOT EXISTS event_attachments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        name text NOT NULL,
        content_type text NOT NULL DEFAULT 'application/octet-stream',
        size integer NOT NULL DEFAULT 0,
        content bytea,
        url text,
        remote_id text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS event_attachments_event_idx ON event_attachments (event_id, created_at);
      -- Whether an event's attachments there have been read. Until they are, writing the event back keeps the
      -- server's own, so a change made here before the next sync cannot drop them.
      ALTER TABLE events ADD COLUMN IF NOT EXISTS attachments_read boolean NOT NULL DEFAULT false;
      -- Every kept calendar's events are read again at the next sync, so their attachments are learned.
      UPDATE events SET remote_etag = NULL WHERE calendar_id IN (SELECT id FROM calendars WHERE sync_source_id IS NOT NULL);
    `,
  },
  {
    id: '076_sender_pictures',
    sql: `
      -- The picture beside a sender, chosen on the web and followed on every device: brand logos (BIMI) shown or not,
      -- and which comes first when there is also a photo in contacts.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS brand_logos boolean NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS picture_order text NOT NULL DEFAULT 'contact';
    `,
  },
  {
    id: '077_block_to_trash',
    sql: `
      -- A sender blocked from Spam, whose mail already lands there, is one never to see again: their mail goes to Trash.
      ALTER TABLE sender_lists ADD COLUMN IF NOT EXISTS to_trash boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '078_account_photos',
    sql: `
      -- An account's own picture, shown for it in Dakiya. Kept apart so listing accounts leaves the pictures where they are.
      CREATE TABLE account_photos (
        account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        photo text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: '079_phone_notifications',
    sql: `
      -- Phones running the Dakiya app, woken through Firebase. A token belongs to whoever signed in on that phone last.
      CREATE TABLE device_tokens (
        token text PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at timestamptz NOT NULL DEFAULT now(),
        seen_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX device_tokens_user_idx ON device_tokens (user_id);
      -- What a notification says, fetched by the app with its own sign-in: only the id goes through Google. Kept a day.
      CREATE TABLE notifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        body jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX notifications_created_idx ON notifications (created_at);
      -- Mail accounts a person hears nothing about, by id.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS muted_accounts jsonb NOT NULL DEFAULT '[]';
    `,
  },
  {
    id: '080_notification_upkeep',
    sql: `
      -- Messages a phone was told about, so the notification is taken back once the message is read or moved anywhere.
      CREATE TABLE notified_emails (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email_id uuid NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, email_id)
      );
      CREATE INDEX notified_emails_created_idx ON notified_emails (created_at);
      -- Whoever has the account has been told it has not synced for hours; cleared once it syncs again.
      ALTER TABLE accounts ADD COLUMN IF NOT EXISTS stale_told boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '081_send_and_delete_permissions',
    sql: `
      -- Sending and deleting mail became permissions of their own: every role that could write mail keeps both.
      UPDATE roles SET permissions = permissions || '{"mail_send":"edit","mail_delete":"edit"}'::jsonb
      WHERE NOT built_in AND permissions->>'mail' = 'edit';
    `,
  },
  {
    id: '082_pgp_key_trust',
    sql: `
      -- The key first found online for an address, per person, and whether they compared its fingerprint with its
      -- owner. A different key found later is shown as changed, never taken over quietly.
      CREATE TABLE pgp_key_trust (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        address text NOT NULL,
        fingerprint text NOT NULL,
        checked boolean NOT NULL DEFAULT false,
        first_seen timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, address)
      );
    `,
  },
  {
    id: '083_device_token_session',
    sql: `
      -- The sign-in a phone registered with. Another person may take the phone's token over only once that sign-in
      -- has ended (signed out, expired), so a token learned elsewhere cannot divert someone's notifications.
      ALTER TABLE device_tokens ADD COLUMN session_hash text;
    `,
  },
  {
    id: '084_tags',
    sql: `
      -- Each person's tags: a name and colour of their own, and the IMAP keyword that marks the mail.
      CREATE TABLE tags (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name text NOT NULL,
        keyword text NOT NULL,
        color text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (user_id, keyword)
      );
      -- The tags on each message, as its mail server keeps them. Read for mail already cached on the next sync.
      ALTER TABLE emails ADD COLUMN keywords text[] NOT NULL DEFAULT '{}';
      CREATE INDEX emails_keywords_idx ON emails USING gin (keywords);
      ALTER TABLE mailboxes ADD COLUMN keywords_checked boolean NOT NULL DEFAULT false;
      -- Tags on mail in folders whose server keeps no keywords, by Message-ID (else the message's id here), so they
      -- follow a message between folders. Everyone who has the mailbox sees them, as they would keywords.
      CREATE TABLE email_tags (
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        message_key text NOT NULL,
        keyword text NOT NULL,
        PRIMARY KEY (account_id, message_key, keyword)
      );
      -- What a rule tags the mail it matches with.
      ALTER TABLE rules ADD COLUMN tags jsonb NOT NULL DEFAULT '[]';
    `,
  },
  {
    id: '085_conversations',
    sql: `
      -- The Message-IDs a message answers and refers to, oldest first, so a reply to it can carry the whole chain.
      ALTER TABLE emails ADD COLUMN refs text[] NOT NULL DEFAULT '{}';

      -- The conversations of mailboxes that belong to the organisation, with an id of Dakiya's own: what the team
      -- does with a conversation (who has it, whether it is done, its notes) hangs off this, not off any one message,
      -- so it stays put when other mail apps move, copy or delete the mail.
      CREATE TABLE conversations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        created_at timestamptz NOT NULL DEFAULT now(),
        -- Where it went when merged into another; anything still pointing here follows on.
        merged_into uuid REFERENCES conversations(id) ON DELETE SET NULL,
        -- The mail server's own id for it (Gmail's X-GM-THRID): a hint for matching, never the key.
        server_thread_id text,
        -- When someone outside last wrote in it, and when the mailbox last answered.
        last_inbound_at timestamptz,
        last_outbound_at timestamptz
      );
      CREATE INDEX conversations_account_idx ON conversations (account_id);
      CREATE INDEX conversations_server_thread_idx ON conversations (account_id, server_thread_id) WHERE server_thread_id IS NOT NULL;

      -- Every message of those conversations ever seen, by Message-ID (or, without one, the server's id or a key made
      -- from what it says), in whichever folders it is, kept after it is gone so a late reply still finds its place.
      -- A placeholder is an id another message referred to that has not arrived (yet).
      CREATE TABLE conversation_messages (
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        message_key text NOT NULL,
        conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        placeholder boolean NOT NULL DEFAULT false,
        first_seen_at timestamptz NOT NULL DEFAULT now(),
        -- in: from outside; out: from the mailbox; auto: a machine's answer (out-of-office, bounce).
        direction text CHECK (direction IN ('in', 'out', 'auto')),
        -- Who sent it from Dakiya, whatever the message shows.
        sent_by uuid REFERENCES users(id) ON DELETE SET NULL,
        PRIMARY KEY (account_id, message_key)
      );
      CREATE INDEX conversation_messages_conversation_idx ON conversation_messages (conversation_id);

      -- The mail already kept: one conversation for each of today's, every message in it, and its root as a
      -- placeholder when that message is not here. The id is made from the account and key, so it is the same however
      -- often this runs.
      INSERT INTO conversations (id, account_id, created_at, last_inbound_at, last_outbound_at)
      SELECT md5(e.account_id::text || '/' || e.thread_key)::uuid, e.account_id, min(e.received_at),
        max(e.received_at) FILTER (WHERE NOT mine), max(e.received_at) FILTER (WHERE mine)
      FROM (
        SELECT e.*, EXISTS (SELECT 1 FROM identities i WHERE i.account_id = e.account_id AND lower(i.address) = lower(e.from_addrs->0->>'address')) AS mine
        FROM emails e JOIN accounts a ON a.id = e.account_id WHERE a.user_id IS NULL
      ) e
      GROUP BY e.account_id, e.thread_key;

      INSERT INTO conversation_messages (account_id, message_key, conversation_id, first_seen_at, direction)
      SELECT DISTINCT ON (e.account_id, e.message_id) e.account_id, e.message_id, md5(e.account_id::text || '/' || e.thread_key)::uuid, e.received_at,
        CASE WHEN EXISTS (SELECT 1 FROM identities i WHERE i.account_id = e.account_id AND lower(i.address) = lower(e.from_addrs->0->>'address')) THEN 'out' ELSE 'in' END
      FROM emails e JOIN accounts a ON a.id = e.account_id
      WHERE a.user_id IS NULL AND e.message_id IS NOT NULL
      ORDER BY e.account_id, e.message_id, e.received_at;

      INSERT INTO conversation_messages (account_id, message_key, conversation_id, placeholder)
      SELECT DISTINCT e.account_id, e.thread_key, md5(e.account_id::text || '/' || e.thread_key)::uuid, true
      FROM emails e JOIN accounts a ON a.id = e.account_id
      WHERE a.user_id IS NULL AND e.thread_key LIKE '<%'
      ON CONFLICT DO NOTHING;
    `,
  },
  {
    id: '086_conversation_state',
    sql: `
      -- What each message is known by in its conversation (see conversation_messages), kept with it.
      ALTER TABLE emails ADD COLUMN message_key text;
      UPDATE emails SET message_key = message_id WHERE message_id IS NOT NULL;

      -- From when a mailbox's conversations are taken up by its team: older mail is left where it is, not queued.
      ALTER TABLE accounts ADD COLUMN team_since timestamptz NOT NULL DEFAULT now();

      -- Where the team stands with a conversation: open or done, and who has it. A row exists once the team takes it
      -- up: new mail from outside, or someone assigning it or marking it done.
      CREATE TABLE conversation_state (
        conversation_id uuid PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
        status_at timestamptz NOT NULL DEFAULT now(),
        status_by uuid REFERENCES users(id) ON DELETE SET NULL,
        assignee_id uuid REFERENCES users(id) ON DELETE SET NULL,
        assigned_at timestamptz,
        assigned_by uuid REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX conversation_state_assignee_idx ON conversation_state (assignee_id, status);

      -- What happened to a conversation, one line each, shown between its messages.
      CREATE TABLE conversation_events (
        id bigserial PRIMARY KEY,
        conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        at timestamptz NOT NULL DEFAULT now(),
        actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
        verb text NOT NULL,
        data jsonb NOT NULL DEFAULT '{}'
      );
      CREATE INDEX conversation_events_conversation_idx ON conversation_events (conversation_id, at);
    `,
  },
  {
    id: '087_draft_mark_done',
    sql: `
      -- A reply from a team mailbox held back for undo or sent later: its conversation is done once it has gone.
      ALTER TABLE drafts ADD COLUMN mark_done boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '089_draft_team_seen',
    sql: `
      -- A reply from a team mailbox held back for undo or sent later: when its writer last looked at the conversation,
      -- as the server's clock said it (to the microsecond). It waits as a draft if anything came in since.
      ALTER TABLE drafts ADD COLUMN team_seen text;
    `,
  },
  {
    id: '090_team_settings',
    sql: `
      -- What each person hears of each mailbox of the organisation's they have: all, smart, mentions or off, by
      -- account id. One not listed takes its default from what they may do there.
      ALTER TABLE users ADD COLUMN team_notify jsonb NOT NULL DEFAULT '{}';
      -- The name shown on replies a person sends from a team mailbox, when the mailbox says who sent them.
      ALTER TABLE users ADD COLUMN reply_name text;

      -- Saying who sent a reply from a mailbox of the organisation's: in a line at the top of the signature, in the
      -- name the mail comes from, both, or not at all. Never in a Sender header, never in Reply-To.
      ALTER TABLE accounts ADD COLUMN attribution text NOT NULL DEFAULT 'off' CHECK (attribution IN ('off', 'signature', 'display_name', 'both'));
      ALTER TABLE accounts ADD COLUMN attribution_template text NOT NULL DEFAULT '{mailbox} – {name}';

      -- Conversations of a team mailbox merged for everyone: what each person's view applies, now and when they
      -- are given the mailbox later.
      CREATE TABLE team_thread_merges (
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        thread_key text NOT NULL,
        into_key text NOT NULL,
        PRIMARY KEY (account_id, thread_key)
      );
      -- The conversation a message was in before its conversation was merged into another, to separate them again.
      ALTER TABLE conversation_messages ADD COLUMN merged_from uuid REFERENCES conversations(id) ON DELETE SET NULL;
    `,
  },
  {
    id: '091_email_message_key_index',
    sql: `
      -- Finding a team conversation's messages, wherever they are kept: every team view and count does it.
      CREATE INDEX emails_account_message_key_idx ON emails (account_id, message_key);
    `,
  },
  {
    id: '088_team_notes',
    sql: `
      -- What the team says to itself about a conversation, between its messages; the mail's sender never sees it.
      -- A deleted note keeps its row, emptied, so the trail says who took it away.
      CREATE TABLE conversation_notes (
        id bigserial PRIMARY KEY,
        conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        author_id uuid REFERENCES users(id) ON DELETE SET NULL,
        body text NOT NULL,
        -- Who it names, and where: [{"userId", "offset", "length"}], so a name is never read back out of the text.
        mentions jsonb NOT NULL DEFAULT '[]',
        created_at timestamptz NOT NULL DEFAULT now(),
        edited_at timestamptz,
        deleted_at timestamptz,
        deleted_by uuid REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX conversation_notes_conversation_idx ON conversation_notes (conversation_id, created_at);

      -- Each person a note names, and whether they have seen it since: the Mentions list.
      CREATE TABLE note_mentions (
        note_id bigint NOT NULL REFERENCES conversation_notes(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        seen_at timestamptz,
        PRIMARY KEY (note_id, user_id)
      );
      CREATE INDEX note_mentions_user_idx ON note_mentions (user_id, seen_at);

      -- Who hears of new notes in a conversation: whoever wrote one or was named in one, or chose to. Muted: chose not to.
      CREATE TABLE conversation_followers (
        conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        muted boolean NOT NULL DEFAULT false,
        PRIMARY KEY (conversation_id, user_id)
      );
    `,
  },
  {
    // 092 to 097 (ticket numbers and Support) were set aside on 2026-10-27, before Dakiya was published; their tables
    // stay where they ran. What the code now reads is put back as it knows it: a Lead is Full access again, and a
    // conversation waiting on its customer is open.
    id: '098_support_set_aside',
    sql: `
      UPDATE account_grants SET level = 'full' WHERE level = 'lead';
      UPDATE account_group_grants SET level = 'full' WHERE level = 'lead';
      UPDATE conversation_state SET status = 'open' WHERE status = 'pending';
    `,
  },
  {
    id: '099_site_icons',
    sql: `
      -- Organisations' website icons, for verified senders without a BIMI logo: the picture, or why there is none,
      -- and when that was last asked. By organisational domain (example.com for em.example.com).
      CREATE TABLE site_icons (
        domain text PRIMARY KEY,
        type text,
        bytes bytea,
        size integer,
        problem text,
        checked_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: '100_sender_picture_sources',
    sql: `
      -- Where each person's sender pictures come from, in the order tried: [{"id": "contact", "on": true}, …].
      -- Empty means the default order; the older brand_logos and picture_order are read once to start it.
      ALTER TABLE users ADD COLUMN picture_sources jsonb NOT NULL DEFAULT '[]';
      UPDATE users SET picture_sources = CASE
        WHEN NOT brand_logos THEN '[{"id":"contact","on":true},{"id":"domain","on":true},{"id":"bimi","on":false},{"id":"website","on":false},{"id":"simpleicons","on":false}]'::jsonb
        WHEN picture_order = 'logo' THEN '[{"id":"domain","on":true},{"id":"bimi","on":true},{"id":"website","on":true},{"id":"simpleicons","on":true},{"id":"contact","on":true}]'::jsonb
        ELSE '[]'::jsonb END;
      -- A picture a person set for a whole domain, for mail from it that passed DMARC.
      CREATE TABLE domain_pictures (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        domain text NOT NULL,
        type text NOT NULL,
        bytes bytea NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, domain)
      );
      -- Gravatar pictures by the SHA-256 of the address, or none found, and when asked.
      CREATE TABLE gravatars (
        hash text PRIMARY KEY,
        type text,
        bytes bytea,
        checked_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: '101_user_language',
    sql: `
      -- The language each person's app last said it uses (en, fr, hi, pa), for the mail the server writes them.
      ALTER TABLE users ADD COLUMN language text;
    `,
  },
  {
    id: '102_smime',
    sql: `
      -- A person's own S/MIME certificates, each with its chain and its private key sealed with the server's secret.
      CREATE TABLE smime_keys (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emails text[] NOT NULL,
        subject text NOT NULL,
        cert_pem text NOT NULL,
        chain_pem text NOT NULL DEFAULT '',
        key_sealed text NOT NULL,
        not_after timestamptz NOT NULL,
        fingerprint text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (user_id, fingerprint)
      );
      -- Others' certificates, to encrypt to them: learned from their signed mail or given by hand. Each person's own.
      CREATE TABLE smime_certs (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email text NOT NULL,
        cert_pem text NOT NULL,
        not_after timestamptz NOT NULL,
        fingerprint text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, email)
      );
      -- Whether to sign and encrypt what is sent from an address, unless the message says otherwise.
      ALTER TABLE identities ADD COLUMN smime_sign boolean NOT NULL DEFAULT false,
        ADD COLUMN smime_encrypt boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '103_google_sign_in',
    sql: `
      -- Signing in to Dakiya with Google, once a person has linked their Google account: matched by Google's own
      -- unchanging id for them, never by the address, which a Google account can change.
      ALTER TABLE users ADD COLUMN google_sub text UNIQUE, ADD COLUMN google_email text;
      -- A sign-in with Google starts before anyone is signed in.
      ALTER TABLE oauth_states ALTER COLUMN user_id DROP NOT NULL;
    `,
  },
  {
    id: '104_smime_permission',
    sql: `
      -- S/MIME became an area of its own in a role; every role that held mail already had it.
      UPDATE roles SET permissions = permissions || '{"smime":"edit"}'::jsonb
      WHERE NOT built_in AND coalesce(permissions->>'mail', 'none') <> 'none';
    `,
  },
  {
    id: '105_user_smime_off',
    sql: `
      -- S/MIME turned off for one person by an administrator, whatever their role allows; their certificates stay.
      ALTER TABLE users ADD COLUMN smime_off boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '106_device_tokens_per_person',
    sql: `
      -- A phone may hold several people's sign-ins, as a browser does: its token is registered once for each of them.
      ALTER TABLE device_tokens DROP CONSTRAINT device_tokens_pkey;
      ALTER TABLE device_tokens ADD PRIMARY KEY (token, user_id);
    `,
  },
  {
    id: '107_smime_revocation',
    sql: `
      -- What certificates' authorities last said of them (good, revoked, or could not tell), by fingerprint, and when to
      -- ask again. Revoked stays revoked.
      CREATE TABLE smime_revocation (
        fingerprint text PRIMARY KEY,
        status text NOT NULL CHECK (status IN ('good', 'revoked', 'unknown')),
        how text,
        checked_at timestamptz NOT NULL DEFAULT now(),
        recheck_at timestamptz NOT NULL
      );
    `,
  },
  {
    id: '108_draft_smime',
    sql: `
      -- Signing and encrypting chosen for one message, kept with its draft so a message sent later or held back for
      -- undo goes as chosen. Null: as its sending address is set to.
      ALTER TABLE drafts ADD COLUMN smime_sign boolean, ADD COLUMN smime_encrypt boolean;
    `,
  },
  {
    id: '109_directory',
    sql: `
      -- People who sign in with an organisation's directory (LDAP): the entry's lasting id (entryUUID, objectGUID…),
      -- where it was last found, and whether it was the directory that disabled them, so it can enable them again.
      ALTER TABLE users ADD COLUMN directory_id text UNIQUE, ADD COLUMN directory_dn text,
        ADD COLUMN disabled_by_directory boolean NOT NULL DEFAULT false;
      -- Memberships the directory's groups gave, which it takes back; those given by hand stay.
      ALTER TABLE group_members ADD COLUMN from_directory boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '110_directory_address_book',
    sql: `
      -- A shared address book the directory keeps: its people, brought up to date with it, read-only for everyone.
      ALTER TABLE address_books ADD COLUMN directory boolean NOT NULL DEFAULT false;
      ALTER TABLE contacts ADD COLUMN directory_id text;
      CREATE UNIQUE INDEX contacts_book_directory_idx ON contacts(book_id, directory_id) WHERE directory_id IS NOT NULL;
      -- As before, except that nobody has more than "view" of a book the directory keeps, however it was given.
      CREATE OR REPLACE VIEW address_book_access AS
        SELECT every.book_id, every.user_id, CASE WHEN b.directory THEN 'view' ELSE (ARRAY['view', 'edit'])[max(every.rank)] END AS level FROM (
          SELECT book_id, user_id, array_position(ARRAY['view', 'edit'], level) AS rank FROM address_book_grants
          UNION ALL
          SELECT g.book_id, m.user_id, array_position(ARRAY['view', 'edit'], g.level)
          FROM address_book_group_grants g JOIN group_members m ON m.group_id = g.group_id
        ) every JOIN address_books b ON b.id = every.book_id
        GROUP BY every.book_id, every.user_id, b.directory;
    `,
  },
  {
    id: '111_user_photos',
    sql: `
      -- A person's own picture, shown beside their sign-in. Kept apart so reading users leaves the pictures where they are.
      CREATE TABLE user_photos (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        photo text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: '112_directory_user_photos',
    sql: `
      -- Beside the picture a person chose, the one their directory has of them: the settings say which is shown.
      ALTER TABLE user_photos ADD COLUMN source text NOT NULL DEFAULT 'own' CHECK (source IN ('own', 'directory'));
      ALTER TABLE user_photos DROP CONSTRAINT user_photos_pkey;
      ALTER TABLE user_photos ADD PRIMARY KEY (user_id, source);
    `,
  },
  {
    id: '113_original_message_id',
    sql: `
      -- Microsoft gives what is sent through it a new Message-ID and keeps the one it was sent with in a header: kept,
      -- so a message Dakiya sent is still found by the id Dakiya gave it (follow-up reminders).
      ALTER TABLE emails ADD COLUMN original_message_id text;
      CREATE INDEX emails_original_message_id_idx ON emails(account_id, original_message_id) WHERE original_message_id IS NOT NULL;
    `,
  },
  {
    id: '114_directory_mailbox',
    sql: `
      -- A mailbox connected by the organisation's directory, with the person's directory password, kept up to date at
      -- each sign-in; and whether the person removed it, so it is not connected again.
      ALTER TABLE accounts ADD COLUMN directory_mailbox boolean NOT NULL DEFAULT false;
      ALTER TABLE users ADD COLUMN directory_mailbox_off boolean NOT NULL DEFAULT false;
    `,
  },
  {
    id: '115_smime_in_browser',
    sql: `
      -- An S/MIME key its owner keeps in a browser only: the server holds its certificate, never the key (key_sealed
      -- is then empty). A message to be sent later keeps the content the browser signed and its signature, as
      -- the server cannot sign it when its time comes.
      ALTER TABLE smime_keys ADD COLUMN in_browser boolean NOT NULL DEFAULT false;
      ALTER TABLE drafts ADD COLUMN smime_entity bytea, ADD COLUMN smime_signature bytea;
    `,
  },
  {
    id: '116_split_conversations',
    sql: `
      -- A message split out of its conversation by a reader, with the replies to it (those that refer to it, now and
      -- later): for them they make a conversation of their own, known as 'split:' || message_key, which can be
      -- merged, named and muted like any other. from_key is the thread key of the conversation it left, where its
      -- messages are kept; message_key is as personal.ts's messageKey (its Message-ID, else its id here).
      CREATE TABLE thread_splits (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        message_key text NOT NULL,
        from_key text NOT NULL,
        PRIMARY KEY (user_id, account_id, message_key)
      );
      CREATE INDEX thread_splits_from_idx ON thread_splits(user_id, account_id, from_key);
      -- Splits in a team mailbox made for everyone: what each person's view applies, now and when they are given the
      -- mailbox later; and the team's conversation the messages went to, and the one they came from, to put back.
      CREATE TABLE team_thread_splits (
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        message_key text NOT NULL,
        from_key text NOT NULL,
        conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
        from_conversation uuid REFERENCES conversations(id) ON DELETE SET NULL,
        PRIMARY KEY (account_id, message_key)
      );
    `,
  },
  {
    id: '117_team_read_state',
    sql: `
      -- In a mailbox of the organisation's, read or unread is each person's own. A message starts as it arrived
      -- (unread, unless it was already read: sent by the team, read in another app first, or marked read by a rule),
      -- for everyone who had the mailbox then; what each person marks since is kept here.
      ALTER TABLE conversation_messages ADD COLUMN arrived_unread boolean;
      UPDATE conversation_messages cm SET arrived_unread = e.unread
      FROM (SELECT account_id, message_key, bool_and(is_unread) AS unread FROM emails WHERE message_key IS NOT NULL GROUP BY account_id, message_key) e
      WHERE cm.account_id = e.account_id AND cm.message_key = e.message_key;
      CREATE TABLE team_reads (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        message_key text NOT NULL,
        unread boolean NOT NULL,
        PRIMARY KEY (user_id, account_id, message_key)
      );
      -- When each person was given the mailbox: what arrived before counts as read for them. Those who have one
      -- now see what was unread before as unread.
      CREATE TABLE team_read_since (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        since timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, account_id)
      );
      INSERT INTO team_read_since (user_id, account_id, since)
      SELECT x.user_id, x.account_id, '-infinity' FROM account_access x JOIN accounts a ON a.id = x.account_id WHERE a.user_id IS NULL;
    `,
  },
  {
    id: '118_mentions',
    sql: `
      -- The addresses a message mentions with @ (mentions.ts), in lower case: looked for in mail as it arrives.
      ALTER TABLE emails ADD COLUMN mentioned text[] NOT NULL DEFAULT '{}';
      CREATE INDEX emails_mentioned_idx ON emails (account_id, received_at DESC) WHERE cardinality(mentioned) > 0;
    `,
  },
  {
    id: '119_temporary_auth_failures',
    sql: `
      -- A mail server's sign-in service down for a moment ("Temporary authentication failure") was taken as a refused
      -- password, stopping the account until its password was typed again (sync.ts, isAuthFailure). Those are tried again.
      UPDATE accounts SET auth_failed = false
      WHERE auth_failed AND (last_error ILIKE '%temporary authentication failure%' OR last_error ILIKE '%[UNAVAILABLE]%');
    `,
  },
  {
    id: '120_push_sessions',
    sql: `
      -- The sign-in a browser's notifications were turned on with: they end with it, as a phone's do. Those from before
      -- are taken to be from the person's latest sign-in; the browser says again which when Dakiya is opened in it.
      ALTER TABLE push_subscriptions ADD COLUMN session_hash text;
      UPDATE push_subscriptions p SET session_hash = (
        SELECT s.token_hash FROM sessions s WHERE s.user_id = p.user_id ORDER BY s.last_seen_at DESC LIMIT 1);
    `,
  },
  {
    id: '121_revocations_asked_again',
    sql: `
      -- What was learned of revoked certificates could have been said by an authority of someone's own making, about
      -- another person's certificate (revocation.ts). All are asked about again.
      DELETE FROM smime_revocation;
    `,
  },
  {
    id: '122_session_confirmed',
    sql: `
      -- When the password (or whatever signed them in) was last given in this sign-in: asked for again before a new way in is added.
      ALTER TABLE sessions ADD COLUMN confirmed_at timestamptz;
      ALTER TABLE sessions ALTER COLUMN confirmed_at SET DEFAULT now();
    `,
  },
  {
    id: '123_backup_runs',
    sql: `
      -- How each backup went, written by packaging/backup/dakiya-backup.sh for Administration, Backups.
      CREATE TABLE backup_runs (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        kind text NOT NULL CHECK (kind IN ('nightly', 'asked', 'upgrade', 'manual')),
        started_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz,
        ok boolean,
        bytes bigint,
        -- How many backups there were on the server after it.
        kept int,
        error text
      );
      CREATE INDEX backup_runs_started ON backup_runs (started_at DESC);
      -- When the nightly backup is due on the day so many days from today, where the person who set it lives; and when it last was.
      CREATE FUNCTION backup_time_on(days int) RETURNS timestamptz LANGUAGE sql STABLE AS $f$
        SELECT ((now() AT TIME ZONE zone)::date + days + at) AT TIME ZONE zone FROM (
          SELECT coalesce((SELECT value ->> 'timeZone' FROM public.settings WHERE key = 'backups'), 'UTC') AS zone,
                 coalesce((SELECT value ->> 'time' FROM public.settings WHERE key = 'backups'), '03:15')::time AS at) s
      $f$;
      CREATE FUNCTION backup_last_time() RETURNS timestamptz LANGUAGE sql STABLE AS $f$
        SELECT CASE WHEN public.backup_time_on(0) <= now() THEN public.backup_time_on(0) ELSE public.backup_time_on(-1) END
      $f$;
    `,
  },
];

export async function migrate(sql: Sql): Promise<void> {
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
  for (const migration of MIGRATIONS) {
    await sql.begin(async (tx) => {
      // Serialise concurrent starts so a migration never runs twice.
      await tx`SELECT pg_advisory_xact_lock(7203114)`;
      const done = await tx`SELECT 1 FROM schema_migrations WHERE id = ${migration.id}`;
      if (done.length > 0) return;
      await tx.unsafe(migration.sql);
      await tx`INSERT INTO schema_migrations (id) VALUES (${migration.id})`;
    });
  }
}
