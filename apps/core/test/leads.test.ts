import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import {
  createWorkspaceUser,
  itemIdBySourceItemId,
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
  linkSecret: 'leads-test-secret',
  publicBaseUrl: 'http://127.0.0.1:47801',
  enrichConfig,
};

let t: TestDb;
let sourceId: string;
let a: Fixture;
let ids: Record<string, string>;

interface StorySpec {
  sourceId: string;
  rank: number;
  points: number;
  vec: number[];
}

async function seedStories(specs: StorySpec[]): Promise<Record<string, string>> {
  const items = specs.map((s) => ({
    sourcePlatform: 'hacker-news',
    sourceId: s.sourceId,
    type: 'article',
    title: `Story ${s.sourceId}`,
    url: `https://example.com/${s.sourceId}`,
    engagement: { points: s.points, comments: 0, asOf: AS_OF },
  }));
  await ingestShared({
    systemDb: t.systemDb,
    sourceId,
    sourcePlatform: 'hacker-news',
    items,
    listings: [{ key: `hn:front:${DAY}`, entries: specs.map((s) => ({ sourceId: s.sourceId, rank: s.rank })) }],
  });

  const map: Record<string, string> = {};
  for (const spec of specs) {
    const itemId = await itemIdBySourceItemId(t.systemDb, spec.sourceId);
    map[spec.sourceId] = itemId;
    await withSystem(t.systemDb, (db) =>
      insertEnrichment(db, {
        itemId,
        kind: 'article_text',
        inputHash: `t-${spec.sourceId}`,
        promptVersion: 'v1',
        model: 'readability',
        status: 'done',
        output: { text: 'body' },
        error: null,
      }),
    );
    await withSystem(t.systemDb, (db) =>
      insertEnrichment(db, {
        itemId,
        kind: 'article_summary',
        inputHash: `s-${spec.sourceId}`,
        promptVersion: 'v3',
        model: 'qwen36-35b',
        status: 'done',
        output: { summary: `Summary of ${spec.sourceId}`, key_points: [], one_line: `Gist of ${spec.sourceId}` },
        error: null,
      }),
    );
    await withSystem(t.systemDb, (db) =>
      insertEnrichment(db, {
        itemId,
        kind: 'embedding',
        inputHash: `e-${spec.sourceId}`,
        promptVersion: 'v1',
        model: 'test-embed',
        status: 'done',
        output: { embedding: spec.vec },
        error: null,
      }),
    );
  }
  return map;
}

async function leadSourceItemId(): Promise<string | null> {
  return withSystem(t.systemDb, async (db) => {
    const r = await sql<{ trace: Record<string, unknown> | null }>`
      select trace from edition where workspace_id = ${a.workspaceId} and kind = 'daily' and period = ${DAY}
    `.execute(db);
    const stories = (r.rows[0]!.trace as { stories: Array<{ sourceItemId: string; decision: string }> }).stories;
    return stories.find((s) => s.decision === 'lead')?.sourceItemId ?? null;
  });
}

before(async () => {
  t = await setupTestDb();
  a = await createWorkspaceUser(t.systemDb, 'Leads Alpha', 'alice');
  const source = await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: SOURCE_KEY }),
  );
  sourceId = source.id;
  await withSystem(t.systemDb, (db) => admin.subscribe(db, a.slug, SOURCE_KEY));

  // Single lead, so the "which story leads" question is sharp.
  await withSystem(t.systemDb, (db) =>
    sql`
      insert into workspace_setting (workspace_id, key, value) values
        (${a.workspaceId}, 'edition.max_leads', '1'::jsonb),
        (${a.workspaceId}, 'edition.min_leads', '1'::jsonb)
    `.execute(db),
  );

  // Ten stories so a perfect match stands far enough above the day's noise to
  // move a mid-pack story into the lead (the z-score of a lone outlier grows
  // with the sample size).
  const stories: StorySpec[] = Array.from({ length: 10 }, (_, i) => ({
    sourceId: `story-${String.fromCharCode(97 + i)}`,
    rank: i + 1,
    points: 50,
    vec: Array.from({ length: 10 }, (_, j) => (j === i ? 1 : 0)),
  }));
  ids = await seedStories(stories);
});

after(async () => {
  await teardownTestDb(t);
});

test('without feedback the top-engagement story leads', async () => {
  await withSystem(t.systemDb, (db) => buildEditionForWorkspace(db, a.workspaceId, DAY, buildOpts));
  assert.equal(await leadSourceItemId(), 'story-a');
});

test('feedback (a liked story) changes which story leads', async () => {
  // The reader liked story-b; its vector then matches story-b itself, lifting
  // it above the higher-engagement story-a.
  await withSystem(t.systemDb, (db) =>
    sql`
      insert into preference_event (workspace_id, user_id, kind, item_id)
      values (${a.workspaceId}, ${a.userId}, 'like_story', ${ids['story-b']})
    `.execute(db),
  );
  await withSystem(t.systemDb, (db) => buildEditionForWorkspace(db, a.workspaceId, DAY, buildOpts));
  assert.equal(await leadSourceItemId(), 'story-b');
});
