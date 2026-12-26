import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import type { Hono } from 'hono';
import {
  createWorkspaceUser,
  itemIdBySourceItemId,
  setupTestDb,
  teardownTestDb,
  type Fixture,
  type TestDb,
} from './helpers.ts';
import { withSystem, withUserScope } from '../src/db/scope.ts';
import * as admin from '../src/admin.ts';
import { ingestShared } from '../src/ingest.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { createLinkToken, type LinkPayload } from '../src/links.ts';

const SOURCE_KEY = 'hn:front';
const DAY = '2026-12-09';
const AS_OF = '2026-12-10T00:00:00.000Z';
const SECRET = 'feedback-test-secret';

let t: TestDb;
let app: Hono;
let a: Fixture;
let b: Fixture;
let storyId: string;

function linkPayload(overrides: Partial<LinkPayload> = {}): LinkPayload {
  return {
    workspace: a.workspaceId,
    user: a.userId,
    action: 'like_story',
    target: storyId,
    edition: DAY,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  };
}

async function countEvents(kind?: string): Promise<number> {
  return withSystem(t.systemDb, async (db) => {
    const r = await sql<{ n: string }>`
      select count(*)::text as n from preference_event
      ${kind == null ? sql`` : sql`where kind = ${kind}`}
    `.execute(db);
    return Number(r.rows[0]!.n);
  });
}

before(async () => {
  t = await setupTestDb();
  app = createApp({
    config: { ...readConfig(), db: t.config, linkSecret: SECRET },
    appDb: t.appDb,
    systemDb: t.systemDb,
  });

  a = await createWorkspaceUser(t.systemDb, 'Feedback Alpha', 'alice');
  b = await createWorkspaceUser(t.systemDb, 'Feedback Bravo', 'bob');
  const source = await withSystem(t.systemDb, (db) =>
    admin.createSharedSource(db, { kind: 'hn', platform: 'hacker-news', key: SOURCE_KEY }),
  );
  await withSystem(t.systemDb, (db) => admin.subscribe(db, a.slug, SOURCE_KEY));

  await ingestShared({
    systemDb: t.systemDb,
    sourceId: source.id,
    sourcePlatform: 'hacker-news',
    items: [
      {
        sourcePlatform: 'hacker-news',
        sourceId: 'fb-story',
        type: 'article',
        title: 'A story you might like',
        url: 'https://example.com/fb-story',
        engagement: { points: 10, comments: 3, asOf: AS_OF },
      },
    ],
  });
  storyId = await itemIdBySourceItemId(t.systemDb, 'fb-story');

  await withSystem(t.systemDb, (db) =>
    sql`
      insert into edition (workspace_id, kind, period, title, html, trace)
      values (${a.workspaceId}, 'hn', ${DAY}, 'HN — ' || ${DAY}, '<p>x</p>', '[]')
    `.execute(db),
  );
});

after(async () => {
  await teardownTestDb(t);
});

test('GET shows a confirmation page and never writes', async () => {
  const token = createLinkToken(SECRET, linkPayload());
  const res = await app.request(`/f/${token}`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Like “A story you might like”?/);
  assert.match(body, /We’ll show more stories like this\./);
  assert.match(body, /href="\/editions\/[0-9a-f-]{36}">Back to the edition/);
  assert.equal(await countEvents(), 0);
});

test('POST records the event; Undo soft-deletes it', async () => {
  const token = createLinkToken(SECRET, linkPayload());
  const saved = await app.request(`/f/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: '',
  });
  assert.equal(saved.status, 200);
  assert.match(await saved.text(), /Saved/);
  assert.equal(await countEvents('like_story'), 1);

  const undone = await app.request(`/f/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'undo=1',
  });
  assert.equal(undone.status, 200);
  assert.match(await undone.text(), /Undone/);
  // One row, now marked undone.
  assert.equal(await countEvents('like_story'), 1);
  const active = await withSystem(t.systemDb, async (db) => {
    const r = await sql<{ n: string }>`
      select count(*)::text as n from preference_event
      where kind = 'like_story' and undone_at is null
    `.execute(db);
    return Number(r.rows[0]!.n);
  });
  assert.equal(active, 0);
});

test('an invalid or expired token is rejected without writing', async () => {
  const bad = await app.request('/f/not.a.token');
  assert.equal(bad.status, 200);
  assert.match(await bad.text(), /invalid or has expired/);

  const expired = createLinkToken(SECRET, linkPayload({ exp: Math.floor(Date.now() / 1000) - 1 }));
  const res = await app.request(`/f/${expired}`);
  assert.match(await res.text(), /invalid or has expired/);
  assert.equal(await countEvents(), 1); // only the earlier like_story remains
});

test('a like_theme link records the theme text', async () => {
  const token = createLinkToken(SECRET, linkPayload({ action: 'like_theme', target: 'post-quantum crypto' }));
  const res = await app.request(`/f/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: '',
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Saved/);
  const rows = await withSystem(t.systemDb, async (db) => {
    const r = await sql<{ theme_text: string }>`
      select theme_text from preference_event where kind = 'like_theme'
    `.execute(db);
    return r.rows;
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.theme_text, 'post-quantum crypto');
});

test('RLS scopes preference_event to the workspace', async () => {
  // Bob cannot read Alice's events.
  const readAsBob = await withUserScope(t.appDb, b.userId, b.workspaceId, async (db) => {
    const r = await sql<{ n: string }>`select count(*)::text as n from preference_event`.execute(db);
    return Number(r.rows[0]!.n);
  });
  assert.equal(readAsBob, 0);

  // Bob cannot insert an event for Alice's workspace: RLS rejects it.
  await assert.rejects(
    withUserScope(t.appDb, b.userId, b.workspaceId, async (db) => {
      await sql`
        insert into preference_event (workspace_id, user_id, kind, item_id)
        values (${a.workspaceId}, ${a.userId}, 'like_story', ${storyId})
      `.execute(db);
    }),
    /row-level security/i,
  );
  assert.equal(await countEvents('like_story'), 1); // unchanged (still the one earlier row)
});

test('lf_app may only change undone_at on a preference event', async () => {
  // Alice can undo (set undone_at) on her own event...
  await withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
    await sql`update preference_event set undone_at = now() where kind = 'like_theme'`.execute(db);
  });
  // ...but cannot rewrite what the event says.
  await assert.rejects(
    withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
      await sql`update preference_event set kind = 'less_theme' where kind = 'like_theme'`.execute(db);
    }),
    /permission denied/i,
  );
  await assert.rejects(
    withUserScope(t.appDb, a.userId, a.workspaceId, async (db) => {
      await sql`update preference_event set workspace_id = ${b.workspaceId}`.execute(db);
    }),
    /permission denied/i,
  );
});

test('an oversized feedback POST is refused before it is read', async () => {
  const token = createLinkToken(SECRET, linkPayload());
  const before = await countEvents();
  const res = await app.request(`/f/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `undo=1&pad=${'x'.repeat(8192)}`,
  });
  assert.equal(res.status, 413);
  assert.equal(await countEvents(), before);
});

test('nosniff covers API, feeds, static assets, feedback, errors and UI responses', async () => {
  for (const path of ['/healthz', '/api/v1/ingest', '/feeds/invalid/editions.atom', '/feeds/invalid/editions.json',
    '/static/app.js', '/static/app.css', '/favicon.ico', '/f/invalid', '/login', '/not-found']) {
    const res = await app.request(path, path === '/api/v1/ingest' ? {method: 'POST'} : {});
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    if (path !== '/static/app.js') assert.doesNotMatch(res.headers.get('content-type') ?? '', /javascript/);
    else assert.match(res.headers.get('content-type')!, /text\/javascript/);
  }
});

test('JSON feedback saves and undoes idempotently, rejects invalid tokens and methods', async () => {
  const token = createLinkToken(SECRET, linkPayload({action:'less_theme', target:'Synthetic JSON preference'}));
  const path = `/f/${token}`;
  const count = async () => Number((await sql<{n:string}>`select count(*) as n from preference_event
    where theme_text='Synthetic JSON preference' and undone_at is null`.execute(t.systemDb)).rows[0]!.n);
  for (const undo of [false,false,true,true,false]) {
    const response = await app.request(path, {method:'POST',headers:{accept:'application/json'},body:new URLSearchParams(undo?{undo:'1'}:{})});
    assert.deepEqual(await response.json(), {state:undo?'undone':'saved'});
    assert.equal(await count(), undo?0:1);
  }
  const before = await count();
  await app.request(path,{headers:{accept:'application/json'}});
  assert.equal(await count(),before,'GET never writes, even when JSON is requested');
  for (const invalid of ['bad',createLinkToken(SECRET,linkPayload({exp:1}))]) {
    const response = await app.request(`/f/${invalid}`,{method:'POST',headers:{accept:'application/json'}});
    assert.equal(response.status,400); assert.ok((await response.json()).error);
  }
  assert.equal((await app.request(path,{method:'PUT',headers:{accept:'application/json'}})).status,405);
  const put = await app.request(path,{method:'PUT'});
  const head = await app.request(path,{method:'HEAD'});
  assert.equal(put.headers.get('allow'), head.status === 405 ? 'GET, POST' : 'GET, HEAD, POST', 'Allow lists only what answers');
  assert.equal(await count(),before,'HEAD never writes');
});
