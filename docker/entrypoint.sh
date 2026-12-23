#!/bin/sh
# Start-up for the core container: bootstrap the database (roles and schemas, as the Postgres superuser),
# run the migrations (as the owner role), then start the core without the superuser password.
# Bootstrap and migrations are idempotent, so this is safe on every start.
set -eu
cd /app

if [ "${1:-}" = "lf" ]; then
  # `docker compose run --rm core lf <command>`: run the CLI instead of the core.
  shift
  exec node apps/core/src/cli.ts "$@"
fi

if [ "${1:-}" = "inbound" ]; then
  # `lf-entrypoint inbound`: the inbound SMTP bridge for newsletter forwarding. It needs no database, runs
  # no migrations and is configured only by LF_INBOUND_* (see bridges/inbound/README.md).
  # Two malloc arenas, not one per parser thread: the parser's memory then goes back to the system instead of
  # staying fragmented across arenas (measured: peak memory under a hostile mix 150 MB, not 230 MB).
  export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"
  exec python3 -B bridges/inbound/bridge.py
fi

if [ -n "${LF_ADMIN_PASSWORD:-}" ]; then
  tries=0
  until node apps/core/src/cli.ts bootstrap; do
    tries=$((tries + 1))
    if [ "$tries" -ge 30 ]; then
      echo "The database did not accept the bootstrap after 30 tries. Check LF_ADMIN_PASSWORD and the db service." >&2
      exit 1
    fi
    echo "Waiting for the database ($tries)..." >&2
    sleep 2
  done
else
  echo "LF_ADMIN_PASSWORD is not set: skipping the bootstrap (roles and schemas must already exist)." >&2
fi
node apps/core/src/cli.ts migrate
unset LF_ADMIN_PASSWORD
exec node apps/core/src/index.ts
