import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import type { Hono } from 'hono';
import {
  createWorkspaceUser,
  makeToken,
  setupTestDb,
  teardownTestDb,
  type TestDb,
} from './helpers.ts';
import { withSystem } from '../src/db/scope.ts';
import * as admin from '../src/admin.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';

let t: TestDb;
let app: Hono;
let personalToken: string;
let serviceToken: string;
let feedToken: string;
const SOURCE_KEY = 'hn:front';

before(async () => {
  t = await setupTestDb();
  app = createApp({
    config: { ...readConfig(), db: t.config },
    appDb: t.appDb,
    systemDb: t.systemDb,
  });

  const ws = await createWorkspaceUser(t.systemDb, 'Alpha', 'alice');

  personalToken = (
    await makeToken(t.systemDb, {
      workspaceSlug: ws.slug,
      userHandle: ws.handle,
      name: 'personal',
      scopes: ['ingest'],
    })
  ).token;

  feedToken = (
    await makeToken(t.systemDb, {
      workspaceSlug: ws.slug,
      userHandle: ws.handle,
      name: 'feed',
      scopes: ['feed'],
    })
  ).token;

  await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: SOURCE_KEY }),
  );
  await withSystem(t.systemDb, (db) => admin.subscribe(db, ws.slug, SOURCE_KEY));

  serviceToken = (
    await makeToken(t.systemDb, {
      workspaceSlug: ws.slug,
      userHandle: ws.handle,
      name: 'service',
      scopes: ['ingest'],
      sourceKey: SOURCE_KEY,
    })
  ).token;
});

after(async () => {
  await teardownTestDb(t);
});

function hnItem(sourceId: string, overrides: Record<string, unknown> = {}) {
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

function redditItem(sourceId: string, overrides: Record<string, unknown> = {}) {
  return {
    sourcePlatform: 'reddit',
    sourceId,
    type: 'note',
    content: 'hello',
    title: 'Synthetic capture',
    url: `https://www.reddit.com/r/FixtureGarden/comments/${sourceId.slice(3)}/`,
    capture: {kind:'post',subreddit:'FixtureGarden',capturedAt:'2026-12-10T00:00:00.000Z'},
    engagement: { score: 1, comments: 0 },
    ...overrides,
  };
}

async function ingest(token: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await app.request('/api/v1/ingest', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

test('GET /healthz returns ok', async () => {
  const res = await app.request('/healthz');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('personal token ingests into a capture source', async () => {
  const res = await ingest(personalToken, { items: [redditItem('t3_one')] });
  assert.equal(res.status, 200);
  assert.equal(res.json.accepted, 1);
  assert.equal(res.json.updated, 0);
  assert.equal(res.json.rejected, 0);
});

test('re-ingesting the same item is an idempotent update, not a duplicate', async () => {
  const item = redditItem('t3_idempotent');
  const first = await ingest(personalToken, { items: [item] });
  assert.equal(first.status, 200);
  assert.equal(first.json.accepted, 1);

  const second = await ingest(personalToken, { items: [item] });
  assert.equal(second.status, 200);
  assert.equal(second.json.accepted, 0);
  assert.equal(second.json.updated, 1);

  const count = await withSystem(t.systemDb, async (db) => {
    const r = await sql<{ n: string }>`
      select count(*)::text as n from item where source_item_id = 't3_idempotent'
    `.execute(db);
    return Number(r.rows[0]!.n);
  });
  assert.equal(count, 1);
});

test('a malformed item is rejected with a per-item error, the rest are accepted', async () => {
  const res = await ingest(personalToken, {
    items: [redditItem('t3_ok'), redditItem('t3_bad', { type: 'comment' })],
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.accepted, 1);
  assert.equal(res.json.rejected, 1);
  const errors = res.json.errors as Array<{ index: number; error: string }>;
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.index, 1);
});

test('rejects a body larger than 5 MB with 413', async () => {
  const big = JSON.stringify({ items: [redditItem('t3_big', { content: 'x'.repeat(6 * 1024 * 1024) })] });
  const res = await app.request('/api/v1/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${personalToken}` },
    body: big,
  });
  assert.equal(res.status, 413);
});

test('rejects a missing or invalid token with 401', async () => {
  const missing = await ingest('', { items: [redditItem('t3_x')] });
  assert.equal(missing.status, 401);
  const bogus = await ingest('gf_notarealtoken', { items: [redditItem('t3_x')] });
  assert.equal(bogus.status, 401);
});

test('rejects a token without the ingest scope with 403', async () => {
  const res = await ingest(feedToken, { items: [redditItem('t3_x')] });
  assert.equal(res.status, 403);
});

test('rejects a revoked token with 401', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Gamma', 'carol');
  const { token } = await makeToken(t.systemDb, {
    workspaceSlug: ws.slug,
    userHandle: ws.handle,
    name: 'to-revoke',
    scopes: ['ingest'],
  });
  const ok = await ingest(token, { items: [redditItem('t3_revoked')] });
  assert.equal(ok.status, 200);

  await withSystem(t.systemDb, (db) => admin.revokeTokenByName(db, 'to-revoke'));

  const revoked = await ingest(token, { items: [redditItem('t3_after_revoke')] });
  assert.equal(revoked.status, 401);
});

test('service token writes shared items and rejects a mismatched platform', async () => {
  const res = await ingest(serviceToken, {
    items: [hnItem('shared-1'), hnItem('shared-2', { sourcePlatform: 'other' })],
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.accepted, 1);
  assert.equal(res.json.rejected, 1);
  const errors = res.json.errors as Array<{ index: number; error: string }>;
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.error, /does not match source platform/);
});

test('service token upserts listings', async () => {
  const res = await ingest(serviceToken, {
    items: [hnItem('story-a'), hnItem('story-b')],
    listings: [
      {
        key: 'hn:front:2026-12-09',
        entries: [
          { sourceId: 'story-a', rank: 0 },
          { sourceId: 'story-b', rank: 1 },
        ],
      },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.accepted, 2);

  const rows = await withSystem(t.systemDb, async (db) => {
    const r = await sql<{ rank: number; source_item_id: string }>`
      select le.rank, i.source_item_id
      from listing_entry le
      join listing l on l.id = le.listing_id
      join item i on i.id = le.item_id
      where l.key = 'hn:front:2026-12-09'
      order by le.rank
    `.execute(db);
    return r.rows;
  });
  assert.deepEqual(
    rows.map((r) => [r.rank, r.source_item_id]),
    [
      [0, 'story-a'],
      [1, 'story-b'],
    ],
  );
});

test('personal tokens cannot send listings', async () => {
  const res = await ingest(personalToken, {
    items: [redditItem('t3_listing')],
    listings: [{ key: 'x', entries: [{ sourceId: 't3_listing', rank: 0 }] }],
  });
  assert.equal(res.status, 400);
});

test('a service token whose source is deleted can no longer ingest', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Delta', 'dave');
  await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: 'hn:deletable' }),
  );
  const { token } = await makeToken(t.systemDb, {
    workspaceSlug: ws.slug,
    userHandle: ws.handle,
    name: 'deletable-service',
    scopes: ['ingest'],
    sourceKey: 'hn:deletable',
  });

  const ok = await ingest(token, { items: [hnItem('pre-delete')] });
  assert.equal(ok.status, 200);

  await withSystem(t.systemDb, (db) => sql`delete from source where key = 'hn:deletable'`.execute(db));

  const after = await ingest(token, { items: [hnItem('post-delete')] });
  assert.equal(after.status, 401);
});

test('the envelope source tag is recorded in item provenance', async () => {
  const res = await ingest(personalToken, {
    source: 'browser-capture',
    items: [redditItem('t3_provenance')],
  });
  assert.equal(res.status, 200);

  const prov = await withSystem(t.systemDb, async (db) => {
    const r = await sql<{ provenance: Record<string, unknown> | null }>`
      select provenance from item where source_item_id = 't3_provenance'
    `.execute(db);
    return r.rows[0]!.provenance;
  });
  assert.equal(prov?.fetchedVia, 'browser-capture');
});

test('token binds one owned personal source and refuses other owners and platforms', async () => {
  const a = await createWorkspaceUser(t.systemDb,'Newsletter A','a');
  const b = await createWorkspaceUser(t.systemDb,'Newsletter B','b');
  const src = (await sql<{id:string}>`insert into source(kind,platform,key,scope,owner_workspace_id)
    values ('imap','email','imap:test','personal',${a.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!;
  const token = await makeToken(t.systemDb,{workspaceSlug:a.slug,userHandle:a.handle,name:'imap',scopes:['ingest'],sourceKey:src.id});
  const first = await ingest(token.token,{items:[{sourcePlatform:'email',sourceId:'message-hash',type:'article',title:'Newsletter',content:'Essay'}]});
  assert.equal(first.status,200);
  assert.equal(first.json.accepted,1);
  const wrong = await ingest(token.token,{items:[hnItem('wrong-platform')]});
  assert.equal(wrong.json.rejected,1);
  await assert.rejects(makeToken(t.systemDb,{workspaceSlug:b.slug,userHandle:b.handle,name:'other',scopes:['ingest'],sourceKey:src.id}), /source not found/);
  const row=(await sql<{source_id:string;owner_workspace_id:string}>`select source_id,owner_workspace_id from item where source_item_id='message-hash'`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.source_id,src.id); assert.equal(row.owner_workspace_id,a.workspaceId);
});

test('article_text skips email web-version URLs before any fetch', async () => {
  const { runArticleText } = await import('../src/enrich/article-text.ts');
  const row=(await sql<{id:string}>`select id from item where source_item_id='message-hash'`.execute(t.systemDb)).rows[0]!;
  await sql`update item set url='https://example.test/track-or-unsubscribe' where id=${row.id}`.execute(t.systemDb);
  assert.equal(await runArticleText(t.systemDb,row.id),'skipped');
  assert.equal((await sql`select * from enrichment where item_id=${row.id} and kind='article_text'`.execute(t.systemDb)).rows.length,0);
});
