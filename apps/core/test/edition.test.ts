import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import type { Hono } from 'hono';
import {
  createWorkspaceUser,
  itemIdBySourceItemId,
  makeToken,
  setupTestDb,
  teardownTestDb,
  type Fixture,
  type TestDb,
} from './helpers.ts';
import { withSystem } from '../src/db/scope.ts';
import * as admin from '../src/admin.ts';
import { ingestShared } from '../src/ingest.ts';
import { insertEnrichment } from '../src/enrich/db.ts';
import { buildEditionForWorkspace, type BuildEditionOptions } from '../src/edition/build.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { verifyLinkToken } from '../src/links.ts';
import type { EnrichConfig } from '../src/enrich/config.ts';

const SOURCE_KEY = 'hn:front';
const DAY = '2026-12-09';
const AS_OF = '2026-12-10T00:00:00.000Z';

const enrichConfig: EnrichConfig = {
  articleSummary: { baseUrl: 'http://127.0.0.1:1', model: 'qwen36-35b' },
  discussionSummary: { baseUrl: 'http://127.0.0.1:1', model: 'qwen36-35b' },
  embedding: { baseUrl: 'http://127.0.0.1:1', model: 'test-embed' },
  discussionMaxChars: 40000,
  discussionMaxReplies: 2,
  discussionCommentTruncate: 600,
  articleSummaryMaxInput: 30000,
  embeddingBatchSize: 32,
  waybackFallback: false,
};

const buildOpts: BuildEditionOptions = {
  waitMs: 0,
  linkSecret: 'edition-test-secret',
  publicBaseUrl: 'http://127.0.0.1:47801',
  enrichConfig,
};

let t: TestDb;
let app: Hono;
let sourceId: string;
let a: Fixture;
let b: Fixture;
let aFeedToken: string;
let bFeedToken: string;

before(async () => {
  t = await setupTestDb();
  app = createApp({
    config: { ...readConfig(), db: t.config, linkSecret: 'edition-test-secret' },
    appDb: t.appDb,
    systemDb: t.systemDb,
  });

  a = await createWorkspaceUser(t.systemDb, 'Alpha Feed', 'alice');
  b = await createWorkspaceUser(t.systemDb, 'Bravo Feed', 'bob');
  const source = await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: SOURCE_KEY }),
  );
  sourceId = source.id;
  await withSystem(t.systemDb, (db) => admin.subscribe(db, a.slug, SOURCE_KEY));

  aFeedToken = (
    await makeToken(t.systemDb, { workspaceSlug: a.slug, userHandle: a.handle, name: 'a-feed', scopes: ['feed'] })
  ).token;
  bFeedToken = (
    await makeToken(t.systemDb, { workspaceSlug: b.slug, userHandle: b.handle, name: 'b-feed', scopes: ['feed'] })
  ).token;

  await ingestShared({
    systemDb: t.systemDb,
    sourceId,
    sourcePlatform: 'hacker-news',
    items: [
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'ed-story',
        type: 'article',
        title: 'An editable story',
        url: 'https://example.com/ed-story',
        engagement: { points: 10, comments: 1, asOf: AS_OF },
      },
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'ed-c1',
        type: 'note',
        content: 'A comment on the story.',
        thread: { root: 'ed-story', parent: 'ed-story' },
        engagement: { siblingRank: 1, asOf: AS_OF },
        actor: { name: 'bob' },
      },
    ],
    listings: [{ key: `hn:front:${DAY}`, entries: [{ sourceId: 'ed-story', rank: 1 }] }],
  });

  const storyId = await itemIdBySourceItemId(t.systemDb, 'ed-story');
  await withSystem(t.systemDb, (db) =>
    insertEnrichment(db, {
      itemId: storyId,
      kind: 'article_text',
      inputHash: 'h1',
      promptVersion: 'v1',
      model: 'readability',
      status: 'done',
      output: { text: 'body', title: 't', byline: null, excerpt: null },
      error: null,
    }),
  );
  await withSystem(t.systemDb, (db) =>
    insertEnrichment(db, {
      itemId: storyId,
      kind: 'article_summary',
      inputHash: 'h2',
      promptVersion: 'v3',
      model: 'qwen36-35b',
      status: 'done',
      output: { summary: 'A concise summary.', key_points: ['one', 'two'], one_line: 'The gist in one line.' },
      error: null,
    }),
  );
  await withSystem(t.systemDb, (db) =>
    insertEnrichment(db, {
      itemId: storyId,
      kind: 'discussion_summary',
      inputHash: 'h3',
      promptVersion: 'v3',
      model: 'qwen36-35b',
      status: 'done',
      output: {
        narrative: 'Commenters largely agreed.',
        themes: ['theme one'],
        pushback: 'none',
        corrections: 'none',
        quotes: [{ author: 'bob', text: 'A comment on the story', commentId: 'ed-c1' }],
      },
      error: null,
    }),
  );
  await withSystem(t.systemDb, (db) =>
    insertEnrichment(db, {
      itemId: storyId,
      kind: 'embedding',
      inputHash: 'h4',
      promptVersion: 'v1',
      model: 'test-embed',
      status: 'done',
      output: { embedding: [1, 0, 0] },
      error: null,
    }),
  );
  // Pre-seed the theme embedding so the build does not call the model.
  await withSystem(t.systemDb, (db) =>
    sql`
      insert into theme_embedding (theme_text, theme_norm, model, input_hash, embedding)
      values ('theme one', 'theme one', 'test-embed', 'h5', '{1,0,0}'::real[])
    `.execute(db),
  );
});

after(async () => {
  await teardownTestDb(t);
});

test('buildEditionForWorkspace renders HTML, scores and records a trace', async () => {
  const result = await withSystem(t.systemDb, (db) => buildEditionForWorkspace(db, a.workspaceId, DAY, buildOpts));
  assert.ok(result);
  assert.equal(result!.storyCount, 1);
  assert.ok(result!.models.includes('qwen36-35b'));

  const edition = await withSystem(t.systemDb, async (db) => {
    const r = await sql<{ html: string | null; trace: Record<string, unknown> | null }>`
      select html, trace from edition
      where workspace_id = ${a.workspaceId} and kind = 'daily' and period = ${DAY}
    `.execute(db);
    return r.rows[0];
  });
  assert.ok(edition);
  assert.match(edition!.html!, /A concise summary/);
  assert.match(edition!.html!, /Commenters largely agreed/);
  assert.match(edition!.html!, /1 story · about 1 minute/);

  const trace = edition!.trace as {
    weights: Record<string, number>;
    stories: Array<{ sourceItemId: string; score: number; decision: string; reasons: string[] }>;
  };
  assert.ok(trace.weights);
  assert.equal(trace.stories.length, 1);
  assert.equal(trace.stories[0]!.sourceItemId, 'ed-story');
  assert.equal(typeof trace.stories[0]!.score, 'number');
  assert.equal(trace.stories[0]!.decision, 'lead');
  assert.ok(trace.stories[0]!.reasons.length > 0);
});

test('a feed token returns its workspace editions (atom)', async () => {
  const res = await app.request(`/feeds/${aFeedToken}/editions.atom`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /atom\+xml/);
  const body = await res.text();
  assert.match(body, /A concise summary/);
});

test('a feed token cannot read another workspace editions', async () => {
  const res = await app.request(`/feeds/${bFeedToken}/editions.atom`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.equal(body.includes('<entry>'), false);

  const json = await app.request(`/feeds/${bFeedToken}/editions.json`);
  assert.equal(json.status, 200);
  const parsed = (await json.json()) as { items: unknown[] };
  assert.equal(parsed.items.length, 0);
});

test('a token without the feed scope is rejected', async () => {
  const ingestToken = (
    await makeToken(t.systemDb, { workspaceSlug: a.slug, userHandle: a.handle, name: 'not-feed', scopes: ['ingest'] })
  ).token;
  const res = await app.request(`/feeds/${ingestToken}/editions.json`);
  assert.equal(res.status, 403);
});

test('the built edition embeds verifiable feedback links', async () => {
  const edition = await withSystem(t.systemDb, async (db) => {
    const r = await sql<{ html: string | null }>`
      select html from edition
      where workspace_id = ${a.workspaceId} and kind = 'daily' and period = ${DAY}
    `.execute(db);
    return r.rows[0];
  });
  const match = edition!.html!.match(/\/f\/([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)/);
  assert.ok(match, 'expected a feedback link in the edition HTML');
  const payload = verifyLinkToken(buildOpts.linkSecret, match![1]!);
  assert.ok(payload);
  assert.equal(payload!.workspace, a.workspaceId);
  assert.equal(payload!.action, 'like_story');
  assert.equal(payload!.edition, DAY);
});
