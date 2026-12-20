import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchGuardedRaw } from '../src/enrich/ssrf.ts';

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
