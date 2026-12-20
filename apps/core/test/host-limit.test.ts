import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchGuardedRaw } from '../src/enrich/ssrf.ts';
import { hostRefusal, noteHostTimeout } from '../src/enrich/host-limit.ts';

const resolveFn = async () => [{ address: '8.8.8.8', family: 4 }];
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test('guarded requests share host slots across callers and redirect hops', { timeout: 3000 }, async () => {
  let active = 0;
  let peak = 0;
  const fetchFn = async (url: string) => {
    if (url.includes('start.example')) return new Response(null, { status: 302, headers: { location: 'https://target.example/article' } });
    active++;
    peak = Math.max(peak, active);
    await delay(40);
    active--;
    return new Response('ok');
  };
  await Promise.all([
    fetchGuardedRaw('https://start.example/feed', { resolveFn, fetchFn }),
    fetchGuardedRaw('https://target.example/social', { resolveFn, fetchFn }),
    fetchGuardedRaw('https://target.example/article', { resolveFn, fetchFn }),
  ]);
  assert.equal(peak, 1);
});

test('a Retry-After response pauses other callers to the host', { timeout: 3000 }, async () => {
  const starts: number[] = [];
  let calls = 0;
  const fetchFn = async () => {
    starts.push(Date.now());
    return ++calls === 1
      ? new Response(null, { status: 503, headers: { 'retry-after': '0.12' } })
      : new Response('ok');
  };
  await Promise.all([
    fetchGuardedRaw('https://pause.example/feed', { resolveFn, fetchFn }),
    fetchGuardedRaw('https://pause.example/article', { resolveFn, fetchFn }),
  ]);
  assert.ok(starts[1]! - starts[0]! >= 100);
});

test('a host pause respects the waiting request deadline', { timeout: 3000 }, async () => {
  const fetchFn = async () => new Response(null, { status: 429, headers: { 'retry-after': '1' } });
  await fetchGuardedRaw('https://deadline.example/feed', { resolveFn, fetchFn });
  let called = false;
  await assert.rejects(fetchGuardedRaw('https://deadline.example/article', {
    resolveFn, timeoutMs: 30, fetchFn: async () => { called = true; return new Response('unexpected'); },
  }));
  assert.equal(called, false);
});

test('an invalid negative Retry-After uses the default host pause', { timeout: 3000 }, async () => {
  await fetchGuardedRaw('https://invalid-retry.example/feed', {
    resolveFn, fetchFn: async () => new Response(null, { status: 503, headers: { 'retry-after': '-1' } }),
  });
  let called = false;
  const timer = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(fetchGuardedRaw('https://invalid-retry.example/article', {
      resolveFn, timeoutMs: 30, fetchFn: async () => { called = true; return new Response('unexpected'); },
    }));
    assert.equal(called, false);
  } finally { clearTimeout(timer); }
});

test('a timed-out waiter cannot let another request pass an active host request', { timeout: 3000 }, async () => {
  let finish!: () => void;
  let started!: () => void;
  const active = new Promise<void>(resolve => { started = resolve; });
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const calls: string[] = [];
  const fetchFn = async (url: string) => {
    calls.push(new URL(url).pathname);
    if (url.endsWith('/first')) { started(); await hold; }
    return new Response('ok');
  };
  const first = fetchGuardedRaw('https://abort-queue.example/first', { resolveFn, fetchFn });
  await active;
  let last: Promise<unknown> | undefined;
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const expired = fetchGuardedRaw('https://abort-queue.example/expired', { resolveFn, fetchFn, timeoutMs: 30 });
    last = fetchGuardedRaw('https://abort-queue.example/last', { resolveFn, fetchFn });
    await assert.rejects(expired);
    assert.deepEqual(calls, ['/first']);
    finish();
    await Promise.all([first, last]);
    assert.deepEqual(calls, ['/first', '/last']);
  } finally {
    finish();
    clearTimeout(keepAlive);
    await first.catch(() => {});
    await last?.catch(() => {});
  }
});

test('configured concurrency and minimum start gap apply across callers', { timeout: 3000 }, async () => {
  const oldConcurrency = process.env.LF_FETCH_HOST_CONCURRENCY;
  const oldGap = process.env.LF_FETCH_HOST_GAP_MS;
  process.env.LF_FETCH_HOST_CONCURRENCY = '2';
  process.env.LF_FETCH_HOST_GAP_MS = '30';
  let active = 0, peak = 0;
  const starts: number[] = [];
  try {
    const fetchFn = async () => {
      starts.push(Date.now());
      peak = Math.max(peak, ++active);
      await delay(80);
      active--;
      return new Response('ok');
    };
    await Promise.all(Array.from({ length: 4 }, (_, i) =>
      fetchGuardedRaw(`https://configurable.example/${i}`, { resolveFn, fetchFn })));
    assert.equal(peak, 2);
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i]! - starts[i - 1]! >= 25);
  } finally {
    if (oldConcurrency === undefined) delete process.env.LF_FETCH_HOST_CONCURRENCY;
    else process.env.LF_FETCH_HOST_CONCURRENCY = oldConcurrency;
    if (oldGap === undefined) delete process.env.LF_FETCH_HOST_GAP_MS;
    else process.env.LF_FETCH_HOST_GAP_MS = oldGap;
  }
});

test('slow DNS cannot bunch up HTTP request starts', { timeout: 3000 }, async () => {
  const oldConcurrency = process.env.LF_FETCH_HOST_CONCURRENCY;
  const oldGap = process.env.LF_FETCH_HOST_GAP_MS;
  process.env.LF_FETCH_HOST_CONCURRENCY = '2';
  process.env.LF_FETCH_HOST_GAP_MS = '50';
  let releaseDns!: () => void;
  const holdDns = new Promise<void>(resolve => { releaseDns = resolve; });
  const timer = setTimeout(releaseDns, 120);
  const starts: number[] = [];
  try {
    await Promise.all([1, 2].map(i => fetchGuardedRaw(`https://slow-dns.example/${i}`, {
      resolveFn: async () => { await holdDns; return resolveFn(); },
      fetchFn: async () => { starts.push(Date.now()); return new Response('ok'); },
    })));
    assert.ok(starts[1]! - starts[0]! >= 40, `starts were ${starts[1]! - starts[0]!} ms apart`);
  } finally {
    clearTimeout(timer);
    releaseDns();
    if (oldConcurrency === undefined) delete process.env.LF_FETCH_HOST_CONCURRENCY;
    else process.env.LF_FETCH_HOST_CONCURRENCY = oldConcurrency;
    if (oldGap === undefined) delete process.env.LF_FETCH_HOST_GAP_MS;
    else process.env.LF_FETCH_HOST_GAP_MS = oldGap;
  }
});

test('challenge pages and repeated timeouts mark a host as blocked', { timeout: 3000 }, async () => {
  const response = await fetchGuardedRaw('https://challenge.example/story', {
    resolveFn, fetchFn: async () => new Response('<title>Just a moment</title>', { headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(response.status, 403);
  assert.match(hostRefusal('challenge.example')!.reason, /challenge/);
  noteHostTimeout('timed-out.example');
  assert.equal(hostRefusal('timed-out.example'), null);
  noteHostTimeout('timed-out.example');
  assert.match(hostRefusal('timed-out.example')!.reason, /timed out/);
  assert.equal(hostRefusal('timed-out.example')!.backedOff, true);
});
