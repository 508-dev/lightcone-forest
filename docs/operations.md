# Operations runbook (hosted service)

This is the operator's runbook for the hosted Lightcone Forest service. It assumes a Linux server
with Docker Compose and a domain, and nothing else. The deploy kit lives in `deploy/hosted/`. For a
single self-hosted install, see [self-hosting.md](self-hosting.md); the same core commands and
backup scripts work there too.

The production stack is Postgres 17, the core (a published image pinned by tag) and Caddy for TLS.
Migrations run on deploy, in the core entrypoint, as they do for self-hosting. The deploy script
waits for `/readyz` before it reports success.

## What to prepare before the first deploy

- **Env file outside the repository**, for example `/etc/lightcone-forest/env`, mode `0600`. Copy
  `deploy/hosted/env.example` and replace every placeholder. Export `LF_ENV_FILE` to its path.
- **Domain records.** DNS points `LF_DOMAIN` at the server (ports 80 and 443 open). Caddy gets a
  certificate automatically.
- **Image registry access.** The core runs `LF_IMAGE`, default
  `ghcr.io/508-dev/lightcone-forest:0.1.0`. The operator must be able to pull it.
- **Off-site backup target.** An SSH account on another machine and a directory for encrypted
  backups, set as `LF_BACKUP_OFFSITE` (`user@host:/path`).
- **Backup encryption key.** Generate a GPG key pair offline. Put only the public key on the
  server keyring and set its recipient as `LF_BACKUP_GPG_RECIPIENT`; keep the private key offline
  with the passphrase, never on the server. Without the private key backups cannot be restored.
- **Alert delivery.** `lf check` prints one plain line per problem; send its output from a timer
  wherever you like. Built-in alert delivery by email comes with #18.
- **Metrics scraper token.** If Prometheus scrapes from another host, set `LF_METRICS=on` and
  `LF_METRICS_TOKEN`, and send `Authorization: Bearer <token>`.
- **Stripe keys later.** Billing (#34) is not built yet. Keep any Stripe keys in the same env file
  outside the repository when it arrives.

## Deploy

```sh
export LF_ENV_FILE=/etc/lightcone-forest/env
deploy/hosted/deploy.sh
```

`deploy.sh`:

1. takes and ships an encrypted backup with `backup.sh` (it stops if that fails);
2. records the newest applied migration name before the deploy;
3. runs `docker compose pull` and `docker compose up -d --remove-orphans`; the core entrypoint
   bootstraps the database roles, runs migrations and starts the core;
4. waits until `/readyz` answers for up to three minutes;
5. prints the schema version before and after, and says plainly when a migration ran.

Afterwards, open `https://<LF_DOMAIN>/admin` and check the operator console: accounts, queue, runs,
feeds, errors, storage.

### First deploy and the first account

On an empty database the core prints a one-time setup link to its log:

```sh
docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml logs core
```

Open it within 24 hours, create the workspace and the instance admin, then set the model endpoints
under **Settings → Models**.

## Roll back

**If no migration ran** (the deploy script prints the same schema version before and after):
change `LF_IMAGE` in the env file to the previous tag, then run the deploy (it backs up again) or
just recreate the core:

```sh
docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml up -d --no-deps core
# then wait for /readyz
docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml exec -T core \
  node -e "fetch('http://127.0.0.1:47801/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
```

**If a migration ran**, the schema is newer than the old image. Only roll the image back if the
release's `CHANGELOG.md` and migration notes say the previous version still runs on the new
schema; migrations in this project are forward-only, so a migration that rewrites or drops a shape
the old code reads will break it. When in doubt, trust only the "backward compatible" note for
that release. Otherwise restore the backup taken by `deploy.sh` just before the deploy
(`restore.sh`, below). That loses everything written between the backup and the rollback, so
mention that in any reader notice.

How to know whether a migration ran: the deploy output prints `Schema before: …; after: …`.
A changed value means at least one migration ran. You can also read the newest row in
`lf.kysely_migration`.

## Back up

```sh
export LF_ENV_FILE=/etc/lightcone-forest/env
deploy/hosted/backup.sh
```

The script runs `pg_dump -Fc` inside the `db` container, encrypts the dump with the public GPG key
(`LF_BACKUP_GPG_RECIPIENT`), writes it under `LF_BACKUP_DIR`:

- `daily/lf-YYYY-MM-DD.dump.gpg`: kept for 14 days;
- `weekly/lf-YYYY-Www.dump.gpg`: the latest backup of each ISO week, kept for 4 weeks (28 days).

It prunes older files locally, mirrors both directories to `LF_BACKUP_OFFSITE` over SSH with
`rsync --delete`, and only then writes the time of the last good backup to `last-good` (inside
`LF_BACKUP_DIR`, mounted as `/app/var/backups/last-good` in the core). `lf check` reads that stamp.

**Retention and deleted accounts.** The 30-day deletion promise (#28) allows a deleted account to
survive only until backups expire. Daily backups are kept 14 days and weekly backups 28 days, so a
deleted account can survive in backups for at most **28 days**. Encrypted off-site backups are
deleted by the same mirror. Rotate or expire backups sooner if the privacy policy says so.

Run it from a host timer, for example a daily root crontab entry at 03:15:

```cron
15 3 * * * LF_ENV_FILE=/etc/lightcone-forest/env /opt/lightcone-forest/deploy/hosted/backup.sh >>/var/log/lightcone-backup.log 2>&1
```

Only encrypted files leave the server. The database password and `LF_SECRETS_KEY` are not in the
dump, but keep a separate offline copy of the env file secrets: without `LF_SECRETS_KEY`, saved
mailbox and social credentials and model API keys cannot be read; without `LF_LINK_SECRET`, old
feedback links stop working.

To check a backup decrypts (on the machine that holds the offline private key):

```sh
GNUPGHOME=/path/to/offline-key gpg --decrypt lf-YYYY-MM-DD.dump.gpg | head -c 16 | xxd
```

## Restore

Restoring replaces the live database. Expect a short outage and data loss back to the backup's
time; tell readers afterwards. The private GPG key must be available to `gpg` through `GNUPGHOME`.

```sh
export LF_ENV_FILE=/etc/lightcone-forest/env
export GNUPGHOME=/path/to/offline-key
deploy/hosted/restore.sh --yes /path/to/backups/daily/lf-YYYY-MM-DD.dump.gpg
```

`restore.sh` ensures the database roles exist (`lf bootstrap`), stops the core, drops and recreates
the database, restores the dump, starts the stack and waits for `/readyz`. The core then runs any
migrations that are newer than the backup. Check `/admin` and make an edition if needed. Without
`--yes` the script asks for confirmation.

The restore round trip is tested in the normal test suite with local `pg_dump`, `pg_restore` and a
throwaway GPG key; Docker is not needed for that test.

## Staging

`deploy/hosted/compose.staging.yaml` is a compose override that adds a standalone fake model server
(`deploy/hosted/fake-models.mjs`, Node standard library only) and points the core at it. It returns
synthetic model answers and deterministic vectors, so staging never calls a real model endpoint.

```sh
export LF_ENV_FILE=/etc/lightcone-forest/staging.env   # separate domain, database name and secrets
docker compose --env-file "$LF_ENV_FILE" \
  -f deploy/hosted/compose.yaml -f deploy/hosted/compose.staging.yaml up -d
```

Use a staging-only domain and `LF_PUBLIC_BASE_URL`, and keep staging's off-site backup target
separate. To point staging at a cheap hosted endpoint instead, override `LF_LLM_BASE_URL`,
`LF_LLM_MODEL`, `LF_EMBEDDING_BASE_URL` and `LF_EMBEDDING_MODEL` in the staging env file and omit
the override.

## Monitoring and checks

- `GET /healthz` is liveness (`{"ok":true}`).
- `GET /readyz` is readiness. It returns 503 with `reason: database` when the database is
  unreachable, or `reason: job-runner` when this instance should run jobs and no core holds the
  runner lease. It reveals nothing else.
- `GET /metrics` is Prometheus text format. It is off unless `LF_METRICS=on`; when on it answers
  only from loopback or with `Authorization: Bearer $LF_METRICS_TOKEN`. It shows counts and ages
  only (queue, runs, due editions, model requests/errors by code, feed polls, database size, disk),
  never content or workspace names.
- `lf check` exits non-zero with one line per problem: stuck queue, too many failed runs in the
  last hour, high model error rate, low disk, or a stale or missing backup stamp. Thresholds are
  `LF_CHECK_*` in the env file. Run it every five minutes from a timer and forward its output:

  ```sh
  docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml exec -T core \
    lf-entrypoint lf check
  ```

- `lf errors` prints the last 24 hours of unexpected errors grouped by sanitised code as JSON.
- `/admin` shows the last 24 hours grouped by code, plus accounts, plans, queue, runs, feeds, model
  errors, blocked hosts and storage.

**What is kept.** Logs never contain reader content, personal URLs, email addresses, credentials
or model text. Client IP addresses are not stored or logged; the core uses the socket address only
for a short in-memory rate limit. Unexpected errors are stored in `error_event` for 14 days as a
time, a route or task, a sanitised code and stack frames without message text.

## Rotate secrets

Change one secret at a time, restart, and check `/readyz` and `/admin`.

- **Database role passwords (`LF_OWNER_PASSWORD`, `LF_APP_PASSWORD`, `LF_SYSTEM_PASSWORD`).**
  Generate new values, update the env file, then apply them with the idempotent bootstrap as the
  superuser:

  ```sh
  docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml run --rm --no-deps core lf bootstrap
  docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml restart core
  ```

  Existing connections keep the old password until the restart. To change the Postgres superuser
  password (`LF_ADMIN_PASSWORD`), update it inside Postgres interactively and put the same new value
  in the env file:

  ```sh
  docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml exec db psql -U postgres -d postgres
  # in psql: \password postgres
  ```

- **Link and session/CSRF secret (`LF_LINK_SECRET`).** Generate `openssl rand -base64 32`, update
  the env file and restart the core. Readers stay signed in (sessions are random server-side
  tokens), but feedback links in editions made before the change stop working and open login forms
  need a reload.
- **Secrets key (`LF_SECRETS_KEY`).** This encrypts saved model API keys, mailbox passwords and
  social credentials. There is no re-encryption command yet; do not replace it while readers depend
  on connected accounts, because the old ciphertext becomes unreadable. Keep a secure offline
  copy. When a re-encryption tool exists, rotate with it; until then, treat it as long-lived.
- **Model API keys.** Saved keys are changed under **Settings → Models** (encrypted with
  `LF_SECRETS_KEY`); environment keys are rotated in the env file and a core restart. Revoke the
  old key at the provider, then use **Test** under Settings → Models.
- **Metrics token (`LF_METRICS_TOKEN`).** Generate a new random token, update it in the env file
  and in the scraper, and restart the core. The old token stops working at once.
- **Stripe keys (later).** Keep secret and webhook keys only in the env file. Rotate in the Stripe
  dashboard, update the env file, restart the core, and confirm webhooks are accepted.

## Handle an incident

1. **Look first.** Run `lf check`, open `/admin`, and read recent logs:

   ```sh
   docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml ps
   docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml logs --tail=200 core
   docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml exec -T core \
     lf-entrypoint lf errors
   ```

   `/readyz` tells you database versus job runner. `lf check` catches stuck queues, failing runs,
   model errors, low disk and stale backups.
2. **Pause runs if needed.** Set `LF_JOBS=off` in the env file and restart the core. The web UI and
   existing editions stay available, but no new jobs or scheduled editions start. Remove the line
   and restart to resume. To pause one workspace, turn its schedule off under **Settings →
   Schedule** (or suspend the account from `/admin` for a sole-member workspace). **Stop** on Today
   ends the current run between items.
3. **Model provider trouble.** Check Settings → Models → Test, look at the error codes in
   `/admin`, and rotate the key if it was refused. The core retries transient failures and builds
   without social signals when that step fails.
4. **Disk nearly full.** Check `lf check` and `/admin` storage. Enlarge the disk or volume; do not
   delete the database or backups to make room. Vacuuming (`VACUUM`) is safe; never drop tables by
   hand.
5. **Data loss or bad deploy.** Stop the core with `LF_JOBS=off` or `docker compose stop core`,
   restore the newest good backup with `restore.sh`, then start again. Record the backup's time: any
   editions, accounts or settings created after it are gone.
6. **Tell readers.** Say plainly what happened, whether the service is read-only or unavailable,
   what data is affected (including any editions lost back to a restore point), and what they need
   to do, if anything (for example reconnect a mailbox if `LF_SECRETS_KEY` was lost). Do not claim
   that no data was exposed until you have checked logs and access. The privacy policy (#32) and
   any legal duty decide how much detail and how quickly to report a data incident. Admit the limit
   of what backups contain; never promise a restore point that was not tested.
