import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { deliver } from '../src/deliver.ts';

interface Captured {
  body: { items?: unknown[]; listings?: unknown[]; [k: string]: unknown };
  auth: string | undefined;
}

async function startMock(): Promise<{ server: Server; port: number; captured: Captured[] }> {
  const captured: Captured[] = [];
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => {
      captured.push({ body: JSON.parse(data) as Captured['body'], auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accepted: 1, updated: 0, rejected: 0, errors: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, port: addr.port, captured };
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('deliver splits items into batches and attaches listings to the last batch', async () => {
  const { server, port, captured } = await startMock();
  try {
    const items = Array.from({ length: 7 }, (_, i) => ({ sourceId: String(i) }));
    const listings = [{ key: 'hn:front:2026-12-09', entries: [{ sourceId: '0', rank: 0 }] }];
    const results = await deliver(
      { url: `http://127.0.0.1:${port}`, token: 'gf_test', batchSize: 3 },
      items,
      listings,
    );

    assert.equal(results.length, 3);
    assert.equal(captured.length, 3);
    assert.equal(captured[0]!.auth, 'Bearer gf_test');
    assert.equal(captured[0]!.body.items!.length, 3);
    assert.equal(captured[0]!.body.listings, undefined);
    assert.equal(captured[1]!.body.items!.length, 3);
    assert.equal(captured[2]!.body.items!.length, 1);
    assert.deepEqual(captured[2]!.body.listings, listings);
  } finally {
    await close(server);
  }
});

test('deliver does nothing for an empty batch and no listings', async () => {
  const { server, port, captured } = await startMock();
  try {
    const results = await deliver({ url: `http://127.0.0.1:${port}`, token: 'gf_test', batchSize: 3 }, [], []);
    assert.equal(results.length, 0);
    assert.equal(captured.length, 0);
  } finally {
    await close(server);
  }
});
