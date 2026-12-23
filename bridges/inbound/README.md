# Inbound SMTP bridge

Receives newsletters that readers forward to their private address, and hands them to the core.
Python 3.11+, standard library only (`asyncio` streams and `ssl`). It is a separate process from the
core and holds no mailbox, no database access and no per-workspace token.

Full documentation is in [docs/self-hosting.md](../../docs/self-hosting.md#newsletter-forwarding)
(self-hosting) and [docs/operations.md](../../docs/operations.md#inbound-mail-newsletter-forwarding)
(the hosted service).

## What it does

- Listens for SMTP, offers STARTTLS when a certificate and key are set, and offers no AUTH, VRFY or
  EXPN. It never relays.
- At RCPT time it asks the core whether the address is active. Only addresses on `LF_INBOUND_DOMAIN`
  that the core says are active are accepted; everything else gets `550`. The core is asked for every
  RCPT, so a rotated or switched-off address stops at once. Only a "no" is remembered, for 10 seconds.
- It accepts **one recipient per transaction**. Another distinct RCPT gets `452 4.5.3`, which tells the
  sending server to retry that recipient in a new transaction. A final `250` therefore always means the
  one recipient got the message. At the end of DATA the core looks the address up again and ingests under
  a lock, so an address rotated meanwhile gets `550` and nothing is stored.
- The text of a message is one bounded buffer, under an absolute deadline for the whole message. A NUL
  byte, a bare LF or CR or an over-long line refuses the message for good (`554`/`550`); a message or
  line that never ends is cut off when the bytes read pass the size limit plus a 4 MiB slack.
- It parses each accepted message with the same code as the IMAP bridge (`bridges/lfmail.py`), so a
  forwarded newsletter and an IMAP-fetched one become the same ingest payload, and posts it with its
  recipients to the core. The core finds the workspace; the bridge never knows it.
- It answers `4xx` when the core is unreachable or unwell, so the sending server retries, and `5xx`
  for permanent problems.
- It fetches nothing from a message: no links, no images.
- It logs one JSON line per connection with reply codes only: no addresses, subjects, content or
  client addresses.

## Settings (environment)

| Variable | Default | Meaning |
|---|---|---|
| `LF_INBOUND_DOMAIN` | required | The domain addresses live on, for example `in.example.net`. |
| `LF_INBOUND_TOKEN` or `LF_INBOUND_TOKEN_FILE` | required | The instance inbound token (32+ characters). A file must not be world-readable. Never passed on the command line. |
| `LF_INBOUND_CORE_URL` | `http://127.0.0.1:47801` | Where the core is. |
| `LF_INBOUND_BIND` | `127.0.0.1` | Address to listen on. |
| `LF_INBOUND_PORT` | `2525` | Port to listen on (the hosted compose file publishes 25 to it). |
| `LF_INBOUND_HOSTNAME` | the domain | Name used in the greeting. |
| `LF_INBOUND_TLS_CERT_FILE`, `LF_INBOUND_TLS_KEY_FILE` | off | Enable STARTTLS. Both or neither. Re-read when the files change. |
| `LF_INBOUND_MAX_MESSAGE_BYTES` | 10485760 | Largest message. Advertised with `SIZE`. |
| `LF_INBOUND_MAX_INFLIGHT_BYTES` | 33554432 | Bytes of messages being received or handled, over all connections. Over it: `452` at DATA, or `421` and close mid-message. |
| `LF_INBOUND_MAX_PARSE_JOBS` | 2 | Messages parsed at once. |
| `LF_INBOUND_MAX_PARSE_BYTES` | 10485760 | Raw bytes of the messages parsed at once (a larger message is parsed alone). Parsing needs about ten times this in memory. |
| `LF_INBOUND_MAX_MIME_PARTS` | 200 | MIME parts in a message (the message itself is not one). |
| `LF_INBOUND_MAX_MIME_DEPTH` | 8 | Nesting of multipart and forwarded messages. |
| `LF_INBOUND_MAX_HEADER_LINES` | 500 | Header lines in one header block (the message's, or a part's). |
| `LF_INBOUND_MAX_HEADER_BYTES` | 100000 | Bytes in one header block. |
| `LF_INBOUND_MAX_LINE_BYTES` | 4096 | Longest line of message text. |
| `LF_INBOUND_MAX_CONNECTIONS` | 25 | Connections at once. |
| `LF_INBOUND_MAX_CONNECTIONS_PER_CLIENT` | 3 | Connections at once from one client address (an IPv6 /64 counts as one). |
| `LF_INBOUND_COMMAND_TIMEOUT_SECONDS` | 60 | Idle time between commands. |
| `LF_INBOUND_DATA_TIMEOUT_SECONDS` | 300 | Total time for one message. |

Other limits are fixed: one recipient per transaction, 1024 bytes per command line, 60 seconds of
silence while a message is sent, 30 seconds for the TLS handshake, 30 minutes per connection, 10 unknown
recipients or 20 refused commands per connection.

Addresses are matched exactly, ignoring case. A plus-tagged address (`name+tag@domain`) is **not** an
alias of `name@domain`: it is refused with `550`, because a forwarding address is a random secret and
nothing else should be able to reach it by adding to it.

A message over a MIME limit is refused for good (`554 5.6.0`) before Python's email parser builds
anything, and nothing is posted. The check reads each header block with the same header parser and policy as
the real parser and takes the multipart boundary from it the same way, so a decoy `boundary=` inside another
parameter, an `x-boundary=` parameter or a repeated `boundary` cannot make the two walk different boundaries.
A boundary over 70 characters (the RFC 2046 limit) is refused too, never cut short. It keeps only small slices.

`test/stress_memory.py` starts the real bridge and runs 25 connections at once: `lines` (almost 10 MB of
one-character lines each), `mime` (a mix of near-10 MB multipart, nested, header-heavy and HTML messages and
20,000-part messages) or `parts`; it prints the bridge's peak resident memory. Set `MALLOC_ARENA_MAX=2`
(the container does) so parser threads do not each keep their own fragmented heap.

## Run it

```sh
export LF_INBOUND_DOMAIN=in.example.net
export LF_INBOUND_TOKEN_FILE=/path/to/token     # the same value as the core's LF_INBOUND_TOKEN
python3 bridges/inbound/bridge.py
```

The core needs `LF_INBOUND_DOMAIN` and `LF_INBOUND_TOKEN` too; without them it shows no forwarding
addresses and answers nothing on the inbound endpoints.

## Tests

```sh
python3 -B -m unittest discover -s bridges/inbound/test
```

They start the server on loopback port 0 against a fake core. STARTTLS tests make a throwaway
certificate with the `openssl` command and skip when it is missing. The core's end-to-end test
(`apps/core/test/forwarding-e2e.test.ts`) runs this bridge as a real process against a test core.

Licence: [AGPL-3.0-or-later](../../LICENSE), like the rest of Lightcone Forest.
