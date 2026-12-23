"""Adversarial memory check for the inbound bridge (not part of the unit tests; takes about a minute).

Starts the real bridge as a subprocess against a stub core on loopback, opens as many connections as the
connection limit allows, and has each send almost 10 MB of one-character lines (the worst case for a
per-line list). Prints the bridge's peak resident memory (VmHWM) and how the connections ended.

    python3 -B bridges/inbound/test/stress_memory.py [connections] [megabytes]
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


async def main(connections, megabytes):
    core = ThreadingHTTPServer(('127.0.0.1', 0), Core)
    threading.Thread(target=core.serve_forever, daemon=True).start()
    env = {'PATH': os.environ['PATH'], 'LF_INBOUND_DOMAIN': 'in.example.net', 'LF_INBOUND_TOKEN': TOKEN,
           'LF_INBOUND_CORE_URL': f'http://127.0.0.1:{core.server_address[1]}', 'LF_INBOUND_PORT': '0',
           'LF_INBOUND_MAX_CONNECTIONS': str(connections), 'LF_INBOUND_MAX_CONNECTIONS_PER_CLIENT': str(connections)}
    process = subprocess.Popen([sys.executable, '-B', str(BRIDGE)], env=env, stdout=subprocess.PIPE, text=True)
    port = int(re.search(r'"port":(\d+)', process.stdout.readline()).group(1))
    outcomes = {}
    await asyncio.gather(*(attack(port, megabytes, outcomes) for _ in range(connections)))
    await asyncio.sleep(0.5)
    status = Path(f'/proc/{process.pid}/status').read_text()
    peak = int(re.search(r'VmHWM:\s+(\d+) kB', status).group(1)) // 1024
    process.terminate()
    process.wait(timeout=15)
    print(f'{connections} connections x {megabytes} MB of 3-byte lines: bridge peak resident memory {peak} MB; final replies {outcomes}')


if __name__ == '__main__':
    asyncio.run(main(int(sys.argv[1]) if len(sys.argv) > 1 else 25, int(sys.argv[2]) if len(sys.argv) > 2 else 10))
