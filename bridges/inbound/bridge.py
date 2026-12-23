#!/usr/bin/env python3
"""Inbound SMTP bridge for newsletter forwarding addresses.

A small, receive-only SMTP server. Python 3.11+ standard library only (asyncio streams and ssl).
It holds no per-workspace tokens and no mailbox: for each RCPT it asks the core whether the address is
active, and each accepted message is parsed with the same code as the IMAP bridge (bridges/lfmail.py)
and posted to the core with one instance-level inbound token. Nothing from a message is ever fetched,
and nothing about a message (address, subject, content, client address) is ever logged.
"""
import argparse
import asyncio
import ipaddress
import json
import os
import re
import signal
import ssl
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

# The message parser is shared with the IMAP bridge: bridges/lfmail.py.
sys.path.append(str(Path(__file__).resolve().parent.parent))
from lfmail import email_item, http_url, secret  # noqa: E402

MIB = 1024 * 1024
MIN_TOKEN_CHARS = 32
LOCAL_RE = re.compile(r'^[A-Za-z0-9._%+\-]{1,64}$')
DOMAIN_RE = re.compile(r'^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?)*$')
SAFE_WORD = re.compile(r'^[a-z0-9-]{1,40}$')


@dataclass(frozen=True)
class Settings:
    """Everything the bridge is configured with. Defaults are the documented limits."""
    domain: str
    token: str
    core_url: str = 'http://127.0.0.1:47801'
    bind: str = '127.0.0.1'
    port: int = 2525
    hostname: str = ''
    tls_cert_file: str = ''
    tls_key_file: str = ''
    max_message_bytes: int = 10 * MIB
    max_recipients: int = 5
    max_line_bytes: int = 4096          # one line of message text, without its CRLF
    max_command_bytes: int = 1024       # one command line, without its CRLF
    max_connections: int = 25
    max_connections_per_client: int = 3
    max_bad_recipients: int = 10        # unknown addresses before the connection is dropped
    max_errors: int = 20                # refused commands before the connection is dropped
    command_timeout: float = 60.0       # idle time allowed between commands
    data_idle_timeout: float = 60.0     # idle time allowed between reads while receiving a message
    data_timeout: float = 300.0         # total time allowed for one message
    tls_timeout: float = 30.0           # the STARTTLS handshake
    write_timeout: float = 30.0
    session_timeout: float = 1800.0     # total time allowed for one connection
    core_timeout: float = 15.0
    positive_cache_seconds: float = 60.0
    negative_cache_seconds: float = 10.0
    cache_entries: int = 10_000
    # Stop trusting a flood of bytes after the size limit has been passed: close once this many more arrive.
    discard_slack_bytes: int = 4 * MIB

    @property
    def greeting_name(self):
        return self.hostname or self.domain


def settings_from_env(env=None):
    env = os.environ if env is None else env

    def number(name, default, cast: Callable = int, minimum=1):
        raw = env.get(name, '').strip()
        if not raw:
            return default
        value = cast(raw)
        if value < minimum:
            raise ValueError(f'{name} must be at least {minimum}')
        return value

    domain = env.get('LF_INBOUND_DOMAIN', '').strip().lower().rstrip('.')
    if not DOMAIN_RE.fullmatch(domain):
        raise ValueError('LF_INBOUND_DOMAIN must be a host name such as in.example.net')
    token = secret('LF_INBOUND_TOKEN', env)
    if len(token) < MIN_TOKEN_CHARS:
        raise ValueError(f'the inbound token must be at least {MIN_TOKEN_CHARS} characters')
    core_url = env.get('LF_INBOUND_CORE_URL', 'http://127.0.0.1:47801').strip()
    if not http_url(core_url):
        raise ValueError('LF_INBOUND_CORE_URL must be an http or https URL')
    cert, key = env.get('LF_INBOUND_TLS_CERT_FILE', '').strip(), env.get('LF_INBOUND_TLS_KEY_FILE', '').strip()
    if bool(cert) != bool(key):
        raise ValueError('set both LF_INBOUND_TLS_CERT_FILE and LF_INBOUND_TLS_KEY_FILE, or neither')
    defaults = Settings(domain=domain, token=token)
    return Settings(
        domain=domain, token=token, core_url=core_url.rstrip('/'),
        bind=env.get('LF_INBOUND_BIND', defaults.bind).strip() or defaults.bind,
        port=number('LF_INBOUND_PORT', defaults.port, minimum=0),  # 0 lets the system choose (tests)
        hostname=env.get('LF_INBOUND_HOSTNAME', '').strip().lower(),
        tls_cert_file=cert, tls_key_file=key,
        max_message_bytes=number('LF_INBOUND_MAX_MESSAGE_BYTES', defaults.max_message_bytes),
        max_recipients=number('LF_INBOUND_MAX_RECIPIENTS', defaults.max_recipients),
        max_line_bytes=number('LF_INBOUND_MAX_LINE_BYTES', defaults.max_line_bytes, minimum=998),
        max_connections=number('LF_INBOUND_MAX_CONNECTIONS', defaults.max_connections),
        max_connections_per_client=number('LF_INBOUND_MAX_CONNECTIONS_PER_CLIENT', defaults.max_connections_per_client),
        command_timeout=number('LF_INBOUND_COMMAND_TIMEOUT_SECONDS', defaults.command_timeout, float),
        data_timeout=number('LF_INBOUND_DATA_TIMEOUT_SECONDS', defaults.data_timeout, float),
    )


# ---------------------------------------------------------------------------------------------------
# Logging: connection outcomes as codes only.
# ---------------------------------------------------------------------------------------------------

def log(event, **fields):
    """One JSON line on stdout. Values are numbers, booleans or short fixed words, never free text, so an
    address, subject, body or client address cannot reach a log by mistake."""
    record = {'t': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'event': event}
    for name, value in fields.items():
        if isinstance(value, dict):
            value = {str(k): int(v) for k, v in value.items()}
        elif not isinstance(value, (bool, int)) and not (isinstance(value, str) and SAFE_WORD.fullmatch(value)):
            raise ValueError('log fields are numbers, booleans or fixed words')
        record[name] = value
    print(json.dumps(record, separators=(',', ':')), flush=True)


# ---------------------------------------------------------------------------------------------------
# The core.
# ---------------------------------------------------------------------------------------------------

class CoreUnavailable(Exception):
    """The core could not be reached or failed: the sender should retry (4xx)."""


class CoreRejected(Exception):
    """The core refused this message for good (5xx). `status` is the core's HTTP status."""

    def __init__(self, status):
        super().__init__('core rejected the message')
        self.status = status


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Core:
    """The inbound endpoints of the core, with the one instance-level token."""

    def __init__(self, url, token, timeout):
        self.url, self.token, self.timeout = url, token, timeout
        # No proxies and no redirects: the core is a fixed, trusted address.
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())

    def _post(self, path, payload):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        request = urllib.request.Request(self.url + path, data=body, method='POST', headers={
            'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'})
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                return json.loads(response.read(65536))
        except urllib.error.HTTPError as error:
            error.close()
            log('core-error', status=error.code)
            # 400, 413 and 422 mean this message is wrong; everything else (401, 404, 429, 5xx) means
            # the core is not ready for it, which a retry can fix.
            if error.code in (400, 413, 422):
                raise CoreRejected(error.code) from None
            raise CoreUnavailable() from None
        except (urllib.error.URLError, OSError, ValueError):
            log('core-error', status=0)
            raise CoreUnavailable() from None

    async def active(self, address):
        reply = await asyncio.to_thread(self._post, '/api/v1/inbound/recipient', {'address': address})
        if not isinstance(reply, dict) or not isinstance(reply.get('active'), bool):
            raise CoreUnavailable()
        return reply['active']

    async def deliver(self, recipients, item):
        reply = await asyncio.to_thread(self._post, '/api/v1/inbound/message', {'recipients': recipients, 'item': item})
        delivered = reply.get('delivered') if isinstance(reply, dict) else None
        if not isinstance(delivered, int) or isinstance(delivered, bool) or delivered < 0:
            raise CoreUnavailable()
        return delivered


class AddressCache:
    """Short-lived answers to "is this address active?": 60 s for yes, 10 s for no (the defaults)."""

    def __init__(self, positive, negative, entries, clock=time.monotonic):
        self.positive, self.negative, self.entries, self.clock = positive, negative, entries, clock
        self.items = {}

    def get(self, address):
        entry = self.items.get(address)
        if entry is None:
            return None
        if entry[1] <= self.clock():
            del self.items[address]
            return None
        return entry[0]

    def put(self, address, active):
        if len(self.items) >= self.entries:
            now = self.clock()
            for key in [k for k, v in self.items.items() if v[1] <= now]:
                del self.items[key]
            while len(self.items) >= self.entries:
                del self.items[next(iter(self.items))]
        self.items[address] = (active, self.clock() + (self.positive if active else self.negative))

    def drop(self, address):
        self.items.pop(address, None)


# ---------------------------------------------------------------------------------------------------
# TLS.
# ---------------------------------------------------------------------------------------------------

class TlsContext:
    """The server certificate, re-read when its files change (a renewal needs no restart)."""

    def __init__(self, cert, key):
        self.cert, self.key = cert, key
        self.signature = None
        self.context = None
        if cert:
            self.get()  # Fail at start-up, not at the first STARTTLS.

    @property
    def enabled(self):
        return bool(self.cert)

    def get(self):
        signature = tuple(os.stat(path).st_mtime_ns for path in (self.cert, self.key))
        if signature != self.signature:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.load_cert_chain(self.cert, self.key)
            self.context, self.signature = context, signature
        return self.context

    def current(self):
        try:
            return self.get()
        except (OSError, ssl.SSLError):
            if self.context is None:
                raise
            log('tls-reload', ok=False)  # Keep serving with the certificate already loaded.
            return self.context


# ---------------------------------------------------------------------------------------------------
# One connection.
# ---------------------------------------------------------------------------------------------------

class LineTooLong(Exception):
    """A line passed the limit; it has been read and dropped up to its CRLF."""


class ConnectionLost(Exception):
    """The peer went away."""


class Quit(Exception):
    """End the connection after the reply already sent."""

    def __init__(self, outcome):
        super().__init__(outcome)
        self.outcome = outcome


class Transaction:
    def __init__(self, declared_size):
        self.declared_size = declared_size
        self.recipients = []


ADDRESS_ARG = re.compile(r'^(FROM|TO):\s*<([^<>]*)>(?:\s+(.*))?$', re.I)


def client_key(peer):
    """What a client counts as for the per-client limit: an IPv4 address or an IPv6 /64."""
    try:
        address = ipaddress.ip_address(peer[0])
    except (ValueError, TypeError, IndexError):
        return 'unknown'
    if isinstance(address, ipaddress.IPv6Address):
        if address.ipv4_mapped:
            return str(address.ipv4_mapped)
        return str(ipaddress.ip_network((address, 64), strict=False))
    return str(address)


class Session:
    def __init__(self, server, reader, writer):
        self.server, self.settings = server, server.settings
        self.reader, self.writer = reader, writer
        self.buffer = bytearray()
        self.tls = False
        self.greeted = False
        self.transaction = None
        self.codes = {}
        self.errors = 0
        self.bad_recipients = 0
        self.messages = 0
        self.bytes = 0
        self.loop = asyncio.get_running_loop()
        self.deadline = self.loop.time() + self.settings.session_timeout

    # -- input -----------------------------------------------------------------------------------

    def budget(self, timeout):
        remaining = self.deadline - self.loop.time()
        if remaining <= 0:
            raise asyncio.TimeoutError()
        return min(timeout, remaining)

    async def read_line(self, limit, timeout):
        """The next line without its CRLF. Only CRLF ends a line. Raises LineTooLong for a line over `limit`."""
        too_long = False
        while True:
            end = self.buffer.find(b'\r\n')
            if end != -1:
                line = bytes(self.buffer[:end])
                del self.buffer[:end + 2]
                if too_long or len(line) > limit:
                    raise LineTooLong()
                return line
            if len(self.buffer) > limit + 1:
                too_long = True
                del self.buffer[:-1]  # Keep a possible lone CR so a split CRLF is still found.
            # A read of this size always empties the stream reader's own buffer, so after a command the only
            # bytes not yet seen by the parser are in self.buffer. STARTTLS relies on that.
            data = await asyncio.wait_for(self.reader.read(MIB), self.budget(timeout))
            if not data:
                raise ConnectionLost()
            self.buffer += data

    # -- output ----------------------------------------------------------------------------------

    async def reply(self, code, text, *more):
        lines = [text, *more]
        out = b''.join(f'{code}{"-" if i < len(lines) - 1 else " "}{line}\r\n'.encode('ascii') for i, line in enumerate(lines))
        self.codes[code] = self.codes.get(code, 0) + 1
        if code >= 400:
            self.errors += 1
        self.writer.write(out)
        try:
            await asyncio.wait_for(self.writer.drain(), self.settings.write_timeout)
        except (asyncio.TimeoutError, ConnectionError, ssl.SSLError, OSError):
            raise ConnectionLost() from None

    # -- the connection --------------------------------------------------------------------------

    async def run(self):
        try:
            await self.reply(220, f'{self.settings.greeting_name} ESMTP')
            while True:
                if self.errors >= self.settings.max_errors:
                    await self.reply(421, '4.7.0 Too many errors, closing connection')
                    return 'too-many-errors'
                try:
                    line = await self.read_line(self.settings.max_command_bytes, self.settings.command_timeout)
                except LineTooLong:
                    await self.reply(500, '5.5.2 Line too long')
                    continue
                await self.command(line)
        except Quit as stop:
            return stop.outcome
        except asyncio.TimeoutError:
            try:
                await self.reply(421, '4.4.2 Timeout, closing connection')
            except ConnectionLost:
                pass
            return 'timeout'
        except ConnectionLost:
            return 'lost'
        except (ConnectionError, ssl.SSLError, OSError):
            return 'lost'

    async def command(self, line):
        if b'\n' in line or b'\r' in line:
            return await self.reply(500, '5.5.2 Bare line feed or carriage return in a command')
        try:
            text = line.decode('ascii')
        except UnicodeDecodeError:
            return await self.reply(500, '5.5.2 Command not recognized')
        verb, _, argument = text.partition(' ')
        verb, argument = verb.upper(), argument.strip()
        handler = {
            'EHLO': self.ehlo, 'HELO': self.helo, 'MAIL': self.mail, 'RCPT': self.rcpt, 'DATA': self.data,
            'RSET': self.rset, 'NOOP': self.noop, 'QUIT': self.quit, 'STARTTLS': self.starttls,
        }.get(verb)
        if handler is not None:
            return await handler(argument)
        if verb in ('VRFY', 'EXPN', 'AUTH', 'HELP', 'TURN', 'SEND', 'SOML', 'SAML', 'ETRN'):
            return await self.reply(502, '5.5.1 Command not implemented')
        return await self.reply(500, '5.5.2 Command not recognized')

    async def ehlo(self, argument):
        if not argument:
            return await self.reply(501, '5.5.4 EHLO needs a host name')
        self.transaction, self.greeted = None, True
        lines = [self.settings.greeting_name, f'SIZE {self.settings.max_message_bytes}', '8BITMIME', 'ENHANCEDSTATUSCODES']
        if self.server.tls.enabled and not self.tls:
            lines.append('STARTTLS')
        await self.reply(250, *lines)

    async def helo(self, argument):
        if not argument:
            return await self.reply(501, '5.5.4 HELO needs a host name')
        self.transaction, self.greeted = None, True
        await self.reply(250, self.settings.greeting_name)

    async def starttls(self, argument):
        if argument:
            return await self.reply(501, '5.5.4 STARTTLS takes no argument')
        if not self.server.tls.enabled:
            return await self.reply(502, '5.5.1 Command not implemented')
        if self.tls:
            return await self.reply(503, '5.5.1 TLS is already active')
        if self.buffer:
            # Bytes sent before the TLS handshake must never be read as commands after it.
            await self.reply(554, '5.5.1 Unexpected data before STARTTLS')
            raise Quit('tls-injection')
        # No await between the last read and this call, so nothing more can reach the stream reader: whatever
        # the client sends before the handshake stays in the socket and fails it.
        self.writer.transport.pause_reading()
        await self.reply(220, '2.0.0 Ready to start TLS')
        try:
            await asyncio.wait_for(self.writer.start_tls(self.server.tls.current(), ssl_handshake_timeout=self.settings.tls_timeout),
                                   self.settings.tls_timeout + 5)
        except (asyncio.TimeoutError, ssl.SSLError, ConnectionError, OSError):
            raise Quit('tls-failed') from None
        self.tls, self.greeted, self.transaction = True, False, None  # The client must say EHLO again.
        self.buffer.clear()

    async def mail(self, argument):
        if not self.greeted:
            return await self.reply(503, '5.5.1 Say EHLO first')
        if self.transaction is not None:
            return await self.reply(503, '5.5.1 A mail transaction is already open')
        match = ADDRESS_ARG.match(argument)
        if not match or match.group(1).upper() != 'FROM':
            return await self.reply(501, '5.5.4 Syntax: MAIL FROM:<address>')
        sender = match.group(2)
        if len(sender) > 256 or re.search(r'[\x00-\x1f\x7f]', sender):
            return await self.reply(501, '5.1.7 Bad sender address')
        declared = None
        for parameter in (match.group(3) or '').split():
            name, _, value = parameter.partition('=')
            if name.upper() == 'SIZE' and value.isdigit() and len(value) < 12:
                declared = int(value)
            elif name.upper() == 'BODY' and value.upper() in ('7BIT', '8BITMIME'):
                continue
            else:
                return await self.reply(555, '5.5.4 Parameter not supported')
        if declared is not None and declared > self.settings.max_message_bytes:
            return await self.reply(552, '5.3.4 Message size exceeds the limit')
        self.transaction = Transaction(declared)
        await self.reply(250, '2.1.0 OK')

    async def rcpt(self, argument):
        if self.transaction is None:
            return await self.reply(503, '5.5.1 Need MAIL first')
        match = ADDRESS_ARG.match(argument)
        if not match or match.group(1).upper() != 'TO':
            return await self.reply(501, '5.5.4 Syntax: RCPT TO:<address>')
        if match.group(3):
            return await self.reply(555, '5.5.4 Parameter not supported')
        local, at, domain = match.group(2).rpartition('@')
        if not at or not LOCAL_RE.fullmatch(local) or not DOMAIN_RE.fullmatch(domain):
            return await self.reply(501, '5.1.3 Bad recipient address')
        if domain.lower().rstrip('.') != self.settings.domain:
            return await self.refuse_recipient(550, '5.7.1 Relaying denied')
        address = f'{local.lower()}@{self.settings.domain}'
        if address in self.transaction.recipients:
            return await self.reply(250, '2.1.5 OK')
        if len(self.transaction.recipients) >= self.settings.max_recipients:
            return await self.reply(452, '4.5.3 Too many recipients')
        try:
            active = await self.server.is_active(address)
        except CoreUnavailable:
            log('recipient', result='core-unavailable')
            return await self.reply(451, '4.3.0 Temporary problem, try again later')
        if not active:
            return await self.refuse_recipient(550, '5.1.1 Mailbox unavailable')
        self.transaction.recipients.append(address)
        await self.reply(250, '2.1.5 OK')

    async def refuse_recipient(self, code, text):
        self.bad_recipients += 1
        await self.reply(code, text)
        if self.bad_recipients >= self.settings.max_bad_recipients:
            await self.reply(421, '4.7.0 Too many invalid recipients, closing connection')
            raise Quit('too-many-recipients')

    async def rset(self, argument):
        self.transaction = None
        await self.reply(250, '2.0.0 OK')

    async def noop(self, argument):
        await self.reply(250, '2.0.0 OK')

    async def quit(self, argument):
        await self.reply(221, '2.0.0 Bye')
        raise Quit('quit')

    async def data(self, argument):
        if argument:
            return await self.reply(501, '5.5.4 DATA takes no argument')
        if self.transaction is None or not self.transaction.recipients:
            return await self.reply(503, '5.5.1 Need MAIL and RCPT first')
        recipients = self.transaction.recipients
        await self.reply(354, 'End data with <CR><LF>.<CR><LF>')
        problem, message = await self.read_message()
        self.transaction = None
        if problem == 'bare':
            return await self.reply(550, '5.6.0 Bare line feed or carriage return in the message')
        if problem == 'line':
            return await self.reply(554, '5.6.0 A line in the message is too long')
        if problem == 'size':
            return await self.reply(552, '5.3.4 Message too big')
        if not message:
            return await self.reply(554, '5.6.0 Empty message')
        self.messages += 1
        self.bytes += len(message)
        await self.deliver(recipients, message)

    async def read_message(self):
        """Read to the lone dot. Returns (problem, bytes): problem is None or one of bare, line, size."""
        limits = self.settings
        started = self.loop.time()
        parts, size, seen = [], 0, 0
        problem = None
        while True:
            elapsed = self.loop.time() - started
            if elapsed >= limits.data_timeout:
                raise asyncio.TimeoutError()
            try:
                line = await self.read_line(limits.max_line_bytes, min(limits.data_idle_timeout, limits.data_timeout - elapsed))
            except LineTooLong:
                problem = problem or 'line'
                seen += limits.max_line_bytes
                line = None
            if line is not None:
                if line == b'.':
                    break
                if b'\n' in line or b'\r' in line:
                    problem = 'bare'  # Never treat a lone LF or CR as a line end: that is how messages get smuggled.
                    parts = []
                if line.startswith(b'.'):
                    line = line[1:]  # Dot-unstuffing (RFC 5321 section 4.5.2).
                seen += len(line) + 2
                if problem is None:
                    size += len(line) + 2
                    if size > limits.max_message_bytes:
                        problem = 'size'
                        parts = []
                    else:
                        parts.append(line)
            if seen > limits.max_message_bytes + limits.discard_slack_bytes:
                await self.reply(552, '5.3.4 Message too big, closing connection')
                raise Quit('too-big')
        return problem, b''.join(part + b'\r\n' for part in parts) if problem is None else b''

    async def deliver(self, recipients, raw):
        try:
            item = await asyncio.to_thread(self.build_item, raw)
        except Exception:
            log('message', result='unreadable')
            return await self.reply(554, '5.6.0 The message could not be read')
        try:
            delivered = await self.server.core.deliver(recipients, item)
        except CoreUnavailable:
            log('message', result='core-unavailable')
            return await self.reply(451, '4.3.0 Temporary problem, try again later')
        except CoreRejected as error:
            log('message', result='core-rejected', status=error.status)
            if error.status == 413:
                return await self.reply(552, '5.3.4 Message too big')
            return await self.reply(554, '5.6.0 The message was refused')
        if delivered == 0:
            # The address was switched off or rotated since RCPT: the core stored nothing.
            for address in recipients:
                self.server.cache.drop(address)
            log('message', result='no-recipient')
            return await self.reply(550, '5.1.1 Mailbox unavailable')
        log('message', result='delivered', recipients=delivered, bytes=len(raw))
        await self.reply(250, '2.0.0 Accepted')

    @staticmethod
    def build_item(raw):
        item = email_item(raw, 'forwarding')
        # Stay inside the core's request limit: the markup only helps split link digests.
        if len(json.dumps(item, ensure_ascii=False).encode('utf-8')) > 4 * MIB:
            item.pop('contentHtml', None)
        return item


# ---------------------------------------------------------------------------------------------------
# The server.
# ---------------------------------------------------------------------------------------------------

class Server:
    def __init__(self, settings):
        self.settings = settings
        self.core = Core(settings.core_url, settings.token, settings.core_timeout)
        self.cache = AddressCache(settings.positive_cache_seconds, settings.negative_cache_seconds, settings.cache_entries)
        self.tls = TlsContext(settings.tls_cert_file, settings.tls_key_file)
        self.active = 0
        self.per_client = {}
        self.tasks = set()
        self.listener = None  # set by start()

    async def is_active(self, address):
        cached = self.cache.get(address)
        if cached is not None:
            return cached
        active = await self.core.active(address)
        self.cache.put(address, active)
        return active

    async def handle(self, reader, writer):
        task = asyncio.current_task()
        self.tasks.add(task)
        key = client_key(writer.get_extra_info('peername'))
        outcome, codes, session = 'lost', {}, None
        counted = False
        try:
            if self.active >= self.settings.max_connections or self.per_client.get(key, 0) >= self.settings.max_connections_per_client:
                outcome = 'limit'
                codes = {421: 1}
                writer.write(b'421 4.3.2 Too many connections, try again later\r\n')
                await asyncio.wait_for(writer.drain(), self.settings.write_timeout)
                return
            self.active += 1
            self.per_client[key] = self.per_client.get(key, 0) + 1
            counted = True
            session = Session(self, reader, writer)
            outcome = await session.run()
            codes = session.codes
        except (asyncio.TimeoutError, ConnectionError, OSError, ssl.SSLError):
            pass
        except asyncio.CancelledError:
            outcome = 'shutdown'
            raise
        except Exception:
            outcome = 'bridge-error'
        finally:
            if counted:
                self.active -= 1
                self.per_client[key] -= 1
                if self.per_client[key] <= 0:
                    del self.per_client[key]
            if session is not None:
                codes = session.codes
            log('connection', outcome=outcome, tls=bool(session and session.tls), messages=session.messages if session else 0,
                codes=codes)
            self.tasks.discard(task)
            writer.close()
            try:
                await asyncio.wait_for(writer.wait_closed(), 5)
            except Exception:
                pass

    async def start(self):
        s = self.settings
        # `limit` is only the stream reader's flow-control size; the parser enforces the real line limits.
        self.listener = await asyncio.start_server(self.handle, s.bind, s.port, limit=64 * 1024, backlog=128)
        return self.listener

    @property
    def port(self):
        assert self.listener is not None
        return self.listener.sockets[0].getsockname()[1]

    async def stop(self, grace=10.0):
        assert self.listener is not None
        self.listener.close()
        await self.listener.wait_closed()
        if self.tasks:
            _, pending = await asyncio.wait(list(self.tasks), timeout=grace)
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.wait(pending, timeout=5)


async def serve(settings):
    server = Server(settings)
    await server.start()
    stopping = asyncio.Event()
    loop = asyncio.get_running_loop()
    for name in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(name, stopping.set)
    log('start', port=server.port, tls=server.tls.enabled, maxbytes=settings.max_message_bytes)
    await stopping.wait()
    log('stop')
    await server.stop()


def main():
    argparse.ArgumentParser(description=(__doc__ or '').split('\n')[0]).parse_args()
    try:
        settings = settings_from_env()
    except (ValueError, OSError) as error:
        # Configuration problems name the setting, never a value.
        # The messages name a setting and never a value.
        print(json.dumps({'error': 'config', 'detail': str(error) if isinstance(error, ValueError) else 'unreadable'}), file=sys.stderr)
        sys.exit(2)
    try:
        asyncio.run(serve(settings))
    except (OSError, ssl.SSLError):
        print(json.dumps({'error': 'start'}), file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    main()
