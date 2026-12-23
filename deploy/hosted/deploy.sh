#!/usr/bin/env bash
# Deploy (or roll forward) the hosted stack.
#
#   LF_ENV_FILE=/etc/lightcone-forest/env deploy/hosted/deploy.sh
#
# On an existing deployment it takes and ships an encrypted backup first (a first deploy with no db
# container skips that with a notice), pulls and starts the pinned image (the core entrypoint runs
# bootstrap and migrations), waits for /readyz within LF_DEPLOY_READY_TIMEOUT_SECONDS (default 180)
# and reports the schema version before and after. If a migration ran, the previous image will not
# start on the new schema: roll back by restoring the pre-deploy backup. See docs/operations.md.
set -euo pipefail

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=lib.sh
. "$here/lib.sh"

: "${LF_ENV_FILE:?Set LF_ENV_FILE to the env file outside the repository}"
if [ ! -r "$LF_ENV_FILE" ]; then echo "Cannot read LF_ENV_FILE: $LF_ENV_FILE" >&2; exit 1; fi
load_env_keys "$LF_ENV_FILE" LF_DB_NAME LF_COMPOSE_FILE LF_DEPLOY_READY_TIMEOUT_SECONDS

DB_NAME=${LF_DB_NAME:-lightcone}
COMPOSE_FILE=${LF_COMPOSE_FILE:-$here/compose.yaml}
compose_file_args "$COMPOSE_FILE"
WAIT_SECONDS=${LF_DEPLOY_READY_TIMEOUT_SECONDS:-180}
case "$WAIT_SECONDS" in (*[!0-9]*|'') WAIT_SECONDS=180 ;; esac

compose() {
  docker compose --env-file "$LF_ENV_FILE" "${COMPOSE_FILE_ARGS[@]}" "$@"
}

# Back up before anything changes, except on a first deploy with no db container yet. Only an
# explicit, successful `compose ps` with empty output counts as "no container"; a failing compose
# command must not silently skip the backup.
SKIP_BACKUP=0
if DB_CONTAINERS=$(compose ps -a -q db 2>/dev/null); then
  if [ -z "$DB_CONTAINERS" ]; then
    echo "No db container yet (first deploy); skipping the pre-deploy backup."
    SKIP_BACKUP=1
  fi
else
  echo "Could not check for the db container; attempting the pre-deploy backup." >&2
fi
if [ "$SKIP_BACKUP" != "1" ]; then
  LF_ENV_FILE="$LF_ENV_FILE" LF_COMPOSE_FILE="$COMPOSE_FILE" "$here/backup.sh"
fi

schema_version() {
  compose exec -T db psql -U postgres -d "$DB_NAME" -tAc \
    "select coalesce((select name from lf.kysely_migration order by name desc limit 1),'none')" 2>/dev/null | tr -d '\r\n' || true
}
BEFORE=$(schema_version)
[ -n "$BEFORE" ] || BEFORE=unknown

compose pull
compose up -d --remove-orphans

tries=0
until compose exec -T core node -e "fetch('http://127.0.0.1:47801/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge $(( (WAIT_SECONDS + 1) / 2 )) ]; then
    echo "Deploy failed: the core did not become ready within ${WAIT_SECONDS}s. Run: docker compose --env-file \"$LF_ENV_FILE\" ${COMPOSE_FILE_ARGS[*]} logs core" >&2
    exit 1
  fi
  sleep 2
done

AFTER=$(schema_version)
[ -n "$AFTER" ] || AFTER=unknown
echo "Deploy complete. Schema before: $BEFORE; after: $AFTER."
if [ "$BEFORE" != "$AFTER" ]; then
  echo "A migration ran. The migrator refuses an older image on this schema; roll back by restoring the backup taken before this deploy (see docs/operations.md)."
fi
