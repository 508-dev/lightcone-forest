# Operations runbook (hosted service)

This is the operator's runbook for the hosted Lightcone Forest service. It assumes a Linux server
with Docker Compose and a domain, and nothing else. The deploy kit lives in `deploy/hosted/`. For a
single self-hosted install, see [self-hosting.md](self-hosting.md); the same core commands and
backup scripts work there too.

The production stack is Postgres 17, the core (a published image pinned by tag), the inbound SMTP
bridge for newsletter forwarding (the same image) and Caddy for TLS.
Migrations run on deploy, in the core entrypoint, as they do for self-hosting. The deploy script
waits for `/readyz` before it reports success.

## Notices to readers

For beta ending, new sub-processors, ordinary termination, or shutdown notices, use the mail
provider to send the appropriate notice by email. To list account addresses, connect to the
system database with an authorised read-only session and run:

```sql
SELECT DISTINCT email FROM login_identity ORDER BY email;
```

Handle this list as private account data. Send the notice through the configured mail provider,
without exposing recipients to one another, and follow the provider's delivery results. During
an ordinary shutdown notice period, keep the service running and export available for the full
notice period, subject to the exception stated in the terms.

## What to prepare before the first deploy

- **Env file outside the repository**, for example `/etc/lightcone-forest/env`, mode `0600`. Copy
  `deploy/hosted/env.example` and replace every placeholder. Export `LF_ENV_FILE` to its path. The
  scripts read only the keys they need from it, line by line; they never execute it as shell.
- **Domain records.** DNS points `LF_DOMAIN` at the server (ports 80 and 443 open). Caddy gets a
  certificate automatically.
- **Inbound mail records and port 25.** Newsletter forwarding needs its own domain, an MX host, an
  inbound token, and port 25 open to the world. See [Inbound mail](#inbound-mail-newsletter-forwarding).
- **Image registry access.** The core runs `LF_IMAGE`, default
  `ghcr.io/508-dev/lightcone-forest:0.4.1`. The operator must be able to pull it.
- **Off-site backup target.** Either an SSH account on another machine and a directory for encrypted
  backups, set as `LF_BACKUP_OFFSITE` (`user@host:/path`), or a Backblaze B2 bucket, set as
  `LF_BACKUP_OFFSITE` (`s3://bucket/prefix`). SSH runs with `BatchMode=yes`, so install a key on the
  server with no prompt. For SSH, run `deploy/hosted/prune-offsite.sh <path>` on that backup target
  from its own timer; the backup script copies with rsync without `--delete`. On B2 the script never
  sends DELETE, but its `writeFiles` key can still hide or overwrite objects; use Object Lock
  (governance mode, 14-day bucket default retention) and lifecycle rules in the bucket to protect
  and expire off-site history. See
  [Off-site backups on Backblaze B2](#off-site-backups-on-backblaze-b2).
- **Backup encryption key.** Generate a GPG key pair offline. Copy only the public key file to the
  server and import it once, then put its full fingerprint in `LF_BACKUP_GPG_RECIPIENT`:
  ```sh
  gpg --import public-key.asc
  gpg --list-keys --with-colons   # the fpr line under the key is the fingerprint
  ```
  Encryption uses that fingerprint with `--no-auto-key-locate` (no network key lookup) and
  `--trust-model always` (fine for a key you imported yourself). Keep the private key and
  passphrase offline; without them backups cannot be restored.
- **Alert delivery.** `lf check` prints one plain line per problem; send its output from a timer
  wherever you like. The outbound mail layer is available under **Settings → Instance → Mail**
  (and `lf mail test <address>`), but alert delivery by email is not wired to `lf check` yet.
- **Metrics scraper token.** If Prometheus scrapes from another host, or from any HTTPS deployment,
  set `LF_METRICS=on` and `LF_METRICS_TOKEN`, and send `Authorization: Bearer <token>`.
- **Stripe keys and webhook secret.** Keep the Stripe secret key, webhook signing secret, and price
  ids in the same env file outside the repository. See [Billing with Stripe](#billing-with-stripe).

## Mail and sending domains

The hosted service sends through Lettermint, an EU-only provider, over SMTP with TLS. Lettermint is
listed as a sub-processor in the privacy policy. Open and click tracking are off by default there;
confirm they stay off in the Lettermint project settings — this service never adds tracking pixels,
click tracking, or link rewriting, and links in mail are plain links to the instance. No provider
credentials belong in the repository or logs; put `LF_SMTP_*` in the hosted env file (or save them
as the instance admin under **Settings → Instance → Mail**, where the password is encrypted with
`LF_SECRETS_KEY`). Keep the global per-kind hourly cap (`LF_MAIL_GLOBAL_HOURLY_LIMIT`, default 100)
in place so one sender cannot burn the provider's reputation through many addresses.

Use a dedicated sending domain or subdomain (for example `mail.example.net`) and add these records
at the DNS provider. Replace the placeholders with the names and keys your provider shows you:

```dns
; SPF: the provider's include plus your domain; ~all during rollout, then tighten if you can.
example.net.                    TXT  "v=spf1 include:mail.example.net ~all"

; DKIM: the selector and public key from the provider's domain settings.
lf2026._domainkey.example.net.  TXT  "v=DKIM1; k=rsa; p=REPLACE-WITH-PROVIDER-PUBLIC-KEY"

; DMARC: reports to an address you read. Start with p=none or quarantine, then tighten to reject.
_dmarc.example.net.             TXT  "v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@example.net; adkim=s; aspf=s"
```

If the provider asks for a custom MAIL FROM or bounce domain, add the CNAME/TXT records it shows
there too, and verify the sending domain in the provider before sending real mail. For editions by
email, make sure the provider signs `List-Unsubscribe` and `List-Unsubscribe-Post` with DKIM;
Gmail and Yahoo require both to be DKIM-signed for one-click unsubscribe to work. Edition mail has
its own hourly cap (`LF_MAIL_EDITION_HOURLY_LIMIT`, default 1000) separate from
`LF_MAIL_GLOBAL_HOURLY_LIMIT`; readers over the cap are deferred to later hours, and deferred sends
give up after `LF_MAIL_EDITION_MAX_AGE_HOURS` (default 12). Only a 5xx refusal at `RCPT TO` turns a
reader's edition mail off; auth, MAIL FROM, and DATA failures are operator errors and leave reader
settings alone. Check the
provider's tracking settings, send a test under **Settings → Instance → Mail** (or
`lf-entrypoint lf mail test <address>`), and inspect the received source for pixels or rewritten
links. Mail records live in `mail_send` for 30 days without message content, and account deletion
removes that account's records.

## Inbound mail (newsletter forwarding)

The hosted service can run its own MX for readers' private forwarding addresses (#23): no inbound mail
provider sees a reader's mail. It is **optional and off by default**: the normal `compose.yaml` and
Caddyfile have no inbound variables, no mail service, and no port 25, so an existing deployment is
unchanged. The `inbound` service lives in the override `deploy/hosted/compose.inbound.yaml`. It is the same
image as the core, started as `lf-entrypoint inbound`; it receives mail on port 25, asks the core which
addresses are active, and posts each accepted message to the core. See [ARCHITECTURE.md](../ARCHITECTURE.md)
for the design.

**Turn it on** (after the decisions below): put `LF_INBOUND_DOMAIN`, `LF_INBOUND_MX_HOST`, and
`LF_INBOUND_TOKEN` in `LF_ENV_FILE`, list the override after the base file, and deploy:

```sh
export LF_COMPOSE_FILE=deploy/hosted/compose.yaml:deploy/hosted/compose.inbound.yaml
LF_ENV_FILE=/etc/lightcone-forest/env deploy/hosted/deploy.sh        # backup.sh and restore.sh read LF_COMPOSE_FILE too
# or by hand: docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml -f deploy/hosted/compose.inbound.yaml up -d
```

The scripts accept a colon-separated list in `LF_COMPOSE_FILE` (or in the env file). The bridge restarts
until it has a certificate: once Caddy has obtained the one for the MX host (look for it in
`docker compose ... logs caddy`), run `LF_ENV_FILE=... deploy/hosted/sync-mx-cert.sh` (below). **Turn it off**
by removing the override from `LF_COMPOSE_FILE` and the three variables, then `up -d --remove-orphans`.

**Decide and provide before the first deploy:**

- **The inbound subdomain**, for example `in.example.net`: a subdomain of the service's domain that
  holds nothing else, because it will get MX records. Set it as `LF_INBOUND_DOMAIN`. Reader addresses
  look like `random-characters@in.example.net`.
- **The MX host**, for example `mx.example.net`, a name for this server's mail port. Set it as
  `LF_INBOUND_MX_HOST`. It must differ from `LF_DOMAIN`.
- **The inbound token**, 32 or more random characters (`openssl rand -base64 32`), as
  `LF_INBOUND_TOKEN`. The core and the bridge share it; it opens the bridge's two core endpoints and
  nothing else.
- **DNS records** at your DNS provider, with the server's real addresses:

  ```dns
  ; Mail for the inbound domain goes to the MX host.
  in.example.net.     MX   10 mx.example.net.

  ; The MX host's address. An MX target must be an A or AAAA record, not a CNAME.
  mx.example.net.     A      203.0.113.10
  mx.example.net.     AAAA   2001:db8::10
  ```

  Add the AAAA record only if the server really accepts IPv6 connections on port 25, including
  through Docker. Keep a reverse DNS (PTR) record for the server's address pointing at
  `mx.example.net`; some senders check it. Do not add SPF, DKIM, or DMARC for the inbound domain: it
  never sends.
- **Port 25 open** to the world, in the firewall and with the hosting provider. Many providers block
  inbound or outbound port 25 on new accounts and need a request to lift it. Inbound mail needs
  only inbound 25. Compose publishes the host's port 25 to the bridge's 2525, so nothing else on the
  host can use 25.
- **The TLS certificate.** Caddy obtains and renews the certificate for `LF_INBOUND_MX_HOST` (the
  override mounts `Caddyfile.inbound`, a site block that serves only a 404; it needs ports 80 and 443).
  Caddy keeps the private key readable by root only in its own data volume, and the bridge must not see
  that volume. So `deploy/hosted/sync-mx-cert.sh` copies just the MX host's certificate and key into a
  volume of the bridge's own (`mx_cert`), owned by the bridge's unprivileged user (UID 10025), with the
  key at mode 0400, using a throwaway container with no network that mounts Caddy's volume read-only.
  A new pair is first checked (the key must match the certificate; python3's `ssl` module does it), then
  written into a new release directory, and `current` is switched to it by one atomic rename, so the bridge
  never sees half of a renewal, also after a crash. The previous release is kept and older ones removed;
  two syncs at once take turns (`flock`); a pair that does not check out changes nothing. The UID is fixed
  in the script and in `compose.inbound.yaml`, not a setting. It does nothing when the files are unchanged. Run it once by hand after Caddy has the certificate,
  then daily with the systemd units in `deploy/hosted/systemd/` (edit the two paths and
  `systemctl enable --now lightcone-mx-cert.timer`) or cron; Caddy renews about 30 days before expiry,
  so daily is plenty. The bridge reads `/mx-cert/current/mx.crt` and `mx.key`, resolves `current` once so both
  come from one release, and at every STARTTLS notices a switch (or changed files) and loads the new pair
  without a restart; if a pair does not load it keeps the old one and logs `tls-reload`. It refuses to start
  if the pair is missing or mismatched, so it restarts until the first copy.
  Senders use STARTTLS opportunistically and most do not check the certificate, but offer one.
  The bridge runs as UID 10025 with a read-only root filesystem, no capabilities,
  `no-new-privileges`, 256 MB of memory (the container limit; under the worst mix of hostile messages I could
  build the bridge peaked at about 160 MB, see below) and 128 processes; container port 2525 needs no privilege, and the
  host's port 25 is published to it.

**Check it** after deploying (from another machine, with a throwaway address on the inbound domain):

```sh
dig +short MX in.example.net            # 10 mx.example.net.
dig +short A mx.example.net
openssl s_client -starttls smtp -connect mx.example.net:25 -servername mx.example.net </dev/null
# EHLO should list STARTTLS and SIZE 10485760, and no AUTH. An unknown address is refused at RCPT:
#   RCPT TO:<nobody@in.example.net>   ->   550 5.1.1 Mailbox unavailable
```

Then create an address on Sources → Newsletters and forward a test newsletter to it.

**Limits** (the defaults; every one has an `LF_INBOUND_*` setting, listed in
[bridges/inbound/README.md](../bridges/inbound/README.md)):

| Limit | Default |
|---|---|
| Message size (advertised with `SIZE`); bytes dropped inside an over-long line count, and past this plus 4 MiB the connection is closed | 10 MB |
| Recipients per transaction | 1 (a second distinct RCPT gets `452 4.5.3`; the sender retries it in a new transaction) |
| Bytes of messages in flight, all connections | 32 MB (`452` at DATA, or `421` and close mid-message) |
| Messages parsed at once, and raw bytes of them | 2, and 10 MB (a larger message is parsed alone); parsing needs about ten times a message's size in memory |
| MIME parts, nesting depth, header lines, and bytes per header block | 200, 8, 500, 100,000 (over any: `554 5.6.0`, nothing posted); checked before the message is parsed |
| Message text line | 4096 bytes (`554`); command line 1024 bytes (`500`); a NUL byte (`554`) |
| Connections at once, and per client address | 25, and 3 (`421` over the limit) |
| Idle between commands, idle while receiving a message, and the whole message (one absolute deadline) | 60 s, 60 s, 300 s |
| STARTTLS handshake, and the whole connection | 30 s, 30 min |
| Unknown recipients, and refused commands, per connection | 10, 20 (then `421` and close) |
| Address answers from the core remembered | no "yes" is ever kept (asked at every RCPT); a "no" for 10 s |

**Memory.** The container limit is 256 MB. The wire bytes of messages being received or handled are
counted against the in-flight budget (32 MB). Parsing is what multiplies a message in memory (about ten
times its size for a large HTML or header-heavy message, measured), so it is limited separately: two
messages and 10 MB of raw text at a time, after a cheap check of the MIME structure that refuses a
message with too many parts, too deep nesting, or too many headers before anything is built. The two
budgets and `MALLOC_ARENA_MAX=2` (set by the entrypoint and in compose) give the peaks measured with
`bridges/inbound/test/stress_memory.py`: 25 connections sending near-10 MB hostile messages of five kinds at
once, **132 to 162 MB** (six runs); 25 connections of 10 MB one-character lines **82 MB**; 25 connections
of 20,000-part messages **53 MB**. Resets and `421` for the largest messages in these floods are the
budget doing its job. Raise the container limit before raising any of these limits.

**What is stored, and for how long.** Nothing of a message is stored by the bridge, which keeps it in
memory until the core has it. For each message received at a forwarding address the core keeps the
sender, subject, and time, the last 10 per address, for 7 days, and for a message that looks like a mail
service's forwarding confirmation also its text (up to 4000 characters), so the reader can find the
code. They are visible only to that workspace and go when the address is rotated or turned off, when
the workspace is deleted and after 7 days (hourly maintenance). A newsletter itself becomes an
ordinary personal item with the rest of the reader's data. Reply codes and counts are logged per
connection; no address, subject, content, or client address is.

**Monitor.** `docker compose logs inbound` shows one JSON line per connection with reply codes. Many
`451` replies with `core-error` lines mean the bridge can't reach or authenticate to the core: check
that `LF_INBOUND_TOKEN` is the same in both and that the core is healthy. A client that opens
connections and sends nothing shows as outcome `timeout`. A `421` outcome `limit` means a limit was
hit.

**Rotate the inbound token** by changing `LF_INBOUND_TOKEN` in the env file and running
`deploy/hosted/deploy.sh` (or `docker compose ... up -d` with both files) so the core and the bridge restart
with it. Mail that arrives meanwhile gets a `451` and is retried by the sender.

**Turn forwarding off** by removing the override from `LF_COMPOSE_FILE` and `LF_INBOUND_DOMAIN` from the
env file, then `up -d --remove-orphans`. The section disappears from the page and the endpoints answer
404; existing addresses and their rows remain and work again if the setting returns.

**Addresses.** An address is matched exactly, ignoring case. A plus-tagged address (`name+tag@domain`) is
not an alias of `name@domain`: it is refused with `550`, since a forwarding address is a random secret
and nothing should reach it by adding to it.

## The demo edition

The public demo is one workspace built from shared sources, read without an account at `/demo`.
It is off by default on every install, hosted or self-hosted, and `/demo` is a 404 until you turn
it on under **Settings → Instance → Demo edition**.

Create it once from the core container:

```sh
lf-entrypoint lf demo init
lf-entrypoint lf demo init --pack science --timezone Europe/London
```

`lf demo init` is safe to run again: it changes nothing when the workspace is already there. It
creates the workspace with the first free slug from `demo`, `demo-2`, and so on (`lf demo init`
first, or an existing workspace named Demo first, both get a free slug), and gives it no sign-in
account. A minimal non-login owner (handle `demo`, no email or password) exists only because the
job pipeline records who requested a run and the scheduler needs a member to run as. Database
triggers make that real: a `login_identity`, `user_session`, or `setup_token` for the demo is
refused, as are any additional `app_user` or `membership`, and `lf users invite` /
`lf admin create-user` refuse the demo workspace with "That is the demo workspace. It has no
sign-in." The workspace is subscribed to Hacker News and one starter pack chosen with `--pack`
(default `tech-news`; the pack ids are `tech-news`, `science`, `open-source`, `ai-policy`,
`climate`, `cybersecurity`, and `world-news`; `--pack tech` is accepted as a unique prefix). Its
time zone is `UTC` unless `--timezone` is given, and it has a daily schedule at 06:00 in that
zone.

**Turn it on and off.** Under **Settings → Instance → Demo edition**, choose the demo workspace
and save. That writes the instance setting `demo.workspace_id`; choosing **Off** removes it and
`/demo` answers 404 at once. Existing editions stay in the database when it is off. The console's
overview shows the demo workspace separately from accounts and links to the setting.

**What it serves.** `/demo` shows the latest edition, `/demo/YYYY-MM-DD` shows any past day, and
`/demo/YYYY-MM-DD/left-out` is its "What was left out" page. "Why is this here?" works from the
stored trace. The edition layout and design system are unchanged apart from a slim demo bar with a
"Make your own edition" button linking to `/signup` (or `/waitlist` when waitlist mode is on),
repeated at the foot of the edition, and read-only feedback controls that explain what each would
do in a reader's own edition. The seven-day strip shows on every demo page, and a past day's
dateline carries its previous day. There is no sign-in, no cookie, no CSRF, no tracking, and
nothing under `/demo` accepts a POST.

**What it costs.** The demo follows only shared sources: Hacker News and the pack's public feeds.
Shared items are fetched and summarised once for every workspace, so the demo's cost depends on
whether other readers already follow the same sources. On a warm instance, where another reader
has already followed the same pack and the HN day is already complete, a full daily run adds 0
model calls and 0 feed polls. On a cold day, the demo pays the shared work for its sources: about
one `article_summary` chat call per new pack article, one `discussion_summary` chat call for each
Hacker News story whose discussion is summarised, plus batched embedding calls and the feed polls.
Token use depends on article and discussion length; it appears as shared usage, attributed to no
workspace, on the console's usage page. Shared summaries are recorded with no workspace, never
once per demo reader. The public pages never call a model or start a run.

**Serving under load.** Each edition page is rendered once and cached in memory in an LRU cache
with a 32 MiB byte cap and at most 200 pages, keyed by the edition's workspace, id, last change
(`updated_at`), sign-up target, public base URL, and the recent days in the strip. `?why=` never
becomes a cache key: an id that is present in the cached page is patched open at send time, and
junk values are ignored. A repeat or a burst of requests is answered from cache with `ETag`,
`Last-Modified`, and `Cache-Control: public, max-age=60`, and matching revalidation gets a 304.
The per-request query reads only `id`, `workspace_id`, `period`, `updated_at`, the time zone, and
the last seven days; the stored HTML and trace are read only on a cache miss.

**Privacy and crawlers.** Nothing about a visitor is stored, and no response under `/demo` sets a
cookie. The demo follows the instance's **Search indexing** setting (`LF_SEARCH_INDEXING`
overrides it), which has three values. **Off** (the default) serves the deny-all `robots.txt`,
`X-Robots-Tag: noindex, nofollow`, and the robots meta tag on `/demo` too. **Only the public demo
edition** lets search engines index only the demo's clean HTML pages under `/demo` and nothing
else: `/robots.txt` allows `/demo$`, `/demo/`, and `/static/` and disallows the rest, the clean demo
pages omit `X-Robots-Tag` and carry a `<link rel="canonical">` to their clean URL, and every other
response (reader pages, sign-in, Settings, the API, feedback links) keeps `noindex, nofollow`.
Demo URLs with a query string, such as `?why=`, other demo-shaped paths such as `/demo-x`, and
the demo's placeholder before any edition exists stay `noindex`, and while the demo is off its
404 responses are not indexable either. An unrecognised or empty `LF_SEARCH_INDEXING` value fails
closed to Off. **Everything** keeps the older allow-all behaviour: no `/robots.txt`
(404) and no header or meta tag. Old saved boolean values still mean Off (`false`) and Everything
(`true`). The robots meta tag is emitted at send time rather than baked into the cached page, so
turning indexing on or off makes `/demo` indexable or not immediately, and a cold start's first
response still matches the header until the indexing cache is warm; see the note in
[self-hosting.md](self-hosting.md#crawlers-and-search-indexing).

`LF_SOURCE_URL` sets the app footer's corresponding-source link. It must be an HTTPS URL
without credentials; invalid values fall back to the running release's source link with a
startup warning. Set it when running modified code.

**What it refuses and what it skips.** Database triggers refuse personal sources, personal items,
social accounts, mailboxes, forwarding addresses, and device/feed tokens on the demo workspace,
subscriptions to anything but shared sources, any sign-in account/session/setup token or extra
user/membership, and reader content (`preference_event`, `interest`, `interest_proposal`,
`interest_job`, `text_mute`). The `is_demo` marker itself cannot be changed after creation.
Operator comp and plan actions also refuse the demo workspace. Billing lapse never pauses or
deletes it, quota limits never refuse its build, the console's reader and pending-consent counts
leave it out, and the signup cap and unverified-account purge ignore it. Account deletion never
treats the demo workspace as a sole workspace, so it cannot delete it.

## Billing with Stripe

Billing is built into the same core and ships in the same AGPL image. It is **off unless all three
are true**: the hosted `billing` feature is on under **Settings → Instance**, and both
`LF_STRIPE_SECRET_KEY` and `LF_STRIPE_WEBHOOK_SECRET` are set in the environment. With any one
missing, the Billing page, navigation link, notices, and console billing controls do not appear and
the core never calls Stripe. Price ids and the API base URL also come from the environment only;
no Stripe value is stored in the database. If `LF_STRIPE_API_BASE` is set it must be HTTPS, except
for a loopback test server; leave it unset in production (the default is Stripe's public API).

### Set up Stripe (test mode first)

Start in **test mode** in the Stripe dashboard; use a separate staging env file and staging domain
so live keys never touch staging.

1. **Product and prices.** Create one product for the hosted workspace subscription with two
   recurring prices: monthly and yearly. The app never contains amounts; it only refers to price
   ids. Copy their ids into the env file as `LF_STRIPE_PRICE_MONTHLY` and `LF_STRIPE_PRICE_YEARLY`
   (either or both may be set; when both are set Billing offers a monthly/yearly choice).
2. **Environment.** Put these in the env file, mode `0600`, outside the repository:
   `LF_STRIPE_SECRET_KEY`, `LF_STRIPE_WEBHOOK_SECRET`, `LF_STRIPE_PRICE_MONTHLY`,
   `LF_STRIPE_PRICE_YEARLY`. Do not put them in saved settings, a repository file, a test fixture
   that looks real, or anywhere they could be logged. The app never writes them to the database
   or error records, and job payloads carry only workspace and Stripe ids.
3. **Webhook endpoint.** Add `https://<LF_PUBLIC_BASE_URL>/api/v1/stripe/webhook` in the Stripe
   dashboard (Developers → Webhooks) and subscribe it to exactly:
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.paid`
   - `invoice.payment_failed`

   Copy the endpoint's signing secret into `LF_STRIPE_WEBHOOK_SECRET`. Other event types are
   acknowledged with 200 and ignored. Set the webhook endpoint's **API version** in the Stripe
   dashboard to `2025-03-31.basil`, the same version the app pins with the `Stripe-Version` header
   on every API request. The app parses that version's object shapes: subscription billing periods
   come from `items.data[].current_period_end` and invoice subscription links come from
   `parent.subscription_details.subscription` (with fallbacks for older payloads). The endpoint is
   POST only, has a 256 KB body limit, skips sessions and CSRF, checks `Stripe-Signature` against
   the raw body (HMAC-SHA256 of `t.payload`, a five-minute tolerance, and every `v1` value tried),
   and records each event id so a replay is a no-op. For subscription events it fetches the current
   subscription from Stripe rather than trusting the event copy. Each sync reserves a per-workspace
   `sync_seq` under the workspace advisory lock, fetches outside any database transaction (bounded
   by the HTTP timeout), and writes only if its sequence is greater than `applied_seq`; an accepted
   write sets `applied_seq` to that sequence. A reservation that is ignored (a late older
   subscription or a 404) or fails does not advance `applied_seq`, so it cannot block an older
   in-flight valid sync. The event id is inserted with `on conflict do nothing` only after the sync
   has applied, been superseded (`applied_seq` already at or above its sequence), or been ignored for
   a definite reason; an event-id conflict at write time never skips the apply. Out-of-order events
   therefore cannot move state backwards, and concurrent duplicate deliveries still apply once.
   Keep the host clock synchronised (NTP): a clock more than five minutes off makes signatures fail
   with 400.
4. **Customer Portal.** In the Stripe dashboard under Billing → Customer portal, enable updating
   payment methods and cards, and allow customers to cancel their subscriptions. Choose cancel at
   the end of the billing period; the app keeps the workspace active until the period ends and then
   follows the lapse steps. The portal handles cards and invoices on Stripe's pages; no card data
   touches Lightcone Forest. The app passes the return URL (`/settings/billing`) when it creates a
   portal session, so set no fixed return URL here unless Stripe asks for one.
5. **Stripe Tax.** Enable Stripe Tax in the dashboard, set the business origin address and add
   the tax registrations that apply (for example VAT in the EU and sales tax where required).
   Checkout is created with `automatic_tax[enabled]=true` and
   `billing_address_collection=auto`, so Stripe collects a billing address only where tax rules
   require one and saves it on the customer with `customer_update[address]=auto`. The app sends
   Stripe only the account's email address and the workspace id (as metadata on the customer,
   Checkout session, and subscription); it never sends a reader's name or postal address, and never
   card data.
6. **Turn it on.** Under **Settings → Instance**, set Billing to on (or `LF_BILLING=on`), restart
   the core if you changed the env file, and open **Account → Billing** while signed in as a
   reader. Check the Billing page, a test-mode Checkout, the Customer Portal, and a test webhook.
   Turning billing on never blocks every existing workspace at once: the first moment is recorded
   in `instance_setting` as `billing.started_at`, instance admins' workspaces are comped
   automatically (logged as `billing_comp` with the note `automatic: instance admin`), and
   workspaces with no billing state start the trial (or use the free beta if one is set) from the
   moment they are first seen with billing enabled. If neither a trial nor a free beta is
   configured, they start grace from that moment so they can still make editions while they
   subscribe. The fallback also runs per workspace when its billing is read (so a workspace created
   during a period when billing was off, for example a config outage, is not blocked when billing
   is restored) and the hourly maintenance job sweeps any workspaces still without billing state;
   normal run checks do not sweep every workspace. New workspaces created while billing is on with
   no trial or free beta start as not subscribed. The staging run must use test mode only. Set `LF_PUBLIC_BASE_URL` to an HTTPS URL
   before going live: the core logs a warning when billing is on and the base URL is not HTTPS,
   because Checkout and Portal return there.

### Operator settings and console

**Settings → Instance → Billing** sets the operator controls, all stored in `instance_setting` and
recorded in the instance setting history:

| Setting | Default | What it does |
|---|---|---|
| Paid plan | `hosted` | Quota plan assigned while a subscription is active, or during a comp, free beta, or trial. Create or edit it with `lf plans`. |
| Grace period | 14 days | Editions are still made; the first lapse mail is sent. |
| Paused period | 60 days | No new manual or scheduled runs start; readers can still sign in, read old editions, and export. |
| Deletion warning | 7 days | Sent this many days before deletion (counted back from the end of the paused period). |
| Free beta until | off | Everyone is free until the start of this UTC date. Workspaces with no billing state get the free beta from the moment they are first seen with billing enabled. |
| Trial days | 0 (off) | New workspaces created while set get a trial of this many days; workspaces with no billing state start the trial when first seen with billing enabled. Choose either a free beta date or trial days, not both. |

The operator console (`/admin`) shows the billing configuration, free beta/trial setting, and the
number of failed `billing_cleanup` jobs in the last 24 hours, and each account page shows its
workspace's billing state, dates, and Stripe ids, with no card data. The account page has **Comp
workspace** and **Remove comp**: comping makes a workspace free with no Stripe subscription. Comp
clears the subscription fields but keeps the workspace's Stripe customer id, schedules an active
subscription to cancel at period end and keeps the Stripe customer so invoice and tax history stay
at Stripe; removing the comp and subscribing again reuses that customer, and later deletion of the
comped workspace queues the cleanup job that deletes the customer. Late Stripe events for a comped
workspace's old subscription are recorded but never overwrite its state. Comp, uncomp, and
automatic admin comps are recorded in the action log.

On the Billing page an active subscription says **Renews on** or **Ends on** according to its
cancel-at-period-end flag. Incomplete and incomplete-expired subscriptions count as not subscribed
and do not start grace unless the workspace was previously active or already had a lapse. Any
workspace member can open the Customer Portal and cancel (fine for single-owner workspaces; note if
shared workspaces become common).

Lapsed payment runs from the hourly maintenance job: grace, paused, deletion warning, then deletion
through the same account-deletion code path as `lf account delete`, with the deletion ledger record
(it never goes straight to deletion). Each step queues one mail for every active, verified member
through the mail module and shows a plain notice on Today and Billing; maintenance is idempotent and
safe if it runs late. The grace mail has payment wording for a real payment lapse and free-period
wording (“The free period … has ended”, with a Subscribe link) for a trial, free beta, or the
no-billing-state fallback. The three lapse mail kinds are critical account-state notices: they are
exempt from the global per-kind mail cap (the per-recipient limit stays), and a step is marked
notified only in the same transaction that queues its mail, so a failed queue (for example SMTP not
configured or a cap) is retried on the next run. A workspace with no verified, unsuspended
recipient does not fail every hour: one operator `error_event` (`billing-mail-no-recipient`) is
recorded, the step still advances, and deletion still requires the deletion-warning step to have
been recorded. Non-mail maintenance errors are counted separately from mail failures. “Queued”
means written to the mail queue, not delivered: a later permanent SMTP failure does not stop the
lapse steps or deletion. A very late run skips the grace mail and sends the paused notice instead.
Paying in the Customer Portal returns the workspace to active at once when Stripe sends the update.

Before deletion, the maintenance run re-checks the workspace inside the deletion's own
transaction with the billing row locked `FOR UPDATE`: it must still be in the deletion-due step and
past its deadline, and it makes read-only Stripe checks: the stored subscription id is fetched, and
the customer's subscriptions are listed by `customer_id` so a newer active subscription whose
webhook never got linked still rescues the workspace. If Stripe says a subscription is active or
trialing, the workspace is synced and recovered instead. If Stripe cannot be reached (or is not
configured), deletion is postponed and retried on the next maintenance run; it never deletes on an
unknown answer. The deletion transaction holds the workspace lock and row locks across those
read-only Stripe calls (up to two 10 s request timeouts, about 20 s total), so webhooks for that
workspace wait boundedly; acceptable at this volume. A run already queued or running when a workspace pauses keeps going (the check is at
run start), and ingest and inbound mail stay open for paused workspaces, so a paused workspace can
keep filling storage for up to 60 days.

Deleting a workspace or account queues a `billing_cleanup` job: for a deletion it cancels the
Stripe subscription immediately (asking Stripe to invoice any final unbilled amount now) and then
deletes the Stripe customer; for a comp it schedules cancellation at period end and keeps the
customer (a later deletion of the comped workspace queues the deletion cleanup using the retained
customer id). The deletion transaction never waits on Stripe. If Stripe is unreachable or not
configured, the job throws a fixed error code (`stripe-not-configured` when not configured) and
retries, keeping failed-job records visible in the console; no secret appears in job payloads, logs,
or error records. Customer creation is serialised per workspace with an advisory lock and uses a
deterministic key `lf-customer-<workspaceId>-<creation counter>` so a retry after a failed commit
reuses the same customer; this lock is held across the Stripe create call (bounded by the timeout),
which is acceptable at this volume. Stripe keeps its own invoice and tax records according to
Stripe's retention policies; the app stores none of them. Processed Stripe event ids are kept 30
days and purged by maintenance.

## Legal documents and consent

Publish the hosted terms of use and privacy policy under **Settings → Instance → Legal**. Enter a
version string for each document (free text such as `2027-01-15`) and the HTTPS URL where the
published document lives. Leave all four fields blank to turn consent off; a self-hosted install
that leaves them blank never shows the checkbox, the notice, or a console count, and records
nothing. `LF_TERMS_URL` and `LF_PRIVACY_URL` are no longer read; the core logs one startup warning
if either is still set in the environment.

**Publishing a new version.**

1. Publish the updated document at its URL first.
2. In **Settings → Instance → Legal**, change that document's version string (and its URL if it
   moved). Set both documents and both URLs, or leave all four blank; a partial save is refused.
3. Save. Every signed-in reader who has not accepted the new version is blocked on their next
   page load by a full-page notice that links the changed document, with one **Accept and
   continue** action and quiet links to export their data, delete their account, sign out, or open
   the document. Admins keep working but see the notice as a banner and can accept from
   `/consent`.
4. Watch the count under **Operator console → Legal consent**; it shows how many active
   non-admin readers have not accepted the current versions. Each account page shows the exact
   accepted versions and dates.

Acceptance records one row per document in `consent_record`: the account, `terms` or `privacy`,
the current version and the time. No IP address and no user agent are stored. Older records are
kept as history, included in the reader's export (`consent.json`), and deleted with the account.
The last 12 legal setting changes also appear in **Settings → Instance → Recent changes**.

**What is refused while a reader owes acceptance, and what is exempt.** Web pages show the
notice, POSTs are refused with 403, and `POST /api/v1/ingest` refuses a reader's personal or
device tokens with `451 {"error":"consent_required"}`; the browser extension keeps its queue and
shows "Accept the updated terms in Lightcone Forest" until the reader accepts. Service tokens for
shared sources have no reader and are unaffected. These endpoints stay exempt:

- `/feeds/:token/*` (read-only editions feed, the reader's own content);
- `/unsubscribe/edition/:token` (turning edition mail off must always work);
- `/f/:token` (signed feedback links in mail);
- inbound mail (`/api/v1/inbound/*`), the Stripe webhook (`/api/v1/stripe/webhook`), health, and
  metrics (`/healthz`, `/readyz`, `/metrics`).

Scheduled editions and edition mail keep running for a reader who has not accepted.

## First deploy

```sh
export LF_ENV_FILE=/etc/lightcone-forest/env
deploy/hosted/deploy.sh
```

On a first deploy there is no `db` container yet: `deploy.sh` prints a notice and skips the pre-deploy
backup, then pulls and starts the stack. The core entrypoint bootstraps the database roles, runs
migrations and starts the core. On later deploys `deploy.sh` always backs up first.

On an empty database the core prints a one-time setup link to its log:

```sh
docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml logs core
```

Open it within 24 hours, create the workspace and the instance admin, then set the model endpoints
under **Settings → Models**. The setup link is a bearer token printed on starts until the first
account exists; retrieve it, then finish setup (or rotate/clear the container logs). Docker's local
log driver caps size, not age, so do not leave setup logs around.

## Deploy

```sh
export LF_ENV_FILE=/etc/lightcone-forest/env
deploy/hosted/deploy.sh
```

`deploy.sh`:

1. takes and ships an encrypted, timestamped backup with `backup.sh` (it stops if that fails);
2. records the newest applied migration name before the deploy;
3. runs `docker compose pull` and `docker compose up -d --remove-orphans`; the core entrypoint
   bootstraps the database roles, runs migrations, and starts the core;
4. waits until `/readyz` answers, for `LF_DEPLOY_READY_TIMEOUT_SECONDS` (default 180; raise it for a
   long migration);
5. prints the schema version before and after, and says plainly when a migration ran.

Afterwards, open `https://<LF_DOMAIN>/admin` and check the operator console: accounts, queue, runs,
feeds, errors, storage.

## Roll back

**If no migration ran** (the deploy script prints the same schema version before and after):
change `LF_IMAGE` in the env file to the previous tag, then recreate the core and wait for
`/readyz`:

```sh
docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml up -d --no-deps core
docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml exec -T core \
  node -e "fetch('http://127.0.0.1:47801/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
```

**If a migration ran**, the previous image will not start on the new schema: the migrator refuses an
older image that lacks an applied migration (`corrupted migrations: previously executed migration …
is missing`) and the entrypoint exits. There is no skip-migrate switch. Restore the backup taken by
`deploy.sh` just before the deploy with `restore.sh` (below). That loses everything written between
the backup and the rollback, so mention that in any reader notice.

How to know whether a migration ran: the deploy output prints `Schema before: …; after: …`. A
changed value means at least one migration ran. You can also read the newest row in
`lf.kysely_migration`.

## Back up

```sh
export LF_ENV_FILE=/etc/lightcone-forest/env
deploy/hosted/backup.sh
```

The script streams `pg_dump -Fc` straight into `gpg` public-key encryption (no plaintext dump touches
disk), and writes ciphertext under the **absolute** `LF_BACKUP_DIR` (the scripts refuse a relative
path; the example uses `/var/lib/lightcone-forest/backups`):

- `daily/lf-YYYY-MM-DDTHHMMSSZ-PID.dump.gpg`: timestamped with the dump start time, so a later
  deploy never overwrites the pre-deploy backup; kept for 14 days;
- `weekly/lf-YYYY-Www-YYYY-MM-DDTHHMMSSZ-PID.dump.gpg`: one backup per ISO week (the newest; an
  earlier copy from the same week is removed on each run), with the dump start time in its name,
  kept for 4 weeks (28 days);
- `ledger/lf-YYYY-MM-DDTHHMMSSZ-PID.log.gpg`: the deletion ledger (account ids only) encrypted to
  the same public key on every run when the ledger is enabled; kept for 35 days.

Encrypted files are `0600`. The script prunes local files by age, removes `.tmp` files older than a
day (its own partial files are cleaned by a trap on exit), then copies daily, weekly, and ledger
files off-site: with `rsync` **without `--delete`** for an SSH or local directory target, or with
SigV4 signed `curl` PUTs for an `s3://bucket/prefix` target. For S3, daily and ledger files are
uploaded under their prefixes and skipped when an existing object has the same size; weekly files
are uploaded only when no object for that ISO week exists yet (checked with a signed ListObjectsV2
GET). Each PUT sends `Content-MD5` and an explicit `x-amz-content-sha256`, then a HEAD confirms the
size and MD5 ETag. It only then writes the time of the last good backup to `last-good` (mode `0644`
in a `0755` directory, mounted read-only into the core as `/app/var/backups/last-good`). `lf check`
reads that stamp. An upload failure leaves the stamp alone and exits non-zero.

**Pruning off-site (SSH or local directory target).** On an SSH or local directory target the backup
script only copies (rsync without `--delete`), so run the prune script on the backup target from its
own timer, for example daily:

```cron
15 4 * * * /usr/local/bin/prune-offsite.sh /srv/lightcone-backups
```

Copy `deploy/hosted/prune-offsite.sh` to the target (it needs only bash and `find`). It keeps 14
daily files, one weekly file per ISO week (the newest) for 4 weeks, 35 days of ledger copies, and
removes temp files older than a day. For a B2 bucket, use the bucket lifecycle rules below instead;
`prune-offsite.sh` is not used there.

**Retention and deleted accounts.** The 30-day deletion promise (#28) allows a deleted account to
survive only until backups expire. Daily backups are kept 14 days and weekly backups 28 days, so a
deleted account can survive in backups for at most **28 days**, provided the backup job keeps
succeeding and off-site retention stays in place: `prune-offsite.sh` running on an SSH/local target,
or the B2 lifecycle rules configured below with Object Lock protecting the bucket's history. On B2
without Object Lock, a compromised `writeFiles` key can hide objects and the lifecycle rules then
delete the hidden versions; see the B2 section. When backups fail, old files are not pruned;
`lf check` warns after 26 hours without a good backup.

The hosted compose turns on the deletion ledger with `LF_DELETION_LEDGER_FILE=var/deletions.log`
in the state volume; it is **off by default** for self-hosters (opt in by setting
`LF_DELETION_LEDGER_FILE`). It holds only UTC times and account ids, no emails. Ledger entries are
kept for **35 days**, longer than the 28-day backup retention, so a retained backup cannot outlive
the record of a deletion made after it. Backup copies of the ledger live under `ledger/` locally
and off-site, encrypted with the same public key. If a ledger write fails, the deletion still
succeeds for the reader; the core records `deletion-ledger-write-failed` and `lf check` reports it
for 7 days, since a restore could bring that account back.

Run the backup from a host timer, for example a daily root crontab entry at 03:15:

```cron
15 3 * * * LF_ENV_FILE=/etc/lightcone-forest/env /opt/lightcone-forest/deploy/hosted/backup.sh >>/var/log/lightcone-backup.log 2>&1
```

Only encrypted files leave the server. The database password and `LF_SECRETS_KEY` are not in the
dump, but keep a separate offline copy of the env file secrets: without `LF_SECRETS_KEY`, saved
mailbox and social credentials and model API keys cannot be read; without `LF_LINK_SECRET`, old
feedback links stop working.

To read the last-good stamp by hand:

```sh
cat /var/lib/lightcone-forest/backups/last-good
docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml exec -T core \
  cat /app/var/backups/last-good
```

To check a backup decrypts (on the machine that holds the offline private key):

```sh
GNUPGHOME=/path/to/offline-key gpg --decrypt lf-YYYY-MM-DDTHHMMSSZ-PID.dump.gpg | head -c 16 | xxd
```

**When `lf check` says `backup old`:** check the backup timer's last output and exit code; check the
server has free disk and the off-site target is reachable (with the cron user's SSH key, or the B2
keys and endpoint); check the public key for `LF_BACKUP_GPG_RECIPIENT` is still in the server
keyring (fingerprint unchanged); then run `backup.sh` by hand and read its error. Existing backups
are untouched by a failure. If the stamp file is missing or unreadable, check its path and
permissions (`0644` in a `0755` directory).

### Off-site backups on Backblaze B2

Backblaze B2 offers an S3-compatible API. The server uploads only GPG ciphertext, never plaintext,
or a database dump, so Backblaze holds only ciphertext.

The script never sends DELETE to B2, but that alone does not stop the server's `writeFiles` key from
erasing history. A `writeFiles` key can hide an object (an S3 DELETE without a version id, or
`b2_hide_file`) and can overwrite objects, which hides the old versions. Lifecycle rules then delete
hidden versions; with the rules below (a 1-day delete delay), a compromised server can erase
off-site history in about a day. Object Lock is therefore the **recommended** setup: enable it in
**governance mode** with a bucket **default retention of 14 days**, and give the backup key **no**
`bypassGovernance`, `writeFileRetentions`, or `writeBucketRetentions` capability. The account's
master key can still bypass governance in an emergency, for example to honour a deletion request.
Object Lock cannot be disabled after it is enabled on a bucket.

The scripts use `curl --aws-sigv4`; this was tested on **curl 8.23**, and the flag was introduced in
**curl 7.75**. A preflight check refuses to run without `--aws-sigv4` and prints that it needs curl
7.75 or newer. Credentials are passed to curl on stdin, never on a process argument list, and are
never logged. Every upload uses a short timeout and retries transient failures; files over **5 GB**
are refused with a plain message because the scripts use single-part PUT (multipart upload is not
implemented). Every PUT sends `Content-MD5` (base64 of the file's binary MD5) and an explicit
`x-amz-content-sha256: UNSIGNED-PAYLOAD`. B2 reportedly requires a checksum header on Object Lock
buckets (a third-party report, not confirmed in Backblaze's own docs); `Content-MD5` also gives
server-side integrity checking. Backblaze returns MD5 ETags for single-part uploads, and after each
PUT the script confirms the object exists with the right size and matching MD5 ETag.

1. **Create the bucket and enable Object Lock.** In the Backblaze B2 console create a **private**
   bucket in an EU region (for example `eu-central-003`), with **default encryption on** (the
   backups are already GPG encrypted on top). Note the bucket name and the region in the endpoint,
   for example `https://s3.eu-central-003.backblazeb2.com`; the endpoint must be `https://`.
   Enable **Object Lock** in **governance mode** with a **bucket default retention of 14 days**
   (you can enable Object Lock on an existing bucket too, but not disable it later). Default
   retention is one period for the **whole bucket**, not per prefix: it protects every object for
   its first 14 days, including every daily, weekly, and ledger object. A longer default (up to 26
   days, still below the 28-day promise) protects weekly objects longer at the price of keeping
   daily objects as long. The script sends no per-object retention headers; per-prefix periods
   would need `x-amz-object-lock-mode` and `x-amz-object-lock-retain-until-date` headers and
   `writeFileRetentions` on the key, which is a possible later change.

2. **Set lifecycle rules.** In the bucket's **Lifecycle Settings**, choose **Use custom lifecycle
   rules** and add one rule for each prefix (replace `lightcone-backups/` with your configured
   `s3://bucket/prefix` prefix). B2 uses `fileNamePrefix`, `daysFromUploadingToHiding`, and
   `daysFromHidingToDeleting`; set these exact values:

   ```json
   [
     {
       "fileNamePrefix": "lightcone-backups/daily/",
       "daysFromUploadingToHiding": 13,
       "daysFromHidingToDeleting": 1
     },
     {
       "fileNamePrefix": "lightcone-backups/weekly/",
       "daysFromUploadingToHiding": 25,
       "daysFromHidingToDeleting": 1
     },
     {
       "fileNamePrefix": "lightcone-backups/ledger/",
       "daysFromUploadingToHiding": 35,
       "daysFromHidingToDeleting": 1
     }
   ]
   ```
   (The B2 CLI or native API accepts the same array as `lifecycleRules`.) One day is B2's minimum
   delete delay, and lifecycle rules run about once a day. Weekly objects are hidden after 25 days
   and deleted one day later (plus up to a day's lag at each daily run), so they are gone within
   about 28 days, matching the privacy policy's 28-day promise for database backups. Daily objects
   are similarly gone in about 14 to 16 days. The ledger deliberately outlives the backups: hidden
   after 35 days and deleted after 1 more day. While an object version is locked by Object Lock,
   B2 skips lifecycle deletion for it, which is what stops a hidden object from being erased during
   its retention period.

3. **Create the restricted application key.** The B2 web console's key page only offers **Read and
   Write**, **Read Only**, and **Write Only** access types, and **Read and Write** appears to
   include `deleteFiles`. Create the backup key with the B2 CLI on your own machine, not on the
   backup server, authorized with a master key:
   ```sh
   b2 key create --bucket <bucket> lightcone-backup-write listBuckets,listFiles,readFiles,writeFiles
   ```
   For restoring on another machine, create a read-only key with the CLI (or use the console's
   **Read Only** access type):
   ```sh
   b2 key create --bucket <bucket> lightcone-restore-read listBuckets,listFiles,readFiles
   ```
   Check the key's capability list with `b2 key list` or the console's key detail page: it must
   show no `deleteFiles`, `bypassGovernance`, `writeFileRetentions`, or `writeBucketRetentions`.
   Copy the key id and application key once; they are not shown again. It is unverified whether
   uploads with bucket default retention need any extra capability; the first backup in step 5 will
   show it.

4. **Set the env keys.** In the env file outside the repository (see `deploy/hosted/env.example`):
   ```sh
   LF_BACKUP_OFFSITE=s3://your-bucket-name/lightcone-backups
   LF_BACKUP_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com
   LF_BACKUP_S3_REGION=eu-central-003
   LF_BACKUP_S3_KEY_ID=your-b2-application-key-id
   LF_BACKUP_S3_SECRET=your-b2-application-key
   ```
   Keep the env file mode `0600`. The script reads only these named keys from it. Do not put the
   keys in the repository. Keep `LF_BACKUP_OFFSITE` as an SSH target instead if you are not using B2.

5. **Run a first backup and check the objects.** Run `deploy/hosted/backup.sh` by hand (with
   `LF_ENV_FILE` exported). It prints `uploaded: …` or `skip existing: …` for each object and
   `backup ok: …` at the end, and writes the `last-good` stamp only after all uploads and
   verifications pass. In the B2 console (or with `b2 ls b2://<bucket>/lightcone-backups/`) check
   that the bucket has the dump under `daily/` and `weekly/`, and the ledger under `ledger/` when
   the deletion ledger is enabled.

   If the first run fails with **`ETag does not match the local MD5`**, B2 returned a 32-hex ETag
   that is not the MD5 of the uploaded ciphertext (for example some bucket encryption or endpoint
   behaviour). The upload may already be stored, but the script failed safe and left `last-good`
   untouched. Check the object in the B2 console or with
   `b2 ls b2://<bucket>/lightcone-backups/daily/`, compare the local file's MD5
   (`md5sum`) with the returned ETag, and confirm how your bucket computes ETags. Do not simply
   ignore the mismatch: either change the bucket setting or update the script's verification (for
   example accept a non-MD5 ETag only after the size check), then rerun `backup.sh` and confirm the
   stamp updates.

6. **Do a restore drill.** Find the exact object names under `daily/` and `ledger/` with `b2 ls`
   (for example `b2 ls b2://<bucket>/lightcone-backups/daily/`, replacing `<bucket>` and
   `lightcone-backups/` with your bucket and prefix) or in the B2 console. On a machine or scratch
   host with the offline GPG private key and a read-only B2 key in its env file, fetch a named
   backup and restore it:
   ```sh
   export LF_ENV_FILE=/etc/lightcone-forest/env
   export LF_RESTORE_PRIVATE_KEY_FILE=/root/lightcone-restore-key.asc   # chmod 600
   deploy/hosted/restore.sh --yes \
     --ledger s3://your-bucket-name/lightcone-backups/ledger/lf-YYYY-MM-DDTHHMMSSZ-PID.log.gpg \
     s3://your-bucket-name/lightcone-backups/daily/lf-YYYY-MM-DDTHHMMSSZ-PID.dump.gpg
   rm -f "$LF_RESTORE_PRIVATE_KEY_FILE"
   ```
   `restore.sh` downloads the ciphertext into a private temporary directory, verifies its size and
   MD5 ETag, decrypts it, and restores as described below. The private GPG key stays offline and is
   never uploaded to B2. Delete the temporary private key file afterwards.

## Restore

Restoring replaces the live database as of the backup. Expect a short outage and loss of data
written after the backup; tell readers afterwards.

The private key on the server is a temporary exception **during a restore only**. Copy the key file
to the server, `chmod 600` it, and point `LF_RESTORE_PRIVATE_KEY_FILE` at it. `restore.sh` creates a
tmpfs `GNUPGHOME` under `/dev/shm` when present, imports the key there, runs `gpgconf --kill
gpg-agent`, and deletes the tmpfs home on exit. Delete the key file from the server after the
restore. For a passphrase-protected key, export `GPG_TTY=$(tty)`; decryption uses loopback pinentry
and asks for the passphrase on the terminal.

```sh
export LF_ENV_FILE=/etc/lightcone-forest/env
export LF_RESTORE_PRIVATE_KEY_FILE=/root/lightcone-restore-key.asc   # chmod 600, remove afterwards
deploy/hosted/restore.sh --yes \
  --ledger /path/to/offsite/ledger/lf-YYYY-MM-DDTHHMMSSZ-PID.log.gpg \
  /var/lib/lightcone-forest/backups/daily/lf-YYYY-MM-DDTHHMMSSZ-PID.dump.gpg
rm -f "$LF_RESTORE_PRIVATE_KEY_FILE"
```

The backup argument and `--ledger` also accept `s3://bucket/key` URIs for a B2/S3 target. Set the
four `LF_BACKUP_S3_*` keys (a read-only key is enough) in the env file or environment on the
restoring machine; see [Off-site backups on Backblaze B2](#off-site-backups-on-backblaze-b2).
`restore.sh` fetches the named object into its private temporary directory, then decrypts and
restores it as below. The fetched ciphertext is removed on exit.

**The deletion ledger is required.** `restore.sh` fails unless it finds a ledger; pass
`--ledger <file>` with the encrypted off-site ledger copy (or a plain ledger file; it is decrypted
with the same key and **merged** into the state-volume ledger under the ledger lock: the union of
both files, deduplicated and sorted by time, with the old live file kept as
`<ledger>.pre-restore`), or leave both flags off to use the ledger in the state volume. The
off-site ledger is a copy from the last backup and can lag the live state-volume ledger by up to one
backup interval; when the state volume survived, the live file is the better source and its
deletions are preserved by the merge. `--no-ledger` overrides the check for an operator who knows
the risk (deleted accounts in the backup will return). If no ledger exists anywhere, fetch the
newest `ledger/lf-…log.gpg` from the off-site backups, or accept the risk explicitly with
`--no-ledger`. The backup's time must be in its filename (`daily/…dump.gpg` or weekly
`lf-YYYY-Www-…dump.gpg`); restore refuses names without a dump timestamp rather than guessing from
mtime.

The script streams the decrypted dump straight into `pg_restore` (no plaintext file), restoring into
a new database `${LF_DB_NAME}_restore_<time>_<pid>`. It then stops the core, re-applies the ledger
deletions (with the core stopped, so no deletion can be missed), disables new connections on the
live database and terminates its other sessions, and swaps using a unique timestamped
`${LF_DB_NAME}_swap_<time>_<pid>` name. The old database is kept as `${LF_DB_NAME}_old_<time>_<pid>`
after a successful restore unless `--drop-old` is passed; the script prints its size and the exact
`dropdb` command to remove it when satisfied. If a swap step fails, the trap renames the old
database back when the live name is missing, restarts the core, and says so; each failure message
lists the database state and the command to run. After the swap the stack starts and waits for
`/readyz` within `LF_RESTORE_READY_TIMEOUT_SECONDS` (default 180). The core then runs any
migrations newer than the backup. Check `/admin` and make an edition if needed. Without `--yes`
the script asks for confirmation.

**Deleted accounts stay deleted.** With the ledger enabled, account deletion appends a line with
the UTC time and account id (no email or other data) to `LF_DELETION_LEDGER_FILE`. Before the swap,
`restore.sh` re-applies ledger entries at or after the backup's time with
`lf account reapply-deletions`, and prunes ledger entries older than 35 days. If a ledger deletion
cannot be re-applied because the account is now the last active instance admin, that becomes a
printed warning listing the account ids; the restore finishes and its final summary repeats the
warning. A deleted account therefore stays deleted even when the restored backup contains it.
Keep the state volume (and off-site ledger copies) with backups.

The restore round trip, encryption, retention cut-offs, failed-upload stamp behaviour, ledger copy,
missing-ledger refusal and deletion re-application are tested in the normal test suite with local
tools and a throwaway GPG key; Docker is not needed for those tests. The hosted swap branch needs
staging verification with Docker.

## Staging

`deploy/hosted/compose.staging.yaml` is a compose override that adds a standalone fake model server
(`deploy/hosted/fake-models.mjs`, Node standard library only) and points the core at it. It returns
synthetic model answers and deterministic vectors, so staging never calls a real model endpoint.

```sh
export LF_ENV_FILE=/etc/lightcone-forest/staging.env   # separate domain, database name and secrets
docker compose --env-file "$LF_ENV_FILE" \
  -f deploy/hosted/compose.yaml -f deploy/hosted/compose.staging.yaml up -d
```

Run staging on a **separate host** from production (or give it its own ports and backup directory):
both use the fixed compose subnet `172.28.0.0/24`, ports 80/443, and `LF_BACKUP_DIR`. Use a
staging-only domain and `LF_PUBLIC_BASE_URL`, and keep staging's off-site backup target separate.
To point staging at a cheap hosted endpoint instead, override `LF_LLM_BASE_URL`, `LF_LLM_MODEL`,
`LF_EMBEDDING_BASE_URL`, and `LF_EMBEDDING_MODEL` in the staging env file and omit the override.

For a Stripe test-mode run on staging, put test-mode keys, the test webhook signing secret, and test
price ids in the staging env file, point a test-mode Stripe webhook at
`https://<staging-host>/api/v1/stripe/webhook` with the event list above, and turn Billing on.
Exercise Checkout subscribe, change card, cancel at period end, a failed payment's grace step,
recovery, and account deletion. Never put live Stripe keys or price ids on staging or in the
repository.

## Monitoring and checks

- `GET /healthz` is liveness (`{"ok":true}`).
- `GET /readyz` is readiness with a short statement timeout. It returns 503 with `reason: database`
  when the database is unreachable, or `reason: job-runner` when this instance should run jobs and
  no core holds the runner lease. It reveals nothing else.
- `GET /metrics` is Prometheus text format. It is off unless `LF_METRICS=on`. When on, it answers
  from loopback only when no `X-Forwarded-For`, `Forwarded`, or `X-Real-IP` header is present; with
  an `https://` `LF_PUBLIC_BASE_URL`, or from any other address, it requires
  `Authorization: Bearer $LF_METRICS_TOKEN`. It shows counts and ages only (queue depth and oldest
  wait measured from `run_at`, runs in 24 hours, due editions excluding paused/suspended
  schedules, model requests/errors by code, feed polls, database size, disk free), never content
  or workspace names. Disk figures are for `/` inside the core container; if your Postgres volume
  is on another filesystem, watch that filesystem separately.
- `lf check` exits non-zero with one line per problem: stuck queue (oldest waiting `run_at`), too
  many failed runs in the last hour, high model error rate, low disk, a stale or missing backup
  stamp, or any `deletion-ledger-write-failed` error in the last 7 days (a restore could bring that
  deleted account back). Rate checks need at least `LF_CHECK_MIN_SAMPLE` finished runs / model
  calls (default 5). Set `LF_CHECK_BACKUP_MAX_AGE_HOURS=0` or `off` to disable the backup check.
  Thresholds are `LF_CHECK_*` in the env file. Run it every five minutes from a timer and forward
  its output:

  ```sh
  docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml exec -T core \
    lf-entrypoint lf check
  ```

- `lf errors` prints the last 24 hours of recorded errors grouped by sanitised code as JSON. The job
  runner logs only `error`/`warning` lines with the failed task name and points here; debug/info
  lines and all error messages are suppressed.
- `/admin` shows the last 24 hours grouped by code, plus accounts, plans, queue, runs, feeds, model
  errors, blocked hosts, and storage.

**What is logged and kept.** The core logs no IP addresses: socket addresses stay in process memory
for short rate limits and are never stored or logged. `LF_TRUSTED_PROXIES` (empty by default; set
by the hosted compose to its fixed `172.28.0.0/24` subnet) allows the `X-Forwarded-For` rightmost
untrusted hop to be used for that in-memory rate limiting only; forwarded headers from any other
peer are ignored. Logs never contain reader content, personal URLs, email addresses, credentials, or
model text (the one-time setup link is printed until the first account exists, as noted above).
Caddy's default logger removes request fields (`request>remote_ip`, `request>client_ip`,
`request>uri`, `request>headers`) and applies the same `regexp` filter to `msg` and `error`,
replacing IPv4 and unambiguous IPv6 literals (including IPv4-mapped forms as one match; clock times
are left alone) with `[ip]` as well as such a filter can; no access log is enabled. Run
`caddy validate --config deploy/hosted/Caddyfile --adapter caddyfile` (with `LF_DOMAIN` set) in
staging before relying on it. Every hosted service uses Docker's `local` log driver capped at
10 MB × 5 files per service: logs rotate by size, not by age, so no exact retention days are
promised; use a log shipper or rotate/clear logs if you need a time limit. Unexpected errors are
stored in `error_event` for 14 days, grouped per minute by place, code, and stack hash with a count,
with no message text. With the ledger enabled, account deletion records only the time and account
id, kept for 35 days (backups keep account data for at most 28 days while the backup job succeeds and
off-site retention rules, plus Object Lock on B2, stay in place).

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
  the env file, and restart the core. Readers stay signed in (sessions are random server-side
  tokens), but feedback links in editions made before the change stop working and open login forms
  need a reload.
- **Secrets key (`LF_SECRETS_KEY`).** This encrypts saved model API keys, mailbox passwords, and
  social credentials. There is no re-encryption command yet; do not replace it while readers depend
  on connected accounts, because the old ciphertext becomes unreadable. Keep a secure offline copy.
  When a re-encryption tool exists, rotate with it; until then, treat it as long-lived.
- **Model API keys.** Saved keys are changed under **Settings → Models** (encrypted with
  `LF_SECRETS_KEY`); environment keys are rotated in the env file and a core restart. Revoke the
  old key at the provider, then use **Test** under Settings → Models.
- **Metrics token (`LF_METRICS_TOKEN`).** Generate a new random token, update it in the env file
  and in the scraper, and restart the core. The old token stops working at once.
- **Stripe keys.** Keep the secret and webhook signing secrets only in the env file. Rotate them
  in the Stripe dashboard, update the env file, and restart the core, then confirm webhooks are
  accepted (a newly rolled webhook secret rejects signatures until the core restarts).

## Handle an incident

1. **Look first.** Run `lf check`, open `/admin`, and read recent logs:

   ```sh
   docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml ps
   docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml logs --tail=200 core
   docker compose --env-file "$LF_ENV_FILE" -f deploy/hosted/compose.yaml exec -T core \
     lf-entrypoint lf errors
   ```

   `/readyz` tells you database versus job runner. `lf check` catches stuck queues, failing runs,
   model errors, low disk, and stale backups.
2. **Pause runs if needed.** Set `LF_JOBS=off` in the env file and restart the core. The web UI and
   existing editions stay available, but no new jobs or scheduled editions start. Remove the line
   and restart to resume. To pause one workspace, turn its schedule off under **Settings →
   Schedule** (or suspend the account from `/admin` for a sole-member workspace). **Stop** on Today
   ends the current run between items.
3. **Model provider trouble.** Check Settings → Models → Test, look at the error codes in
   `/admin`, and rotate the key if it was refused. The core retries transient failures and builds
   without social signals when that step fails.
4. **Disk nearly full.** Check `lf check` and `/admin` storage. Enlarge the disk or volume; do not
   delete the database or backups to make room (a kept `<db>_old_<time>` from a restore can be
   dropped with the printed `dropdb` command once you are satisfied). Vacuuming (`VACUUM`) is safe;
   never drop tables by hand.
5. **Data loss or bad deploy.** Stop the core with `LF_JOBS=off` or `docker compose stop core`,
   restore the newest good backup with `restore.sh`, then start again. Record the backup's time: any
   editions, accounts, or settings created after it are gone, and deleted accounts are kept deleted
   from the ledger (the restore fails if the ledger is missing unless you pass `--ledger <file>` or
   explicitly `--no-ledger`). If the restore fails before the swap, the old database is untouched;
   if the swap fails, the trap renames the old database back when the live name is missing and
   restarts the core. After a successful restore the old database is kept as `<db>_old_<time>`; the
   script prints its size and the `dropdb` command (or pass `--drop-old`). If the wait after a swap
   fails, the old database is named in the error.
6. **Tell readers.** Say plainly what happened, whether the service is read-only or unavailable,
   what data is affected (including any editions lost back to a restore point), and what they need
   to do, if anything (for example reconnect a mailbox if `LF_SECRETS_KEY` was lost). Do not claim
   that no data was exposed until you have checked logs and access. The privacy policy (#32) and
   any legal duty decide how much detail and how quickly to report a data incident. Admit the limit
   of what backups contain; never promise a restore point that was not tested.
