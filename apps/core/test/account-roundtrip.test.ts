import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, enrichFor } from './run-fixtures.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { setSetting } from '../src/edition/settings.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { exportAccount } from '../src/account/export.ts';
import { importAccountExport } from '../src/account/import.ts';
import { readZip } from '../src/archive/zip.ts';
import { MAX_IMPORT_ZIP_BYTES } from '../src/account/import.ts';
import { seedDemoDatabase, DEMO_DEFAULT_BASE_URL } from '../src/demo/seed.ts';

const ZIP_LIMITS = { maxZipBytes: MAX_IMPORT_ZIP_BYTES, maxEntries: 5000, maxEntryBytes: 32 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 };
const enrichConfig = enrichFor('http://127.0.0.1:1/v1');
const buildOpts = { waitMs: 0, linkSecret: 'roundtrip-secret', publicBaseUrl: 'https://example.test', enrichConfig };

async function exportZip(db: TestDb, workspaceId: string, userId: string): Promise<Buffer> {
  const archive = await exportAccount(db.systemDb, workspaceId, userId);
  const chunks: Buffer[] = [];
  for await (const chunk of archive.chunks) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function summary(db: TestDb, itemId: string, text: string): Promise<void> {
  await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, output)
    values (${itemId}, 'article_summary', 'h', 'v4', 'fixture', 'done',
      ${JSON.stringify({ summary: text, one_line: text, key_points: ['A point'] })}::jsonb)`.execute(db.systemDb);
}

test('a real built export with zero-story left-outs, odd item URLs, social and grouping round-trips into a fresh database', async () => {
  const origin = await setupTestDb();
  const target = await setupTestDb();
  try {
    const reader = await signedIn(origin, 'Roundtrip origin', { jobsEnabled: false });
    const feedA = await addFeed(origin.systemDb, reader.workspaceId, 'https://rt-a.example.test/feed', {
      folder: 'Science', folderOrder: 0, title: 'Feed A', personal: true,
    });
    const feedB = await addFeed(origin.systemDb, reader.workspaceId, 'https://rt-b.example.test/feed', {
      folder: 'Culture', folderOrder: 1, title: 'Feed B', personal: true,
    });
    const longText = 'Long summary words for the tight budget test '.repeat(20).trim();
    // Day A: an empty-URL unready story and a non-HTTP-URL story that cannot fit a 50-word budget.
    const unready = (await sql<{ id: string }>`insert into item(source_id, source_platform, source_item_id, type, url, title, published_at, owner_workspace_id)
      values (${feedA}, 'rss', 'unready', 'article', '', ${'Unready long title words '.repeat(20).trim()}, '2026-12-18T10:00:00Z', ${reader.workspaceId})
      returning id`.execute(origin.systemDb)).rows[0]!.id;
    const tooLong = (await sql<{ id: string }>`insert into item(source_id, source_platform, source_item_id, type, url, title, published_at, owner_workspace_id)
      values (${feedA}, 'rss', 'too-long', 'article', 'ftp://example.test/file', 'A story too long for the tight budget', '2026-12-18T11:00:00Z', ${reader.workspaceId})
      returning id`.execute(origin.systemDb)).rows[0]!.id;
    await summary(origin, tooLong, longText);

    // Day B: two sources covering the same link, plus a social digest, so grouping and social appear in the trace.
    const groupedA = (await sql<{ id: string }>`insert into item(source_id, source_platform, source_item_id, type, url, title, published_at, owner_workspace_id)
      values (${feedA}, 'rss', 'group-a', 'article', 'https://same-story.example.test/item', 'Same story from Feed A', '2026-12-17T10:00:00Z', ${reader.workspaceId})
      returning id`.execute(origin.systemDb)).rows[0]!.id;
    const groupedB = (await sql<{ id: string }>`insert into item(source_id, source_platform, source_item_id, type, url, title, published_at, owner_workspace_id)
      values (${feedB}, 'rss', 'group-b', 'article', 'https://same-story.example.test/item?utm_source=b', 'Same story from Feed B', '2026-12-17T11:00:00Z', ${reader.workspaceId})
      returning id`.execute(origin.systemDb)).rows[0]!.id;
    await summary(origin, groupedA, 'A useful summary for the same story from the first feed.');
    await summary(origin, groupedB, 'A useful summary for the same story from the second feed.');
    const digest = {
      version: 1, day: '2026-12-17', timezone: 'UTC', builtAt: '2026-12-17T23:00:00.000Z',
      settings: { enabled: { bluesky: true, mastodon: true, instagram: true }, feedWeights: {}, feedKindWeights: { following: 1, home: 1, list: 1, custom: 0.6, hashtag: 0.5 },
        matchThreshold: 0.6, matchBand: 0.1, clusterThreshold: 0.35, minClusterAuthors: 3, muteThreshold: 0.75, textMuteThreshold: 0.62,
        topicsMax: 3, summary: true, summaryWords: 120 },
      counts: { posts: 0, eligible: 0, matched: 0, clustered: 0, clusters: 0, topics: 0, judged: 0 },
      feeds: [], posts: {}, stories: [], clusters: [], topics: [], leads: [], summary: null, judged: [], judgeCache: {},
      usage: { calls: 0, inputTokens: 0, outputTokens: 0, byFeature: {} }, errors: [],
    };
    await sql`insert into social_digest(workspace_id, day, status, digest)
      values (${reader.workspaceId}, '2026-12-17', 'done', ${JSON.stringify(digest)}::jsonb)`.execute(origin.systemDb);

    await setSetting(origin.systemDb, reader.workspaceId, 'edition.word_budget', 50);
    const zero = await buildEditionForWorkspace(origin.systemDb, reader.workspaceId, '2026-12-18', buildOpts);
    assert.ok(zero?.editionId, 'zero-story edition built');
    const zeroRow = (await sql<{ trace: any }>`select trace from edition where id=${zero.editionId}`.execute(origin.systemDb)).rows[0]!.trace;
    const zeroStories = zeroRow.stories as Array<{ decision: string; leftOut: { reason: string; cut: number | null } | null }>;
    assert.ok(zeroStories.every(story => story.decision === 'omitted'));
    assert.ok(zeroStories.some(story => story.leftOut?.reason === 'not_ready' && story.leftOut.cut === null));
    assert.ok(zeroStories.some(story => story.leftOut?.reason === 'didnt_fit' && story.leftOut.cut === null));

    await setSetting(origin.systemDb, reader.workspaceId, 'edition.word_budget', 3000);
    const socialGrouped = await buildEditionForWorkspace(origin.systemDb, reader.workspaceId, '2026-12-17', buildOpts);
    assert.ok(socialGrouped?.editionId);
    const groupedTrace = (await sql<{ trace: any }>`select trace from edition where id=${socialGrouped.editionId}`.execute(origin.systemDb)).rows[0]!.trace;
    assert.ok(groupedTrace.social && typeof groupedTrace.social === 'object');
    assert.ok(groupedTrace.grouping && typeof groupedTrace.grouping === 'object');
    assert.ok((groupedTrace.stories as Array<{ group?: unknown }>).some(story => story.group));

    // A vote on an item whose URL is empty, and one on a normal item.
    await sql`insert into preference_event(workspace_id, user_id, kind, item_id)
      values (${reader.workspaceId}, ${reader.userId}, 'like_story', ${unready}),
        (${reader.workspaceId}, ${reader.userId}, 'like_story', ${groupedA})`.execute(origin.systemDb);

    const zip = await exportZip(origin, reader.workspaceId, reader.userId);
    const files = readZip(zip, ZIP_LIMITS);
    const dayA = JSON.parse(files.get('editions/daily-2026-12-18.json')!.toString('utf8'));
    assert.ok(dayA.trace.stories.some((s: { leftOut?: { cut?: unknown } }) => s.leftOut?.cut === null));
    const exportedVotes = JSON.parse(files.get('votes.json')!.toString('utf8')).votes as Array<{ item?: { url: string | null } | null }>;
    assert.ok(exportedVotes.some(vote => vote.item && vote.item.url === null));
    const captures = JSON.parse(files.get('captures.json')!.toString('utf8')).items as Array<{ url: string | null }>;
    assert.ok(captures.every(item => item.url === null || /^https?:\/\//.test(item.url)));

    const imported = await signedIn(target, 'Roundtrip target', { jobsEnabled: false });
    const result = await importAccountExport(target.systemDb, imported.workspaceId, imported.userId, zip, enrichConfig);
    assert.equal(result.restored.editions, 2);
    const targetEditions = (await sql<{ id: string; period: string; trace: any }>`
      select id, period, trace from edition where workspace_id=${imported.workspaceId} order by period`.execute(target.systemDb)).rows;
    assert.equal(targetEditions.length, 2);
    const importedZero = targetEditions.find(row => row.period === '2026-12-18')!;
    assert.ok(importedZero.trace.stories.some((s: { leftOut?: { cut?: unknown } }) => s.leftOut?.cut === null));
    for (const path of ['/editions', `/editions/${importedZero.id}`, `/editions/${importedZero.id}/left-out`]) {
      assert.equal((await imported.browser.request(path)).status, 200, path);
    }
    const importedCaptures = (await sql<{ url: string | null }>`select url from item
      where owner_workspace_id=${imported.workspaceId} and source_id in (select id from source where owner_workspace_id=${imported.workspaceId})`.execute(target.systemDb)).rows;
    assert.ok(importedCaptures.every(row => row.url === null || /^https?:\/\//.test(row.url)));

    // The full demo seed, with real builder editions, social signals, grouping and left-out reasons, also round-trips.
    const demoOrigin = await setupTestDb();
    const demoTarget = await setupTestDb();
    try {
      await seedDemoDatabase(demoOrigin.systemDb, {
        databaseName: demoOrigin.name,
        publicBaseUrl: DEMO_DEFAULT_BASE_URL,
        linkSecret: 'demo-roundtrip-secret',
      });
      const demoAccount = (await sql<{ user_id: string; workspace_id: string }>`
        select u.id as user_id, u.workspace_id from app_user u
        join login_identity l on l.user_id = u.id where l.normalized_email = 'reader@demo.example'
      `.execute(demoOrigin.systemDb)).rows[0]!;
      const demoZip = await exportZip(demoOrigin, demoAccount.workspace_id, demoAccount.user_id);
      const demoFiles = readZip(demoZip, ZIP_LIMITS);
      const editionFiles = [...demoFiles.keys()].filter(name => name.startsWith('editions/') && name.endsWith('.json'));
      assert.equal(editionFiles.length, 5);
      const demoImport = await signedIn(demoTarget, 'Demo import target', { jobsEnabled: false });
      const importedDemo = await importAccountExport(demoTarget.systemDb, demoImport.workspaceId, demoImport.userId, demoZip, enrichConfig);
      assert.equal(importedDemo.restored.editions, 5);
      assert.ok(importedDemo.restored.feeds > 0);
      assert.ok(importedDemo.restored.votes > 0);
    } finally {
      await teardownTestDb(demoOrigin);
      await teardownTestDb(demoTarget);
    }
  } finally {
    await teardownTestDb(origin);
    await teardownTestDb(target);
  }
});
