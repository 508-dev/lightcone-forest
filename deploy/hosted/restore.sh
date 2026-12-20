#!/bin/sh
# Restore an encrypted backup made by backup.sh.
#
#   LF_ENV_FILE=/etc/lightcone-forest/env deploy/hosted/restore.sh --yes backups/daily/lf-YYYY-MM-DD.dump.gpg
#
# In hosted mode this stops the core, checks the database roles exist, drops and recreates the
# database, restores the dump, starts the stack again and waits for /readyz. The private GPG key
# must be available to gpg (for example GNUPGHOME pointing at the offline key directory).
#
# For tests and local restores set LF_RESTORE_LOCAL_PG=1 and LF_RESTORE_DB=<target database> to use
# local gpg and pg_restore with PGHOST/PGPORT/PGUSER/PGPASSWORD. LF_RESTORE_LOCAL_PG does not touch
# Docker.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -n "${LF_ENV_FILE:-}" ]; then
  if [ ! -r "$LF_ENV_FILE" ]; then echo "Cannot read LF_ENV_FILE: $LF_ENV_FILE" >&2; exit 1; fi
  set -a
  # shellcheck disable=SC1090
  . "$LF_ENV_FILE"
  set +a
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

TMP=$(mktemp -d)
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT HUP INT TERM
umask 077

DUMP="$TMP/restore.dump"
gpg --batch --quiet --yes --output "$DUMP" --decrypt "$FILE"

if [ "${LF_RESTORE_LOCAL_PG:-}" = "1" ]; then
  TARGET=${LF_RESTORE_DB:?Set LF_RESTORE_DB for a local restore}
  PGHOST=${PGHOST:-${LF_DB_HOST:-127.0.0.1}}
  PGPORT=${PGPORT:-${LF_DB_PORT:-5432}}
  PGUSER=${PGUSER:-postgres}
  PGPASSWORD=${PGPASSWORD:-${LF_ADMIN_PASSWORD:-}}
  export PGHOST PGPORT PGUSER PGPASSWORD
  pg_restore --exit-on-error -d "$TARGET" "$DUMP"
  echo "restore ok: $TARGET"
  exit 0
fi

DB_NAME=${LF_DB_NAME:-lightcone}
COMPOSE_FILE=${LF_COMPOSE_FILE:-$here/compose.yaml}
compose() {
  docker compose --env-file "$LF_ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

# Make sure the cluster roles exist before restoring objects owned by them.
compose up -d db
tries=0
until compose exec -T db pg_isready -U postgres >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 30 ]; then echo "The database did not start." >&2; exit 1; fi
  sleep 2
done
compose run --rm --no-deps core lf bootstrap
compose stop core || true
compose exec -T db dropdb -U postgres --if-exists --force "$DB_NAME"
compose exec -T db createdb -U postgres "$DB_NAME"
compose exec -T db pg_restore -U postgres -d "$DB_NAME" --exit-on-error < "$DUMP"
compose up -d
tries=0
until compose exec -T core node -e "fetch('http://127.0.0.1:47801/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 90 ]; then echo "Restore finished but the core did not become ready. Check docker compose logs core." >&2; exit 1; fi
  sleep 2
done
echo "restore ok: $DB_NAME"
