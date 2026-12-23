# Newsletter bridge

**The usual way to run it is the admin UI.** Enter the mailbox on Sources &
feeds → Email newsletters (stored encrypted with `LF_SECRETS_KEY`), use Test
connection, then fetch from Today (part of "Make yesterday's edition", or
"Fetch newsletters" under Advanced). The core runs this bridge as a child
process with a fixed argv, passes the password and a per-run ingest token
through 0600 temporary files that are removed afterwards, revokes the token
when the step ends, and keeps a per-workspace state file under `var/imap/`.
Failures are shown as plain messages from fixed error codes (`login`, `tls`,
`host`, `folder`, `timeout`, `core`), never as the bridge's raw output.

The manual CLI below still works. Python 3.11+ standard library; one process,
one pass, then exit:

```sh
pnpm lf admin create-personal-source --workspace W --key newsletters
pnpm lf admin create-token --workspace W --user U --name imap --scope ingest --source newsletters
# Set IMAP_CORE_TOKEN to the printed token; never commit it.
pnpm bridge:imap --once
```

Required environment: `IMAP_HOST`, `IMAP_USER`, `IMAP_PASSWORD` (or
`IMAP_PASSWORD_FILE`), `IMAP_CORE_TOKEN` (or `IMAP_CORE_TOKEN_FILE`). Secret files
must not be world-readable. Passwords are never accepted on argv.

Optional: `IMAP_PORT` (993, or 143 with mandatory STARTTLS), `IMAP_FOLDER`
(INBOX), `IMAP_MARK_SEEN` (true), `IMAP_CORE_URL` (http://127.0.0.1:47801),
`IMAP_STATE_FILE` (var/imap-state.json), `IMAP_TIMEOUT_SECONDS` (60), and
`IMAP_CA_FILE` for a private certificate authority. Certificate verification is
always enabled. `IMAP_ALLOW_PRIVATE_HOSTS=1` explicitly permits local test hosts.

The state file holds UIDVALIDITY, the last accepted UID and hashed Message-IDs.
A changed UIDVALIDITY rescans safely; the core also deduplicates accepted items.
Keep a separate state file for each mailbox/source. The state file is locked
against concurrent runs. The bridge opens the mailbox read-only when mark_seen
is false, and uses BODY.PEEK in both modes. Nothing from an email is fetched.
An HTML message's markup (up to 2 MB) is sent with its text so the core can split
link digests into stories; the core stores no HTML and requests no link from it.

`IMAP_FOLDER` may be any Unicode name; non-ASCII characters are encoded as
modified UTF-7 (RFC 3501 §5.1.3) just before the SELECT command, so folders
such as `Entwürfe` or `日本語` work without any change to the configuration.
Control characters in a folder name are still refused.

Unit tests run in `pnpm test`. The core's newsletter tests
(`apps/core/test/newsletters.test.ts`) use a fake `python3`; their GreenMail
test needs `LF_TEST_GREENMAIL=1` and `IMAP_CA_FILE`. GreenMail integration additionally requires
`LF_TEST_GREENMAIL=1`, `IMAP_ALLOW_PRIVATE_HOSTS=1` and `IMAP_CA_FILE` pointing to
the test certificate, with GreenMail on loopback ports 993 and 143. Tests use
only synthetic mail and verify TLS/STARTTLS, read flags, UIDVALIDITY and dedupe.

Licence: [AGPL-3.0-or-later](../../LICENSE), like the rest of Lightcone Forest.

The parser that turns a message into an item lives in `bridges/lfmail.py` and is shared with the
inbound SMTP bridge (`bridges/inbound`), which receives forwarded newsletters instead of reading
a mailbox.
