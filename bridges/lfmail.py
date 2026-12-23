"""Message parsing and payload building shared by the newsletter bridges.

Python standard library only. The IMAP bridge and the inbound SMTP bridge both call `email_item`, so a
newsletter fetched over IMAP and the same newsletter forwarded by SMTP become the same ingest payload,
apart from the `fetchedVia` tag in its provenance. Nothing here touches the network: no link is
followed and no remote image is requested.
"""
import email.policy
import email.utils
import hashlib
import html.parser
import json
import os
import re
import stat
from datetime import timezone
from email.parser import BytesParser
from urllib.parse import urlparse

# One size policy for both paths (IMAP and forwarding), chosen to stay inside the core's ingest schema
# (packages/schema/src/ingest.ts) and its request limit. Over-long values are cut, never refused, so one
# huge newsletter cannot make a whole delivery fail:
#   subject      cut to MAX_TITLE_CHARS characters
#   text         cut to MAX_CONTENT_CHARS characters
#   HTML         dropped (the text stays) when over MAX_HTML_BYTES; it only helps split link digests
#   whole item   HTML dropped when the serialized item would pass MAX_PAYLOAD_BYTES
# A character set Python does not know, or a body that does not decode, is read with replacement
# characters instead of failing the message (a lossy read beats losing the newsletter).
MAX_HTML_BYTES = 2_000_000
MAX_TITLE_CHARS = 4096
MAX_CONTENT_CHARS = 1_000_000
MAX_PAYLOAD_BYTES = 4 * 1024 * 1024
# What a forwarding confirmation may show the reader (the core keeps at most 4000 characters).
MAX_CONFIRMATION_CHARS = 8000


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


class MailTextWithLinks(MailText):
    """The text of an HTML message with each link's destination written out as plain text, for the few
    messages (a mail service's forwarding confirmation) whose only way to confirm is a link behind a label."""

    def handle_endtag(self, tag):
        if tag == 'a' and self.anchor:
            label, href = ''.join(self.anchor[1]), self.anchor[0].strip()
            if http_url(href) and href not in label:
                self.parts.append(f' ({href}) ')
        super().handle_endtag(tag)


def _body_text(body):
    """The part's text. A bad or unknown charset must not lose the message, so fall back to a lossy decode."""
    try:
        return body.get_content()
    except (LookupError, UnicodeError, ValueError):
        payload = body.get_payload(decode=True) or b''
        return payload.decode('utf-8', 'replace')


_CONTROL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')


def confirmation_text(raw):
    """What the reader sees for a message the core recognises as a forwarding confirmation: the plain-text
    alternative when there is a usable one, else the HTML as text with every link written out as
    `label (https://...)`. Plain text only; nothing here is fetched or rendered."""
    msg = BytesParser(policy=email.policy.default).parsebytes(raw)
    plain = msg.get_body(preferencelist=('plain',))
    if plain is not None:
        text = _body_text(plain).strip()
        if text:
            return _CONTROL.sub('', re.sub(r'\n{3,}', '\n\n', text))[:MAX_CONFIRMATION_CHARS]
    page = msg.get_body(preferencelist=('html',))
    if page is None:
        return ''
    parser = MailTextWithLinks()
    parser.feed(_body_text(page))
    return _CONTROL.sub('', parser.text())[:MAX_CONFIRMATION_CHARS]


def email_item(raw, fetched_via='imap'):
    msg = BytesParser(policy=email.policy.default).parsebytes(raw)
    body = msg.get_body(preferencelist=('html', 'plain'))
    text, links, html = '', [], None
    if body:
        data = _body_text(body)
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
            'title': str(msg.get('Subject', '(untitled)'))[:MAX_TITLE_CHARS], 'actor': {'name': name, 'handle': address},
            'content': text[:MAX_CONTENT_CHARS], 'provenance': {'fetchedVia': fetched_via}}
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
    if 'contentHtml' in item and len(json.dumps(item, ensure_ascii=False).encode('utf-8')) > MAX_PAYLOAD_BYTES:
        del item['contentHtml']
    return item


def secret(name, env=None):
    """A secret from the environment or from a file named by `<name>_FILE`; never from argv."""
    env = os.environ if env is None else env
    if env.get(name):
        return env[name]
    path = env.get(name + '_FILE')
    if not path:
        raise ValueError(f'{name} or {name}_FILE is required')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o004:
            raise ValueError('secret file must be regular and not world-readable')
        return stream.read().rstrip('\r\n')
