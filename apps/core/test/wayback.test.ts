import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closestSnapshot, recoverViaWayback } from '../src/enrich/wayback.ts';
import type { ResolveFn } from '../src/enrich/ssrf.ts';

const resolveFn: ResolveFn = async (hostname) => {
  if (hostname === 'archive.org' || hostname === 'web.archive.org') {
    return [{ address: '93.184.216.34', family: 4 }];
  }
  throw new Error(`unexpected hostname ${hostname}`);
};

function availabilityResponse(snapshot: boolean): Response {
  const body = snapshot
    ? {
        archived_snapshots: {
          closest: {
            available: true,
            url: 'http://web.archive.org/web/20200101000000/http://example.com',
            timestamp: '20200101000000',
          },
        },
      }
    : { archived_snapshots: {} };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('closestSnapshot parses the availability response', async () => {
  const fetchFn = async () => availabilityResponse(true);
  const snapshot = await closestSnapshot('http://example.com', { resolveFn, fetchFn });
  assert.ok(snapshot);
  assert.equal(snapshot!.timestamp, '20200101000000');
  assert.ok(snapshot!.url.includes('web.archive.org'));
});

test('closestSnapshot returns null when nothing is archived', async () => {
  const fetchFn = async () => availabilityResponse(false);
  assert.equal(await closestSnapshot('http://example.com', { resolveFn, fetchFn }), null);
});

test('recoverViaWayback fetches the snapshot through the guard', async () => {
  let call = 0;
  const fetchFn = async () => {
    call += 1;
    if (call === 1) return availabilityResponse(true);
    return new Response('<html><body>recovered article</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  const result = await recoverViaWayback('http://example.com', { resolveFn, fetchFn });
  assert.equal(result.recovered, true);
  if (result.recovered) {
    assert.match(result.html, /recovered article/);
    assert.equal(result.timestamp, '20200101000000');
  }
});

test('recoverViaWayback returns no-snapshot when nothing is archived', async () => {
  const fetchFn = async () => availabilityResponse(false);
  const result = await recoverViaWayback('http://example.com', { resolveFn, fetchFn });
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'no-snapshot');
});
