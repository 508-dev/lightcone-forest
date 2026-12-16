import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import {
  addEnrichment,
  createWorkspaceUser,
  itemIdBySourceItemId,
  setupTestDb,
  teardownTestDb,
  type TestDb,
} from './helpers.ts';
import { withSystem, withUserScope } from '../src/db/scope.ts';
import * as admin from '../src/admin.ts';
import { ingestPersonal, ingestShared } from '../src/ingest.ts';

let t: TestDb;

before(async () => {
  t = await setupTestDb();
});
after(async () => {
  await teardownTestDb(t);
});

function personalItem(sourceId: string, overrides: Record<string, unknown> = {}) {
  return {
    sourcePlatform: 'reddit',
    sourceId,
    type: 'note',
    content: 'secret personal content',
    title:'Synthetic private post',
    url:`https://www.reddit.com/r/FixtureGarden/comments/${sourceId.slice(3)}/`,
    capture:{kind:'post',subreddit:'FixtureGarden',capturedAt:'2026-12-10T00:00:00.000Z'},
    engagement:{score:1,comments:0},
    ...overrides,
  };
}

function sharedItem(sourceId: string, overrides: Record<string, unknown> = {}) {
  return {
    sourcePlatform: 'hacker-news',
    sourceId,
    type: 'article',
    title: 'A story',
    url: 'https://example.com/story',
    engagement: { points: 10, comments: 2, asOf: '2026-12-10T00:00:00.000Z' },
    ...overrides,
  };
}

test('user B cannot read A personal items or their enrichments', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Alpha Read', 'alice');
  const b = await createWorkspaceUser(t.systemDb, 'Bravo Read', 'bob');

  const outcome = await ingestPersonal({
    appDb: t.appDb,
    userId: a.userId,
    workspaceId: a.workspaceId,
    items: [personalItem('t3_personala')],
  });
  assert.equal(outcome.accepted, 1);

  const itemId = await itemIdBySourceItemId(t.systemDb, 't3_personala');
  await addEnrichment(t.systemDb, itemId);

  // A can see the item and its enrichment.
  const aItems = await withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
    const r = await sql<{ id: string }>`select id from item`.execute(db);
    return r.rows;
  });
  assert.equal(aItems.length, 1);

  const aEnrich = await withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
    const r = await sql<{ id: string }>`select id from enrichment`.execute(db);
    return r.rows;
  });
  assert.equal(aEnrich.length, 1);

  // B's hand-written query through B's scoped handle sees neither.
  const bItems = await withUserScope(t.appDb, b.userId, b.workspaceId, async (db) => {
    const r = await sql<{ id: string }>`select id from item`.execute(db);
    return r.rows;
  });
  assert.equal(bItems.length, 0);

  const bEnrich = await withUserScope(t.appDb, b.userId, b.workspaceId, async (db) => {
    const r = await sql<{ id: string }>`select id from enrichment`.execute(db);
    return r.rows;
  });
  assert.equal(bEnrich.length, 0);
});

test('shared items are visible only to subscribed workspaces', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Alpha Shared', 'alice');
  const b = await createWorkspaceUser(t.systemDb, 'Bravo Shared', 'bob');

  const source = await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:front' }),
  );
  await withSystem(t.systemDb, (db) => admin.subscribe(db, a.slug, 'hn:front'));

  const outcome = await ingestShared({
    systemDb: t.systemDb,
    sourceId: source.id,
    sourcePlatform: 'hacker-news',
    items: [
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'shared-story-1',
        type: 'article',
        title: 'A shared story',
        url: 'https://example.com/story',
        engagement: { points: 10, comments: 2, asOf: '2026-12-10T00:00:00.000Z' },
      },
    ],
  });
  assert.equal(outcome.accepted, 1);

  const aItems = await withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
    const r = await sql<{ id: string }>`select id from item`.execute(db);
    return r.rows;
  });
  assert.equal(aItems.length, 1);

  const bItems = await withUserScope(t.appDb, b.userId, b.workspaceId, async (db) => {
    const r = await sql<{ id: string }>`select id from item`.execute(db);
    return r.rows;
  });
  assert.equal(bItems.length, 0);
});

test('an insert into another workspace source fails', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Alpha Owner', 'alice');
  const b = await createWorkspaceUser(t.systemDb, 'Bravo Owner', 'bob');

  await ingestPersonal({
    appDb: t.appDb,
    userId: a.userId,
    workspaceId: a.workspaceId,
    items: [personalItem('t3_ownedbya')],
  });

  // Find A's personal capture source.
  const aSourceId = await withSystem(t.systemDb, async (db) => {
    const r = await sql<{ id: string }>`
      select id from source where scope = 'personal' and owner_workspace_id = ${a.workspaceId}
    `.execute(db);
    return r.rows[0]!.id;
  });

  await assert.rejects(
    withUserScope(t.appDb, b.userId, b.workspaceId, async (db) => {
      await sql`
        insert into item (source_id, source_platform, source_item_id, type, owner_workspace_id)
        values (${aSourceId}, 'reddit', 't3_trespass', 'note', ${a.workspaceId})
      `.execute(db);
    }),
    /row-level security|violates/,
  );
});

test('lf_app cannot insert an item into a shared source', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Alpha SharedInsert', 'alice');
  const source = await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:shared-insert' }),
  );

  // With owner_workspace_id set to its own workspace, the invariant trigger
  // (which runs before RLS, for every role) rejects the row.
  await assert.rejects(
    withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
      await sql`
        insert into item (source_id, source_platform, source_item_id, type, owner_workspace_id)
        values (${source.id}, 'hacker-news', 'poisoned', 'article', ${a.workspaceId})
      `.execute(db);
    }),
    /shared source must have null owner_workspace_id/,
  );

  // Even with a NULL owner (which the trigger allows), the item_insert policy
  // still forbids lf_app from writing into a shared source.
  await assert.rejects(
    withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
      await sql`
        insert into item (source_id, source_platform, source_item_id, type, owner_workspace_id)
        values (${source.id}, 'hacker-news', 'poisoned-null', 'article', null)
      `.execute(db);
    }),
    /row-level security|violates/,
  );
});

test('lf_app cannot move or update an item it does not own', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Alpha Update', 'alice');
  const b = await createWorkspaceUser(t.systemDb, 'Bravo Update', 'bob');

  await ingestPersonal({
    appDb: t.appDb,
    userId: a.userId,
    workspaceId: a.workspaceId,
    items: [personalItem('t3_a_item')],
  });
  await ingestPersonal({
    appDb: t.appDb,
    userId: b.userId,
    workspaceId: b.workspaceId,
    items: [personalItem('t3_b_item')],
  });

  // A cannot update B's item (RLS USING filters it out): 0 rows returned.
  const cross = await withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
    const r = await sql<{ id: string }>`
      update item set engagement = ${JSON.stringify({ marker: true })}
      where source_item_id = 't3_b_item' returning id
    `.execute(db);
    return r.rows;
  });
  assert.equal(cross.length, 0);

  // A cannot change its own item's source_id (column privilege).
  const aSource = await withSystem(t.systemDb, (db) =>
    admin.getOrCreateCaptureSource(db, a.workspaceId, 'reddit'),
  );
  await assert.rejects(
    withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
      await sql`update item set source_id = ${aSource} where source_item_id = 't3_a_item'`.execute(db);
    }),
    /permission denied/,
  );

  // A cannot change its own item's owner_workspace_id (column privilege).
  await assert.rejects(
    withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
      await sql`update item set owner_workspace_id = ${b.workspaceId} where source_item_id = 't3_a_item'`.execute(db);
    }),
    /permission denied/,
  );
});

test('item owner invariant rejects inconsistent rows even as lf_system', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Alpha Invariant', 'alice');
  const b = await createWorkspaceUser(t.systemDb, 'Bravo Invariant', 'bob');
  const shared = await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:invariant' }),
  );

  await assert.rejects(
    withSystem(t.systemDb, (db) => sql`
      insert into item (source_id, source_platform, source_item_id, type, owner_workspace_id)
      values (${shared.id}, 'hacker-news', 'inv-shared-bad', 'article', ${a.workspaceId})
    `.execute(db)),
    /shared source must have null owner_workspace_id/,
  );

  const aPersonal = await withSystem(t.systemDb, (db) =>
    admin.getOrCreateCaptureSource(db, a.workspaceId, 'reddit'),
  );
  await assert.rejects(
    withSystem(t.systemDb, (db) => sql`
      insert into item (source_id, source_platform, source_item_id, type, owner_workspace_id)
      values (${aPersonal}, 'reddit', 'inv-personal-bad', 'note', ${b.workspaceId})
    `.execute(db)),
    /personal source must be owned/,
  );
});

test('listing entry item must belong to the listing source (db level)', async () => {
  const src1 = await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:src1' }),
  );
  const src2 = await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:src2' }),
  );

  await ingestShared({
    systemDb: t.systemDb,
    sourceId: src1.id,
    sourcePlatform: 'hacker-news',
    items: [sharedItem('item-1')],
  });
  await ingestShared({
    systemDb: t.systemDb,
    sourceId: src2.id,
    sourcePlatform: 'hacker-news',
    items: [sharedItem('item-2')],
  });

  const item2 = await itemIdBySourceItemId(t.systemDb, 'item-2');

  await assert.rejects(
    withSystem(t.systemDb, async (db) => {
      const listing = await sql<{ id: string }>`
        insert into listing (source_id, key) values (${src1.id}, 'hn:src1:list') returning id
      `.execute(db);
      await sql`
        insert into listing_entry (listing_id, item_id, rank) values (${listing.rows[0]!.id}, ${item2}, 0)
      `.execute(db);
    }),
    /must belong to the listing source/,
  );
});
