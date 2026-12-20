#!/bin/sh
# Deploy (or roll forward) the hosted stack.
#
#   LF_ENV_FILE=/etc/lightcone-forest/env deploy/hosted/deploy.sh
#
# Takes and ships an encrypted backup first, pulls and starts the pinned image (the core entrypoint
# runs bootstrap and migrations), waits for /readyz and reports the schema version before and after
# so the operator can see whether a migration ran. See docs/operations.md for rollback.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
: "${LF_ENV_FILE:?Set LF_ENV_FILE to the env file outside the repository}"
if [ ! -r "$LF_ENV_FILE" ]; then echo "Cannot read LF_ENV_FILE: $LF_ENV_FILE" >&2; exit 1; fi
set -a
# shellcheck disable=SC1090
. "$LF_ENV_FILE"
set +a

DB_NAME=${LF_DB_NAME:-lightcone}
COMPOSE_FILE=${LF_COMPOSE_FILE:-$here/compose.yaml}
compose() {
  docker compose --env-file "$LF_ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

# Back up before anything changes; deploy stops if the backup or off-site copy fails.
LF_ENV_FILE=$LF_ENV_FILE LF_COMPOSE_FILE=$COMPOSE_FILE "$here/backup.sh"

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
  if [ "$tries" -ge 90 ]; then
    echo "Deploy failed: the core did not become ready within 3 minutes. Run: docker compose --env-file \"$LF_ENV_FILE\" -f \"$COMPOSE_FILE\" logs core" >&2
    exit 1
  fi
  sleep 2
done

AFTER=$(schema_version)
[ -n "$AFTER" ] || AFTER=unknown
echo "Deploy complete. Schema before: $BEFORE; after: $AFTER."
if [ "$BEFORE" != "$AFTER" ]; then
  echo "A migration ran. Roll back the image only if its release notes say it runs on this schema; otherwise restore the backup taken before this deploy."
fi
