# Export format, version 1

An account export is one zip archive (`lightcone-forest-export-<YYYY-MM-DD>.zip`) with a workspace's
data. It is streamed while it is generated and no copy is kept on the server. The format name and
version are in `manifest.json`; this document describes version 1.

Any workspace member can export it, with no billing check: it stays available after a subscription
lapses. Nothing in the archive is secret: there are no passwords, password hashes, API token hashes,
session data, mailbox or social credentials, or encrypted secret values. Feed URLs, site URLs, and
item URLs are normalised to HTTP(S) (empty or other schemes become null), with user info and
token-like query parameters removed from exported URLs. Shared items and shared caches belong to
no one and are not included, and neither is data from another workspace.

## Shared workspaces

A member of a workspace with other members exports the workspace's shared content: sources and
active subscriptions, editions, interests and their history, settings, and schedules. Tables that
the inventory marks as user-owned (`ownedBy: 'user'`) export only the exporting member's rows:

- their votes, theme/topic feedback, and clicks (`preference_event`);
- their connected social account metadata and feeds (`source_credential`, `social_feed`) and the
  captures and appearances tied to those accounts;
- their own mailbox connection metadata and its newsletter items (`newsletter_connection`);
- their own consent records (`consent_record`), in `consent.json`.

Another member's votes, social handles, account ids, mailbox address, mailbox settings, and
connected-account feeds never appear in an export. Captures from a workspace-owned personal source
(for example Reddit captures or a personal feed) are attributed by device name when it matches an API
token; captures attributed to another member's device are left out, and unattributed workspace
captures are included. Active topic mutes are shared workspace filter state (all members see them on
the Edition page), so they appear in every member's `filter.json`; `votes.json` still contains only
the exporting member's own mute events and other votes.

## Files

| File | Contents |
|---|---|
| `manifest.json` | `format` (`lightcone-forest-export`), `version` (`1`), `exportedAt` (ISO date-time), optional `workspace.name`. |
| `filter.json` | The filter file, `lightcone-forest-filter` version 1, including private example titles. See `docs/DEVELOPMENT.md`. |
| `subscriptions.opml` | OPML 2.0 of every active RSS or Atom subscription, shared and personal. Personal feeds carry `lfPersonal="true"`. |
| `editions/<kind>-<period>.html` | Each edition's rendered HTML. |
| `editions/<kind>-<period>.json` | Each edition as JSON: `kind`, `period`, `title`, `html`, `trace`, `createdAt`, `updatedAt`. |
| `votes.json` | `{ "votes": [...] }`: every vote, theme/topic feedback, and click, with undone state, origin, theme text, topic vector and model, absorbed interest id, and for story votes the item's URL, canonical URL, title, platform, source id, type, and publication time. |
| `interests.json` | `{ "interests": [...], "proposals": [...], "textMutes": [...] }`: every interest in every state, every proposal with its supporting clicks, and text mutes. Internal user and workspace ids are left out. |
| `captures.json` | `{ "items": [...], "appearances": [...] }`: personal non-email items owned by the workspace (Reddit captures, social posts, and personal feed items) and their social appearances. |
| `newsletters.json` | `{ "connection": { "settings", "updatedAt" } \| null, "items": [...] }`: mailbox settings without the mailbox secret, and newsletter items (including those that arrived by forwarding). The forwarding address itself and its recent-message list are not exported: the address is a secret that is only useful live, and the list is a 7-day delivery log. |
| `social.json` | `{ "accounts": [...], "feeds": [...] }`: connected account metadata and configured social feeds, without secrets, session tokens, or fetch cursors. |
| `consent.json` | `{ "records": [{ "document", "version", "acceptedAt" }] }`: the exporting member's accepted terms of use and privacy policy versions and dates, newest first. Internal ids are left out, and no IP address or user agent is stored or exported. |
| `settings.json` | `{ "settings": { key: value }, "history": [...] }`: stored workspace settings and setting history without user ids. |
| `schedules.json` | `{ "schedule": { "enabled", "localTime", ... } \| null }`: the workspace edition schedule. |
| `sources.json` | `{ "subscriptions": [...] }`: active subscription metadata (kind, platform, source key, scope, title, sanitised URL, folder, order). Starter-pack provenance is not included. |
| `usage.json` | `{ "usage": [...] }`: model usage counts for the workspace, without a workspace link. |
| `billing.json` | `{ "billing": { "state", "word", "plan", "comped", "customerId", "subscriptionId", "subscriptionStatus", "currentPeriodEnd", "cancelAtPeriodEnd", "graceEndsAt", "pausedAt", "deletionWarnedAt", "deletionDueAt", "trialEndsAt", "freeUntil" } \| null }`: the workspace's billing state and dates when hosted billing applies, with Stripe ids but no card data or addresses. |

The exact shapes are the zod schemas in `apps/core/src/account/export-schema.ts`.

## Import limits and validation

The importer treats an archive as untrusted input:

- the zip is at most 64 MB; at most 5,000 files; one file at most 32 MB; unpacked total at most 256 MB;
- paths must be relative, use only ASCII letters, digits, `.`, `_`, `-`, and `/`, with no `..`, no
  absolute paths, and no backslashes;
- encrypted zips, data descriptors, and unsupported compression methods are refused;
- every JSON file, the filter, and the OPML are validated with zod and bounded counts and lengths;
  JSON nesting depth, node count, key count, and strings containing NUL bytes are rejected;
- corrupt CRCs or sizes, malformed zips, high-ratio entries (256 KiB or more at over 100:1),
  archive-level expansion over 100:1, lied-about uncompressed sizes, unknown versions, and unknown
  files are refused with a plain message; unused `editions/<name>.html` entries are skipped without
  inflating;
- imported edition HTML is sanitised to the inert tags and attributes the edition renderer uses
  (the headings, paragraphs, lists, `article`, `aside`, `section`, `nav`, `footer`, `div`, `dl`,
  `details`, `blockquote`, `a`, and `span`; `href` only http(s) or a `#` anchor, `dir` only `auto`,
  classes only those the renderer uses, ids only the renderer's own, and the `lf:` comments an
  edition keeps for the page to fill in), and imported edition traces are structurally validated
  so a hostile trace cannot break the editions pages;
- all database writes of an import (filter, sources, editions, settings, schedule, and votes) happen
  in one transaction; a failure leaves the workspace unchanged.

## What import restores

`lf account import <zip> --email <email>` and, for the instance admin, **Settings → Instance →
Import an export** restore into one workspace:

- the filter file: accepted interests, text mutes, and its portable edition and social settings
  (merged, not replacing existing data);
- RSS and Atom subscriptions from the OPML, with their folders, titles, and personal flag;
  a Hacker News subscription from `sources.json` when present;
- votes: story votes are matched to an existing visible item by canonical URL (recomputed from the
  item URL, not trusted from the archive), or the item is recreated in a personal `import:votes`
  source from the item data stored in the export. Theme votes are restored from their text; topic
  votes with a stored vector stay topic votes, otherwise they become theme votes. Undone votes keep
  their undone time; re-importing the same archive skips votes that are already present;
- editions from their JSON files (sanitised HTML and the stored trace);
- stored workspace settings (known keys only) and the schedule's enabled state and time.

## What import does not restore

- Devices, API tokens, sessions, login identity, and account profile.
- Social credentials and feeds, and the mailbox connection's password: credentials never leave the
  original server, so those connections stay unconfigured.
- Captured items, newsletter items, social post items, and personal feed items (the export includes
  them; import does not copy them into the new workspace yet).
- Retired interests, proposal history, and click history beyond the active filter and votes.
- Usage counts and setting history beyond what the filter and settings restore.
- Consent records: acceptance belongs to the account on the original instance and is not imported.
- Billing state and Stripe customer/subscription ids: a subscription belongs to the original instance and is not imported.
- Which subscriptions a starter pack added: imported feeds belong to the reader, so removing a pack
  never removes them.
- Shared workspace membership, instance settings, model API keys, and other workspaces.
