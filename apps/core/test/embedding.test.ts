import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { sql } from 'kysely';
import { itemIdBySourceItemId, setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { withSystem } from '../src/db/scope.ts';
import * as admin from '../src/admin.ts';
import { ingestShared } from '../src/ingest.ts';
import { insertEnrichment } from '../src/enrich/db.ts';
import {
  cosineSimilarity,
  ensureThemeEmbeddings,
  normalizeTheme,
  runStoryEmbedding,
  storyEmbeddingInput,
} from '../src/enrich/embedding.ts';
import type { EnrichConfig } from '../src/enrich/config.ts';

const AS_OF = '2026-12-10T00:00:00.000Z';

let t: TestDb;
let sourceId: string;

before(async () => {
  t = await setupTestDb();
  const source = await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:embed' }),
  );
  sourceId = source.id;
});
after(async () => {
  await teardownTestDb(t);
});

function makeConfig(port: number): EnrichConfig {
  return {
    articleSummary: { baseUrl: 'http://127.0.0.1:1', model: 'm' },
    discussionSummary: { baseUrl: 'http://127.0.0.1:1', model: 'm' },
    embedding: { baseUrl: `http://127.0.0.1:${port}`, model: 'test-embed' },
    discussionMaxChars: 40000,
    discussionMaxReplies: 2,
    discussionCommentTruncate: 600,
    articleSummaryMaxInput: 30000,
    embeddingBatchSize: 32,
    waybackFallback: false,
  };
}

/** A mock OpenAI-compatible /embeddings server that returns a deterministic
 * vector per input and counts how many times it was called. */
async function startMockEmbeddings(): Promise<{ server: Server; port: number; calls: () => number }> {
  let count = 0;
  const server = createServer((req, res) => {
    req.resume();
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      count += 1;
      let n = 1;
      try {
        const parsed = JSON.parse(body) as { input?: string | string[] };
        n = typeof parsed.input === 'string' ? 1 : (parsed.input?.length ?? 1);
      } catch {
        n = 1;
      }
      const data = Array.from({ length: n }, (_, i) => ({ embedding: [1 + i, 0, 0] }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data, usage: { total_tokens: n } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, port: addr.port, calls: () => count };
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('cosineSimilarity and normalizeTheme behave', () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-9);
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-9);
  assert.equal(cosineSimilarity([], [1]), 0);
  assert.equal(normalizeTheme('  Post-Quantum   Crypto '), 'post-quantum crypto');
});

test('storyEmbeddingInput joins title, one_line and summary', () => {
  assert.equal(storyEmbeddingInput('T', 'gist', 'summary'), 'T\ngist\nsummary');
  assert.equal(storyEmbeddingInput('T', '', ''), 'T');
});

test('runStoryEmbedding computes and stores a vector with llm_usage', async () => {
  await ingestShared({
    systemDb: t.systemDb,
    sourceId,
    sourcePlatform: 'hacker-news',
    items: [
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'emb-story',
        type: 'article',
        title: 'A story to embed',
        url: 'https://example.com/emb',
        engagement: { points: 1, comments: 0, asOf: AS_OF },
      },
    ],
  });
  const storyId = await itemIdBySourceItemId(t.systemDb, 'emb-story');
  await withSystem(t.systemDb, (db) =>
    insertEnrichment(db, {
      itemId: storyId,
      kind: 'article_summary',
      inputHash: 'h',
      promptVersion: 'v3',
      model: 'm',
      status: 'done',
      output: { summary: 'the summary', key_points: [], one_line: 'the gist' },
      error: null,
    }),
  );

  const { server, port } = await startMockEmbeddings();
  try {
    assert.equal(await runStoryEmbedding(t.systemDb, storyId, makeConfig(port)), 'done');
    const row = await withSystem(t.systemDb, async (db) => {
      const r = await sql<{ output: Record<string, unknown> | null; model: string }>`
        select output, model from enrichment
        where item_id = ${storyId} and kind = 'embedding' and status = 'done'
      `.execute(db);
      return r.rows[0];
    });
    assert.ok(row);
    assert.equal(row!.model, 'test-embed');
    const embedding = (row!.output as { embedding: number[] }).embedding;
    assert.deepEqual(embedding, [1, 0, 0]);
  } finally {
    await close(server);
  }
});

test('ensureThemeEmbeddings caches by normalized theme text', async () => {
  const { server, port, calls } = await startMockEmbeddings();
  try {
    const config = makeConfig(port);
    const item = await sql<{ id: string }>`insert into item (source_id,source_platform,source_item_id,type)
      values (${sourceId},'hacker-news','themes','article') returning id`.execute(t.systemDb);
    await insertEnrichment(t.systemDb, { itemId: item.rows[0]!.id, kind: 'discussion_summary',
      inputHash: 'themes', promptVersion: 'v3', model: 'mock', status: 'done', error: null,
      output: { themes: ['Post-Quantum Crypto', 'databases'] } });
    const first = await ensureThemeEmbeddings(t.systemDb, ['Post-Quantum Crypto', 'databases'], config);
    assert.equal(first.size, 2);
    assert.equal(calls(), 1); // one batch for both missing themes

    // Same themes again (different casing/whitespace) hit the cache, no new call.
    const second = await ensureThemeEmbeddings(t.systemDb, ['post-quantum  crypto', 'Databases'], config);
    assert.equal(second.size, 2);
    assert.equal(calls(), 1);

    const rows = await withSystem(t.systemDb, async (db) => {
      const r = await sql<{ theme_norm: string; model: string; embedding: number[] }>`
        select theme_norm, model, embedding from theme_embedding order by theme_norm
      `.execute(db);
      return r.rows;
    });
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((r) => r.embedding).sort((a, b) => a[0]! - b[0]!),
      [
        [1, 0, 0],
        [2, 0, 0],
      ],
    );
    assert.ok(rows.every((r) => r.model === 'test-embed'));
  } finally {
    await close(server);
  }
});
