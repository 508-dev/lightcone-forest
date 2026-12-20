#!/bin/sh
# Encrypted, off-site database backup for the hosted deployment.
#
# Takes a pg_dump custom-format backup, encrypts it with the public GPG key in
# LF_BACKUP_GPG_RECIPIENT, keeps daily backups for 14 days and weekly backups for 4 weeks (28 days,
# so a deleted account survives in backups for at most 28 days), mirrors them to LF_BACKUP_OFFSITE
# and only then records the time of the last good backup in the stamp file `lf check` reads.
#
# Variables (all can live in the LF_ENV_FILE outside the repository):
#   LF_ENV_FILE             env file to source
#   LF_COMPOSE_FILE         compose file (default: this directory's compose.yaml)
#   LF_DB_NAME              database name (default lightcone)
#   LF_BACKUP_DIR           local backup directory (default: ./backups beside this script)
#   LF_BACKUP_STAMP_FILE    stamp file (default: $LF_BACKUP_DIR/last-good)
#   LF_BACKUP_GPG_RECIPIENT public key recipient, for example backup@example.net
#   LF_BACKUP_OFFSITE       rsync target: user@host:/path or a local directory
#   LF_BACKUP_SSH_PORT      optional ssh port for the off-site target
#   LF_BACKUP_LOCAL_PG=1    use local pg_dump/PGHOST/PGPORT/PGUSER/PGPASSWORD (tests, self-hosters)
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -n "${LF_ENV_FILE:-}" ]; then
  if [ ! -r "$LF_ENV_FILE" ]; then echo "Cannot read LF_ENV_FILE: $LF_ENV_FILE" >&2; exit 1; fi
  set -a
  # shellcheck disable=SC1090
  . "$LF_ENV_FILE"
  set +a
fi

DB_NAME=${LF_DB_NAME:-lightcone}
BACKUP_DIR=${LF_BACKUP_DIR:-$here/backups}
STAMP=${LF_BACKUP_STAMP_FILE:-$BACKUP_DIR/last-good}
RECIPIENT=${LF_BACKUP_GPG_RECIPIENT:?Set LF_BACKUP_GPG_RECIPIENT to the public key recipient}
OFFSITE=${LF_BACKUP_OFFSITE:?Set LF_BACKUP_OFFSITE to the off-site rsync target}
COMPOSE_FILE=${LF_COMPOSE_FILE:-$here/compose.yaml}

compose() {
  docker compose --env-file "$LF_ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

TMP=$(mktemp -d)
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT HUP INT TERM
umask 077

DUMP="$TMP/backup.dump"
ENC="$TMP/backup.dump.gpg"

if [ "${LF_BACKUP_LOCAL_PG:-}" = "1" ]; then
  PGHOST=${PGHOST:-${LF_DB_HOST:-127.0.0.1}}
  PGPORT=${PGPORT:-${LF_DB_PORT:-5432}}
  PGUSER=${PGUSER:-postgres}
  PGPASSWORD=${PGPASSWORD:-${LF_ADMIN_PASSWORD:-}}
  export PGHOST PGPORT PGUSER PGPASSWORD
  pg_dump -Fc -d "$DB_NAME" > "$DUMP"
else
  compose exec -T db pg_dump -U postgres -Fc "$DB_NAME" > "$DUMP"
fi

gpg --batch --yes --trust-model always --recipient "$RECIPIENT" --output "$ENC" --encrypt "$DUMP"

mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly"
DAILY="lf-$(date -u +%F).dump.gpg"
WEEKLY="lf-$(date -u +%G-W%V).dump.gpg"
cp "$ENC" "$BACKUP_DIR/daily/$DAILY.tmp"
mv "$BACKUP_DIR/daily/$DAILY.tmp" "$BACKUP_DIR/daily/$DAILY"
# Keep the most recent daily copy of the current ISO week as that week's weekly backup.
cp "$ENC" "$BACKUP_DIR/weekly/$WEEKLY.tmp"
mv "$BACKUP_DIR/weekly/$WEEKLY.tmp" "$BACKUP_DIR/weekly/$WEEKLY"

# Retention: 14 daily backups (today and 13 days) and 4 weekly backups (28 days), all within the
# 30-day deleted-account promise (#28).
find "$BACKUP_DIR/daily" -type f -name 'lf-*.dump.gpg' -mtime +13 -delete
find "$BACKUP_DIR/weekly" -type f -name 'lf-*.dump.gpg' -mtime +27 -delete

# Copy encrypted backups off-site. Local targets are supported for tests and local restores.
if [ -n "${LF_BACKUP_SSH_PORT:-}" ]; then
  SSH_COMMAND="ssh -p $LF_BACKUP_SSH_PORT"
  RSYNC_RSH=$SSH_COMMAND
  export RSYNC_RSH
else
  SSH_COMMAND=ssh
  unset RSYNC_RSH 2>/dev/null || true
fi
case "$OFFSITE" in
  *:*)
    host=${OFFSITE%%:*}
    path=${OFFSITE#*:}
    if [ -n "${LF_BACKUP_SSH_PORT:-}" ]; then
      $SSH_COMMAND "$host" "mkdir -p '$path/daily' '$path/weekly'"
    else
      ssh "$host" "mkdir -p '$path/daily' '$path/weekly'"
    fi
    ;;
  *)
    mkdir -p "$OFFSITE/daily" "$OFFSITE/weekly"
    ;;
esac
rsync -a --delete "$BACKUP_DIR/daily/" "$OFFSITE/daily/"
rsync -a --delete "$BACKUP_DIR/weekly/" "$OFFSITE/weekly/"

# Stamp only after dump, encryption and the off-site copy all succeeded.
mkdir -p "$(dirname "$STAMP")"
printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STAMP.tmp"
mv "$STAMP.tmp" "$STAMP"

echo "backup ok: $DAILY"
