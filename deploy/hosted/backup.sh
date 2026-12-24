#!/usr/bin/env bash
# Encrypted, off-site database backup for the hosted deployment.
#
# Streams pg_dump (custom format) into GPG public-key encryption, writes a timestamped daily backup
# and the current ISO week's weekly copy, prunes locally by age (14 daily, 4 weekly = 28 days),
# copies ciphertext off-site with rsync (no --delete from the server), and only then updates the
# last-good stamp `lf check` reads. Plaintext never touches disk.
#
# Variables (can live in the LF_ENV_FILE outside the repository; only the keys listed below are read):
#   LF_ENV_FILE             env file to read keys from
#   LF_COMPOSE_FILE         compose file, or colon-separated files with their overrides (default: this directory's compose.yaml)
#   LF_DB_NAME              database name (default lightcone)
#   LF_BACKUP_DIR           absolute local backup directory (default: ./backups beside this script)
#   LF_BACKUP_STAMP_FILE    absolute stamp file (default: $LF_BACKUP_DIR/last-good)
#   LF_BACKUP_GPG_RECIPIENT public key fingerprint, for example 0123... (no WKD lookup)
#   LF_BACKUP_OFFSITE       rsync target (user@host:/path or a local directory), or
#                           s3://bucket/prefix for an S3-compatible target such as Backblaze B2
#   LF_BACKUP_SSH_PORT      optional ssh port for the off-site target
#   LF_BACKUP_S3_ENDPOINT   S3 target: https:// endpoint (for example https://s3.eu-central-003.backblazeb2.com)
#   LF_BACKUP_S3_REGION     S3 target: region (for example eu-central-003)
#   LF_BACKUP_S3_KEY_ID     S3 target: application key id (never logged or put in argv)
#   LF_BACKUP_S3_SECRET     S3 target: application key (never logged or put in argv)
#   LF_BACKUP_LOCAL_PG=1    use local pg_dump/PGHOST/PGPORT/PGUSER/PGPASSWORD (tests, self-hosters)
set -euo pipefail

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=lib.sh
. "$here/lib.sh"

if [ -n "${LF_ENV_FILE:-}" ]; then
  if [ ! -r "$LF_ENV_FILE" ]; then echo "Cannot read LF_ENV_FILE: $LF_ENV_FILE" >&2; exit 1; fi
  load_env_keys "$LF_ENV_FILE" LF_DB_NAME LF_BACKUP_DIR LF_BACKUP_STAMP_FILE \
    LF_BACKUP_GPG_RECIPIENT LF_BACKUP_OFFSITE LF_BACKUP_SSH_PORT LF_DELETION_LEDGER_FILE \
    LF_BACKUP_S3_ENDPOINT LF_BACKUP_S3_REGION LF_BACKUP_S3_KEY_ID LF_BACKUP_S3_SECRET
fi

DB_NAME=${LF_DB_NAME:-lightcone}
BACKUP_DIR=${LF_BACKUP_DIR:-$here/backups}
if [ "${BACKUP_DIR#/}" = "$BACKUP_DIR" ]; then
  echo "LF_BACKUP_DIR must be an absolute path (got: $BACKUP_DIR)" >&2
  exit 1
fi
STAMP=${LF_BACKUP_STAMP_FILE:-$BACKUP_DIR/last-good}
if [ "${STAMP#/}" = "$STAMP" ]; then
  echo "LF_BACKUP_STAMP_FILE must be an absolute path (got: $STAMP)" >&2
  exit 1
fi
RECIPIENT=${LF_BACKUP_GPG_RECIPIENT:?Set LF_BACKUP_GPG_RECIPIENT to the public key fingerprint}
OFFSITE=${LF_BACKUP_OFFSITE:?Set LF_BACKUP_OFFSITE to the off-site rsync target}
COMPOSE_FILE=${LF_COMPOSE_FILE:-$here/compose.yaml}
compose_file_args "$COMPOSE_FILE"

compose() {
  if [ -n "${LF_ENV_FILE:-}" ]; then
    docker compose --env-file "$LF_ENV_FILE" "${COMPOSE_FILE_ARGS[@]}" "$@"
  else
    docker compose "${COMPOSE_FILE_ARGS[@]}" "$@"
  fi
}

TMP_FILES=()
cleanup() {
  local file
  for file in "${TMP_FILES[@]:-}"; do
    [ -n "$file" ] && rm -f "$file"
  done
  TMP_FILES=()
  s3_cleanup_temp
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

umask 077
mkdir -p "$BACKUP_DIR" "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" "$BACKUP_DIR/ledger"
chmod 0755 "$BACKUP_DIR"

# Prune leftover partial temp files older than a day.
find "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" "$BACKUP_DIR/ledger" -type f -name '*.tmp' -mtime +0 -delete

STAMP_TS=$(date -u +%Y-%m-%dT%H%M%SZ)
WEEK=$(date -u +%G-W%V)
DAILY="lf-${STAMP_TS}-$$.dump.gpg"
WEEKLY="lf-${WEEK}-${STAMP_TS}-$$.dump.gpg"
DAILY_TMP="$BACKUP_DIR/daily/$DAILY.tmp"
WEEKLY_TMP="$BACKUP_DIR/weekly/$WEEKLY.tmp"
TMP_FILES+=("$DAILY_TMP" "$WEEKLY_TMP")

dump_database() {
  if [ "${LF_BACKUP_LOCAL_PG:-}" = "1" ]; then
    PGHOST=${PGHOST:-${LF_DB_HOST:-127.0.0.1}}
    PGPORT=${PGPORT:-${LF_DB_PORT:-5432}}
    PGUSER=${PGUSER:-postgres}
    PGPASSWORD=${PGPASSWORD:-${LF_ADMIN_PASSWORD:-}}
    export PGHOST PGPORT PGUSER PGPASSWORD
    pg_dump -Fc -d "$DB_NAME"
  else
    compose exec -T db pg_dump -U postgres -Fc "$DB_NAME"
  fi
}

# Stream plaintext straight into gpg; pipefail makes a failed dump fail the pipeline too.
dump_database | gpg --batch --yes --quiet --trust-model always --no-auto-key-locate \
  --recipient "$RECIPIENT" --encrypt --output - > "$DAILY_TMP"

mv "$DAILY_TMP" "$BACKUP_DIR/daily/$DAILY"
chmod 0600 "$BACKUP_DIR/daily/$DAILY"
cp "$BACKUP_DIR/daily/$DAILY" "$WEEKLY_TMP"
# Keep one weekly backup per ISO week: the newest replaces any earlier copies from this week.
rm -f "$BACKUP_DIR/weekly/lf-${WEEK}.dump.gpg" "$BACKUP_DIR/weekly/lf-${WEEK}-"*.dump.gpg
mv "$WEEKLY_TMP" "$BACKUP_DIR/weekly/$WEEKLY"
chmod 0600 "$BACKUP_DIR/weekly/$WEEKLY"

# Retention: 14 daily backups (0-13 days old) and 4 weekly backups (0-27 days old), within the
# 30-day deleted-account promise (#28) as long as this job keeps succeeding.
find "$BACKUP_DIR/daily" -type f -name 'lf-*.dump.gpg' -mtime +13 -delete
find "$BACKUP_DIR/weekly" -type f -name 'lf-*.dump.gpg' -mtime +27 -delete
find "$BACKUP_DIR/ledger" -type f -name 'lf-*.log.gpg' -mtime +34 -delete
find "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" "$BACKUP_DIR/ledger" -type f -name '*.tmp' -mtime +0 -delete

# The deletion ledger (account ids only) is copied encrypted on every run when it is enabled, so a
# restore onto a server that lost its state volume still has the deletion record.
if [ -n "${LF_DELETION_LEDGER_FILE:-}" ]; then
  LEDGER_NAME="lf-${STAMP_TS}-$$.log.gpg"
  LEDGER_TMP="$BACKUP_DIR/ledger/$LEDGER_NAME.tmp"
  TMP_FILES+=("$LEDGER_TMP")
  if [ "${LF_BACKUP_LOCAL_PG:-}" = "1" ]; then
    if [ -f "$LF_DELETION_LEDGER_FILE" ]; then cat "$LF_DELETION_LEDGER_FILE"; fi
  else
    compose run --rm --no-deps --entrypoint sh -T core -c \
      'if [ -f "$LF_DELETION_LEDGER_FILE" ]; then cat "$LF_DELETION_LEDGER_FILE"; fi'
  fi | gpg --batch --yes --quiet --trust-model always --no-auto-key-locate \
        --recipient "$RECIPIENT" --encrypt --output - > "$LEDGER_TMP"
  mv "$LEDGER_TMP" "$BACKUP_DIR/ledger/$LEDGER_NAME"
  chmod 0600 "$BACKUP_DIR/ledger/$LEDGER_NAME"
fi

# Copy encrypted backups off-site. For SSH/local targets rsync runs without --delete and
# prune-offsite.sh runs on the target. For S3 targets the script never sends DELETE, but a
# writeFiles key can still hide or overwrite objects, so retention and Object Lock live in the
# bucket, not on this server.
S3_MAX_SINGLE_PUT_BYTES=$((5 * 1024 * 1024 * 1024))

s3_upload_file() {
  local file=$1 key=$2 size md5 url
  size=$(file_size "$file")
  if [ "$size" -gt "$S3_MAX_SINGLE_PUT_BYTES" ]; then
    echo "Refusing to upload $(basename "$file"): file is over 5 GB and this script uses single-part PUT (multipart upload is not supported)." >&2
    return 1
  fi
  md5=$(md5sum "$file" | awk '{print $1}')
  S3_KEY=$key
  url=$(s3_url)
  s3_head "$url" || return 1
  if [ "$S3_STATUS" = "200" ] && [ -n "$S3_SIZE" ] && [ "$S3_SIZE" = "$size" ]; then
    echo "skip existing: $key"
    return 0
  fi
  s3_put "$url" "$file" "$md5" || return 1
  # Confirm the object exists with the right size, and check its MD5 ETag where the endpoint
  # returns one (B2 does for single-part uploads).
  s3_head "$url" || return 1
  if [ "$S3_STATUS" != "200" ]; then
    echo "S3 upload verification failed for $key: object is missing after PUT" >&2
    return 1
  fi
  if [ -z "$S3_SIZE" ] || [ "$S3_SIZE" != "$size" ]; then
    echo "S3 upload verification failed for $key: size mismatch (local $size, remote ${S3_SIZE:-missing})" >&2
    return 1
  fi
  if ! s3_etag_matches "$md5" "$S3_ETAG"; then
    echo "S3 upload verification failed for $key: ETag does not match the local MD5" >&2
    return 1
  fi
  echo "uploaded: $key"
}

if [ "${OFFSITE#s3://}" != "$OFFSITE" ]; then
  s3_parse_uri "$OFFSITE" || exit 1
  s3_require_config || exit 1
  S3_PREFIX=${S3_KEY%/}
  daily_offsite_ok=0
  for spec in 'daily lf-*.dump.gpg' 'weekly lf-*.dump.gpg' 'ledger lf-*.log.gpg'; do
    subdir=${spec%% *}
    pattern=${spec#* }
    [ -d "$BACKUP_DIR/$subdir" ] || continue
    if ! file_list=$(find "$BACKUP_DIR/$subdir" -maxdepth 1 -type f -name "$pattern" -print | LC_ALL=C sort); then
      echo "Failed to list local $subdir backups" >&2
      exit 1
    fi
    files=()
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      files+=("$file")
    done <<< "$file_list"
    if [ "${#files[@]}" -eq 0 ]; then
      if [ "$subdir" != "ledger" ]; then
        echo "No local $subdir backups found to upload" >&2
        exit 1
      fi
      continue
    fi
    for file in "${files[@]}"; do
      name=${file##*/}
      if [ -n "${S3_PREFIX:-}" ]; then key="${S3_PREFIX}/${subdir}/${name}"; else key="${subdir}/${name}"; fi
      if [ "$subdir" = "weekly" ]; then
        if [[ "$name" =~ ^lf-([0-9]{4}-W[0-9]{2})- ]]; then file_week=${BASH_REMATCH[1]}; else file_week=$WEEK; fi
        if [ -n "${S3_PREFIX:-}" ]; then week_prefix="${S3_PREFIX}/weekly/lf-${file_week}-"; else week_prefix="weekly/lf-${file_week}-"; fi
        list_rc=0
        s3_object_prefix_exists "$week_prefix" || list_rc=$?
        if [ "$list_rc" -eq 0 ]; then
          echo "skip existing: $key"
          continue
        elif [ "$list_rc" -ne 1 ]; then
          echo "S3 weekly list failed for $week_prefix" >&2
          exit 1
        fi
      fi
      s3_upload_file "$file" "$key" || exit 1
      if [ "$subdir" = "daily" ] && [ "$name" = "$DAILY" ]; then daily_offsite_ok=1; fi
    done
  done
  if [ "$daily_offsite_ok" != "1" ]; then
    echo "S3 backup did not upload or skip today's daily backup $DAILY" >&2
    exit 1
  fi
else
  SSH_OPTS=(-o BatchMode=yes)
  if [ -n "${LF_BACKUP_SSH_PORT:-}" ]; then
    SSH_OPTS+=(-p "$LF_BACKUP_SSH_PORT")
    export RSYNC_RSH="ssh -o BatchMode=yes -p $LF_BACKUP_SSH_PORT"
  else
    export RSYNC_RSH="ssh -o BatchMode=yes"
  fi
  case "$OFFSITE" in
    *:*)
      host=${OFFSITE%%:*}
      path=${OFFSITE#*:}
      ssh "${SSH_OPTS[@]}" "$host" "mkdir -p '$path/daily' '$path/weekly' '$path/ledger'"
      ;;
    *)
      mkdir -p "$OFFSITE/daily" "$OFFSITE/weekly" "$OFFSITE/ledger"
      ;;
  esac
  rsync -a --exclude '*.tmp' "$BACKUP_DIR/daily/" "$OFFSITE/daily/"
  rsync -a --exclude '*.tmp' "$BACKUP_DIR/weekly/" "$OFFSITE/weekly/"
  rsync -a --exclude '*.tmp' "$BACKUP_DIR/ledger/" "$OFFSITE/ledger/"
fi

# Stamp only after dump, encryption and the off-site copy all succeeded. The stamp holds only a
# time: 0644 in a 0755 directory so the unprivileged core container can read it.
STAMP_DIR=$(dirname "$STAMP")
if [ ! -d "$STAMP_DIR" ]; then mkdir -p "$STAMP_DIR"; chmod 0755 "$STAMP_DIR"; fi
if [ "$STAMP_DIR" = "$BACKUP_DIR" ]; then chmod 0755 "$STAMP_DIR"; fi
STAMP_TMP="$STAMP.tmp.$$"
TMP_FILES+=("$STAMP_TMP")
printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STAMP_TMP"
chmod 0644 "$STAMP_TMP"
mv "$STAMP_TMP" "$STAMP"
chmod 0644 "$STAMP"

echo "backup ok: $DAILY"
