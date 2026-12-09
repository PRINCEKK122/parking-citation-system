#!/bin/sh
# Database backups (card S3-05), run by the "backup" service in compose.prod.yml.
# Dumps once at start, then every day at BACKUP_HOUR (UTC), into /backups as
# pcs-<UTC time>.dump (pg_dump custom format), keeping the newest BACKUP_KEEP files.
# Restore: see README "Backups".
set -eu

BACKUP_HOUR=${BACKUP_HOUR:-3}
BACKUP_KEEP=${BACKUP_KEEP:-7}

backup() {
  file=/backups/pcs-$(date -u +%Y%m%dT%H%M%SZ).dump
  # Write to a temporary name first, so a failed dump never looks like a good backup.
  pg_dump --host postgres --username pcs --dbname pcs --format custom --file "$file.partial"
  mv "$file.partial" "$file"
  echo "backup: wrote $file ($(du -h "$file" | cut -f1))"
  # Newest first; delete everything after the newest BACKUP_KEEP. The names are ours
  # (pcs-<UTC time>.dump), so parsing ls output is safe here.
  # shellcheck disable=SC2012
  ls -1t /backups/pcs-*.dump | tail -n +"$((BACKUP_KEEP + 1))" | xargs -r rm -f --
}

backup
while :; do
  # Seconds until the next BACKUP_HOUR:00 UTC.
  now=$(($(date -u +%s) % 86400))
  wait=$(((BACKUP_HOUR * 3600 - now + 86400) % 86400))
  [ "$wait" -eq 0 ] && wait=86400
  sleep "$wait"
  backup
done
