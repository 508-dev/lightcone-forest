"""MIME structure limits (bridges/lfmail.check_structure) and the bridge's use of them: a message with too many
parts, too much nesting or too many headers is refused for good before Python's email parser builds anything,
and only a few messages are parsed at once. Run with: python3 -B -m unittest discover -s bridges/inbound/test
"""
import asyncio
import sys
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from test_bridge import ACTIVE_ADDRESS, MESSAGE, BridgeCase, bridge, lfmail  # noqa: E402

TOP = 'From: Example Editor <editor@example.test>\r\nSubject: Structure\r\nMessage-ID: <s-{n}@example.test>\r\nMIME-Version: 1.0\r\n'


def multipart(parts, boundary='b', extra=''):
    body = ''.join(f'--{boundary}\r\nContent-Type: text/plain\r\n\r\npart {i}\r\n' for i in range(parts)) + f'--{boundary}--\r\n'
    return (TOP.format(n=parts) + f'Content-Type: multipart/mixed; boundary="{boundary}"\r\n{extra}\r\n' + body).encode()


def nested(depth):
    text = TOP.format(n=depth) + 'Content-Type: multipart/mixed; boundary="b0"\r\n\r\n'
    for level in range(1, depth + 1):
        text += f'--b{level - 1}\r\nContent-Type: multipart/mixed; boundary="b{level}"\r\n\r\n'
    return (text + f'--b{depth}\r\nContent-Type: text/plain\r\n\r\ninnermost\r\n').encode()


def with_content_type(value, parts=20_000, boundary='b'):
    """A message whose Content-Type header is exactly `value` and whose body has `parts` parts under `boundary`."""
    body = ''.join(f'--{boundary}\r\nContent-Type: text/plain\r\n\r\npart {i}\r\n' for i in range(parts)) + f'--{boundary}--\r\n'
    return (TOP.format(n=parts) + f'Content-Type: {value}\r\n\r\n' + body).encode()


# Content-Type headers that try to make a check look at a different boundary than the parser does.
# Each is paired with a body whose real parts are delimited by `b`.
DECOYS = {
    'a decoy inside a quoted parameter value': 'multipart/mixed; name="boundary=decoy"; boundary="b"',
    'a decoy inside a quoted value, unquoted real boundary': 'multipart/mixed; name="boundary=decoy"; boundary=b',
    'an x-boundary parameter': 'multipart/mixed; x-boundary=decoy; boundary="b"',
    'an x-boundary parameter after the real one': 'multipart/mixed; boundary="b"; x-boundary=decoy',
    'duplicate boundary parameters, the parser takes the first': 'multipart/mixed; boundary="b"; boundary="decoy"',
}


class CheckStructure(unittest.TestCase):
    def refused(self, raw, **limits):
        with self.assertRaises(lfmail.TooComplex) as caught:
            lfmail.check_structure(raw, **limits)
        return str(caught.exception)

    def test_ordinary_messages_pass(self):
        lfmail.check_structure(MESSAGE)
        lfmail.check_structure(multipart(5))
        lfmail.check_structure(multipart(lfmail.MAX_MIME_PARTS))            # exactly the limit
        lfmail.check_structure(nested(lfmail.MAX_MIME_DEPTH - 1))             # the innermost text part is at the limit
        lfmail.check_structure(b'Subject: x\r\n\r\n' + b'a body line\r\n' * 200_000)   # a long plain body is fine
        lfmail.check_structure(b'Subject: headers only, no blank line')

    def test_too_many_parts(self):
        self.assertEqual(self.refused(multipart(lfmail.MAX_MIME_PARTS + 1)), 'parts')
        self.assertEqual(self.refused(multipart(20_000)), 'parts')
        self.assertEqual(self.refused(multipart(10), max_parts=9), 'parts')

    def test_too_deep(self):
        self.assertEqual(self.refused(nested(lfmail.MAX_MIME_DEPTH)), 'depth')
        self.assertEqual(self.refused(nested(2), max_depth=2), 'depth')

    def test_forwarded_messages_count_as_nesting(self):
        raw = b'Subject: a\r\nContent-Type: message/rfc822\r\n\r\n' * 12 + b'Subject: b\r\n\r\nbody'
        self.assertEqual(self.refused(raw), 'depth')

    def test_too_many_header_lines_or_bytes(self):
        self.assertEqual(self.refused(b'X-Spam: yes\r\n' * (lfmail.MAX_HEADER_LINES + 1) + b'\r\nbody'), 'header lines')
        self.assertEqual(self.refused(b'X-Big: ' + b'a' * (lfmail.MAX_HEADER_BYTES + 10) + b'\r\n\r\nbody'), 'header bytes')
        self.assertEqual(self.refused(b'X-Never-Ends: ' + b'a' * (lfmail.MAX_HEADER_BYTES + 10)), 'header bytes')
        self.assertEqual(self.refused(multipart(3, extra='X-Pad: ' + 'a' * 50 + '\r\n'), max_header_bytes=60), 'header bytes')

    def test_part_headers_count_too(self):
        heavy = ('--b\r\nContent-Type: text/plain\r\n' + 'X-Pad: x\r\n' * 600 + '\r\nbody\r\n').encode()
        raw = (TOP.format(n=1) + 'Content-Type: multipart/mixed; boundary="b"\r\n\r\n').encode() + heavy + b'--b--\r\n'
        self.assertEqual(self.refused(raw), 'header lines')

    def test_a_boundary_the_parser_would_accept_is_counted(self):
        # Boundary lines with trailing text, and a quoted boundary with odd characters.
        body = ''.join(f'--=_Part_1.2+3 trailing\r\nContent-Type: text/plain\r\n\r\nx\r\n' for _ in range(300))
        raw = (TOP.format(n=1) + 'Content-Type: multipart/alternative;\r\n boundary="=_Part_1.2+3"\r\n\r\n' + body).encode()
        self.assertEqual(self.refused(raw), 'parts')

    def parsed_parts(self, raw):
        """How many leaf parts Python's own parser makes of the message, and which boundary it used."""
        from email.parser import BytesParser
        import email.policy
        msg = BytesParser(policy=email.policy.default).parsebytes(raw)
        return (len(msg.get_payload()) if msg.is_multipart() else 0), msg.get_boundary()

    def test_the_check_and_the_parser_use_the_same_boundary(self):
        # Whichever boundary the parser picks for a header like these, the check walks the same one: when the
        # parser would make 20,000 parts, the check refuses; it never passes a message because it read another boundary.
        for label, value in DECOYS.items():
            with self.subTest(label):
                raw = with_content_type(value)
                made, used = self.parsed_parts(raw)
                self.assertEqual(used, 'b', label)
                self.assertEqual(made, 20_000, label)
                self.assertEqual(self.refused(raw), 'parts', label)
        # And the other way round: the parser takes the first of two boundary parameters, so with the decoy first it
        # does not split a body delimited by `b`, and the check must not either. Where the parser uses the decoy (so the body is not split), the check passes.
        for value in ('multipart/mixed; boundary="decoy"; boundary="b"', 'multipart/mixed; boundary="b"; boundary="decoy"'):
            raw = with_content_type(value, boundary='decoy')
            made, used = self.parsed_parts(raw)
            if used == 'decoy':
                self.assertEqual(made, 20_000)
                self.assertEqual(self.refused(raw), 'parts')
            else:
                self.assertEqual(made, 0)
                lfmail.check_structure(raw)

    def test_a_parameter_that_only_looks_like_a_boundary_is_not_one(self):
        raw = with_content_type('multipart/mixed; x-boundary="b"')
        self.assertEqual(self.parsed_parts(raw)[0], 0, 'the parser makes no parts without a boundary')
        lfmail.check_structure(raw)
        raw = with_content_type('multipart/mixed; name="boundary=b"')
        self.assertEqual(self.parsed_parts(raw)[0], 0)
        lfmail.check_structure(raw)

    def test_a_boundary_is_never_cut_short(self):
        # RFC 2046 allows 70 characters. At 70 the check walks the whole boundary; past it, the message is refused.
        for size, outcome in ((70, 'parts'), (71, 'boundary'), (200, 'boundary'), (201, 'boundary'), (5000, 'boundary')):
            boundary = 'x' * size
            raw = with_content_type(f'multipart/mixed; boundary="{boundary}"', parts=300, boundary=boundary)
            self.assertEqual(self.refused(raw), outcome, size)
        # A long boundary that is a prefix-trap: the first 200 characters are a boundary that is not in the body.
        boundary = 'y' * 250
        raw = with_content_type(f'multipart/mixed; boundary="{boundary}"', parts=20_000, boundary=boundary)
        self.assertEqual(self.refused(raw), 'boundary')

    def test_a_digest_part_without_a_type_is_a_forwarded_message(self):
        inner = ''.join(f'--d\r\n\r\nSubject: s{i}\r\n\r\nbody\r\n' for i in range(12))
        raw = (TOP.format(n=1) + 'Content-Type: multipart/digest; boundary="d"\r\n\r\n' + inner + '--d--\r\n').encode()
        lfmail.check_structure(raw)

    def test_it_is_fast_and_small_on_a_hostile_message(self):
        raw = multipart(200_000)
        started = time.perf_counter()
        self.refused(raw)
        self.assertLess(time.perf_counter() - started, 0.5)


class BridgeStructure(BridgeCase):
    async def test_a_message_over_a_limit_gets_554_and_nothing_is_posted(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        for raw in (multipart(20_000), nested(30), b'X-H: v\r\n' * 5000 + b'\r\nbody\r\n'):
            code, lines = await self.deliver(client, message=raw, recipients=[ACTIVE_ADDRESS])
            self.assertEqual(code, 554, raw[:40])
            self.assertIn('5.6.0', lines[0])
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [])
        self.assertEqual(self.server.inflight, 0)
        self.assertIn('"result":"too-complex"', self.stdout.getvalue())
        self.assertEqual((await self.deliver(client, message=multipart(40)))[0], 250, 'a message with forty parts is still fine')

    async def test_a_boundary_decoy_gets_554_and_nothing_is_posted(self):
        await self.start()
        client = await self.connect()
        await client.greeted()
        long_boundary = 'z' * 120
        cases = [with_content_type(value) for value in DECOYS.values()]
        cases.append(with_content_type(f'multipart/mixed; boundary="{long_boundary}"', parts=300, boundary=long_boundary))
        for number, raw in enumerate(cases):
            raw = raw.replace(b'<s-', b'<d%d-' % number, 1)
            code, lines = await self.deliver(client, message=raw, recipients=[ACTIVE_ADDRESS])
            self.assertEqual(code, 554, raw[:200])
            self.assertIn('5.6.0', lines[0])
        self.assertEqual(self.core.posts('/api/v1/inbound/message'), [])
        self.assertEqual(self.server.inflight, 0)

    async def test_the_limits_can_be_set(self):
        await self.start(max_mime_parts=3)
        client = await self.connect()
        await client.greeted()
        self.assertEqual((await self.deliver(client, message=multipart(4)))[0], 554)
        self.assertEqual((await self.deliver(client, message=multipart(3).replace(b'<s-3@', b'<s-3b@')))[0], 250)

    async def test_only_a_few_messages_are_parsed_at_once(self):
        await self.start(max_parse_jobs=2, max_connections_per_client=10)
        running, peak, lock = 0, 0, threading.Lock()
        original = bridge.Session.build_item

        def slow(session, raw):
            nonlocal running, peak
            with lock:
                running += 1
                peak = max(peak, running)
            time.sleep(0.15)
            try:
                return original(session, raw)
            finally:
                with lock:
                    running -= 1

        bridge.Session.build_item = slow
        self.addCleanup(setattr, bridge.Session, 'build_item', original)
        clients = [await self.connect() for _ in range(6)]
        for client in clients:
            await client.greeted()
        results = await asyncio.gather(*(self.deliver(c, message=MESSAGE.replace(b'issue-1', f'issue-{i}'.encode())) for i, c in enumerate(clients)))
        self.assertEqual([code for code, _ in results], [250] * 6)
        self.assertEqual(peak, 2, 'six deliveries waiting, two parsed at a time')


class ParseBytes(BridgeCase):
    async def test_parsing_is_limited_by_bytes_as_well_as_by_count(self):
        # Two parse jobs are allowed, but only enough raw bytes for one of these messages at a time.
        size = len(MESSAGE)
        await self.start(max_parse_jobs=2, max_parse_bytes=size + 10, max_connections_per_client=10)
        running, peak, lock = 0, 0, threading.Lock()
        original = bridge.Session.build_item

        def slow(session, raw):
            nonlocal running, peak
            with lock:
                running += 1
                peak = max(peak, running)
            time.sleep(0.12)
            try:
                return original(session, raw)
            finally:
                with lock:
                    running -= 1

        bridge.Session.build_item = slow
        self.addCleanup(setattr, bridge.Session, 'build_item', original)
        clients = [await self.connect() for _ in range(4)]
        for client in clients:
            await client.greeted()
        results = await asyncio.gather(*(self.deliver(c, message=MESSAGE.replace(b'issue-1', f'issue-{i}'.encode())) for i, c in enumerate(clients)))
        self.assertEqual([code for code, _ in results], [250] * 4)
        self.assertEqual(peak, 1)
        self.assertEqual((self.server.parsing.running, self.server.parsing.used), (0, 0), 'everything is given back')

    async def test_one_message_bigger_than_the_parse_budget_still_runs_alone(self):
        await self.start(max_parse_bytes=10)
        client = await self.connect()
        await client.greeted()
        self.assertEqual((await self.deliver(client))[0], 250)


class StructureSettings(unittest.TestCase):
    def test_defaults_and_overrides(self):
        env = {'LF_INBOUND_DOMAIN': 'in.example.net', 'LF_INBOUND_TOKEN': 'synthetic-inbound-token-0123456789abcdef'}
        settings = bridge.settings_from_env(env)
        self.assertEqual((settings.max_parse_jobs, settings.max_parse_bytes, settings.max_mime_parts, settings.max_mime_depth, settings.max_header_lines, settings.max_header_bytes),
                         (2, 10 * 1024 * 1024, 200, 8, 500, 100_000))
        settings = bridge.settings_from_env({**env, 'LF_INBOUND_MAX_MIME_PARTS': '50', 'LF_INBOUND_MAX_PARSE_JOBS': '1', 'LF_INBOUND_MAX_PARSE_BYTES': '1000'})
        self.assertEqual((settings.max_mime_parts, settings.max_parse_jobs, settings.max_parse_bytes), (50, 1, 1000))
        with self.assertRaises(ValueError):
            bridge.settings_from_env({**env, 'LF_INBOUND_MAX_MIME_DEPTH': '0'})


if __name__ == '__main__':
    unittest.main()
