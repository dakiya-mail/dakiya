# Security

## Reporting a problem

Please do not open a public issue for a security problem. On this repository's page choose **Security**, then **Report a
vulnerability**: only the maintainers see it. Say what someone could do with it, how to try it, and which version you
used. A problem in the phone app may be reported here too.

Only the newest release is fixed. Updates are not automatic: install the newer `.deb`.

## If you run Dakiya

First do the seven steps under [After you install it](README.md#after-you-install-it). Then:

- **Delete `INITIAL_ADMIN_PASSWORD`** from `/etc/dakiya/dakiya.env` once you have signed in.
- **Leave signing up off** (Administration, Sign-in) unless strangers may join.
- **Give each person only the role they need**, and look over the audit log now and then.
- **Leave `ALLOW_INSECURE_MAIL` off.** Mail servers on the machine itself or the local network are refused unless
  `TRUST_MAIL_HOSTS` names them: list only your own.
- **Keep `/etc/dakiya/dakiya.env` and the backups private.** A backup holds the database and the key together, so whoever has
  one can open everyone's stored mail passwords.
- **Before turning on AI help**, know that the text of the mail it works on goes to the service you choose. With your own
  Ollama server it stays with you.
