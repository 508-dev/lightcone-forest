"""Adversarial memory check for the inbound bridge (not part of the unit tests; takes about a minute).

Starts the real bridge as a subprocess against a stub core on loopback, opens as many connections as the
connection limit allows, and has each send a hostile message. Prints the bridge's peak resident memory (VmHWM)
and how the connections ended. Scenarios:

    lines   almost N MB of one-character lines (the worst case for a per-line list)
    mime    a mix of multipart messages with as many parts as the limit allows and large parts, header-heavy
            messages, 20,000-part messages (refused), and one large HTML body, all near 10 MB, at once
    parts   20,000 tiny parts (refused before parsing)

    python3 -B bridges/inbound/test/stress_memory.py [lines|mime|parts] [connections] [megabytes]

The container limit in compose.inbound.yaml is 256 MB; the peak should stay well under it.
"""
import asyncio
import json
import os
import re
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BRIDGE = Path(__file__).resolve().parent.parent / 'bridge.py'
TOKEN = 'synthetic-inbound-token-0123456789abcdef'
ADDRESS = 'abcdefghjk23456789mn@in.example.net'


class Core(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        reply = {'active': True} if self.path.endswith('recipient') else {'delivered': 1}
        data = json.dumps(reply).encode()
        self.send_response(200)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def make_message(kind, megabytes):
    size = int(megabytes * 1024 * 1024) - 400_000      # a little under the 10 MB limit, so the message is accepted
    wrapped = lambda count: ('lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor\r\n' * (count // 80 + 1))
    top = 'From: Example Editor <editor@example.test>\r\nSubject: Stress\r\nMIME-Version: 1.0\r\n'
    if kind == 'multipart':          # as many parts as allowed, the rest of the size spread over them
        parts, pad = 199, wrapped(size // 199)
        body = ''.join(f'--b\r\nContent-Type: text/plain\r\n\r\n{pad}\r\n' for _ in range(parts)) + '--b--\r\n'
        return (top + 'Content-Type: multipart/mixed; boundary="b"\r\n\r\n' + body).encode()
    if kind == 'nested':
        text = top + 'Content-Type: multipart/mixed; boundary="b0"\r\n\r\n'
        for level in range(1, 7):
            text += f'--b{level - 1}\r\nContent-Type: multipart/mixed; boundary="b{level}"\r\n\r\n'
        return (text + '--b6\r\nContent-Type: text/plain\r\n\r\n' + wrapped(size) + '\r\n').encode()
    if kind == 'headers':            # the most header lines allowed, then a large body
        return (top + ''.join(f'X-Pad-{i}: {"v" * 150}\r\n' for i in range(480)) + '\r\n' + ('body line of text\r\n' * (size // 19))).encode()
    if kind == 'hostile-parts':      # refused before parsing
        return (top + 'Content-Type: multipart/mixed; boundary="b"\r\n\r\n' + '--b\r\nContent-Type: text/plain\r\n\r\nx\r\n' * 20000 + '--b--\r\n').encode()
    if kind == 'html':
        return (top + 'Content-Type: text/html; charset=utf-8\r\n\r\n' + ('<p>Paragraph <a href="https://example.test/x">link</a></p>\r\n' * (size // 55))).encode()
    raise ValueError(kind)


async def attack_message(port, raw, outcomes, name):
    reader, writer = await asyncio.open_connection('127.0.0.1', port)
    async def expect():
        line = (await reader.readline()).decode()
        while line[3:4] == '-':
            line = (await reader.readline()).decode()
        return line
    try:
        await expect()
        for command in ('EHLO stress.example.test', 'MAIL FROM:<s@example.test>', f'RCPT TO:<{ADDRESS}>', 'DATA'):
            writer.write(command.encode() + b'\r\n')
            line = await expect()
            if not line.startswith(('250', '354')):
                outcomes[f'{name}:{line[:3] or "closed"}'] = outcomes.get(f'{name}:{line[:3] or "closed"}', 0) + 1
                return
        writer.write(raw.replace(b'\r\n.', b'\r\n..') + b'.\r\n')
        await writer.drain()
        line = await asyncio.wait_for(expect(), 180)
        key = f'{name}:{line[:3] or "closed"}'
        outcomes[key] = outcomes.get(key, 0) + 1
    except (ConnectionError, asyncio.TimeoutError):
        outcomes[f'{name}:reset'] = outcomes.get(f'{name}:reset', 0) + 1
    finally:
        writer.close()


async def attack(port, megabytes, outcomes):
    reader, writer = await asyncio.open_connection('127.0.0.1', port)
    async def expect(prefix):
        line = (await reader.readline()).decode()
        while line[3:4] == '-':
            line = (await reader.readline()).decode()
        return line
    try:
        await expect('220')
        for command in ('EHLO stress.example.test', 'MAIL FROM:<s@example.test>', f'RCPT TO:<{ADDRESS}>', 'DATA'):
            writer.write(command.encode() + b'\r\n')
            line = await expect('')
            if not line.startswith(('250', '354')):
                outcomes[line[:3] or 'closed'] = outcomes.get(line[:3] or 'closed', 0) + 1
                return
        chunk = b'a\r\n' * 20000
        sent = 0
        while sent < megabytes * 1024 * 1024 - 4000:
            writer.write(chunk)
            await writer.drain()
            sent += len(chunk)
        writer.write(b'.\r\n')
        await writer.drain()
        line = await asyncio.wait_for(expect(''), 120)
        outcomes[line[:3] or 'closed'] = outcomes.get(line[:3] or 'closed', 0) + 1
    except (ConnectionError, asyncio.TimeoutError):
        outcomes['reset'] = outcomes.get('reset', 0) + 1
    finally:
        writer.close()


async def main(scenario, connections, megabytes):
    core = ThreadingHTTPServer(('127.0.0.1', 0), Core)
    threading.Thread(target=core.serve_forever, daemon=True).start()
    env = {'PATH': os.environ['PATH'], 'LF_INBOUND_DOMAIN': 'in.example.net', 'LF_INBOUND_TOKEN': TOKEN,
           'LF_INBOUND_CORE_URL': f'http://127.0.0.1:{core.server_address[1]}', 'LF_INBOUND_PORT': '0',
           'LF_INBOUND_MAX_CONNECTIONS': str(connections), 'LF_INBOUND_MAX_CONNECTIONS_PER_CLIENT': str(connections)}
    env['MALLOC_ARENA_MAX'] = '2'   # as the container sets it
    env.update({k: v for k, v in os.environ.items() if k.startswith('LF_INBOUND_') or k == 'MALLOC_ARENA_MAX'})   # settings to try
    process = subprocess.Popen([sys.executable, '-B', str(BRIDGE)], env=env, stdout=subprocess.PIPE, text=True)
    port = int(re.search(r'"port":(\d+)', process.stdout.readline()).group(1))
    outcomes = {}
    if scenario == 'lines':
        await asyncio.gather(*(attack(port, megabytes, outcomes) for _ in range(connections)))
    else:
        kinds = ['hostile-parts'] if scenario == 'parts' else ['multipart', 'headers', 'nested', 'hostile-parts', 'html']
        messages = {kind: make_message(kind, megabytes) for kind in kinds}
        await asyncio.gather(*(attack_message(port, messages[kinds[i % len(kinds)]], outcomes, kinds[i % len(kinds)]) for i in range(connections)))
    await asyncio.sleep(0.5)
    status = Path(f'/proc/{process.pid}/status').read_text()
    peak = int(re.search(r'VmHWM:\s+(\d+) kB', status).group(1)) // 1024
    process.terminate()
    process.wait(timeout=15)
    print(f'{scenario}: {connections} connections x about {megabytes} MB: bridge peak resident memory {peak} MB; final replies {dict(sorted(outcomes.items()))}')


if __name__ == '__main__':
    args = sys.argv[1:]
    scenario = args.pop(0) if args and args[0] in ('lines', 'mime', 'parts') else 'lines'
    asyncio.run(main(scenario, int(args[0]) if args else 25, float(args[1]) if len(args) > 1 else 10))
