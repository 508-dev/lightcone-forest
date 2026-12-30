# Changelog

## 0.4.4 — 2026-12-31

The Firefox extension captures old Reddit, and, if you turn it on, your Instagram home feed, whose
posts feed "Among people you follow" like Bluesky and Mastodon. The published image is
`ghcr.io/508-dev/lightcone-forest:0.4.4`. The extension is 0.8.0.

- Old `GF_*` environment names are still read when the `LF_*` one is unset, with a warning at start,
  until 0.5.0. Rename them.
- Old Reddit (#116). The extension recognises Reddit's old design, both the account preference on
  www.reddit.com and old.reddit.com, with the same pages, skips, and privacy rules as the new
  design, and identical captures. An existing persistent install may need to allow old.reddit.com
  in the add-on's permissions.
- Instagram posts as signals (#117). The core accepts Instagram captures with a strict schema and
  uses them like Bluesky and Mastodon posts: share and discussion counts, the gist of what people
  said, and topics. They never become stories and are never quoted word for word, since the feed
  doesn't show whether an account is private. Settings → Edition has "Use Instagram". Instagram
  posts don't count toward the daily captures limit; a fixed cap of 500 a day applies instead.
  Social posts from a network you've switched off are no longer sent for embedding.
- Instagram capture in the extension (#119). Off until you turn on "Capture Instagram" in the
  add-on's options. It reads only your home feed as you scroll it: each post's caption as shown,
  image descriptions (with Instagram's "shared by … tagging …" prefix removed), time, link, counts,
  and the author's handle. It skips ads, suggested posts, and Reels, and needs Instagram set to
  English for now. The add-on is now "Lightcone Forest — captures".
- The privacy policy describes the extension's captures (version 2026-12-31).

## 0.4.3 — 2026-12-30

Pasted Mastodon tokens and Bluesky app passwords are trimmed, Mastodon connect errors say what went
wrong, and the operator can invite someone by address. The published image is
`ghcr.io/508-dev/lightcone-forest:0.4.3`.

- Old `GF_*` environment names are still read when the `LF_*` one is unset, with a warning at start,
  until 0.5.0. Rename them.
- Pasted credentials are trimmed (#113). Double-clicking the token on Mastodon's application page
  copies a space along with it, and the server then refused the token. The Mastodon token and the
  Bluesky app password now lose whitespace and zero-width characters at both ends before they're
  checked and stored.
- Clearer Mastodon connect errors (#113). A refused token says to copy "Your access token", not the
  client key or secret. A token missing a scope says which scopes to tick.
- Invite by address (#114). `/admin/waitlist` has an "Invite by address" box, and
  `lf waitlist invite --email E --add` does the same from the command line. It invites someone who
  isn't on the waitlist, or hasn't confirmed, in one step, and refuses an address that already has
  an account.
- The public site's hosted beta links point at the waitlist (#114).

## 0.4.2 — 2026-12-30

Enter saves Settings forms, Hacker News stories lost to a transient failure come back, clearer
theme tuning, and serial commas throughout. The published image is
`ghcr.io/508-dev/lightcone-forest:0.4.2`.

- Old `GF_*` environment names are still read when the `LF_*` one is unset, with a warning at start,
  until 0.5.0. Rename them.
- Enter in a Settings field (#102) performs the form's main action. Before, it could press the
  first "Reset to default" button on Settings → Edition, which reset that setting and discarded the
  edit. Settings → Edition and both model endpoint forms start with a hidden default submit button.
- Hacker News refill (#108): a story skipped because both APIs failed after retries is retried on
  later runs. A day with such skips stays open, saying how many stories couldn't be fetched. It
  settles on a clean fetch, after 3 attempts once final, or when it's more than 3 days old. Runs
  fetch their own day first, then open days inside that window. Migration `0047_hn_refill` adds
  `hn_fetch_claim.refill_attempts`.
- Tune themes (#107): each theme is a row with More / Less in one aligned column, a hairline
  between rows, and a highlight on the row whose control has focus. On phones the controls sit under
  every theme.
- Serial commas (#95) in app and mail copy, the public site (apart from the legal pages), the
  README, and the docs.

## 0.4.1 — 2026-12-30

More faithful summaries, a Hacker News step that survives one bad story, scoring you can adjust, and
fixes from first use. The published image is `ghcr.io/508-dev/lightcone-forest:0.4.1`.

- Old `GF_*` environment names are still read when the `LF_*` one is unset, with a warning at start,
  until 0.5.0. Rename them.
- Summaries (#98, #99):
  - Feed content that ends like a teaser ("Read full article", "Read the full story at …", "Continue
    reading…", "Read more", "[…]", a trailing "…") is no longer taken as the whole article. The
    article is fetched instead, with the feed content as the fallback when robots.txt refuses. A
    stored teaser is re-fetched on the next enrich run. A WordPress "appeared first on" footer is
    stripped from feed content.
  - The article summary prompt (now `v4`) tells the model to use only the text, keep attribution,
    keep each number with its time frame and baseline, state no cause the text doesn't state, keep
    separate events separate, ignore page furniture, and stay within a length cap. New items are
    summarised with it.
- Reasoning models work (#99):
  - Output ceilings are raised for the same-story check, the connection test, interest wording, the
    social model, and JSON completions. They're limits, not targets, so other models are unaffected.
  - A reply cut off before any answer (including inside an open `<think>` block) is retried once at
    double the ceiling, up to 16,384 tokens. If that fails too, it's recorded as `model-truncated`
    and not retried for a day.
  - `docs/models.md` has a short section on choosing a chat model.
- Hacker News (#96):
  - A story whose Firebase or Algolia details fail is kept with what the other API returned.
    Deleted, dead, missing, or untitled stories are skipped and counted. Request timeouts are
    retried.
  - The step fails only when the front page can't be read or every story is skipped. It then uses
    the error code `hn-fetch-failed` and says Hacker News couldn't be reached.
- Scoring (#90): Settings → Edition has a "How stories are scored" section. Base, Coverage,
  Preference, Interests and themes, and Social each get an Off / Less / Normal / More scale,
  relative to its default, with exact numbers under "advanced" and a Reset scoring button. "Why is
  this here?" links to it for signed-in readers.
- Mastodon (#92): the server field accepts `mastodon.social`, a handle, or a profile URL and stores
  the https origin. Its errors say which part is wrong.
- Editions and Today (#93): while a build is running, the button reads "Making today's edition…" (or
  names the day) and is disabled, and a second press doesn't start another build.
- Sources → Social drops the redundant empty state (#91). The newsletter retention sentence is
  clearer (#94). Copy uses the serial comma (first pass, #95).

## 0.4.0 — 2026-12-29

The public demo edition, simpler Edition settings, and a link to the running source. The published
image is `ghcr.io/508-dev/lightcone-forest:0.4.0`.

- Old `GF_*` environment names are still read when the `LF_*` one is unset, with a warning at
  start, now until 0.5.0. Rename them.
- Source code link (#35): every app page's footer links to the source of the running release,
  `github.com/508-dev/lightcone-forest/tree/v<version>`, for network users under the AGPL.
  `LF_SOURCE_URL` points it elsewhere for a modified deployment; it must be an `https` URL without
  credentials, and an invalid value falls back to the release link with one startup warning.
- Public demo (#33, #35): the large demo notice is a slim bar with a "Make your own edition"
  button, repeated at the foot. The seven-day strip shows on every demo page, past days included,
  and a past day links to the day before it from the stored demo editions.
- Search indexing has three values (Off, Only the public demo edition, Everything) under
  Settings → Instance, and `LF_SEARCH_INDEXING` takes `off`, `demo` or `all`. In demo mode
  `robots.txt` allows only `/demo` and `/static/`, and only the demo's HTML pages drop
  `X-Robots-Tag: noindex`. Saved `true`/`"on"` mean Everything, `false`/`"off"` mean Off, and an
  unrecognised value fails closed to Off.
- Edition settings and Interests from the UX audit (#42): each section on Settings → Edition has a
  native Less / Normal / More radio group (shown low to high; 0.5, 1 and 2) and quiet icon Up/Down
  order controls. Exact section weights and social feed weights sit behind closed "advanced"
  disclosures, with a plain line above the sections and a hint inside Advanced explaining what a
  section weight multiplies; if both the scale and the exact number change, the number wins. A
  saved weight outside the presets shows as "Custom (value)" and is kept exactly when the form is
  saved untouched. Interests explains what Weight does in the same words. Everything is native
  HTML and works without JavaScript.

## 0.3.0 — 2026-12-28

Clearer Settings and Sources navigation, and an edition that reads well on a phone. The published
image is `ghcr.io/508-dev/lightcone-forest:0.3.0`.

- Old `GF_*` environment names are still read when the `LF_*` one is unset, with a warning at
  start, now until 0.4.0 (extended from 0.3.0, because 0.3.0 follows 0.2.0 by a day). Rename them.
- Settings, Sources, Account and Devices navigation (#42): Settings is two groups, "Your edition"
  (Edition, Interests, Delivery, Usage) and, for admins only, "This instance" (Models, Instance
  schedule, Instance, Operator console). Readers keep one row of links at every width; admins get
  labelled tab groups from 40em and a compact "Settings: <page>" menu on phones, with no
  JavaScript needed. A reader sets "When your edition is built" under Delivery; the admin page is
  "Instance schedule", one row per workspace. Sources is titled Sources with Feeds as a section,
  one line explaining shared and personal feeds, and a single "Manage folders" control. Devices
  moves to `/account/devices` (the old URLs redirect and the old POSTs still work), Sign out sits
  at the top of Account, and the browser extension points to Account → Devices.
- Phone edition (#42 follow-up to #13): on phones (below 40 em) the opening summary previews
  about three lines with the full text one tap away in a native disclosure, and "In this edition"
  is a compact wrapping row of section links with their counts; wider screens show the full summary
  as before. Each lead folds its reactions and extra quotes behind one closed summary
  ("Reactions and a quote (4)"); Like, Less like this and "Why is this here?" have 44 px tall
  targets on phones; quiet Contents links follow the front page, Among people you follow and In
  brief; and In brief labels its left-out link separately ("5 left out of Science") from the
  disclosure that opens the remaining stories. Old stored editions get the same folds and labels at
  serve time without rewriting the database; feed output unwraps the folds and drops web-only links.
  The 1280 px layout, the "Why is this here?" panel, the edition email and What was left out are
  unchanged; all folds are native details and need no JavaScript. On browsers older than about
  late 2025 that lack CSS `::details-content` (for example Firefox 140 ESR and Safari before 18.4),
  the wide reactions rail and the full opening stay one tap away behind their summary instead of
  unfolding inline.

## 0.2.0 — 2026-12-27

The release for the hosted service: signup and invitations, quotas, editions by email, newsletter
forwarding addresses, Stripe billing, consent records, the operator console, the public demo
edition, a deploy kit with off-site backups, and the Broadsheet design. The published image is
`ghcr.io/508-dev/lightcone-forest:0.2.0`.

- Old `GF_*` environment names are still read when the `LF_*` one is unset, with a warning at
  start, until 0.3.0. Rename them now.
- UX polish from the 2026-12-26 audit (#42): notice boxes lose their empty bottom strip; Today's
  teaser is the first lead's headline; the editions list shows the date once, the story count and
  reading time, and the lead headline, labels and dims editions with no stories, and moves the feed
  reader link to the foot; the edition colophon uses the same 2 × 2 tally and holds the build
  details under "How this edition was made", with "Why these stories?" as an h2 and "Why is this
  here?" on every story; left-out sections state the word-budget reason once and keep source names
  with their separator; billing maps plan keys and hides Stripe ids from readers; schedule wording
  uses the configured time; onboarding names "your first edition" with a small dateline and explains
  that editions cover the previous day; the empty Feeds page puts starter packs first and hides
  Export; forwarding addresses sit in their own block with Copy below; console email headings break
  at `@` or `.`; and the feedback confirmation page uses curly quotes, says what the action changes,
  links back to the edition, and matches the wider page layout.

- Terms and privacy consent (#32 follow-up): instance admins set the current terms of use and
  privacy policy versions and HTTPS URLs under Settings → Instance → Legal (all blank keeps the
  old self-hosted behaviour and records nothing). Signup, invitations, first-run setup and setup
  links show a required checkbox naming and linking both documents; the server checks acceptance
  and stores one `consent_record` row per accepted document version and time, with no IP address
  or user agent. After a version change, readers who have not accepted are shown a full-page notice
  (web POSTs are refused, personal/device `/api/v1/ingest` returns 451 `consent_required`, exports,
  deletion, sign-out and the documents stay open); admins see a banner. Exports include
  `consent.json`, deletion removes the rows, and the operator console shows accepted versions,
  dates and how many readers have not accepted current versions. `LF_TERMS_URL` and
  `LF_PRIVACY_URL` are no longer read; the core logs a startup warning if either is set.
- Today and self-hosted first run (#14): Today now leads with one focused card for the current
  state — Ready to read, Partial success (quiet warning), Latest edition when today’s edition is
  not built yet, Building, Failed, Stopped, Never run, or Unverified email — with "Make another
  edition" and "Last build log" folded underneath and the build time at the bottom in one
  consistent date and 24-hour time format in the reader’s time zone. Live runs swap in the full
  finished hero when complete; non-admins and hosted readers never see model settings, environment
  variables or operator commands. Self-hosted first run walks new admins and invited readers
  through Account/Password, Models (admin only), Sources, Schedule (optional) and First edition on
  `/start/*` using shared onboarding components (`onboarding-components.ts`).
- Edition page redesign (#13): the edition, "Why is this here?" and "What was left out" are set
  in the Broadsheet design. The date is in words ("Friday 18 December 2026"; no ISO dates, and
  editions are named by what they are); a masthead, an "In this edition" contents box with
  counts, a 21 px opening summary, leads laid out as stories with their reactions in a rail beside
  them (from 56em) and in reading order below, short leads, "In brief" in two columns on a wide
  screen and "Among people you follow". Each story has two quiet feedback controls with the story
  in their names; theme votes are behind "Tune themes (n)". The edition is about 15,000 px
  long on a phone (it was about 21,000 on the demo edition): extra briefs, quotes and networks fold behind
  disclosures, and every lead's headline and summary stay visible. "Why is this here?" is one line
  until opened, then a reasons paragraph, a "How it scored" ledger that adds up, who carried it and
  what people said, and a "Technical trace" holding every id and raw number. Each brief has a
  "Why is this here?" link to its entry in "Why these stories?". "What was left out" opens with a tally, then
  "Worth a look" with what each story would have scored without the feedback, and the rest by section.
  Stored editions keep their markup and are shown in one column; the web page fills in the new
  parts from the stored trace. Atom and JSON titles use the date in words. Imported editions keep
  the new markup. The email renderer is unchanged.
  Times on the edition pages read like the date, "Friday 18 December 2026, 22:30 UTC", in 24-hour time in your zone.
- Settings, sources and navigation redesign (#15): five top destinations (Today, Editions, Sources,
  Settings, Account); moved pages have their own URLs with second-level navigation and old URLs
  redirect with 303. Settings → Delivery holds the schedule, editions by email and feed reader links.
  Sources leads with Add a feed, puts starter packs and OPML under Add more sources, and summarises
  feeds that need attention with their reasons. Management pages use compact rows, accessible forms
  with labels, tied hints/errors and an error summary, saved confirmations announced after redirect,
  and compact empty states with one next action. Confirmation headings are short and show their
  target below; hosted readers never see model settings. The screenshot harness captures populated
  and empty states plus form errors and saved confirmations.
- Design system (#12): every page uses one design, "Broadsheet": newsprint and warm-black
  colour schemes, Newsreader served from the app itself, one cached stylesheet, buttons, forms,
  notices, badges, tables and confirmation pages that look and behave the same everywhere, and
  tables that stack on a phone. Instance admins get `/admin/components` to see every component.
  The public site uses the same tokens and fonts. The only security-header change is
  `font-src 'self'`.
- Newsletter forwarding (#23): a workspace can make a private forwarding address, rotate it (the
  old one stops at the next RCPT) or turn it off, on Sources → Newsletters, and send or
  forward newsletters to it instead of connecting a mailbox. The hosted service receives them with its
  own inbound SMTP bridge (`bridges/inbound`, Python standard library; STARTTLS, size, connection and
  memory limits, one recipient per transaction, no relaying), which accepts only active addresses and
  passes each message to the core over a token that can do nothing else. The core looks the address up
  again and ingests under a lock, so a rotation either finishes first (nothing is delivered) or waits
  for the delivery. Items go through the IMAP path, so quotas, digest splitting and export work as
  before. Mail services' confirmation messages are shown as plain text (a link behind a label is
  written out as `label (https://…)`; nothing is fetched) for 7 days, not ingested. Off unless
  `LF_INBOUND_DOMAIN` and `LF_INBOUND_TOKEN` are set; the hosted stack gets the bridge only through the
  optional `compose.inbound.yaml` (unprivileged user, no access to Caddy's storage, certificate copied
  by `sync-mx-cert.sh`). Needs an MX record, a certificate and port 25 (see the operations guide).
  MIME messages with more than 200 parts, nesting deeper than 8 or header blocks over 500 lines are refused
  (`554`) before they are parsed, and only two messages are parsed at a time. The ingest schema now refuses text containing a NUL character per item (it used to fail the whole
  request with a 500).
- Today and onboarding flow (#42): a failed or stopped build folds its step log by default,
  shows the error once in the failure card with the earlier edition directly under it, keeps
  steps skipped on purpose with their own reasons, and groups only steps never reached after the
  failure into one line after it; Today's next-edition line uses the configured time and time
  zone under the main card once sources exist, says plainly when the schedule is off, and
  "Make another edition" waits until an edition exists; blocked onboarding makes Subscribe (or
  Update payment for a lapsed account) the primary action above What's ready with one sentence
  of reason, one secondary link, and a matching lede; non-blocking billing notices sit below the
  first-edition card; phone onboarding shows "Step 2 of 4 · Time zone" with a thin progress bar
  while wide layouts keep the labelled stepper, without printing the step twice; optional extras
  gain a one-line reason under each title and place Skip and Back in one row; unverified readers
  get one slim banner with non-blocking notices below the main card; and the public site says
  Like and Less like this steer ranking without training a model.
- **IMAP newsletters, deliberate changes** (the IMAP bridge and the new one share one parser,
  `bridges/lfmail.py`, with one size policy): a subject over 4096 characters and text over 1,000,000
  characters are cut instead of being refused by the core; a message with a character set Python does
  not know, or a body that does not decode, is read with replacement characters instead of failing;
  and the HTML is dropped, keeping the text, when the whole item would pass 4 MiB (it already was above
  2 MB of HTML). Everything else, for ordinary messages, is byte for byte what it was; a regression test
  compares the shared parser with the old IMAP one.
- Starter source packs (#21): Sources → Feeds lists curated packs of public feeds (Tech news,
  Science, Open source, AI policy, Climate, Cybersecurity and World news). Adding a pack
  subscribes its feeds in folders, reuses shared sources, leaves feeds you already follow alone
  and respects feed quotas; removing it unsubscribes only unchanged feeds the pack added. Packs
  are on by default and an instance admin can turn them off (`LF_PACKS=off`). `pnpm packs:check`
  checks every pack feed.
- Operator console (#29): `/admin` for the instance admin shows accounts, plan usage, instance
  health and an action log, with suspend/unsuspend, plan assignment and CSV export; `lf accounts`
  list/show/suspend/unsuspend covers the same from the shell. Suspending an account (also what
  `lf users disable` now does) signs it out, refuses sign-in, API tokens, ingest and signed
  feedback links, stops scheduled runs for sole-member workspaces and cancels their queued or
  running runs, without deleting anything. The console never shows reader content, and names feed
  or blocked hosts only at a 3-workspace threshold or when reached through Hacker News.

## 0.1.0 — 2026-12-17

The first release. Lightcone Forest collects what you read, groups it into stories, ranks it by
rules you can inspect and change, and makes one finite edition a day that also records what it
left out and why.

### Sources

- Feeds (RSS, Atom, JSON Feed), added one by one or imported from OPML, with folders as edition
  sections and feed health on Sources → Feeds.
- Hacker News: the day's front page with summarized discussions and verified quotes.
- Newsletters from a mailbox folder over IMAP (TLS only).
- Bluesky and Mastodon, as signals: who you follow shared or discussed a story, their reactions,
  and the topics they discussed that matched none of your stories.
- Reddit through a Firefox add-on that sends only the posts and comments you actually saw, without
  usernames.
- An ingest API for your own scripts.

### The edition

- Article and discussion summaries by a language model of your choice; a summary of the day.
- Stories covered by several sources are grouped and shown once ("Widely covered").
- Ranking you can read: every story's score is explained, and "What was left out" lists everything
  considered and not shown, with the reason.
- Feedback in the edition (Like, Less like this, per theme and per social topic, Mute), signed
  and safe against link scanners. Votes from "What was left out" count the same.
- Interests: the filter proposes interests from your votes, worded by the model and grounded in
  your clicks; you accept, edit or reject them.
- The portable filter file: export and import interests, mutes and settings.
- Read on the web or in any feed reader (Atom and JSON Feed).

### Running it

- `compose.yaml` with Postgres 17 and the core image: bootstrap and migrations on start, the core
  on `127.0.0.1:47801` by default.
- First run in the browser: a one-time setup link in the log creates the workspace and the
  instance admin.
- Settings → Models: any OpenAI-compatible endpoint, hosted or local, with Test buttons, encrypted
  API keys, and the embedding query prefix as a setting. Vectors are kept per model, and "Re-embed
  recent items" catches up after a change.
- Settings → Schedule: the daily edition at a local time, off by default, with missed runs made
  up within 12 hours.
- Everything runs from the web UI, with live progress. A command-line interface (`lf`) covers
  scripted installs.
- Row-level security between workspaces, a strict Content Security Policy, and encrypted secrets.

### Upgrading from great-filter

Installs from before 0.1.0 need one rename step: see [docs/upgrading.md](docs/upgrading.md). The
built-in model defaults are gone, so set your models. If you never set a link secret, set
`LF_LINK_SECRET=gf_link_secret_dev` to keep the feedback links in past editions working.
