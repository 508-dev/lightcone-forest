# Security

## Reporting a vulnerability

Please report vulnerabilities privately, through GitHub's private vulnerability reporting on this
repository (**Security → Report a vulnerability**). Don't open a public issue. Include what you
found, how to reproduce it, and which version or commit you tested. You'll get an answer within a
week. Fixes are released as soon as they are ready and credited unless you prefer otherwise.

Supported versions: the latest release only.

## Threat model, in brief

Lightcone Forest is meant to run for one person or a small group, on their own machine or server.
It reads text written by strangers, sends some of it to a language model, and serves the result
to its readers. What it defends against:

**Hostile text in sources.** Feeds, newsletters, discussions and social posts are untrusted.

- Everything shown is HTML-escaped. Pages are served with a strict Content Security Policy (no
  inline scripts, no third-party resources), and editions contain only plain links.
- Text sent to the language model is fenced and marked as untrusted, and every answer must match
  a strict schema. Quotes in discussion summaries are checked against the thread, and an answer
  that doesn't validate is dropped, never shown raw.
- The core only fetches public addresses. Feed and article fetches refuse private, loopback,
  link-local and reserved addresses, including after redirects and DNS changes. Responses are
  size-limited. Model endpoints are the exception, by design: the Test button and model calls
  reach whatever base URL the instance admin enters, private addresses included, since local
  model servers live there. Only the admin can set it.
- The newsletter bridge reads one folder, over TLS only, and never follows links in mail.

**Link scanners and forged links.** Feedback links in editions (Like, Less like this, Mute) are
signed with `LF_LINK_SECRET` and expire. Opening one only shows a button. The vote is recorded
when the button is pressed (a POST), so mail and chat link scanners that prefetch links can't
vote.

**Other readers on the same instance.** Every workspace's data is kept apart by Postgres
row-level security. Web requests use a database role that can't bypass it. Only background work
and narrow, audited paths (sign-in, shared feeds) use the role that can. Admin-only pages (Models,
Schedule) check the account's admin flag on every request.

**The network.** The core listens on loopback by default and refuses a non-loopback address
unless told otherwise. Sign-in cookies are `HttpOnly` and `SameSite=Lax`, and `Secure` when the
public address is `https://`. Forms are protected with CSRF tokens and an origin check. Sign-in
attempts are rate-limited and passwords are hashed with scrypt. Put a TLS proxy or a private
network in front before exposing it (see [docs/self-hosting.md](docs/self-hosting.md)).

**First run.** Until the first account exists, setting up the instance needs a one-time link
printed to the core's log. Someone who merely reaches the port first can't claim the instance.

Out of scope: an attacker with shell access to the host, the database superuser, or the
`.env` file; and the language model provider you choose, which sees the text you send it.

## What is stored, and how

| Stored | How |
|---|---|
| Account passwords | scrypt hashes |
| Sessions, device and feed tokens, setup and reset links | SHA-256 hashes of random tokens; the token itself is shown once |
| Mailbox password, Bluesky app password, Mastodon token, model API keys | AES-256-GCM with `LF_SECRETS_KEY`, each bound to its owner and purpose; never shown again |
| Database role passwords, link secret, secrets key | Only in your environment (`.env`), never in the database |
| Sources' text, summaries, vectors, your votes | Plain, in your database, kept apart per workspace by row-level security |

Without `LF_SECRETS_KEY` the features that need a stored secret are off. Losing the key means
entering those secrets again; it can't be recovered.
