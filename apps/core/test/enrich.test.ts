import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { createWorkspaceUser, itemIdBySourceItemId, setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { withSystem } from '../src/db/scope.ts';
import * as admin from '../src/admin.ts';
import { ingestShared, ingestSource } from '../src/ingest.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { extractArticle, isTeaser, runArticleText, stripWordPressFooter } from '../src/enrich/article-text.ts';
import { runArticleSummary } from '../src/enrich/article-summary.ts';
import { runDiscussionSummary } from '../src/enrich/discussion-summary.ts';
import { runStoryEmbeddings } from '../src/enrich/embedding.ts';
import { BatchMismatch, modelErrorCode } from '../src/enrich/errors.ts';
import { ModelNotSetError } from '../src/enrich/llm.ts';
import { insertEnrichment, type EnrichmentRow } from '../src/enrich/db.ts';
import type { EnrichConfig } from '../src/enrich/config.ts';

const AS_OF = '2026-12-10T00:00:00.000Z';

let t: TestDb;
let sourceId: string;
let secondSourceId: string;

before(async () => {
  t = await setupTestDb();
  const source = await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:enrich' }),
  );
  sourceId = source.id;
  secondSourceId = (await withSystem(t.systemDb, db => admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:enrich-second' }))).id;
});
after(async () => {
  await teardownTestDb(t);
});

function makeConfig(port: number): EnrichConfig {
  return {
    articleSummary: { baseUrl: `http://127.0.0.1:${port}`, model: 'test-model' },
    discussionSummary: { baseUrl: `http://127.0.0.1:${port}`, model: 'test-model' },
    embedding: { baseUrl: `http://127.0.0.1:${port}`, model: 'test-embedding-model' },
    discussionMaxChars: 40000,
    discussionMaxReplies: 2,
    discussionCommentTruncate: 600,
    articleSummaryMaxInput: 30000,
    embeddingBatchSize: 32,
    waybackFallback: false,
  };
}

async function startMockLlm(content: string): Promise<{ server: Server; port: number }> {
  return startMockLlmSequence([content]);
}

async function startMockLlmSequence(contents: string[]): Promise<{ server: Server; port: number }> {
  let call = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const content = contents[Math.min(call, contents.length - 1)] ?? '';
      call += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, port: addr.port };
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('extractArticle pulls text out of HTML via Readability', () => {
  const html =
    '<html><head><title>My Article</title></head><body><article><h1>My Article</h1><p>Hello readable world.</p></article></body></html>';
  const article = extractArticle(html);
  assert.match(article.text, /Hello readable world/);
  assert.ok(article.title);
});

test('fixed model errors retain their useful codes', () => {
  assert.equal(modelErrorCode(new ModelNotSetError('embedding')), 'model-not-set');
  assert.equal(modelErrorCode(new BatchMismatch('1 vectors for 2 inputs')), 'model-bad-vectors');
});

test('remote error bodies do not reach any stored row', async () => {
  const marker = 'PRIVATE_ERROR_BODY_MARKER';
  let mode: 'http' | 'invalid' | 'content-type' | 'empty' | 'mismatch' = 'http';
  const server = createServer((req, res) => {
    req.resume();
    if (mode === 'invalid') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: marker } }] })); }
    else if (mode === 'content-type') { res.writeHead(200, { 'content-type': `application/${marker}` }); res.end('not html'); }
    else if (mode === 'empty' || mode === 'mismatch') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: mode === 'empty' ? [{ embedding: [] }] : [] })); }
    else { res.writeHead(400); res.end(marker); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await ingestShared({ systemDb: t.systemDb, sourceId, sourcePlatform: 'hacker-news', items: [{
      sourcePlatform: 'hacker-news', sourceId: 'error-body-story', type: 'article', title: 'Story',
      url: 'https://article.example.test/story', engagement: { points: 1, comments: 0, asOf: AS_OF },
    }, { sourcePlatform: 'hacker-news', sourceId: 'error-comment', type: 'note', content: 'A substantive fictional comment.',
      thread: { root: 'error-body-story', parent: 'error-body-story' }, engagement: { siblingRank: 1, asOf: AS_OF } }] });
    const id = await itemIdBySourceItemId(t.systemDb, 'error-body-story');
    const cfg = makeConfig(address.port);
    assert.equal(await runArticleText(t.systemDb, id, cfg, {
      resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
      fetchFn: async () => fetch(`http://127.0.0.1:${address.port}/article`),
    }), 'unsupported');
    mode = 'content-type';
    assert.equal(await runArticleText(t.systemDb, id, cfg, {
      resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
      fetchFn: async () => fetch(`http://127.0.0.1:${address.port}/article`),
    }), 'unsupported');
    const articleError = (await sql<{error:string}>`select error from enrichment where item_id=${id} and kind='article_text' and status='unsupported'`.execute(t.systemDb)).rows[0];
    assert.equal(articleError?.error, 'unsupported content type');
    await insertEnrichment(t.systemDb, { itemId: id, kind: 'article_text', inputHash: 'safe', promptVersion: 'v1',
      model: 'readability', status: 'done', output: { text: 'A fictional article.' }, error: null });
    mode = 'http';
    assert.equal(await runArticleSummary(t.systemDb, id, cfg), 'failed');
    assert.equal(await runDiscussionSummary(t.systemDb, id, cfg), 'failed');
    assert.deepEqual(await runStoryEmbeddings(t.systemDb, [id], cfg), ['failed']);
    const httpErrors = await sql<{error:string}>`select error from enrichment where item_id=${id} and kind in ('article_summary','discussion_summary','embedding')`.execute(t.systemDb);
    assert.deepEqual(httpErrors.rows.map(r => r.error).sort(), ['model-http-400','model-http-400','model-http-400']);
    mode = 'invalid';
    assert.equal(await runArticleSummary(t.systemDb, id, cfg), 'failed');
    assert.equal(await runDiscussionSummary(t.systemDb, id, cfg), 'failed');
    const invalidErrors = await sql<{error:string}>`select error from enrichment where item_id=${id} and kind in ('article_summary','discussion_summary')`.execute(t.systemDb);
    assert.deepEqual(invalidErrors.rows.map(r => r.error).sort(), ['model-invalid-json','model-invalid-json']);
    for (const [next, expected] of [['empty', 'model-no-vector'], ['mismatch', 'model-bad-vectors']] as const) {
      mode = next;
      assert.deepEqual(await runStoryEmbeddings(t.systemDb, [id], cfg), ['failed']);
      const result = (await sql<{error:string}>`select error from enrichment where item_id=${id} and kind='embedding'`.execute(t.systemDb)).rows[0];
      assert.equal(result?.error, expected);
    }
    const tables = await sql<{ tablename: string }>`select tablename from pg_tables where schemaname = 'lf'`.execute(t.systemDb);
    for (const { tablename } of tables.rows) {
      const rows = await sql<{ row: unknown }>`select row_to_json(t) as row from ${sql.table(tablename)} t`.execute(t.systemDb);
      assert.ok(!JSON.stringify(rows.rows).includes(marker), `marker persisted in ${tablename}`);
    }
  } finally { await close(server); }
});

test('article failures keep the live reason if archive recovery fails', async () => {
  for (const [key, response, expected] of [
    ['blocked-article', new Response('private', { status: 403 }), 'access denied (403)'],
    ['empty-article', new Response('<html><body></body></html>', { headers: { 'content-type': 'text/html' } }), 'no article text found'],
  ] as const) {
    await ingestShared({ systemDb: t.systemDb, sourceId, sourcePlatform: 'hacker-news', items: [{
      sourcePlatform: 'hacker-news', sourceId: key, type: 'article', title: 'Story', url: `https://${key}.example.test/${key}`,
      engagement: { points: 1, comments: 0, asOf: AS_OF },
    }] });
    const id = await itemIdBySourceItemId(t.systemDb, key);
    const cfg = makeConfig(1); cfg.waybackFallback = true;
    assert.equal(await runArticleText(t.systemDb, id, cfg, {
      resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async url => url.endsWith('/robots.txt') ? new Response('') : url.includes('archive.org') ? new Response('error', { status: 500 }) : response,
    }), 'unsupported');
    const row = (await sql<{error:string}>`select error from enrichment where item_id=${id} and kind='article_text'`.execute(t.systemDb)).rows[0];
    assert.equal(row?.error, expected);
  }
});

test('article_text marks an item with no URL as unsupported', async () => {
  await ingestShared({
    systemDb: t.systemDb,
    sourceId,
    sourcePlatform: 'hacker-news',
    items: [
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'no-url',
        type: 'note',
        title: 'no url',
        engagement: { points: 1, comments: 0, asOf: AS_OF },
      },
    ],
  });
  const itemId = await itemIdBySourceItemId(t.systemDb, 'no-url');
  assert.equal(await runArticleText(t.systemDb, itemId), 'unsupported');
});

test('robots refusal uses the item content without fetching the article', { timeout: 5000 }, async () => {
  await ingestShared({ systemDb: t.systemDb, sourceId, sourcePlatform: 'hacker-news', items: [{
    sourcePlatform: 'hacker-news', sourceId: 'robots-denied', type: 'article', title: 'Story',
    url: 'https://robots-fallback.example/story', content: 'A short supplied description.',
    engagement: { points: 1, comments: 0, asOf: AS_OF },
  }] });
  const id = await itemIdBySourceItemId(t.systemDb, 'robots-denied');
  const cfg = makeConfig(1); cfg.waybackFallback = false;
  const paths: string[] = [];
  assert.equal(await runArticleText(t.systemDb, id, cfg, {
    resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchFn: async url => { paths.push(new URL(url).pathname); return new Response('User-agent: *\nDisallow: /story'); },
  }), 'done');
  assert.deepEqual(paths, ['/robots.txt']);
  const row = (await sql<{output:{text:string;fetchReason:string}}>`select output from enrichment where item_id=${id} and kind='article_text'`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.output.text, 'A short supplied description.');
  assert.match(row.output.fetchReason, /robots\.txt/);
});

test('isTeaser recognises every teaser ending, case-insensitively, after trailing Comments', () => {
  const body = `${'A full paragraph of invented article text. '.repeat(30)}`;
  for (const ending of [
    'Read full article', 'read full article Comments', 'Read full article COMMENTS',
    'Read the full story at The Verge.', 'Read the full story at Example News',
    'Continue reading…', 'Continue reading...', 'Read more', 'Read more…', 'Read more...',
    '[…]', '[...]', 'The text stops here…', 'The text stops here...',
  ]) {
    assert.equal(isTeaser(`${body}${ending}  \n`), true, ending);
  }
  assert.equal(isTeaser(`${body}It ends with a normal sentence.`), false);
  assert.equal(isTeaser(`${body}The post Example appeared first on Example Site.`), false, 'a WordPress footer alone is not a teaser');
});

test('a WordPress footer is stripped from feed content without making it a teaser', () => {
  const body = 'Invented feed article text. '.repeat(30).trim();
  const withFooter = `${body}\n\nThe post Example story appeared first on Example Site.`;
  assert.equal(stripWordPressFooter(withFooter), body);
  assert.equal(isTeaser(stripWordPressFooter(withFooter)), false);
  assert.equal(stripWordPressFooter(body), body);
  assert.equal(isTeaser(body), false);
});

test('long feed content that is a teaser is fetched, while full-text feed content is used as is', { timeout: 10000 }, async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Feed teasers', 'teaser-reader');
  const feed = await addFeed(t.systemDb, ws.workspaceId, 'https://teaser-feed.example.test/rss', { personal: true });
  const teaser = `${'Teaser paragraph words about the story. '.repeat(35)}Read full article Comments`;
  const full = `${'Whole article paragraph words from the feed. '.repeat(35)}It ends normally.`;
  await ingestSource(t.systemDb, feed, [
    { sourcePlatform: 'rss', sourceId: 'feed-teaser-item', type: 'article', title: 'Teaser story',
      url: 'https://teaser-feed.example.test/articles/teaser-story', content: teaser, published: '2026-12-10T03:00:00.000Z' },
    { sourcePlatform: 'rss', sourceId: 'feed-full-item', type: 'article', title: 'Full story',
      url: 'https://teaser-feed.example.test/articles/full-story', content: full, published: '2026-12-10T04:00:00.000Z' },
  ]);
  const cfg = makeConfig(1); cfg.waybackFallback = false;
  const calls: string[] = [];
  const deps = {
    resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchFn: async (url: string) => {
      calls.push(url);
      if (url.endsWith('/robots.txt')) return new Response('');
      if (url === 'https://teaser-feed.example.test/articles/teaser-story') {
        return new Response(`<html><body><article><h1>Teaser story</h1><p>${'Fetched article body text. '.repeat(30)}</p></article></body></html>`,
          { headers: { 'content-type': 'text/html' } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  };
  const teaserId = await itemIdBySourceItemId(t.systemDb, 'feed-teaser-item');
  assert.equal(await runArticleText(t.systemDb, teaserId, cfg, deps), 'done');
  assert.ok(calls.includes('https://teaser-feed.example.test/articles/teaser-story'), 'the teaser article was fetched');
  const teaserRow = (await sql<{ output: { text: string; fetchReason?: string } }>`select output from enrichment
    where item_id=${teaserId} and kind='article_text' and status='done'`.execute(t.systemDb)).rows[0]!;
  assert.match(teaserRow.output.text, /Fetched article body text/);
  assert.equal(teaserRow.output.fetchReason, undefined);

  const beforeFull = calls.length;
  const fullId = await itemIdBySourceItemId(t.systemDb, 'feed-full-item');
  assert.equal(await runArticleText(t.systemDb, fullId, cfg, deps), 'done');
  assert.equal(calls.length, beforeFull, 'full-text feed content is not fetched');
  const fullRow = (await sql<{ output: { text: string } }>`select output from enrichment
    where item_id=${fullId} and kind='article_text' and status='done'`.execute(t.systemDb)).rows[0]!;
  assert.equal(fullRow.output.text, full);
});

test('a WordPress footer is stripped from feed content before use', { timeout: 10000 }, async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Feed footer', 'footer-reader');
  const feed = await addFeed(t.systemDb, ws.workspaceId, 'https://footer-feed.example.test/rss', { personal: true });
  const body = `${'Whole article paragraph words from the feed. '.repeat(35)}It ends normally.`;
  const content = `${body}\n\nThe post Example story appeared first on Example Site.`;
  await ingestSource(t.systemDb, feed, [
    { sourcePlatform: 'rss', sourceId: 'feed-footer-item', type: 'article', title: 'Footer story',
      url: 'https://footer-feed.example.test/articles/footer-story', content, published: '2026-12-10T05:00:00.000Z' },
  ]);
  const cfg = makeConfig(1); cfg.waybackFallback = false;
  const calls: string[] = [];
  const id = await itemIdBySourceItemId(t.systemDb, 'feed-footer-item');
  assert.equal(await runArticleText(t.systemDb, id, cfg, {
    resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchFn: async (url: string) => { calls.push(url); throw new Error(`unexpected fetch: ${url}`); },
  }), 'done');
  assert.deepEqual(calls, [], 'the full content with its footer stripped is still used as feed content');
  const row = (await sql<{ output: { text: string } }>`select output from enrichment
    where item_id=${id} and kind='article_text' and status='done'`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.output.text, body);
});

test('robots.txt refusal falls back to a feed teaser', { timeout: 10000 }, async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Feed teaser robots', 'teaser-robots-reader');
  const feed = await addFeed(t.systemDb, ws.workspaceId, 'https://teaser-robots.example.test/rss', { personal: true });
  const teaser = `${'Teaser paragraph words about the story. '.repeat(35)}Read full article Comments`;
  await ingestSource(t.systemDb, feed, [
    { sourcePlatform: 'rss', sourceId: 'feed-teaser-robots-item', type: 'article', title: 'Robots teaser story',
      url: 'https://teaser-robots.example.test/articles/teaser-story', content: teaser, published: '2026-12-10T06:00:00.000Z' },
  ]);
  const cfg = makeConfig(1); cfg.waybackFallback = false;
  const calls: string[] = [];
  const id = await itemIdBySourceItemId(t.systemDb, 'feed-teaser-robots-item');
  assert.equal(await runArticleText(t.systemDb, id, cfg, {
    resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchFn: async (url: string) => {
      calls.push(url);
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow: /articles/');
      throw new Error(`unexpected fetch: ${url}`);
    },
  }), 'done');
  assert.deepEqual(calls, ['https://teaser-robots.example.test/robots.txt']);
  const row = (await sql<{ output: { text: string; fetchReason: string } }>`select output from enrichment
    where item_id=${id} and kind='article_text' and status='done'`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.output.text, teaser.trim());
  assert.match(row.output.fetchReason, /robots\.txt/);
});

test('isTeaser does not call a whole article a teaser for an ellipsis in a quote or a phrase in the middle', () => {
  const body = 'A full paragraph of invented article text. '.repeat(30);
  for (const ending of [
    'He said, “wait…”', 'She told them "I am not sure..."', 'The quote ran on (…) and then stopped.',
    'Some people thread more carefully than others.', 'Nobody can say who might spread more rumours.',
  ]) assert.equal(isTeaser(`${body}${ending}`), false, ending);
  assert.equal(isTeaser(`Read the full story at the link below, they said.\n${body}It ends here.`), false, 'a mention in the middle is not an ending');
  assert.equal(isTeaser(`Readers can read more about it in the report.\n${body}It ends here.`), false);
  assert.equal(isTeaser(`${body}Read the full story at The Verge.\nRead the full story at The Verge.`), true, 'the last line still counts');
});

test('a WordPress footer with punctuation in the title is stripped, and a mention in the middle is kept', () => {
  const body = 'Invented feed article text. '.repeat(30).trim();
  for (const title of ['Python 3.12 released', 'Why is AI hard? A reply', 'Fast! Faster! Fastest!']) {
    assert.equal(stripWordPressFooter(`${body}\n\nThe post ${title} appeared first on Example Site.`), body, title);
  }
  assert.equal(stripWordPressFooter(`${body} […] The post Short story appeared first on Example.`), `${body} […]`, 'a footer on the same line');
  assert.equal(isTeaser(stripWordPressFooter(`${body} […] The post Short story appeared first on Example.`)), true, 'the excerpt marker underneath still counts');
  const mention = `The post on Reddit, which appeared first on Tuesday, drew replies.\n\n${body}\n\nMore of the real article follows here.`;
  assert.equal(stripWordPressFooter(mention), mention, 'real article text after a "The post" mention is never cut');
});

test('a teaser that was stored as the whole article is fetched on the next run', { timeout: 10000 }, async () => {
  const { inputHash } = await import('../src/enrich/hash.ts');
  const ws = await createWorkspaceUser(t.systemDb, 'Old teaser', 'old-teaser-reader');
  const feed = await addFeed(t.systemDb, ws.workspaceId, 'https://old-teaser.example.test/rss', { personal: true });
  const teaser = `${'Teaser paragraph words about the story. '.repeat(35)}Read full article Comments`;
  await ingestSource(t.systemDb, feed, [
    { sourcePlatform: 'rss', sourceId: 'old-teaser-item', type: 'article', title: 'Old teaser story',
      url: 'https://old-teaser.example.test/articles/story', content: teaser, published: '2026-12-10T07:00:00.000Z' },
  ]);
  const id = await itemIdBySourceItemId(t.systemDb, 'old-teaser-item');
  // What the previous release stored: the feed content as own content, under the own-content hash.
  await insertEnrichment(t.systemDb, { itemId: id, kind: 'article_text', inputHash: inputHash('v1', `own-content:old-teaser-item:${teaser}`),
    promptVersion: 'v1', model: 'readability', status: 'done', output: { text: teaser, title: 'Old teaser story', byline: null, excerpt: teaser.slice(0, 500) }, error: null });
  const cfg = makeConfig(1); cfg.waybackFallback = false;
  const calls: string[] = [];
  const deps = {
    resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchFn: async (url: string) => {
      calls.push(url);
      if (url.endsWith('/robots.txt')) return new Response('');
      return new Response(`<html><body><article><h1>Old teaser story</h1><p>${'Fetched whole article text. '.repeat(30)}</p></article></body></html>`,
        { headers: { 'content-type': 'text/html' } });
    },
  };
  assert.equal(await runArticleText(t.systemDb, id, cfg, deps), 'done');
  assert.ok(calls.includes('https://old-teaser.example.test/articles/story'), 'the old teaser item is fetched');
  const { getDoneEnrichment } = await import('../src/enrich/db.ts');
  assert.match((await getDoneEnrichment(t.systemDb, id, 'article_text'))!.output!.text as string, /Fetched whole article text/, 'the summary now reads the fetched article');
  const before = calls.length;
  assert.equal(await runArticleText(t.systemDb, id, cfg, deps), 'skipped');
  assert.equal(calls.length, before, 'and it is not fetched again');
});

test('a shared robots refusal uses the archive; redirect robots rules use production wiring', { timeout: 5000 }, async () => {
  const calls: string[] = [];
  const html = `<html><body><article><h1>Recovered</h1><p>${'Invented article text for the reader. '.repeat(30)}</p></article></body></html>`;
  const deps = { resolveFn: async () => [{ address: '8.8.8.8', family: 4 }], fetchFn: async (url: string) => {
    calls.push(url);
    if (url === 'https://robots-origin.example/robots.txt') return new Response('');
    if (url === 'https://robots-origin.example/story') return new Response(null, {status:302,headers:{location:'https://robots-target.example/secret'}});
    if (url === 'https://robots-target.example/robots.txt') return new Response('User-agent: *\nDisallow: /secret');
    if (url.startsWith('https://archive.org/')) return new Response(JSON.stringify({archived_snapshots:{closest:{available:true,url:'https://robots-snapshot.example/article',timestamp:'20260101000000'}}}));
    if (url === 'https://robots-snapshot.example/article') return new Response(html);
    throw new Error('unexpected fixture request');
  } };
  await ingestShared({ systemDb:t.systemDb, sourceId, sourcePlatform:'hacker-news', items:[{
    sourcePlatform:'hacker-news', sourceId:'robots-redirect', type:'article', title:'Story', url:'https://robots-origin.example/story',
    engagement:{points:1,comments:0,asOf:AS_OF},
  }] });
  const cfg=makeConfig(1); cfg.waybackFallback=true;
  assert.equal(await runArticleText(t.systemDb, await itemIdBySourceItemId(t.systemDb,'robots-redirect'), cfg, deps), 'done');
  assert.ok(calls.includes('https://robots-target.example/robots.txt'));
  assert.ok(!calls.includes('https://robots-target.example/secret'));
  assert.ok(calls.some(url => url.startsWith('https://archive.org/')));
});

test('personal robots refusals and blocked hosts never disclose URLs to the archive', { timeout: 10000 }, async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Archive privacy', 'reader');
  const feed = await addFeed(t.systemDb, ws.workspaceId, 'https://personal-feed.example/rss', {personal:true});
  const { noteHostRefusal } = await import('../src/enrich/host-limit.ts');
  noteHostRefusal('personal-block.example', '/a', 'access was denied', Date.now(), 'one');
  noteHostRefusal('personal-block.example', '/a', 'access was denied', Date.now(), 'one');
  noteHostRefusal('personal-block.example', '/b', 'access was denied', Date.now(), 'two');
  const cfg=makeConfig(1); cfg.waybackFallback=true;
  const calls: string[] = [];
  const deps = { resolveFn: async () => [{address:'8.8.8.8',family:4}], fetchFn: async (url:string) => {
    calls.push(url);
    if (url === 'https://personal-robots.example/robots.txt') return new Response('User-agent: *\nDisallow: /');
    throw new Error('personal URL must not leave its publisher');
  } };
  await ingestSource(t.systemDb, feed, [
    {sourcePlatform:'rss',sourceId:'personal-robots',type:'article',title:'Story',url:'https://personal-robots.example/story'},
    {sourcePlatform:'rss',sourceId:'personal-block',type:'article',title:'Story',url:'https://personal-block.example/story'},
  ]);
  assert.equal(await runArticleText(t.systemDb, await itemIdBySourceItemId(t.systemDb,'personal-robots'), cfg, deps), 'failed');
  assert.equal(await runArticleText(t.systemDb, await itemIdBySourceItemId(t.systemDb,'personal-block'), cfg, deps), 'failed');
  assert.deepEqual(calls, ['https://personal-robots.example/robots.txt']);
});

test('robots outages leave shared and personal snippets retryable until the real article is fetched', {timeout:10000}, async ctx => {
  const ws = await createWorkspaceUser(t.systemDb, 'Robots recovery', 'reader');
  const feed = await addFeed(t.systemDb, ws.workspaceId, 'https://outage-feed.example/rss', {personal:true});
  await ingestSource(t.systemDb, feed, [{sourcePlatform:'rss',sourceId:'outage-personal',type:'article',title:'Story',
    url:'https://outage-personal.example/story',content:'Personal feed snippet.'}]);
  await ingestShared({systemDb:t.systemDb,sourceId,sourcePlatform:'hacker-news',items:[{sourcePlatform:'hacker-news',sourceId:'outage-shared',
    type:'article',title:'Story',url:'https://outage-shared.example/story',content:'Shared feed snippet.',engagement:{points:1,comments:0,asOf:AS_OF}}]});
  let now = Date.now();
  ctx.mock.method(Date, 'now', () => now);
  let recovered = false;
  const calls:string[] = [];
  const html = `<html><body><article><h1>Recovered</h1><p>${'Real article content. '.repeat(50)}</p></article></body></html>`;
  const deps = {resolveFn:async()=>[{address:'8.8.8.8',family:4}],fetchFn:async(url:string)=>{
    calls.push(url);
    if (url.endsWith('/robots.txt')) return new Response('',{status:recovered ? 200 : 500});
    if (url.endsWith('/story')) return new Response(html,{headers:{'content-type':'text/html'}});
    if (url.startsWith('https://archive.org/')) return new Response(JSON.stringify({archived_snapshots:{closest:{
      available:true,url:'https://outage-snapshot.example/story',timestamp:'20260101000000'}}}));
    throw new Error('unexpected fixture request');
  }};
  const cfg=makeConfig(1); cfg.waybackFallback=true;
  const ids = await Promise.all(['outage-personal','outage-shared'].map(key=>itemIdBySourceItemId(t.systemDb,key)));
  for (const id of ids) {
    assert.equal(await runArticleText(t.systemDb,id,cfg,deps),'failed');
    const row=(await sql<{status:string;output:unknown}>`select status,output from enrichment where item_id=${id} and kind='article_text'`.execute(t.systemDb)).rows[0]!;
    assert.equal(row.status,'failed');
    assert.equal(row.output,null);
  }
  assert.equal(calls.filter(url=>url.startsWith('https://archive.org/')).length,0);
  recovered = true; now += 3_600_001;
  for (const id of ids) assert.equal(await runArticleText(t.systemDb,id,cfg,deps),'done');
  assert.equal(calls.filter(url=>url.endsWith('/story')).length,2);
  assert.equal(calls.filter(url=>url.startsWith('https://archive.org/')).length,0);
});

test('real transient article statuses store retryable failures and refetch when healthy with claims on', {timeout:15000}, async () => {
  const { configureJobConcurrency, isNegativeCacheableError } = await import('../src/enrich/claim.ts');
  const html = `<html><body><article><h1>Healthy</h1><p>${'Recovered article content. '.repeat(50)}</p></article></body></html>`;
  const expected = new Map([[408,'HTTP 408'],[425,'HTTP 425'],[429,'rate limited (429)'],[500,'server error (500)'],[503,'server error (503)']]);
  const cfg = makeConfig(1); cfg.waybackFallback = false;
  configureJobConcurrency(2);
  try {
    for (const [status, errorCode] of expected) {
      const key = `transient-${status}`;
      const url = `https://${key}.example/story`;
      await ingestShared({systemDb:t.systemDb,sourceId,sourcePlatform:'hacker-news',items:[{
        sourcePlatform:'hacker-news',sourceId:key,type:'article',title:'Story',url,engagement:{points:1,comments:0,asOf:AS_OF},
      }]});
      const id = await itemIdBySourceItemId(t.systemDb, key);
      let healthy = false;
      const calls: string[] = [];
      const deps = {resolveFn:async()=>[{address:'8.8.8.8',family:4}],fetchFn:async (target:string)=>{
        calls.push(target);
        if (target.endsWith('/robots.txt')) return new Response('');
        if (!healthy) return new Response('',{status,headers:{'retry-after':'0'}});
        return new Response(html,{headers:{'content-type':'text/html'}});
      }};
      assert.equal(await runArticleText(t.systemDb,id,cfg,deps),'failed');
      const row = (await sql<{status:string;error:string|null}>`select status,error from enrichment where item_id=${id} and kind='article_text'`.execute(t.systemDb)).rows[0]!;
      assert.equal(row.status,'failed',`status ${status}`);
      assert.equal(row.error,errorCode);
      assert.equal(isNegativeCacheableError(row.error),false);
      healthy = true;
      assert.equal(await runArticleText(t.systemDb,id,cfg,deps),'done',`retry ${status}`);
      assert.equal(calls.filter(target=>target.endsWith('/story')).length,2);
    }
  } finally { configureJobConcurrency(1); }
});

test('robots redirect loops allow the article and other robots redirect errors stay retryable', {timeout:10000}, async () => {
  const html = `<html><body><article><h1>Story</h1><p>${'Real article content. '.repeat(50)}</p></article></body></html>`;
  for (const kind of ['loop','missing','private']) {
    await ingestShared({systemDb:t.systemDb,sourceId,sourcePlatform:'hacker-news',items:[{sourcePlatform:'hacker-news',sourceId:`robots-${kind}-item`,
      type:'article',title:'Story',url:`https://robots-${kind}-item.example/story`,engagement:{points:1,comments:0,asOf:AS_OF}}]});
    const id=await itemIdBySourceItemId(t.systemDb,`robots-${kind}-item`);
    const deps={resolveFn:async()=>[{address:'8.8.8.8',family:4}],fetchFn:async(url:string)=>url.endsWith('/story')
      ? new Response(html,{headers:{'content-type':'text/html'}})
      : kind === 'loop' ? new Response(null,{status:302,headers:{location:'/robots.txt'}})
      : kind === 'missing' ? new Response(null,{status:302})
      : new Response(null,{status:302,headers:{location:'http://127.0.0.1/robots.txt'}})};
    assert.equal(await runArticleText(t.systemDb,id,makeConfig(1),deps),kind === 'loop' ? 'done' : 'failed');
    const row=(await sql<{status:string,error:string|null}>`select status,error from enrichment where item_id=${id} and kind='article_text'`.execute(t.systemDb)).rows[0]!;
    assert.notEqual(row.status,'unsupported');
  }
});

test('Hacker News items count as separate sources while one feed alone cannot block a host', {timeout:10000}, async () => {
  const { hostRefusal } = await import('../src/enrich/host-limit.ts');
  const cfg = makeConfig(1); cfg.waybackFallback = false;
  const hnHost = 'hn-blocking.example';
  for (const key of ['hn-blocking-one','hn-blocking-two','hn-blocking-three']) {
    await ingestShared({systemDb:t.systemDb,sourceId,sourcePlatform:'hacker-news',items:[{
      sourcePlatform:'hacker-news',sourceId:key,type:'article',title:'Story',url:`https://${hnHost}/${key}`,
      engagement:{points:1,comments:0,asOf:AS_OF},
    }]});
    await runArticleText(t.systemDb, await itemIdBySourceItemId(t.systemDb,key), cfg, {
      resolveFn:async()=>[{address:'8.8.8.8',family:4}],
      fetchFn:async url=>url.endsWith('/robots.txt') ? new Response('') : new Response('',{status:403}),
    });
  }
  assert.ok(hostRefusal(hnHost)?.backedOff);
  const ws = await createWorkspaceUser(t.systemDb,'Single feed refusal','reader');
  const feed = await addFeed(t.systemDb, ws.workspaceId, 'https://single-feed.example/rss', {personal:true});
  await ingestSource(t.systemDb, feed, ['one','two','three'].map(n=>({
    sourcePlatform:'rss',sourceId:`single-feed-${n}`,type:'article',title:'Story',url:`https://single-feed-host.example/${n}`,
  })));
  for (const key of ['single-feed-one','single-feed-two','single-feed-three']) {
    await runArticleText(t.systemDb, await itemIdBySourceItemId(t.systemDb,key), cfg, {
      resolveFn:async()=>[{address:'8.8.8.8',family:4}],
      fetchFn:async url=>url.endsWith('/robots.txt') ? new Response('') : new Response('',{status:403}),
    });
  }
  assert.equal(hostRefusal('single-feed-host.example'), null);
});

test('a paused article is retryable with shared-work claims enabled', { timeout: 10000 }, async () => {
  const { noteHostResponse } = await import('../src/enrich/host-limit.ts');
  const { configureJobConcurrency } = await import('../src/enrich/claim.ts');
  await ingestShared({systemDb:t.systemDb,sourceId,sourcePlatform:'hacker-news',items:[{
    sourcePlatform:'hacker-news',sourceId:'paused-article',type:'article',title:'Story',url:'https://paused-article.example/story',
    engagement:{points:1,comments:0,asOf:AS_OF},
  }]});
  const id=await itemIdBySourceItemId(t.systemDb,'paused-article');
  const html=`<html><body><article><h1>Recovered</h1><p>${'An invented readable article. '.repeat(30)}</p></article></body></html>`;
  let calls=0;
  const deps={resolveFn:async()=>[{address:'8.8.8.8',family:4}],fetchFn:async(url:string)=>{
    calls++;
    return url.endsWith('/robots.txt') ? new Response('') : new Response(html,{headers:{'content-type':'text/html'}});
  }};
  configureJobConcurrency(2);
  try {
    noteHostResponse('paused-article.example',429,'1');
    const start=Date.now();
    assert.equal(await runArticleText(t.systemDb,id,makeConfig(1),deps),'failed');
    assert.equal(calls,0);
    assert.ok(Date.now()-start<800);
    await new Promise<void>(resolve=>setTimeout(resolve,1050));
    assert.equal(await runArticleText(t.systemDb,id,makeConfig(1),deps),'done');
    assert.equal(calls,2);
  } finally { configureJobConcurrency(1); }
});

test('a blocked shared article without an archive stays retryable with claims enabled', {timeout:10000}, async () => {
  const { noteHostRefusal } = await import('../src/enrich/host-limit.ts');
  const { adoptStoredStatus, configureJobConcurrency } = await import('../src/enrich/claim.ts');
  const host = 'blocked-no-archive.example';
  noteHostRefusal(host, '/one', 'access was denied', Date.now(), 'one');
  noteHostRefusal(host, '/one', 'access was denied', Date.now(), 'one');
  noteHostRefusal(host, '/two', 'access was denied', Date.now(), 'two');
  await ingestShared({systemDb:t.systemDb,sourceId,sourcePlatform:'hacker-news',items:[{
    sourcePlatform:'hacker-news',sourceId:'blocked-no-archive',type:'article',title:'Story',url:`https://${host}/story`,
    engagement:{points:1,comments:0,asOf:AS_OF},
  }]});
  const id=await itemIdBySourceItemId(t.systemDb,'blocked-no-archive');
  const cfg=makeConfig(1); cfg.waybackFallback=true;
  const calls:string[]=[];
  configureJobConcurrency(2);
  try {
    assert.equal(await runArticleText(t.systemDb,id,cfg,{resolveFn:async()=>[{address:'8.8.8.8',family:4}],
      fetchFn:async url=>{calls.push(url);return new Response('{}');}}),'failed');
    assert.equal(calls.length,1);
    assert.ok(calls[0]!.startsWith('https://archive.org/'));
    const row=(await sql<EnrichmentRow>`select id,item_id,kind,input_hash,prompt_version,model,status,output,error,updated_at from enrichment
      where item_id=${id} and kind='article_text'`.execute(t.systemDb)).rows[0]!;
    assert.equal(row.status,'failed');
    assert.equal(row.error,'host temporarily blocked');
    assert.equal(adoptStoredStatus(row,{claims:true,negativeCache:true}),null);
  } finally { configureJobConcurrency(1); }
});

test('blocked article hosts use the archive and appear in feed health', { timeout: 5000 }, async () => {
  const { feedHealth } = await import('../src/server/ui/sources.ts');
  const calls: string[] = [];
  const fakeHtml = `<html><body><article><h1>Recovered</h1><p>${'An invented article with useful context. '.repeat(30)}</p></article></body></html>`;
  const deps = {
    resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchFn: async (url: string) => {
      calls.push(url);
      if (url.endsWith('/robots.txt')) return new Response('');
      if (url.startsWith('https://blocked-article.example/')) return new Response('', { status: 403 });
      if (url.startsWith('https://archive.org/')) return new Response(JSON.stringify({ archived_snapshots: { closest: {
        available: true, url: 'https://snapshot.example.test/article', timestamp: '20260101000000',
      } } }));
      if (url.startsWith('https://snapshot.example.test/')) return new Response(fakeHtml);
      throw new Error('unexpected fixture URL');
    },
  };
  const cfg = makeConfig(1); cfg.waybackFallback = true;
  for (const [index, key] of ['blocked-fallback-one', 'blocked-fallback-two', 'blocked-fallback-three', 'blocked-fallback-four'].entries()) {
    await ingestShared({ systemDb: t.systemDb, sourceId: index === 2 ? secondSourceId : sourceId, sourcePlatform: 'hacker-news', items: [{
      sourcePlatform: 'hacker-news', sourceId: key, type: 'article', title: 'Story',
      url: `https://blocked-article.example/${key}`, engagement: { points: 1, comments: 0, asOf: AS_OF },
    }] });
    const id = await itemIdBySourceItemId(t.systemDb, key);
    assert.equal(await runArticleText(t.systemDb, id, cfg, deps), 'done');
  }
  assert.equal(calls.filter(url => url.startsWith('https://blocked-article.example/') && !url.endsWith('/robots.txt')).length, 3);
  assert.equal(calls.filter(url => url.startsWith('https://archive.org/')).length, 4);
  assert.match(feedHealth({url:'https://blocked-article.example/feed',title:'Blocked',consecutiveErrors:0}, 'UTC').value, /may be blocking/);
});

test('the timeout that marks a shared article host blocked uses the archive', { timeout: 5000 }, async () => {
  const calls: string[] = [];
  const article = `<html><body><article><h1>Recovered</h1><p>${'An invented article with useful context. '.repeat(30)}</p></article></body></html>`;
  const deps = {
    resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchFn: async (url: string) => {
      calls.push(url);
      if (url.endsWith('/robots.txt')) return new Response('');
      if (url.startsWith('https://timeout-article.example/')) throw new DOMException('fixture timeout', 'TimeoutError');
      if (url.startsWith('https://archive.org/')) return new Response(JSON.stringify({ archived_snapshots: { closest: {
        available: true, url: 'https://timeout-snapshot.example.test/article', timestamp: '20260101000000',
      } } }));
      if (url.startsWith('https://timeout-snapshot.example.test/')) return new Response(article);
      throw new Error('unexpected fixture URL');
    },
  };
  const cfg = makeConfig(1); cfg.waybackFallback = true;
  for (const [index, key] of ['timeout-one', 'timeout-two', 'timeout-three'].entries()) {
    await ingestShared({ systemDb: t.systemDb, sourceId: index === 2 ? secondSourceId : sourceId, sourcePlatform: 'hacker-news', items: [{
      sourcePlatform: 'hacker-news', sourceId: key, type: 'article', title: 'Story',
      url: `https://timeout-article.example/${key}`, engagement: { points: 1, comments: 0, asOf: AS_OF },
    }] });
    const id = await itemIdBySourceItemId(t.systemDb, key);
    assert.equal(await runArticleText(t.systemDb, id, cfg, deps), index < 2 ? 'failed' : 'done');
  }
  assert.equal(calls.filter(url => url.startsWith('https://archive.org/')).length, 1);
});

test('a blocked redirect destination is backed off and shared articles use the archive', { timeout: 5000 }, async () => {
  const calls: string[] = [];
  const article = `<html><body><article><h1>Recovered</h1><p>${'An invented article with useful context. '.repeat(30)}</p></article></body></html>`;
  const deps = {
    resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchFn: async (url: string) => {
      calls.push(url);
      if (url.endsWith('/robots.txt')) return new Response('');
      if (url.startsWith('https://redirect-origin.example/')) return new Response(null, {
        status: 302, headers: { location: `https://redirect-blocked.example${new URL(url).pathname}` },
      });
      if (url.startsWith('https://redirect-blocked.example/')) return new Response('', { status: 403 });
      if (url.startsWith('https://archive.org/')) return new Response(JSON.stringify({ archived_snapshots: { closest: {
        available: true, url: 'https://redirect-snapshot.example.test/article', timestamp: '20260101000000',
      } } }));
      if (url.startsWith('https://redirect-snapshot.example.test/')) return new Response(article);
      throw new Error('unexpected fixture URL');
    },
  };
  const cfg = makeConfig(1); cfg.waybackFallback = true;
  for (const [index, key] of ['redirect-blocked-one', 'redirect-blocked-two', 'redirect-blocked-three', 'redirect-blocked-four'].entries()) {
    await ingestShared({ systemDb: t.systemDb, sourceId: index === 2 ? secondSourceId : sourceId, sourcePlatform: 'hacker-news', items: [{
      sourcePlatform: 'hacker-news', sourceId: key, type: 'article', title: 'Story',
      url: `https://redirect-origin.example/${key}`, engagement: { points: 1, comments: 0, asOf: AS_OF },
    }] });
    assert.equal(await runArticleText(t.systemDb, await itemIdBySourceItemId(t.systemDb, key), cfg, deps), 'done');
  }
  assert.equal(calls.filter(url => url.startsWith('https://redirect-blocked.example/') && !url.endsWith('/robots.txt')).length, 3);
  assert.equal(calls.filter(url => url.startsWith('https://archive.org/')).length, 4);
});

test('article_summary summarizes article text and records llm_usage', async () => {
  await ingestShared({
    systemDb: t.systemDb,
    sourceId,
    sourcePlatform: 'hacker-news',
    items: [
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'sum-story',
        type: 'article',
        title: 'T',
        url: 'https://example.com/t',
        engagement: { points: 1, comments: 0, asOf: AS_OF },
      },
    ],
  });
  const storyId = await itemIdBySourceItemId(t.systemDb, 'sum-story');
  await withSystem(t.systemDb, (db) =>
    insertEnrichment(db, {
      itemId: storyId,
      kind: 'article_text',
      inputHash: 'x',
      promptVersion: 'v1',
      model: 'readability',
      status: 'done',
      output: { text: 'The article body.' },
      error: null,
    }),
  );

  const { server, port } = await startMockLlm(JSON.stringify({ summary: 'A summary', key_points: ['p1', 'p2'] }));
  try {
    assert.equal(await runArticleSummary(t.systemDb, storyId, makeConfig(port)), 'done');

    const row = await withSystem(t.systemDb, async (db) => {
      const r = await sql<{ output: Record<string, unknown> | null; model: string }>`
        select output, model from enrichment
        where item_id = ${storyId} and kind = 'article_summary' and status = 'done'
      `.execute(db);
      return r.rows[0];
    });
    assert.ok(row);
    assert.equal(row!.model, 'test-model');
    assert.equal((row!.output as Record<string, unknown>).summary, 'A summary');

    const usage = await withSystem(t.systemDb, async (db) => {
      const r = await sql<{ n: string }>`
        select count(*)::text as n from llm_usage where feature = 'article_summary'
      `.execute(db);
      return Number(r.rows[0]!.n);
    });
    assert.ok(usage >= 1);
  } finally {
    await close(server);
  }
});

test('discussion_summary verifies quotes and drops invalid ones', async () => {
  await ingestShared({
    systemDb: t.systemDb,
    sourceId,
    sourcePlatform: 'hacker-news',
    items: [
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'disc-story',
        type: 'article',
        title: 'D',
        url: 'https://example.com/d',
        engagement: { points: 5, comments: 2, asOf: AS_OF },
      },
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'dc1',
        type: 'note',
        content: 'The first comment says nothing in particular about this specific topic.',
        url: 'https://news.ycombinator.com/item?id=1',
        thread: { root: 'disc-story', parent: 'disc-story' },
        engagement: { siblingRank: 1, asOf: AS_OF },
        actor: { name: 'bob' },
      },
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'dc2',
        type: 'note',
        content: 'The second comment disagrees.',
        url: 'https://news.ycombinator.com/item?id=2',
        thread: { root: 'disc-story', parent: 'disc-story' },
        engagement: { siblingRank: 2, asOf: AS_OF },
        actor: { name: 'carol' },
      },
    ],
  });
  const storyId = await itemIdBySourceItemId(t.systemDb, 'disc-story');

  const llmOutput = JSON.stringify({
    themes: ['theme1'],
    pushback: 'some pushback',
    corrections: 'a correction',
    quotes: [
      { author: 'bob', text: 'says nothing in particular about this specific topic', commentId: 'dc1' },
      { author: 'carol', text: 'NOT A REAL SUBSTRING', commentId: 'dc2' },
    ],
  });
  const { server, port } = await startMockLlm(llmOutput);
  try {
    assert.equal(await runDiscussionSummary(t.systemDb, storyId, makeConfig(port)), 'done');

    const row = await withSystem(t.systemDb, async (db) => {
      const r = await sql<{ output: Record<string, unknown> | null }>`
        select output from enrichment
        where item_id = ${storyId} and kind = 'discussion_summary' and status = 'done'
      `.execute(db);
      return r.rows[0];
    });
    assert.ok(row);
    const output = row!.output as {
      themes: string[];
      quotes: Array<{ author: string; text: string; commentId: string }>;
    };
    assert.deepEqual(output.themes, ['theme1']);
    assert.equal(output.quotes.length, 1);
    assert.equal(output.quotes[0]!.author, 'bob'); // corrected from the DB
    assert.equal(output.quotes[0]!.text, 'says nothing in particular about this specific topic');
  } finally {
    await close(server);
  }
});

test('discussion_summary retries an empty narrative for a thread with >=10 comments', async () => {
  const comments = Array.from({ length: 10 }, (_, i) => ({
    sourcePlatform: 'hacker-news',
    sourceId: `nr-c${i}`,
    type: 'note',
    content: `Comment number ${i} with a substantive point about the article.`,
    thread: { root: 'nr-story', parent: 'nr-story' },
    engagement: { siblingRank: i + 1, asOf: AS_OF },
    actor: { name: `user${i}` },
  }));
  await ingestShared({
    systemDb: t.systemDb,
    sourceId,
    sourcePlatform: 'hacker-news',
    items: [
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'nr-story',
        type: 'article',
        title: 'NR',
        url: 'https://example.com/nr',
        engagement: { points: 5, comments: 10, asOf: AS_OF },
      },
      ...comments,
    ],
  });
  const storyId = await itemIdBySourceItemId(t.systemDb, 'nr-story');

  // First call returns an empty narrative; the retry returns one.
  const { server, port } = await startMockLlmSequence([
    JSON.stringify({ narrative: '', themes: ['t'], pushback: '', corrections: '', quotes: [] }),
    JSON.stringify({ narrative: 'A real narrative on the second attempt.', themes: ['t'], pushback: '', corrections: '', quotes: [] }),
  ]);
  try {
    assert.equal(await runDiscussionSummary(t.systemDb, storyId, makeConfig(port)), 'done');
    const row = await withSystem(t.systemDb, async (db) => {
      const r = await sql<{ output: Record<string, unknown> | null }>`
        select output from enrichment
        where item_id = ${storyId} and kind = 'discussion_summary' and status = 'done'
      `.execute(db);
      return r.rows[0];
    });
    const output = row!.output as { narrative: string; attempts: number };
    assert.equal(output.attempts, 2);
    assert.match(output.narrative, /real narrative/);
  } finally {
    await close(server);
  }
});
