#!/bin/sh
# Backs up Dakiya: the database, and the settings file that holds the encryption key (DAKIYA_SECRET_KEY).
# Both are needed to restore: the database alone cannot open the mail passwords it stores.
#
#   dakiya-backup.sh                    now
#   dakiya-backup.sh --due              only if the time set under Administration, Backups has come (dakiya-backup.timer, every quarter of an hour)
#   dakiya-backup.sh --asked            asked for on that page (dakiya-backup-asked.path)
#   dakiya-backup.sh --before-upgrade   by the package, before a new version
#
# Kept in $BACKUP_DIR (root only) for as many days as set on that page, 14 unless changed. How each went is written to the
# database for the page to show. A backup on the same disk does not survive the disk: sudo dakiya-backup-copy --help
#
# Restore, with the .deb installed: sudo dakiya-restore <backup folder>
# By hand: stop Dakiya; copy DAKIYA_SECRET_KEY (not DATABASE_URL, whose password is each machine's own) from the backup's
# dakiya.env into /etc/dakiya/dakiya.env; pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" <the .dump>; start it.
set -eu

kind=manual
case "${1:-}" in
  '') ;;
  --due) kind=nightly ;;
  --asked) kind=asked ;;
  --before-upgrade) kind=upgrade ;;
  *) echo "dakiya-backup: unknown option $1" >&2; exit 2 ;;
esac
# A copy put elsewhere on purpose (dakiya-restore's own) is not one of the page's.
recorded="${BACKUP_RECORDED:-}"
[ -n "$recorded" ] || { recorded=1; [ -z "${BACKUP_DIR:-}" ] || recorded=0; }
BACKUP_DIR="${BACKUP_DIR:-/var/backups/dakiya}"
ASKED="${BACKUP_REQUEST_FILE:-/var/lib/dakiya/backup/asked}"
COPY="${BACKUP_COPY:-/usr/lib/dakiya/backup/copy.sh}"
# First, so that the asking is over even if the backup fails.
[ "$kind" != asked ] || rm -f "$ASKED"

# The production settings, else the development ones.
ENV_FILE="${ENV_FILE:-}"
if [ -z "$ENV_FILE" ]; then
  if [ -f /etc/dakiya/dakiya.env ]; then ENV_FILE=/etc/dakiya/dakiya.env; else ENV_FILE=/opt/dakiya/.env; fi
fi
DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' "$ENV_FILE" | tail -n 1)"
if [ -z "$DATABASE_URL" ]; then
  # Installed without its database so far: nothing to back up yet.
  [ "$kind" != nightly ] || exit 0
  echo "dakiya-backup: no DATABASE_URL in $ENV_FILE" >&2
  exit 1
fi

umask 077
# Errors aside: the backup itself matters more than the note of it, and a database from before this version has no place for one.
query() { psql -XqtA -v ON_ERROR_STOP=1 -d "$DATABASE_URL" "$@" 2> /dev/null; }
noted() { [ "$recorded" = 1 ] && [ "$(query -c "SELECT to_regclass('public.backup_runs') IS NOT NULL")" = t ]; }

if [ "$kind" = nightly ]; then
  if noted; then
    # Not since the time last came round; after a failure, tried again an hour later.
    due="$(query -c "SELECT NOT EXISTS (SELECT 1 FROM backup_runs WHERE ok AND started_at >= backup_last_time())
      AND NOT EXISTS (SELECT 1 FROM backup_runs WHERE started_at > now() - interval '1 hour' AND ok IS DISTINCT FROM true)")"
  else
    due=t
    [ -z "$(find "$BACKUP_DIR" -maxdepth 1 -name 'dakiya-*.dump' -mmin -1200 2> /dev/null)" ] || due=f
  fi
  [ "$due" = t ] || exit 0
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
# One at a time: a second waits for the first.
exec 9> /run/lock/dakiya-backup.lock
flock -w 3600 9 || { echo "dakiya-backup: another backup has been running for an hour" >&2; exit 1; }

work="$(mktemp -d)"
run=""
finish() {
  code=$?
  if [ "$code" != 0 ]; then
    cat "$work/errors" >&2 2> /dev/null || true
    if [ -n "$run" ]; then
      printf '%s\n' "UPDATE backup_runs SET finished_at = now(), ok = false, error = left(:'why', 500) WHERE id = :'run'::bigint;" |
        query -v run="$run" -v why="$(tail -c 500 "$work/errors" 2> /dev/null | tr -d '\000')" || true
    fi
  fi
  rm -rf "$work"
  rm -f "$BACKUP_DIR"/*.partial
}
trap finish EXIT
trap 'exit 1' INT TERM

if noted; then
  # Whichever was still under way when this one got its turn did not live to say how it went.
  query -c "UPDATE backup_runs SET finished_at = now(), ok = false, error = 'Interrupted' WHERE finished_at IS NULL" || true
  run="$(printf '%s\n' "INSERT INTO backup_runs (kind) VALUES (:'kind') RETURNING id;" | query -v kind="$kind" || true)"
fi

stamp="$(date +%Y-%m-%d)"
dump="$BACKUP_DIR/dakiya-$stamp.dump"
# Written beside the final name first, so a failed run never leaves a half backup looking whole.
pg_dump --format=custom --compress=6 --no-owner --file="$dump.partial" "$DATABASE_URL" 2> "$work/errors"
pg_restore --list "$dump.partial" > /dev/null 2> "$work/errors"
mv "$dump.partial" "$dump"
# The key changes rarely; the copy is refreshed each time so it always matches the newest backup.
install -m 600 "$ENV_FILE" "$BACKUP_DIR/dakiya.env" 2> "$work/errors"

# From the page, but taken only as a number within reason: this runs as root, the page does not.
keep="$(query -c "SELECT value ->> 'keepDays' FROM settings WHERE key = 'backups'" || true)"
case "$keep" in '' | *[!0-9]* | ?????*) keep="${KEEP_DAYS:-14}" ;; esac
[ "$keep" -ge 3 ] && [ "$keep" -le 365 ] || keep=14
find "$BACKUP_DIR" -maxdepth 1 -name 'dakiya-*.dump' -mtime "+$keep" ! -path "$dump" -delete 2> "$work/errors"

if [ -n "$run" ]; then
  query -c "UPDATE backup_runs SET finished_at = now(), ok = true, bytes = $(stat -c %s "$dump"), kept = $(ls "$BACKUP_DIR"/dakiya-*.dump | wc -l) WHERE id = $run" || true
  query -c "DELETE FROM backup_runs WHERE started_at < now() - interval '400 days'" || true
fi
echo "dakiya-backup: wrote $dump ($(du -h --apparent-size "$dump" | cut -f1))"
run=""

# And elsewhere, where that is set up. It says itself how that went; the backup here is made either way.
if [ "$recorded" = 1 ] && [ -x "$COPY" ] && [ -f /etc/dakiya/backup-copy.conf ]; then
  "$COPY" "$dump" || echo "dakiya-backup: the copy elsewhere did not work (above); the backup here did" >&2
elif [ "$recorded" = 1 ]; then
  # Not set up here, or no longer, or only on the machine this database came from.
  query -c "DELETE FROM settings WHERE key = 'backup_copy'" || true
fi
