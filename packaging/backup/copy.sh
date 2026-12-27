#!/bin/sh
# Sends a backup elsewhere, encrypted before it leaves: called by dakiya-backup.sh, set up by dakiya-backup-copy.
# Only the recovery key shown when it was set up opens what is sent; it is not kept on this machine.
set -eu
umask 077
CONF=/etc/dakiya/backup-copy.conf
dump="$1"
get() { sed -n "s/^$1=//p" "$CONF" | tail -n 1; }
DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' /etc/dakiya/dakiya.env | tail -n 1)"
kind="$(get KIND)"; place="$(get PLACE)"
work="$(mktemp -d)"

finish() {
  code=$?
  ok=true; [ "$code" = 0 ] || ok=false
  why=""; [ "$code" = 0 ] || why="$(tail -c 400 "$work/errors" 2> /dev/null | tr -d '\000\r')"
  [ "$code" = 0 ] || echo "dakiya-backup-copy: $why" >&2
  # When it last worked is kept when it fails, for the page to say.
  printf '%s\n' "INSERT INTO settings (key, value) VALUES ('backup_copy', jsonb_build_object('kind', :'kind'::text, 'place', :'place'::text, 'ok', :'ok'::boolean, 'error', nullif(:'why', ''), 'at', CASE WHEN :'ok'::boolean THEN to_jsonb(now()) END))
    ON CONFLICT (key) DO UPDATE SET value = CASE WHEN :'ok'::boolean THEN EXCLUDED.value ELSE EXCLUDED.value || jsonb_build_object('at', settings.value -> 'at') END;" |
    psql -XqtA -d "$DATABASE_URL" -v kind="$kind" -v place="$place" -v ok="$ok" -v why="$why" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap finish EXIT
trap 'exit 1' INT TERM

name="$(basename "$dump" .dump).tar.age"
tar -C "$(dirname "$dump")" -cf - "$(basename "$dump")" dakiya.env 2> "$work/errors" | age -r "$(get RECIPIENT)" -o "$work/$name" 2>> "$work/errors"
size="$(stat -c %s "$work/$name")"
[ "$size" -ge "$(stat -c %s "$dump")" ] || { echo "the backup could not be encrypted" >> "$work/errors"; exit 1; }

case "$kind" in
  s3)
    # The keys go in by a file, as a command's words can be read by anyone on the machine.
    url="$(get URL)"; url="${url%/}/$name"
    printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:%s:s3"\nsilent\nshow-error\nfail\nconnect-timeout = 30\nmax-time = 7200\n' "$(get KEY_ID)" "$(get SECRET)" "$(get REGION)" > "$work/curl"
    curl -K "$work/curl" --upload-file "$work/$name" -H "x-amz-content-sha256: $(sha256sum "$work/$name" | cut -d' ' -f1)" -o /dev/null "$url" 2> "$work/errors"
    # Its size there, asked for with the first byte: curl before 8 signs a plain question about a file wrongly.
    curl -K "$work/curl" -r 0-0 -H "x-amz-content-sha256: $(printf '' | sha256sum | cut -d' ' -f1)" -D "$work/head" -o /dev/null "$url" 2> "$work/errors"
    there="$(tr -d '\r' < "$work/head" | sed -n 's#^[Cc]ontent-[Rr]ange: bytes 0-0/##p' | tail -n 1)"
    ;;
  sftp)
    set -- -q -P "$(get PORT)" -i /etc/dakiya/backup-copy.key -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=30 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/dakiya/backup-copy.hosts -b - "$(get HOST)"
    folder="$(get FOLDER)"
    printf 'put "%s" "%s"\n-rm "%s"\nrename "%s" "%s"\n' "$work/$name" "$folder/$name.partial" "$folder/$name" "$folder/$name.partial" "$folder/$name" | sftp "$@" > /dev/null 2> "$work/errors"
    there="$(printf 'ls -ln "%s"\n' "$folder/$name" | sftp "$@" 2> "$work/errors" | grep -v '^sftp>' | awk '{ print $5 }' | tail -n 1)"
    ;;
  *) echo "unknown kind of copy: $kind" > "$work/errors"; exit 1 ;;
esac
[ "$there" = "$size" ] || { echo "what arrived is not whole: ${there:-nothing} of $size bytes" > "$work/errors"; exit 1; }
echo "dakiya-backup-copy: $name is at $place"
