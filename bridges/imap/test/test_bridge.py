import importlib.util
import json
import os
from pathlib import Path
import ssl
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('bridge', Path(__file__).parents[1] / 'bridge.py')
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
lfmail = sys.modules['lfmail']  # the parser shared with the inbound bridge

DIGEST = b'''From: Example Editor <editor@example.test>
To: reader@example.test
Subject: Synthetic link digest
Message-ID: <digest@example.test>
Date: Thu, 10 Dec 2026 10:00:00 +0800
MIME-Version: 1.0
Content-Type: text/html; charset=utf-8

<div style="display:none">secret preheader</div><p>A digest about databases and public transit.</p><img src="https://track.example.test/pixel"><a href="https://example.test/digest">View in browser</a><a href="https://example.test/unsubscribe">Unsubscribe</a>
'''
ESSAY = b'''From: Example Author <author@example.test>
To: reader@example.test
Subject: Synthetic essay on repairable machines
Message-ID: <essay@example.test>
Date: Thu, 10 Dec 2026 11:00:00 +0800
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8

Repairable machines keep working when one part fails. A community workshop teaches owners to replace worn bearings, inspect wiring, and document their repairs. Standard screws and published diagrams help technicians work safely. Manufacturers can support this by selling spare parts and making manuals available. The workshop keeps records so the next person can learn from earlier repairs. This approach reduces waste and gives people practical skills. Durable products need both thoughtful design and ongoing care. The essay argues that maintenance belongs in the design process from the beginning, alongside performance and cost. A reliable supply of inexpensive components often matters more than a sealed case with a longer initial warranty.
'''

class Fake:
    def __init__(self): self.validity='1'; self.readonly=None; self.flags=[]
    def select(self, folder, readonly=False): self.readonly=readonly; return 'OK', [b'2']
    def response(self, key): return key, [self.validity.encode()]
    def uid(self, cmd, *args):
        if cmd == 'search': return 'OK',[b'1 2']
        if cmd == 'fetch': return 'OK',[(b'body', DIGEST if args[0]=='1' else ESSAY)]
        if cmd == 'store': self.flags.append(args[0]); return 'OK',[]

class BridgeTests(unittest.TestCase):
    def test_mail_has_no_network_and_removes_hidden_content(self):
        with patch('socket.create_connection', side_effect=AssertionError('no fetch')):
            item = bridge.email_item(DIGEST)
        self.assertNotIn('preheader',item['content'])
        self.assertNotIn('pixel',item['content'])
        self.assertEqual(item['url'],'https://example.test/digest')
        self.assertEqual(item['actor']['handle'],'editor@example.test')
        self.assertEqual(item['published'],'2026-12-10T02:00:00.000Z')
        # The HTML goes to the core for digest detection, unchanged; plain-text mail has none.
        self.assertIn('<a href="https://example.test/digest">',item['contentHtml'])
        self.assertNotIn('contentHtml',bridge.email_item(ESSAY))
        with patch.object(lfmail,'MAX_HTML_BYTES',10):
            self.assertNotIn('contentHtml',bridge.email_item(DIGEST))

    def test_state_dedupe_uidvalidity_and_seen(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'state.json'; c=Fake(); sent=[]
            self.assertEqual(bridge.poll(c,'INBOX',False,path,'id',sent.append)['accepted'],2)
            self.assertTrue(c.readonly); self.assertEqual(c.flags,[])
            self.assertEqual(bridge.poll(c,'INBOX',False,path,'id',sent.append)['accepted'],0)
            c.validity='2'
            self.assertEqual(bridge.poll(c,'INBOX',True,path,'id',sent.append)['duplicates'],2)
            self.assertFalse(c.readonly); self.assertEqual(c.flags,['1','2']); self.assertEqual(len(sent),2)

    def test_rejected_mail_not_seen_or_checkpointed(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'state.json'; c=Fake()
            with self.assertRaises(ValueError): bridge.poll(c,'INBOX',True,path,'id',lambda _: (_ for _ in ()).throw(ValueError()))
            self.assertEqual(c.flags,[]); self.assertFalse(path.exists())

    def test_mailbox_quoting(self):
        self.assertEqual(bridge.quote_mailbox('Newsletters 2026'), '\"Newsletters 2026\"')
        value = 'Folder ' + chr(92) + chr(34) + ' quoted'
        expected = chr(34) + 'Folder ' + chr(92)*3 + chr(34) + ' quoted' + chr(34)
        self.assertEqual(bridge.quote_mailbox(value), expected)
        with self.assertRaises(ValueError): bridge.quote_mailbox('bad\r\ncommand')

    def test_mailbox_utf7(self):
        self.assertEqual(bridge.encode_mailbox_utf7('Entwürfe'), 'Entw&APw-rfe')
        self.assertEqual(bridge.encode_mailbox_utf7('日本語'), '&ZeVnLIqe-')
        self.assertEqual(bridge.encode_mailbox_utf7('Tom & Jerry'), 'Tom &- Jerry')
        self.assertEqual(bridge.encode_mailbox_utf7('plain ASCII 123'), 'plain ASCII 123')
        emoji = '\U0001F600'  # outside the BMP: a UTF-16 surrogate pair
        self.assertEqual(bridge.encode_mailbox_utf7(emoji), '&2D3eAA-')
        for name in ('Entwürfe', '日本語', 'Tom & Jerry', 'plain ASCII 123', emoji, 'a\U0001F600b'):
            self.assertEqual(bridge.decode_mailbox_utf7(bridge.encode_mailbox_utf7(name)), name)
        self.assertEqual(bridge.quote_mailbox('Entwürfe'), '"Entw&APw-rfe"')
        # Control characters are still refused, before any encoding happens.
        with self.assertRaises(ValueError): bridge.quote_mailbox('bad\r\ncommand')

    def test_error_codes_are_fixed_words(self):
        import imaplib
        self.assertEqual(bridge.error_code(bridge.FolderUnavailable('folder unavailable')),'folder')
        self.assertEqual(bridge.error_code(bridge.CoreRefused()),'core')
        from urllib.error import HTTPError
        self.assertEqual(bridge.error_code(HTTPError('http://127.0.0.1:1/api/v1/ingest',401,'Unauthorized',{},None)),'core')
        self.assertEqual(bridge.error_code(ssl.SSLError()),'tls')
        self.assertEqual(bridge.error_code(imaplib.IMAP4.error('LOGIN failed')),'login')
        self.assertEqual(bridge.error_code(TimeoutError()),'timeout')
        self.assertEqual(bridge.error_code(ConnectionRefusedError()),'host')
        self.assertEqual(bridge.error_code(ValueError('private host')),'host')
        self.assertEqual(bridge.error_code(RuntimeError('other')),'bridge')

    def test_core_refusal_is_not_a_host_error(self):
        import http.server, threading
        class Refuse(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.send_response(401); self.end_headers(); self.wfile.write(b'{}')
            def log_message(self, *args): pass
        server = http.server.HTTPServer(('127.0.0.1', 0), Refuse)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with self.assertRaises(bridge.CoreRefused) as caught:
                bridge.deliver('http://127.0.0.1:%d' % server.server_port, 'gf_revoked', {'title':'x'}, 5)
            self.assertEqual(bridge.error_code(caught.exception), 'core')
        finally:
            server.shutdown(); server.server_close()

    def test_security_defaults(self):
        with self.assertRaises(ValueError): bridge.connect('localhost',999,1)
        with patch.dict(os.environ, {'IMAP_ALLOW_PRIVATE_HOSTS':'0'}):
            with self.assertRaises(ValueError): bridge.connect('127.0.0.1',993,1)
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'password'; path.write_text('secret'); path.chmod(0o644)
            with patch.dict(os.environ, {'TEST_SECRET_FILE':str(path)}):
                with self.assertRaises(ValueError): bridge.secret('TEST_SECRET')
                path.chmod(0o600); self.assertEqual(bridge.secret('TEST_SECRET'),'secret')

@unittest.skipUnless(os.environ.get('LF_TEST_GREENMAIL') == '1','GreenMail integration opt-in')
class GreenMailTests(unittest.TestCase):
    def connect(self,port=993):
        c=bridge.connect('localhost',port,10,os.environ['IMAP_CA_FILE']); c.login('news','synthetic'); return c

    def test_verified_tls_starttls_seen_and_rescan(self):
        with self.assertRaises(ssl.SSLCertVerificationError): bridge.connect('localhost',993,10)
        for port in (993,143):
            c=self.connect(port)
            try:
                folder='Newsletters 2026 '+os.urandom(5).hex(); self.assertEqual(c.create(bridge.quote_mailbox(folder))[0],'OK')
                c.append(bridge.quote_mailbox(folder),None,None,DIGEST); c.append(bridge.quote_mailbox(folder),None,None,ESSAY)
                with tempfile.TemporaryDirectory() as tmp:
                    path=Path(tmp)/'state'; sent=[]
                    self.assertEqual(bridge.poll(c,folder,False,path,'id',sent.append)['accepted'],2)
                    self.assertEqual(c.uid('search',None,'UNSEEN')[1][0],b'1 2')
                    # Recreate an empty state to exercise accepted-before-seen path.
                    other=Path(tmp)/'other'
                    self.assertEqual(bridge.poll(c,folder,True,other,'id',sent.append)['accepted'],2)
                    self.assertEqual(c.uid('search',None,'UNSEEN')[1][0],b'')
                    # A different real folder has a different UIDVALIDITY. Keep the
                    # Message-ID cache and verify a full rescan makes no new deliveries.
                    time.sleep(1.1)  # GreenMail UIDVALIDITY uses whole seconds.
                    second=folder+'_new'; c.create(bridge.quote_mailbox(second)); c.append(bridge.quote_mailbox(second),None,None,DIGEST); c.append(bridge.quote_mailbox(second),None,None,ESSAY)
                    state=json.loads(other.read_text()); old=state['uidvalidity']
                    result=bridge.poll(c,second,True,other,'id',sent.append)
                    self.assertNotEqual(json.loads(other.read_text())['uidvalidity'],old)
                    self.assertEqual(result['duplicates'],2)
                    self.assertEqual(bridge.poll(c,second,True,other,'id',sent.append)['accepted'],0)
            finally: c.logout()

    def test_non_ascii_folder(self):
        c=self.connect(993)
        try:
            folder='Entwürfe '+os.urandom(5).hex()
            self.assertEqual(c.create(bridge.quote_mailbox(folder))[0],'OK')
            c.append(bridge.quote_mailbox(folder),None,None,DIGEST)
            # The server reports the name back in modified UTF-7; decode it.
            status,data=c.list('',bridge.quote_mailbox(folder))
            self.assertEqual(status,'OK')
            self.assertIn(bridge.encode_mailbox_utf7(folder).encode(),data[0])
            with tempfile.TemporaryDirectory() as tmp:
                path=Path(tmp)/'state'; sent=[]
                self.assertEqual(bridge.poll(c,folder,False,path,'id',sent.append)['accepted'],1)
                self.assertEqual(sent[0]['title'],'Synthetic link digest')
        finally: c.logout()

if __name__ == '__main__': unittest.main()
