# Self-hosting

Lightcone Forest is one core process and one Postgres database. `compose.yaml` runs both. This page
covers what you need, the first start, exposing it safely, backups, upgrades, the daily schedule,
and logs.

## Requirements

- Docker with Compose v2 (`docker compose`), on Linux, macOS, or Windows (WSL 2).
- About 1 GB of memory for the core and Postgres together, and a few GB of disk. The database
  grows with your sources: every story, its summary, and its vector are kept.
- A language model and an embedding model behind an OpenAI-compatible API: a hosted service
  (OpenAI, OpenRouter) or one you run (Ollama, llama.cpp, vLLM, and LM Studio). See
  [models.md](models.md). You can start without them: fetching works, enriching, and building wait
  until both are set.

Without Docker: Node.js 22, pnpm, Postgres 17, and Python 3.11+ (for newsletters). See
[DEVELOPMENT.md](DEVELOPMENT.md).

## First start

```sh
git clone https://github.com/508-dev/lightcone-forest.git
cd lightcone-forest
cp .env.example .env
```

Edit `.env` and replace every value marked as required: the superuser password, the three role
passwords, and the link secret. `openssl rand -base64 32` makes a good value. Also set
`LF_SECRETS_KEY` (same command) if you want newsletters, Bluesky, Mastodon, or saved model API keys.
Keep a copy of `.env` somewhere safe: the secrets key can't be recovered.

The app footer links to the source for its release by default. If you run modified code, set
`LF_SOURCE_URL` in `.env` to an HTTPS URL for the corresponding source. Invalid values fall back
to the release link with a startup warning.

```sh
docker compose up -d --build
docker compose logs core
```

The log ends with a one-time setup link:

```
No account exists yet. To set up this instance, open this one-time link within 24 hours:

  http://127.0.0.1:47801/setup?token=…
```

Open it, name your workspace, choose an email and password, check the time zone, and you land on
Today. That account is the **instance admin**: it alone sets the models (Settings → Models) and
the schedule (Settings → Instance schedule). The link works once, and for 24 hours. If it expires, restart
the core (`docker compose restart core`) for a new one. After the first account exists, `/setup`
is gone.

Then follow Today's guided first-run steps: connect models, add sources (see
[sources.md](sources.md)), choose a schedule, and make your first edition.

More accounts are made from the command line:

```sh
docker compose exec core lf-entrypoint lf admin create-workspace --name "Second reader"
docker compose exec core lf-entrypoint lf users invite --workspace second-reader --email reader@example.org
```

The second command prints a one-time link to send to that reader.

## What each container does

| Container | What it does |
|---|---|
| `db` (`postgres:17`) | The database. Not published on any port; only the core reaches it. Data in the `pgdata` volume. |
| `core` (built from `Dockerfile`) | On each start: creates the database roles and schemas if needed (as the Postgres superuser), runs the migrations, then starts the web UI, the API, the job runner, and the daily schedule, without the superuser password. Runs the newsletter bridge (Python) as a child process. Its state (newsletter cursors) is in the `state` volume. |

The core runs as an unprivileged user. Its health check calls `/healthz`.

## Exposing it safely

By default the core is published on `127.0.0.1:47801` only: just this machine can reach it. To
read your editions on other devices, choose one of these.

- **A private network** such as Tailscale or WireGuard. Use Tailscale Serve (or similar) to give
  the core an `https://` name on your tailnet, set `LF_PUBLIC_BASE_URL` to that address, and keep
  the bind address on loopback.
- **A reverse proxy with TLS** (Caddy, nginx, Traefik) in front of `127.0.0.1:47801`. Set
  `LF_PUBLIC_BASE_URL=https://your.domain` and restart the core. Sign-in cookies are then marked
  `Secure`, and links in editions use that address.

Don't publish the core on a public address over plain HTTP: passwords and session cookies would
cross the network unencrypted. `LF_PUBLIC_BASE_URL` must be the exact origin readers use, because
forms from any other origin are refused.

Feed readers fetch editions from `/feeds/<token>/editions.atom`, and the Reddit extension posts to
`/api/v1/ingest`. Both must be able to reach the address you chose.

## Crawlers and search indexing

By default the core tells search engines and crawlers to stay away: it serves a deny-all
`/robots.txt` (`User-agent: *` / `Disallow: /`), sends `X-Robots-Tag: noindex, nofollow` on every
response (including errors, feeds, and API responses), and every HTML page carries
`<meta name="robots" content="noindex, nofollow">`. This does not change how the core's own fetcher
and its handling of other sites' `robots.txt` (#25) work.

**Search indexing** under **Settings → Instance** (or `LF_SEARCH_INDEXING`) has three values:

- **Off** (the default, `LF_SEARCH_INDEXING=off`): the deny-all behaviour above.
- **Only the public demo edition** (`LF_SEARCH_INDEXING=demo`): search engines may index only the
  public demo's clean HTML pages (`/demo`, `/demo/YYYY-MM-DD`, `/demo/YYYY-MM-DD/left-out`).
  `/robots.txt` is `User-agent: *` / `Allow: /demo$` / `Allow: /demo/` / `Allow: /static/` /
  `Disallow: /`, with `Allow` before the broad `Disallow` so both first-match and longest-match
  crawlers allow the clean demo pages, and `/static/` so crawlers can fetch the demo's stylesheet
  and fonts (those responses still carry `noindex`). Each clean demo page omits `X-Robots-Tag` and
  the robots meta tag and carries `<link rel="canonical">` to its clean URL. Everything else keeps
  `noindex, nofollow`: reader pages, sign-in, Settings, the API and feedback links, demo URLs with
  a query string such as `?why=`, `/demo-x`, and other demo-shaped paths, and `/demo`'s 404
  responses while the demo is off.
- **Everything** (`LF_SEARCH_INDEXING=on` or `all`): the core serves no `/robots.txt` (404) and
  omits the header and meta tag from every response.

Existing saved settings from before the third value keep their meaning: `true` means Everything
and `false` means Off. For `LF_SEARCH_INDEXING`, `off` (or `false`/`0`), `demo`, and `on`/`all`
(or `true`/`1`) are recognised; any other value — including an empty value or wrong case — is
unrecognised and fails closed to Off.

## Backups

Back up the database; everything is in it except `.env` and the newsletter cursors.

```sh
docker compose exec -T db pg_dump -U postgres -Fc lightcone > lightcone-$(date +%F).dump
```

Keep `.env` with your backups, or at least `LF_SECRETS_KEY` and `LF_LINK_SECRET`: without the
secrets key, saved passwords and API keys can't be read, and without the link secret, feedback
links in old editions stop working.

For scripted, encrypted backups with a tested restore, use `deploy/hosted/backup.sh` and
`deploy/hosted/restore.sh` with `LF_ENV_FILE=.env`, `LF_COMPOSE_FILE=compose.yaml`,
`LF_BACKUP_GPG_RECIPIENT` (a key fingerprint), an off-site `LF_BACKUP_OFFSITE` target, and an
**absolute** `LF_BACKUP_DIR`. They keep 14 daily and 4 weekly (28-day) encrypted backups and write
the last-good stamp `lf check` reads; retention holds while the backup job and the off-site prune
script (`prune-offsite.sh`, run on the backup target) keep succeeding, and `lf check` alerts after
26 hours without a good backup. See [operations.md](operations.md) for the variables and restore
steps.

Account deletion removes rows from the live database at once, but older backups still hold them until
those backups are replaced or expired. Keep a backup retention period of at most 30 days if you make
the 30-day deletion promise in the privacy policy; the hosted scripts keep at most 28 days of
backups while the backup job and off-site prune timer keep succeeding, and 35 days of encrypted
deletion-ledger copies when the ledger is enabled. Deleting a row does not rewrite existing dumps;
the hosted restore re-applies deletions from the deletion ledger.

To restore, with the same `.env` as the backup:

```sh
docker compose up -d            # a fresh install creates the database roles on its first start
docker compose stop core
docker compose exec -T db dropdb -U postgres lightcone
docker compose exec -T db createdb -U postgres lightcone
docker compose exec -T db pg_restore -U postgres -d lightcone < lightcone-2026-12-01.dump
docker compose start core
```

The core bootstraps and migrates on start, so a backup from an older version is upgraded as it
starts.

## Upgrading

```sh
docker compose exec -T db pg_dump -U postgres -Fc lightcone > before-upgrade.dump
git pull
docker compose up -d --build
docker compose logs core
```

Migrations run automatically on start. Read `CHANGELOG.md` first: some releases ask for a step of
their own. Upgrading from a release before 0.1.0 (when the project was called great-filter) needs
the steps in [upgrading.md](upgrading.md).

## The daily schedule

Nothing runs on its own until you turn it on. Under **Settings → Instance schedule** the instance admin
turns on each workspace's daily edition and picks a time (06:00 by default) in that workspace's
time zone. At that time the core makes yesterday's edition, exactly as Today's button would.
Today shows the next edition's time, or "Schedule off".

- If the machine was asleep or the core was stopped at that time, the edition is still made when
  the core comes back within the catch-up window (12 hours by default, on the same page). Older
  misses are skipped and noted.
- A workspace with a run already in progress waits for it.
- Clock changes are handled: one edition per local day.
- Under **Lead window** the instance admin can set `schedule.lead_minutes` (default 0). With a
  window, scheduled runs start within that many minutes before their slot, spread deterministically
  per workspace, so editions are ready by the slot instead of starting at it. A start never goes
  before the end of the edition day in the workspace's time zone, or for Hacker News subscribers
  before two hours after that UTC day ends, and never later than the slot itself. Catch-up and clock
  changes work as before, and a local day still runs at most once.
- `LF_JOBS=off` turns off the job runner and the schedule.
- `docker compose exec core lf-entrypoint lf schedule status` lists every workspace's schedule
  and next run.

## Larger instances

These settings are mostly for instances with many workspaces; a self-hosted install can leave them
alone.

- `LF_JOB_CONCURRENCY` (default 1) sets how many pipeline jobs the core runs at once. Different
  workspaces run in parallel; a workspace's own steps, runs, and interest proposals stay serial
  through its own job queue, so one large workspace cannot take more than one job slot. The
  background database pool grows with this setting (about two connections per job plus six for the
  runner lease, LISTEN, and short housekeeping queries); the web pool adds up to ten more, so
  Postgres must allow that many connections. Shared work leases do not hold a transaction or
  connection across a model call or fetch, so a low `idle_in_transaction_session_timeout` is safe.
- `LF_MODEL_CONCURRENCY_CHAT` and `LF_MODEL_CONCURRENCY_EMBEDDING` (default 1 each) cap concurrent
  requests to the language and embedding endpoints across the whole process. Raise them with
  `LF_JOB_CONCURRENCY` if the model server can take more, or leave them low to protect one GPU.
  Settings → Models Test uses a small reserved slot so it does not wait behind pipeline calls.
- Shared items are enriched once: a second workspace that needs the same item waits for the first
  and picks up the stored result, and shared theme caches and grouping answers for shared-item
  pairs are claimed the same way. Item-specific failures (invalid JSON, an answer cut off at the output ceiling, an empty vector) are
  remembered for about a day; configuration, network, timeout, and server failures are retried.
  Shared feeds and Hacker News days keep their existing fetch claims. The optional shared-sources
  background job (`shared_prefetch`, `LF_SHARED_PREFETCH`) uses the same claims, model caps, and
  per-endpoint request budgets; see [Shared sources in the background](#shared-sources-in-the-background).
- `LF_FETCH_HOST_CONCURRENCY` sets the maximum simultaneous guarded requests per host (default 1);
  `LF_FETCH_HOST_GAP_MS` sets the minimum milliseconds between request starts to a host (default 0).
  These limits apply across workspaces and to redirect destinations. Set `LF_FETCH_INFO_URL` to an
  HTTP or HTTPS page describing your service and how site owners can opt out. It overrides the
  information URL saved under Settings → Instance; without either, the project repository is used.
  The same page holds the instance opt-out host list. An invalid nonempty `LF_FETCH_INFO_URL`
  prevents startup with a configuration error; an empty value is treated as unset. The information
  URL is included on archive, social, and core Hacker News requests as well as feed and article
  requests. The separate Hacker News bridge follows at most five redirects and does not read
  instance settings.

## Mail

Outbound mail is optional and off until you configure it. With no mail settings, nothing changes:
features that need to send mail say plainly that mail is not set up, and nothing is queued.

The instance admin configures it under **Settings → Instance → Mail**:

- **SMTP host and port**;
- **security:** implicit TLS (usually port 465), STARTTLS required (usually port 587), or none;
- **username and password** (optional when your relay needs no login);
- **from address and name**, and an optional **reply-to** address.

"None" security is allowed only when the host is loopback (`localhost`, `127.x.x.x` or `::1`), for a
local relay on the same machine. Any other host must use TLS, and certificates are verified. If a
local loopback relay uses a self-signed certificate, tick **Allow a self-signed certificate** in the
form (it is accepted only for a loopback host) or set `LF_SMTP_ALLOW_SELF_SIGNED=1`; do not disable
certificate checking for a remote host.

The saved SMTP password is encrypted with `LF_SECRETS_KEY` and is never shown back; leave the field
blank to keep it, enter a new value to replace it, or tick **Remove the saved password** to clear
it. Every setting can instead be set from the
environment, which wins over the saved value and is marked as coming from the environment on the
page:

| Variable | Meaning |
|---|---|
| `LF_SMTP_HOST` | SMTP server hostname or IP address |
| `LF_SMTP_PORT` | SMTP port (default 587) |
| `LF_SMTP_SECURITY` | `tls` (implicit TLS), `starttls` (required), or `none` (loopback only) |
| `LF_SMTP_USERNAME` | SMTP username, if the server uses authentication |
| `LF_SMTP_PASSWORD` | SMTP password |
| `LF_SMTP_FROM` | From address |
| `LF_SMTP_FROM_NAME` | From display name |
| `LF_SMTP_REPLY_TO` | Reply-to address |
| `LF_SMTP_ALLOW_SELF_SIGNED` | `1` allows a self-signed certificate from a loopback relay only |
| `LF_MAIL_GLOBAL_HOURLY_LIMIT` | Most messages of one kind across all addresses per hour (default 100) |
| `LF_MAIL_EDITION_HOURLY_LIMIT` | Most edition emails across all addresses per hour (default 1000; edition mail has its own cap) |
| `LF_MAIL_EDITION_MAX_AGE_HOURS` | How long deferred edition mail keeps retrying after the edition was built (default 12) |

Use **Test** on that page to send a short message to the instance admin's own address; it waits at
most 15 seconds and reports "Test message sent." or what failed in plain words. The same test is
available from the shell:

```sh
docker compose exec core lf-entrypoint lf mail test you@example.org
```

Mail is queued as a job with retries and backoff. Temporary failures before DATA (4xx replies,
connection errors, and timeouts) retry up to eight attempts (about 29 minutes); permanent 5xx replies
stop at once. A failure after DATA with no final reply is recorded as `unknown` and not retried, so a
message is never sent twice; a send row is marked `sending` before SMTP. If the core crashes during
a send, its stale job lock is cleared when the core restarts (graphile-worker's own four-hour lock
timeout is unchanged), and hourly maintenance turns rows left in `sending` for more than 15 minutes
into `unknown` without sending. The same kind of message to
one address is limited to five an hour, and each kind has a global hourly cap across all addresses
(default 100, set under Settings → Instance or with `LF_MAIL_GLOBAL_HOURLY_LIMIT`). Edition mail has
its own hourly cap (default 1000, `LF_MAIL_EDITION_HOURLY_LIMIT`), sized for the whole user base
sending once a day; readers over the cap are deferred to later hourly windows, not dropped. Failed or successful sends are recorded for 30 days as the recipient, kind,
status, attempts, time, sanitised error code and, for edition mail, the edition id only — never the
subject, body, links, or tokens. Tokens for one-time links are
created at send time from a private random nonce on the send row and a subkey derived from
`LF_LINK_SECRET`, reused by retries of the same send row, and stored only as a hash. The Message-ID
uses a separate random value, so nothing in mail headers reveals token input.

Lightcone Forest never adds open-tracking pixels, click tracking, or link rewriting; links in mail are
plain links to your instance. Check your provider's dashboard and turn off anything named open
tracking, click tracking, link tracking, or link rewriting. For example: Lettermint and Mailgun have
open and click tracking off by default (confirm in the project or domain settings); in Postmark keep
the open and click tracking boxes unchecked in the message stream or default settings; in SendGrid
open Settings → Tracking and turn off Click Tracking, Open Tracking, and Subscription Tracking if you
do not want it; in Amazon SES do not enable open or click event destinations and check any
configuration set. After saving, send a test message and check the received source: there should be
no image pixels and the link text should be the original address. The hosted service's notes are in
[operations.md](operations.md).

## Newsletter forwarding

Forwarding lets readers send newsletters to a private address instead of handing over a mailbox
password. Each workspace can make one address, rotate it (the old one stops at once), or turn it off,
on Sources → Newsletters, next to the IMAP connection, which stays as it is. It is **off
unless you set up both parts below**, so a self-hosted install that does nothing sees no change.

It needs a machine that can receive mail from the internet: a public address, an MX record, and
port 25 open to the world. If you can't do that, keep using IMAP.

1. **Pick a domain** for the addresses, such as `in.example.net`, and set it in the core's
   environment as `LF_INBOUND_DOMAIN`, with a shared secret in `LF_INBOUND_TOKEN` (32 or more
   characters: `openssl rand -base64 32`). The token opens the two endpoints the bridge uses and
   nothing else. Restart the core.
2. **Run the inbound bridge**, a separate Python process (3.11+, standard library only) that needs the
   same domain and token and the core's address. From the image:

   ```sh
   docker run -d --name lf-inbound --restart unless-stopped \
     --user 10025:10025 --read-only --cap-drop ALL --memory 256m \
     --network <the compose network> -p 25:2525 \
     -e LF_INBOUND_DOMAIN=in.example.net -e LF_INBOUND_TOKEN="$LF_INBOUND_TOKEN" \
     -e LF_INBOUND_CORE_URL=http://core:47801 -e LF_INBOUND_BIND=0.0.0.0 -e LF_INBOUND_PORT=2525 \
     ghcr.io/508-dev/lightcone-forest:0.4.3 inbound
   ```

   or from a checkout: `LF_INBOUND_DOMAIN=… LF_INBOUND_TOKEN_FILE=… python3 bridges/inbound/bridge.py`
   (it listens on `127.0.0.1:2525` unless told otherwise). Every setting is listed in
   [bridges/inbound/README.md](../bridges/inbound/README.md). Give it a certificate and key
   (`LF_INBOUND_TLS_CERT_FILE`, `LF_INBOUND_TLS_KEY_FILE`) to offer STARTTLS; it re-reads them when the
   files change, so a renewal needs no restart.
3. **Add DNS records** (see [operations.md](operations.md#inbound-mail-newsletter-forwarding) for the
   exact shape): an MX record for the domain pointing at a host name, and an A (and AAAA) record for
   that host pointing at your machine.

What it accepts and keeps:

- It accepts mail only for addresses the core says are active, and answers `550` to everything else
  while the sender is still talking. It never relays and offers no login, `VRFY`, or `EXPN`.
- Limits: 10 MB a message, one recipient per SMTP transaction (a sender with several retries the rest
  in new transactions), 25 connections at once and 3 per client address, 32 MB of messages in flight at
  once and two messages parsed at a time, with a timeout on every step, one absolute deadline for each
  message, and a refusal (`554`) of a message with more than 200 MIME parts, nesting deeper than 8, or
  over 500 header lines before it is even parsed. Most can be changed
  with `LF_INBOUND_*` settings. A plus-tagged address is refused, not treated as an alias.
- A forwarded newsletter becomes the same item an IMAP one does: summarized from its own text, no
  link or image fetched, and the HTML read only to split link digests and never stored.
- For each message received the core keeps the sender, subject, and time for 7 days (the last 10 per
  address), and for a mail service's forwarding confirmation also its text, so the reader can find
  the code. These show only to that workspace and are deleted when the address is rotated or turned
  off, and with the workspace.
- The bridge logs one line per connection with reply codes only: no addresses, subjects, content, or
  client addresses. It uses the client address only in memory, to count connections.
- If the bridge can't reach the core, it answers `451` and the sending server retries later.

The per-client connection limit needs the bridge to see real client addresses. Behind a proxy or a
port forward that hides them, every sender looks like one client: raise
`LF_INBOUND_MAX_CONNECTIONS_PER_CLIENT` in that case.
### Editions by email

A reader can choose to get each new scheduled edition by email. It is off by default and per
account: **Settings → Delivery → Editions by email** has **Send each new edition by email**. It needs a verified email address and mail to be set up;
otherwise the box is shown disabled with the reason in plain words.

The instance admin can turn edition mail off for everyone with **Settings → Instance → Editions by
email** (`feature.edition_mail`, or `LF_EDITION_MAIL=off`). It defaults to on whenever mail is
configured. Turning it off prevents queued edition mail from being sent too.

A scheduled edition is sent when its build completes. Editions built by hand and editions with
nothing in them are not sent. Each opted-in account gets at most one message per edition: a
retried build or a re-run mail job does not send a second copy. The message is the `edition` mail
kind; it uses the same job, retries, and at-most-once send as other mail. The per-address limit
still applies, and edition mail has its own hourly cap across all addresses (default 1000, set under
**Settings → Instance → Mail** or `LF_MAIL_EDITION_HOURLY_LIMIT`). Readers over the hourly cap are
deferred to later hourly windows with a scheduled job until they are sent; deferred sends give up
once the edition is older than the retry window (default 12 hours, set under **Settings → Instance**
or `LF_MAIL_EDITION_MAX_AGE_HOURS`), and the skipped send is recorded as a failed send with error
code `edition-mail-expired` and an error event. Only a permanent 5xx answer to `RCPT TO` is about
the reader's address: it turns edition mail off for that account and **Settings → Delivery** then shows
why, with a button to turn it back on. Authentication failures, sender (MAIL FROM) refusals, and DATA
rejections fail that send and record an operator-visible error event, leaving the reader's setting
on. Temporary failures retry as other mail does.

What the message contains:

- the lead stories in full: summary (or key points in bullet style), discussion, verified quotes,
  reactions, and feedback links;
- "Among people you follow" when the edition has it;
- "In brief": each section's headline, one line, and source, with Like and Less like this on every
  shown item, plus a per-section note and link when items were left for the web;
- a link to the full edition on the web at the top and bottom;
- for every story, signed **Like**, **Less like this**, and **Why is this here?** links, re-signed
  for the recipient's own account in a shared workspace; opening one shows the confirmation page
  and the vote is recorded only on its POST;
- a footer saying why the reader got the message, with links to unsubscribe, to the setting, and to
  the web edition to tune themes (theme votes are not included in mail).

The subject, `<title>` and heading use a formatted dateline (for example "Sunday 20 December 2026")
rather than the stored ISO date. Feedback links use a compact binary token (about 118 characters),
and the `/f/` route still accepts the older tokens for 60 days. Both parts are real: an
inline-styled HTML part in the Broadsheet look (system serif stack, paper, ink, and forest-green
colours, hairline rules, letter-spaced section labels, and larger tap targets for feedback links)
and a plain-text part that reads on its own with bare URLs and each story's feedback links (In
brief's feedback links are grouped per section at the end of the section). There are no web fonts and
no images. The HTML budget is measured as the encoded part on the wire (quoted-printable or base64)
and kept at or under 90 KB on the largest demo edition. Larger editions are trimmed per In brief
section with "n more items on the web". If the leads alone still exceed the budget, discussion and
reactions are dropped from the lowest-ranked leads first; every lead always keeps its headline,
summary (or key points), links, and feedback links. Leads' headlines and summaries are never cut, so
very many or very long lead summaries can still make a message larger than the 90 KB target.

There is no tracking of any kind: no pixels or images, no remote CSS or fonts, no redirects or link
rewriting through the core, and no per-recipient parameters added to third-party URLs. The
`Message-ID` is random, and nothing is logged about opens or clicks because nothing can see them.
Edition mail carries `Auto-Submitted: auto-generated`, `List-Id`, `List-Unsubscribe` with an HTTPS
URL, and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058). For one-click unsubscribe to
work at Gmail and Yahoo, the outbound mail provider must sign both `List-Unsubscribe` and
`List-Unsubscribe-Post` with DKIM; check that your provider keeps those headers intact.

The unsubscribe URL carries a signed token for the account and the `edition-mail` purpose, under a
subkey of `LF_LINK_SECRET` with its own label. It stays valid while the account exists; rotating
`LF_LINK_SECRET` invalidates it. A POST to that URL turns edition mail off at once without signing
in, and a GET only shows a page with a button that does the same POST. The page works without
JavaScript.

What is stored and for how long: the opt-in flag and any permanent-rejection error code are on the
account's `login_identity` row and live while the account exists; account deletion removes them.
Which editions were sent, to which address, and when is in `mail_send` (`kind = 'edition'` and the
edition id), kept 30 days like other send records and deleted with the account; deleting an edition
deletes its send records. The structured edition copy (`edition.data`) that mail renders from is
kept as long as its edition row and goes with the edition or workspace. The edition's text passes
through the outbound mail provider, which is a sub-processor listed in the privacy policy.

## Deleting and exporting an account

A reader can delete their own account under **Account → Delete account** (`/account` links to it).
They confirm with their password and a CSRF token, and every session is signed out when it finishes.
The last instance admin cannot delete their account because the instance would have no admin; make
another account the instance admin first with
`docker compose exec core lf-entrypoint lf users promote --email reader@example.org`.

Deletion follows the inventory in `apps/core/src/account/inventory.ts` and runs in one transaction:

- The user, their sessions, devices, API tokens, login, and credentials go.
- Each workspace where they are the only member is deleted with its personal sources and items,
  newsletters, captures, votes, interests, editions, settings, and schedule.
- In a workspace with other members, the workspace and its content stay; the reader leaves, their
  own votes and credentials go, and history that named them is anonymised.
- `llm_usage` rows lose their workspace link and keep their counts.
- Mail delivery records for the account or its address are deleted.
- A deleted workspace's forwarding address and the few messages recorded at it go with it.
- Shared items and their enrichments stay: they are public and belong to no one.
- It cannot be undone, not even by an operator. Backups must age out within 30 days for the
  privacy promise to hold.

For readers who ask by email, the operator can run the same deletion from the command line. It asks
for confirmation unless `--yes` is given:

```sh
docker compose exec core lf-entrypoint lf account delete reader@example.org
docker compose exec core lf-entrypoint lf account delete reader@example.org --yes
```

A reader can download everything as a zip from **Account → Export your data**
(`/settings/export`). It is generated while streaming and no copy is kept on the server. The
operator can export or import the same archive:

```sh
docker compose exec core lf-entrypoint lf account export reader@example.org > reader-export.zip
docker compose exec core lf-entrypoint lf account import reader-export.zip --email reader@example.org
```

If the account belongs to several workspaces, both commands use the account's home workspace by
default; add `--workspace <slug>` to choose another workspace the account is a member of.

The instance admin also has **Settings → Instance → Import an export** to restore an archive into
their own workspace. See [export-format.md](export-format.md) for what the version 1 archive contains
and what import restores.

## Operator console and accounts

The instance admin gets an **Operator console** link in the Settings sub-navigation. It
opens `/admin`, server-rendered like the rest of the app and usable without JavaScript.

- **Accounts** lists one row per account: email, created date, verified date, plan, billing status
  (the workspace's billing state when hosted billing is configured, otherwise `Billing off`), last
  edition date, number of workspaces, whether it is suspended and its last recorded sign-in date
  (new sessions are already recorded; no extra sign-in tracking was added). It searches by email,
  sorts, and pages. **Export CSV** downloads the same columns and is recorded in the action log.
- **Waitlist** (`/admin/waitlist`) lists waitlist entries with their email address and join,
  confirmation, and invitation dates, and invites the oldest N confirmed entries or chosen
  entries. **Invite by address** confirms (if needed) and invites one address entered by the
  operator, skipping the double opt-in for someone who wrote to ask; the invitation email is still
  the only way in, and its link works only for that address. Removing an entry sends the removal
  confirmation and logs the action. See
  [Signup, waitlist, and password reset](#signup-waitlist-and-password-reset).
- **Account detail** shows the same facts, the home workspace's usage against its plan limits (the
  same numbers as Settings → Usage), recent runs with status, date, and step names only, suspend and
  unsuspend forms with an optional note, and plan assignment. Plan assignment uses the same code as
  `lf plans assign`. When hosted billing is configured it also shows that workspace's billing
  state, dates, and Stripe ids (never card data), with the **Comp workspace** / **Remove comp**
  operator action logged in the action log; otherwise it says billing is off.
- **Instance health** shows waiting job counts by task and the oldest waiting job, pipeline runs in
  the last 24 hours by status, failing and paused feed counts, named shared feed hosts, model error
  codes over 24 hours, named blocked hosts, free disk space, and the database size. A feed host or
  blocked host is named only when at least 3 workspaces follow a shared source on that host, or
  when the host was reached through Hacker News (public); other shared hosts appear only as a
  count ("N other hosts"). Personal feed URLs and hosts are never shown, and a blocked host
  learned only from personal sources is neither named nor counted.

The console never shows what readers read: no editions, items, titles, URLs of personal sources,
votes, interests, mutes, newsletters, captures, or social handles. Its queries live in
`apps/core/src/console/queries.ts`.

Suspending an account signs it out everywhere, refuses sign-in with a plain message, refuses its
API tokens, ingest, and signed feedback links, cancels queued or running runs for workspaces where
it is the only member, and pauses scheduled runs for those workspaces. Nothing is deleted. Shared
workspaces keep working for their other members, the last active instance admin cannot be
suspended, and unsuspending restores access (old sessions stay signed out). This is the same state
as `lf users disable`, not a second mechanism.

Every console action (suspend, unsuspend, plan assignment, CSV export, waitlist invitation and
removal) writes an entry to the action log shown in the console: who acted, what they did, which account, the optional note, and
when. CSV exports record only that a search was used, never its text. Account deletion clears the
operator and target links and clears the note of every action that targeted the deleted account,
as instance settings history is anonymised, and keeps the anonymised action.

Operators who prefer a shell can use:

```sh
docker compose exec core lf-entrypoint lf accounts list --search reader --sort email --dir asc --page 1 --page-size 25
docker compose exec core lf-entrypoint lf accounts show reader@example.org
docker compose exec core lf-entrypoint lf accounts suspend reader@example.org --note "Payment overdue"
docker compose exec core lf-entrypoint lf accounts unsuspend reader@example.org --note "Paid"
```

`accounts show` prints the same account facts, plan usage, and recent runs as JSON. CLI actions are
logged with the same action log, marked as coming from the CLI.

## Logs

```sh
docker compose logs -f core
docker compose logs db
```

The core logs start-up (bootstrap, migrations, and the setup link while there is no account),
scheduled runs and missed ones, and job runner activity. It never logs passwords, tokens other
than the one-time setup link, email addresses, item content, titles, personal feed URLs, or model
prompts and responses. A run's progress and errors are on Today, in plain words.

The core logs no IP addresses and does not store them. The socket address is used only for
in-memory rate limits (about 10 requests a minute for sign-in and password forms, and hourly
limits for signup, waitlist joins, password reset requests, and signed-out resends), never logged
or written to the database. IPv6 addresses are counted by their /64 prefix. If a reverse proxy
runs in front of the core, list its CIDRs in `LF_TRUSTED_PROXIES` so the core can use the
rightmost untrusted `X-Forwarded-For` hop for those in-memory limits only; forwarded headers from
any other peer are ignored. **If `LF_TRUSTED_PROXIES` is empty behind a proxy, every client shares
the proxy address and one rate-limit bucket**, so ten reset requests from one person can exhaust
the hourly limit for everyone; the core logs a warning at startup when `LF_PUBLIC_BASE_URL` is
HTTPS and `LF_TRUSTED_PROXIES` is empty. Also configure your proxy so it does not log request
addresses, URIs, or headers. Unexpected errors are stored in `error_event` for 14 days,
grouped per minute by place, code, and stack hash with a count, with no message text, shown on
`/admin` and with `lf errors`. A deletion ledger is opt-in: set `LF_DELETION_LEDGER_FILE` to keep
only UTC times and account ids (no emails) so a restore keeps deleted accounts deleted; entries are
kept 35 days while backups keep account data at most 28 days.

## Health, metrics, and checks

- `/healthz` is liveness: `{"ok":true}` while the process is up.
- `/readyz` is readiness: it fails with a short `database` or `job-runner` reason code when the
  database is unreachable or, on an instance that runs jobs, no job runner holds the lease. Use it
  in a load balancer or deploy script instead of `/healthz`.
- `/metrics` is a Prometheus text endpoint, off by default. Set `LF_METRICS=on` to enable it; it
  then answers only on loopback with no forwarded headers, or with
  `Authorization: Bearer $LF_METRICS_TOKEN`. An `https://` `LF_PUBLIC_BASE_URL` always requires the
  token, because a TLS proxy is in front. Set a token whenever a proxy runs on the same host. It
  exposes counts and ages only: queue depth and oldest wait (from `run_at`), runs in 24 hours,
  editions due but not built, model requests and errors by code, feed polls and failures, database
  size, and disk free. Disk figures are for `/` inside the core container.
- `lf check` exits non-zero with one plain line per problem when the queue is stuck, too many runs
  failed in the last hour, the model error rate is high, disk is low, or the newest backup is too
  old. Rate checks need `LF_CHECK_MIN_SAMPLE` (default 5) finished runs or calls;
  `LF_CHECK_BACKUP_MAX_AGE_HOURS=0` or `off` disables the backup check for installs without backups.
  Thresholds are `LF_CHECK_*` variables in `.env.example`. Run it from a timer.
- `lf errors` prints the last 24 hours of recorded errors grouped by code as JSON.
- The scripts in `deploy/hosted/` (backup and restore) work for self-hosters too; set
  `LF_ENV_FILE=.env` and `LF_COMPOSE_FILE=compose.yaml`, and see `docs/operations.md` for their
  variables and retention. To run `lf check` inside the core container, mount the backup directory
  at `/app/var/backups` (as the hosted compose file does); otherwise run `pnpm lf check` on the
  host with `LF_BACKUP_STAMP_FILE` pointing at the stamp the backup script wrote.

```sh
docker compose exec core lf-entrypoint lf check
docker compose exec core lf-entrypoint lf errors
docker compose exec core lf-entrypoint lf check && echo healthy
```

## Stopping and removing

`docker compose stop` stops both containers and keeps everything. `docker compose down` removes
the containers but keeps the volumes. Only `docker compose down --volumes` deletes your data.
# Instance features

The instance admin can open Settings → Instance to configure features for this installation.
Signup defaults to closed; open signup and the waitlist need mail to be set up first (see
[Signup, waitlist, and password reset](#signup-waitlist-and-password-reset)). Billing is off by
default and needs a Stripe configuration in the environment; see [Billing](#billing). Quotas are
off by default; see [Quotas and plans](#quotas-and-plans).
Reader schedules are off by default. When enabled, workspace members can change their own daily
schedule, and new workspaces start with it on at 06:00 in their time zone. Existing schedules do
not change. The admin keeps the instance-wide view. The first run is at the next scheduled time,
not a slot before the workspace was created.

Editions by email is on whenever mail is configured and can be turned off for everyone as an
operator switch; see [Editions by email](#editions-by-email).

Starter packs are on by default. Setting them to off hides them on Sources and Today and
makes their add and remove routes refuse requests.

Environment variables override the saved settings: `LF_SIGNUP` is `closed`, `waitlist`, or `open`;
`LF_BILLING`, `LF_QUOTAS`, `LF_READER_SCHEDULES`, `LF_PACKS`, `LF_SHARED_PREFETCH`, and
`LF_EDITION_MAIL` are `on` or `off`. `LF_SEARCH_INDEXING` is `off` (the default), `demo` (only the
public demo edition's clean pages), or `on`/`all` (Everything). Invalid values fail closed;
an unrecognised or empty `LF_SEARCH_INDEXING` means `off`, not the saved setting. The settings
page identifies environment overrides. Changes to saved settings are recorded in the instance
setting history.

## Signup, waitlist, and password reset

**Signup modes.** Signup is `closed` by default: `/signup` and `/waitlist` are 404 and their
routes refuse requests. **Settings → Instance** sets it to `closed`, `waitlist`, or `open`, or
`LF_SIGNUP` overrides it. Opening signup or the waitlist requires an instance admin and mail to
be set up. On a fresh instance the first-run setup link (or the CLI) creates the first admin;
until then signup and waitlist pages, settings, or environment overrides are refused and say the
instance is not set up yet. Without mail the settings page says why, refuses to open them, and
the pages explain that mail is not set up. The first-run setup link and the CLI's one-time setup
links keep working without mail.

**Open signup** at `/signup` asks only for an email address and a password. Passwords follow the
existing rules (12–256 characters, not the email address) and are stored with scrypt. Each new
account gets its own personal workspace on the `default` quota plan. The reader can sign in at
once, but no edition is built, by schedule or by hand, until the address is verified. Today says
so and has a **Resend verification email** button; resends have a 60-second per-account cooldown
and count against the mail rate limit. The verification link lasts 24 hours and works once.
Accounts made by the CLI, first-run setup, or invitations count as verified (an invitation also
marks the new account verified without a second verification mail). Self-serve accounts that
never verify are deleted after 7 days by the hourly housekeeping job.

**Hosted onboarding.** When quotas are on, a verified non-admin reader with no sources and no
edition goes from `/start` through a guided sequence: choose sources (starter packs, an OPML
file, or one feed URL), set a time zone, optionally connect Bluesky or Mastodon, create a
newsletter forwarding address or set up the Reddit extension, then build the first edition.
Returning to `/start`, signing in again, or opening Today mid-way lands on the next incomplete
step until setup is finished. Hosted readers never see model settings,
model names, or environment variables; the instance admin keeps the self-hosted first-run
sequence. When reader schedules are on, choosing a time zone creates the default 06:00 local
schedule; the reader can change it later under Settings → Delivery. When the plan's manual-build
limit is 0, a workspace with no edition and at least one source may try up to 3 manual builds in
both the workspace's current day and the rolling 24 hours; every manual attempt counts, whatever
its outcome, and plans with a positive limit are never exceeded. Once an edition exists the
plan's limit applies. Time zone values saved before migration 0044 are still read safely (aliases
and casing resolve to canonical names, and unmappable values fall back to UTC), and the migration
rewrites stored zones to canonical names. A thin edition from one or two quiet sources during a
reader's first few editions (under 5) explains the quiet day and suggests adding a starter pack;
all source kinds count.

**Waitlist** mode shows an email-only form at `/signup` and `/waitlist`. Joining sends a
confirmation mail (double opt-in); the entry is not confirmed until the link is used. The
confirmation link lasts 7 days and works once. Unconfirmed entries are deleted after 7 days;
confirmed entries are deleted when their invitation is used, after 12 months, when the removal
link in any waitlist mail is used, or when the operator removes them. Every waitlist mail from a
live entry includes that removal link. The console page `/admin/waitlist` shows entries with
their email and join, confirmation, and invitation dates, and can invite the oldest confirmed
entries or chosen entries. Its **Invite by address** box, and
`lf waitlist invite --email reader@example.org --add`, confirm (or create) and invite one address
the operator enters for someone who wrote to ask: the confirmation step is skipped, an address
whose account already exists is refused, and the operator-added entry is noted in the action log
detail. The CLI does the same, logging operator actions in `admin_action` (without waitlist email
addresses in the log detail):

```sh
docker compose exec core lf-entrypoint lf waitlist list
docker compose exec core lf-entrypoint lf waitlist invite --oldest 10
docker compose exec core lf-entrypoint lf waitlist invite --email reader@example.org
docker compose exec core lf-entrypoint lf waitlist invite --email reader@example.org --add
docker compose exec core lf-entrypoint lf waitlist remove --email reader@example.org
```

An invitation is a one-time link to the signup page (7 days) that works while signup is set to
`waitlist`, and skips the global signup cap. The signup email must match the invited address, and
the waitlist entry is deleted when the invitation is used. A waitlist entry stores only the email
address, a hash of its removal token (and the nonce used to derive it), and those dates; it is
not an account. A waitlist join keeps its unconfirmed entry even when a mail limit suppresses the
confirmation, so the reader can join again later and have it resent.

**Password reset** works for every account, self-hosted included, once mail is set up:
**Forgot your password?** on the sign-in page takes an address and always answers "If that
address has an account, we've sent a link." The link lasts 1 hour and works once; it sets a new
password, revokes every other session, and does not sign the reader in until they submit the new
password. A request for a known address sends the link; an unknown address gets nothing. The
CLI's `lf users reset-link` one-time link keeps working. Resetting a password invalidates other
password-setting links for the account.

**One-time links.** Verification, password reset, waitlist confirmation, and invitation tokens
are created when the mail is sent, stored only as hashes, and never put in job payloads, logs, or
error records. Tokens work once and expire (verification 24 hours, reset 1 hour, waitlist
confirmation and invitation 7 days). Using one invalidates the other unused tokens of the same
kind for the account or waitlist entry; issuing a new one never revokes existing links.

**Abuse limits.** There are no CAPTCHAs, disposable-address lookups, or third-party scripts. The
limits are:

| Limit | Default | Setting or where enforced |
|---|---|---|
| Signups per client address per hour | 10 | In memory, per IPv4 address or IPv6 /64; `LF_SIGNUP_ADDRESS_HOURLY_LIMIT` |
| Waitlist joins per client address per hour | 10 | In memory, per IPv4 address or IPv6 /64; `LF_WAITLIST_ADDRESS_HOURLY_LIMIT` |
| Password reset requests per client address per hour | 10 | In memory, per IPv4 address or IPv6 /64; `LF_RESET_ADDRESS_HOURLY_LIMIT` |
| Signed-out verification resends per client address per hour | 10 | In memory, per IPv4 address or IPv6 /64; `LF_RESEND_ADDRESS_HOURLY_LIMIT` |
| Messages of one kind to one normalised address per hour | 5 | Stored in `mail_send` with an advisory lock (the mail module's limit) |
| Verification resends per account | 60-second cooldown | Stored on `login_identity.last_verification_mail_at` |
| Global signups per hour, all addresses | 100 | **Settings → Instance** or `LF_SIGNUP_GLOBAL_HOURLY_LIMIT`; 0 pauses signups |
| Messages of one kind per hour, all addresses | 100 | Mail settings under **Settings → Instance** or `LF_MAIL_GLOBAL_HOURLY_LIMIT` |
| Edition emails per hour, all addresses | 1000 | Mail settings under **Settings → Instance** or `LF_MAIL_EDITION_HOURLY_LIMIT`; over-cap readers are deferred |
| Edition mail retry window | 12 hours | Mail settings under **Settings → Instance** or `LF_MAIL_EDITION_MAX_AGE_HOURS`; after this deferred sends are recorded as skipped |

A client-address limit answers with a plain page saying to try again later and when. IPv6 clients
are keyed by their /64 prefix. The in-memory map drops expired entries and then the oldest entry
when it is full, so filling it never blocks a new address. The reset, verification-resend and
waitlist-join HTTP paths only enqueue a small job for the account lookup and any mail send, so a
known and an unknown address take the same request work. The job payload holds only a request
id; a short-lived `signup_request` row holds the address until the job runs or housekeeping
deletes rows and exhausted, failed, or stale `signup_request` jobs within 24 hours. Per-email mail limits give the same
answer as an accepted request on the public signup, waitlist, and password-reset pages, so they
never show which addresses have accounts; resend from Today says plainly when the cooldown or
mail limit applies. A reset flood delays more reset mails but never blocks password sign-in.
Signup also checks the global cap inside the creating transaction, so parallel requests cannot
exceed it; a valid invitation skips the cap. The console overview shows signup-cap hits and
global mail-cap hits per kind for the last 24 hours, with counts and no addresses.

**Terms and privacy (#32).** The instance admin sets the current terms and privacy policy
versions and URLs under **Settings → Instance → Legal**. When both documents are configured, the
signup page, invitations, and the setup pages show a required checkbox naming and linking both
documents; the server refuses without acceptance and records the accepted versions and time for
each account. A version change blocks readers with a notice until they accept again; admins are
exempt from the block but see the notice. The console shows accepted versions and dates and counts
readers missing the current versions. Leave all four fields blank to omit all of this entirely;
self-hosted installs record nothing.

The public signup, waitlist, and password-reset pages follow the same crawler defaults as the rest
of the core (`robots.txt`, `X-Robots-Tag`, and the robots meta tag unless search indexing is
Everything, or is Only the public demo edition for the demo's own clean pages) and work without
JavaScript at 360 px.

## Shared sources in the background

Mainly useful for larger instances. `shared_prefetch` is off by default; with it off, shared feeds
and items are fetched and enriched inside each workspace's run as before. When on, a low-priority
background job polls shared feeds that at least one active workspace follows on their own
`nextPollAt` schedule and enriches new shared items (article text, summaries, discussion summaries,
story and theme embeddings) in small batches, re-enqueueing itself. Runs then mostly do personal
work and the build, and skip polling shared RSS feeds. Personal sources and items are never polled
or enriched in the background, and shared background model calls are never charged to a workspace.

The job yields to runs: run steps have graphile-worker priority 0 and the background job priority
10; it may use only a share of the model slots and stops its batch when a run is waiting. The job
handles a batch for at most about 15 seconds before it starts any new feed or item, then
re-enqueues itself. This feature is intended for instances that set `LF_JOB_CONCURRENCY` to at
least 2, so the background task does not occupy the only job slot during a run burst. With the
feature on, a run's feeds step still polls personal feeds, shared feeds that are more than 15
minutes overdue (or have no `nextPollAt` yet), or shared feeds when the background job has not run
for 30 seconds.

Settings under **Settings → Instance** set its share of model slots (default 50%, rounded down, at
least one slot when above zero) and its requests-per-minute budgets for chat and embedding (default
60 each; 0 pauses that kind of background request). The budgets count only background requests:
run model calls are not counted and come on top of them. On start the rolling minute is seeded from
recent shared (`llm_usage` rows with no workspace) requests so a restart does not immediately spend
a full new minute's budget. A background operation that has already made one request waits up to
5 seconds for budget or a slot before its later requests defer, so retries finish without wasting
the first call while still respecting the batch time box. Environment variables override the settings:
`LF_PREFETCH_MODEL_SHARE` (0–100), `LF_PREFETCH_CHAT_RPM`, and `LF_PREFETCH_EMBEDDING_RPM`.
The same page shows when the job last ran, how many recent shared items are waiting, and its recent
request rate, with no item content. Only shared items from the last 48 hours are selected, newest
first; older items stay for runs to enrich when an edition needs them.

Hacker News keeps its settle rule: an HN item is not enriched in the background until its day's
fetch claim is complete (the day was fetched at least two hours after it ended), so discussions
are summarized once comments have settled. Before then the item stays waiting and is left alone.
Because that is two hours after the UTC day ends, a morning edition in time zones ahead of UTC may
be built before then; HN work stays in those runs, as it does today.


## Billing

Stripe billing is part of the same AGPL code and is **off by default**, so a self-hosted install
never sees it and never calls Stripe. It turns on only when the hosted `billing` feature is on
under **Settings → Instance** (or `LF_BILLING=on`) **and** both `LF_STRIPE_SECRET_KEY` and
`LF_STRIPE_WEBHOOK_SECRET` are set in the environment; price ids likewise come only from the
environment. When off, the Billing page and navigation link, lapsed-payment notices, checking out,
and the console billing controls do not appear, and nothing calls out to Stripe. It exists for the
hosted service (see [ARCHITECTURE.md](../ARCHITECTURE.md#billing) and
[operations.md](operations.md#billing-with-stripe)); self-hosters have no reason to configure it.
When it is first turned on, existing workspaces are not locked out: the moment is recorded,
instance admins' workspaces are comped, and existing workspaces get the trial or free beta (or
grace if neither is set). Comping keeps the Stripe customer and only cancels the subscription at
period end; deleting a workspace cancels immediately and deletes the customer. Deleting an account
or workspace still runs the normal deletion path; if billing was never on, there is no Stripe
customer or subscription to cancel.

## Quotas and plans

Quotas are off unless the instance admin turns them on under **Settings → Instance** (or sets
`LF_QUOTAS=on`). With them off, plans and assignments exist but none of their limits apply, and no
quota pages or links appear.

A **plan** is a named set of limits. Every workspace has one, `default` unless assigned another.
The `default` plan starts with:

| Limit | Default |
|---|---|
| Active feeds (shared and personal RSS together; social list and hashtag feeds are part of a social account and are not counted here) | 200 |
| New feeds added per day | 50 |
| Connected social accounts | 5 |
| Newsletter messages per day | 50 |
| Captured items per day (a Reddit post counts once; its comments are part of that capture and do not each count) | 100 |
| Model tokens per day (the workspace's own personal work only) | 200,000 |
| Manual edition builds per day | 3 |

A limit left unset in a plan is unlimited, and the operator can change any limit or remove it.
A day is the workspace's local day in its time zone; daily limits reset at local midnight.
Scheduled editions do not count against manual builds. Shared work (shared feeds and items,
shared caches and background jobs with no workspace) is never charged to a workspace.

How limits behave when they apply:

- **Feeds:** adding or resubscribing beyond a limit is refused with a plain message, including
  Sources, OPML import, and account import. Bulk imports add what fits and report the rest by name.
- **Social accounts:** connecting another account beyond the limit is refused.
- **Newsletters and captures:** items over the daily limit are still accepted and stored, but are
  not enriched or included in that day's edition. The edition's **What was left out** lists them
  by title and sender with the reason. The browser extension's capture response and pop-up say
  when a capture is over the limit. A newsletter or capture hold applies only to its own local
  day; a later day's edition does not carry it forward. Holds are not cleared when a plan's limit
  is raised during the same day.
- **Model tokens:** the limit blocks workspace-personal chat work and personal-item enrichment:
  - personal-item enrichment: article summaries, discussion summaries, and item embeddings. When
    the limit is reached the item is held with the reason in **What was left out**, and the enrich
    step notes how many items were left out; the run carries on and shared work still proceeds.
  - the signals step's model calls judging social posts: post matching, cluster-to-story checks,
    reactions, topic summaries, and the social opening summary. Skipped calls leave the digest
    without those pieces, and the signals step message says "Some model calls were skipped over
    today's model token limit."
  - interest-proposal wording: proposals fall back to their keyword title and carry the visible
    flag "wording skipped over today's model token limit".
  Counted but never blocked are the ranking and theme query embeddings (preferences, interests, and
  mutes) and the story-grouping questions the build asks (which the signals step may also cache).
  Re-embedding is operator maintenance that is never charged to a workspace or blocked by a
  workspace limit. A token hold applies only on its edition day while the workspace's local day is
  still the day that created it, so a later day, or a rebuild after the reset, can enrich the item
  again. A call can overshoot the limit and concurrent model work can run alongside a workspace's
  run, so a limit can be exceeded by about one call; the next call is checked again. When a model
  endpoint omits usage, prompt and response-length estimates are recorded with `llm_usage.estimated`
  set and are marked as estimated in Settings → Models usage.
- **Holds and quotas off:** while quotas are off, stored holds are ignored and their items appear
  normally; **What was left out** stops listing them as over-limit. Turning quotas off does not
  delete the rows, so turning them back on on the same day can make same-day holds apply again.
  Three metering and UI behaviours are the same whether quotas are on or off: endpoints that omit
  usage are metered from estimates (marked estimated in Settings → Models usage), re-embedding is
  recorded with no workspace, and OPML import results are grouped by status.
- **Manual builds:** **Make edition** / **Make another edition** beyond the daily limit are
  refused with a message saying when the daily limit resets.

Every limit that bites leaves a visible trace: a message at the moment it happens, a line in the
edition's **What was left out**, and a note in the run's step messages.

Readers see each plan limit, today's usage, and when it resets under **Settings → Usage**, and
Today shows a short notice when a limit is at 80% or more, saying "reached" once usage is at or
over the limit. Under **Settings → Instance** the
instance admin sees plans read-only with a count of workspaces on each plan, never reader content.

The operator manages plans and assignments from the command line:

```sh
docker compose exec core lf-entrypoint lf plans list
docker compose exec core lf-entrypoint lf plans create trial \
  --active-feeds 50 --model-tokens-per-day 100000 --social-accounts 3
docker compose exec core lf-entrypoint lf plans edit trial --active-feeds unlimited
docker compose exec core lf-entrypoint lf plans assign --workspace reader --plan trial
docker compose exec core lf-entrypoint lf plans usage --workspace reader
```

Limit options for `create` and `edit` are `--active-feeds`, `--new-feeds-per-day`,
`--social-accounts`, `--newsletters-per-day`, `--captures-per-day`,
`--model-tokens-per-day`, and `--manual-builds-per-day`. Limits are whole numbers of 0 or more;
pass `unlimited` to remove one. Invalid values and unknown plan names are refused with a plain
message.
