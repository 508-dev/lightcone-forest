// Migration 0029: 0027's backfills ran as the owner, which FORCE row-level security hides every row from, so
// on an existing install they changed nothing. This rebuilds that state and runs the repair as the owner.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { ingestSource } from '../src/ingest.ts';
import { insertEnrichment } from '../src/enrich/db.ts';
import { up as repair } from '../src/db/migrations/0029_backfill_under_force_rls.ts';
import { up as sanitize } from '../src/db/migrations/0031_enrichment_errors.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

const LEGACY_TEMPLATE = 'Instruct: Given a news story or discussion theme, retrieve the most similar stories and themes\nQuery: {text}';

test('0029 repeats the model and admin backfills under forced row-level security, and a second run changes nothing', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Backfill repair', 'reader');
  const db = t.systemDb;
  // An install from before M10: one account that can sign in, no admin, and vectors that name no model.
  await sql`insert into login_identity(user_id,email,normalized_email) values (${ws.userId},'reader@example.test','reader@example.test')`.execute(db);
  await sql`update app_user set is_admin=false`.execute(db);
  const feed = await addFeed(db, ws.workspaceId, 'https://repair.example.test/rss', { title: 'Invented Feed' });
  await ingestSource(db, feed, [{ sourcePlatform: 'rss', sourceId: 'repair-0', type: 'article', title: 'A story',
    url: 'https://repair.example.test/a', published: '2026-12-10T05:00:00.000Z', content: 'Text.' }]);
  const item = (await sql<{ id: string }>`select id from item where source_id=${feed}`.execute(db)).rows[0]!.id;
  await insertEnrichment(db, { itemId: item, kind: 'embedding', inputHash: 'h', promptVersion: 'v1', model: 'legacy-embed', status: 'done',
    output: { embedding: [1, 0] }, error: null });
  await sql`insert into preference_event(workspace_id,user_id,kind,theme_text,topic_embedding)
    values (${ws.workspaceId},${ws.userId},'mute_topic','Harbour news','{1,0}'::real[])`.execute(db);
  await sql`insert into edition_topic(id,workspace_id,day,title,centroid)
    values (gen_random_uuid(),${ws.workspaceId},'2026-12-10','Harbour news','{1,0}'::real[])`.execute(db);
  await sql`insert into social_digest(workspace_id,day,status,digest) values (${ws.workspaceId},'2026-12-10','done','{"topics":[]}'::jsonb)`.execute(db);
  await sql`insert into theme_embedding(theme_text,theme_norm,model,input_hash,embedding,query_embedding)
    values ('Rust','rust','legacy-embed','h','{1,0}'::real[],'{0,1}'::real[])`.execute(db);
  await sql`insert into workspace_theme_embedding(workspace_id,theme_norm,model,query_embedding)
    values (${ws.workspaceId},'harbour news',${JSON.stringify(['http://models.example.test/v1', 'legacy-embed', 'v1'])},'{0,1}'::real[])`.execute(db);

  const state = async () => ({
    admins: (await sql<{ id: string }>`select id from app_user where is_admin`.execute(db)).rows.map(r => r.id),
    vote: (await sql<{ m: string | null }>`select embedding_model as m from preference_event where kind='mute_topic'`.execute(db)).rows[0]!.m,
    topic: (await sql<{ m: string | null }>`select embedding_model as m from edition_topic`.execute(db)).rows[0]!.m,
    digest: (await sql<{ m: string | null }>`select digest->>'embeddingModel' as m from social_digest`.execute(db)).rows[0]!.m,
    template: (await sql<{ q: string | null }>`select query_template as q from theme_embedding where theme_norm='rust'`.execute(db)).rows[0]!.q,
    keys: (await sql<{ model: string }>`select model from workspace_theme_embedding`.execute(db)).rows.map(r => JSON.parse(r.model) as string[]),
    forced: (await sql<{ n: number }>`select count(*)::int as n from pg_class where relname = any(${['app_user', 'login_identity', 'enrichment',
      'preference_event', 'edition_topic', 'social_digest', 'theme_embedding', 'workspace_theme_embedding']}::text[])
      and relnamespace = 'lf'::regnamespace and relforcerowsecurity`.execute(db)).rows[0]!.n,
  });
  const before = await state();
  assert.deepEqual([before.admins, before.vote, before.topic, before.digest, before.template], [[], null, null, null, null]);

  const ownerPool = createPool(t.config, t.config.owner);
  try {
    // The owner is not BYPASSRLS: without lifting the force, these updates would match nothing.
    await repair(createKysely(ownerPool));
    const after = await state();
    assert.deepEqual(after.admins, [ws.userId], 'the account that can sign in becomes the instance admin');
    assert.deepEqual([after.vote, after.topic, after.digest], ['legacy-embed', 'legacy-embed', 'legacy-embed']);
    assert.equal(after.template, LEGACY_TEMPLATE);
    assert.deepEqual(after.keys, [['http://models.example.test/v1', 'legacy-embed', 'v1', LEGACY_TEMPLATE]]);
    assert.equal(after.forced, 8, 'every table forces row-level security again');

    await repair(createKysely(ownerPool));
    assert.deepEqual(await state(), after, 'a second run changes nothing');
  } finally { await ownerPool.end(); }
});

test('0031 sanitizes existing errors as owner and restores forced RLS', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Error repair', 'reader');
  const feed = await addFeed(t.systemDb, ws.workspaceId, 'https://errors.example.test/rss', { title: 'Feed' });
  await ingestSource(t.systemDb, feed, [{ sourcePlatform: 'rss', sourceId: 'error-repair', type: 'article', title: 'Story' }]);
  const item = (await sql<{ id: string }>`select id from item where source_id=${feed}`.execute(t.systemDb)).rows[0]!.id;
  for (const [kind, error] of [['article_summary', 'LLM HTTP 400: private marker'], ['embedding', 'model-timeout'], ['article_text', 'unexpected private marker']]) {
    await insertEnrichment(t.systemDb, { itemId: item, kind: kind!, inputHash: kind!, promptVersion: 'v1', model: 'test', status: 'failed', output: null, error: error! });
  }
  const cases = [
    ['article_text', 'blocked hostname private.example', 'blocked: not a public address'],
    ['article_text', 'body exceeds 500 bytes', 'too large'],
    ['article_text', 'could not resolve private.example', 'address not found'],
    ['article_text', 'readability found no article text', 'no article text found'],
    ['article_text', 'unsupported content type private/content', 'unsupported content type'],
    ['article_text', 'HTTP 403; fallback failed', 'access denied (403)'],
    ['article_summary', 'llm http 400: private marker', 'model-http-400'],
    ['embedding', "The embedding model isn't set. Connect one under Settings → Models.", 'model-not-set'],
    ['embedding', 'embedding service returned no vector', 'model-no-vector'],
    ['embedding', '1 vectors for 2 inputs', 'model-bad-vectors'],
  ];
  for (const [i, [kind, error]] of cases.entries()) {
    await insertEnrichment(t.systemDb, { itemId: item, kind: kind!, inputHash: `case-${i}`, promptVersion: 'v1', model: 'test', status: 'failed', output: null, error: error! });
  }
  const ownerPool = createPool(t.config, t.config.owner);
  try {
    const owner = createKysely(ownerPool);
    await owner.transaction().execute(sanitize);
    await owner.transaction().execute(sanitize);
    const rows = await sql<{ kind: string; error: string }>`select kind,error from enrichment where item_id=${item} and input_hash not like 'case-%' order by kind`.execute(t.systemDb);
    assert.deepEqual(rows.rows.map(r => r.error), ['model-http-400', 'fetch failed', 'model-timeout']);
    const mapped = await sql<{ input_hash: string; error: string }>`select input_hash,error from enrichment where item_id=${item} and input_hash like 'case-%'`.execute(t.systemDb);
    for (const [i, [, , expected]] of cases.entries()) assert.equal(mapped.rows.find(r => r.input_hash === `case-${i}`)?.error, expected);
    const forced = await sql<{ forced: boolean }>`select relforcerowsecurity as forced from pg_class where oid='lf.enrichment'::regclass`.execute(t.systemDb);
    assert.equal(forced.rows[0]!.forced, true);
  } finally { await ownerPool.end(); }
});
