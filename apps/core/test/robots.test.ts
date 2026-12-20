import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRobots, RobotsDeniedError } from '../src/enrich/robots.ts';
import { fetchArticleGuarded } from '../src/enrich/ssrf.ts';

const resolveFn = async () => [{ address: '8.8.8.8', family: 4 }];

test('robots disallow and allow apply to the product token and wildcard and are cached', { timeout: 3000 }, async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return new Response('User-agent: *\nDisallow: /private\nAllow: /private/public\nUser-agent: LightconeForest\nDisallow: /secret\n');
  };
  const deps = { resolveFn, fetchFn };
  await assert.rejects(checkRobots(new URL('https://rules.example/private/page'), deps), RobotsDeniedError);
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

test('unreachable and oversized robots files allow the article', { timeout: 3000 }, async () => {
  await checkRobots(new URL('https://unreachable-robots.example/article'), {
    resolveFn, fetchFn: async () => { throw new Error('fixture unavailable'); },
  });
  await checkRobots(new URL('https://large-robots.example/article'), {
    resolveFn, fetchFn: async () => new Response('x'.repeat(512 * 1024 + 1)),
  });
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
