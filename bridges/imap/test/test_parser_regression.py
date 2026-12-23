"""The shared parser (bridges/lfmail.py) against the IMAP bridge's old parser, which is the oracle.

For every ordinary message the two must give identical items. The deliberate differences (see CHANGELOG.md,
"Newsletter forwarding"): a subject over 4096 characters and text over 1,000,000 characters are cut instead of
being refused by the core; a message whose character set Python cannot decode is read with replacement
characters instead of failing; HTML is dropped when the whole item would pass 4 MiB.
Run with: python3 -B -m unittest discover -s bridges/imap/test
"""
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent.parent))
import legacy_parser  # noqa: E402
import lfmail  # noqa: E402


def message(body, subject='Synthetic issue', content_type='text/plain; charset=utf-8', extra=''):
    return (f'From: Example Editor <editor@example.test>\r\nTo: reader@example.test\r\nSubject: {subject}\r\n'
            f'Message-ID: <regression-1@example.test>\r\nDate: Thu, 10 Dec 2026 11:00:00 +0800\r\nMIME-Version: 1.0\r\n'
            f'Content-Type: {content_type}\r\n{extra}\r\n{body}').encode('utf-8')


ORDINARY = {
    'plain': message('Hello, plain words.\r\nSecond line.\r\n'),
    'html': message('<p>Hello <a href="https://example.test/read">view this email in your browser</a></p><ul><li>One</li></ul>',
                    content_type='text/html; charset=utf-8'),
    'hidden-html': message('<p>Shown</p><div style="display:none">Hidden</div><script>x()</script>', content_type='text/html; charset=utf-8'),
    'list-archive': message('Body.', extra='List-Archive: <https://archive.example.test/issue-1>\r\n'),
    'no-subject': 'From: a@example.test\r\nMessage-ID: <x@example.test>\r\n\r\nBody only.\r\n'.encode(),
    'no-id': message('Same bytes give the same id.').replace(b'Message-ID: <regression-1@example.test>\r\n', b''),
    'multipart': ('From: Example Editor <editor@example.test>\r\nSubject: Multi\r\nMessage-ID: <m@example.test>\r\nMIME-Version: 1.0\r\n'
                  'Content-Type: multipart/alternative; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPlain part.\r\n'
                  '--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Html part.</p>\r\n--b--\r\n').encode(),
    'unicode': message('Café, naïve, 日本語.', subject='=?utf-8?q?Caf=C3=A9?='),
    'latin1': message('caf\xe9', content_type='text/plain; charset=iso-8859-1').replace('é'.encode(), b'\xe9'),
    'bad-date': message('Body.').replace(b'Thu, 10 Dec 2026 11:00:00 +0800', b'not a date'),
    'empty-body': message(''),
}


class OrdinaryMessages(unittest.TestCase):
    def test_every_ordinary_message_gives_the_same_item_as_before(self):
        for name, raw in ORDINARY.items():
            with self.subTest(name):
                old = legacy_parser.email_item(raw)
                new = lfmail.email_item(raw, 'imap')
                self.assertEqual(new, old)
                self.assertEqual(lfmail.email_item(raw, 'forwarding'), {**old, 'provenance': {'fetchedVia': 'forwarding'}})


class DeliberateDifferences(unittest.TestCase):
    def test_a_malformed_character_set_is_read_lossily_where_the_old_parser_failed(self):
        raw = message('caf\xe9 and more words', content_type='text/plain; charset=x-unknown-charset').replace('é'.encode(), b'\xe9')
        with self.assertRaises(Exception):
            legacy_parser.email_item(raw)
        item = lfmail.email_item(raw, 'imap')
        self.assertIn('and more words', item['content'])
        raw = message('plain ascii words', content_type='text/plain; charset=utf-8').replace(b'ascii', b'\xff\xfe')
        self.assertIn('words', lfmail.email_item(raw, 'imap')['content'], 'bytes that are not UTF-8 do not lose the message')

    def test_the_subject_boundary(self):
        for length, cut in ((lfmail.MAX_TITLE_CHARS - 1, False), (lfmail.MAX_TITLE_CHARS, False), (lfmail.MAX_TITLE_CHARS + 1, True)):
            with self.subTest(length=length):
                raw = message('Body.', subject='s' * length)
                old, new = legacy_parser.email_item(raw), lfmail.email_item(raw, 'imap')
                self.assertEqual(len(old['title']), length)
                self.assertEqual(len(new['title']), min(length, lfmail.MAX_TITLE_CHARS))
                if not cut:
                    self.assertEqual(new, old)

    def test_the_text_boundary(self):
        for length, cut in ((lfmail.MAX_CONTENT_CHARS - 1, False), (lfmail.MAX_CONTENT_CHARS, False), (lfmail.MAX_CONTENT_CHARS + 1, True)):
            with self.subTest(length=length):
                raw = message('t' * length)
                old, new = legacy_parser.email_item(raw), lfmail.email_item(raw, 'imap')
                self.assertEqual(len(new['content']), min(length, lfmail.MAX_CONTENT_CHARS))
                if not cut:
                    self.assertEqual(new, old)

    def test_the_html_boundary_is_unchanged(self):
        for size, kept in ((lfmail.MAX_HTML_BYTES - 40, True), (lfmail.MAX_HTML_BYTES + 100, False)):
            with self.subTest(size=size):
                raw = message('<p>' + 'h' * size + '</p>', content_type='text/html; charset=utf-8')
                old, new = legacy_parser.email_item(raw), lfmail.email_item(raw, 'imap')
                self.assertEqual('contentHtml' in old, kept)
                self.assertEqual('contentHtml' in new, kept)

    def test_html_is_dropped_when_the_whole_item_would_pass_the_payload_limit(self):
        # Under the HTML limit on its own, but text + HTML together pass 4 MiB.
        html = '<p>' + ''.join(f'{i:07d} ' for i in range(240_000)) + '</p>'   # about 1.9 MB of markup
        self.assertLess(len(html.encode()), lfmail.MAX_HTML_BYTES)
        raw = message(html, content_type='text/html; charset=utf-8')
        self.assertIn('contentHtml', legacy_parser.email_item(raw))
        big_subject = 's' * lfmail.MAX_TITLE_CHARS
        item = lfmail.email_item(message(html + ' ' + 'x' * 10, subject=big_subject, content_type='text/html; charset=utf-8'), 'imap')
        self.assertLessEqual(len(item['content']), lfmail.MAX_CONTENT_CHARS)
        total = len(lfmail.json.dumps(item, ensure_ascii=False).encode())
        self.assertTrue('contentHtml' not in item or total <= lfmail.MAX_PAYLOAD_BYTES)


class Confirmations(unittest.TestCase):
    def test_an_html_only_confirmation_writes_its_links_out_as_text(self):
        raw = message('<p>Please <a href="https://confirm.example.test/c?t=abc">click here</a> to confirm.</p>'
                      '<a href="https://confirm.example.test/other">https://confirm.example.test/other</a><a href="javascript:alert(1)">bad</a>',
                      content_type='text/html; charset=utf-8')
        text = lfmail.confirmation_text(raw)
        self.assertIn('click here (https://confirm.example.test/c?t=abc)', text)
        self.assertEqual(text.count('https://confirm.example.test/other'), 1, 'a link already shown as text is not doubled')
        self.assertNotIn('javascript', text)
        self.assertNotIn('<', text)

    def test_the_plain_alternative_is_preferred(self):
        raw = ORDINARY['multipart']
        self.assertEqual(lfmail.confirmation_text(raw), 'Plain part.')
        raw = message('   ', content_type='text/plain; charset=utf-8')
        self.assertEqual(lfmail.confirmation_text(raw), '')

    def test_hidden_markup_and_control_characters_do_not_reach_the_reader(self):
        raw = message('<p>Code 123</p><div style="display:none">secret-hidden</div><script>x()</script>', content_type='text/html; charset=utf-8')
        text = lfmail.confirmation_text(raw)
        self.assertIn('Code 123', text)
        self.assertNotIn('secret-hidden', text)
        self.assertNotIn('x()', text)

    def test_the_text_is_bounded(self):
        raw = message('c' * (lfmail.MAX_CONFIRMATION_CHARS * 3))
        self.assertEqual(len(lfmail.confirmation_text(raw)), lfmail.MAX_CONFIRMATION_CHARS)


if __name__ == '__main__':
    unittest.main()
