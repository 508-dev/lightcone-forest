// Review fixes for Reddit captures: IP-literal outbound links, cross-thread
// comment parents and discussion-input dedupe.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { ingestItemSchema, isRedditHost, REDDIT_DOMAINS } from '@lightcone-forest/schema';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { ingestPersonal } from '../src/ingest.ts';
import { runArticleText } from '../src/enrich/article-text.ts';
import { buildDiscussionInput } from '../src/enrich/discussion-summary.ts';
import { fetchArticleGuarded, isBlockedHostname } from '../src/enrich/ssrf.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import type { CommentRow } from '../src/enrich/db.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const capturedAt = '2026-12-10T00:00:00.000Z';
function post(id: string, outboundUrl?: string) {
  return { sourcePlatform: 'reddit', sourceId: `t3_${id}`, type: 'note', title: 'Invented review post',
    url: `https://www.reddit.com/r/FixtureGarden/comments/${id}/`, engagement: { score: 1, comments: 0 },
    capture: { kind: 'post', subreddit: 'FixtureGarden', capturedAt, ...(outboundUrl ? { outboundUrl } : {}) } };
}
function comment(id: string, root: string, parent: string) {
  return { sourcePlatform: 'reddit', sourceId: `t1_${id}`, type: 'note', content: 'An invented comment.',
    thread: { root: `t3_${root}`, parent }, engagement: { score: 1 }, capture: { kind: 'comment', subreddit: 'FixtureGarden', capturedAt } };
}

test('ingest refuses Reddit-owned and IP-literal outbound links, from one shared host list', () => {
  assert.ok(ingestItemSchema.safeParse(post('ok', 'https://example.test/story')).success);
  assert.ok(ingestItemSchema.safeParse(post('ok', 'https://203.0.113.7.example.test/')).success, 'a hostname that starts with digits is fine');
  for (const url of ['https://www.reddit.com/r/x/', 'https://i.redd.it/a.png', 'https://v.redd.it/a', 'https://preview.redd.it/a.jpg',
    'https://REDDIT.COM./x', 'https://www.redditspace.com/', 'http://151.101.1.140/', 'https://151.101.1.140./',
    'http://[2a04:4e42::396]/', 'http://0x97.0x65.0x1.0x8c/', 'http://2540503436/', 'http://127.1/', 'http://[::ffff:151.101.1.140]/']) {
    const result = ingestItemSchema.safeParse(post('bad', url));
    assert.equal(result.success, false, url);
  }
  for (const domain of REDDIT_DOMAINS) {
    assert.ok(isRedditHost(`cdn.${domain}`) && isBlockedHostname(`cdn.${domain}`), domain);
  }
  assert.equal(isRedditHost('notreddit.com'), false);
});

test('the article enricher refuses an IP-literal Reddit outbound link before fetching, and on redirect hops', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Reddit review enrich', 'a');
  assert.equal((await ingestPersonal({ appDb: t.appDb, ...a, items: [post('iplink', 'https://example.test/story')] })).accepted, 1);
  // Simulate a row stored before the ingest check existed. 203.0.113.0/24 is a documentation range,
  // so even a regression could not reach a real host: the address guard would refuse it with another message.
  await sql`update item set raw=jsonb_set(raw,'{capture,outboundUrl}','"http://203.0.113.7/story"') where source_item_id='t3_iplink'`.execute(t.systemDb);
  const id = (await sql<{ id: string }>`select id from item where source_item_id='t3_iplink'`.execute(t.systemDb)).rows[0]!.id;
  const config = readEnrichConfig(); config.waybackFallback = false;
  assert.equal(await runArticleText(t.systemDb, id, config), 'unsupported');
  const row = (await sql<{ error: string }>`select error from enrichment where item_id=${id} and kind='article_text'`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.error, 'IP-literal outbound link refused for a Reddit capture');

  let fetches = 0;
  const deps = { refuseIpLiterals: true, resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchFn: async () => { fetches++; return new Response(null, { status: 302, headers: { location: 'http://151.101.1.140/' } }); } };
  await assert.rejects(fetchArticleGuarded('https://example.test/article', deps), /blocked IP-literal host 151\.101\.1\.140/);
  assert.equal(fetches, 1);
  await assert.rejects(fetchArticleGuarded('http://[2a04:4e42::396]/', { ...deps, fetchFn: async () => { throw new Error('unexpected fetch'); } }),
    /blocked IP-literal host/);
});

test('a comment cannot name a known parent comment from another post', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Reddit review threads', 'a');
  const ingest = (items: unknown[]) => ingestPersonal({ appDb: t.appDb, ...a, items });
  assert.equal((await ingest([post('one'), post('two'), comment('inone', 'one', 't3_one')])).accepted, 3);
  const crossed = await ingest([comment('crossed', 'two', 't1_inone')]);
  assert.equal(crossed.rejected, 1);
  assert.match(crossed.errors[0]!.error, /another post/);
  const ok = await ingest([comment('reply', 'one', 't1_inone'), comment('orphan', 'two', 't1_unknown')]);
  assert.equal(ok.accepted, 2, 'a same-post parent and an unknown parent are both accepted');
  assert.equal((await sql`select 1 from item where source_item_id='t1_crossed'`.execute(t.systemDb)).rows.length, 0);
});

test('the discussion input lists each comment once', () => {
  const row = (id: string, parent: string): CommentRow => ({ id, source_item_id: id, thread_parent: parent, content_text: `Text ${id}`, actor: { name: 'a commenter' }, siblingRank: null });
  const rows = [row('t1_a', 't3_p'), row('t1_b', 't1_a'), row('t1_a', 't3_p'), row('t1_b', 't1_a')];
  const config = readEnrichConfig();
  for (const visible of [true, false]) {
    const { included, text } = buildDiscussionInput(rows, 't3_p', config, visible);
    assert.deepEqual(included.map(c => c.commentId), ['t1_a', 't1_b']);
    assert.equal(text.match(/Text t1_a/g)?.length, 1);
  }
});
