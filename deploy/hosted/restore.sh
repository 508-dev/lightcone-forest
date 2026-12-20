#!/usr/bin/env bash
# Restore an encrypted backup made by backup.sh.
#
#   LF_ENV_FILE=/etc/lightcone-forest/env \
#   LF_RESTORE_PRIVATE_KEY_FILE=/path/to/private-key.asc \
#   deploy/hosted/restore.sh --yes backups/daily/lf-YYYY-MM-DDTHHMMSSZ-PID.dump.gpg
#
# Hosted mode decrypts straight into a new database, re-applies deletions from the deletion ledger
# that are newer than the backup, stops the core, swaps the new database into place and only then
# starts the stack and waits for /readyz. A failed restore leaves the old database untouched.
#
# The private key on the server is a temporary exception during a restore only. The script creates
# a tmpfs GNUPGHOME (under /dev/shm when present), imports LF_RESTORE_PRIVATE_KEY_FILE, kills
# gpg-agent and deletes the tmpfs home on exit; remove the key file afterwards. For a
# passphrase-protected key export GPG_TTY=$(tty); decryption uses loopback pinentry. The public key
# used for backups is imported once with: gpg --import public-key.asc
#
# For tests/local restores set LF_RESTORE_LOCAL_PG=1 and LF_RESTORE_DB=<target database>; local
# gpg and pg_restore are used with PGHOST/PGPORT/PGUSER/PGPASSWORD (and GNUPGHOME, or
# LF_RESTORE_PRIVATE_KEY_FILE). Local mode never touches Docker.
set -euo pipefail

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$here/../.." && pwd)
# shellcheck source=lib.sh
. "$here/lib.sh"

if [ -n "${LF_ENV_FILE:-}" ]; then
  if [ ! -r "$LF_ENV_FILE" ]; then echo "Cannot read LF_ENV_FILE: $LF_ENV_FILE" >&2; exit 1; fi
  load_env_keys "$LF_ENV_FILE" LF_DB_NAME LF_COMPOSE_FILE LF_DELETION_LEDGER_FILE
fi

YES=0
FILE=""
for arg in "$@"; do
  case "$arg" in
    --yes) YES=1 ;;
    -*) echo "Unknown option: $arg" >&2; exit 1 ;;
    *) FILE=$arg ;;
  esac
done
if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "Usage: restore.sh [--yes] <backup.dump.gpg>" >&2
  exit 1
fi

if [ "$YES" != "1" ]; then
  printf 'Restore %s? This replaces all current data. Type "restore" to continue: ' "$FILE" >&2
  read -r answer || answer=""
  if [ "$answer" != "restore" ]; then echo "Restore cancelled." >&2; exit 1; fi
fi

# The backup's time: from its timestamped name, else its mtime (weekly files are named by week).
base=$(basename "$FILE")
BACKUP_AT=""
if [[ "$base" =~ ^lf-([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z ]]; then
  BACKUP_AT="${BASH_REMATCH[1]}-${BASH_REMATCH[2]}-${BASH_REMATCH[3]}T${BASH_REMATCH[4]}:${BASH_REMATCH[5]}:${BASH_REMATCH[6]}Z"
else
  BACKUP_AT=$(date -u -d "@$(stat -c %Y "$FILE")" +%Y-%m-%dT%H:%M:%SZ)
fi

DB_NAME=${LF_DB_NAME:-lightcone}
COMPOSE_FILE=${LF_COMPOSE_FILE:-$here/compose.yaml}
LOCAL_PG=${LF_RESTORE_LOCAL_PG:-}
TMP_GNUPG=""
OWN_GNUPG=0
RESTORE_DB=""
OLD_DB=""
SWAPPED=0

compose() {
  if [ -n "${LF_ENV_FILE:-}" ]; then
    docker compose --env-file "$LF_ENV_FILE" -f "$COMPOSE_FILE" "$@"
  else
    docker compose -f "$COMPOSE_FILE" "$@"
  fi
}

cleanup() {
  local status=$?
  if [ "$OWN_GNUPG" = "1" ] && [ -n "$TMP_GNUPG" ]; then
    GNUPGHOME="$TMP_GNUPG" gpgconf --kill gpg-agent >/dev/null 2>&1 || true
    rm -rf "$TMP_GNUPG"
  fi
  if [ "$LOCAL_PG" != "1" ] && [ "$SWAPPED" != "1" ] && [ -n "$RESTORE_DB" ]; then
    compose exec -T db dropdb -U postgres --if-exists --force "$RESTORE_DB" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
umask 077

# Decrypt with a tmpfs GNUPGHOME when a private key file is supplied; otherwise use GNUPGHOME.
if [ -n "${LF_RESTORE_PRIVATE_KEY_FILE:-}" ]; then
  if [ ! -r "$LF_RESTORE_PRIVATE_KEY_FILE" ]; then
    echo "Cannot read LF_RESTORE_PRIVATE_KEY_FILE: $LF_RESTORE_PRIVATE_KEY_FILE" >&2
    exit 1
  fi
  base_tmp=/dev/shm
  [ -d "$base_tmp" ] || base_tmp=${TMPDIR:-/tmp}
  TMP_GNUPG=$(mktemp -d "$base_tmp/lf-restore-gnupg.XXXXXX")
  chmod 0700 "$TMP_GNUPG"
  OWN_GNUPG=1
  export GNUPGHOME="$TMP_GNUPG"
  gpg --homedir "$GNUPGHOME" --batch --quiet --import "$LF_RESTORE_PRIVATE_KEY_FILE"
elif [ -z "${GNUPGHOME:-}" ]; then
  echo "Set LF_RESTORE_PRIVATE_KEY_FILE or GNUPGHOME to decrypt the backup." >&2
  exit 1
fi

decrypt_backup() {
  gpg --quiet --yes --pinentry-mode loopback --decrypt "$FILE"
}

if [ "$LOCAL_PG" = "1" ]; then
  TARGET=${LF_RESTORE_DB:?Set LF_RESTORE_DB for a local restore}
  PGHOST=${PGHOST:-${LF_DB_HOST:-127.0.0.1}}
  PGPORT=${PGPORT:-${LF_DB_PORT:-5432}}
  PGUSER=${PGUSER:-postgres}
  PGPASSWORD=${PGPASSWORD:-${LF_ADMIN_PASSWORD:-}}
  export PGHOST PGPORT PGUSER PGPASSWORD
  decrypt_backup | pg_restore --exit-on-error -d "$TARGET"
  LEDGER=${LF_DELETION_LEDGER_FILE:-}
  if [ -n "$LEDGER" ] && [ -f "$LEDGER" ]; then
    LF_DB_HOST="$PGHOST" LF_DB_PORT="$PGPORT" LF_DB_NAME="$TARGET" \
      LF_DELETION_LEDGER_FILE="$LEDGER" LF_DELETION_LEDGER_DISABLE=1 \
      node "$root/apps/core/src/cli.ts" account reapply-deletions --backup-at "$BACKUP_AT" >/dev/null
  fi
  echo "restore ok: $TARGET"
  exit 0
fi

# Hosted mode: make sure roles exist, restore into a new database, re-apply deletions, then swap.
compose up -d db
tries=0
until compose exec -T db pg_isready -U postgres >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 30 ]; then echo "The database did not start." >&2; exit 1; fi
  sleep 2
done
compose run --rm --no-deps core lf bootstrap

STAMP=$(date -u +%Y%m%d%H%M%S)
RESTORE_DB="${DB_NAME}_restore_${STAMP}"
OLD_DB="${DB_NAME}_old_${STAMP}"
compose exec -T db createdb -U postgres "$RESTORE_DB"
decrypt_backup | compose exec -T db pg_restore -U postgres -d "$RESTORE_DB" --exit-on-error
compose run --rm --no-deps -T -e LF_DB_NAME="$RESTORE_DB" -e LF_DELETION_LEDGER_DISABLE=1 \
  core lf account reapply-deletions --backup-at "$BACKUP_AT"

compose stop core || true
compose exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "alter database \"$RESTORE_DB\" rename to \"${DB_NAME}_swap_tmp\"" >/dev/null
if compose exec -T db psql -U postgres -d postgres -tAc "select 1 from pg_database where datname='$DB_NAME'" | grep -q 1; then
  compose exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "alter database \"$DB_NAME\" rename to \"$OLD_DB\"" >/dev/null
fi
compose exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "alter database \"${DB_NAME}_swap_tmp\" rename to \"$DB_NAME\"" >/dev/null
SWAPPED=1

compose up -d
wait_seconds=${LF_RESTORE_READY_TIMEOUT_SECONDS:-180}
case "$wait_seconds" in (*[!0-9]*|'') wait_seconds=180 ;; esac
tries=0
until compose exec -T core node -e "fetch('http://127.0.0.1:47801/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge $(( (wait_seconds + 1) / 2 )) ]; then
    echo "Restore swapped the new database into place but the core did not become ready within ${wait_seconds}s." >&2
    if [ -n "$OLD_DB" ] && compose exec -T db psql -U postgres -d postgres -tAc "select 1 from pg_database where datname='$OLD_DB'" | grep -q 1; then
      echo "The old database is preserved as $OLD_DB. Check docker compose logs core." >&2
    fi
    exit 1
  fi
  sleep 2
done
if [ -n "$OLD_DB" ] && compose exec -T db psql -U postgres -d postgres -tAc "select 1 from pg_database where datname='$OLD_DB'" | grep -q 1; then
  compose exec -T db dropdb -U postgres --if-exists --force "$OLD_DB"
fi
echo "restore ok: $DB_NAME"
