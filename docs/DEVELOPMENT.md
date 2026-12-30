# Development

Lightcone Forest is a pnpm workspace: a TypeScript core (`apps/core`), shared zod
schemas (`packages/schema`), and (later) bridges (`bridges/*`). TypeScript runs
directly via Node's built-in type stripping (`erasableSyntaxOnly`), so there is
no build step; type-checking is `tsc --noEmit`.

## Quick start

With Node 22, pnpm, Docker, and Python 3 installed, and Postgres started (see
[Start Postgres](#start-postgres)):

```sh
pnpm install
export LF_DB_NAME=gf   # the database compose.dev.yaml creates
pnpm lf migrate
pnpm lf admin create-workspace --name "My Workspace"   # fresh database only; prints the slug
pnpm lf users invite --workspace my-workspace --email you@example.com
```

`invite` prints a one-time setup link. (On a database with no accounts you can
skip both commands: `pnpm core` prints a one-time `/setup?token=…` link that
creates the workspace and the first account in the browser.) Optionally set
`LF_SECRETS_KEY` (from `pnpm lf secrets generate-key`) so newsletters, Bluesky,
and Mastodon can be connected. There are no built-in models: set
`LF_LLM_BASE_URL`, `LF_LLM_MODEL`, `LF_EMBEDDING_BASE_URL`, and
`LF_EMBEDDING_MODEL`, or set them later under Settings → Models. Then:

```sh
pnpm core            # http://127.0.0.1:47801
```

Open the setup link, choose a password, and you land on **Today**. On a fresh
workspace, Today guides you through connecting models (for the instance admin),
adding sources, setting a schedule, and making your first edition. Once built,
Today leads with the latest edition, shows the next edition time (or that the schedule is off)
under the main card, and folds "Make another edition" and the build log underneath once an
edition exists. Nothing runs on its own unless the instance admin turns on a workspace's
schedule (Settings → Instance schedule). `LF_JOBS=off` starts the core read-only, with no schedule.

The sections below are the CLI for reference: everything Today does can still
be done step by step from the terminal.

## Prerequisites

- Node 22 (type stripping is used to run `.ts` directly).
- pnpm.
- Docker with the local `postgres:17` image (no other images are pulled).

## Start Postgres

```sh
docker compose -f compose.dev.yaml up -d
```

Postgres listens on `127.0.0.1:55432`. On first start the bootstrap SQL creates
the `lf_owner` / `lf_app` / `lf_system` roles and the `lf` and `graphile_worker`
schemas, in a database named `gf` (the file predates the rename and keeps its
names, so existing volumes keep working). Set `LF_DB_NAME=gf` when you use it.
The data lives in the named volume `gf_pgdata`.

Stop it with `docker compose -f compose.dev.yaml stop` (never `down`, `rm`,
`prune`, or `rmi` — those delete data and images).

## Migrate

```sh
pnpm lf migrate
```

Runs the application migrations (as `lf_owner`) and graphile-worker's own
migrations (as `lf_system`). `pnpm lf bootstrap` re-runs the idempotent
role/schema bootstrap as the postgres superuser, in case the volume was
initialised before the bootstrap file existed.

**Data migrations must lift forced row-level security.** `lf_owner` has no
`BYPASSRLS`, and almost every table has `FORCE ROW LEVEL SECURITY`, so a
migration's `select`, `update` or `insert` on such a table silently sees and
changes nothing. A migration that touches existing rows runs
`alter table … no force row level security` first and `… force row level
security` again before it ends (both inside the migration's transaction), as
`0020` and `0029` do. Test it as the owner against rows that already exist
(`test/backfill-repair.test.ts`); tests that migrate an empty database never
see the problem.

## Roles

| Role        | Purpose                                             |
|-------------|-----------------------------------------------------|
| `lf_owner`  | Runs migrations, owns the `lf` schema               |
| `lf_app`    | HTTP request handlers; `NOSUPERUSER`, `NOBYPASSRLS` |
| `lf_system` | Background workers and shared-source writes; `BYPASSRLS` |

All passwords are development-only placeholders, overridable via
`LF_OWNER_PASSWORD`, `LF_APP_PASSWORD`, `LF_SYSTEM_PASSWORD`, `LF_ADMIN_PASSWORD`.

## Create a workspace, user, source, subscription, and tokens

```sh
pnpm lf admin create-workspace --name "My Workspace"      # prints {id, slug}
pnpm lf admin create-user --workspace my-workspace --handle alice
pnpm lf admin create-shared-source --kind hn --platform hacker-news --key hn:front
pnpm lf admin subscribe --workspace my-workspace --source hn:front

# Personal ingest token (writes to capture:<platform> sources).
pnpm lf admin create-token --workspace my-workspace --user alice --name personal --scope ingest

# Service token bound to the shared HN source (for the HN bridge).
pnpm lf admin create-token --workspace my-workspace --user alice --name hn-service --scope ingest --source hn:front

pnpm lf admin revoke-token --name personal
```

`create-token` prints the token once; only its SHA-256 is stored.

## Run the core

```sh
pnpm core     # HTTP API and admin UI on 127.0.0.1:47801  (GET /healthz, POST /api/v1/ingest)
```

The core runs the job runner (graphile-worker, as `lf_system`) and the daily
schedule in the same process. There is no separate worker any more.

### Listening beyond loopback

`pnpm core` refuses to start unless `LF_HOST` is a loopback address
(`127.0.0.1`, `::1` or `localhost`). To reach it from another machine, for
example over a private tailnet:

1. put a TLS reverse proxy in front of it;
2. set `LF_PUBLIC_BASE_URL` to the proxy's `https://` URL (the admin UI refuses
   any other plain-HTTP base URL, and switches to `Secure` `__Host-` cookies);
3. set non-default role passwords and `LF_LINK_SECRET` (enforced already);
4. set `LF_HOST` to the bind address and `LF_ALLOW_NON_LOOPBACK=1`.

With the opt-out the server logs a warning at start-up, and a louder one if
`LF_PUBLIC_BASE_URL` is still plain HTTP.

## Admin UI

The core serves a small server-rendered admin UI next to the API. The main
navigation has five destinations: **Today** (`/today`), **Editions**
(`/editions`), **Sources** (`/sources`), **Settings** (`/settings`), and
**Account** (`/account`, sign out, password, devices, export, and deletion).
When hosted Stripe billing is configured, **Billing** (`/settings/billing`) is
reachable from Account, marks Account in the navigation, and links back to
Account; see [operations.md](operations.md#billing-with-stripe) and
`ARCHITECTURE.md` §8. There is no JavaScript required, no build step, and
nothing loaded from other sites. Signup is closed: the first account comes
from the one-time `/setup?token=…` link the core prints while there are no
accounts, and later ones from the CLI, which prints a one-time link, so a
password never passes through the shell. The first account is the instance
admin and alone sees the **This instance** group in Settings: **Models**
(`/settings/models`), **Schedule** (`/settings/schedule`), **Instance**
(`/settings/instance`), and the operator console (`/admin`).

### Sign in for the first time

```sh
pnpm lf migrate                                    # adds the login, session and settings-history tables
pnpm lf users invite --workspace <workspace> --email <you@example.com>
pnpm core                                          # http://127.0.0.1:47801
```

`invite` prints `{"link": "http://127.0.0.1:47801/setup/…", "expiresIn": "24 hours"}`.
Open the link, choose a password (12–256 characters, anything except your
email address), and you are signed in. Opening the link does not use it up;
setting the password does. Later visits sign in at `/login`.

If the workspace has exactly one user without a login, the invite attaches to
that user (so existing feeds, settings, and feedback stay theirs); otherwise it
creates a new user with an owner membership. Links point at
`LF_PUBLIC_BASE_URL`.

### Account commands

```sh
pnpm lf users invite     --workspace W --email E   # one-time setup link (24 hours)
pnpm lf users reset-link --email E                 # one-time reset link for a forgotten password
pnpm lf users list       --workspace W             # handle, email, password changed at, disabled at
pnpm lf users promote    --email E                 # makes another account the instance admin
pnpm lf users disable    --email E                 # suspends the account (same as accounts suspend)
pnpm lf accounts list    [--search Q] [--sort FIELD] [--dir asc|desc] [--page N] [--page-size N]
pnpm lf accounts show    <email-or-id>             # facts, plan usage and recent runs
pnpm lf accounts suspend <email-or-id> [--note TEXT]
pnpm lf accounts unsuspend <email-or-id> [--note TEXT]
pnpm lf account delete   <email> [--yes]           # permanently delete an account and its personal data
pnpm lf account export   <email> [--workspace W] > file.zip  # export a reader's workspace data
pnpm lf account import   file.zip --email E [--workspace W]  # import into that reader's workspace
pnpm lf mail test        <address>                 # send a test message with the saved mail settings
```

Readers delete their own account under **Account → Delete account** (`/settings/account/delete`), and
export their workspace from **Account → Export your data** (`/settings/export`). The instance admin
can import an archive under **Settings → Instance**. See [export-format.md](export-format.md) for the
version 1 format and import limits.

A new link replaces any earlier unused one. Setting a password from a link, or
changing it under Account, signs out every other session.

### Sessions and limits

- Sessions last 14 days idle and 30 days at most; signing out revokes the
  session. Each sign-in creates a new session.
- Wrong passwords back off per account (1 s, doubling to 15 minutes, reset on
  success), and sign-in, setup, and password-change attempts are limited to
  about 10 a minute per client address. The message is always "Email or
  password is incorrect."; there is no permanent lockout.
- Feed discovery, adding a feed, and "Fetch now" make the server fetch a URL:
  about 10 a minute per user and per address, one request at a time per host,
  through the same SSRF guard as the poller. "Fetch now" runs at most once
  every 5 minutes per feed and respects the feed's error backoff.
- Over plain-HTTP loopback the cookie is `lf_session`; with an `https://`
  `LF_PUBLIC_BASE_URL` it is `__Host-lf_session` with `Secure`.

### Using the pages

- The main navigation groups reading under **Today** and **Editions**, sources under **Sources**,
  and reader and instance preferences under **Settings**. **Account** contains sign out at the
  top, then password, billing when on, devices, data export, and deletion. Under **Sources**,
  the second-level navigation opens feeds (`/sources`, titled **Sources** with **Feeds** as its
  section), social accounts (`/sources/social`), and email newsletters and forwarding
  (`/sources/newsletters`). The old `/social` and `/newsletters` addresses redirect to those
  pages, so old bookmarks and links in past editions continue to work. Under **Settings**, the
  second-level navigation is split into **Your edition** (Edition at `/settings/edition`,
  Interests at `/settings/interests`, Delivery at `/settings/delivery`: when your edition is
  built, editions by email and feed reader links, and Usage when quotas are on) and, for the
  instance admin only, a separate **This instance** group (Models, Instance schedule, Instance, and
  the operator console). Readers keep one row of tabs at every width; for the instance admin the
  navigation is a native menu on phones (showing the current page) and two labelled tab groups
  from 40em up, without needing JavaScript. The old `/settings/my-schedule`,
  `/sources/feed-reader`, and `/feed-reader` addresses redirect into Delivery. Readers never see
  model settings, hosted or self-hosted.
- **Account → Devices** (`/account/devices`): pairing the browser extension and other API
  tokens belongs with the account, not with sources. It lists your tokens (name, scopes, created,
  last used, revoked). "Add a device" creates an ingest-only token for the browser extension and
  shows it once; only its hash is stored. "Revoke" asks for confirmation, then the token stops
  working (nothing is deleted). The old `/sources/devices` and `/devices` addresses redirect
  here, and the old create and revoke POST paths still work so old forms and docs stay valid.
- **Sources → Feeds:** **Add a feed** at the top takes a feed or website URL
  and offers the feeds the site advertises; pick or type a folder; personal is
  forced on when the address looks like it carries a secret. The feed is
  fetched once on add. Feeds that need attention are summarised at the top with
  a plain reason; each feed has a health badge and **Details** for its history
  and actions (unsubscribe, move, fetch). **Add more sources** holds starter
  packs and **Import and export OPML** in separate sections. With no feeds,
  starter packs come before **Add a feed** and Export is hidden. Move feeds between
  folders, rename and reorder folders, fetch now, unsubscribe (with a
  confirmation), and resubscribe from the "Unsubscribed" list. Personal feed URLs
  are shown with query values masked. **Export OPML** downloads the subscribed
  feeds with their folders and titles. It leaves out newsletters, Reddit,
  Bluesky, Mastodon, Hacker News, feeds marked personal (unless "Include my
  personal feeds" is ticked), and any feed whose URL carries a credential, and
  it re-imports to the same feeds and folders.
- **Settings → Edition:** every workspace `edition.*` and `scoring.*` setting in
  one form. Each section has a native Less / Normal / More radio group (saving
  0.5, 1, or 2) and quiet Up/Down order controls; a saved weight outside those
  three shows as "Custom (value)" and survives an untouched save. If the Less /
  Normal / More choice and the exact number both change, the number wins. A
  plain line above the sections and the "Exact weights (advanced)" hint explain
  what the number multiplies, and social feed weights live under "Feed weights
  (advanced)". **How stories are scored** (`#scoring`) has the same radio
  scales for the five parts of the ledger: Base, Coverage, Preference, Interests
  and themes, and Social. Each scale is relative to that part's default: Off is
  0, Less is half the default, Normal is the default, and More is twice it; Base
  has no Off. A stored value outside those steps shows as "Custom (value)".
  Their exact numbers and `scoring.min_similarity` are under "Exact numbers
  (advanced)", and "Reset scoring" restores the five weights without changing
  minimum similarity. A signed-in reader's "Why is this here?" links to that
  fieldset; the public demo never does. Also per-field "Reset to default", a
  time zone list, and a folded "Recent changes" list. "Build preview" builds
  the edition for a date in dry-run mode: existing enrichments only, no fetches
  or model calls, nothing saved, and links shown as plain text.

- **Social and newsletters:** under **Sources**, `Social` lists the connected
  Bluesky and Mastodon accounts and their feeds as compact rows, with connection
  forms folded under "Connect an account". `Newsletters` holds the forwarding
  address and its recent messages, and the mailbox connection under "Connect a
  mailbox". Both pages show their own saved notices and errors.
- **Delivery:** under **Settings**, `Delivery` holds "When your edition is
  built" when reader schedules are on, the editions-by-email setting, and feed
  reader links. Feed reader links create and revoke Atom and JSON Feed links;
  each is shown once. The admin **Schedule** page is the instance-wide view,
  one row per workspace, and links back to Delivery for the admin's own
  setting.
- **Account → Devices:** under **Account**, `Devices` lists your API tokens
  (name, scopes, created, last used, revoked). "Add a device" creates an
  ingest-only token for the browser extension and shows it once; only its hash
  is stored. "Revoke" asks for confirmation, then the token stops working
  (nothing is deleted).
- **Today and onboarding:** a failed or stopped build shows the earlier edition beneath the card
  and a collapsed Build log; the failure card carries one error, steps skipped on purpose keep
  their own rows and reasons, and steps never reached after the failure are grouped into one line
  after it. The next-edition line under the main card appears once sources exist and names the
  configured time and time zone, or says nothing arrives by itself while the schedule is off;
  "Make another edition" is hidden until an edition exists. Unverified readers get one slim
  verification banner above the main card, and other notices sit below the primary action unless
  they block it (on Today and on the first-edition pages). Guided steps show
  "Step 2 of 4 · Time zone" with a thin progress bar on phones and the labelled stepper on wide
  layouts, without repeating the step. Optional extras have a one-line reason under each title
  and keep Skip and Back in one row; while an edition is being made, Today and the empty Editions
  page show its progress instead of offering another build. When billing blocks the first edition, Subscribe (or Update
  payment for a lapsed account) is the primary action above What's ready with one sentence of
  explanation and one secondary link.
- **Reading an edition:** below 40 em the opening summary previews about three lines, with the full
  summary in a native disclosure, and "In this edition" is a compact wrapping row of section links
  with their counts; from 40 em the full summary shows as before. Each lead with reactions folds its
  reactions and extra quotes behind one summary; In brief sections open their remaining stories in
  place and show their left-out stories as a separate quiet link ("5 left out of Science"); quiet
  Contents links follow the front page, Among people you follow, and In brief, returning to "In this
  edition". The folds are native details, work without JavaScript, and need no layout shift. On
  browsers older than about late 2025 that lack `::details-content` (for example Firefox 140 ESR
  and Safari before 18.4), the wide reactions rail and full opening stay one tap away behind their
  summary instead of unfolding inline. Older stored editions get the same folds and labels when
  served on the web, without rewriting their stored HTML. Feed output unwraps the folds and drops
  the preview paragraph and Contents links. The 1280 px edition and the edition email stay as they
  were.
- **Forms:** every field has a visible label. Help text and inline errors are
  tied to their field with `aria-describedby`, a form with errors starts with a
  summary that links to each field, and a redirected successful save renders a
  `role="status"` notice that the page focuses and announces after load (the
  live region starts empty). Invalid input is described in plain words.

### Scripts and other non-browser clients

Every UI `POST` (including `/login` and `/setup/<token>`) must carry an
`Origin` header equal to the origin of `LF_PUBLIC_BASE_URL` (a `Referer` on that
origin is accepted when `Origin` is absent). A `POST` with neither is refused
with 403, deliberately: browsers always send one, so its absence is treated as
a forged request. A script or HTTP client, the demo included, must therefore
send e.g. `Origin: http://127.0.0.1:47801`, keep the cookies the server sets,
and echo the hidden `csrf` field from the form it is submitting.

## The HN bridge

```sh
# Dry run (no network writes; prints the stories).
pnpm hn-bridge run --dry-run --day 2026-12-09

# Real run: pushes items + the hn:front:<day> listing via a service token.
HN_SERVICE_TOKEN=lf_... pnpm hn-bridge run

# Once a day at 00:30 server-local time.
HN_SERVICE_TOKEN=lf_... pnpm hn-bridge daemon --at 00:30
```

`--day` defaults to yesterday and is interpreted as a **UTC** date: HN's
`/front?day=` uses the UTC calendar day (a post at 23:30 UTC on day D appears on
D's page). The bridge fetches the front page once per run (30 s crawl delay
before an optional `--page2`), then each story from the Firebase and Algolia
APIs at a concurrency of ≤ 4 with retries and backoff. A story whose details
fail on one API after retries is kept with what the other returned; a deleted
or missing story is skipped, and a story whose two APIs both fail after retries is
skipped as transient. The step reports kept, partial, skipped, and transient stories
and fails only when the front page cannot be fetched or parsed, or when every
story is skipped. `HN_CORE_URL` defaults to `http://127.0.0.1:47801`.

## Enrich and build editions

```sh
pnpm lf enrich --workspace W --day 2026-12-09  # enrich that day: feeds, newsletters, the HN listing
pnpm lf edition build --day 2026-12-09         # build editions for subscribed workspaces
```

Both run right away in the CLI process. (Before M10, `lf enrich --listing`
queued per-item jobs for a separate worker; that worker is gone.)

When `article_text` fails with 401/403/429 or Readability finds nothing, the
enricher asks the Internet Archive's availability API for the closest snapshot
and fetches it through the same SSRF guard (never for personal sources). The
lead's meta line says "archived copy" when a story was recovered this way. Set
`LF_WAYBACK_FALLBACK=false` to disable it.

## Settings

Per-workspace edition settings are stored in `workspace_setting` and read by the
edition builder (defaults apply when unset):

```sh
pnpm lf settings get --workspace my-workspace edition.word_budget
pnpm lf settings set --workspace my-workspace edition.word_budget 1500
pnpm lf settings set --workspace my-workspace edition.style bullets
```

Keys: `edition.word_budget` (3000), `edition.min_leads` (3),
`edition.max_leads` (6), `edition.style` (`editorial`|`bullets`),
`edition.show_theme_links` (true), and the lead-scoring weights
`edition.weight.engagement` / `edition.weight.story` / `edition.weight.theme`.
The social-signals keys are listed under [Social signals (v6)](#social-signals-v6).

## Feedback links

Every edition's stories and themes carry signed feedback links
(`GET /f/<token>` shows a confirmation page; `POST /f/<token>` records the
event — GET never writes). Tokens are HMAC-SHA256 under `LF_LINK_SECRET`, expire
after 60 days, and link to `LF_PUBLIC_BASE_URL`.

The optional long-running worker also runs a cron (`enrich_pending` every minute; `edition_build_daily`
at 07:00 UTC). Do not start it for a one-shot run; the v2 commands below run
without a worker or schedule. Editions are served as Atom / JSON Feed at
`/feeds/<feed token>/editions.{atom,json}` (create a token with `--scope feed`).

## Lead scoring

The features, weights, and scoring live in `apps/core/src/edition/score.ts`;
defaults come from `edition.weight.*` settings. v1.1 fixed "a like barely moves
a story against engagement" with two changes, chosen after measuring the real
2026-12-09 and 2026-12-10 data (run `node apps/core/src/measure.ts <slug>` and
`node apps/core/src/measure-fixes.ts <slug>` to reproduce).

### Measurements (document embeddings, before the fix)

Story-to-liked-story cosines:

- 2026-12-09: mean 0.247, σ 0.180, p90 0.344, max 1.000 (the liked story itself).
- 2026-12-10: mean 0.176, σ 0.058, p90 0.260, max 0.315.

Theme-to-liked-theme cosines:

- 2026-12-09: mean 0.528, σ 0.094, p90 0.673, max 0.751 ("Post-quantum cryptography").
- 2026-12-10: mean 0.478, σ 0.053, p90 0.550, max 0.645.

The theme cosines cluster tightly: the "less" theme cosines sit at mean
0.44–0.45, so `themeLike − themeLess` is near zero for most stories and a single
like barely moves the ranking.

### The two fixes

1. **Instruction prefix (Qwen3-Embedding query side).** The preference side
   (liked/less stories and themes) is embedded as a query with
   `Instruct: <task>\nQuery: <text>`; candidates stay plain documents. Query
   embeddings are cached — stories in an `embedding_query` enrichment, themes in
   `theme_embedding.query_embedding`. This lowers the background mean (theme
   cosines drop to mean 0.28–0.32) and lifts story matches (2026-12-10 story max
   0.32 → 0.43).
2. **Within-day standardization with a real-match gate.** Each similarity side
   (story-like, story-less, theme-like, theme-less) is z-scored across the day's
   candidates and clipped to [-3, 3]. A side contributes only when its raw
   cosine exceeds `scoring.min_similarity` (default **0.45**), then contributes
   `max(0, z - 1)`. Like minus less is scaled by the engagement gap between the
   first and tenth candidates. This retains the one-gap boost for a genuine
   +2σ match without promoting the largest value in an unrelated noise cloud.

### Query-side calibration and defaults

Re-running `measure-fixes.ts` on the two existing daily samples gave these
query-to-document distributions (mean / p50 / p90 / max):

| Sample | Story similarity | Liked-theme similarity | Less-theme similarity |
|---|---|---|---|
| First day | .301 / .257 / .397 / .913 | .322 / .319 / .458 / .582 | .206 / .194 / .278 / .358 |
| Second day | .230 / .214 / .304 / .434 | .276 / .273 / .356 / .437 | .219 / .216 / .310 / .384 |

The 0.45 floor is conservative: it excludes all second-day pairs and the
less-theme pairs in both samples, while retaining the two strongest related
first-day theme matches (.582 and .495). The next theme is .449. A relative
z-score alone had treated the second day's .437 maximum as a strong match
(+2.87σ), despite its weak absolute similarity. The new one-sigma margin also
suppresses ordinary fluctuations above the floor. This small calibration set
is not a labeled estimate of a false-positive rate; validate additional days
before lowering the floor, especially after changing embedding models.

Weights remain 1:1:1. The floor is independently configurable through
`lf settings set --workspace W scoring.min_similarity 0.45`. Regression tests
cover an entirely unrelated day on all four sides and a genuine match moving
a mid-pack story into the leads.

## RSS, newsletters, and daily editions (v2)

These commands run once and exit; they do not start a worker or schedule:

```sh
pnpm lf migrate
pnpm lf feeds import-opml --workspace W /path/to/feeds.opml
pnpm lf feeds export-opml --workspace W [--include-personal] [--out feeds.opml]
pnpm lf feeds add --workspace W https://example.org/feed --folder Science
pnpm lf feeds list --workspace W
pnpm lf feeds poll --workspace W
pnpm lf enrich --workspace W --day 2026-12-10
pnpm lf edition build --workspace W --day 2026-12-10
pnpm lf feeds unsubscribe --workspace W SOURCE_ID
```

Secret-looking feed URLs are personal automatically; append `--personal` to
force personal storage. Unsubscribe preserves the subscription and its history.
Set `edition.timezone` before enrichment; the default is UTC. HN keeps its UTC
listing convention. See `bridges/imap/README.md` for the TLS-only newsletter
bridge, bound personal token setup, and `pnpm bridge:imap --once` configuration.

The `daily` edition combines active subscriptions and owned newsletters. Old
`hn` editions remain intact. Its default word budget is 3000, including headings,
metadata, and feedback links. Each section ranks its own stories: HN by engagement,
other sections by distinct-source coverage then publication time. The base score
is the within-section percentile times `edition.section_weights[section]`
(default 1). The Less / Normal / More control on Settings → Edition saves 0.5,
1, or 2; the exact number stays under Advanced. Feedback uses the calibrated floor and margin described above.
Coverage adds `scoring.coverage * (sources - 1) / sources` (default weight 0.15).
The **How stories are scored** scales change Base (`edition.weight.engagement`),
Coverage (`scoring.coverage`), Preference (`edition.weight.story`), Interests
and themes (`edition.weight.theme`), and Social (`scoring.social`) relative to
their defaults; Off stores 0, Less half the default, Normal the default, and
More twice it.
Canonical duplicates appear once, in their highest-scoring section, with an
“also in” source list.

`edition.section_order` is an optional JSON array; otherwise sections follow HN,
OPML folder order, then Newsletters. `edition.max_leads` limits summary-bearing
leads across sections. Leads reserve room for a brief in each remaining section;
briefs fill the rest round-robin. A tight budget can produce fewer leads than the
legacy `edition.min_leads` setting. Omitted stories receive section counts.
Both editorial and bullet styles produce escaped, CSS-free HTML with HTTP(S)
links. The edition trace records scores, section percentiles, coverage, decisions,
word count, reading time, and enrichment provenance.

### Validation and local run artifacts

The v2 suite covers all feed formats, conditional requests, failures, guarded
redirects, size/deadline limits, four-request and per-host concurrency (including
redirect destinations), OPML folders, workspace isolation, theme cache privacy,
canonical grouping, section allocation, and both rendering styles. It also
validates actual Python email payloads against the core wire schema and posts
the generated feedback links for HN, feeds, and newsletters. Atom is parsed as
XML and JSON Feed content round-trips exactly.

GreenMail integration is opt-in through `LF_TEST_GREENMAIL=1`,
`IMAP_ALLOW_PRIVATE_HOSTS=1`, and `IMAP_CA_FILE`; see the bridge README. Stop the
existing test container after a run. The real-run HTML outputs and detailed
per-source counts, failures, timings, and decision traces belong only in ignored
`var/`: `edition-2026-12-10.v2.html`, `edition-newsletters-demo.html`,
`b9-report.json` and `b9-newsletter-report.json`. Never commit their contents.

The only new direct runtime package is `fast-xml-parser` 5.12.1 (MIT). Its new
transitive packages are also MIT: `fast-xml-builder` 1.3.2, `@nodable/entities`
3.1.0, `anynum` 1.0.1, `is-unsafe` 2.0.3, `path-expression-matcher` 1.6.2,
`strnum` 2.5.1 and `xml-naming` 0.3.1. The IMAP bridge uses Python's standard
library, with no pip packages. GreenMail is a test-only Apache-2.0 dependency.

Link-digest newsletters (M7) become one story per entry. The bridge also sends
an HTML issue's markup (up to 2 MB); the core reads it once at ingest, never
stores it, and detects digests deterministically: at least three repeated blocks
of a linked heading, bold title, or list-item lead link plus a short paragraph,
making up a good part of the issue. Each entry is stored as its own item with the
issue as its thread root, its own title, its blurb (used as the summary, with no
model call), and its link. Tracking redirects are decoded from the URL itself
(query parameters, encoded path segments, base64), never requested; an entry
whose destination can't be decoded is kept without a link. Decoded links go
through the usual canonicalization, so an entry and the same story from HN or a
feed merge. A split issue no longer appears as a story; other issues are
unchanged. Sponsored entries are skipped.

Known limits: feed snapshots
cannot backfill older entries a publisher no longer exposes; feeds that time
out or fail XML validation retain their source and backoff state. The similarity
floor needs more labeled calibration data before relaxing it. Default source
classification is heuristic; use `--personal` for private URLs without obvious
secrets. Long-running polling and scheduling require a separate operational
setup and are not enabled by these commands.

## Reddit and Instagram capture extension

`apps/browser-extension/` is a Firefox add-on, called "Lightcone Forest — captures",
that sends the Reddit posts and comments you see to your own server (where they
become the edition's "Reddit" section) and the Instagram home-feed posts you see
(where they become social signals). It is plain JavaScript with no build step
and is loaded as a temporary add-on, so nothing is uploaded to Mozilla.

### Install and pair

1. Start the core (`pnpm lf migrate` first if the database is behind, then
   `pnpm core`), sign in, open **Account → Devices**, and add a device, for
   example "Firefox on desktop". Copy the token now; it is shown only once.
2. In Firefox 140 or newer, open `about:debugging#/runtime/this-firefox`,
   choose **Load Temporary Add-on**, and pick `apps/browser-extension/manifest.json`.
   Firefox removes temporary add-ons when it restarts; load it again after a
   restart, and pair again if the options page says "Not paired".
3. The options page opens on first install (or use the toolbar button, then
   **Options**). Enter the server address, `http://127.0.0.1:47801` by
   default, paste the token, and choose **Save and allow this server**. Firefox
   asks to allow access to that host; the add-on has no other network access.
   **Test connection** checks the token without sending anything.
4. Under **Capture sites**, **Capture Reddit** is on by default and **Capture
   Instagram** is off by default. Turning Instagram on requests access to
   `https://www.instagram.com/*`; turning it off removes that permission and
   drops queued captures from that site.
5. Browse Reddit, and Instagram's home feed if you turned it on. The toolbar
   badge shows `on`, `off` (paused), or an amber `!`. The popup shows today's
   Reddit posts and comments and Instagram posts separately, plus the queue,
   drops, server rejections, and the last sync. Captures appear on **Sources →
   Feeds** under Reddit (and in the settings page's preview), and Instagram posts
   appear as social signals.

If Firefox does not run the add-on on Reddit, check that **Access your data
for www.reddit.com** and **Access your data for old.reddit.com** are allowed under the
add-on's Permissions in `about:addons`. When updating an existing installation, Firefox may ask
you to approve the new `old.reddit.com` access. Firefox MV3 treats manifest content-script
matches as host access: the add-on's permissions include `www.instagram.com` at install even
while Instagram capture is toggled off. The content script then reads no DOM on Instagram and
sends nothing; turning the toggle off calls `browser.permissions.remove`, and turning it on
requests the permission again. If the permission is revoked outside the options page, the
relay treats Instagram as off and purges queued Instagram captures; opening the options page
shows the toggle off, saves it, and explains why.

### What is and isn't captured

- **Pages:** only `https://www.reddit.com` and `https://old.reddit.com`: the home
  feed (`/`, `/best/`, `/hot/`, `/new/`, `/top/`, `/rising/`), subreddit
  listings (`/r/<name>/` with those sorts), and post pages. Both Reddit's current
  design and old Reddit are recognized, including old Reddit's design preference
  on `www.reddit.com`. Nothing is read anywhere else: not profiles, messages,
  chat, notifications, settings, submit, search, wikis, mod tools, `/r/all`,
  `/r/popular`, or `sh.reddit.com`.
- **Only what is on screen** in a visible tab. The add-on never scrolls,
  clicks, expands threads, or fetches anything from Reddit.
- **Posts:** title, visible text (up to 8,000 characters), subreddit,
  permalink, external link, time, score, and comment count.
- **Comments,** on post pages: visible text (up to 2,000 characters), parent,
  score; at most 200 per post.
- **Never:** usernames, for posts or comments. Skipped: NSFW, promoted,
  spoiler, crossposted, and quarantined posts, subreddits on the blocklist, and
  deleted, removed, collapsed, and bot or moderator sticky comments.
- **Instagram pages:** only `https://www.instagram.com/` with path `/` (the home
  feed). Every other path (Explore, Reels, Stories, profiles, direct messages)
  reads no DOM. Only feed cards on screen in a visible tab are read; nothing is
  scrolled, clicked, expanded, opened or fetched. Instagram must be set to an
  English UI (`document.documentElement.lang` starting with `en`): otherwise
  every card is broken with `language`, nothing is sent, and the popup says so.
- **Instagram posts:** the caption as shown (up to 4,000 characters; expanding
  "more" sends the longer caption on the next capture), media-image alt text
  (up to 20 entries of 1,000 characters, deduplicated, never avatars or tagged
  people), the author's handle, timestamp, permalink, visible like and comment
  counts when a number is shown, and up to 10 external http(s) caption links.
  Never images, videos, comments or commenters, "Liked by" names, tagged
  people, locations or audio names. Alt text is cleaned before capture:
  Instagram's generated "Photo/Video ... by ... on ... in ... tagging @..."
  first sentence is dropped, remaining `tagging @...` clauses and `@handle`
  tokens are removed from all alt text, and empty results are dropped, so
  display names, places and tagged handles from generated alt text never leave.
- **Instagram counts:** likes come from the post's own like-count line (`N likes`
  or `Liked by ... and N others`, where the N others plus the named liker make
  N+1), and comments from the comment link `View all N comments`. Numbers in
  the caption or comment preview text are ignored.
- **Instagram skips:** ads, posts marked "Sponsored" or "Suggested for you", a
  header "Follow" button, Reels, Explore, Stories, profiles and messages.
  English UI text is an anchor for those markers; non-English pages fail closed
  as `language`, and ads and Reels still fail closed through the missing time
  or permalink rules when a label is missed. Instagram posts become signals
  only, never edition stories, and are never quoted verbatim.
- When a site's markup isn't recognized on a supported page, nothing from that
  site is sent and the badge turns amber; the popup names Reddit or Instagram.
  The Reddit selectors live in `rules.js`; every Instagram selector lives in
  `instagram-rules.js`.

Captures queue in the add-on's storage and sync in batches of up to 100 about
every 10 seconds (sooner with 50 waiting), retrying with backoff while the
server is unreachable. The queue holds 5,000 items; beyond that the oldest
are dropped and counted. Instagram posts are counted separately in the popup.
The server validates every item again; Reddit stores no author data, while
Instagram keeps the author handle as a signal actor and sends no images.

### Pause and unpair

- **Pause** (options page or popup) stops capturing and syncing; queued
  items wait. **Clear queue** discards items not yet sent.
- **Unpair** removes the token and the queue from the browser. Also revoke
  the device on **Account → Devices**, which stops the token at the server.
  Unpair before removing the add-on in `about:debugging` so the token is
  certainly gone from the browser.

Capturing pages from a logged-in Reddit or Instagram account is the user's own
choice and responsibility under those services' terms. The add-on sends
captures only to the server you pair it with.

### Extension tests

```sh
node --test 'apps/browser-extension/test/*.test.mjs'   # unit tests, also run by pnpm test
pnpm test:browser                                    # headless Firefox smoke test (~2 minutes)
```

The smoke test needs Firefox (`FIREFOX_BIN` overrides the binary). It runs
with a throwaway profile, answers every request from the capture tab with the
fixture pages in `apps/browser-extension/test/fixtures/` (Reddit and Instagram,
all invented), and points Firefox at a dead proxy so nothing else leaves the
machine. A local fake core receives the batches and validates them with the
core's own schema.

## Instagram capture ingest

Instagram posts are captured by the browser extension on the reader's
Instagram home feed and sent to `POST /api/v1/ingest` with a device token, like
Reddit captures. The extension's install and pairing steps live with the
extension documentation. The server validates every item with a strict schema:
one post per shortcode, its canonical `https://www.instagram.com/p/<shortcode>/`
permalink, the trimmed caption (up to 4,000 characters, possibly empty), the
author's handle and profile URL (no display name or avatar), the post time,
optional visible like and comment counts, the image alt texts, and up to ten
http(s) links found in the caption. Unknown fields, image or media URLs, and
anything outside that contract are rejected.

Captured posts are stored in the workspace's personal `capture:instagram`
source with the author handle kept and lowercased (Instagram handles are
case-insensitive; signals author ids are `instagram:<handle>`). The source
stores no images and the core never contacts Instagram: the stored item carries
the caption, alt text, permalink, timestamp, engagement snapshot and device
provenance, plus a `raw.social` payload. A caption link is kept only when its
URL appears in the caption text, then canonicalised like social links. Its
visibility is `private`, the existing followers-only value: the feed does not
say whether the account is private, so Instagram posts are signals only,
never edition stories, and never quoted verbatim in an edition. They still
count toward stories, topics and the summary, and match stories by caption
links or embeddings. Embeddings use the caption plus up to 2,000 characters of
alt text, and alt-text words count toward the five-word meaning minimum, so an
empty caption with good alt text can still match. Enrich skips embedding social
posts from any network switched off in Settings.

A re-capture refreshes engagement and unions new alt text with stored alt text
(deduplicated, capped at 20; an empty new list keeps what is stored). Captions
are compared after trimming and stripping a trailing `…`, `...`, `… more` or
`more` affordance: a new caption that is a prefix of the stored caption is
treated as a truncation and keeps the stored one; any other different caption
replaces it, including shorter author edits and same-length ties.

Instagram posts do not count toward `captures_per_day` (the same as Bluesky
and Mastodon). A fixed safety cap of 500 new Instagram posts per workspace per
edition day (`INSTAGRAM_POSTS_PER_DAY`) applies instead; it is not a plan limit
and touches no billing or plan tables. Posts over the cap are not stored, and
are reported through the ingest response's existing `overLimit`, `notice` and
`overLimitResetAt` fields (and counted as rejected) so the extension popup
counts them. Re-captures of already-stored posts do not consume the cap. They
appear in `captures.json` exports with their handle and are deleted with the
workspace.

## Tests

Tests run against a real Postgres. Start Postgres first, then:

```sh
pnpm test
```

The inbound SMTP bridge has its own suite, which needs no database or network beyond loopback:

```sh
python3 -B -m unittest discover -s bridges/inbound/test
python3 -B -m unittest discover -s bridges/imap/test
```

`apps/core/test/forwarding-e2e.test.ts` starts the real bridge as a subprocess on a free loopback
port against a test core and speaks SMTP to it. Tests never send real mail or open a public port.
To try the bridge by hand, pick a free loopback port and set `LF_INBOUND_BIND=127.0.0.1`
(the default), so nothing outside the machine can reach it.

Each integration test file creates its own throwaway database (`lf_test_*`),
bootstraps roles/schemas, runs migrations, and drops the database afterwards, so
tests do not touch your own database's data.

`pnpm loadtest` is a separate load test for many workspaces at once: it creates
a scratch database, loopback fake feed and model servers, and runs the real
pipeline with 200 workspaces by default at job concurrency 16, four chat slots,
and two embedding slots, with realistic latency (1.5 s chat, 0.3 s embedding).
It includes shared Hacker News items with themes, uncertain shared pairs, one
item that always fails, and one that returns a 503 first. It reports the time
until every edition is ready, model calls per item and kind, peak concurrent
model requests, and server-side Postgres sessions, then drops the scratch
database. Flags change the concurrency, slot counts, and latencies, and `--fast`
uses short latencies for quick development runs. It is not part of `pnpm test`.
Very small scenarios lengthen the fake Hacker News text posts so there are enough
vectors to exercise the centred story-pair check.

With `--shared-prefetch` the load test turns the shared-sources background job
on. Feeds publish their items in steps through a compressed day, the background
job polls and enriches them, and the workspace editions run as a burst at the
end. It reports shared model requests made by the background job against those
made by runs, the background job's peak requests per minute against its budgets,
and the time until all editions are ready. `--prefetch-share` (default 50, in
percent), `--prefetch-chat-rpm` and `--prefetch-embedding-rpm` (default 120
each), and `--day-steps` (default 6) change the scenario.

**The tests share the cluster's roles.** Postgres roles belong to the whole
server, not to one database, so the test databases are owned by and granted to
the same `lf_owner`, `lf_app`, and `lf_system` roles as any Lightcone Forest
database on that server, created with the development passwords if they don't
exist yet. A test run that is interrupted can leave `lf_test_*` databases
behind, and those keep the roles in use. If the server also holds an instance
you care about, run the tests against a separate Postgres (for example
`compose.dev.yaml` on another port, with `LF_DB_PORT`).

On a server where the tests created the `lf_*` roles before an old `gf` database
was upgraded, `lf upgrade-names` refuses because the new names are taken. Run it
with `--rename-existing-roles <suffix>`: the existing `lf_*` roles become
`lf_*_<suffix>` (keeping the leftover test databases), and the `gf_*` roles take
their names. Nothing is dropped. Afterwards the leftover `lf_test_*` databases
can be dropped by hand.

The test suite needs the postgres superuser credentials (`LF_ADMIN_PASSWORD`,
default `postgres`) to create and drop the test databases.

## Bluesky and Mastodon (v5)

Social posts are stored as signals for v6 (story clustering and reaction
summaries). In v5 they appear on **Sources → Feeds** with counts, but never as
edition stories.

### The secrets key

Credentials are encrypted with a key that lives in the environment, never in
the database or the repository. Generate one:

```sh
pnpm lf secrets generate-key        # prints a fresh 32-byte base64 key; saves nothing
```

Then set it wherever the core runs, for example in your shell profile or a
service unit, as `LF_SECRETS_KEY=<base64 key>`. `pnpm lf social fetch` decrypts
credentials too, so it needs the same key in its environment. Without a valid
key, the connect forms say "Set LF_SECRETS_KEY to connect accounts" and
nothing is stored.

Keep a secure backup of the key: losing it means reconnecting every account.
Credentials use AES-256-GCM with a fresh nonce per encryption, and the
workspace, network, and credential id are authenticated, so a ciphertext can't
be moved to another row. Key rotation and a re-encryption command are a later
task; don't replace the key while connected accounts depend on it.

### Create the credentials

- **Bluesky app password.** In Bluesky, open **Settings → Privacy and security
  → App passwords** and add one with a name you'll recognise. Leave **Allow
  access to your direct messages** unticked; Lightcone Forest never calls
  direct-message endpoints, and the password shouldn't be able to. Use an app
  password, not your account password.
- **Mastodon access token.** On your server, open **Preferences → Development
  → New application**. Name it, keep the default redirect URI, clear every
  scope that is ticked by default, and tick only `read:statuses`,
  `read:lists` and `read:accounts`. Submit, open the application, and copy
  **Your access token**.

### Connect and add feeds

1. Run `pnpm lf migrate`, set `LF_SECRETS_KEY` as above, then start `pnpm core`
   and sign in to **Sources → Feeds**.
2. Under **Social accounts → Connect Bluesky**, enter your handle (for example
   `alice.example.test`) and the app password. The handle is resolved to its DID
   and PDS, so accounts on self-hosted PDSes work too, as long as the PDS is a
   public HTTPS server.
3. Under **Connect Mastodon**, enter your server's address, handle, or profile URL
   and the access token. The server is stored as an HTTPS origin and checked with
   `verify_credentials` before anything is stored.
4. Bluesky's **Following** timeline and Mastodon's **Home** timeline are added
   and enabled automatically. To add more:
   - a Bluesky custom feed: paste its `https://bsky.app/profile/<handle>/feed/<rkey>`
     link or its `at://…/app.bsky.feed.generator/…` URI into **Add feed**. Its
     name and creator are shown once it validates;
   - a Bluesky list: **Choose a list** shows your own lists; for a list you
     follow, paste its `https://bsky.app/profile/<handle>/lists/<rkey>` link
     with kind **List link or AT-URI**;
   - a Mastodon list: **Choose a list**;
   - a Mastodon hashtag: type it, with or without `#`.
5. Press **Fetch now** on an account. Toggle feeds individually; **Disconnect**
   asks for confirmation, clears the stored secret and session tokens, and
   keeps the posts already fetched.

Fetching happens only on demand, from **Fetch now** or the CLI; no scheduler
runs it. The CLI can list and fetch, but can't accept credentials, so a secret
never lands in shell history:

```sh
pnpm lf social list --workspace W
pnpm lf social fetch --workspace W
pnpm lf social fetch --workspace W --feed ID
```

### What's fetched and what's skipped

- **Fetched:** each enabled feed. An account or feed can be fetched at most
  every five minutes, and server rate-limit headers and 429 backoff are
  respected.
  - **Chronological feeds** (Bluesky Following and lists; Mastodon home, lists,
    and hashtags) are read back to where the last fetch stopped, at most 1,000
    posts per feed per fetch; a saved continuation picks up a larger backlog
    next time. The **first** fetch of a feed goes back about 48 hours, not
    through all history. If the server later rejects a saved continuation,
    it is dropped and the next fetch starts from the top.
  - **Bluesky custom feeds** are often algorithmic and endless, so each fetch
    reads a fresh snapshot from the top, up to 300 posts, and never resumes
    from a saved position. Posts already stored are recognised, so re-reading
    the top is harmless.
  - Bluesky feeds are read through your own PDS with your session, so a
    personalized custom feed sees you as the viewer.
  - One malformed post in a feed is skipped; it doesn't fail the fetch.
- **Stored per post:** text (Mastodon HTML converted to plain text), author,
  links (facet links, embedded link cards; Mastodon mention and hashtag pages
  are not counted as links), quote and reply references, image and media
  descriptions (never the media), language, labels, an engagement snapshot that
  each re-fetch replaces, and every appearance: which feed, when, and who
  reposted or boosted it.
- **Skipped:** Bluesky posts with adult-content labels (`porn`, `sexual`,
  `nudity`, `graphic-media`), and posts your own Bluesky moderation hides
  (muted or blocked accounts, labels you set to hide); Mastodon `direct`
  posts entirely. Direct-message endpoints (`chat.bsky.*`, Mastodon
  conversations) are never called.
- **Kept but flagged:** Mastodon followers-only posts are marked private (v6
  must never quote them); sensitive posts and content warnings are marked.
- **Never fetched:** images, and the pages posts link to. v6 doesn't fetch
  them either: it matches posts by their links, link-card titles, and text.

### Demo

`pnpm demo:social` runs the whole flow against fake Bluesky and Mastodon
servers on loopback, with invented accounts, a scratch `lf_test_*` database,
and a throwaway key. It saves the Sources page, the `loadSocialWindow` output,
and a log under `var/social-demo/`, then stops everything and drops the
scratch database. It contacts no real service.

## Run everything from the admin UI (v5.1)

`pnpm core` starts graphile-worker in the same process with the pipeline tasks
only: no crontab, no cron items, and `LF_JOB_CONCURRENCY` jobs at once (default 1). Each UI action enqueues one
job. `LF_JOBS=off` (or pending migrations at startup) leaves the runner off,
and Today says why and disables its buttons. Since M10 the daily schedule
(below) also runs here; `worker.ts` and the crontab were removed.

A run (`pipeline_run`, `pipeline_step`) fetches Hacker News, polls feeds,
fetches social feeds (Bluesky and Mastodon), fetches newsletters, enriches the day, computes
social signals (v6, below), and builds the edition. A failed fetch is reported and the run carries on; a failed enrich
or build ends it. Enrich first checks both model endpoints and points to
Settings → Models if one isn't set or doesn't answer.
One run is active per workspace; a second press shows it. Stop ends the
current step between items and terminates a running IMAP bridge. Runs left
running when the core stopped are marked failed on the next start.

The edition for day D reads HN's UTC front page for D (`hn:front:D`). Its fetch
is claimed globally, so two workspaces don't fetch the same page twice. A day
is marked complete only when its fetch started at least two hours after UTC
day D ended and no story had a transient failure; earlier fetches and days with
transient skips are stored and refetched by a later run. A day with transient
skips settles anyway after three attempts made once the day was final, or once
the day is more than three days old. Runs also retry recent open days, so the
next scheduled run or a manual build reaches them.

`pnpm demo:ui-run` (with GreenMail running, `LF_TEST_GREENMAIL=1` and
`IMAP_CA_FILE`) goes from sign-in to a first edition through the UI against
loopback fakes and a scratch database, saving every page and a log under
`var/ui-run-demo/`.

## Social signals (v6)

The `signals` step runs after enrich and before build. It reads the day's
Bluesky, Mastodon and Instagram posts (first seen that day, in the edition's
time zone) and the stories the edition would consider, and stores one
`social_digest` row per workspace and day. Instagram posts come from the
workspace's personal `capture:instagram` source, with no `item_appearance`:
their first-seen day is `item.created_at`, appearance-less posts get the home
feed weight only for capture platforms (Instagram), and new Instagram posts
are limited by the 500-per-day safety cap rather than `captures_per_day`. The
build reads only a digest whose status is `done`. Social signals are additive:
if the step fails or is skipped, the edition is built exactly as before,
without them.

What the step does, in order:

1. **Match posts to stories.** Code decides; the model only answers yes or no.
   - A post's own link, then a link in the post it quotes, matches the story
     with that link. Hacker News and Reddit discussion URLs count, in any host
     form.
   - Replies and quotes inherit their parent's match when the parent is in the
     day's posts.
   - Otherwise the post's embedding is compared with each story's. At or above
     `social.match_threshold` it matches. Within `social.match_band` below the
     threshold, the model is asked "is this post about this story?". Below the
     band it doesn't match.
   - Posts under five words (text, link-card title, quoted text, and image
     alt text for Instagram together) are never matched or grouped by meaning;
     they still match by link or through their parent.
2. **Group the rest into topics.**
   - Average-link clustering at `social.cluster_threshold` on the day's
     embeddings, with the day's mean vector subtracted first so that "posts in
     general" don't form a cluster.
   - Groups with fewer than `social.min_cluster_authors` distinct people are
     dropped, and close groups are merged.
   - A group whose centre is close to a story gets one model check, and joins
     that story if the model agrees; it's never joined automatically.
3. **Rank.** Each story gets a social feature: distinct people weighted by feed
   weight, log-scaled, and multiplied by `scoring.social`. The trace shows it as
   `social: N people you follow (weighted x, +y)`.
   Topics rank by weighted people, plus engagement (log), plus a nudge towards
   topics close to ones you liked and away from ones you marked "less".
4. **Write.**
   - Each lead with posts from at least two people gets one model call: per
     network, a one-sentence gist, a stance from a fixed set, and up to two
     quotes.
   - The top topics get a title and summary; counts and links are added by
     code.
   - Then the summary paragraph, written only from the digest.
5. **Check.** Code verifies everything the model wrote:
   - quotes must be verbatim from a public post;
   - gists and summary sentences may only state numbers, networks, and quoted
     titles that are in the digest, and must be about one of its stories or
     topics;
   - "Bluesky users"-style wording is rewritten to "people you follow on…";
   - Hacker News and Reddit may be named only as where a story came from, in a
     sentence that attributes no reaction or stance; Bluesky, Mastodon and
     Instagram only when the digest has reactions or topics from them;
   - failing sentences are dropped, and if more than half fail, a plain
     template summary is used instead.

   Followers-only, sensitive, and content-warned posts count but are never
   quoted or linked, and their text never enters a trace. Instagram posts are
   always non-public: the home feed doesn't show whether the author's account
   is private, so they are stored with the followers-only visibility and count
   without ever being quoted or linked. They still match stories by caption
   links or meaning, count toward reactions and topics, and their handles are
   kept. Bluesky labels fall into three classes:
   - content warnings (`porn`, `sexual`, `nudity`, `graphic-media`, `gore`,
     `nsfl`, or any label your Bluesky content-label preferences set to warn)
     make a post sensitive: summarized only in neutral terms;
   - the author's `!no-unauthenticated` self-label (don't show me to logged-out
     viewers) makes a post count but never be quoted or linked, like a
     followers-only post;
   - any other label is ignored.

   Traces keep only what passed these checks, plus how many things were
   rejected, by reason code. Rejected model text is never stored, because a
   post could steer the model into repeating a non-public post. Model errors
   are stored as codes too.
6. **Check again at build time.** The summary was written before the build,
   about provisional leads. The build checks each sentence again against the
   edition it actually renders: its leads, the topics shown, and the networks
   still switched on. Sentences that no longer hold are dropped, and if more
   than half fail, the template is rebuilt from the rendered edition. The
   edition's trace records this as `summaryCheck`.

The edition then opens with the summary paragraph, gives each lead a
"Reactions" line, and ends the leads with "Among people you follow": each topic
with its summary, counts, 1–3 linked public posts, and Like / Less like this
links. Topic feedback stores the topic's title and centre, which later topic
ranking reads. "Why is this here?" on an edition lists each story's matched
posts with method and score, and a "Social signals" section at the bottom shows
every group, the topics with their model input and output, and the summary's
per-sentence check.

Model use is bounded per run: at most 60 post checks, 12 group checks,
8 reactions, `edition.social_topics_max` + 2 topic attempts and one summary,
sequential through the same LLM endpoint as enrich, recorded in `llm_usage`
with `social_*` feature names. A rebuild of the same day reuses earlier yes/no
answers. The settings preview builds from the stored digest and makes no model
calls.

### Settings

The social signals settings are on **Settings → Edition** under **Social signals**
(with reset and history), except `scoring.social`, which is under **How stories
are scored**; all are also available via `pnpm lf settings set`:

| Key | Default | What it does |
|-----|---------|--------------|
| `social.bluesky`, `social.mastodon` | `true` | Use this network's posts. Off keeps fetching but leaves them out; applies to an existing digest at build time. |
| `social.instagram` | `true` | Use Instagram posts captured by the browser extension. Off leaves them out; applies to an existing digest at build time. |
| `social.feed_weights` | `{}` | Per-feed weight, 0–10, by feed id. Unset feeds use their kind's default: Following, home, and lists 1, custom feeds 0.6, hashtags 0.5. 0 leaves a feed out. |
| `social.match_threshold` | `0.6` | Cosine at or above which a post matches a story by meaning. |
| `social.match_band` | `0.1` | Width of the band below the threshold where the model decides. |
| `social.cluster_threshold` | `0.35` | Average similarity (on day-centred vectors) at which posts group into a topic. |
| `social.min_cluster_authors` | `3` | Distinct people a topic needs. |
| `edition.social_topics_max` | `3` | Topics shown in "Among people you follow" (0 hides the block). |
| `edition.summary` | `true` | Write the summary paragraph. |
| `edition.summary_words` | `120` | The summary's length cap (20–400), cut on a sentence boundary. |
| `scoring.social` | `0.1` | Weight of the social feature in story ranking (0 turns it off). |

### Tuning

Change one setting at a time, then rebuild the day (Today → the **Social
signals** step, then **Build the edition**) and read the edition's "Social
signals" section and "Why is this here?" traces:

- **Unrelated posts attached to stories:** raise `social.match_threshold`, or
  narrow `social.match_band`. The trace's `judged` list shows every model
  check with its score and answer.
- **Obvious discussion missing from a story:** lower the threshold a little, or
  widen the band (more model checks, up to the per-run cap).
- **Topics that mix unrelated chatter:** raise `social.cluster_threshold`.
  **One trend split into several topics:** lower it. **Topics from one or two
  loud accounts:** raise `social.min_cluster_authors`.
- **A feed that dominates:** lower its weight; a hashtag or custom feed you
  care about can go above 1.
- **Social reordering the leads too much, or too little:** adjust
  `scoring.social`.

`apps/core/scripts/social-calibrate.ts` (the tool the defaults came from) and
`apps/core/scripts/social-dry-run.ts` both run against a **read-only**
connection (they check, and refuse otherwise) and write only under
`var/v6-calibration/`:

```sh
node apps/core/scripts/social-calibrate.ts --workspace <uuid> --days 2026-12-13 --stages links,meaning,cluster --center
node apps/core/scripts/social-dry-run.ts --workspace <uuid> --day 2026-12-13 --max-llm 120
```

The calibration script reports match-score distributions and samples, and
cluster listings at several cuts. The dry run computes the whole digest in
memory with a metered model client: sequential calls, a 60-second abort, every
call counted in `var/v6-calibration/model-calls.json`. It renders that day's
edition with its trace to `var/v6-calibration/edition-<day>.html`.

`pnpm demo:signals` goes from sign-in to an edition with social signals
through the UI, against loopback fakes for a feed, Bluesky, Mastodon, and the
models, on a scratch database. It needs no GreenMail. It saves every page and
a log under `var/v6-demo/`, then stops everything and drops the scratch
database.

## Interests and the filter file (M9)

**Settings → Interests** holds the reader's taste as plain-language
lines ("more: orchard irrigation sensors"), each with a weight. Weight
multiplies the interest's pull: 1 is normal, higher weighs it more heavily,
lower less. Accepted interests act as weighted theme preferences; a click an
interest absorbed stops counting on its own. **Make proposals** (or `lf interests propose --workspace W`)
groups unreviewed clicks into proposals for review. Nothing changes until the
reader accepts.

**The filter file** is pretty-printed JSON
(`"format": "lightcone-forest-filter", "version": 1`):

- **Exported:** accepted interests, muted topics as their titles, and the
  edition and social settings that mean the same on any install. Example titles
  from private sources (newsletters, Reddit captures, social posts, and themes
  no shared source discussed) are left out unless the reader ticks the box.
- **Never exported:** similarity thresholds, ids, per-feed weights, sources
  (use OPML), and unreviewed clicks.
- **Import** validates strictly (at most 256 KB, known format and version,
  bounded counts and lengths). Unknown fields are listed and ignored. The
  reader sees every change first, then chooses merge or replace.
  - Replace retires the current interests, which can be restored, and ends
    mutes the file does not list.
  - Imported examples count as private, because a file cannot prove a title
    was public.
- **Embedding:** imported interests and mutes are embedded with this install's
  model after the import commits. If the model is down, the next build embeds
  them.
- **Imported mutes** are text mutes: their title's query embedding is compared
  with topic centroids at `social.text_mute_threshold` (default 0.62, see
  `scripts/text-mute-calibrate.ts`), not the centroid-to-centroid
  `social.mute_threshold`.

```sh
lf filter export --workspace W [--private-examples] [--out filter.json]
lf filter import --workspace W filter.json [--mode merge|replace]   # shows the changes
lf filter import --workspace W filter.json --mode replace --apply   # makes them
```

## Release work (M10)

- **Models** (`apps/core/src/models/`): Settings → Models resolves each request's
  config as saved values over the environment (`resolveEnrichConfig`). Every
  vector cache is keyed by the embedding model, and query caches by the query
  template too. Provider quirks are remembered per endpoint and model in process
  memory. `apps/core/test/models.test.ts` drives fake servers for each quirk and
  each Test-button answer.
- **First run** (`apps/core/src/first-run.ts`): `/setup?token=…` while no
  `login_identity` exists. `apps/core/test/first-run.test.ts`.
- **Schedule** (`apps/core/src/schedule.ts`): `tick(db, now)` takes the time as an
  argument; `apps/core/test/schedule.test.ts` drives it with a fake clock,
  including the DST edges. `pnpm lf schedule status` prints every workspace's
  schedule. Never turn a schedule on against a database you care about from a
  test.
- **Names** (`apps/core/src/db/upgrade-names.ts`): `pnpm lf upgrade-names` renames
  a pre-0.1.0 database in place; see [upgrading.md](upgrading.md). Its tests build
  old-named databases with per-run role names (including the
  `--rename-existing-roles` case with a leftover database), so they never touch
  the cluster's real `gf_*` or `lf_*` roles. The rename leaves a comment on the
  `lf` schema; the core reads it to warn when such a database runs without
  `LF_LINK_SECRET` (its old default was `gf_link_secret_dev`).
- **Docker:** `Dockerfile`, `compose.yaml` and `docker/entrypoint.sh`;
  `apps/core/test/container.test.ts` checks their promises statically. To try
  the image, use your own project name and spare ports, for example
  `docker build --pull=false -t lightcone-forest:local .` then
  `docker compose -p lf-try --env-file <your env> up -d --no-build`, and
  `docker compose -p lf-try stop` afterwards.
- **Screenshots:** `node apps/core/scripts/ui-smoke.ts` (scratch database, fake
  models, headless Firefox, and Chromium) writes them under `var/`; the README's
  come from there.

## Demo data

`pnpm lf demo seed` fills a scratch database with five consecutive days of
realistic, fictional content (all URLs on `.example` domains), pre-seeded
enrichments, deterministic embeddings, and social digests, then builds every
edition through the real build code. No model endpoints are called.

It refuses `gf` outright (however the database name is passed), and it refuses
any database that is not completely empty across application tables unless it
carries the `demo.seed` marker in `instance_setting`. Re-running on a marked
demo database resets its application tables and clears any queued
`graphile_worker` jobs before seeding from scratch.

### Create, seed, and browse a demo instance

```sh
# 1. Create a scratch database on the local dev Postgres.
PGPASSWORD=postgres psql -h 127.0.0.1 -p 55432 -U postgres -d postgres \
  -c 'create database lf_demo'

# 2. Bootstrap roles/schemas, migrate and seed.
#    LF_PUBLIC_BASE_URL defaults to http://127.0.0.1:47811 for `demo seed`
#    (override with --public-base-url or LF_PUBLIC_BASE_URL so feedback and
#    setup links match the port the demo core will listen on).
export LF_DB_NAME=lf_demo
export LF_PORT=47811
export LF_PUBLIC_BASE_URL=http://127.0.0.1:47811
export LF_SECRETS_KEY="$(pnpm lf secrets generate-key)"
pnpm lf bootstrap
pnpm lf migrate
pnpm lf demo seed --today 2026-12-18

# 3. Start the core on that loopback port. LF_JOBS=off keeps the demo
#    read-only and preserves the in-progress run shown by running@demo.example.
LF_JOBS=off pnpm core
```

Open `http://127.0.0.1:47811/login` and sign in with any of the demo accounts.
All active accounts share the fixed demo password `demo-lightcone-2026`:

| Email | Workspace | What it shows |
|---|---|---|
| `reader@demo.example` | Morning Desk | Five days of editions across Hacker News, four feed folders, newsletters (including a split link digest), and Reddit; social reactions and topics; healthy, failing, dead, and unsubscribed feeds; likes, lesses, theme votes, accepted/retired interests, pending proposals, a muted topic, and a text mute; devices and a feed-reader token; hostile title/URL/RTL/HTML cases. |
| `fresh@demo.example` | Blank Slate | Today with no sources, runs, or editions. |
| `running@demo.example` | Live Build | Today with a run in progress. |
| `failed@demo.example` | Broken Step | Today with a failed enrichment step. |
| `admin@demo.example` | Admin Desk | Instance admin, with Settings → Models and Settings → Instance schedule. |

Seeding also creates a pending invite for `invited@demo.example` with a valid
one-time setup link at `/setup/demo-setup-lightcone-forest-2026` (opening the
page does not use the link; setting a password does), and a working Atom/JSON
feed token `lf_demo_feed_token_morning_desk_2026`.

### Determinism

The same `--today` date produces the same workspaces, item IDs, story groups,
scores, leads, briefs, social topics, and left-out reasons. Values that still
vary between runs are:

- `edition.id` UUIDs (minted by `buildEditionForWorkspace` when creating each
  edition row on a freshly reset database);
- `edition_topic.created_at` timestamps (defaulting to `now()` on insert);
- scrypt password salts;
- the `exp` timestamps signed into feedback links (60 days from build time);
- `setup_token.expires_at` (30 days from seed time).

## Design system

Use the Oxford comma in lists of three or more items.

The look is "Broadsheet": warm newsprint and warm black, a forest-green accent, Newsreader
(SIL OFL 1.1, self-hosted) for everything, small-caps labels and rules instead of boxes.
Everything lives in `apps/core/src/server/ui/styles/` and is served as one stylesheet,
`/static/app.css?v=<hash>`, cached for a year while the hash matches. The fonts are in
`apps/core/src/server/ui/fonts/` and served from `/static/fonts/`. The only CSP change was
`font-src 'self'`. There is no build step, no inline style, and no inline script.

| File | What it holds | Owner |
|------|---------------|-------|
| `tokens.css` | colours (light and dark), type, space, sizes, fonts | design system |
| `base.css` | reset, type, page shell, navigation, spacing between blocks | design system |
| `components.css` | buttons, forms, notices, badges, tables, disclosure, feedback controls, story layouts, confirmation | design system |
| `edition.css` | the edition page and "What was left out" | edition (#13) |
| `today.css` | the Today page and run progress | Today (#14) |
| `manage.css` | sources, settings, devices, account, console | navigation and settings (#15) |

Pages use components; they do not set colours, sizes, or fonts of their own. Use tokens
(`var(--s-4)`, `var(--paper-2)`), logical properties, and give every table cell a `data-label`
so the table stacks on a phone. `page()` in `ui/html.ts` is the shell: it renders the one `h1`,
so a page body starts at `h2`.

Instance admins can open `/admin/components`: every component in every state, with the colour
tokens and their contrast ratios. Look there before adding a new pattern.

Checks that keep it honest:

- `contrast.test.ts` computes the contrast of every text, control, and focus pair in both
  schemes (WCAG 2.2 AA) from `tokens.css`; add a pair to `contrast-pairs.ts` when you add a token.
- `design-system.test.ts` covers the stylesheet and font delivery, the CSP, the component page,
  and the navigation.
- The screenshot harness (below) fails on overflow at 320 and 360 px, targets under 24 px
  (44 px for a primary action), a missing or extra `main` landmark, a missing or second `h1`, a
  skipped heading level, duplicate ids, form controls without accessible names, images without
  `alt`, links and buttons without discernible text, a missing `lang`, `aria-labelledby`,
  `aria-describedby`, and `for` references to ids that do not exist, interactive elements that
  cannot be reached by keyboard or have no visible focus style, `style` attributes, inline
  scripts, CSP errors, and fonts that fail to load.
- `site-tokens.test.ts` fails if `site/tokens.css` or `site/fonts/` differ from the app's by
  a single byte. After editing `tokens.css` or the fonts, copy them into `site/`.
- `site-content.test.ts` checks the site's canonical links, `robots.txt` and `sitemap.xml`
  (every page must be listed, so add a new page to the sitemap), image dimensions against the
  files, internal links, and that no price words appear.

`pnpm site:screenshots` captures every page of the static site (`site/`) at 360, 768, and 1280 px,
light and dark, with the same checks. It serves `site/` on a loopback port and needs no database.

## Screenshot harness

`pnpm screenshots` captures full-page screenshots of every UI page and state
using headless Firefox over WebDriver BiDi (reusing
`apps/browser-extension/test/firefox.mjs`, with non-loopback network requests
blocked through its dead proxy).

By default it creates a throwaway scratch database, seeds the demo data, starts
a core on a spare loopback port (`47811`–`47819`), captures every page at
widths `360`, `768`, and `1280` in `light` and `dark` (switched with Firefox's
`layout.css.prefers-color-scheme.content-override` preference), runs a
JavaScript-off pass on the edition, Today, the feedback confirmation page, and
the Settings Edition and Interests reader states, and drops the scratch database
afterwards. Targets with a `settings` override (the Edition section customised
and custom states) apply those workspace settings in the scratch database for
that shot only and restore them afterwards; with `--base-url` those targets are
skipped with one notice because no scratch database is available. The operator
console and the component page are included. It gives the demo instance a made-up inbound domain and token, and seeds forwarding
addresses (one with a received message and a Gmail confirmation, one with nothing received), so the
forwarding states and its two confirmation pages are captured. It also seeds two small
editions, one with no stories and one stored by the older renderer, so the empty and stored-edition
states are captured, and it captures the edition with "Why is this here?" open, a "Why is this here?" link's
target, the left-out page, and the edition with its stylesheet removed (`plain`; not audited, since
removing the stylesheet breaks the layout checks on purpose). It lists a `PROBLEM` line for each failed check described under
"Design system".

```sh
pnpm screenshots                                           # full run into var/screenshots/<timestamp>/
pnpm screenshots --only edition,today                      # quick subset
pnpm screenshots --widths 360,1280 --schemes light         # specific widths or schemes
pnpm screenshots --base-url http://127.0.0.1:47811         # reuse a running demo core
LF_DB_NAME=lf_demo pnpm screenshots                        # reuse a seeded demo database
FIREFOX_BIN=/path/to/firefox pnpm screenshots              # override /usr/bin/firefox
```

Each run writes into `var/screenshots/<run>/` (never committed):

- PNGs named `page--state--width--scheme.png` (JavaScript-off shots append
  `-nojs` to the state);
- `manifest.json` with timing, dimensions, overflow flags, and routes;
- `index.html`, a self-contained contact sheet grouped by page with jump links.

`apps/core/test/screenshots-coverage.test.ts` inspects every `GET` route on the
Hono app and fails if a route is neither in `SCREENSHOT_TARGETS` nor listed in
`EXCLUDED_ROUTES` with a reason (`apps/core/src/screenshots/plan.ts`).

### Visual comparison and accessibility checks in CI

The `visual` job lives in its own workflow, `.github/workflows/visual.yml`, and runs alongside
`test` on pull requests. It checks out the pull request's merge commit (GitHub's default checkout
ref for `pull_request`, which is what would land) and compares it against the event's base commit
(`github.event.pull_request.base.sha`). That means a pull request branched before this workflow or
its determinism fixes existed still runs the version of the scripts on the base branch once they are
on `main`, and the diff shows exactly what merging would change. The workflow runs on `opened`,
`synchronize`, `reopened`, `labeled`, and `unlabeled`, and a per-pull-request concurrency group
cancels superseded runs. Every label event re-runs the comparison, whichever label changed: skipping
the job for other labels would leave a skipped `visual` check, which counts as passing, in place of
the run it cancelled.

Both screenshots are built from temporary git worktrees on the same runner, with the same demo
seed, Firefox binary, self-hosted fonts, fixed demo date, and `TZ=UTC`. Animations, transitions,
smooth scrolling, the text caret, and scrollbars are off, so an unchanged tree produces the same
pixels. 768 px is left out in CI to keep the job short; all states are captured at 360 and 1280 px
in light and dark.

The comparison decodes both PNGs with the small pure-Node decoder in
`apps/core/src/screenshots/png.ts` (`zlib` only) and compares RGBA pixels directly. That needs no
new dependency, no browser round-trip, and no committed reference images. A pixel counts as changed
when any colour channel differs by more than `channelTolerance` (2). A shot fails when it has more
than `maxChangedPixels` changed pixels (16, about one glyph) or when its image dimensions differ.
The thresholds live in `apps/core/src/screenshots/visual.ts`, set from repeated runs of the same
commit on the same runner (the measured CI noise is zero). The job summary also reports raw noise
(the maximum channel delta and changed-pixel ratio over non-failing shots) and lists near misses
(shots with changed pixels within the cap).

A shot beyond the thresholds fails the job unless the pull request has the label `visual-change`.
Only people with triage rights can add it. The label accepts every visual change in the pull
request, including later pushes, and it stays until merge: because the comparison is always against
the base, removing the label makes the job fail again. Check the artifact after each push. Just
before deciding, the job reads the pull request's current labels from GitHub (the workflow grants
`pull-requests: read`), falling back to the labels from the event payload if that read fails and
noting the fallback in the summary. Re-running a failed run therefore picks up a label added since,
and a push adding the label in the same second cannot leave the surviving run with stale labels.
Adding or removing the label also starts a fresh run. New and removed shots are listed in the
artifact and job summary but never fail on their own.

The job writes a short summary to the step summary (the count and names of changed shots, plus the
raw noise figures and near misses) and uploads the `visual-diff` workflow artifact. Open
`index.html` from the artifact: each changed shot shows base, head, and a highlighted diff (changed
pixels in magenta over a faded base), with new shots and removed shots listed separately and any
accessibility problems underneath. The `diff.json` file has the same counts and noise figures in
machine-readable form. Maintainers should create the `visual-change` label and make `visual` a
required check, alongside `test`; review changes to the workflows, `visual-diff.ts`, `decision.ts`
and `a11y-allowlist.json` as security-relevant, and open an artifact from a fork pull request with
care.

Every page links a small self-hosted `/favicon.ico` served publicly (with the CSP's `img-src
'self'`) without redirecting to sign-in. The harness ignores browser request errors that are only
a cancelled or binding-aborted request from navigating to the next state. It still reports real
connection failures and every 4xx/5xx response (stricter than the old `/static/`-only rule; a
future state that intentionally returns 403 or 404 would need an allowlist entry).

The same job runs the accessibility checks on the merge result (what would land), and they fail
the job on their own whatever the label says. The in-page audit runs at 320 and 360 px; focus and 24 px target checks run
at 360 px. Known exceptions go in `apps/core/src/screenshots/a11y-allowlist.json`, an array of
`{ "page", "state", "issue", "reason" }` entries. The page, state, and issue must match exactly and
every entry needs a one-line reason; CI fails on any problem not on the list. Prefer fixing a real
problem to allowlisting it. The only state that skips the audit is `edition/plain`, which removes
its stylesheets on purpose; its reason is listed in `AUDIT_EXCEPTIONS` in `plan.ts`. The screenshot
harness applies the allowlist too, so `pnpm screenshots` reports only blocking problems and lists
allowlisted ones as `ALLOWLISTED` lines.

Run the same comparison locally (run `git fetch origin` first so `origin/main` is current):

```sh
pnpm visual:diff --base origin/main
pnpm visual:diff --base origin/main --head HEAD --labels visual-change   # accept changed shots
```

It creates temporary base and head worktrees under `var/visual-diff/.worktrees/`, builds both
screenshot sets there (never in your main checkout), uses throwaway scratch databases on loopback
ports, writes the same contact sheet to `var/visual-diff/<run>/index.html`, and removes the
worktrees afterwards. `--out` must be under `var/`. `--keep-worktrees` keeps them for debugging,
`--out <dir>` changes the output directory, and `--widths 360,768,1280` includes 768 px. The command
exits non-zero when the CI decision would fail. The workflow uses `pull_request` (never
`pull_request_target`), a read-only `contents: read` and `pull-requests: read` token, no secrets, and the
same GitHub-hosted runner sandbox as the test job.

## Environment

| Variable               | Default       |
|------------------------|---------------|
| `LF_HOST` / `LF_PORT`  | `127.0.0.1` / `47801` |
| `LF_ALLOW_NON_LOOPBACK` | unset (`1` allows a non-loopback `LF_HOST`) |
| `LF_DB_HOST` / `LF_DB_PORT` | `127.0.0.1` / `55432` |
| `LF_DB_NAME`           | `lightcone` (`gf` with `compose.dev.yaml`) |
| `LF_OWNER_PASSWORD`    | `lf_owner_dev` |
| `LF_APP_PASSWORD`      | `lf_app_dev`   |
| `LF_SYSTEM_PASSWORD`   | `lf_system_dev` |
| `LF_ADMIN_PASSWORD`    | `postgres`    |
| `LF_LINK_SECRET`       | `lf_link_secret_dev` |
| `LF_SECRETS_KEY`       | unset (required to connect newsletters and social accounts) |
| `LF_INBOUND_DOMAIN` / `LF_INBOUND_TOKEN` | unset (newsletter forwarding is off; the token needs 32+ characters and is shared with the inbound bridge, which has its own `LF_INBOUND_*` settings, see `bridges/inbound/README.md`) |
| `LF_JOBS`              | unset (`off` starts the core without its job runner) |
| `LF_PACKS`             | unset (`on` or `off`; overrides the Starter packs instance setting, default on) |
| `LF_SHARED_PREFETCH`   | unset (feature `shared_prefetch`; `on` or `off`) |
| `LF_SEARCH_INDEXING`   | unset (feature `search_indexing`; `off`, `demo`, or `on`/`all`, default `off`; `on` means Everything; unrecognised or empty fails closed to `off`) |
| `LF_PREFETCH_MODEL_SHARE` | `50` (percent of model slots for the background job) |
| `LF_PREFETCH_CHAT_RPM` / `LF_PREFETCH_EMBEDDING_RPM` | `60` each (background job requests per minute) |
| `LF_PUBLIC_BASE_URL`   | `http://127.0.0.1:47801` |
| `LF_LLM_BASE_URL` / `LF_LLM_MODEL` / `LF_LLM_API_KEY` | unset (Settings → Models overrides) |
| `LF_EMBEDDING_BASE_URL` / `LF_EMBEDDING_MODEL` / `LF_EMBEDDING_API_KEY` | unset (Settings → Models overrides) |
| `LF_EMBEDDING_QUERY_TEMPLATE` | unset: no query prefix |
| `LF_CONTAINER`         | unset (`1`, set by the image, changes the start-up note on the listening address) |
| `LF_EMBEDDING_BATCH_SIZE` | `32`       |
| `LF_WAYBACK_FALLBACK`   | `true`        |
