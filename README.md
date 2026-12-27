<div align="center">

<img src="apps/web/public/icon-512.png" width="84" alt="">

# Dakiya

**All your mail, calendars and contacts in one quiet place, on a server that is yours.**

[Website](https://dakiya.email/) · [Install](#install-it) · [Secure it](#after-you-install-it) · [Android app](https://github.com/dakiya-mail/dakiya-android) · [Limits](docs/limits.md) · [Contribute](CONTRIBUTING.md)

</div>

> [!IMPORTANT]
> **This is an AI project.** Dakiya's code, tests and documentation are written with AI, directed by a person. It is tested
> automatically and scanned for known security problems, but no independent security firm has audited it. It will hold
> your mail and your mail passwords, so look it over and decide for yourself before you rely on it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mail-dark.webp">
  <img src="docs/images/mail-light.webp" alt="Dakiya in the browser: two accounts' mail in one list, with a conversation open beside it">
</picture>

Dakiya is a mail client you run on your own server. It brings any number of mail accounts together, in the browser and on
Android, for one person or a whole organisation.

## Why it was made

To get away from ads. Too many mail apps put them in the interface, between you and your own messages. Dakiya has none.

The other reason is control: what is in your mail should be yours to keep. Run Dakiya beside a mail server of your own, such
as [mailcow](https://mailcow.email), and your messages are stored on your server and read through your server. It works with
Gmail, Outlook.com and Yahoo too; that mail then also stays with them.

## What it does

| | |
|---|---|
| **Mail** | Any IMAP and SMTP server, Gmail, Outlook.com and Yahoo. Conversations, search, tags, rules, snooze, undo send, send later, templates, automatic replies, blocked senders, reading offline. |
| **Calendar and contacts** | Kept in step with Google, Microsoft, iCloud and others, and served to phones and other apps over CalDAV and CardDAV. |
| **Shared mailboxes** | Access for each person, and a warning before two people answer the same message. |
| **Sign-in** | Two-step codes, passkeys, Google or an LDAP directory. |
| **S/MIME** | Signing and encryption. |
| **Administration** | Users, groups, roles, an audit log and nightly backups. |
| **AI help, if you want it** | ChatGPT, Claude, Gemini or your own Ollama server. Off until an administrator sets it up. |
| **Languages** | English, French, Hindi and Punjabi (translated by machine, not yet checked by speakers). |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/calendar-dark.webp">
  <img src="docs/images/calendar-light.webp" alt="Dakiya's calendar, showing a week">
</picture>

Dakiya is not a mail server: it needs one, such as mailcow, or a provider's. What it does not do, or does only partly, is
in [docs/limits.md](docs/limits.md), with what has only been tried in tests.

## Install it

On Debian 12 or 13, or Ubuntu 24.04 or 26.04 (64-bit Intel or AMD), with the `.deb` and `install.sh` from a release:

    sudo ./install.sh dakiya_<version>_amd64.deb

This installs PostgreSQL 19 and Dakiya, and prints the first password for the user `admin`. To open it to the internet,
point a name at the machine, then:

    sudo dakiya-public mail.example.com

That sets up nginx, a Let's Encrypt certificate, a firewall that leaves only SSH, 80 and 443 open, and automatic system
updates. The rest, with backups and restoring, is in [packaging/deb/README](packaging/deb/README).

## After you install it

Seven things only you can do. Do them before you add your mail.

1. **Replace the first administrator password.** Dakiya asks at the first sign-in. Without the package's random one it is
   `password`, so sign in before anyone else can reach the server.
2. **Serve it over HTTPS only.** `dakiya-public` does this, with the firewall and system updates.
3. **Keep two-step sign-in required for everyone.** It is from the start (Administration, Sign-in): each person sets it up
   the first time they sign in.
4. **Lock down SSH.** Sign in with a key and set `PasswordAuthentication no`. The firewall leaves SSH open to the internet.
5. **Keep a copy of `/etc/dakiya/dakiya.env`, somewhere private.** Its `DAKIYA_SECRET_KEY` opens the stored mail passwords;
   without it every mail account has to be added again.
6. **Keep a second copy of the backups elsewhere.** The nightly ones stay on the same machine. `sudo dakiya-backup-copy --help`
   sends them encrypted; keep the recovery key it shows away from the server.
7. **Install new versions yourself.** System updates are automatic, Dakiya's are not: watch this repository's releases.

[SECURITY.md](SECURITY.md) has a few more worth doing.

## The phone app

It is in a repository of its own, [dakiya-android](https://github.com/dakiya-mail/dakiya-android). It asks for your server's address when it starts.

## Work on it

You need Node.js 26 and PostgreSQL 19.

    npm ci
    cp .env.example .env         # then fill in the two databases and DAKIYA_SECRET_KEY
    npm run dev:gateway          # the server, on port 4100
    npm run dev:web              # the web app, on port 5173

| Folder | What is in it |
|---|---|
| `apps/gateway` | The server (Fastify, TypeScript) |
| `apps/web` | The web app (React) |
| `packages/shared` | The types both use |
| `packages/theme` | Colours and fonts |
| `packaging` | The `.deb`, backups and nginx |

[CONTRIBUTING.md](CONTRIBUTING.md) says how to make a change, and [.github/CHECKS.md](.github/CHECKS.md) what is checked.
To report a security problem, see [SECURITY.md](SECURITY.md).

## Licence

GNU Affero General Public License, version 3 or later: see [LICENSE](LICENSE) and [NOTICE](NOTICE). If you change Dakiya
and let others use it over a network, you must offer them your changed source.
