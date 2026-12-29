# Architecture

This document explains how Lightcone Forest is put together and why. It is for contributors and
for self-hosters who want to know what runs where. For setting it up, see
[docs/self-hosting.md](docs/self-hosting.md); for the commands, settings, and tests, see
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## 1. What it is

Lightcone Forest is a self-hostable information filter. It collects what a reader chooses to
follow (feeds, newsletters, Hacker News, Bluesky and Mastodon, and the Reddit posts they scroll
past), groups it into stories, ranks the stories by rules the reader can inspect, and makes one
finite edition a day. Each edition also records what it left out, and why.

### Principles

- **Thin, Unix-style.** It gathers, filters, and presents. What a reader does with the result is
  up to them. Editions are read in its own web UI or in any feed reader.
- **The model proposes, code disposes.** Language models write summaries and answer bounded
  questions (yes/no, a choice from a fixed set). Code makes every decision: what groups, what
  ranks, what is shown. Code checks every model answer against a schema and against the source
  text, and drops what fails.
- **Workspaces and row-level security from day one.** Every row has an owner. Access control
  lives in one place, the database, not in each feature. A forgotten `WHERE` clause fails closed.
- **The same code for every deployment.** A single reader on a laptop and a small group on a
  server run the same code. They differ only in configuration: who has accounts, which model
  endpoints, whether the schedule is on.
- **Standard interfaces.** Models are reached through the OpenAI-compatible API. Sources arrive
  as feeds or through one HTTP ingest API. Editions leave as Atom and JSON Feed.
- **Nothing hidden.** Every story's score has a written reason, and the edition's trace keeps
  every keep-or-drop decision.

## 2. System overview

```
 SOURCES                              CORE (one Node.js process)                  READING
 ───────                              ──────────────────────────                  ───────
 pulled by the core, shared           ┌────────────────────────────────────┐
   RSS / Atom / JSON Feed ──┐         │ ingest API ─► items (+ listings)   │      web UI: editions,
   Hacker News front page ──┤         │                 │                  │ ──►    "Why is this here?",
 pulled by the core, personal         │                 ▼                  │        "What was left out"
   Bluesky, Mastodon ───────┤──────►  │ enrich: article text, summaries,   │      Atom / JSON Feed
   IMAP newsletters ────────┤ push    │   discussion summaries, embeddings │        for any feed reader
     (Python bridge)        │ or pull │                 │                  │
 pushed by clients, personal│         │                 ▼                  │
   Firefox extension ───────┤         │ signals: social posts → stories,   │
   your own scripts ────────┘         │   reactions, topics                │
                                      │                 │                  │
                                      │                 ▼                  │
                                      │ build: group, score, allocate,     │
                                      │   render ─► edition + trace        │
                                      └────────────────────────────────────┘
                                   Postgres (row-level security) · job runner · model endpoints
```

The core is a single process. It serves the web UI and the API, runs the job queue, and runs the
daily schedule. Postgres holds all state. Model endpoints are external: hosted services or local
servers.

## 3. Sources and connectors

A **source** is anything items come from. Each has a kind, a platform, a key, a config, and a
**scope**:

- **Shared:** public material anyone could fetch, such as a public feed URL or the Hacker News
  front page. It is fetched, stored, and summarized once for every workspace that subscribes. On
  larger instances the optional `shared_prefetch` background job polls shared feeds on their own
  `nextPollAt` schedule and enriches new shared items through the day (article text, summaries,
  discussion summaries, story and theme embeddings), so runs mostly do personal work and the build.
  Only shared sources with an active subscriber are touched, personal sources and items are never
  handled there, and an HN item waits until its day's fetch claim is complete before the background
  job enriches it. The job is off by default; with it off everything happens inside runs as before.
- **Personal:** material that came from a reader's own account or device: newsletters, Reddit
  captures, social timelines, feeds behind credentials. Only the owning workspace can see it.

Items reach the core in two ways.

- **Pull:** the core fetches a URL itself.
  - **Feeds** (RSS, Atom, JSON Feed) use conditional GET, per-host concurrency limits, backoff for
    failing feeds, and the SSRF guard (§4). A feed URL that looks secret (credentials, token-like
    query parameters) becomes a personal source automatically; any other feed is shared. A
    reader's folder belongs to the subscription, not the source.
  - **Hacker News:** the shared `hn:front` source. Each run reads one UTC day's front page from
    `news.ycombinator.com/front?day=…` (only the story ids and their order), then each story and
    its comment tree from the Firebase and Algolia APIs. If one story's details fail on one API
    after retries, the story is kept with what the other returned; deleted, dead, missing or
    untitled stories are skipped and counted. A story whose details both APIs fail after retries
    is skipped and counted as transient: the day stays open so a later run fetches it again,
    until it comes back without transient skips, after three attempts made once the day is
    final, or once the day is more than three days old. The step fails only when the front page
    cannot be read or every story is skipped, and its counts record kept, partial, skipped, and
    transient stories. A day counts as complete only if it was fetched at least two hours after
    it ended, so the discussions have settled, and it had no transient skips unless a retry
    limit was reached. The fetch is claimed globally, so two workspaces never fetch the same
    day twice, and a run also retries recent days left open this way.
  - **Bluesky and Mastodon** use their official APIs with credentials the reader pastes into the
    UI (a Bluesky app password, a read-only Mastodon token). Chronological feeds resume from a
    saved cursor. Bluesky custom feeds are read from the top each time, because their cursors are
    session-bound. Every post is stored with its provenance: network, feed or list or hashtag,
    author, repost or boost, links, engagement.
- **Push:** a separate program sends items to `POST /api/v1/ingest` with a token.
  - **Newsletters:** the IMAP bridge (`bridges/imap`, Python standard library only) reads one
    mailbox folder over TLS. The core runs it as a child process with a fixed argv, no shell, and
    a per-run, ingest-only token that is revoked when the step ends. The mailbox password comes
    from the encrypted store and is passed in a temporary 0600 file.
  - **Forwarded newsletters:** where a reader would rather not give out a mailbox password, each
    workspace can have one private forwarding address on the instance's inbound domain
    (`LF_INBOUND_DOMAIN`). The reader sets a filter in their own mail to forward newsletters to it. A
    separate inbound SMTP bridge (`bridges/inbound`, Python standard library only) receives the mail
    and posts it to the core, which maps the address to the workspace's newsletter source (the same
    personal source IMAP uses), so everything downstream is unchanged (§8 and §10).
  - **Reddit:** the Firefox extension (§10) sends the posts and comments the reader sees.
  - **Your own scripts:** anything that can make an HTTP request.

### The ingest contract

- The payload is a batch of items validated by the zod schemas in `packages/schema`. An item has
  a platform, a source id, a type, content, an optional actor, a publication time, an optional
  thread (`root`, `parent`), engagement, provenance, and a raw snapshot.
- The dedupe key is `(source, source item id)`. Comments are items with a thread parent, so a
  discussion is a tree of items.
- **The server takes the owner from the token, never from the payload.** (The inbound bridge's
  endpoints take it from the recipient address instead: §8, Newsletter forwarding.)
- A service token can be bound to one shared source, as the standalone HN bridge uses.

### Why connectors are separate programs

- They can be written in any language. The IMAP bridge is Python; the extension is browser
  JavaScript.
- A broken scraper fails alone.
- Third-party code never runs inside the core, which holds other people's data.
- Any program that already emits a feed is a connector with no extra work.
- Connectors for platforms that forbid automated access stay out of this repository.

### What is never fetched

- **Newsletters:** no links (tracking, one-click unsubscribe) and no remote images. An issue is
  summarized from its own text. Link-digest issues are split into entries deterministically, and
  tracking redirects are decoded from the URL alone, never requested.
- **Social posts:** no images, and not the pages they link to. Posts are matched to stories by
  their links, link-card titles, and text.
- **Reddit:** the server never fetches reddit.com. A captured post's outbound article is fetched
  like any feed article.

## 4. The pipeline

A **run** makes one workspace's edition for one day. It is a sequence of steps, each a job on the
in-process queue (graphile-worker, concurrency 1 by default, `LF_JOB_CONCURRENCY` for larger
instances):

```
hn → feeds → social → newsletters → enrich → signals → build
```

- Today's **Make your first edition** / **Make another edition** actions and the daily schedule both start a run. Each step
  can also run on its own from Today or the `lf` CLI.
- One run is active per workspace. **Stop** ends the current step between items.
- **Fetch steps** report partial failure and the run carries on. A fetch step fails only when
  every source in it failed.
- **Enrich** fails the run only when the models are unreachable, every item failed, or more than
  half failed on the model side. Paywalls and blocked sites don't stop the build.

### Concurrency

- **Per-workspace queues.** Every workspace has one graphile-worker queue. Its steps, runs, and
  interest proposals run one at a time, in order; re-embedding has its own serial queue and can
  run alongside workspace runs because vector writes are compare-and-set on the current embedding
  model. Different workspaces run in parallel, up to
  `LF_JOB_CONCURRENCY` jobs at once (default 1, unchanged for self-hosted installs). The background
  database pool is sized to match.
- **Fair scheduling.** graphile-worker takes ready jobs first-ready-first-served across available
  queues. One workspace can occupy at most one job slot, and its next job is enqueued only after
  its predecessor finishes, so it enters behind work already ready for other workspaces: with a
  single slot, ready work is taken round-robin between workspaces. A single job's length is not
  bounded, though: one very large fetch or enrich step holds its slot until it finishes.
- **Shared work is claimed.** Lease rows in `work_claim` (key, holder, expiry) claim shared work:
  article text, summaries, embeddings, shared theme and query caches, and grouping answers for
  pairs of shared items (`story_pair_answer_shared`). The holder renews the lease during a long
  call and deletes it when done; no transaction or connection is held across the call. A second
  workspace polls with an abortable wait whose delay backs off from 250 ms towards 1 s with
  jitter, adopts a stored `done` or `unsupported` result, or takes over when the lease is gone or
  expires. Only item-specific failures (invalid JSON, an answer cut off at the output ceiling, an empty or malformed vector) are negatively
  cached for a day; configuration, network, timeout, and 5xx failures are retried. A holder checks
  it still owns the lease before writing a result, and a renewal failure is logged. At job
  concurrency 1 claims are skipped because the single runner already guarantees no overlap.
  Personal items belong to one workspace, and pairs with a personal item stay in the workspace's
  own answer cache. Shared feeds and Hacker News days keep their existing fetch claims.
- **Vector writes.** An embedding or theme vector made by the instance's current embedding model
  is never overwritten by one from another model: writes compare the row's model with the current
  model at write time. That makes re-embedding safe beside a run that still holds old settings.
- **Model caps.** `LF_MODEL_CONCURRENCY_CHAT` and `LF_MODEL_CONCURRENCY_EMBEDDING` (default 1
  each) cap concurrent requests to each model endpoint across the process, whatever the job
  concurrency. Interactive checks (Settings → Models Test) use one reserved slot per endpoint so
  they do not wait behind pipeline calls. A run waiting for a model slot or a shared-work lease
  stops promptly when the reader presses **Stop**.
- **Background shared work.** When the `shared_prefetch` instance feature is on, a singleton
  graphile-worker task polls followed shared feeds and enriches a few recent shared items per job
  (last 48 hours, newest first), then re-enqueues itself; a batch starts no new feed or item after
  about 15 seconds. A watchdog re-adds the singleton without moving its pending `run_at`, and the
  run feeds step falls back to overdue shared feeds or when the job has not run recently. It runs
  at a lower priority than run steps (priority 10 versus 0), uses at most a configured share of
  each model cap (default 50%), defers its batch when a run is waiting, and keeps under
  operator-set requests-per-minute budgets per endpoint (chat and embedding, default 60 each),
  seeded on start from the last minute of no-workspace usage. Later requests of one started
  operation wait for budget instead of throwing the work away. Its model requests are recorded with
  no workspace and are never charged to a workspace quota; run calls are not counted against its
  budgets. Settings → Instance shows when it last ran, how many recent shared items are waiting and
  its recent request rate, with no item content. With the feature off no background job is
  scheduled and runs poll shared feeds as before.
- **Host slots.** Guarded feed, article, social, and manual requests share process-wide slots per
  host, including redirect destinations. `LF_FETCH_HOST_CONCURRENCY` defaults to 1 and
  `LF_FETCH_HOST_GAP_MS` defaults to 0. A 429 or 503 pauses that host for `Retry-After`, or one
  minute without it; pauses are capped at one hour. A paused host is deferred immediately, and a
  gap longer than the remaining deadline is deferred rather than counted as a network timeout.
  An allowed gap is not deducted from the network request's own timeout.
  Guarded requests identify the core with a configurable information URL and check the instance
  opt-out domains (including subdomains) on every hop. Admins can manage the list in Settings →
  Instance or the CLI. Core Hacker News requests also check it; the standalone bridge has no
  instance settings and does not use these guarded slots.
- **Lead window.** The instance setting `schedule.lead_minutes` (default 0) lets scheduled runs
  start deterministically spread within that many minutes before their local slot, so editions are
  ready by the slot instead of starting at it. The clamp only limits how early a lead may start:
  never before the end of the edition day in the workspace's time zone, and for Hacker News
  subscribers never before two hours after that UTC day ends, but never later than the slot either.
  Catch-up, no double runs, and DST handling are unchanged, and the Hacker News settle rule still
  decides when a day counts as complete.

### Fetch

The first four steps bring in the day's items (§3).

### Enrich

Enrichers add derived data to an item. They never edit the item itself.

- **Article text:** the article is fetched through the SSRF guard and extracted with Mozilla
  Readability. If the fetch is refused (401, 403, 429) or extraction finds nothing, the enricher
  can fall back to the Internet Archive's closest snapshot (shared sources only).
  Article requests also check a bounded LRU robots.txt cache on every redirect host. The first
  512 KiB are parsed, and the exact product-token group applies over the wildcard. A 4xx other
  than 408 or 429 allows access; a 5xx, 408, 429, or network failure temporarily disallows it for
  one hour, leaving article enrichment retryable; during that hour the item is not ready rather
  than using feed text. Articles explicitly disallowed by robots may use a shared archive copy or
  the item's supplied text. A feed item's own content of 150 words or more is used without fetching
  when it reads as a whole article; content that ends like a teaser (for example "Read full
  article" or a trailing ellipsis) is fetched like any other article. A WordPress "appeared first
  on" footer is stripped from feed content first.
  Feeds do not check robots.txt; crawl delay is
  capped at one minute and also spaces other guarded requests to the host.
  Three recent article refusals across at least two paths and two sources mark a host blocked for
  five minutes (each Hacker News item counts as a source); a successful request clears the evidence. Refusals, timeouts, and narrowly identified challenge
  pages count. Blocked hosts are deferred, shown in feed health, and can use the shared archive
  fallback for article text. Host state is process-local.
- **Article summary:** a one-paragraph summary, key points, and a one-line gist, as structured
  JSON.
- **Discussion summary:** for Hacker News and Reddit threads: a short narrative, themes,
  pushback, corrections, and a few quotes. The comment tree is trimmed to top-level comments and
  first replies. Quotes must appear verbatim in the thread.
- **Embeddings:** one story vector per item (title, gist, and summary). Preference texts (liked
  stories and themes, interests, mutes) are embedded as queries, with an optional instruction
  template.

Each enrichment is stored in its own row with its kind, input hash, model, and prompt version. It
is recomputed when the input changes (a thread that grew from 20 comments to 300) and reused
otherwise, so a rebuild costs almost nothing. Every model call is recorded in `llm_usage`.

### The SSRF guard

Every fetch the core makes on a reader's behalf (feeds, articles, archive snapshots, discovery)
goes through one guard. It refuses private, loopback, link-local, and reserved addresses,
including after redirects and DNS changes, and caps response sizes and deadlines. Model endpoints
are the exception by design: only the instance admin sets them, and local model servers live on
private addresses.

### Signals

The signals step turns the day's Bluesky and Mastodon posts into signals about stories. Social
posts are never listed as stories or sections of their own. The step stores one `social_digest`
per workspace and day, and the build reads only a finished one. If the step fails, the edition
is built without social signals.

1. **Match posts to stories.** A post matches a story by its own link, then by a quoted link, then
   through its thread (replies and quotes inherit their parent's match), then by meaning. A
   meaning match at or above `social.match_threshold` counts. In a band just below it, the model
   is asked one yes/no question. Posts under five words are never matched by meaning.
2. **Group the rest into topics.** Average-link clustering on day-centred vectors. A topic needs
   posts from at least three distinct people. A topic close to a story joins it only if the model
   agrees.
3. **Rank.** Each story gets a social feature: distinct people weighted by feed weight,
   log-scaled.
4. **Write.** Per lead, a one-sentence gist per network, a stance from a fixed set, and up to two
   quotes. Titles and summaries for the top topics. An opening summary paragraph.
5. **Check.** Quotes must be verbatim from a public, unwarned post. Sentences may state only
   numbers, networks, and titles that are in the digest. Reactions may be credited only to
   networks that actually reacted. Failing sentences are dropped; if more than half fail, a plain
   template replaces the summary. The build checks the summary again against the edition it
   actually renders.

Followers-only, sensitive, and content-warned posts count but are never quoted or linked. Only
validated model output is stored: rejected text and model error bodies become reason codes.

### Build

The build turns the day's candidates into an edition:

1. **Window:** the day's items, in the workspace's time zone, from active subscriptions, the
   workspace's own newsletters, and Reddit captures, plus the chosen Hacker News day.
2. **Group** the same story from several sources (§6).
3. **Score** each story (§5).
4. **Allocate** stories to a front page of leads and per-section "In brief" lines, within one word
   budget.
5. **Render** the edition HTML and store it with its **trace** and structured data (`edition.data`).
   Scheduled builds queue the edition's email; manual builds do not.

## 5. The edition, ranking, feedback, and interests

### The edition

- **One edition, newspaper-shaped.** An optional summary paragraph opens it. A front page of
  lead stories is chosen across all sections, then "In brief" lines are grouped by section:
  Hacker News, one section per feed folder, Newsletters, Reddit.
- **One word budget** for the whole edition (default 3,000 words), with per-section weights and
  order as settings. Leads reserve room for a brief in each remaining section; briefs fill the
  rest round-robin. A story with no summary can't lead.
- **A lead** has a narrative summary, a discussion summary with a few verified quotes, "Reactions"
  from people the reader follows (one block per network, a real `blockquote` per quote), and its
  feedback links: two quiet controls, with the theme votes behind "Tune themes (n)". A lead with
  only a summary is a short lead.
- **Style is a setting:** editorial prose by default, or bullet points.
- **"Among people you follow"** ends the leads: the day's top social topics that matched no story.
- Editions are plain, escaped HTML with only HTTP(S) links. They are readable in the web UI and
  published as Atom and JSON Feed at `/feeds/<token>/editions.{atom,json}`. The structured data
  stored with each edition lets the email renderer build its own HTML and plain text without
  depending on the web edition's markup.
- **The date is in words** ("Friday 18 December 2026"), taken from the edition's calendar day. The
  stored HTML has no day heading; the page's masthead, the list, and the feed title carry it
  (`edition/day.ts`). No ISO date is shown to a reader.
- **What is stored.** The edition's `html` is a semantic fragment (`<article class="story">`,
  `<aside>`, `<details>`) that begins with `<!--lf:edition:2-->`. It holds slots as HTML comments
  for the web page's own parts, "Why is this here?" messages and links, which the page fills in
  from the stored trace (`server/ui/editions.ts`). Feeds drop the slots. An edition stored before
  this keeps its old markup and is shown in one column with its day heading removed and its
  stories' notes in the "Why these stories?" index; nothing is re-rendered.
- **"Why is this here?"** is a note at the foot of each lead and, for every brief, an entry in an
  index at the end of the page. It gives the reasons in words, then "How it scored" as a ledger
  whose rows (base, coverage, interest, social) add up to the score, then who carried it and what
  people you follow said, then a nested "Technical trace" with the ids and raw numbers. A brief's "Why is this here?" link goes to its entry: with scripts the entry opens in place and scrolls into view; without them the link is `?why=<id>#why-<id>` and the page renders that entry open. For a signed-in reader, the ledger links to **Settings → Edition → How stories are scored** (`/settings/edition#scoring`); the public demo has no such link.

### Ranking

`apps/core/src/edition/score.ts` scores each story from features it can explain:

- **Base:** the story's percentile within its section (Hacker News by engagement, other sections
  by coverage then time), times the section's weight.
- **Coverage:** a boost for each additional distinct source that carried the story.
- **Preference:** similarity to stories and themes the reader liked, minus similarity to ones
  they marked "less". Each side counts only when its raw cosine clears an absolute floor
  (`scoring.min_similarity`) and stands out from the day's spread by a margin, so one like doesn't
  promote the best match in a cloud of noise.
- **Interests:** accepted interests act as weighted theme preferences, behind the same gate.
- **Social:** the signals step's feature, weighted by `scoring.social`.

Each of the five weights can be set under **Settings → Edition → How stories are scored**: the
scales are relative to each default (Off 0, Less half, Normal the default, More twice it, with no
Off for Base), and exact numbers live under the same fieldset's "Exact numbers (advanced)". Old
editions keep the weights they were built with in their trace, so their ledgers stay correct.

Ties break by canonical URL, then title, then id, so two builds of the same data give the same
edition. The trace records every feature and a sentence per reason, which "Why is this here?"
shows.

### "What was left out"

`/editions/:id/left-out` renders from the trace. Every considered story that wasn't shown is
listed with its reason: didn't fit, grouped with another story, not ready, or lowered by the
reader's feedback. It opens with a tally (the edition's colophon previews the same numbers),
then "Worth a look" (stories lowered by feedback or not ready, with what the story would have
scored without the feedback), then everything else by section, then muted social topics with
Unmute. Votes there count like votes in the edition and are tagged with their origin.

### Feedback

- **Votes:** Like and Less like this, per story, per theme, and per social topic, and **Mute this
  topic** for social topics.
- **Feedback links are signed** (HMAC-SHA256 under `LF_LINK_SECRET`) and expire after 60 days. New
  links use a compact binary payload (workspace, user, action, target, day, expiry) plus the HMAC,
  base64url-encoded, about 118 characters; the older base64url JSON tokens are still accepted.
- **GET never writes.** Opening a link only shows a confirmation button; the vote is a POST. Mail
  and chat link scanners that prefetch links can't vote.
- In the web UI, votes record in place with Undo. The same links opened from a feed reader, an
  email, or without JavaScript go through the confirmation page.
- Topics have stable ids (`edition_topic`), so votes and mutes keep working after a rebuild.
  Mutes hide topics; they never change ranking.

### Interests

Clicks are distilled into **interests**: plain-language lines with a direction (`more` or `less`)
and a weight. Interests are owned by the workspace and reviewed by the reader.

- Proposals are made only on request. Likes and lesses are clustered separately, with a minimum
  support.
- The model words each cluster from fenced, untrusted titles. Code accepts the wording only if its
  embedding lands closest to its own cluster and above a floor. Otherwise the proposal uses the
  cluster's most central title, flagged as unconfirmed.
- Weights come from code: support plus a recency half-life.
- Accepting is refused if the direction contradicts the clicks behind it. A rejection remembers
  its clicks, so the same proposal doesn't return.
- **Test before accepting** dry-runs a recent edition with and without the proposals, inside a
  read-only transaction.
- A click absorbed into an accepted interest stops counting on its own. Retiring the interest
  releases its clicks. Nothing is deleted.

## 6. Story grouping

The same news event from several sources appears once. `apps/core/src/edition/group.ts` is shared
by the signals step and the build. It tries tiers in order:

1. **Link:** the same canonical URL. These always group.
2. **Title:** distinctive-title overlap at or above `grouping.title_overlap`, with the same
   numbers and negations.
3. **Meaning:** day-centred embedding cosine at or above `grouping.meaning_threshold`.
4. **Judged:** in a band just below the threshold, and only for mutual nearest neighbours, one
   cached yes/no model question. At most `grouping.model_checks` per build. No answer, no match.

Rules:

- **Complete linkage:** two groups merge only when every pair across them matched, so A~B~C never
  joins an unrelated A and C.
- No joins between items published more than `grouping.max_hours` apart (72 by default), and
  never between two items from the same source.
- Deterministic: the same items, settings, and cached answers give the same groups.
- Model answers are cached per workspace (`story_pair_answer`), so a personal item never shares a
  cache row with another workspace.
- The defaults favour precision. A wrong merge hides a story; a missed merge only repeats one.

In the edition, a group is one story led by its best-scoring member. "Also covered by" links each
other source's own item, and "Widely covered · N sources" appears from three distinct sources.

## 7. The filter file

A reader's taste is portable. The filter file is JSON (`"format": "lightcone-forest-filter"`,
version 1).

- **Exported:** accepted interests, mutes as text, and the edition and social settings that mean
  the same on any install.
- **Never exported:** similarity thresholds (they depend on the embedding model), ids, per-feed
  weights, sources, unreviewed clicks, and secrets.
- **Private examples** (titles from newsletters, captures, social posts) leave only if the reader
  ticks a box.
- **Import** is strictly validated and previewed. Applying it does exactly what the preview
  showed. "Replace" retires the current interests instead of deleting them.
- Imported mutes become **text mutes**, matched against topic centroids with their own threshold.
- **Sources travel as OPML**, separately. OPML export writes subscribed shared feeds with their
  folders, leaves out personal feeds unless asked, and always leaves out URLs that carry
  credentials.

## 8. Tenancy and privacy

### Workspaces and roles

- Readers belong to a **workspace**. A self-hosted instance may have one workspace or several.
- The first account is the **instance admin**. Only the admin sets the model endpoints and the
  instance schedule. Readers can set their own workspace schedule if the admin enables it. More
  accounts are invited from the CLI, which prints a one-time link, so a password never passes
  through the shell. Self-serve signup defaults to closed; the instance admin can set it to
  `open` or `waitlist` once mail is set up (#19).
- `apps/core/src/instance/features.ts` resolves instance features from saved settings and environment
  overrides. They default to closed or off.
- **Quotas and plans.** With the `quotas` feature on, a workspace's work is capped by its plan
  (`quota_plan`, named by `workspace.plan`, `default` unless assigned). Limits cover active RSS
  feeds and new feeds per day (from `subscription.added_at`, counting shared and personal together);
  active connected social accounts (social list and hashtag feeds belong to an account, not to the
  RSS active-feed count); newsletter messages and captured items per day (a Reddit post counts
  once; its comments do not each count); model tokens per day; and manual edition builds per day
  (`pipeline_run.origin = 'manual'` with a `build` step; scheduled runs have origin `schedule` and
  do not count; runs from before the migration were backfilled as `schedule`). A day is the
  workspace's local day in its time zone, resetting at local midnight; unset limits are unlimited.
  Enforcement lives where the action happens: adding or resubscribing a feed and connecting an
  account under a per-workspace advisory lock, ingesting personal items, personal-item enrichment
  model calls, and requesting a manual build. The model-token limit blocks workspace-personal chat
  work: personal-item enrichment (article and discussion summaries, item embeddings), the signals
  step's model calls judging/summarising social posts, and interest-proposal wording; skipped
  signals calls are noted in the step message and skipped wording is a visible proposal flag.
  Counted but never blocked are ranking/theme query embeddings and story-grouping questions the
  build asks. Newsletters and captures over the daily limit are
  still stored, but marked in `quota_exclusion`; holds apply only for their local day and only while
  quotas are on, and enrich and edition windows leave active holds out while the build records them
  in the trace for "What was left out", titled and attributed only. Model token holds apply only to
  their edition day while the workspace's local day is still the one that created them. **Shared
  work is never charged to a workspace:** shared-item
  enrichments, shared theme caches, and shared pair answers are recorded with no workspace (or not
  checked), and anything with no workspace in `llm_usage` is ignored by the quota. Re-embedding is
  operator maintenance recorded with no workspace and never blocked by a workspace limit. The call guard estimates tokens from prompt length before each blocked personal call;
  endpoints that omit usage are recorded from prompt and response-length estimates with
  `llm_usage.estimated` (marked as estimated in Settings → Models usage), and because calls can
  overshoot and concurrent model work exists, a limit can be exceeded by about one call. Personal
  item summaries and discussions record their workspace in `llm_usage`, while shared-pair answers
  are recorded with no workspace, even with quotas off, so accounting stays right. Those metering
  changes, the no-workspace re-embedding attribution, and the regrouped OPML results page are
  deliberate differences that apply with quotas off as well. Usage is shown at Settings → Usage and near-limit notices on
  Today; plans are listed read-only at Settings → Instance; operators manage plans and assignments
  with `lf plans`.
- The core connects to Postgres as three roles:

| Role | Used by | Row-level security |
|---|---|---|
| `lf_owner` | migrations; owns the `lf` schema | forced on its tables, so data migrations lift it explicitly |
| `lf_app` | web and API request handlers | applies; no `BYPASSRLS` |
| `lf_system` | background jobs, shared-source writes, sign-in | `BYPASSRLS` |

### The demo workspace

One workspace per instance can be marked as the demo (`workspace.is_demo`, unique when true). It is
created by `lf demo init` with the first free slug (`demo`, `demo-2`, …; ordinary workspace
creation picks the next free slug too), and is subscribed to Hacker News and one shared starter
pack. It has a minimal non-login owner (`app_user` handle `demo`, owner membership) because
`pipeline_run` records a user and the scheduler needs a member to run as; database triggers make
the owner genuinely unable to sign in: `login_identity`, `user_session`, and `setup_token` for the
demo are refused, additional `app_user` or `membership` rows are refused, and `inviteUser` /
`admin.createUser` / `lf users invite` refuse with "That is the demo workspace. It has no
sign-in." The `is_demo` marker is immutable after creation.

- **Only shared sources, ever.** Triggers in the database refuse what a real account may have and
  the demo never should, for every role including `lf_system`: personal `source` rows, personal
  `item` rows, subscriptions to anything but a shared source, `source_credential`, `social_feed`,
  `newsletter_connection`, `forwarding_address`, `api_token` (devices and feed reader links), and
  reader content (`preference_event`, `interest`, `interest_proposal`, `interest_job`, `text_mute`).
  The refusals are data-layer constraints, not UI hiding.
- **The public pages.** The instance setting `demo.workspace_id` names the demo workspace and turns
  the public pages on; absent or blank is off (the default) and `/demo` is a 404. `/demo` shows the
  latest edition, `/demo/:day` any past edition and `/demo/:day/left-out` its "What was left out".
  They render before the session middleware: no session, no cookies, no CSRF, no tracking, and no
  POST (405). The edition page and design system are reused from §5; the additions are a slim demo
  bar with a `.btn` "Make your own edition" link (`/signup`, or `/waitlist`) repeated at the foot
  of the edition, the seven-day strip on every demo page, the previous-day link in a past day's
  dateline, and read-only feedback disclosures that explain what each control would do in a
  reader's own edition.
- **Caching and crawlers.** Each page is rendered once per process and cached in an LRU with a
  32 MiB byte cap and 200-page cap, keyed by the edition's workspace, id, `updated_at`, sign-up
  target, public base URL, and recent days. `?why=` never drives the cache: an id found in the
  cached page is patched open at send time, and junk values are ignored. The hot-path query reads
  only edition metadata (`id`, `workspace_id`, `period`, `updated_at`, the time zone, and the last
  seven days); HTML and trace load only on a miss. Responses carry `ETag`, `Last-Modified`, and a
  short public `Cache-Control`, answer matching revalidation with 304, and anonymous bursts never
  reach the model or the pipeline. The robots meta tag is emitted at send time from the effective
  `search_indexing` value (§8 and `docs/self-hosting.md`), so changing indexing or the first
  request after a cold start takes effect without waiting for a new edition; no new crawler switch
  is added. Under **Only the public demo edition**, only the demo's clean HTML pages are indexable
  and every other response stays `noindex`; each clean demo page carries a canonical link to its
  clean URL.
- **Exemptions.** The demo is built for readers, not as an account: billing maintenance skips it
  (it is never paused or deleted by the lapse path, and billing never blocks its runs); console
  comp and plan actions refuse it; quota limits never refuse its daily build or model calls; the
  operator console shows it as the demo and leaves it out of reader account counts and
  pending-consent counts; the signup cap and the unverified-account purge ignore it; plan
  workspace counts leave it out; account deletion never treats it as a sole workspace. Its sources
  are shared: on a warm instance a full daily run adds no model calls. On a cold day the demo pays
  the shared work for its sources: about one `article_summary` chat call per new pack article, one
  `discussion_summary` chat call for each Hacker News story whose discussion is summarised, plus
  batched embedding calls and the feed polls. Token use depends on article and discussion length
  and appears as shared usage attributed to no workspace on the console's usage page.

### Signup, verification, and the waitlist

A self-serve account is an email address and a password; no name, phone, or date of birth is
collected. Each new account gets its own personal workspace on the `default` quota plan. The
account can sign in at once, but no run step (fetch, enrich, signals, or build) is queued for it,
by schedule, by hand, or from the CLI, until `login_identity.email_verified_at` is set. Existing
accounts, first-run admins, and accounts made by the CLI are verified; self-serve rows start
unverified with `self_registered = true`. A used invitation or a completed password reset also
marks the address verified (and an invited signup sends no second verification mail). Signup
never grants admin: the first-run setup link or CLI creates the first admin, and signup and
waitlist pages refuse while no admin exists. Unverified accounts keep only the normal identity
fields (email, password hash, timestamps, and `last_verification_mail_at` for the resend cooldown)
and their personal workspace; housekeeping deletes self-serve accounts still unverified after
7 days, which removes the account and its sole workspace through the normal account-deletion
path. Verified accounts are unaffected.

A `waitlist_entry` is personal data, not an account: it stores only the lower-cased email
address, `removal_nonce` and `removal_token_hash` (so every mail can carry the same removal link
without storing the raw token), and the join, confirmation, and invitation dates. Only `lf_system`
can read it. Unconfirmed entries are deleted after 7 days; confirmed entries are deleted when the
invitation is used, after 12 months, when the removal link in a waitlist mail is used, when the
operator removes them, or when an account with the same address is deleted. A waitlist join keeps
its unconfirmed entry even when a mail cap suppresses the confirmation, so it can be resent. The console shows
waitlist emails and dates only, and the CLI `lf waitlist list|invite|remove` does the same; both
log operator actions without putting waitlist addresses in the action detail. The console's
**Invite by address** form and `lf waitlist invite --email E --add` confirm (or create) and invite
one address entered by the operator, skipping double opt-in for someone who wrote to ask; the
invitation link still works only for that address, and an existing account is refused.

One-time links (verification 24 hours, password reset 1 hour, waitlist confirmation and
invitation 7 days, plus the existing setup/reset links) live in `setup_token` with a hash only and
either a user or a waitlist entry. Their token is created when the mail send row is rendered from
its private nonce, never in a job payload, log, or error record. Mail-issued links never revoke
existing links (operator-issued CLI setup/reset links revoke older setup/reset links); using one
invalidates the unused links of the same kind for that account or waitlist entry. Password reset revokes every session and does not sign the reader in until they
submit the new password. With mail not configured, signup and the waitlist cannot be opened and
say why; the CLI one-time links still work.

Abuse limits use no third parties. Per client address (in memory, using `LF_TRUSTED_PROXIES`):
10 signups, waitlist joins, password reset requests, or signed-out verification resends per hour
each, overridable with `LF_SIGNUP_ADDRESS_HOURLY_LIMIT`, `LF_WAITLIST_ADDRESS_HOURLY_LIMIT`,
`LF_RESET_ADDRESS_HOURLY_LIMIT`, and `LF_RESEND_ADDRESS_HOURLY_LIMIT`. IPv6 addresses are keyed by
their /64 prefix; the map drops expired entries and then the oldest entry when full, never
refusing a new address for a full map. With `LF_TRUSTED_PROXIES` empty behind a proxy all clients
share one bucket, and startup logs a warning when the public URL is HTTPS and it is empty. Per
normalised email address the mail module stores and locks each kind to five messages an hour;
verification resends also have a 60-second per-account cooldown. The global signup cap defaults
to 100 self-serve accounts an hour, is settable under Settings → Instance or
`LF_SIGNUP_GLOBAL_HOURLY_LIMIT`, is checked under an advisory lock inside the creating
transaction, and is skipped for a valid invitation. Public reset, resend, and waitlist joins
enqueue a `signup_request` job for the address lookup and send, so the HTTP path does the same
work for known and unknown addresses; signup hashes before its lookup. The `signup_request` job
payload holds only a request id; its short-lived `signup_request` row holds the normalised email
address until the job finishes, and housekeeping deletes leftover rows and exhausted, failed,
or stale `signup_request` jobs within 24 hours (account deletion also removes rows for that address). A per-email mail limit
gives the same answer as an accepted public request, while a client-address limit says plainly
when to try again. A reset flood delays reset mails but never locks password sign-in. Per-kind
global mail-cap hits and signup-cap hits are stored as hourly `limit_hit` counters (no addresses)
and shown on the console overview for the last 24 hours.

**Terms and privacy consent.** The operator sets the current terms of use and privacy policy
versions (free text such as `2027-01-15`) and each document's URL under Settings → Instance →
Legal. Both versions and both URLs must be set; leave all four blank to turn consent off, which is
the default so self-hosted installs stay as they are. When configured, every path that creates or
claims an account asks for a required checkbox that names and links both documents: self-serve
signup, an invitation, the first-run setup page, and a setup link. The server checks acceptance
itself and records one `consent_record` row per document with the account, `terms` or `privacy`,
the published version and the acceptance time. Nothing else is stored: no IP address, no user
agent, and no document text. Older versions stay as history until the account is deleted; the rows
belong to the account (they are exported in `consent.json`) and are deleted with it.

When the operator changes a version, a signed-in reader who has not accepted the current versions
sees a full-page notice on their next page load with a link to each document, one **Accept and
continue** action, and quiet alternatives. Export, account deletion, sign-out, and the documents
themselves stay reachable without accepting. Accepting records the current versions and clears the
notice. Personal and device `POST /api/v1/ingest` requests are refused with `451 consent_required`
until acceptance; service tokens for shared sources are exempt, as are feeds, edition unsubscribe,
feedback links, inbound mail, the Stripe webhook, health, and metrics. Instance admins are exempt
from the block but see the notice as a banner and can accept from `/consent`.

### Operator console

The instance admin has a server-rendered console at `/admin`, linked from Settings. It is for the
hosted operator and works without JavaScript; the rest of the reader UI is unchanged.

- **What it can see:** account emails, creation and verification dates, plan names, suspension
  state, workspace billing state and dates with Stripe customer/subscription ids (never card data),
  the billing settings and free beta/trial end dates, workspace counts, last edition dates, last
  recorded sign-in dates (from existing session rows), usage against plan limits (the same numbers
  as Settings → Usage), recent run status, date, and allowlisted step names, instance health counts
  (waiting jobs by task and the oldest waiting job, runs by status in the last 24 hours, failing
  and paused feed counts, allowlisted model error codes, currently blocked hosts, disk free, and
  database size), feed and blocked hosts at the naming threshold below, waitlist entries with
  their email and dates, each account's accepted legal versions and dates, how many active
  non-admin readers have not accepted the current versions, and the operator action log.
- **What it can never see:** editions, items, titles, URLs of personal sources (or their hosts),
  votes, interests, mutes, newsletters, captures, or social handles. All console read queries live
  in one module, `apps/core/src/console/queries.ts`, so that can be checked in one place. A test
  seeds marker strings into every content table and renders every console page and CSV to prove no
  marker appears. The console runs on `lf_system` only after checking the signed-in account is an
  active instance admin; `lf_app` gains no bypass of row-level security.
- **Host naming and k-anonymity:** a feed host or blocked host is named only when at least 3
  workspaces follow a shared source on that host, or when the host was reached through Hacker News
  (public); every other shared host appears only as "N other hosts". A blocked host also needs
  refusal evidence from shared sources or Hacker News that crosses the threshold on its own: the
  limiter still counts personal-source evidence for politeness, but the console never names or
  counts a host known only from a personal feed, newsletter, or capture. Blocked hosts are
  process-local (#25).
- **Actions:** suspending and unsuspending reuse the sign-in identity's `disabled_at` state, the
  same mechanism as `lf users disable`. Suspending revokes sessions, refuses sign-in with a plain
  message, rejects API tokens, ingest, and signed feedback links, cancels queued or running runs for
  a workspace where the account is the only member, and makes the scheduler skip a workspace whose
  members are all suspended (a shared workspace still runs for its active members). A slot that
  elapses while suspended is recorded as paused rather than missed. The last active admin cannot
  be suspended, nothing is deleted, and unsuspending restores access. Plan assignment calls the
  same quotas code as `lf plans assign`; CSV export uses the accounts list columns, is a
  CSRF-protected form POST, prefixes spreadsheet formula characters, and records only that a search
  was used (not its text).
- **Action log:** every console action (suspend, unsuspend, plan assignment, CSV export, waitlist
  invitation and removal, comp and uncomp of a workspace) inserts into `admin_action` with actor and target user links
  (`on delete set null`), action, optional note, detail, and time. Waitlist details hold counts,
  not email addresses. The account inventory classifies it as anonymised on deletion, as
  `instance_setting_change` is; account deletion also clears the free-text note of every action
  that targeted the deleted account. The CLI has matching
  `lf accounts list|show|suspend|unsuspend` commands that write the same log with source `cli`.

### Row-level security

Request handlers get only one database handle: `withUserScope`, a transaction on `lf_app` with
the user and workspace set as transaction-local settings. The policies read those settings.

The visibility rule, in one place:

> A workspace can read an item if it owns the item, or the item's source is shared and the
> workspace subscribes to it.

- Almost every table has `FORCE ROW LEVEL SECURITY`.
- Code that must write shared rows from a UI action (adding a feed, OPML import, fetch-now,
  device tokens) first authorizes under `withUserScope`, then uses only ids from the authorized
  rows. It lives behind one boundary, `apps/core/src/server/ui/system-actions.ts`.
- **Models receive pre-scoped data, never ids to look up.** A model can't name an item and get it
  back.
- Caches built from text are scoped by visibility. Only shared-source items write the shared
  theme-embedding cache. Interest text uses a per-workspace cache.

### Shared versus personal sources

- A shared source is fetched, stored, and enriched once for every subscriber.
- A personal source is stored with its owning workspace and visible only there.
- The core decides the scope when a source is added. A reader can force a feed to be personal.

### Account data, export, and deletion

`apps/core/src/account/inventory.ts` classifies every table in the `lf` schema: how it links to a user
or workspace, what account export does with it, and what deletion does with it. A test lists every
table in a migrated database and fails when one is missing. Adding a table means making that decision
first.

- **Export** includes the reader's workspace data: filter file with private examples, OPML of every
  subscription (personal ones too, with credentials removed), editions as HTML and JSON, votes with
  enough item data to match or recreate them, interests and their history, captured items,
  newsletters, configured social feeds, settings, schedules, billing state, usage, and the reader's
  own consent records (`consent.json`). It never includes credentials,
  password hashes, token hashes, session data, card data, or another workspace's rows. The format is versioned in
  [`docs/export-format.md`](docs/export-format.md).
- **Deletion is the exception to retiring data.** Most of the app soft-deletes or retires (interests,
  undoable votes, soft-unsubscribed feeds). Account deletion really removes the account, and each
  workspace where the reader is the only member with all its personal data. Shared items, their
  enrichments, and shared caches stay because they belong to no one; a workspace's forwarding address
  and its recent messages go with the workspace; `llm_usage` keeps its counts with
  `workspace_id` cleared. In a shared workspace the workspace stays for the other members, the
  reader's votes and credentials go, consent records go with the account, and history that named
  them is anonymised (`on delete set null`). It all happens in one transaction, and the last
  instance admin cannot delete their account.

### Secrets

- **Stored encrypted:** the mailbox password, the Bluesky app password, the Mastodon token, and
  model API keys. AES-256-GCM with a random nonce; the additional authenticated data binds each
  secret to its workspace, purpose, and row. The key is `LF_SECRETS_KEY`, which lives only in the
  environment. Only `lf_system` can read the table. A saved secret is never shown again.
- **Stored hashed:** passwords (scrypt, in a self-describing format so the parameters can rise),
  and sessions, device tokens, feed tokens, and setup links (SHA-256 of a random token, shown
  once).
- **Only in the environment:** the database role passwords, the link secret, the secrets key, and
  the Stripe secret key, webhook signing secret, and price ids.
- Errors are stored as codes or plain words, never as exception text or response bodies. Model
  failures use `model-error`, `model-timeout`, `model-invalid-json`, `model-not-set`, `model-no-vector`,
  `model-bad-vectors`, `model-truncated`, or `model-http-<status>`;
  fetch failures use fixed plain reasons.

### Billing

Billing (#34) is part of the same core and is **off unless configured**: the hosted `billing`
feature is on and both `LF_STRIPE_SECRET_KEY` and `LF_STRIPE_WEBHOOK_SECRET` are set in the
environment. Price ids (`LF_STRIPE_PRICE_MONTHLY`, `LF_STRIPE_PRICE_YEARLY`) also come only from
the environment, as does the optional API base URL (`LF_STRIPE_API_BASE`, default Stripe's public
HTTPS API; HTTPS only except a loopback test server). Keys are never stored in the database,
logged, put in job payloads or error records, or shown back. When billing is off the Billing page,
navigation link, notices, console billing controls, and webhook all disappear and the core never
calls Stripe. Self-hosted installs never see it.

The app calls Stripe's REST API directly with `fetch`, form-encoded bodies, an idempotency key on
every POST, and a timeout covering both the headers and reading the response body, with no SDK
dependency. Every request sends a pinned `Stripe-Version: 2025-03-31.basil` header, and the app
parses that version's shapes: subscription period ends come from `items.data[].current_period_end`
and invoice subscription links from `parent.subscription_details.subscription`, with fallbacks for
older payloads. The webhook endpoint must use the same API version in the Stripe dashboard.
Customer creation is serialised per workspace with an advisory lock and uses a deterministic key
`lf-customer-<workspaceId>-<creation counter>` (bounded by the timeout, so a failed commit retries
with the same key and reuses the customer instead of orphaning one). **What is sent to Stripe:** the account's email address and the workspace id as metadata
when the workspace's customer is created (once per workspace and reused), the price id and Checkout
or Portal return URLs, and the subscription id when fetching current state. Checkout is
subscription mode with automatic tax on and `billing_address_collection=auto`, so Stripe Tax
collects a billing address only where tax rules require one; the app sends no names or postal
addresses, and no card data ever touches the app. **What is stored in the database:**
`workspace_billing` has one row per workspace with billing state: the Stripe customer id,
subscription id, subscription status, current period end, cancel-at-period-end flag, subscription
created and ended times, `sync_seq` (reservations), `applied_seq` (last applied snapshot),
`customer_creation_seq`, the lapse dates (lapse start, grace end, grace-notice date, paused date,
deletion warning, and deletion due), a trial end date, and a comp date. Nothing else from Stripe, no card data, and no addresses. `stripe_event` stores only each
processed Stripe webhook event id and the received time, so replays are no-ops. Session and
account data stay in the existing tables.

The Billing page lives under Account (`/settings/billing`) in its own file. It shows the plan, the
status in words and a badge, the next renewal or end date, the plain lapsed or free-period notice,
and one primary action: Checkout to subscribe or the Customer Portal to change a card or cancel.
Checkout success and cancel return with a plain message only; the page never trusts the redirect
for state and waits for the webhook. The Customer Portal handles cards and cancellation on Stripe's
pages. One subscription per workspace; an active subscription maps the workspace to the operator's
paid quota plan (`billing.paid_plan`, default `hosted`). A comp, free beta, or trial counts as
subscribed. The operator settings for the paid plan, grace (14 days), paused (60 days), deletion
warning (7 days), a free-beta end date, and trial days for new workspaces are stored in
`instance_setting` and shown in the console and Settings → Instance; comp/uncomp is a logged
console action. The first moment billing is enabled is recorded as `instance_setting`
`billing.started_at`. A workspace with no billing state gets the fallback (instance admin
workspaces comped automatically with a logged `billing_comp`, source `cli`, note `automatic:
instance admin`; others start the trial, or use the free beta if set, or start grace if neither is
configured) when billing is first enabled, per workspace when its billing is read via
`loadWorkspaceBilling`, and in the hourly maintenance sweep. Once started, normal run checks do not
take the instance-wide lock or sweep every workspace. New workspaces created while billing is on
with no trial or free beta have a marker row and stay not subscribed. On the Billing page an
active subscription says **Renews on** or **Ends on** according to its cancel-at-period-end flag;
the success redirect only says thanks and waits for the webhook.

**Webhooks** are the source of truth at `POST /api/v1/stripe/webhook` (POST only, no session or
CSRF, 256 KB body limit). The `Stripe-Signature` header is checked against the raw body: HMAC-SHA256
of `t.payload`, a five-minute tolerance, constant-time comparison, every `v1` value tried. Each
event id is stored once; a replay returns 200 without fetching or changing anything. For
subscription events and subscription-linked invoices the current subscription is fetched from
Stripe instead of trusting the event copy. Each sync reserves a per-workspace `sync_seq` under the
workspace advisory lock, fetches outside any database transaction (bounded by the HTTP timeout),
and writes only if `syncSeq > applied_seq`, setting `applied_seq = syncSeq` on an accepted write. A
reservation that is ignored (older subscription or 404) or fails never advances `applied_seq`, so it
cannot block an older in-flight valid sync. A fetched subscription is accepted as current only if
it is the stored current subscription or a newer replacement created after the stored one ended.
The event id is inserted with `on conflict do nothing` after the sync has applied, been superseded
(`applied_seq` already at or above its sequence), or been ignored for a definite reason; an
event-id conflict at write time never skips the apply, the early seen check handles ordinary
replays, and a fetch failure stores nothing and returns 500 so Stripe retries. Out-of-order events
therefore cannot move state backwards and concurrent duplicate deliveries still apply once. One
edge case remains: the guard orders by reservation, not by Stripe's snapshot time. If Stripe serves
a later reservation an older state than an earlier reservation (swapped serving), that older
snapshot stays applied and the later reservation is recorded as superseded; it heals when the
change's own handled webhook arrives, reserves after both, and fetches the post-change state,
because every subscription state change emits a handled event. Handled events are `checkout.session.completed`, `customer.subscription.created`, `.updated`,
`.deleted`, `invoice.paid` and `invoice.payment_failed`; others are ignored with 200. Active or
trialing subscriptions clear the lapse dates and set the paid plan. `incomplete` and
`incomplete_expired` count as not subscribed and do not start grace unless the workspace was
previously active or had a lapse; other inactive statuses start grace if it has not started,
keeping the first lapse dates. Late events for a comped workspace's old subscription are recorded
but never overwrite its state.

**Lapse steps** run from the hourly maintenance job, idempotently and safely if late: grace
(editions still made) sends the grace mail; paused stops new manual and scheduled runs but readers
can still sign in, read old editions, and export, and stops the trial/grace plan mapping; the
deletion warning is sent the configured days before deletion; deletion goes through #28's
`deleteAccount` code path with its deletion ledger record. Each step queues one mail for every
active, verified member through the mail module (`billing-grace`, `billing-paused`,
`billing-deletion-warning`) and shows a plain notice on Today and Billing. Grace mail has payment
wording for a payment lapse and free-period wording for a trial, free beta, or no-billing-state
fallback. The three lapse kinds are critical notices exempt from the global per-kind mail cap (the
per-recipient limit stays). The notified marker is written in the same transaction that queues the
mail, so a failed queue is retried next run and deletion never happens without the deletion-warning
step having been recorded. A workspace with no verified, unsuspended recipient records one operator
`error_event` (`billing-mail-no-recipient`) and still advances its steps instead of failing every
hour; non-mail maintenance errors are counted separately from mail failures. “Queued” means written
to the mail queue, not delivered: a later SMTP failure does not stop deletion. A very late run skips
the grace mail. Paying recovers to active immediately on the next webhook. A free beta or trial
expires into the same grace steps. A run already queued or running when a workspace pauses keeps
going, and ingest and inbound mail stay open while paused, so a paused workspace can keep filling
storage for up to 60 days. Any workspace member can open the Customer Portal and cancel.

**Deletion and retention:** a workspace's billing row is deleted with the workspace. Account or
workspace deletion never waits on Stripe: the deletion transaction enqueues a `billing_cleanup`
job carrying only the workspace, customer, and subscription ids; for a deletion the job cancels the
subscription with Stripe (asking Stripe to invoice any final unbilled amount now) and then deletes
the customer, and for a comp it schedules cancellation at period end and keeps the customer,
retrying with fixed error codes if Stripe is unreachable or not configured (not configured is
reported rather than silently succeeding). Deletion re-checks inside its own transaction with the
billing row locked `FOR UPDATE`, still past the deadline, and makes read-only Stripe checks: the
stored subscription fetch and a list of the customer's subscriptions so a newer active subscription
whose webhook never got linked still rescues the workspace. An active or trialing subscription syncs
and aborts the deletion, and an unreachable Stripe postpones deletion to the next run. That lock is
held across those read-only Stripe calls (up to two 10 s request timeouts, about 20 s total), so
webhooks for the workspace wait boundedly; acceptable at this volume. Comping never deletes the Stripe customer and keeps its id on the row:
the comp cleanup job schedules cancellation at period end, removing the comp and subscribing again
reuses the customer, and later deletion of the comped workspace queues the deletion cleanup using
that retained id. Stripe keeps its invoice and tax records according to Stripe's own retention
policies; the app stores none of them. Account export includes `billing.json` (state, plan, dates,
cancel-at-period-end flag, and Stripe ids; never card data). `stripe_event` ids are purged after 30
days; lapse mail records follow the mail retention of 30 days and are removed with the account.
The console shows the failed cleanup job count for the last 24 hours.

### Mail

Outbound email goes through one small module (`apps/core/src/mail/`) over nodemailer's SMTP
transport only. Settings → Instance sets the SMTP host, port, security, optional username and
password, from address and name, and optional reply-to; each can be overridden by `LF_SMTP_*`.
The saved password is encrypted like the other secrets and never shown back. "None" security is
allowed only for a loopback host, certificates are verified, and a self-signed certificate is
allowed only for a loopback relay with an explicit setting.

Mail is queued as a `mail_send` job and never blocks a request. The job payload holds only the kind
and ids. Job handlers render plain-text and simple inline-styled HTML parts in code, create any
one-time-link token once per send row at send time and store only its hash, and add a Message-ID on
the sender's domain, a Date, and `Auto-Submitted: auto-generated` (with per-kind headers possible).
There are no tracking pixels, click tracking, or link rewriting. Recipients are checked against a
strict single-mailbox addr-spec before queueing, and nodemailer gets an explicit one-recipient
envelope. The text of a message passes through the outbound mail provider, which is a
sub-processor (listed in the privacy policy).

Before sending, a row is committed as `sending`; a job that finds a row that is not `queued` never
sends it again. Temporary SMTP failures before DATA (4xx, connection errors, timeouts) retry with
graphile-worker's backoff up to eight attempts (about 29 minutes); 5xx replies stop at once. A
failure after DATA with no final reply is recorded as `unknown` and not retried, so duplicate mail
is avoided. A successful send writes its `sent` record in its own bounded retry and does not throw
back into the queue. A crash mid-send is cleared when the core restarts (graphile-worker's stale
locks are force-unlocked; graphile's own four-hour lock timeout is unchanged), and hourly
maintenance turns `sending` rows older than 15 minutes into `unknown` without sending, so an
interrupted attempt is never sent twice. One-time tokens use a private random nonce per send row
and a derived subkey; the Message-ID uses a separate random value, so nothing in mail headers
reveals token input. Messages of one kind to one address are limited to five an hour, with a global
hourly cap per kind (default 100, operator-settable). Kinds cover test messages, the CLI one-time
link, verification, password reset, "you already have an account", waitlist confirmation,
waitlist invitation, waitlist removal confirmation, edition mail, and the three billing lapse
notices (grace, paused, deletion warning); waitlist mails carry the entry's removal link and
billing notices link to Billing and export.

**Edition mail.** Each account can opt in to getting scheduled editions by email (off by default);
the flag and any permanent SMTP rejection code are columns on `login_identity`, kept while the
account exists and removed with it. The account needs a verified address, mail configured, and the
instance feature `edition_mail` on (default on whenever mail is configured). A scheduled build that
produces a non-empty edition queues one `edition` send per opted-in account when it completes;
manual builds and empty editions are not sent. Edition mail has its own hourly cap across all
addresses (default 1000, operator-settable) besides the per-address limit; readers over the cap are
deferred to later hourly windows until sent or until the edition is older than the retry window
(default 12 hours, settable), when the skipped send is recorded as failed with error code
`edition-mail-expired` and an error event. Only a permanent 5xx answer to `RCPT TO` turns edition
mail off for that account (Settings → Edition settings then shows why, with a way to turn it back
on); authentication failures, MAIL FROM refusals, and DATA rejections fail the send, record an
operator-visible error event, and leave the setting on. Temporary failures retry as other mail.
`mail_send.edition_id` records which edition a send was for, cascades with its edition, and has a
unique index on (account, edition) so a retried build or a re-run job cannot send twice; these
records and the recipient address are kept 30 days and deleted with the account. Each message has
inline-styled HTML (Broadsheet look, system serif stack, no web fonts or images) and plain text
rendered from `edition.data` (kept as long as its edition row), with a formatted dateline, a
web-edition link, feedback links re-signed for the recipient's own account (GET shows confirmation,
POST votes), and a footer with unsubscribe and setting links. Theme votes are left out of mail with
a pointer to the web edition. The encoded HTML part on the wire (quoted-printable or base64) is kept
at or under 90 KB on the demo data's largest edition; larger editions trim In brief per section and
say how many more items are on the web, and if leads alone are still over budget they drop
discussion and reactions from the lowest-ranked leads first while keeping every lead's headline,
summary, links, and feedback.
Edition mail carries `List-Id`, `List-Unsubscribe` (an HTTPS URL), and
`List-Unsubscribe-Post: List-Unsubscribe=One-Click`; the mail provider must DKIM-sign those two
unsubscribe headers for one-click unsubscribe at Gmail and Yahoo. The unsubscribe URL uses a token
signed under a labelled subkey of `LF_LINK_SECRET` for (account, `edition-mail`), valid while the
account exists; POST turns the setting off without sign-in and GET only shows a button without
printing the address. There are no pixels, images, remote CSS/fonts, redirects, link rewriting, or
per-recipient third-party URL parameters, and nothing is logged about opens or clicks.

`mail_send` records each send as the recipient address, kind, status, attempts, timestamps, and a
sanitised error code, never the subject, body, links, or tokens. Only `lf_system` can read it.
Account deletion deletes that account's records (by user or recipient address), and housekeeping
purges rows older than 30 days. Settings → Instance shows recent counts by kind and status, never
addresses.

### Newsletter forwarding

Forwarding is off unless the instance sets `LF_INBOUND_DOMAIN` and `LF_INBOUND_TOKEN`. With either
missing there is no section on the page and the two inbound endpoints answer 404.

- **The address.** A workspace has at most one row in `forwarding_address`: a random local part of
  20 characters from 31 (digits 2-9 and lowercase letters without `i`, `l`, `o`), about 99 bits,
  on the inbound domain. Nothing about the workspace can be derived from it. Rotating deletes the row
  and makes a new one, so the old address stops at once; turning it off deletes the row. The row
  points at the workspace's personal `imap`/`email`/`newsletters` source, the same source an IMAP
  connection uses, so editions, "What was left out", quotas (#26), and export (#27) work unchanged and
  a message that arrives both ways is one item (same Message-ID hash).
- **Two endpoints, one secret.** The bridge sends `LF_INBOUND_TOKEN`, an instance-level secret in the
  environment. It is not an `api_token` row and belongs to no user or workspace; it is compared as a
  digest in constant time and opens only `POST /api/v1/inbound/recipient` (is this address active?)
  and `POST /api/v1/inbound/message` (a parsed message and its recipients). No workspace token opens
  them, and it opens nothing else. The core resolves each recipient to a workspace itself and writes
  as that workspace under the usual row-level security. A message that reaches no active address
  stores nothing. The bridge keeps no "yes", so the next RCPT after a rotation is refused, and a message
  already in flight is delivered in one transaction on one connection (lf_app, scoped to the workspace),
  which takes the shared advisory lock on the address (a rotation or turning off takes it exclusively until
  it commits), re-reads the address under row-level security, ingests the item, and records the message. The
  cross-workspace lookup by local part is only a pre-check. A rotation therefore waits for the delivery or
  finishes first and delivers nothing, and a connection that dies mid-delivery aborts the ingest instead of
  leaving it committed. `lf_app` may insert a `forwarding_message` row only for its own workspace and that
  workspace's own address (and cannot update or delete one). The bridge takes one recipient per SMTP transaction, so a final `250`
  speaks for exactly that address.
- **Confirmations.** Mail services send a confirmation message to a new forwarding address.
  `forwarding_message` keeps the last 10 messages received at an address for 7 days: sender, subject,
  and time for every message and, for a message that looks like a confirmation, its plain text (cut
  to 4000 characters). A message looks like one only when its sender is at a known mail service and its
  subject is about forwarding and confirming. Such a message is shown on the reader's Email newsletters
  page and is not ingested as a newsletter. Text is shown as plain text and nothing in it becomes a
  link; the core fetches nothing. Rows are read by their own workspace under row-level security
  (`lf_app` can select them and insert its own workspace's, nothing more), go with the address when it is rotated or turned off and with the
  workspace, and are purged hourly after 7 days (reads ignore older rows at once).
- **What the core stores for a forwarded newsletter** is what it stores for an IMAP one: the item
  (text, title, sender, time, link to the web version if the message names one). The HTML is read to
  split link digests and is never stored, and no link or image is fetched.

### Logs, metrics, and operational records

- **Logs** are for operators: start-up and migrations, warnings, scheduled run outcomes, and job
  runner lease warnings. They carry fixed messages and ids, never item content, titles, URLs of
  personal sources, newsletter or capture text, email addresses, tokens, cookies, passwords, API
  keys, workspace names, or model prompts and responses. Errors are stored and logged as sanitised
  codes (#44), never as exception text. The one-time setup link is printed to the log on first
  start by design; it works once and expires within 24 hours.
- **IP addresses.** The core reads the connecting socket's address only to rate-limit actions in
  memory: `AddressLimiter` keeps at most 10 requests a minute per address for sign-in, setup,
  password change, feed discovery/fetch, social and newsletter actions, and hourly limits for
  signup, waitlist joins, and password reset requests; entries drop when their window ends or the
  process restarts. Forwarded headers are ignored unless the
  socket peer is in `LF_TRUSTED_PROXIES` (a comma-separated list of CIDRs, empty by default); then
  the rightmost untrusted `X-Forwarded-For` hop is used, still only in memory. The inbound SMTP
  bridge likewise uses the client's address only to count connections in memory, and logs none. Sessions, sign-in
  backoff (kept per account, not per address), ingest, feedback, error records, and logs store no IP
  address, and no table does. Because none is stored, there is no IP record to purge; anything
  added later must keep addresses no longer than 14 days with a scheduled purge. The hosted stack
  filters Caddy's default logger (request address, URI, and headers removed; IPv4 and unambiguous
  IPv6 literals, including IPv4-mapped forms, masked in `msg` and `error` with a regexp filter as
  far as a filter can) and enables no access log; validate the Caddyfile in staging. Docker's
  `local` log driver caps each service's logs by size (10 MB × 5), not by age.
- **Health.** `GET /healthz` is liveness and only answers `ok`. `GET /readyz` checks the database
  with a short statement timeout and, on an instance that should run jobs (`LF_JOBS` not `off`),
  that a core holds the job runner lease; it returns `{ok:true}` or `{ok:false, reason}` with
  `database` or `job-runner`.
- **Metrics.** `GET /metrics` is Prometheus text format, off unless `LF_METRICS=on`. When on, it
  answers from loopback only without `X-Forwarded-For`, `Forwarded`, or `X-Real-IP` headers and
  with no HTTPS `LF_PUBLIC_BASE_URL`; otherwise it requires `LF_METRICS_TOKEN` as a bearer token. It
  exposes counts and ages only: waiting jobs by task and oldest wait measured from `run_at`, runs
  finished in 24 hours by status, editions due but not built (excluding paused/suspended schedules),
  model requests and errors by kind and sanitised code, feed polls and failures, database size,
  disk free, and total. Never content or workspace names. Disk is measured on `/` in the core.
- **Error records.** `error_event` (instance data, `lf_system` only) stores unexpected errors:
  uncaught exceptions, unhandled rejections, failed jobs, 500 responses, and failed model calls.
  Rows are grouped per minute by place (route pattern or task name), sanitised code, and stack hash
  with a count and last-seen time; the stack keeps only strict trailing frames after cutting the
  exact `name: message` header by length, so message text and reader data are never stored. Rows
  are kept for 14 days and purged by hourly housekeeping in the core. The operator console shows
  the last 24 hours grouped by code, and `lf errors` prints the same grouping as JSON. The 500
  handlers record in the background; a crash exits within 3 seconds even if recording hangs.
- **Checks.** `lf check` exits non-zero with one plain line per problem when the queue is stuck
  (oldest `run_at`), too many runs failed in the last hour, the model error rate is too high, disk
  is low, the newest backup is too old or missing, or a `deletion-ledger-write-failed` error was
  recorded in the last 7 days. Rate checks need `LF_CHECK_MIN_SAMPLE` (default 5);
  `LF_CHECK_BACKUP_MAX_AGE_HOURS=0` or `off` disables the backup check. Thresholds come from
  `LF_CHECK_*` and `LF_BACKUP_STAMP_FILE`; see `.env.example`.
- **Deletion ledger.** Opt-in: off unless `LF_DELETION_LEDGER_FILE` is set (the hosted env example
  sets it in the state volume; self-hosters leave it unset). On deletion the core appends only a
  UTC time and account id (no email or other data) under an exclusive `.lock` file; if that write
  fails the deletion still succeeds and `error_event` records `deletion-ledger-write-failed`. A
  restore re-applies entries newer than the backup with `lf account reapply-deletions` (requiring
  a ledger unless `--no-ledger` is explicit, merging an off-site ledger copy with the live one
  under the lock rather than overwriting), so deleted accounts stay deleted even if the backup
  contains them; entries older than 35 days are pruned, and a last-admin deletion that cannot be
  re-applied is a printed warning. Backups copy the ledger encrypted off-site.
- **Hosted backups.** The hosted deploy kit (`deploy/hosted/`, see `docs/operations.md`) streams
  `pg_dump` into GPG public-key encryption using a key fingerprint, writes timestamped daily
  backups and one weekly backup per ISO week (the newest), and keeps 14 daily and 4 weekly backups;
  the encrypted deletion ledger is copied alongside and kept 35 days. A deleted account survives in backups for at most 28 days, provided
  the backup job and the off-site prune timer keep succeeding; `lf check` alerts after 26 hours
  without a good backup. The backup stamp is what `lf check` reads.

### The network

- The core binds to loopback unless `LF_ALLOW_NON_LOOPBACK=1`. It then warns, and it refuses a
  plain-HTTP public base URL and development secrets.
- The web UI is server-rendered with a strict Content Security Policy (`script-src 'self'`, no
  inline scripts, nothing from other sites), because it displays hostile feed text.
- Forms carry a CSRF token and must pass an origin check. Sign-in is rate-limited, and wrong
  passwords back off per account.

See [SECURITY.md](SECURITY.md) for the threat model.

## 9. Data model

The schema lives in `apps/core/src/db/migrations/`. At a high level:

- **Tenancy:** `workspace` (with `is_demo` for the one public demo workspace), `app_user`, `membership`, `login_identity` (with verification state and
  the edition-mail opt-in flag), `user_session`, `setup_token` (user or waitlist one-time links),
  `waitlist_entry` (email, removal token hash/nonce, and dates; only `lf_system` reads it),
  `consent_record` (user, document, version, accepted at; only `lf_system` reads it), `api_token`.
- **Sources:** `source` (kind, platform, key, scope, owner if personal, config including feed
  health), `subscription` (workspace ↔ source, folder, ended), `source_credential` (encrypted),
  `social_feed`, `newsletter_connection`.
- **Items:** `item` (one row per post, article, comment, or newsletter entry; dedupe key
  `(source, source_item_id)`; thread root and parent), `item_appearance` (each time a social post
  was seen, in which feed), `listing` and `listing_entry` (ordered lists such as one day's HN
  front page).
- **Derived data:** `enrichment` (item, kind, input hash, model, prompt version, output),
  `theme_embedding`, `workspace_theme_embedding`, `story_pair_answer`, `story_pair_answer_shared`
  (pairs of shared items), `social_digest`, `edition_topic`.
- **Editions:** `edition` (workspace, day, HTML, trace, structured data for email; the data lives
  as long as the edition row and goes with the workspace).
- **The reader's taste:** `preference_event` (votes, with origin and undo), `interest`,
  `interest_proposal`, `text_mute`.
- **Settings:** `workspace_setting`, `setting_change` (history), `instance_setting` (models,
  features, and the demo workspace name), `edition_schedule`.
- **Running:** `pipeline_run` (with `origin`: manual or schedule), `pipeline_step`, `hn_fetch_claim`,
  `work_claim` (shared-work leases), `embedding_job`, `interest_job`, and graphile-worker's own
  schema.
- **Metering and quotas:** `llm_usage` (workspace or shared/null, feature, model, tokens, cost),
  `quota_plan` (named limits), `quota_exclusion` (personal items held over a daily limit).
- **Mail:** `mail_send` (recipient, kind, status, attempts, timestamps, sanitised error code, and
  for edition mail the edition id; no content; kept 30 days), `limit_hit` (hourly cap-hit counters
  by kind, no addresses, kept 30 days).
- **Billing:** `workspace_billing` (Stripe customer id, subscription id, status, current period
  end, cancel-at-period-end flag, subscription created/ended times, `sync_seq`, `applied_seq`,
  `customer_creation_seq`, lapse dates, trial end, and comp date; deleted with the workspace),
  `stripe_event` (processed Stripe webhook event id and received time; kept 30 days). No card data,
  addresses, or Stripe secrets are stored.
- **Forwarding:** `forwarding_address` (one random address per workspace, with its newsletter
  source) and `forwarding_message` (the last 10 messages at an address, 7 days: sender, subject,
  time, and the text of a forwarding confirmation).

Vector caches are keyed by the embedding model, and query caches by the query template too.
Changing the embedding model never mixes vectors from two models.

## 10. Clients

### Tokens

Each client gets its own token, tied to one user. Tokens are scoped:

- `ingest`: append items to that user's personal sources. **It can't read anything.** A leaked
  extension token can add junk but can't expose the ledger.
- `feed`: read the workspace's editions as a feed.
- `read` and `admin` are reserved.

The inbound SMTP bridge's token is not one of these. It is one instance-level secret in the
environment (`LF_INBOUND_TOKEN`), never a stored row, and opens only the two inbound endpoints (§8).

Tokens are created and revoked in the web UI (**Account → Devices**, and the feed-reader page)
and stored hashed.

### The Firefox extension

`apps/browser-extension/` is plain JavaScript with no build step.

- It captures Reddit while the reader browses signed in: the home feed, subreddit listings, and
  post pages on `www.reddit.com` and `old.reddit.com`, in Reddit's current design or old Reddit.
- It reads only what is on screen. It never scrolls, clicks, or fetches anything from Reddit.
- Each post sends its title, text, subreddit, permalink, outbound link, time, score, and comment
  count, plus the visible comments on a post page. It never sends usernames.
- It skips NSFW, promoted, spoiler, crossposted, and quarantined posts, and blocklisted subreddits.
- **Pairing:** the reader pastes the server URL and a token from Account → Devices. The extension
  requests host permission for that one origin at runtime.
- Captures queue in extension storage and sync in batches, retrying until the server is
  reachable. The server validates every item again.

### The IMAP bridge

`bridges/imap/bridge.py` reads one folder over TLS and pushes each message to the ingest API. It
uses only the Python standard library. The core normally runs it as part of a run (§3). It can
also run on its own with an ingest token.

### The inbound SMTP bridge

`bridges/inbound/bridge.py` is a receive-only SMTP server for forwarding addresses (§8). It uses only
the Python standard library (`asyncio` streams and `ssl`) and runs as its own process: in the hosted
stack, a container of the same image with Caddy's certificate for the MX host.

- It holds no mailbox, no database access, and no per-workspace token. At RCPT time it asks the core
  whether the address is active (only a "no" is remembered, for 10 s); only addresses on the
  inbound domain that the core says are active are accepted, and everything else gets `550`. It never
  relays, and offers no AUTH, VRFY, or EXPN. STARTTLS is offered when a certificate and key are
  configured, and the certificate is re-read when its files change.
- It takes one recipient per transaction (a second gets `452`, and the sender retries it in a new
  transaction), so a final `250` always covers its only recipient.
- It caps message size (10 MB, advertised with `SIZE`), line length, concurrent connections and
  connections per client address, a byte budget over all messages in flight (32 MB), a separate budget for how much is parsed at once (two
  messages, 10 MB of raw text), and MIME limits (200 parts, depth 8, 500 header lines, and 100 KB per header
  block) checked before the email parser runs. A message is one
  bounded buffer, not a list of lines. Every phase has a timeout, and the whole message has one absolute
  deadline that no read can extend. Bytes dropped inside an over-long line count toward the size cutoff.
- DATA follows RFC 5321: dot-unstuffing, and only CRLF ends a line, so a bare LF or CR refuses the
  message and a smuggled `\n.\n` cannot end it early. A NUL byte refuses it for good (PostgreSQL cannot
  store one; the ingest schema refuses it too).
- STARTTLS fails closed: any byte already buffered anywhere (the bridge's own buffer or the stream
  reader) between the command and the handshake closes the connection.
- It parses each message with the code the IMAP bridge uses (`bridges/lfmail.py`) and posts the item
  with its recipients. A core that is unreachable or unwell gives `4xx`, so the sender retries; a message
  the core refuses gives `5xx`.
- It logs one JSON line per connection with reply codes only, never an address, subject, content, or
  client address.

### The Hacker News bridge

`bridges/hn` holds the front-page and story fetchers. The core calls them in-process during a run.
They also run as a standalone program that pushes through the ingest API with a service token.

## 11. Stack

- **Core:** TypeScript on Node.js 22, run directly with type stripping, with no build step.
  Type-checking is `tsc --noEmit`.
- **HTTP:** Hono, with server-rendered HTML and plain forms. One small same-origin script adds
  in-place actions as progressive enhancement; every page works without JavaScript.
- **Database:** Postgres 17 through Kysely and `pg`, with row-level security. Vectors are stored
  in Postgres as plain arrays and compared in the core.
- **Jobs:** graphile-worker, in-process, on the same Postgres, with one queue per workspace and
  configurable concurrency (`LF_JOB_CONCURRENCY`, default 1). No Redis. Process-wide model slots
  bound chat and embedding requests; shared work uses renewable lease rows in `work_claim`, and
  shared-pair answers are cached in `story_pair_answer_shared`.
- **Schemas:** zod, shared between the core, the HN bridge, and the ingest contract
  (`packages/schema`).
- **Mail:** nodemailer's SMTP transport only, with no provider plugins, sendmail, or stream
  transports.
- **Parsing:** fast-xml-parser for feeds and OPML; Mozilla Readability and jsdom for articles.
- **Models:** any OpenAI-compatible endpoint, one for chat and one for embeddings. The model
  never gets tools and always returns bounded, schema-checked values. Provider quirks are
  retried once and remembered per endpoint and model.
- **Packaging:** a `Dockerfile` on `node:22-slim` (with Python for the IMAP bridge), run as a
  non-root user; `compose.yaml` with Postgres, the core, and Caddy. Newsletter forwarding is an optional
  override, `compose.inbound.yaml`, that adds the bridge as a user with no privileges and no access to
  Caddy's storage; `sync-mx-cert.sh` hands it only the MX certificate, as a checked pair in a new release directory behind an
  atomically switched `current` symlink. The entrypoint bootstraps roles,
  runs migrations, then drops the superuser password.
- **Monorepo:** a pnpm workspace with `apps/core`, `apps/browser-extension`, `packages/schema`,
  and `bridges/*`.

## 12. Decisions

- **AGPL-3.0-or-later, with no CLA.** Anyone who runs a modified core as a service for others
  shares their changes. That includes the maintainers: a hosted service runs this same code.
- **Postgres, not SQLite.** More than one reader needs row-level security, concurrent writers, and
  one database to back up. Self-hosting stays small: the core plus one Postgres container.
- **A Postgres-backed job queue,** so there is nothing else to run.
- **Connectors talk HTTP to the core.** No third-party code is loaded into the core.
- **Social posts are signals, not sections.** They show which stories people the reader follows
  shared, and how they reacted.
- **Read on the web or in any feed reader.** The core publishes Atom and JSON Feed; it doesn't
  depend on a particular reader.
- **Server-rendered UI with progressive enhancement,** not a single-page app. No build step, and
  a strict Content Security Policy.
- **Email and password sign-in,** with closed signup and one-time links from the CLI.
- **Paste-a-token pairing** for the extension. It is simple and revocable.
- **Models only through standard APIs.** No built-in model defaults: the admin chooses hosted or
  local endpoints. Thresholds that depend on the embedding model are settings, and they reset
  when the model changes.
- **Manual first, scheduled by choice.** Everything runs from Today's button. The daily schedule
  is off until the admin turns it on.
- **The filter file is JSON,** to avoid a YAML dependency.
- **Stable feed ids.** Edition feed and entry ids keep the `urn:great-filter:` prefix from
  before the rename, so feed readers don't duplicate every entry.
- **Milestones, then releases.** Work before the first release was numbered as milestones (v1 to
  v6, then M7 to M10); code comments use those names to say when a feature arrived. From 0.1.0,
  releases use semantic versioning (see [CHANGELOG.md](CHANGELOG.md)).
