# Changelog

## 0.1.0 — 2026-12-17

The first release. Lightcone Forest collects what you read, groups it into stories, ranks it by
rules you can inspect and change, and makes one finite edition a day that also records what it
left out and why.

### Sources

- Feeds (RSS, Atom, JSON Feed), added one by one or imported from OPML, with folders as edition
  sections and feed health on Sources & feeds.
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
