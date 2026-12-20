import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchGuardedRaw } from '../src/enrich/ssrf.ts';
import { acquireSharedHost, blockedHosts, HostDeferredError, hostRefusal, noteHostRefusal, noteHostResponse, noteHostTimeout, setHostCrawlDelay } from '../src/enrich/host-limit.ts';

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
  await fetchGuardedRaw('https://pause.example/feed', { resolveFn, fetchFn });
  await assert.rejects(fetchGuardedRaw('https://pause.example/article', { resolveFn, fetchFn }), HostDeferredError);
  assert.equal(starts.length, 1);
  await delay(130);
  await fetchGuardedRaw('https://pause.example/article', { resolveFn, fetchFn });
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

test('repeated challenge pages and timeouts across paths mark a host as blocked', { timeout: 3000 }, async () => {
  for (const [index, path] of ['one', 'one', 'two'].entries()) {
    const response = await fetchGuardedRaw(`https://challenge.example/${path}`, {
      resolveFn, articleRequest: true, articleSourceId: index === 2 ? 'two' : 'one', fetchFn: async () => new Response('<title>Just a moment</title>', { headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }),
    });
    assert.equal(response.status, 403);
  }
  assert.match(hostRefusal('challenge.example')!.reason, /challenge/);
  noteHostTimeout('timed-out.example', '/one', Date.now(), 'one');
  assert.equal(hostRefusal('timed-out.example'), null);
  noteHostTimeout('timed-out.example', '/one', Date.now(), 'one');
  assert.equal(hostRefusal('timed-out.example'), null);
  noteHostTimeout('timed-out.example', '/two', Date.now(), 'two');
  assert.match(hostRefusal('timed-out.example')!.reason, /timed out/);
  assert.equal(hostRefusal('timed-out.example')!.backedOff, true);
});

test('one feed 403, one article path, and a successful recovery do not block a host', { timeout: 3000 }, async () => {
  const host = 'recovery.example';
  const get = (path: string, code: number, articleRequest: boolean, source = 'one') => fetchGuardedRaw(`https://${host}/${path}`, {
    resolveFn, articleRequest, articleSourceId: source, fetchFn: async () => new Response('', {status:code}),
  });
  await get('feed', 403, false);
  await get('a', 403, true, 'one');
  await get('a', 403, true, 'one');
  assert.equal(hostRefusal(host), null);
  await get('ok', 200, true, 'one');
  await get('b', 403, true, 'two');
  assert.equal(hostRefusal(host), null, 'a 200 cleared earlier refusals');
  await get('c', 403, true, 'one');
  assert.equal(hostRefusal(host), null);
  await get('d', 403, true, 'two');
  assert.ok(hostRefusal(host)?.backedOff);
  let sent = false;
  await assert.rejects(fetchGuardedRaw(`https://${host}/not-sent`, {resolveFn, fetchFn:async()=>{sent=true;return new Response('');}}), HostDeferredError);
  assert.equal(sent, false);
});

test('a 200 clears a stored refusal once the block has ended', () => {
  const host = 'refused-recovery.example';
  const now = Date.now();
  for (const [path, source] of [['/a', 'one'], ['/a', 'one'], ['/b', 'two']] as const) {
    noteHostRefusal(host, path, 'denied', now, source);
  }
  assert.ok(hostRefusal(host, now + 1));
  noteHostResponse(host, 200, null, now + 300_000);
  assert.equal(hostRefusal(host, now + 1), null);
  assert.equal(hostRefusal(host, now + 300_000), null);
});

test('Retry-After is capped and excessive crawl gaps defer immediately', { timeout: 3000 }, async () => {
  const now = Date.now();
  noteHostResponse('cap.example', 503, '99999999999', now);
  await assert.rejects(fetchGuardedRaw('https://cap.example/feed', {resolveFn, fetchFn:async()=>new Response('')}), error =>
    error instanceof HostDeferredError && error.until <= now + 3_600_000 && error.kind === 'paused');
  setHostCrawlDelay('long-gap.example', 120_000, now + 86_400_000);
  let called = false;
  await assert.rejects(fetchGuardedRaw('https://long-gap.example/article', {resolveFn, timeoutMs:50, fetchFn:async()=>{called=true;return new Response('');}}), error =>
    error instanceof HostDeferredError && error.kind === 'gap' && error.until <= now + 60_100);
  assert.equal(called, false);
});

test('refusals require distinct paths, independent sources, and a ten-minute window', () => {
  const now = Date.now();
  for (const source of ['one','one','two']) noteHostRefusal('same-path.example', '/same', 'denied', now, source);
  assert.equal(hostRefusal('same-path.example'), null);
  for (const path of ['/a','/b','/c']) noteHostRefusal('same-source.example', path, 'denied', now, 'one');
  assert.equal(hostRefusal('same-source.example'), null);
  noteHostRefusal('window.example', '/a', 'denied', now - 600_001, 'one');
  noteHostRefusal('window.example', '/b', 'denied', now, 'one');
  noteHostRefusal('window.example', '/c', 'denied', now, 'two');
  assert.equal(hostRefusal('window.example'), null);
  noteHostRefusal('window.example', '/d', 'denied', now, 'two');
  assert.ok(hostRefusal('window.example'));
});

test('blockedHosts records shared and Hacker News evidence separately from personal evidence', () => {
  const now = Date.now();
  const block = (host: string, scope: 'shared' | 'personal' | 'hn') => {
    noteHostRefusal(host, '/a', 'denied', now, 'one', scope);
    noteHostRefusal(host, '/b', 'denied', now, 'two', scope);
    noteHostRefusal(host, '/a', 'denied', now, 'one', scope);
  };
  block('blocked-personal.example', 'personal');
  block('blocked-shared.example', 'shared');
  block('blocked-hn.example', 'hn');
  // Mixed evidence blocks politeness, but shared evidence alone does not cross the threshold.
  noteHostRefusal('blocked-mixed.example', '/a', 'denied', now, 'one', 'personal');
  noteHostRefusal('blocked-mixed.example', '/b', 'denied', now, 'two', 'personal');
  noteHostRefusal('blocked-mixed.example', '/c', 'denied', now, 'one', 'shared');
  const list = blockedHosts(now);
  const find = (host: string) => list.find(row => row.host === host)!;
  assert.deepEqual([find('blocked-personal.example').shared, find('blocked-personal.example').hn], [false, false]);
  assert.deepEqual([find('blocked-mixed.example').shared, find('blocked-mixed.example').hn], [false, false]);
  assert.deepEqual([find('blocked-shared.example').shared, find('blocked-shared.example').hn], [true, false]);
  assert.deepEqual([find('blocked-hn.example').shared, find('blocked-hn.example').hn], [true, true]);
});

test('robots requests never contribute refusal evidence', async () => {
  for (const [index, path] of ['/a','/b','/c'].entries()) {
    await fetchGuardedRaw(`https://robots-evidence.example${path}`, {resolveFn, robotsRequest:true, articleRequest:true,
      articleSourceId: String(index), fetchFn:async()=>new Response('',{status:403})});
  }
  assert.equal(hostRefusal('robots-evidence.example'), null);
  for (const [index, path] of ['/a','/b','/c'].entries()) {
    await fetchGuardedRaw(`https://robots-challenge.example${path}`, {resolveFn, robotsRequest:true, articleRequest:true,
      articleSourceId: String(index), fetchFn:async()=>new Response('<title>Just a moment</title>',
        {headers:{'content-type':'text/html','cf-mitigated':'challenge'}})});
  }
  assert.equal(hostRefusal('robots-challenge.example'), null);
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    for (const [index, path] of ['/a','/b','/c'].entries()) {
      await assert.rejects(fetchGuardedRaw(`https://robots-timeout.example${path}`, {resolveFn, robotsRequest:true, articleRequest:true,
        articleSourceId: index === 1 ? 'two' : 'one', timeoutMs:15,
        fetchFn:async (_url, init) => new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
        })}));
    }
    assert.equal(hostRefusal('robots-timeout.example'), null);
  } finally { clearTimeout(keepAlive); }
});

test('feed timeouts never contribute refusal evidence', { timeout: 3000 }, async () => {
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    for (const [index, path] of ['/a','/b','/c'].entries()) {
      await assert.rejects(fetchGuardedRaw(`https://feed-timeout.example${path}`, {resolveFn, articleRequest:false,
        articleSourceId: index === 1 ? 'two' : 'one', timeoutMs:15, fetchFn:async (_url, init) => new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
        })}));
    }
    assert.equal(hostRefusal('feed-timeout.example'), null);
  } finally { clearTimeout(keepAlive); }
});

test('a busy queue deadline defers instead of timing out', async () => {
  const release = await acquireSharedHost('busy-queue.example', new AbortController().signal);
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(fetchGuardedRaw('https://busy-queue.example/feed', {resolveFn, timeoutMs:50, fetchFn:async()=>new Response('')}),
      error => error instanceof HostDeferredError && error.kind === 'busy');
  } finally { clearTimeout(keepAlive); release(); }
});
