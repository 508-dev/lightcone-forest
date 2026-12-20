import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb } from './helpers.ts';
import { configureFetchPolicyDb, fetchPolicy, normalizeOptOut, optedOut, saveFetchPolicy, validFetchInfoUrl } from '../src/instance/fetch-policy.ts';
import { fetchGuardedRaw } from '../src/enrich/ssrf.ts';
import { pollSource } from '../src/feeds/poll.ts';
import { readConfig } from '../src/config.ts';

test('operator policy blocks hosts and subdomains before requests and records feed health', { timeout: 30000 }, async () => {
  const t = await setupTestDb();
  try {
    await saveFetchPolicy(t.systemDb, { infoUrl: 'https://info.example.test/owners', optOut: ['Example.Test'] }, null);
    configureFetchPolicyDb(t.systemDb);
    let calls = 0;
    const deps = { resolveFn: async () => [{ address: '8.8.8.8', family: 4 }], fetchFn: async () => { calls++; return new Response(''); } };
    await assert.rejects(fetchGuardedRaw('https://child.example.test/article', deps), /site opted out/);
    const hops: string[] = [];
    await assert.rejects(fetchGuardedRaw('https://allowed-redirect.example/start', { ...deps, fetchFn: async url => {
      hops.push(url);
      return new Response(null, {status:302,headers:{location:'https://child.example.test/secret'}});
    } }), /site opted out/);
    assert.deepEqual(hops, ['https://allowed-redirect.example/start']);
    const config = { url: 'https://example.test/feed', title: 'Test', consecutiveErrors: 0 };
    const source = (await sql<{id:string}>`insert into source(kind,platform,key,scope,config)
      values('rss','rss','opt-out-test','shared',${JSON.stringify(config)}::jsonb) returning id`.execute(t.systemDb)).rows[0]!;
    const result = await pollSource(t.systemDb, { id: source.id, config }, deps);
    assert.equal(result.error, 'site opted out');
    assert.equal(result.skipped, true);
    assert.equal(calls, 0);
    const stored = (await sql<{config:{lastError:string}}>`select config from source where id=${source.id}`.execute(t.systemDb)).rows[0]!;
    assert.equal(stored.config.lastError, 'site opted out');
    let userAgent = '';
    await fetchGuardedRaw('https://allowed.example/feed', { ...deps, fetchFn: async (_url, init) => {
      userAgent = new Headers(init?.headers).get('user-agent') ?? '';
      return new Response('ok');
    } });
    assert.match(userAgent, /\(\+https:\/\/info\.example\.test\/owners\)/);
    assert.deepEqual((await fetchPolicy(t.systemDb)).optOut, ['example.test']);
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const run = promisify(execFile);
    await run(process.execPath, [cli, 'fetch-policy', 'add', 'other.example.test'], { env: { ...process.env, LF_DB_NAME: t.name }, timeout: 5000 });
    assert.deepEqual((await fetchPolicy(t.systemDb)).optOut, ['example.test', 'other.example.test']);
    await run(process.execPath, [cli, 'fetch-policy', 'remove', 'other.example.test'], { env: { ...process.env, LF_DB_NAME: t.name }, timeout: 5000 });
    assert.deepEqual((await fetchPolicy(t.systemDb)).optOut, ['example.test']);
  } finally {
    configureFetchPolicyDb(undefined);
    await teardownTestDb(t);
  }
});

test('opt-out domain matching has label boundaries', { timeout: 3000 }, () => {
  assert.equal(normalizeOptOut('Example.Test.'), 'example.test');
  assert.ok(optedOut('sub.example.test', ['example.test']));
  assert.equal(optedOut('notexample.test', ['example.test']), false);
  assert.throws(() => normalizeOptOut('https://example.test/'));
  assert.throws(() => validFetchInfoUrl('https://user:password@example.test/'));
});

test('environment information URL overrides the default', { timeout: 3000 }, async () => {
  const previous = process.env.LF_FETCH_INFO_URL;
  try {
    process.env.LF_FETCH_INFO_URL = 'https://operator.example.test/contact';
    assert.equal((await fetchPolicy()).infoUrl, 'https://operator.example.test/contact');
  } finally {
    if (previous === undefined) delete process.env.LF_FETCH_INFO_URL;
    else process.env.LF_FETCH_INFO_URL = previous;
  }
});

test('configuration rejects a bad information URL at startup and treats empty as unset', {timeout:3000}, async () => {
  assert.throws(() => readConfig({LF_FETCH_INFO_URL:'not a URL'}), /LF_FETCH_INFO_URL must be a valid/);
  assert.doesNotThrow(() => readConfig({LF_FETCH_INFO_URL:''}));
  const previous = process.env.LF_FETCH_INFO_URL;
  try {
    process.env.LF_FETCH_INFO_URL = 'invalid';
    assert.equal((await fetchPolicy()).infoUrl, 'https://github.com/508-dev/lightcone-forest');
  } finally {
    if (previous === undefined) delete process.env.LF_FETCH_INFO_URL;
    else process.env.LF_FETCH_INFO_URL = previous;
  }
});
