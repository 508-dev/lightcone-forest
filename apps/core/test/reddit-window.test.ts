// The Reddit edition window: first capture time, re-captures, and comments never being stories.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { ingestPersonal } from '../src/ingest.ts';
import { loadWindowItems } from '../src/edition/window.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const at = '2026-12-10T00:00:00.000Z';
const post = (id: string, score = 1) => ({ sourcePlatform: 'reddit', sourceId: `t3_${id}`, type: 'note', title: `Invented ${id}`,
  url: `https://www.reddit.com/r/FixtureGarden/comments/${id}/`, published: '2026-12-01T00:00:00.000Z', engagement: { score, comments: 1 },
  capture: { kind: 'post', subreddit: 'FixtureGarden', capturedAt: at } });
const comment = (id: string, root: string) => ({ sourcePlatform: 'reddit', sourceId: `t1_${id}`, type: 'note', content: 'An invented comment.',
  thread: { root: `t3_${root}`, parent: `t3_${root}` }, engagement: { score: 1 }, capture: { kind: 'comment', subreddit: 'FixtureGarden', capturedAt: at } });

test('the window uses first capture time, not publication or the latest re-capture, and never holds comments', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Reddit window', 'a');
  const ingest = (items: unknown[]) => ingestPersonal({ appDb: t.appDb, ...a, items });
  assert.equal((await ingest([post('early'), comment('c1', 'early'), comment('c2', 'early')])).accepted, 3);
  // First captured two days ago (in the workspace time zone used below).
  await sql`update item set created_at = now() - interval '2 days' where source_item_id in ('t3_early','t1_c1','t1_c2')`.execute(t.systemDb);
  const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
  // A re-capture today refreshes the snapshot but keeps the first-capture day.
  assert.equal((await ingest([post('early', 99)])).updated, 1);
  const twoDaysAgo = await loadWindowItems(t.systemDb, a.workspaceId, day(2), 'UTC');
  assert.deepEqual(twoDaysAgo.map(item => item.source_item_id), ['t3_early']);
  assert.equal(twoDaysAgo[0]!.points, 99);
  assert.equal((await loadWindowItems(t.systemDb, a.workspaceId, day(0), 'UTC')).length, 0);
  assert.equal((await loadWindowItems(t.systemDb, a.workspaceId, '2026-12-01', 'UTC')).length, 0, 'publication time is ignored');
  // Comments captured today for a post first seen today never become stories.
  await ingest([post('today'), comment('c3', 'today')]);
  const today = await loadWindowItems(t.systemDb, a.workspaceId, day(0), 'UTC');
  assert.deepEqual(today.map(item => item.source_item_id), ['t3_today']);
});
