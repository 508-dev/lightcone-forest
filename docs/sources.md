# Sources

Everything starts on **Sources → Feeds**. You don't need every source: an edition can be made
from feeds alone. Each source has its own section in the edition, and Today's Getting started
list shows which ones are connected.

Some sources keep a secret (a mailbox password, a Bluesky app password, a Mastodon token). Those
need `LF_SECRETS_KEY` set (see [self-hosting.md](self-hosting.md)); the secret is stored encrypted
and never shown again.

## Feeds and OPML

- **Add a feed:** paste a site or feed address. When a page lists several feeds you choose one.
  RSS, Atom, and JSON Feed work.
- **Import OPML:** upload your feed reader's export (up to 1 MB). Folders become edition
  sections, in the file's order. **Export OPML** gives the list back.
- A feed is fetched at most every five minutes. Failing feeds back off, and **Sources → Feeds** shows
  their health with a **Try again** button.
- Addresses that look secret (with a token or key in them) are kept personal to your workspace;
  other feeds are shared between workspaces on the same instance, so each is fetched once.
- Feeds on private or local network addresses are refused. The core only fetches public sites.
- Feed, article, social, and manual checks share request slots per host across the core. A host
  that responds with 429 or 503 is given its requested `Retry-After` pause, or one minute when it
  gives no valid pause. The pause is capped at one hour. Requests to a paused host are deferred
  without counting as feed failures; feeds are scheduled to retry when the pause ends.
- Before fetching article text, the core checks the site's robots.txt, including on redirects. It
  observes `Disallow` for the most specific LightconeForest group, or `*` if no group matches;
  feeds are not subject to robots.txt. A robots file is cached for up to 24 hours and its first
  512 KiB are parsed. A 4xx allows articles except 408 and 429; those, 5xx, and network failures
  defer articles for one hour. During that hour the item has no article text and may be left out
  of the edition as not ready; feed text is not used in its place. A robots redirect loop or chain
  over five redirects allows access.
  `Crawl-delay` is capped at 60 seconds and applies to other guarded requests on that host too.
  A refused article may use an archived copy for a shared source, or the
  text supplied with the item; personal URLs are never sent to the archive.
- A feed item's own content of 150 words or more is used as the article text without fetching the
  page, unless it ends like a teaser ("Read full article", "Continue reading…", "Read more", a
  trailing ellipsis, and similar). A teaser is fetched like any other article, with the feed text
  kept as the fallback when the fetch is refused. A WordPress "appeared first on" footer is
  stripped from feed content.
- The core marks a host blocked only after three recent article refusals on at least two paths in
  ten minutes, from at least two sources (each Hacker News item counts as its own source; items
  from one feed share a source). A feed's own 403 does not block other requests. Feed health says when the host may
  be blocking the core. A blocked host is given time before
  another check, including at redirect destinations; article text can use an archived copy for
  shared sources while it waits. This recent host state is held in memory and resets on restart.
- Guarded requests identify the core as `LightconeForest/<version>` and include an information
  URL. The default is the project repository. An instance admin can change the URL and list hosts
  that have opted out under Settings → Instance. Each listed host includes its subdomains; guarded
  requests to it are refused, and a feed's health shows the reason. The core also checks the list
  for Hacker News requests; the separately run Hacker News bridge has no instance settings. The CLI commands
  `lf fetch-policy list`, `lf fetch-policy add <host>`, and `lf fetch-policy remove <host>` manage
  the list too.

From the command line: `lf feeds add`, `lf feeds import-opml`, `lf feeds export-opml`, and
`lf feeds list`.

## Starter packs

**Starter packs** on **Sources → Feeds** are curated sets of public feeds in folders, for example
Technology, Science, Open source, AI policy, Climate, Cybersecurity, and World news. A new workspace
can add a whole pack in one click. Pack feeds are shared sources: if another workspace already
follows one, it is reused rather than fetched twice.

- **Adding** subscribes the workspace to every feed in the pack, in the pack's folders. A feed you
  already follow stays as it is, including its folder. With quotas on, a pack adds what fits and
  names the feeds a plan limit skipped.
- **Removing** unsubscribes only the feeds the pack added that are still subscribed in the pack's
  folder. Feeds you followed before adding the pack, moved to another folder, or unsubscribed by
  hand are left alone.
- Packs are on by default. An instance admin can turn them off under Settings → Instance (or with
  `LF_PACKS=off`); see [self-hosting.md](self-hosting.md).

The pack list lives in `apps/core/src/packs/packs.json`. To propose a feed or a pack, open a pull
request against that file with the feed's URL, title, folder, and a short reason, and include the
output of `pnpm packs:check`. That command fetches every pack feed once, one at a time, and reports
whether each feed fetched and parsed, its newest item and count, whether it carries a summary or
full text, and anything odd such as redirects, a non-feed content type, or no items in 30 days. It
exits non-zero if any feed fails. Tests and CI do not use the network. World news is still looking
for free-to-read English feeds from Asia and Africa; proposals for those are welcome.

## Hacker News

**Subscribe** under Hacker News. Each edition then includes that day's front page (a UTC day),
with each story's discussion summarized: what commenters agree on, disagree about, and quotes
that are checked against the thread. A day that is already complete isn't fetched again. A day
with a story that failed temporarily on both API sources stays open for a later run to fill in,
up to three attempts after the day ended or three days of age. With the optional background
shared-sources job on, an HN day is enriched only after its fetch claim is complete (at least two
hours after the UTC day ended), so discussions are summarized once they have settled. A morning
edition in a time zone ahead of UTC may be built before that settle time, so its HN work still
happens in the run.

## Newsletters (email)

Newsletters are read from a mailbox folder over IMAP with TLS.

1. Create a folder (or a label) for newsletters in your mail account, and a filter that moves
   them there. Many providers need an app password for IMAP.
2. On **Sources → Newsletters**, enter the server, user, app password, and folder,
   and press **Test connection**.
3. Each run reads new mail from that folder only. Mail is marked as read unless you turn that off.

The core runs a small Python bridge for this (Python 3.11+ standard library; included in the
image). Only the folder you chose is read, only over TLS, and links in the mail aren't followed
when it is read. A newsletter becomes a story in the Newsletters section, summarized from its own
text; its links aren't fetched.

### Forwarding instead of a mailbox

If the instance runs inbound mail (see [self-hosting](self-hosting.md#newsletter-forwarding)), the
same section can give you a private address instead. Press **Create a forwarding address**, then
either subscribe to newsletters with that address or set your mail service to forward newsletters
to it. Your mail service may first send a confirmation message with a code or link; it shows
under **Recently received** on the same page, as plain text (nothing in it is opened). Forwarded
newsletters become stories exactly like mailbox ones, and count toward the same newsletter limit.

- Each workspace has one address. **Make a new address** replaces it at once and the old one
  stops accepting mail; **Turn off** removes it. Anyone who has the address can send to it, so
  rotate it if it leaks.
- The page keeps the sender, subject, and time of the last 10 messages for 7 days, and only to
  show you that forwarding works.
- Only the four mail services named on the page have setup help; for others, see their own help
  for forwarding or filters.

## Bluesky

1. In Bluesky, open **Settings → Privacy and security → App passwords** and add one. Leave
   **Allow access to your direct messages** unticked. Use an app password, never your account
   password.
2. On **Sources → Social** → **Social accounts → Connect Bluesky**, enter your handle and the app
   password.
3. Your **Following** timeline is added automatically. Add custom feeds and lists by pasting their
   links, or choose one of your lists.

## Mastodon

1. On your server, open **Preferences → Development → New application**. Clear every scope that
   is ticked by default, tick only `read:statuses`, `read:lists` and `read:accounts`, and copy
   **Your access token**, not the client key or client secret.
2. On **Sources → Social** → **Connect Mastodon**, enter your server's `https://` address and the
   token.
3. Your **Home** timeline is added automatically. Add lists and hashtags there too.

Posts from Bluesky, Mastodon and Instagram are never listed in the edition on their own. They become
signals: how many people you follow shared or discussed a story, what they said about it, and the
topics they discussed that matched none of your stories ("Among people you follow"). You can mute
a topic from the edition.

## Reddit (Firefox extension)

The Firefox add-on in `apps/browser-extension/` sends the Reddit posts and comments you see to
your server, where they become the edition's Reddit section. It reads only what is on screen on
`www.reddit.com` and `old.reddit.com` (the home feed, subreddit listings, and post pages), never
scrolls or fetches anything itself, and never sends usernames. Reddit's current design and old
Reddit are both supported: old Reddit as the account's old-design preference on `www.reddit.com`,
and on `old.reddit.com`. Firefox asks you at install to allow it to send website content and
browsing activity (which Reddit posts you saw); it sends them only to the server you pair it with.

1. On **Account → Devices**, add a device and copy its token (shown once).
2. In Firefox 140 or newer, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary
   Add-on**, and pick `apps/browser-extension/manifest.json`. (A temporary add-on is removed when
   Firefox restarts; load it again then.)
3. In the add-on's options, enter your server's address (the `LF_PUBLIC_BASE_URL`), paste the
   token, and choose **Save and allow this server**. Reddit capture is on by default.
4. Browse Reddit. The toolbar badge shows whether it's capturing; the popup shows the counts.

**Pause** stops capturing. **Unpair** removes the token from the browser; also revoke the device
on **Account → Devices**. More detail, including exactly what is and isn't captured, is in
[DEVELOPMENT.md](DEVELOPMENT.md#reddit-and-instagram-capture-extension).

## Instagram (Firefox extension)

The same add-on can capture your Instagram home feed. Turn on **Capture Instagram** in the add-on's
options; turning it on requests access to `https://www.instagram.com/*`, and turning the toggle
off removes that access. Captures from a site toggled off are never sent, even if the
browser permission remains; if access is revoked outside the options page, the add-on treats
Instagram as off and turns the toggle off when the options page opens. Instagram capture is off
by default.

- **Home feed only:** only `https://www.instagram.com/` with path `/` is read. Explore, Reels,
  Stories, profiles, direct messages and every other path are ignored without reading the page.
- **English UI only for now:** Instagram capture reads English UI labels. On a non-English
  interface every card is treated as unreadable (`language`), nothing is sent, and the popup says
  Instagram capture only works with Instagram set to English for now.
- **Captured:** the caption as shown (up to 4,000 characters), image alt text for the media images
  that are rendered (up to 20 entries of 1,000 characters; Instagram's automatic text or the
  author's own), the author's handle, the timestamp and permalink, visible like and comment counts
  when a number is shown on the post's own like/comment controls, and up to 10 external http(s)
  links written in the caption. Generated alt text loses its "Photo/Video ... by ... on ... in ...
  tagging @..." byline, remaining `tagging @...` clauses and `@handle` mentions are removed, and
  empty alt text is dropped, so display names, places and tagged handles are not sent. No images
  or videos are sent.
- **Not captured:** comments and commenters, "Liked by" names, tagged people, locations, audio
  names, or anything outside the post card. Ads, "Sponsored" and "Suggested for you" posts, Follow
  buttons, Reels, Explore, Stories, profiles and messages are skipped. Only cards on screen in a
  visible tab are read; nothing is scrolled, clicked, expanded or fetched.
- Instagram's UI labels are English anchors ("Sponsored", "Suggested for you", "Follow", like and
  comment count wording). On a non-English page the language gate stops all Instagram captures;
  ads and Reels also fail closed through the time and permalink checks.

Instagram posts are **signals only**, like Bluesky and Mastodon: they are never edition stories and
are never quoted verbatim in an edition. They keep the author's handle and are private to your
workspace. Capturing pages from your logged-in account is your own choice under Instagram's terms.

## Your own scripts

Any program can send items with a device token that has the `ingest` scope:
`POST /api/v1/ingest` with `Authorization: Bearer <token>` and a JSON body
`{"items": [...]}`. The item format is in `packages/schema/src/ingest.ts`.
