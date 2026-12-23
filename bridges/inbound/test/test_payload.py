"""The parser both bridges share (bridges/lfmail.py): what it keeps, cuts and survives."""
import hashlib
import sys
import unittest
from pathlib import Path

sys.path.append(str(Path(__file__).resolve().parents[2]))
import lfmail  # noqa: E402

HEAD = (b'From: Example Author <author@example.test>\r\nSubject: Synthetic subject\r\n'
        b'Message-ID: <payload-1@example.test>\r\nMIME-Version: 1.0\r\n')


class PayloadTests(unittest.TestCase):
    def test_only_the_fetched_via_tag_differs_between_the_two_bridges(self):
        raw = HEAD + b'Content-Type: text/plain; charset=utf-8\r\n\r\nPlain words.\r\n'
        imap, forwarded = lfmail.email_item(raw), lfmail.email_item(raw, 'forwarding')
        self.assertEqual(imap['provenance'], {'fetchedVia': 'imap'})
        self.assertEqual(forwarded['provenance'], {'fetchedVia': 'forwarding'})
        self.assertEqual({**imap, 'provenance': None}, {**forwarded, 'provenance': None})
        self.assertEqual(imap['sourceId'], hashlib.sha256(b'<payload-1@example.test>').hexdigest(),
                         'the same Message-ID dedupes a message that arrives both ways')

    def test_an_unknown_charset_does_not_lose_the_message(self):
        raw = HEAD + b'Content-Type: text/plain; charset=x-no-such-charset\r\nContent-Transfer-Encoding: 8bit\r\n\r\nStill readable.\r\n'
        self.assertIn('Still readable.', lfmail.email_item(raw, 'forwarding')['content'])

    def test_a_huge_message_is_cut_to_the_ingest_limits(self):
        raw = (b'From: a@example.test\r\nSubject: ' + b'S' * 10_000 + b'\r\nMessage-ID: <big@example.test>\r\n'
               b'Content-Type: text/plain\r\n\r\n' + b'word ' * 400_000)
        item = lfmail.email_item(raw, 'forwarding')
        self.assertLessEqual(len(item['title']), lfmail.MAX_TITLE_CHARS)
        self.assertLessEqual(len(item['content']), lfmail.MAX_CONTENT_CHARS)

    def test_html_loses_hidden_text_and_no_link_is_requested(self):
        raw = HEAD + (b'Content-Type: text/html; charset=utf-8\r\n\r\n<div style="display:none">hidden preheader</div>'
                      b'<p>Visible words.</p><img src="https://track.example.test/p.gif">')
        item = lfmail.email_item(raw, 'forwarding')
        self.assertEqual(item['content'], 'Visible words.')
        self.assertNotIn('track.example.test', item['content'])


if __name__ == '__main__':
    unittest.main()
