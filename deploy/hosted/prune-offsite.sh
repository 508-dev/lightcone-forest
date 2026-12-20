#!/usr/bin/env bash
# Prune old encrypted backups on the off-site backup target. Run this on the backup target (from
# its own cron/timer), never let the web server delete off-site history.
#
#   prune-offsite.sh /srv/lightcone-backups
#
# Keeps 14 daily backups (0-13 days old), 4 weekly backups (0-27 days old) and removes temp files
# older than a day. The database server's backup.sh uses rsync without --delete.
set -euo pipefail

TARGET=${1:-${LF_BACKUP_OFFSITE_DIR:-}}
if [ -z "$TARGET" ] || [ ! -d "$TARGET" ]; then
  echo "Usage: prune-offsite.sh <backup directory>" >&2
  exit 1
fi
for dir in daily weekly; do
  if [ ! -d "$TARGET/$dir" ]; then
    echo "Missing $TARGET/$dir" >&2
    exit 1
  fi
done

find "$TARGET/daily" -type f -name 'lf-*.dump.gpg' -mtime +13 -delete
# Keep only the newest weekly backup per ISO week.
for week in $(find "$TARGET/weekly" -type f -name 'lf-*.dump.gpg' -printf '%f\n' \
  | sed -E 's/^(lf-[0-9]{4}-W[0-9]{2}).*/\1/' | sort -u); do
  find "$TARGET/weekly" -type f -name "${week}*.dump.gpg" -printf '%T@ %p\n' \
    | sort -nr | tail -n +2 | cut -d' ' -f2- | while IFS= read -r old; do rm -f "$old"; done
done
find "$TARGET/weekly" -type f -name 'lf-*.dump.gpg' -mtime +27 -delete
if [ -d "$TARGET/ledger" ]; then
  find "$TARGET/ledger" -type f -name 'lf-*.log.gpg' -mtime +34 -delete
  find "$TARGET/ledger" -type f -name '*.tmp' -mtime +0 -delete
fi
find "$TARGET/daily" "$TARGET/weekly" -type f -name '*.tmp' -mtime +0 -delete
echo "pruned: $TARGET"
