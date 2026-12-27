#!/bin/sh
# What a key added with dakiya-backup-copy --fetch may do: read the backups, nothing else. Notes when, for the page.
rrsync -ro /var/backups/dakiya || exit $?
DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' /etc/dakiya/dakiya.env | tail -n 1)"
psql -XqtA -d "$DATABASE_URL" -c "INSERT INTO settings (key, value) VALUES ('backup_fetched', jsonb_build_object('at', now())) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value" > /dev/null 2>&1 || true
