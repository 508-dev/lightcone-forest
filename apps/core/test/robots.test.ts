import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRobots, RobotsDeniedError, RobotsUnavailableError } from '../src/enrich/robots.ts';
import { fetchArticleGuarded } from '../src/enrich/ssrf.ts';

const resolveFn = async () => [{ address: '8.8.8.8', family: 4 }];

test('the product group overrides the wildcard group and is cached', { timeout: 3000 }, async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return new Response('User-agent: *\nDisallow: /private\nAllow: /private/public\nUser-agent: LightconeForest\nDisallow: /secret\n');
  };
  const deps = { resolveFn, fetchFn };
  await checkRobots(new URL('https://rules.example/private/page'), deps);
  await checkRobots(new URL('https://rules.example/private/public'), deps);
  await assert.rejects(checkRobots(new URL('https://rules.example/secret'), deps), RobotsDeniedError);
  assert.equal(calls, 1);
});

test('robots crawl-delay spaces requests to the host', { timeout: 3000 }, async () => {
  const starts: number[] = [];
  const fetchFn = async (url: string) => {
    starts.push(Date.now());
    return url.endsWith('/robots.txt') ? new Response('User-agent: *\nCrawl-delay: 0.08')
      : new Response('<p>article</p>', { headers: { 'content-type': 'text/html' } });
  };
  const deps = { resolveFn, fetchFn };
  await fetchArticleGuarded('https://delay-robots.example/article', { ...deps, beforeHop: url => checkRobots(url, deps) });
  assert.equal(starts.length, 2);
  assert.ok(starts[1]! - starts[0]! >= 65);
});

test('unreachable robots temporarily disallows; oversized files enforce their prefix', { timeout: 3000 }, async () => {
  await assert.rejects(checkRobots(new URL('https://unreachable-robots.example/article'), {
    resolveFn, fetchFn: async () => { throw new Error('fixture unavailable'); },
  }), RobotsUnavailableError);
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('User-agent: *\nDisallow: /\n' + '# padding\n'.repeat(60000))); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(checkRobots(new URL('https://large-robots.example/article'), {
    resolveFn, fetchFn: async () => new Response(stream),
  }), RobotsDeniedError);
  assert.ok(cancelled, 'oversized response is capped and cancelled');
  const crStream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('User-agent: *\rDisallow: /\r' + '# padding\r'.repeat(60000))); },
  });
  await assert.rejects(checkRobots(new URL('https://large-cr-robots.example/article'), {
    resolveFn, fetchFn: async () => new Response(crStream),
  }), RobotsDeniedError);
});

test('wildcards, end anchors, and allow ties match the selected group', { timeout: 3000 }, async () => {
  const deps = { resolveFn, fetchFn: async () => new Response('User-agent: *\nDisallow: /private/*/secret$\nDisallow: /same\nAllow: /same\n') };
  await assert.rejects(checkRobots(new URL('https://patterns.example/private/a/secret'), deps), RobotsDeniedError);
  await checkRobots(new URL('https://patterns.example/private/a/secret/extra'), deps);
  await checkRobots(new URL('https://patterns.example/same'), deps);
});

test('robots 403 allows without marking the host blocked; 5xx temporarily disallows', { timeout: 3000 }, async () => {
  const { hostRefusal } = await import('../src/enrich/host-limit.ts');
  await checkRobots(new URL('https://robots-403.example/a'), { resolveFn, fetchFn: async () => new Response('', {status: 403}) });
  assert.equal(hostRefusal('robots-403.example'), null);
  let calls = 0;
  const deps = { resolveFn, fetchFn: async () => { calls++; return new Response('', {status: 503}); } };
  await assert.rejects(checkRobots(new URL('https://robots-503.example/a'), deps), RobotsUnavailableError);
  await assert.rejects(checkRobots(new URL('https://robots-503.example/b'), deps), RobotsUnavailableError);
  assert.equal(calls, 1);
});

test('robots failure is cached for one hour then retried', async t => {
  const realNow = Date.now();
  let now = realNow;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const deps = { resolveFn, fetchFn: async () => ++calls === 1 ? new Response('', {status:500}) : new Response('') };
  const url = new URL('https://robots-expiry.example/story');
  await assert.rejects(checkRobots(url, deps), RobotsUnavailableError);
  now += 3_599_999;
  await assert.rejects(checkRobots(url, deps), RobotsUnavailableError);
  assert.equal(calls, 1);
  now++;
  await checkRobots(url, deps);
  assert.equal(calls, 2);
});

test('robots 408 and 429 temporarily disallow and pause the host using Retry-After', async () => {
  const { fetchGuardedRaw } = await import('../src/enrich/ssrf.ts');
  const { HostDeferredError } = await import('../src/enrich/host-limit.ts');
  for (const status of [408,429]) {
    const host = `robots-status-${status}.example`;
    const started = Date.now();
    const deps = {resolveFn, fetchFn:async()=>new Response('',{status,headers:{'retry-after':'300'}})};
    await assert.rejects(checkRobots(new URL(`https://${host}/a`), deps), RobotsUnavailableError);
    await assert.rejects(fetchGuardedRaw(`https://${host}/feed`, deps), error =>
      error instanceof HostDeferredError && error.kind === 'paused' &&
      error.until >= started + 290_000 && error.until <= started + 310_000);
  }
});

test('robots redirect loops allow, malformed and private redirects defer', async () => {
  const loop = {resolveFn, fetchFn:async()=>new Response(null,{status:302,headers:{location:'/robots.txt'}})};
  await checkRobots(new URL('https://robots-loop.example/story'), loop);
  const missing = {resolveFn, fetchFn:async()=>new Response(null,{status:302})};
  await assert.rejects(checkRobots(new URL('https://robots-missing.example/story'), missing), RobotsUnavailableError);
  const privateHop = {resolveFn, fetchFn:async()=>new Response(null,{status:302,headers:{location:'http://127.0.0.1/robots.txt'}})};
  await assert.rejects(checkRobots(new URL('https://robots-private.example/story'), privateHop), RobotsUnavailableError);
});

test('product token matching is exact and case-insensitive, never a substring', async () => {
  const substrings = {resolveFn, fetchFn:async()=>new Response(
    'User-agent: e\nDisallow: /\nUser-agent: forest\nDisallow: /\nUser-agent: lightconeforest-extra\nDisallow: /\n' +
    'User-agent: *\nDisallow: /secret\n')};
  await checkRobots(new URL('https://robots-token.example/ok'), substrings);
  await assert.rejects(checkRobots(new URL('https://robots-token.example/secret'), substrings), RobotsDeniedError);
  const exact = {resolveFn, fetchFn:async()=>new Response(
    'User-agent: LIGHTCONEFOREST\nDisallow: /only-us\nUser-agent: *\nDisallow: /wildcard\n')};
  await assert.rejects(checkRobots(new URL('https://robots-token-exact.example/only-us'), exact), RobotsDeniedError);
  await checkRobots(new URL('https://robots-token-exact.example/wildcard'), exact);
});

test('more than 5,000 rules apply the retained prefix instead of denying the whole site', async () => {
  const lines = ['User-agent: *', 'Disallow: /early',
    ...Array.from({length: 4999}, (_, i) => `Disallow: /fill${i}`), 'Disallow: /late'];
  const deps = {resolveFn, fetchFn:async()=>new Response(lines.join('\n'))};
  await assert.rejects(checkRobots(new URL('https://robots-many.example/early'), deps), RobotsDeniedError);
  await assert.rejects(checkRobots(new URL('https://robots-many.example/fill0'), deps), RobotsDeniedError);
  await checkRobots(new URL('https://robots-many.example/late'), deps);
  await checkRobots(new URL('https://robots-many.example/ok'), deps);
});

test('robots cache evicts least-recently-used origins', { timeout: 15000 }, async () => {
  const calls = new Map<string, number>();
  const deps = { resolveFn, fetchFn: async (url:string) => {
    const host = new URL(url).hostname;
    calls.set(host, (calls.get(host) ?? 0) + 1);
    return new Response('User-agent: *\nDisallow: /blocked');
  } };
  for (let i=0; i<2000; i++) await checkRobots(new URL(`https://lru-${i}.example/ok`), deps);
  await checkRobots(new URL('https://lru-0.example/ok'), deps);
  await checkRobots(new URL('https://lru-extra.example/ok'), deps);
  await checkRobots(new URL('https://lru-0.example/ok'), deps);
  await checkRobots(new URL('https://lru-1.example/ok'), deps);
  assert.equal(calls.get('lru-0.example'), 1);
  assert.equal(calls.get('lru-1.example'), 2);
});

test('robots policy is checked for article redirect destinations', { timeout: 3000 }, async () => {
  const requests: string[] = [];
  const fetchFn = async (url: string) => {
    requests.push(url);
    if (url === 'https://redirect-robots.example/robots.txt') return new Response('');
    if (url === 'https://target-robots.example/robots.txt') return new Response('User-agent: *\nDisallow: /private');
    if (url === 'https://redirect-robots.example/article') return new Response(null, { status: 302, headers: { location: 'https://target-robots.example/private' } });
    throw new Error('unexpected request');
  };
  const deps = { resolveFn, fetchFn };
  await assert.rejects(fetchArticleGuarded('https://redirect-robots.example/article', {
    ...deps, beforeHop: url => checkRobots(url, deps),
  }), RobotsDeniedError);
  assert.equal(requests.includes('https://target-robots.example/private'), false);
});

test('the article deadline includes waiting for a robots policy', { timeout: 3000 }, async () => {
  let release!: () => void;
  let fetchedArticle = false;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const deps = { resolveFn, timeoutMs: 30, fetchFn: async (url: string) => {
    if (url.endsWith('/robots.txt')) { await hold; return new Response(''); }
    fetchedArticle = true;
    return new Response('<p>article</p>', { headers: { 'content-type': 'text/html' } });
  } };
  const timer = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(fetchArticleGuarded('https://deadline-robots.example/article', {
      ...deps, beforeHop: url => checkRobots(url, deps),
    }));
    assert.equal(fetchedArticle, false);
  } finally {
    release();
    clearTimeout(timer);
  }
});
