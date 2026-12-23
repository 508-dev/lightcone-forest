"""Tests for the inbound SMTP bridge: a real server on a loopback port against a fake core.

Everything is synthetic: example.test senders, the in.example.net domain, random-looking local parts.
Nothing leaves the machine. Run with: python3 -B -m unittest discover -s bridges/inbound/test
"""
import asyncio
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('inbound_bridge', HERE.parent / 'bridge.py')
assert spec is not None and spec.loader is not None
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
lfmail = sys.modules['lfmail']

TOKEN = 'synthetic-inbound-token-0123456789abcdef'
DOMAIN = 'in.example.net'
ACTIVE = 'abcdefghjk23456789mn'
ACTIVE_ADDRESS = f'{ACTIVE}@{DOMAIN}'
OTHER_ADDRESS = f'pqrstuvwxy23456789ab@{DOMAIN}'
UNKNOWN_ADDRESS = f'zzzzzzzzzzzzzzzzzzzz@{DOMAIN}'
SUBJECT = 'Synthetic subject marker'
BODY_WORD = 'synthetic-body-marker'
MESSAGE = (
    'From: Example Editor <editor@example.test>\r\n'
    'To: reader@example.test\r\n'
    f'Subject: {SUBJECT}\r\n'
    'Message-ID: <issue-1@example.test>\r\n'
    'Date: Thu, 10 Dec 2026 11:00:00 +0800\r\n'
    'MIME-Version: 1.0\r\n'
    'Content-Type: text/plain; charset=utf-8\r\n'
    '\r\n'
    f'Hello, this is a synthetic newsletter with {BODY_WORD}.\r\n'
    '..not a terminator\r\n'
    'Last line.\r\n'
).encode()


def stuffed(message):
    """The message as sent in DATA: dots doubled at line starts, then the terminator."""
    lines = message.split(b'\r\n')
    return b'\r\n'.join(b'.' + line if line.startswith(b'.') else line for line in lines) + b'.\r\n'


class FakeCore:
    """The core's two inbound endpoints, in a thread on a loopback port."""

    def __init__(self):
        self.active = {ACTIVE_ADDRESS}
        self.requests = []
        self.delivered_to = []
        self.status = 200          # what the endpoints answer
        self.delivered: int | None = None  # override the delivered count
        self.delay = 0.0           # how long the message endpoint takes
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args, **kwargs):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                owner.requests.append((self.path, self.headers.get('Authorization'), body))
                if owner.status != 200:
                    self.send_response(owner.status)
                    self.send_header('Content-Length', '0')
                    self.end_headers()
                    return
                if self.path == '/api/v1/inbound/recipient':
                    reply = {'active': body['address'] in owner.active}
                else:
                    time.sleep(owner.delay)
                    count = sum(1 for a in body['recipients'] if a in owner.active)
                    owner.delivered_to.extend(a for a in body['recipients'] if a in owner.active)
                    reply = {'delivered': count if owner.delivered is None else owner.delivered}
                data = json.dumps(reply).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=lambda: self.httpd.serve_forever(poll_interval=0.01), daemon=True).start()

    @property
    def url(self):
        return f'http://127.0.0.1:{self.httpd.server_address[1]}'

    def posts(self, suffix):
        return [r for r in self.requests if r[0].endswith(suffix)]

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class Client:
    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer

    @classmethod
    async def open(cls, port):
        reader, writer = await asyncio.open_connection('127.0.0.1', port)
        return cls(reader, writer)

    async def reply(self, timeout=5):
        lines = []
        while True:
            line = (await asyncio.wait_for(self.reader.readline(), timeout)).decode()
            if not line:
                return None, lines
            lines.append(line.rstrip('\r\n'))
            if line[3:4] == ' ':
                return int(line[:3]), lines

    async def cmd(self, text):
        self.writer.write(text.encode() + b'\r\n')
        return await self.reply()

    async def send(self, data):
        self.writer.write(data)
        await self.writer.drain()

    async def greeted(self):
        code, _ = await self.reply()
        assert code == 220
        code, lines = await self.cmd('EHLO client.example.test')
        assert code == 250
        return lines

    async def close(self):
        self.writer.close()
        with contextlib.suppress(Exception):
            await self.writer.wait_closed()


class BridgeCase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.stdout = io.StringIO()
        redirect = contextlib.redirect_stdout(self.stdout)
        redirect.__enter__()
        self.addCleanup(redirect.__exit__, None, None, None)
        self.core = FakeCore()
        self.addCleanup(self.core.close)
        self.server: bridge.Server | None = None
        self.clients = []

    async def asyncTearDown(self):
        for client in self.clients:
            await client.close()
        if self.server:
            await self.server.stop(grace=1)

    async def start(self, **overrides):
        values = dict(domain=DOMAIN, token=TOKEN, core_url=self.core.url, bind='127.0.0.1', port=0,
                      command_timeout=5, data_idle_timeout=5, data_timeout=10, core_timeout=5)
        values.update(overrides)
        self.server = bridge.Server(bridge.Settings(**values))
        await self.server.start()
        return self.server

    async def connect(self):
        assert self.server is not None
        client = await Client.open(self.server.port)
        self.clients.append(client)
        return client

    async def start_data(self, **settings):
        await self.start(**settings)
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<a@example.test>')
        await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        self.assertEqual((await client.cmd('DATA'))[0], 354)
        return client

    async def deliver(self, client, recipients=(ACTIVE_ADDRESS,), message=MESSAGE, sender='sender@example.test'):
        """Run one transaction and return the final reply to DATA."""
        assert (await client.cmd(f'MAIL FROM:<{sender}>'))[0] == 250
        for address in recipients:
            assert (await client.cmd(f'RCPT TO:<{address}>'))[0] == 250
        assert (await client.cmd('DATA'))[0] == 354
        await client.send(stuffed(message))
        return await client.reply()


class AcceptTests(BridgeCase):
    async def test_an_active_address_is_accepted_and_posted_with_the_right_payload(self):
        await self.start()
        client = await self.connect()
        lines = await client.greeted()
        self.assertIn('250-SIZE 10485760', lines)
        code, _ = await self.deliver(client)
        self.assertEqual(code, 250)
        (path, authorization, body), = self.core.posts('/api/v1/inbound/message')
        self.assertEqual(authorization, f'Bearer {TOKEN}')
        self.assertEqual(body['recipients'], [ACTIVE_ADDRESS])
        item = body['item']
        self.assertEqual(item['title'], SUBJECT)
        self.assertEqual(item['actor'], {'name': 'Example Editor', 'handle': 'editor@example.test'})
        self.assertEqual(item['sourceId'], hashlib.sha256(b'<issue-1@example.test>').hexdigest())
        self.assertEqual(item['provenance'], {'fetchedVia': 'forwarding'})
        self.assertEqual(item['published'], '2026-12-10T03:00:00.000Z')
        self.assertTrue(item['content'].startswith('Hello, this is a synthetic newsletter'))
        await client.cmd('QUIT')

    async def test_the_payload_is_the_one_the_imap_bridge_builds(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        await self.deliver(client)
        item = self.core.posts('/api/v1/inbound/message')[0][2]['item']
        # DATA arrives with CRLF line ends and dots unstuffed; the IMAP side sees the same bytes.
        expected = lfmail.email_item(MESSAGE, 'forwarding')
        self.assertEqual(item, expected)
        self.assertEqual({**lfmail.email_item(MESSAGE, 'imap'), 'provenance': {'fetchedVia': 'forwarding'}}, item)

    async def test_dot_unstuffing(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        await self.deliver(client)
        content = self.core.posts('/api/v1/inbound/message')[0][2]['item']['content']
        # '..not a terminator' was sent stuffed as '...not a terminator'; one dot is removed per line.
        self.assertIn('..not a terminator', content)
        self.assertNotIn('...not a terminator', content)

    async def test_a_second_recipient_is_deferred_and_the_first_is_delivered_alone(self):
        self.core.active.add(OTHER_ADDRESS)
        await self.start()
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<sender@example.test>')
        # The domain and the local part are case-insensitive; the same address twice is still one recipient.
        self.assertEqual((await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS.upper()}>'))[0], 250)
        self.assertEqual((await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 250)
        code, lines = await client.cmd(f'RCPT TO:<{OTHER_ADDRESS}>')
        self.assertEqual(code, 452, 'one recipient per transaction')
        self.assertIn('4.5.3', lines[0])
        self.assertEqual((await client.cmd('DATA'))[0], 354)
        await client.send(stuffed(MESSAGE))
        self.assertEqual((await client.reply())[0], 250)
        posts = self.core.posts('/api/v1/inbound/message')
        self.assertEqual([p[2]['recipients'] for p in posts], [[ACTIVE_ADDRESS]])
        # The sender retries the deferred recipient in a new transaction, and it is delivered on its own.
        self.assertEqual((await self.deliver(client, [OTHER_ADDRESS], message=MESSAGE.replace(b'issue-1', b'issue-2')))[0], 250)
        self.assertEqual(self.core.delivered_to, [ACTIVE_ADDRESS, OTHER_ADDRESS])

    async def test_a_mixed_transaction_never_acknowledges_a_recipient_that_got_nothing(self):
        # The probe from the review: A was cached as good, A is then rotated away, and B is good.
        self.core.active.add(OTHER_ADDRESS)
        await self.start()
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<sender@example.test>')
        self.assertEqual((await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 250)
        self.core.active.discard(ACTIVE_ADDRESS)
        self.assertEqual((await client.cmd(f'RCPT TO:<{OTHER_ADDRESS}>'))[0], 452, 'B waits for its own transaction')
        await client.cmd('DATA')
        await client.send(stuffed(MESSAGE))
        code, _ = await client.reply()
        self.assertEqual(code, 550, 'A was rotated before DATA ended, and the sender is told')
        self.assertEqual(self.core.delivered_to, [])
        self.assertEqual((await self.deliver(client, [OTHER_ADDRESS]))[0], 250)
        self.assertEqual(self.core.delivered_to, [OTHER_ADDRESS])


    async def test_a_second_message_on_the_same_connection(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        self.assertEqual((await self.deliver(client))[0], 250)
        self.assertEqual((await self.deliver(client, message=MESSAGE.replace(b'issue-1', b'issue-2')))[0], 250)
        self.assertEqual(len(self.core.posts('/api/v1/inbound/message')), 2)


class RecipientTests(BridgeCase):
    async def test_unknown_and_foreign_addresses_get_550_at_rcpt_and_nothing_is_posted(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        self.assertEqual((await client.cmd('MAIL FROM:<sender@example.test>'))[0], 250)
        code, lines = await client.cmd(f'RCPT TO:<{UNKNOWN_ADDRESS}>')
        self.assertEqual(code, 550)
        self.assertIn('5.1.1', lines[0])
        code, lines = await client.cmd('RCPT TO:<someone@elsewhere.example.test>')
        self.assertEqual((code, '5.7.1' in lines[0]), (550, True), 'the bridge never relays')
        self.assertEqual((await client.cmd(f'RCPT TO:<x@sub.{DOMAIN}>'))[0], 550)
        self.assertEqual((await client.cmd('RCPT TO:<postmaster>'))[0], 501)
        self.assertEqual((await client.cmd('DATA'))[0], 503, 'no accepted recipient, no DATA')
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [])

    async def test_a_rotated_address_is_refused_at_the_very_next_rcpt(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<sender@example.test>')
        self.assertEqual((await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 250)
        self.core.active.clear()
        # No "yes" is ever remembered, so the next RCPT (here after RSET, and on a new connection) is refused.
        await client.cmd('RSET')
        await client.cmd('MAIL FROM:<sender@example.test>')
        self.assertEqual((await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 550)
        self.core.active.add(ACTIVE_ADDRESS)
        self.server.refused.items.clear()   # (the short "no" memory would otherwise still answer)
        other = await self.connect()
        await other.greeted()
        await other.cmd('MAIL FROM:<sender@example.test>')
        self.assertEqual((await other.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 250)
        self.core.active.clear()
        await other.cmd('RSET')
        await other.cmd('MAIL FROM:<sender@example.test>')
        self.assertEqual((await other.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 550)

    async def test_an_address_rotated_after_rcpt_is_refused_at_the_end_of_data(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<sender@example.test>')
        self.assertEqual((await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 250)
        await client.cmd('DATA')
        self.core.active.clear()          # Rotated while the sender was still sending.
        await client.send(stuffed(MESSAGE))
        code, lines = await client.reply()
        self.assertEqual(code, 550)
        self.assertIn('5.1.1', lines[0])
        # The next RCPT is refused too.
        await client.cmd('MAIL FROM:<sender@example.test>')
        self.assertEqual((await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 550)

    async def test_a_connection_that_keeps_guessing_is_dropped(self):
        await self.start(max_bad_recipients=3)
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<sender@example.test>')
        for _ in range(2):
            self.assertEqual((await client.cmd(f'RCPT TO:<{UNKNOWN_ADDRESS}>'))[0], 550)
        self.assertEqual((await client.cmd(f'RCPT TO:<{UNKNOWN_ADDRESS}>'))[0], 550)
        self.assertEqual((await client.reply())[0], 421)
        self.assertIsNone((await client.reply())[0], 'the server closed the connection')

    async def test_only_a_no_is_remembered_and_only_briefly(self):
        await self.start()
        for _ in range(3):
            client = await self.connect()
            await client.greeted()
            await client.cmd('MAIL FROM:<sender@example.test>')
            await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
            await client.cmd('RSET')
            await client.cmd('MAIL FROM:<sender@example.test>')
            await client.cmd(f'RCPT TO:<{UNKNOWN_ADDRESS}>')
        asked = [r[2]['address'] for r in self.core.posts('/api/v1/inbound/recipient')]
        self.assertEqual(asked.count(ACTIVE_ADDRESS), 3, 'a yes is asked again every time')
        self.assertEqual(asked.count(UNKNOWN_ADDRESS), 1, 'a no is remembered for a few seconds')

    def test_a_no_is_forgotten_after_10_seconds_and_the_cache_is_bounded(self):
        now = [1000.0]
        cache = bridge.RefusedCache(10, 3, clock=lambda: now[0])
        cache.add('no')
        now[0] += 9.9
        self.assertTrue(cache.refused('no'))
        now[0] += 0.2
        self.assertFalse(cache.refused('no'))
        for key in 'abcd':
            cache.add(key)
        self.assertLessEqual(len(cache.items), 3)


class ProtocolTests(BridgeCase):
    async def test_no_auth_vrfy_or_expn(self):
        await self.start()
        client = await self.connect()
        lines = await client.greeted()
        self.assertFalse(any('AUTH' in line or 'VRFY' in line or 'EXPN' in line for line in lines))
        for command in ('VRFY someone', 'EXPN list', 'AUTH PLAIN AGEAYg==', 'HELP', 'TURN'):
            self.assertEqual((await client.cmd(command))[0], 502, command)
        self.assertEqual((await client.cmd('BOGUS'))[0], 500)
        self.assertEqual((await client.cmd('MAIL FROM:<a@example.test>'))[0], 250)
        self.assertEqual((await client.cmd('MAIL FROM:<a@example.test>'))[0], 503, 'nested MAIL')
        self.assertEqual((await client.cmd('RSET'))[0], 250)
        self.assertEqual((await client.cmd('NOOP'))[0], 250)
        self.assertEqual((await client.cmd('QUIT'))[0], 221)

    async def test_commands_come_in_order(self):
        await self.start()
        client = await self.connect()
        self.assertEqual((await client.reply())[0], 220)
        self.assertEqual((await client.cmd('MAIL FROM:<a@example.test>'))[0], 503, 'EHLO first')
        await client.cmd('EHLO client.example.test')
        self.assertEqual((await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 503, 'MAIL first')
        self.assertEqual((await client.cmd('MAIL FROM:<a@example.test> BOGUS=1'))[0], 555)
        self.assertEqual((await client.cmd('MAIL FROM a@example.test'))[0], 501)

    async def test_declared_size_over_the_limit_is_refused_at_mail(self):
        await self.start(max_message_bytes=1000)
        client = await self.connect()
        lines = await client.greeted()
        self.assertIn('250-SIZE 1000', lines)
        code, lines = await client.cmd('MAIL FROM:<a@example.test> SIZE=1001')
        self.assertEqual(code, 552)
        self.assertEqual((await client.cmd('MAIL FROM:<a@example.test> SIZE=1000'))[0], 250)

    async def test_an_oversized_message_is_refused_with_552_and_the_connection_stays_usable(self):
        await self.start(max_message_bytes=2000)
        client = await self.connect()
        await client.greeted()
        big = MESSAGE + (b'x' * 70 + b'\r\n') * 60
        code, lines = await self.deliver(client, message=big)
        self.assertEqual(code, 552)
        self.assertIn('5.3.4', lines[0])
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [])
        self.assertEqual((await client.cmd('NOOP'))[0], 250, 'the reply came after the terminator, so we are in step')
        self.assertEqual((await self.deliver(client))[0], 250, 'a message under the limit still goes through')

    async def test_a_flood_far_past_the_limit_ends_the_connection(self):
        await self.start(max_message_bytes=1000, discard_slack_bytes=2000)
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<a@example.test>')
        await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        await client.cmd('DATA')
        with contextlib.suppress(ConnectionError):
            await client.send((b'y' * 70 + b'\r\n') * 200)
        code, _ = await client.reply()
        self.assertEqual(code, 552)

    async def test_one_huge_unterminated_line_ends_the_connection_at_the_cutoff(self):
        # 1000 bytes allowed + 500 slack: a line that never ends is cut off there, not drained to its end.
        client = await self.start_data(max_message_bytes=1000, discard_slack_bytes=500, max_line_bytes=998)
        sent = 0
        with contextlib.suppress(ConnectionError):
            for _ in range(60):
                await client.send(b'q' * 1000)
                sent += 1000
                await asyncio.sleep(0.005)
        self.assertLess(sent, 60_000, 'the sender was cut off before it finished')
        with contextlib.suppress(ConnectionError):   # the reset can overtake the reply
            code, lines = await client.reply()
            self.assertEqual(code, 552)
            self.assertIn('closing connection', lines[0])
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [])

    async def assert_cut_off(self, flood):
        client = await self.start_data(max_message_bytes=1024, discard_slack_bytes=512, max_line_bytes=998)
        await client.send(flood + b'.\r\n')              # the terminator arrives in the same read as the overrun
        code, lines = await client.reply()
        self.assertEqual(code, 552)
        self.assertIn('closing connection', lines[0])
        with contextlib.suppress(ConnectionError, asyncio.IncompleteReadError):
            client.writer.write(b'NOOP\r\n')
            await client.writer.drain()
            self.assertIsNone((await client.reply())[0], 'the connection was closed, not left open for more mail')
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [])

    async def test_a_flood_of_short_lines_with_the_terminator_in_the_same_read_closes_the_connection(self):
        await self.assert_cut_off(b'x\r\n' * 10000)

    async def test_a_flood_of_long_lines_with_the_terminator_in_the_same_read_closes_the_connection(self):
        await self.assert_cut_off((b'y' * 900 + b'\r\n') * 20)

    async def test_a_message_just_under_the_cutoff_that_is_over_the_size_limit_is_refused_but_the_session_stays(self):
        client = await self.start_data(max_message_bytes=1024, discard_slack_bytes=512, max_line_bytes=998)
        await client.send((b'z' * 100 + b'\r\n') * 12 + b'.\r\n')      # 1212 bytes: over 1024, under 1536
        self.assertEqual((await client.reply())[0], 552)
        self.assertEqual((await client.cmd('NOOP'))[0], 250)

    async def test_bytes_dropped_inside_an_over_long_line_count_toward_the_cutoff(self):
        client = await self.start_data(max_message_bytes=1000, discard_slack_bytes=500, max_line_bytes=998)
        await client.send(b'w' * 1200)                      # over the line limit: dropped
        await client.send(b'w' * 600)                       # 1800 in total: past 1000 + 500
        code, _ = await client.reply()
        self.assertEqual(code, 552)

    async def test_a_nul_byte_in_the_message_is_a_permanent_failure(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        code, lines = await self.deliver(client, message=MESSAGE.replace(b'Last line.', b'Last\x00line.'))
        self.assertEqual(code, 554)
        self.assertIn('5.6.0', lines[0])
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [])
        self.assertEqual((await client.cmd('NOOP'))[0], 250, 'still in step')

    async def test_an_over_long_message_line_is_refused_with_554(self):
        await self.start(max_line_bytes=998)
        client = await self.connect()
        await client.greeted()
        long_line = MESSAGE + b'z' * 3000 + b'\r\nafter\r\n'
        code, lines = await self.deliver(client, message=long_line)
        self.assertEqual(code, 554)
        self.assertIn('5.6.0', lines[0])
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [])
        self.assertEqual((await client.cmd('NOOP'))[0], 250)

    async def test_an_over_long_command_line_gets_500(self):
        await self.start(max_command_bytes=100)
        client = await self.connect()
        await client.greeted()
        self.assertEqual((await client.cmd('NOOP ' + 'a' * 500))[0], 500)
        self.assertEqual((await client.cmd('NOOP'))[0], 250)

    async def test_bare_lf_in_a_message_is_refused_and_cannot_smuggle_commands(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<a@example.test>')
        await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        await client.cmd('DATA')
        smuggled = MESSAGE.replace(b'Last line.\r\n', b'Last line.\n.\nMAIL FROM:<evil@example.test>\nRCPT TO:<x@in.example.net>\nDATA\nsmuggled\n.\n\r\n')
        await client.send(stuffed(smuggled))
        code, lines = await client.reply()
        self.assertEqual(code, 550)
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [], 'neither the message nor a smuggled one was accepted')
        self.assertEqual((await client.cmd('NOOP'))[0], 250, 'exactly one reply was sent for the whole block')
        # A bare CR is refused the same way.
        await client.cmd('MAIL FROM:<a@example.test>')
        await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        await client.cmd('DATA')
        await client.send(stuffed(MESSAGE.replace(b'Last line.', b'Last\rline.')))
        self.assertEqual((await client.reply())[0], 550)

    async def test_a_bare_lf_command_is_refused(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        await client.send(b'NOOP\nMAIL FROM:<a@example.test>\r\n')
        self.assertEqual((await client.reply())[0], 500)
        self.assertEqual((await client.cmd('NOOP'))[0], 250)

    async def test_an_empty_message_is_refused(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<a@example.test>')
        await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        await client.cmd('DATA')
        await client.send(b'.\r\n')
        self.assertEqual((await client.reply())[0], 554)

    async def test_helo_works_and_8bit_text_is_accepted(self):
        await self.start()
        client = await self.connect()
        await client.reply()
        self.assertEqual((await client.cmd('HELO client.example.test'))[0], 250)
        message = MESSAGE.replace(b'synthetic newsletter', 'synthétique newsletter'.encode())
        self.assertEqual((await self.deliver(client, message=message))[0], 250)
        self.assertIn('synthétique', self.core.posts('/api/v1/inbound/message')[0][2]['item']['content'])


class CoreFailureTests(BridgeCase):
    async def test_an_unreachable_core_gives_451_at_rcpt_and_at_the_end_of_data(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<a@example.test>')
        self.assertEqual((await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 250)
        await client.cmd('DATA')
        await asyncio.to_thread(self.core.close)
        await client.send(stuffed(MESSAGE))
        code, lines = await client.reply()
        self.assertEqual(code, 451)
        self.assertIn('4.3.0', lines[0])
        # A new address is not in the cache, and the core is gone.
        await client.cmd('MAIL FROM:<a@example.test>')
        self.assertEqual((await client.cmd(f'RCPT TO:<{OTHER_ADDRESS}>'))[0], 451)

    async def test_a_failing_core_gives_451_and_a_refusing_core_gives_a_permanent_code(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        for status, expected in ((500, 451), (503, 451), (401, 451), (404, 451), (429, 451), (422, 554), (400, 554), (413, 552)):
            self.core.status = 200
            await client.cmd('MAIL FROM:<a@example.test>')
            self.assertEqual((await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>'))[0], 250)
            await client.cmd('DATA')
            self.core.status = status
            await client.send(stuffed(MESSAGE))
            self.assertEqual((await client.reply())[0], expected, status)

    async def test_a_core_answer_in_the_wrong_shape_is_a_temporary_failure(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<a@example.test>')
        self.core.delivered = -1
        await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        await client.cmd('DATA')
        await client.send(stuffed(MESSAGE))
        self.assertEqual((await client.reply())[0], 451)


class LimitTests(BridgeCase):
    async def test_an_idle_client_is_dropped_with_421(self):
        await self.start(command_timeout=0.3)
        client = await self.connect()
        await client.greeted()
        code, lines = await client.reply()
        self.assertEqual(code, 421)
        self.assertIn('4.4.2', lines[0])
        self.assertIsNone((await client.reply())[0])

    async def drip(self, client, data, interval, seconds):
        """Send `data` one byte at a time, one per `interval`, until the server hangs up or `seconds` pass.
        Returns how long the connection lasted."""
        loop = asyncio.get_running_loop()
        started = loop.time()
        alive = True

        async def watch():
            nonlocal alive
            with contextlib.suppress(Exception):
                while await client.reader.read(4096):
                    pass
            alive = False

        watcher = asyncio.create_task(watch())
        try:
            index = 0
            while alive and loop.time() - started < seconds:
                try:
                    await client.send(data[index % len(data):index % len(data) + 1])
                except ConnectionError:
                    break
                index += 1
                await asyncio.sleep(interval)
        finally:
            watcher.cancel()
        return loop.time() - started

    async def test_a_byte_drip_that_beats_every_idle_timeout_still_hits_the_message_deadline(self):
        # A byte every .08 s never lets the .15 s idle timeout fire; only the absolute deadline can stop it.
        client = await self.start_data(data_idle_timeout=0.15, data_timeout=0.4, session_timeout=30)
        lasted = await self.drip(client, b'x', 0.08, 3)
        self.assertLess(lasted, 1.0, 'dropped at the message deadline, not at the session limit')
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [])

    async def test_a_byte_drip_inside_one_unterminated_line_hits_the_same_deadline(self):
        client = await self.start_data(data_idle_timeout=0.15, data_timeout=0.4, session_timeout=30, max_line_bytes=998)
        await client.send(b'Subject: ' + b'y' * 200)   # a partial line, then the drip
        lasted = await self.drip(client, b'z', 0.08, 3)
        self.assertLess(lasted, 1.0)

    async def test_a_client_that_goes_quiet_during_data_is_dropped(self):
        await self.start(data_idle_timeout=0.3, data_timeout=10)
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<a@example.test>')
        await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        await client.cmd('DATA')
        await client.send(b'Subject: slow\r\n')
        self.assertEqual((await client.reply())[0], 421)

    async def test_the_whole_connection_has_a_time_limit(self):
        await self.start(session_timeout=0.5)
        client = await self.connect()
        await client.greeted()
        codes = []
        for _ in range(8):
            await asyncio.sleep(0.15)
            code, _ = await client.cmd('NOOP')
            codes.append(code)
            if code != 250:
                break
        self.assertEqual(codes[-1], 421, codes)

    async def test_connections_over_the_limit_get_421(self):
        await self.start(max_connections=2, max_connections_per_client=10)
        first, second = await self.connect(), await self.connect()
        await first.greeted()
        await second.greeted()
        third = await self.connect()
        code, lines = await third.reply()
        self.assertEqual(code, 421)
        self.assertIn('4.3.2', lines[0])
        await first.cmd('QUIT')
        await asyncio.sleep(0.1)
        fourth = await self.connect()
        self.assertEqual((await fourth.reply())[0], 220, 'a freed slot is reused')

    async def test_connections_per_client_address_are_limited(self):
        await self.start(max_connections=10, max_connections_per_client=1)
        first = await self.connect()
        await first.greeted()
        second = await self.connect()
        self.assertEqual((await second.reply())[0], 421)

    async def test_a_connection_that_keeps_sending_bad_commands_is_dropped(self):
        await self.start(max_errors=3)
        client = await self.connect()
        await client.greeted()
        codes = [(await client.cmd('BOGUS'))[0] for _ in range(3)]
        self.assertEqual(codes, [500, 500, 500])
        self.assertEqual((await client.reply())[0], 421)

    def test_client_keys(self):
        self.assertEqual(bridge.client_key(('192.0.2.7', 1)), '192.0.2.7')
        self.assertEqual(bridge.client_key(('::ffff:192.0.2.7', 1, 0, 0)), '192.0.2.7')
        self.assertEqual(bridge.client_key(('2001:db8::1', 1, 0, 0)), bridge.client_key(('2001:db8::ffff', 1, 0, 0)), 'one /64 is one client')
        self.assertEqual(bridge.client_key(None), 'unknown')


class MemoryTests(BridgeCase):
    async def test_the_budget_is_released_when_a_message_ends(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        self.assertEqual((await self.deliver(client))[0], 250)
        self.assertEqual(self.server.inflight, 0)
        self.assertEqual((await self.deliver(client, message=MESSAGE.replace(b'..not', b'...not')))[0], 250)
        await client.cmd('QUIT')
        await asyncio.sleep(0.1)
        self.assertEqual(self.server.inflight, 0)

    async def test_a_message_that_would_pass_the_budget_closes_the_connection_with_421(self):
        await self.start(max_inflight_bytes=3000)
        client = await self.connect()
        await client.greeted()
        await client.cmd('MAIL FROM:<a@example.test>')
        await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        await client.cmd('DATA')
        with contextlib.suppress(ConnectionError):
            await client.send((b'x' * 70 + b'\r\n') * 100)
        code, lines = await client.reply()
        self.assertEqual(code, 421)
        self.assertIn('4.3.1', lines[0])
        await asyncio.sleep(0.1)
        self.assertEqual(self.server.inflight, 0, 'what the dropped connection held is given back')
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [])

    async def test_while_the_budget_is_used_up_a_new_data_gets_452(self):
        raw = len(MESSAGE)
        self.core.delay = 0.6
        await self.start(max_inflight_bytes=raw)       # exactly one message of this size fits
        first, second = await self.connect(), await self.connect()
        await first.greeted()
        await second.greeted()
        await first.cmd('MAIL FROM:<a@example.test>')
        await first.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        await first.cmd('DATA')
        await first.send(stuffed(MESSAGE))                 # now being handed to the slow core: the budget is used up
        await asyncio.sleep(0.25)
        await second.cmd('MAIL FROM:<a@example.test>')
        await second.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        code, lines = await second.cmd('DATA')
        self.assertEqual(code, 452)
        self.assertIn('4.3.1', lines[0])
        self.assertEqual((await first.reply())[0], 250, 'the message already in flight is not harmed')
        await second.cmd('RSET')
        self.assertEqual((await self.deliver(second))[0], 250, 'and the other sender can try again')

    async def test_many_short_lines_are_held_as_one_buffer(self):
        # 20000 one-character lines: the old list of lines needed many times the message size.
        await self.start()
        client = await self.connect()
        await client.greeted()
        body = MESSAGE + b'a\r\n' * 20000
        self.assertEqual((await self.deliver(client, message=body))[0], 250)
        item = self.core.posts('/api/v1/inbound/message')[0][2]['item']
        self.assertGreater(len(item['content']), 20000)


@unittest.skipUnless(shutil.which('openssl'), 'the openssl command is needed to make a throwaway certificate')
class TlsTests(BridgeCase):
    def make_certificate(self, name='localhost'):
        directory = Path(tempfile.mkdtemp(prefix='lf-inbound-test-'))
        self.addCleanup(shutil.rmtree, directory, True)
        cert, key = directory / 'cert.pem', directory / 'key.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
                        '-keyout', str(key), '-out', str(cert), '-days', '1', '-subj', f'/CN={name}',
                        '-addext', f'subjectAltName=DNS:{name},IP:127.0.0.1'], check=True, capture_output=True)
        return cert, key

    async def test_starttls_works_with_a_throwaway_certificate(self):
        cert, key = self.make_certificate()
        await self.start(tls_cert_file=str(cert), tls_key_file=str(key))
        client = await self.connect()
        lines = await client.greeted()
        self.assertIn('250 STARTTLS', lines)
        self.assertEqual((await client.cmd('STARTTLS extra'))[0], 501)
        self.assertEqual((await client.cmd('STARTTLS'))[0], 220)
        context = ssl.create_default_context(cafile=str(cert))
        await client.writer.start_tls(context, server_hostname='localhost')
        self.assertEqual((await client.cmd('MAIL FROM:<a@example.test>'))[0], 503, 'the greeting is forgotten: EHLO again')
        code, lines = await client.cmd('EHLO client.example.test')
        self.assertEqual(code, 250)
        self.assertFalse(any('STARTTLS' in line for line in lines), 'not offered twice')
        self.assertEqual((await client.cmd('STARTTLS'))[0], 503)
        self.assertEqual((await self.deliver(client))[0], 250)
        self.assertEqual(len(self.core.posts('/api/v1/inbound/message')), 1)
        await client.cmd('QUIT')
        await asyncio.sleep(0.1)
        self.assertIn('"tls":true', self.stdout.getvalue())

    async def test_without_a_certificate_starttls_is_not_offered(self):
        await self.start()
        client = await self.connect()
        lines = await client.greeted()
        self.assertFalse(any('STARTTLS' in line for line in lines))
        self.assertEqual((await client.cmd('STARTTLS'))[0], 502)

    async def test_commands_sent_before_the_handshake_are_never_run_after_it(self):
        cert, key = self.make_certificate()
        await self.start(tls_cert_file=str(cert), tls_key_file=str(key))
        client = await self.connect()
        await client.greeted()
        await client.send(b'STARTTLS\r\nMAIL FROM:<evil@example.test>\r\n')
        code, _ = await client.reply()
        self.assertEqual(code, 554)
        self.assertIsNone((await client.reply())[0])

    async def test_starttls_split_across_writes_still_completes_a_real_handshake(self):
        cert, key = self.make_certificate()
        await self.start(tls_cert_file=str(cert), tls_key_file=str(key))
        client = await self.connect()
        await client.greeted()
        for piece in (b'STA', b'RTT', b'LS\r', b'\n'):
            await client.send(piece)
            await asyncio.sleep(0.02)
        self.assertEqual((await client.reply())[0], 220)
        await client.writer.start_tls(ssl.create_default_context(cafile=str(cert)), server_hostname='localhost')
        self.assertEqual((await client.cmd('EHLO client.example.test'))[0], 250)
        self.assertEqual((await self.deliver(client))[0], 250)

    async def test_starttls_fails_closed_if_anything_sits_in_the_stream_reader(self):
        # The window the review described: bytes reach the stream reader after the last read returned and
        # before the transport is paused. Simulated deterministically by feeding the reader by hand.
        cert, key = self.make_certificate()
        await self.start(tls_cert_file=str(cert), tls_key_file=str(key))

        class Transport:
            paused = False
            def pause_reading(self): self.paused = True

        class Writer:
            def __init__(self): self.transport, self.sent, self.started = Transport(), b'', False
            def write(self, data): self.sent += data
            async def drain(self): pass
            async def start_tls(self, *args, **kwargs): self.started = True

        for feed, own_buffer in ((b'MAIL FROM:<evil@example.test>\r\n', b''), (b'', b'MAIL FROM:<evil'), (b'x', b'y')):
            reader, writer = asyncio.StreamReader(), Writer()
            session = bridge.Session(self.server, reader, writer)
            session.buffer += own_buffer
            reader.feed_data(feed)
            with self.assertRaises(bridge.Quit) as stop:
                await session.starttls('')
            self.assertEqual(stop.exception.outcome, 'tls-injection')
            self.assertTrue(writer.sent.startswith(b'554'), 'refused, not 220')
            self.assertFalse(writer.started, 'no handshake was started')
        # With nothing buffered anywhere, the handshake goes ahead.
        reader, writer = asyncio.StreamReader(), Writer()
        session = bridge.Session(self.server, reader, writer)
        await session.starttls('')
        self.assertTrue(writer.sent.startswith(b'220') and writer.started and writer.transport.paused)
        self.assertTrue(session.tls)

    async def test_a_client_that_never_finishes_the_handshake_is_dropped(self):
        cert, key = self.make_certificate()
        await self.start(tls_cert_file=str(cert), tls_key_file=str(key), tls_timeout=0.3)
        client = await self.connect()
        await client.greeted()
        self.assertEqual((await client.cmd('STARTTLS'))[0], 220)
        self.assertIsNone((await client.reply(timeout=3))[0], 'closed without a reply')

    def test_a_renewed_certificate_is_picked_up_without_a_restart(self):
        cert, key = self.make_certificate()
        tls = bridge.TlsContext(str(cert), str(key))
        first = tls.current()
        self.assertIs(tls.current(), first)
        new_cert, new_key = self.make_certificate()
        shutil.copy(new_cert, cert)
        shutil.copy(new_key, key)
        os.utime(cert, ns=(1, cert.stat().st_mtime_ns + 5_000_000_000))
        self.assertIsNot(tls.current(), first)
        # A broken file keeps the certificate already loaded.
        loaded = tls.current()
        cert.write_text('not a certificate')
        os.utime(cert, ns=(1, cert.stat().st_mtime_ns + 9_000_000_000))
        self.assertIs(tls.current(), loaded)

    def test_a_certificate_directory_that_is_switched_to_a_new_release_is_picked_up(self):
        first, first_key = self.make_certificate('first.example.test')
        second, second_key = self.make_certificate('second.example.test')
        root = Path(tempfile.mkdtemp(prefix='lf-inbound-releases-'))
        self.addCleanup(shutil.rmtree, root, True)
        for name, (cert, key) in {'r1': (first, first_key), 'r2': (second, second_key)}.items():
            (root / name).mkdir()
            shutil.copy(cert, root / name / 'mx.crt')
            shutil.copy(key, root / name / 'mx.key')
        (root / 'current').symlink_to('r1')
        tls = bridge.TlsContext(str(root / 'current' / 'mx.crt'), str(root / 'current' / 'mx.key'))
        loaded = tls.current()
        self.assertIs(tls.current(), loaded)
        (root / 'next').symlink_to('r2')
        os.replace(root / 'next', root / 'current')      # the atomic switch the sync script makes
        self.assertIsNot(tls.current(), loaded, 'the new release is loaded without a restart')
        # A pair that does not belong together never replaces the working one.
        (root / 'r3').mkdir()
        shutil.copy(first, root / 'r3' / 'mx.crt')
        shutil.copy(second_key, root / 'r3' / 'mx.key')
        working = tls.current()
        (root / 'next').symlink_to('r3')
        os.replace(root / 'next', root / 'current')
        self.assertIs(tls.current(), working)
        # And a restart on a mismatched pair does not start with it.
        with self.assertRaises(ssl.SSLError):
            bridge.TlsContext(str(root / 'current' / 'mx.crt'), str(root / 'current' / 'mx.key'))

    def test_a_missing_certificate_stops_the_start(self):
        with self.assertRaises(OSError):
            bridge.TlsContext('/nonexistent/cert.pem', '/nonexistent/key.pem')


class LoggingTests(BridgeCase):
    async def test_nothing_it_logs_contains_an_address_a_subject_or_a_body(self):
        self.core.active.add(OTHER_ADDRESS)
        await self.start()
        client = await self.connect()
        await client.greeted()
        await self.deliver(client, [ACTIVE_ADDRESS], sender='private-sender@example.test')
        await client.cmd('MAIL FROM:<private-sender@example.test>')
        await client.cmd(f'RCPT TO:<{UNKNOWN_ADDRESS}>')
        await client.cmd('RCPT TO:<someone@elsewhere.example.test>')
        self.core.status = 500
        await client.cmd('RSET')
        await client.cmd('MAIL FROM:<private-sender@example.test>')
        await client.cmd(f'RCPT TO:<{ACTIVE_ADDRESS}>')
        await client.cmd('QUIT')
        await asyncio.sleep(0.2)
        output = self.stdout.getvalue()
        self.assertIn('"event":"connection"', output)
        for secret in (ACTIVE, 'abcdefghjk', 'pqrstuvwxy', 'zzzzzzzz', DOMAIN, 'example.test', 'private-sender', 'Example Editor',
                       SUBJECT, 'Subject', BODY_WORD, 'newsletter', '127.0.0.1', 'localhost', TOKEN, 'Bearer'):
            self.assertNotIn(secret, output, secret)
        for line in output.strip().splitlines():
            record = json.loads(line)
            self.assertIn('event', record)

    def test_log_values_must_be_codes(self):
        with self.assertRaises(ValueError):
            bridge.log('bad', detail='someone@example.test')
        with self.assertRaises(ValueError):
            bridge.log('bad', detail='free text with spaces')
        with contextlib.redirect_stdout(io.StringIO()) as out:
            bridge.log('ok', outcome='quit', codes={250: 2}, tls=False, bytes=12)
        self.assertEqual(json.loads(out.getvalue())['codes'], {'250': 2})


class SettingsTests(unittest.TestCase):
    def env(self, **extra):
        return {'LF_INBOUND_DOMAIN': DOMAIN, 'LF_INBOUND_TOKEN': TOKEN, **extra}

    def test_the_documented_defaults(self):
        settings = bridge.settings_from_env(self.env())
        self.assertEqual((settings.max_message_bytes, settings.max_inflight_bytes, settings.max_connections,
                          settings.max_connections_per_client, settings.max_line_bytes, settings.max_command_bytes),
                         (10 * 1024 * 1024, 32 * 1024 * 1024, 25, 3, 4096, 1024))
        self.assertEqual(settings.negative_cache_seconds, 10)
        self.assertEqual((settings.bind, settings.port), ('127.0.0.1', 2525))
        self.assertEqual(settings.greeting_name, DOMAIN)

    def test_the_limits_can_be_set(self):
        settings = bridge.settings_from_env(self.env(
            LF_INBOUND_MAX_MESSAGE_BYTES='1000', LF_INBOUND_MAX_INFLIGHT_BYTES='5000', LF_INBOUND_BIND='0.0.0.0',
            LF_INBOUND_PORT='25', LF_INBOUND_HOSTNAME='MX.example.net'))
        self.assertEqual((settings.max_message_bytes, settings.max_inflight_bytes, settings.bind, settings.port, settings.hostname),
                         (1000, 5000, '0.0.0.0', 25, 'mx.example.net'))

    def test_bad_settings_are_refused(self):
        for bad in ({'LF_INBOUND_DOMAIN': ''}, {'LF_INBOUND_DOMAIN': 'not a host'}, {'LF_INBOUND_TOKEN': 'short'},
                    {'LF_INBOUND_CORE_URL': 'ftp://core'}, {'LF_INBOUND_MAX_INFLIGHT_BYTES': '0'},
                    {'LF_INBOUND_TLS_CERT_FILE': '/tmp/only-the-cert'}):
            with self.assertRaises(ValueError, msg=str(bad)):
                bridge.settings_from_env({**self.env(), **bad})
        with self.assertRaises(ValueError):
            bridge.settings_from_env({'LF_INBOUND_DOMAIN': DOMAIN})

    def test_the_token_can_come_from_a_private_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'token'
            path.write_text(TOKEN + '\n')
            path.chmod(0o600)
            settings = bridge.settings_from_env({'LF_INBOUND_DOMAIN': DOMAIN, 'LF_INBOUND_TOKEN_FILE': str(path)})
            self.assertEqual(settings.token, TOKEN)
            path.chmod(0o604)
            with self.assertRaises(ValueError):
                bridge.settings_from_env({'LF_INBOUND_DOMAIN': DOMAIN, 'LF_INBOUND_TOKEN_FILE': str(path)})

    def test_the_process_refuses_to_start_without_configuration_and_names_no_value(self):
        result = subprocess.run([sys.executable, '-B', str(HERE.parent / 'bridge.py')], capture_output=True, text=True,
                                env={'PATH': os.environ.get('PATH', ''), 'LF_INBOUND_TOKEN': TOKEN, 'LF_INBOUND_DOMAIN': 'bad domain'})
        self.assertEqual(result.returncode, 2)
        self.assertNotIn(TOKEN, result.stdout + result.stderr)

    def test_the_process_serves_and_stops_on_sigterm(self):
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        process = subprocess.Popen([sys.executable, '-B', str(HERE.parent / 'bridge.py')], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                   env={'PATH': os.environ.get('PATH', ''), 'LF_INBOUND_TOKEN': TOKEN, 'LF_INBOUND_DOMAIN': DOMAIN,
                                        'LF_INBOUND_PORT': str(port), 'LF_INBOUND_BIND': '127.0.0.1'})
        try:
            first = process.stdout.readline()
            self.assertEqual(json.loads(first)['event'], 'start')
            with socket.create_connection(('127.0.0.1', port), timeout=5) as connection:
                self.assertTrue(connection.recv(100).startswith(b'220 '))
            process.terminate()
            self.assertEqual(process.wait(timeout=15), 0)
        finally:
            if process.poll() is None:
                process.kill()
            process.stdout.close()
            process.stderr.close()


if __name__ == '__main__':
    unittest.main()
