# Upgrading

For an ordinary upgrade, see [self-hosting.md](self-hosting.md#upgrading): back up, pull, restart.
Migrations run on start.

This page is for installs from **before 0.1.0**, when the project was called great-filter. In
0.1.0 the identifiers changed:

| Was | Now |
|---|---|
| CLI `pnpm gf` | `pnpm lf` |
| environment `GF_*` | `LF_*` |
| database `gf` | `lightcone` for new installs; existing installs keep `gf` |
| schema `gf` | `lf` |
| roles `gf_owner`, `gf_app`, `gf_system` | `lf_owner`, `lf_app`, `lf_system` |
| session cookie `gf_session` | `lf_session` |
| user agent `great-filter/0.1` (and `-rss`, `-hn-bridge` variants) | `LightconeForest/0.1.0` |

Your data stays where it is. One command renames the schema and roles in place.

## Before you start

- `GF_*` variables are still read for one release when the `LF_*` one is unset, with a warning
  at start. Rename them in your environment when convenient.
- The database keeps its name `gf`. Set `LF_DB_NAME=gf` from now on. `compose.dev.yaml` still
  creates a database called `gf`, so development setups need it too.
- **The built-in model defaults are gone.** Before 0.1.0, the code assumed a language model at
  `http://127.0.0.1:8090/v1` and an embedding model at `http://127.0.0.1:11434/v1`, each with a
  fixed model name. Now nothing is assumed: set `LF_LLM_BASE_URL`, `LF_LLM_MODEL`,
  `LF_EMBEDDING_BASE_URL` and `LF_EMBEDDING_MODEL`, or set them under Settings → Models after
  the upgrade. **Use the same embedding model name as before.** Stored vectors are tagged with the
  model that made them, so a different name makes them unused until you re-embed.
- **The link secret's default changed.** If you never set `GF_LINK_SECRET`, links were signed
  with the old default `gf_link_secret_dev`; the new default is `lf_link_secret_dev`. Feedback
  links in past editions and feed items (Like, Less like this, Mute) would stop working. Step 4
  keeps them. Feed reader addresses don't depend on it: their tokens are random and stored hashed.
- The worker (`pnpm worker`) and its crontab are gone. The core runs everything, and the daily
  edition is now Settings → Instance schedule.

## Steps

1. **Back up.**

   ```sh
   pg_dump -h 127.0.0.1 -p 55432 -U postgres -Fc gf > gf-before-0.1.0.dump
   ```

   With `compose.dev.yaml`:
   `docker compose -f compose.dev.yaml exec -T postgres pg_dump -U postgres -Fc gf > gf-before-0.1.0.dump`.

2. **Stop the core**, and the old worker and any cron job that ran `pnpm gf` or `pnpm worker`.
   Nothing may be connected to the database during the next step.

3. **Update the code and rename, as the Postgres superuser.**

   ```sh
   git pull
   pnpm install
   LF_DB_NAME=gf LF_ADMIN_PASSWORD=<superuser password> pnpm lf upgrade-names
   ```

   This renames the schema `gf` to `lf` and the three roles to `lf_*`, in one transaction. It
   also sets each role's password from `LF_OWNER_PASSWORD`, `LF_APP_PASSWORD` and
   `LF_SYSTEM_PASSWORD` (or the development defaults when unset), because renaming a role clears
   an MD5 password. It doesn't rename the database. It refuses, and changes nothing, while
   anything is connected to the database.

   Running it again is safe: it says "Already upgraded. Nothing was changed." A re-run doesn't set
   the role passwords again. To change them later, set `LF_OWNER_PASSWORD`, `LF_APP_PASSWORD` and
   `LF_SYSTEM_PASSWORD` and run `lf bootstrap` as the superuser, which sets all three.

   It also notes on the schema that the database was renamed, so the core can warn about the
   link secret (step 4).

   If roles named `lf_*` already exist on the server, it stops, changes nothing and explains. This
   happens when the test suite of a newer checkout has run against the same Postgres:

   - If they are **in use**, usually by leftover `lf_test_*` databases from the tests, add
     `--rename-existing-roles <suffix>`, for example `--rename-existing-roles tests`. In the same
     transaction it renames them aside to `lf_owner_tests`, `lf_app_tests` and `lf_system_tests`,
     then renames your `gf_*` roles into place. Nothing is dropped. The leftover test databases
     now belong to the set-aside roles; drop them by hand when you like.
   - If they **own nothing**, `--replace-unused-roles` drops them instead. A role that owns
     something or is in use is never dropped.

4. **Set `LF_DB_NAME=gf`** wherever the core runs: your `.env`, shell profile or service file.
   If you never set a link secret, also set `LF_LINK_SECRET=gf_link_secret_dev` there, so
   feedback links in past editions keep working. `upgrade-names` and the core's start-up warning
   both say so when it applies. Later, replace it with a long random value
   (`openssl rand -hex 32`); links made before that change stop working then. If you expose the
   core beyond loopback, the core refuses either default, so set a random one first.

5. **Migrate.**

   ```sh
   LF_DB_NAME=gf pnpm lf migrate
   ```

6. **Restart the core** (`pnpm core`, or your service manager).

7. **Sign in again.** The session cookie's name changed, so everyone is signed out once. The
   first account that could sign in is now the **instance admin**, who sees Settings → Models and
   Settings → Instance schedule.

8. **Pick the embedding prefix that matches your model.** Under Settings → Models → Embedding
   model, the query prefix is now a setting, and the default is none. Before 0.1.0 the code always
   used the Qwen3 query instruction. If your embedding model is a Qwen3 embedding model, choose
   **Use the suggested template**: it is the same instruction, so your saved likes, mutes and
   interests keep matching without being embedded again. For any other model, keep "No prefix".

After the upgrade:

- The Reddit extension keeps working with its existing token. Reload the add-on from
  `apps/browser-extension/` to get the renamed version.
- Feed reader links and feedback links in old editions keep working: the tokens and the
  `LF_LINK_SECRET` (or your old `GF_LINK_SECRET`) are unchanged.
- If you changed the embedding model, use **Re-embed recent items** under Settings → Models.
- Per-item jobs the old worker left in the queue (`article_text`, `embedding` and so on) are never
  run by the core. They are harmless.

## If something goes wrong

The rename is one transaction: if it fails, nothing changed. To go back after a successful
upgrade, stop the core, restore the dump into a fresh `gf` database and run the old version:

```sh
dropdb -h 127.0.0.1 -p 55432 -U postgres gf
createdb -h 127.0.0.1 -p 55432 -U postgres gf
pg_restore -h 127.0.0.1 -p 55432 -U postgres -d gf gf-before-0.1.0.dump
```

The old version needs the `gf_*` roles back: rename them with
`ALTER ROLE lf_owner RENAME TO gf_owner` (and the same for `lf_app` and `lf_system`), then set
their passwords again.
