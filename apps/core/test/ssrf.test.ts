import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertPublicHostname,
  fetchArticleGuarded,
  isBlockedIp,
  makePinnedLookup,
  UnsupportedContentError,
  type ResolveFn,
} from '../src/enrich/ssrf.ts';

test('isBlockedIp blocks private/reserved addresses and allows public ones', () => {
  const blocked = [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.1.1',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    '::ffff:127.0.0.1',
  ];
  for (const ip of blocked) assert.equal(isBlockedIp(ip), true, `expected blocked: ${ip}`);

  const allowed = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111'];
  for (const ip of allowed) assert.equal(isBlockedIp(ip), false, `expected allowed: ${ip}`);
});

test('assertPublicHostname rejects loopback and private literals', async () => {
  await assert.rejects(assertPublicHostname('127.0.0.1'), /blocked/);
  await assert.rejects(assertPublicHostname('10.0.0.1'), /blocked/);
  await assert.rejects(assertPublicHostname('::1'), /blocked/);
  // localhost resolves to a loopback address via the real resolver.
  await assert.rejects(assertPublicHostname('localhost'), /blocked/);
});

test('assertPublicHostname allows a public IP literal', async () => {
  await assert.doesNotReject(assertPublicHostname('8.8.8.8'));
});

const publicResolve: ResolveFn = async (hostname) => {
  if (hostname === 'example.com') return [{ address: '93.184.216.34', family: 4 }];
  if (hostname === '127.0.0.1') return [{ address: '127.0.0.1', family: 4 }];
  throw new Error(`unexpected hostname ${hostname}`);
};

test('fetchArticleGuarded re-checks a redirect and rejects a private target', async () => {
  let call = 0;
  const fetchFn = async () => {
    call += 1;
    if (call === 1) {
      return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:8080/secret' } });
    }
    return new Response('should not get here', { status: 200 });
  };
  await assert.rejects(
    fetchArticleGuarded('https://example.com/article', { resolveFn: publicResolve, fetchFn }),
    /blocked address 127\.0\.0\.1/,
  );
});

test('fetchArticleGuarded rejects non-HTML content types as unsupported', async () => {
  const fetchFn = async () =>
    new Response('%PDF-1.4 fake pdf', {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    });
  await assert.rejects(
    fetchArticleGuarded('https://example.com/paper.pdf', { resolveFn: publicResolve, fetchFn }),
    UnsupportedContentError,
  );
});

test('fetchArticleGuarded returns HTML for a valid page', async () => {
  const fetchFn = async () =>
    new Response('<html><body>hello</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  const result = await fetchArticleGuarded('https://example.com/', { resolveFn: publicResolve, fetchFn });
  assert.match(result.html, /hello/);
});

test('assertPublicHostname blocks news.ycombinator.com', async () => {
  await assert.rejects(assertPublicHostname('news.ycombinator.com'), /blocked hostname/);
  await assert.rejects(assertPublicHostname('sub.news.ycombinator.com'), /blocked hostname/);
});

test('makePinnedLookup rejects a private address at connect time', async () => {
  const lookup = makePinnedLookup(async () => [{ address: '10.0.0.1', family: 4 }]);
  await new Promise<void>((resolve) => {
    lookup('internal.example', { all: false }, (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /blocked/);
      resolve();
    });
  });
});

test('makePinnedLookup connects only to a validated public address', async () => {
  const lookup = makePinnedLookup(async () => [
    { address: '10.0.0.1', family: 4 },
    { address: '8.8.8.8', family: 4 },
  ]);
  await new Promise<void>((resolve) => {
    lookup('example.com', { all: false }, (error, address) => {
      assert.equal(error, null);
      assert.equal(address, '8.8.8.8');
      resolve();
    });
  });
});
