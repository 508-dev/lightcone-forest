#!/usr/bin/env python3
"""One-shot newsletter bridge. Python standard library only; no email URLs fetched."""
import argparse
import base64
import email.policy
import email.utils
import fcntl
import hashlib
import html.parser
import imaplib
import ipaddress
import json
import os
from pathlib import Path
import re
import signal
import socket
import ssl
import stat
import sys
from datetime import timezone
from email.parser import BytesParser
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, build_opener, HTTPRedirectHandler


def http_url(value):
    value = value.strip().strip('<>')
    u = urlparse(value)
    return value if u.scheme in ('http', 'https') and u.hostname else None


class MailText(html.parser.HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.stack, self.links = [], [], []
        self.anchor = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        hidden = tag in ('script', 'style', 'template', 'head', 'iframe', 'object', 'svg') or 'hidden' in attrs or attrs.get('aria-hidden') == 'true'
        hidden = hidden or bool(re.search(r'display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\D|$)|font-size\s*:\s*0\b|max-height\s*:\s*0', attrs.get('style', ''), re.I))
        hidden = hidden or any(h for _, h in self.stack)
        if tag not in ('img', 'br', 'hr', 'meta', 'link', 'input', 'wbr', 'source', 'area', 'base', 'embed'):
            self.stack.append((tag, hidden))
        if not hidden and tag in ('p', 'div', 'li', 'br', 'h1', 'h2', 'blockquote', 'tr'):
            self.parts.append('\n')
        if not hidden and tag == 'a':
            self.anchor = [attrs.get('href', ''), []]

    def handle_endtag(self, tag):
        if tag == 'a' and self.anchor:
            self.links.append((self.anchor[0], ''.join(self.anchor[1])))
            self.anchor = None
        for i in range(len(self.stack)-1, -1, -1):
            if self.stack[i][0] == tag:
                self.stack = self.stack[:i]
                break
        if tag in ('p', 'div', 'li', 'blockquote', 'tr'):
            self.parts.append('\n')

    def handle_data(self, data):
        if not any(h for _, h in self.stack):
            self.parts.append(data)
            if self.anchor:
                self.anchor[1].append(data)

    def text(self):
        return re.sub(r'\s+', ' ', ''.join(self.parts)).strip()


MAX_HTML_BYTES = 2_000_000


def email_item(raw):
    msg = BytesParser(policy=email.policy.default).parsebytes(raw)
    body = msg.get_body(preferencelist=('html', 'plain'))
    text, links, html = '', [], None
    if body:
        data = body.get_content()
        if body.get_content_type() == 'text/html':
            parser = MailText()
            parser.feed(data)
            text, links = parser.text(), parser.links
            # The core splits link digests by their HTML structure. It stores no HTML and fetches nothing.
            if len(data.encode('utf-8', 'replace')) <= MAX_HTML_BYTES:
                html = data
        else:
            text = data.strip()
    message_id = str(msg.get('Message-ID', '')).strip()
    item_id = hashlib.sha256(message_id.encode() if message_id else raw).hexdigest()
    name, address = email.utils.parseaddr(str(msg.get('From', '')))
    item = {'sourcePlatform': 'email', 'sourceId': item_id, 'type': 'article',
            'title': str(msg.get('Subject', '(untitled)')), 'actor': {'name': name, 'handle': address},
            'content': text, 'provenance': {'fetchedVia': 'imap'}}
    if html:
        item['contentHtml'] = html
    try:
        date = email.utils.parsedate_to_datetime(str(msg.get('Date', '')))
        if date.tzinfo:
            item['published'] = date.astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    except (ValueError, TypeError, OverflowError):
        pass
    archive = http_url(str(msg.get('List-Archive', '')))
    if not archive:
        archive = next((http_url(url) for url, label in links if re.search(r'view\s+(?:this\s+)?(?:email\s+)?(?:in\s+(?:your\s+)?(?:browser|online)|online)', label, re.I) and http_url(url)), None)
    if archive:
        item['url'] = archive  # Stored only. Never requested.
    return item


def secret(name):
    if os.environ.get(name):
        return os.environ[name]
    path = os.environ.get(name + '_FILE')
    if not path:
        raise ValueError(f'{name} or {name}_FILE is required')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o004:
            raise ValueError('secret file must be regular and not world-readable')
        return stream.read().rstrip('\r\n')


def connect(host, port, timeout, cafile=None):
    if port not in (993, 143):
        raise ValueError('only TLS port 993 or mandatory STARTTLS port 143 is allowed')
    records = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    if not records:
        raise ValueError('IMAP host did not resolve')
    if os.environ.get('IMAP_ALLOW_PRIVATE_HOSTS') != '1' and any(not ipaddress.ip_address(r[4][0]).is_global for r in records):
        raise ValueError('IMAP host must resolve to public addresses')
    # Pin the checked IP while preserving the original hostname for TLS/SNI.
    address = records[0][4][0]
    context = ssl.create_default_context(cafile=cafile)
    class PinnedIMAP(imaplib.IMAP4):
        def _create_socket(self, timeout):
            last = None
            for record in records:
                try:
                    return socket.create_connection((record[4][0], port), timeout)
                except OSError as error:
                    last = error
            raise last
    class PinnedTLS(PinnedIMAP):
        def _create_socket(self, timeout):
            sock = super()._create_socket(timeout)
            try:
                return context.wrap_socket(sock, server_hostname=host)
            except BaseException:
                sock.close()
                raise
    client = PinnedTLS(host, port, timeout=timeout) if port == 993 else PinnedIMAP(host, port, timeout=timeout)
    try:
        if port == 143:
            client.starttls(ssl_context=context)  # Raises if server refuses; never LOGIN first.
        client.sock.settimeout(timeout)
        return client
    except BaseException:
        client.shutdown()
        raise


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError('core ingest redirects are refused')


class CoreRefused(Exception):
    """The Lightcone Forest core refused or failed the upload (not the mailbox's fault)."""


def deliver(core, token, item, timeout):
    req = Request(core.rstrip('/') + '/api/v1/ingest', data=json.dumps({'source':'imap','items':[item]}).encode(),
                  headers={'Authorization':'Bearer '+token, 'Content-Type':'application/json'}, method='POST')
    try:
        with build_opener(NoRedirect()).open(req, timeout=timeout) as response:
            result = json.load(response)
    except (HTTPError, URLError, ValueError) as error:
        # HTTPError and URLError are OSErrors; without this they read as "host unreachable".
        raise CoreRefused('core refused the upload') from error
    if result.get('rejected', 0) or result.get('accepted', 0) + result.get('updated', 0) != 1:
        raise CoreRefused('core did not accept the message')


def save_state(path, state):
    temporary = path.with_name(path.name + '.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as output:
        json.dump(state, output)
        output.flush()
        os.fsync(output.fileno())
    os.replace(temporary, path)


def _utf7_b64(s):
    return base64.b64encode(s.encode('utf-16-be')).decode('ascii').replace('/', ',').replace('=', '')


def _utf7_unb64(segment):
    b64 = segment.replace(',', '/')
    b64 += '=' * (-len(b64) % 4)
    return base64.b64decode(b64).decode('utf-16-be')


def encode_mailbox_utf7(name):
    """Encode a mailbox name to modified UTF-7 (RFC 3501 §5.1.3)."""
    out = []
    i, n = 0, len(name)
    while i < n:
        c = name[i]
        if 0x20 <= ord(c) <= 0x7e and c != '&':
            out.append(c)
            i += 1
            continue
        if c == '&':
            out.append('&-')
            i += 1
            continue
        j = i
        while j < n and not (0x20 <= ord(name[j]) <= 0x7e):
            j += 1
        out.append('&' + _utf7_b64(name[i:j]) + '-')
        i = j
    return ''.join(out)


def decode_mailbox_utf7(name):
    """Decode a modified UTF-7 mailbox name back to Unicode (RFC 3501 §5.1.3)."""
    out = []
    i, n = 0, len(name)
    while i < n:
        c = name[i]
        if c != '&':
            out.append(c)
            i += 1
            continue
        j = name.find('-', i)
        if j == -1:
            out.append(c)
            i += 1
            continue
        segment = name[i + 1:j]
        out.append('&' if segment == '' else _utf7_unb64(segment))
        i = j + 1
    return ''.join(out)


def quote_mailbox(name):
    if any(c in name for c in ('\r', '\n', '\x00')):
        raise ValueError('mailbox name contains a control character')
    name = encode_mailbox_utf7(name)
    return '"' + name.replace('\\', '\\\\').replace('"', '\\"') + '"'


def poll(client, folder, mark_seen, state_path, identity, send):
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    if state.get('identity') != identity:
        state = {'identity':identity, 'last_uid':0, 'seen':[]}
    status, _ = client.select(quote_mailbox(folder), readonly=not mark_seen)
    if status != 'OK':
        raise ValueError('cannot select IMAP folder')
    validity = client.response('UIDVALIDITY')[1][0].decode()
    if state.get('uidvalidity') != validity:
        state['last_uid'] = 0
        state['uidvalidity'] = validity
    seen = set(state.get('seen', []))
    status, values = client.uid('search', None, 'UID', f"{state['last_uid']+1}:*")
    if status != 'OK':
        raise ValueError('IMAP UID search failed')
    accepted = duplicates = 0
    for uid in sorted(int(v) for v in values[0].split()):
        if uid <= state['last_uid']:
            continue  # IMAP n:* can return the last message even when n exceeds it.
        status, data = client.uid('fetch', str(uid), '(BODY.PEEK[])')
        if status != 'OK':
            raise ValueError('IMAP fetch failed')
        raw = next((part[1] for part in data if isinstance(part, tuple)), None)
        if raw is None:
            raise ValueError('IMAP returned no body')
        item = email_item(raw)
        if item['sourceId'] not in seen:
            send(item)
            seen.add(item['sourceId'])
            accepted += 1
        else:
            duplicates += 1
        if mark_seen:
            status, _ = client.uid('store', str(uid), '+FLAGS.SILENT', '(\\Seen)')
            if status != 'OK':
                raise ValueError('IMAP could not mark accepted message seen')
        state['last_uid'], state['seen'] = uid, sorted(seen)
        save_state(state_path, state)
    save_state(state_path, state)
    return {'accepted':accepted, 'duplicates':duplicates}


class FolderUnavailable(ValueError):
    """The configured folder does not exist or cannot be selected."""


def error_code(error):
    """A fixed code for the core to map to a plain message; never server text."""
    if isinstance(error, FolderUnavailable):
        return 'folder'
    if isinstance(error, (CoreRefused, HTTPError)):
        return 'core'
    if isinstance(error, ssl.SSLError):
        return 'tls'
    if isinstance(error, imaplib.IMAP4.error):
        return 'login'
    if isinstance(error, TimeoutError):
        return 'timeout'
    if isinstance(error, (OSError, ValueError)):
        return 'host'
    return 'bridge'


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--once', action='store_true')
    mode.add_argument('--test-connection', action='store_true')
    args = parser.parse_args()
    timeout = int(os.environ.get('IMAP_TIMEOUT_SECONDS', '60'))
    def expired(*_):
        raise TimeoutError('IMAP one-shot deadline exceeded')
    signal.signal(signal.SIGALRM, expired)
    signal.alarm(timeout)  # Includes DNS, connect, TLS, login and polling.
    host, user = os.environ['IMAP_HOST'], os.environ['IMAP_USER']
    folder = os.environ.get('IMAP_FOLDER', 'INBOX')
    core = os.environ.get('IMAP_CORE_URL', 'http://127.0.0.1:47801')
    if not http_url(core):
        raise ValueError('invalid core URL')
    password = secret('IMAP_PASSWORD')
    if args.test_connection:
        client = connect(host, int(os.environ.get('IMAP_PORT', '993')), timeout, os.environ.get('IMAP_CA_FILE'))
        try:
            client.login(user, password)
            status, values = client.select(quote_mailbox(folder), readonly=True)
            if status != 'OK':
                raise FolderUnavailable('folder unavailable')
            print(json.dumps({'messages': int(values[0])}))
        finally:
            client.logout()
        return
    token = secret('IMAP_CORE_TOKEN')
    identity = hashlib.sha256(json.dumps([host,user,folder,core,os.environ.get('IMAP_STATE_ID',token)]).encode()).hexdigest()
    path = Path(os.environ.get('IMAP_STATE_FILE', 'var/imap-state.json'))
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(str(path)+'.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        client = connect(host, int(os.environ.get('IMAP_PORT','993')), timeout, os.environ.get('IMAP_CA_FILE'))
        try:
            client.login(user,password)
            result = poll(client,folder,os.environ.get('IMAP_MARK_SEEN','true').lower() != 'false',path,identity,
                          lambda item: deliver(core,token,item,timeout))
            print(json.dumps(result))
        finally:
            try:
                client.logout()
            except Exception:
                client.shutdown()
    signal.alarm(0)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # No server text/URLs or credentials in logs.
        print(json.dumps({'error': error_code(error)}), file=sys.stderr)
        sys.exit(1)
