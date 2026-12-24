#!/usr/bin/env bash
# Restore an encrypted backup made by backup.sh.
#
#   LF_ENV_FILE=/etc/lightcone-forest/env \
#   LF_RESTORE_PRIVATE_KEY_FILE=/root/lightcone-restore-key.asc \
#   deploy/hosted/restore.sh --yes [--ledger <file> | --no-ledger] [--drop-old] \
#     /var/lib/lightcone-forest/backups/daily/lf-YYYY-MM-DDTHHMMSSZ-PID.dump.gpg
#
# The backup argument and --ledger can also be s3://bucket/key URIs for the B2/S3 target. In that
# case set LF_BACKUP_S3_ENDPOINT, LF_BACKUP_S3_REGION, LF_BACKUP_S3_KEY_ID and LF_BACKUP_S3_SECRET
# (a read-only key is enough) in the env file or environment on the restoring machine.
#
# Hosted mode streams the decrypted dump into a new database, stops the core, re-applies the deletion
# ledger (unless --no-ledger), disables new connections on the live database, swaps the databases
# (keeping the old one as <db>_old_<time> unless --drop-old is given), starts the stack and waits
# for /readyz. A failed restore rolls back what it can and leaves the old database usable.
#
# The deletion ledger is required unless --no-ledger is passed. Use --ledger <file> with an encrypted
# (or plain) ledger copy from the off-site backups/ledger directory, or leave it unset to use the
# ledger in the state volume. Without a ledger a restore would silently resurrect deleted accounts.
#
# The private key on the server is a temporary exception during a restore only: a tmpfs GNUPGHOME
# under /dev/shm is created, LF_RESTORE_PRIVATE_KEY_FILE imported there, gpg-agent killed and the
# tmpfs home deleted on exit; remove the key file afterwards. For a passphrase-protected key export
# GPG_TTY=$(tty); decryption uses loopback pinentry. Import the public key once with: gpg --import
# public-key.asc.
#
# For tests/local restores set LF_RESTORE_LOCAL_PG=1 and LF_RESTORE_DB=<target database>; local gpg
# and pg_restore are used with PGHOST/PGPORT/PGUSER/PGPASSWORD (and GNUPGHOME or
# LF_RESTORE_PRIVATE_KEY_FILE). Local mode never touches Docker.
set -euo pipefail

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$here/../.." && pwd)
# shellcheck source=lib.sh
. "$here/lib.sh"

if [ -n "${LF_ENV_FILE:-}" ]; then
  if [ ! -r "$LF_ENV_FILE" ]; then echo "Cannot read LF_ENV_FILE: $LF_ENV_FILE" >&2; exit 1; fi
  load_env_keys "$LF_ENV_FILE" LF_DB_NAME LF_COMPOSE_FILE LF_DELETION_LEDGER_FILE \
    LF_BACKUP_S3_ENDPOINT LF_BACKUP_S3_REGION LF_BACKUP_S3_KEY_ID LF_BACKUP_S3_SECRET
fi

YES=0
NO_LEDGER=0
DROP_OLD=0
LEDGER_ARG=""
FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) YES=1; shift ;;
    --no-ledger) NO_LEDGER=1; shift ;;
    --drop-old) DROP_OLD=1; shift ;;
    --ledger)
      if [ $# -lt 2 ]; then echo "--ledger needs a file" >&2; exit 1; fi
      LEDGER_ARG=$2; shift 2 ;;
    --ledger=*) LEDGER_ARG=${1#*=}; shift ;;
    -*) echo "Unknown option: $1" >&2; exit 1 ;;
    *)
      if [ -n "$FILE" ]; then echo "Unexpected argument: $1" >&2; exit 1; fi
      FILE=$1; shift ;;
  esac
done
if [ -z "$FILE" ]; then
  echo "Usage: restore.sh [--yes] [--ledger <file> | --no-ledger] [--drop-old] <backup.dump.gpg | s3://bucket/key>" >&2
  exit 1
fi
case "$FILE" in
  s3://*)
    s3_rest=${FILE#s3://}
    if [ -z "$s3_rest" ] || [[ "$s3_rest" != */* ]] || [ -z "${s3_rest#*/}" ]; then
      echo "Expected an s3://bucket/key backup URI" >&2
      exit 1
    fi
    ;;
  *)
    if [ ! -f "$FILE" ]; then
      echo "Usage: restore.sh [--yes] [--ledger <file> | --no-ledger] [--drop-old] <backup.dump.gpg | s3://bucket/key>" >&2
      exit 1
    fi
    ;;
esac
if [ "$NO_LEDGER" = "1" ] && [ -n "$LEDGER_ARG" ]; then
  echo "Use either --ledger <file> or --no-ledger, not both." >&2
  exit 1
fi
if [ "$YES" != "1" ]; then
  printf 'Restore %s? This replaces all current data. Type "restore" to continue: ' "$FILE" >&2
  read -r answer || answer=""
  if [ "$answer" != "restore" ]; then echo "Restore cancelled." >&2; exit 1; fi
fi

# The backup's time must come from its name; never guess from mtime.
base=$(basename "$FILE")
BACKUP_AT=""
if [[ "$base" =~ ^lf-([0-9]{4}-W[0-9]{2}-)?([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z ]]; then
  BACKUP_AT="${BASH_REMATCH[2]}-${BASH_REMATCH[3]}-${BASH_REMATCH[4]}T${BASH_REMATCH[5]}:${BASH_REMATCH[6]}:${BASH_REMATCH[7]}Z"
else
  echo "Backup file name has no dump timestamp; refusing to guess its time from mtime. Expected lf-YYYY-MM-DDTHHMMSSZ-....dump.gpg (or weekly lf-YYYY-Www-YYYY-MM-DDTHHMMSSZ-....dump.gpg)." >&2
  exit 1
fi

DB_NAME=${LF_DB_NAME:-lightcone}
COMPOSE_FILE=${LF_COMPOSE_FILE:-$here/compose.yaml}
compose_file_args "$COMPOSE_FILE"
LOCAL_PG=${LF_RESTORE_LOCAL_PG:-}
TMP_GNUPG=""
OWN_GNUPG=0
WORK_TMP=""
RESTORE_DB=""
SWAP_DB=""
OLD_DB=""
CORE_STOPPED=0
SWAPPED=0
SUCCESS=0
LEDGER_WARNINGS=""
HOSTED_INCOMING_LEDGER=""

compose() {
  if [ -n "${LF_ENV_FILE:-}" ]; then
    docker compose --env-file "$LF_ENV_FILE" "${COMPOSE_FILE_ARGS[@]}" "$@"
  else
    docker compose "${COMPOSE_FILE_ARGS[@]}" "$@"
  fi
}

psql_do() {
  compose exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -tAc "$1"
}

cleanup() {
  local status=$?
  if [ "$SUCCESS" != "1" ]; then
    if [ "$LOCAL_PG" != "1" ]; then
      # Undo the swap if the live name is missing: rename the old database back, restart the core.
      if [ -n "$DB_NAME" ] && ! psql_do "select 1 from pg_database where datname='$DB_NAME'" 2>/dev/null | grep -q 1; then
        if [ -n "$OLD_DB" ] && psql_do "select 1 from pg_database where datname='$OLD_DB'" 2>/dev/null | grep -q 1; then
          if psql_do "alter database \"$OLD_DB\" rename to \"$DB_NAME\"" >/dev/null 2>&1; then
            psql_do "alter database \"$DB_NAME\" allow_connections true" >/dev/null 2>&1 || true
            echo "Rolled back: renamed $OLD_DB back to $DB_NAME." >&2
          else
            echo "Could not rename $OLD_DB back to $DB_NAME; check the database sessions and rename it by hand." >&2
          fi
        fi
      fi
      if [ "$SWAPPED" != "1" ] && psql_do "select 1 from pg_database where datname='$DB_NAME'" 2>/dev/null | grep -q 1; then
        psql_do "alter database \"$DB_NAME\" allow_connections true" >/dev/null 2>&1 || true
      fi
      if [ -n "$SWAP_DB" ] && psql_do "select 1 from pg_database where datname='$SWAP_DB'" 2>/dev/null | grep -q 1; then
        compose exec -T db dropdb -U postgres --if-exists --force "$SWAP_DB" >/dev/null 2>&1 || true
      fi
      if [ -n "$RESTORE_DB" ] && psql_do "select 1 from pg_database where datname='$RESTORE_DB'" 2>/dev/null | grep -q 1; then
        compose exec -T db dropdb -U postgres --if-exists --force "$RESTORE_DB" >/dev/null 2>&1 || true
      fi
      if [ "$CORE_STOPPED" = "1" ] && [ "$SWAPPED" != "1" ]; then
        if psql_do "select 1 from pg_database where datname='$DB_NAME'" 2>/dev/null | grep -q 1; then
          if compose up -d core >/dev/null 2>&1; then
            echo "The live database $DB_NAME is in place and the core was started again." >&2
          else
            echo "The live database $DB_NAME is in place, but the core did not start; run: docker compose --env-file \"$LF_ENV_FILE\" ${COMPOSE_FILE_ARGS[*]} up -d core" >&2
          fi
        fi
      fi
    fi
  fi
  if [ -n "${HOSTED_INCOMING_LEDGER:-}" ]; then
    compose run --rm --no-deps --entrypoint sh -T core -c \
      'rm -f "$LF_DELETION_LEDGER_FILE.restore-incoming"' >/dev/null 2>&1 || true
  fi
  if [ "$OWN_GNUPG" = "1" ] && [ -n "$TMP_GNUPG" ]; then
    GNUPGHOME="$TMP_GNUPG" gpgconf --kill gpg-agent >/dev/null 2>&1 || true
    rm -rf "$TMP_GNUPG"
  fi
  if [ -n "$WORK_TMP" ]; then rm -rf "$WORK_TMP"; fi
  s3_cleanup_temp
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
umask 077

WORK_TMP=$(mktemp -d)

# Fetch a named backup from S3 into the private work directory (ciphertext only).
if [ "${FILE#s3://}" != "$FILE" ]; then
  S3_FETCHED="$WORK_TMP/$base"
  if ! s3_download_uri "$FILE" "$S3_FETCHED"; then
    echo "Could not fetch backup from S3" >&2
    exit 1
  fi
  chmod 0600 "$S3_FETCHED"
  FILE="$S3_FETCHED"
fi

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

# Resolve the deletion ledger before touching anything; fail unless a ledger was found unless the
# operator explicitly passed --no-ledger. --ledger accepts the encrypted off-site copy or a plain file.
LEDGER_PLAIN=""
if [ "$NO_LEDGER" != "1" ]; then
  if [ -n "$LEDGER_ARG" ]; then
    if [ "${LEDGER_ARG#s3://}" != "$LEDGER_ARG" ]; then
      ledger_base=$(basename "$LEDGER_ARG")
      if [ -z "$ledger_base" ] || [ "$ledger_base" = "/" ] || [ "$ledger_base" = "." ] || [ "$ledger_base" = ".." ]; then
        echo "Invalid S3 ledger URI: $LEDGER_ARG" >&2; exit 1
      fi
      if ! s3_download_uri "$LEDGER_ARG" "$WORK_TMP/$ledger_base"; then
        echo "Could not fetch ledger from S3" >&2; exit 1
      fi
      LEDGER_ARG="$WORK_TMP/$ledger_base"
    fi
    if [ ! -f "$LEDGER_ARG" ] || [ ! -r "$LEDGER_ARG" ]; then
      echo "Cannot read ledger file: $LEDGER_ARG" >&2; exit 1
    fi
    LEDGER_PLAIN="$WORK_TMP/ledger.plain"
    case "$LEDGER_ARG" in
      *.gpg) gpg --quiet --yes --pinentry-mode loopback --decrypt "$LEDGER_ARG" > "$LEDGER_PLAIN" ;;
      *) cp "$LEDGER_ARG" "$LEDGER_PLAIN" ;;
    esac
    chmod 0600 "$LEDGER_PLAIN"
    if [ "$LOCAL_PG" != "1" ] && [ -z "${LF_DELETION_LEDGER_FILE:-}" ]; then
      echo "Set LF_DELETION_LEDGER_FILE in LF_ENV_FILE so the restored ledger can be stored in the state volume." >&2
      exit 1
    fi
  elif [ -z "${LF_DELETION_LEDGER_FILE:-}" ]; then
    echo "No deletion ledger is configured. Pass --ledger <file> with the off-site ledger copy, or --no-ledger if you know deleted accounts may return." >&2
    exit 1
  elif [ "$LOCAL_PG" = "1" ]; then
    if [ ! -f "$LF_DELETION_LEDGER_FILE" ]; then
      echo "Deletion ledger not found: $LF_DELETION_LEDGER_FILE. Pass --ledger <file> or --no-ledger." >&2
      exit 1
    fi
  fi
fi

if [ "$LOCAL_PG" = "1" ]; then
  TARGET=${LF_RESTORE_DB:?Set LF_RESTORE_DB for a local restore}
  PGHOST=${PGHOST:-${LF_DB_HOST:-127.0.0.1}}
  PGPORT=${PGPORT:-${LF_DB_PORT:-5432}}
  PGUSER=${PGUSER:-postgres}
  PGPASSWORD=${PGPASSWORD:-${LF_ADMIN_PASSWORD:-}}
  export PGHOST PGPORT PGUSER PGPASSWORD
  decrypt_backup | pg_restore --exit-on-error -d "$TARGET"
  if [ "$NO_LEDGER" != "1" ]; then
    LEDGER_ARGS=()
    if [ -n "$LEDGER_PLAIN" ] && [ -n "${LF_DELETION_LEDGER_FILE:-}" ]; then
      LEDGER_PATH="$LF_DELETION_LEDGER_FILE"
      LEDGER_ARGS=(--ledger-incoming "$LEDGER_PLAIN")
    elif [ -n "$LEDGER_PLAIN" ]; then
      LEDGER_PATH="$LEDGER_PLAIN"
    else
      LEDGER_PATH="$LF_DELETION_LEDGER_FILE"
    fi
    if ! LF_DB_HOST="$PGHOST" LF_DB_PORT="$PGPORT" LF_DB_NAME="$TARGET" \
      LF_DELETION_LEDGER_FILE="$LEDGER_PATH" \
      node "$root/apps/core/src/cli.ts" account reapply-deletions --backup-at "$BACKUP_AT" --require-ledger \
      ${LEDGER_ARGS[@]+"${LEDGER_ARGS[@]}"} \
      > "$WORK_TMP/reapply.json" 2> "$WORK_TMP/warnings"; then
      cat "$WORK_TMP/warnings" >&2
      echo "Restore failed while re-applying ledger deletions into $TARGET; the target database is incomplete and should be dropped." >&2
      exit 1
    fi
    LEDGER_WARNINGS=$(cat "$WORK_TMP/warnings")
    [ -n "$LEDGER_WARNINGS" ] && printf '%s\n' "$LEDGER_WARNINGS" >&2
  else
    echo "Restoring without a deletion ledger (--no-ledger): deleted accounts in this backup may return." >&2
  fi
  if [ -n "$LEDGER_WARNINGS" ]; then
    echo "WARNING: some ledger deletions could not be re-applied:" >&2
    printf '%s\n' "$LEDGER_WARNINGS" >&2
  fi
  SUCCESS=1
  echo "restore ok: $TARGET"
  exit 0
fi

# Hosted mode: resolve/import the ledger before changing anything in the database.
if [ "$NO_LEDGER" != "1" ] && [ -n "$LEDGER_PLAIN" ]; then
  HOSTED_INCOMING_LEDGER="${LF_DELETION_LEDGER_FILE}.restore-incoming"
  compose run --rm --no-deps --entrypoint sh -T core -c \
    'd=$(dirname "$LF_DELETION_LEDGER_FILE"); mkdir -p "$d"; cat > "${LF_DELETION_LEDGER_FILE}.restore-incoming"' < "$LEDGER_PLAIN"
elif [ "$NO_LEDGER" != "1" ]; then
  if ! compose run --rm --no-deps --entrypoint sh -T core -c 'test -f "$LF_DELETION_LEDGER_FILE"' >/dev/null 2>&1; then
    echo "Deletion ledger not found in the state volume (LF_DELETION_LEDGER_FILE). Pass --ledger <file> with the off-site ledger copy, or --no-ledger." >&2
    exit 1
  fi
fi

compose up -d db
tries=0
until compose exec -T db pg_isready -U postgres >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 30 ]; then echo "The database did not start; nothing was changed." >&2; exit 1; fi
  sleep 2
done
compose run --rm --no-deps core lf bootstrap

STAMP=$(date -u +%Y%m%d%H%M%S)
SUFFIX="${STAMP}_$$"
RESTORE_DB="${DB_NAME}_restore_${SUFFIX}"
SWAP_DB="${DB_NAME}_swap_${SUFFIX}"
OLD_DB="${DB_NAME}_old_${SUFFIX}"
compose exec -T db createdb -U postgres "$RESTORE_DB"
if ! decrypt_backup | compose exec -T db pg_restore -U postgres -d "$RESTORE_DB" --exit-on-error; then
  echo "Restore failed while loading $FILE into $RESTORE_DB; the live database is unchanged and the core was not stopped." >&2
  exit 1
fi

if ! compose stop core; then
  echo "Restore failed while stopping the core; the live database is unchanged. Check: docker compose --env-file \"$LF_ENV_FILE\" ${COMPOSE_FILE_ARGS[*]} ps" >&2
  exit 1
fi
CORE_STOPPED=1

if [ "$NO_LEDGER" != "1" ]; then
  if ! (
    if [ -n "$HOSTED_INCOMING_LEDGER" ]; then
      compose run --rm --no-deps -T -e LF_DB_NAME="$RESTORE_DB" core lf account reapply-deletions \
        --backup-at "$BACKUP_AT" --require-ledger --ledger-incoming "$HOSTED_INCOMING_LEDGER"
    else
      compose run --rm --no-deps -T -e LF_DB_NAME="$RESTORE_DB" core lf account reapply-deletions \
        --backup-at "$BACKUP_AT" --require-ledger
    fi
  ) > "$WORK_TMP/reapply.json" 2> "$WORK_TMP/warnings"; then
    cat "$WORK_TMP/warnings" >&2
    echo "Restore failed while re-applying ledger deletions; the live database $DB_NAME is unchanged. The trap will restart the core." >&2
    exit 1
  fi
  LEDGER_WARNINGS=$(cat "$WORK_TMP/warnings")
  [ -n "$LEDGER_WARNINGS" ] && printf '%s\n' "$LEDGER_WARNINGS" >&2
else
  echo "Restoring without a deletion ledger (--no-ledger): deleted accounts in this backup may return." >&2
fi

# Prepare the swap: block new connections and terminate other sessions on the live database.
LIVE_EXISTS=0
if psql_do "select 1 from pg_database where datname='$DB_NAME'" | grep -q 1; then
  LIVE_EXISTS=1
  if ! psql_do "alter database \"$DB_NAME\" allow_connections false" >/dev/null; then
    echo "Restore failed while disabling connections on $DB_NAME; the live database is unchanged. The trap will re-enable connections and restart the core." >&2
    exit 1
  fi
  psql_do "select pg_terminate_backend(pid) from pg_stat_activity where datname='$DB_NAME' and pid <> pg_backend_pid()" >/dev/null || true
  tries=0
  while [ "$(psql_do "select count(*) from pg_stat_activity where datname='$DB_NAME' and pid <> pg_backend_pid()")" != "0" ]; do
    tries=$((tries + 1))
    if [ "$tries" -ge 20 ]; then
      echo "Restore failed: sessions on $DB_NAME would not close; the live database is unchanged. The trap will re-enable connections and restart the core." >&2
      exit 1
    fi
    sleep 0.5
  done
fi

# Swap using a unique timestamped swap name, keeping the old database unless --drop-old.
if ! psql_do "alter database \"$RESTORE_DB\" rename to \"$SWAP_DB\"" >/dev/null; then
  echo "Restore failed renaming the restored database; the live database $DB_NAME is unchanged. The trap will drop the temporary database and restart the core." >&2
  exit 1
fi
if [ "$LIVE_EXISTS" = "1" ]; then
  if ! psql_do "alter database \"$DB_NAME\" rename to \"$OLD_DB\"" >/dev/null; then
    echo "Restore failed moving the live database aside; the live database $DB_NAME is unchanged. The trap will re-enable connections and restart the core." >&2
    exit 1
  fi
fi
if ! psql_do "alter database \"$SWAP_DB\" rename to \"$DB_NAME\"" >/dev/null; then
  echo "Restore failed putting the restored database in place as $DB_NAME; the old database is $OLD_DB. The trap will rename it back and restart the core; check docker compose ps and logs if it does not." >&2
  exit 1
fi
SWAPPED=1
if [ "$LIVE_EXISTS" = "1" ]; then
  psql_do "alter database \"$OLD_DB\" allow_connections true" >/dev/null 2>&1 || true
fi

compose up -d
wait_seconds=${LF_RESTORE_READY_TIMEOUT_SECONDS:-180}
case "$wait_seconds" in (*[!0-9]*|'') wait_seconds=180 ;; esac
tries=0
until compose exec -T core node -e "fetch('http://127.0.0.1:47801/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge $(( (wait_seconds + 1) / 2 )) ]; then
    echo "Restore swapped the new database into place but the core did not become ready within ${wait_seconds}s." >&2
    if [ "$LIVE_EXISTS" = "1" ]; then
      echo "The old database is preserved as $OLD_DB. Check docker compose logs core; to go back: start/stop core as needed and rename $DB_NAME to a backup name, then rename $OLD_DB to $DB_NAME." >&2
    fi
    exit 1
  fi
  sleep 2
done

if [ "$LIVE_EXISTS" = "1" ]; then
  if [ "$DROP_OLD" = "1" ]; then
    compose exec -T db dropdb -U postgres --if-exists --force "$OLD_DB"
    echo "Dropped old database $OLD_DB (--drop-old)."
  else
    size_bytes=$(psql_do "select pg_database_size('$OLD_DB')" || echo 0)
    size_human=$(awk -v b="${size_bytes:-0}" 'BEGIN { if (b >= 1073741824) printf "%.2f GB", b/1073741824; else if (b >= 1048576) printf "%.1f MB", b/1048576; else printf "%d KB", b/1024 }')
    echo "Old database kept as $OLD_DB ($size_human). Drop it when satisfied:"
    echo "  docker compose --env-file \"$LF_ENV_FILE\" ${COMPOSE_FILE_ARGS[*]} exec -T db dropdb -U postgres --force \"$OLD_DB\""
    echo "  (or rerun restore with --drop-old to drop it automatically after a successful restore)"
  fi
fi
if [ -n "$LEDGER_WARNINGS" ]; then
  echo "WARNING: some ledger deletions could not be re-applied (last active admin):" >&2
  printf '%s\n' "$LEDGER_WARNINGS" >&2
fi
SUCCESS=1
echo "restore ok: $DB_NAME"
