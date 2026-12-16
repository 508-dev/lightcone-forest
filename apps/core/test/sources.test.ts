import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { withUserScope } from '../src/db/scope.ts';
import { ensureThemeEmbeddings, ensureThemeQueryEmbeddings } from '../src/enrich/embedding.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import { isPersonalFeed, normalizeFeedUrl } from '../src/feeds/detect.ts';
let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { await teardownTestDb(t); });

test('feed identity preserves query values and detects secret names case-insensitively', () => {
  assert.equal(normalizeFeedUrl('HTTPS://Example.COM:443/feed#top'), 'https://example.com/feed');
  for (const url of ['https://u:p@example.com/', 'https://example.com/?apiKEY=x', 'https://example.com/?UserId=x']) {
    assert.equal(isPersonalFeed(url), true);
  }
  assert.equal(isPersonalFeed('https://example.com/?page=1'), false);
  assert.equal(isPersonalFeed('https://example.com/', true), true);
});

test('personal feed and newsletter data is isolated; personal themes never enter shared cache', async () => {
  const a = await createWorkspaceUser(t.systemDb, 'Source A', 'a');
  const b = await createWorkspaceUser(t.systemDb, 'Source B', 'b');
  for (const kind of ['rss', 'imap']) {
    const source = await sql<{id: string}>`insert into source (kind,platform,key,scope,owner_workspace_id)
      values (${kind},${kind},${kind},'personal',${a.workspaceId}) returning id`.execute(t.systemDb);
    const sid = source.rows[0]!.id;
    await sql`insert into subscription (workspace_id,source_id,folder) values (${a.workspaceId},${sid},'Private')`.execute(t.systemDb);
    const item = await sql<{id: string}>`insert into item (source_id,source_platform,source_item_id,type,owner_workspace_id)
      values (${sid},${kind},'one','article',${a.workspaceId}) returning id`.execute(t.systemDb);
    for (const enrichment of ['discussion_summary', 'embedding']) {
      await sql`insert into enrichment (item_id,kind,input_hash,prompt_version,model,status,output)
        values (${item.rows[0]!.id},${enrichment},'h','v','mock','done','{"themes":["private theme"],"embedding":[1,0]}')`.execute(t.systemDb);
    }
  }
  await sql`insert into edition (workspace_id,kind,period,html) values (${a.workspaceId},'daily','2026-12-10','private')`.execute(t.systemDb);
  await withUserScope(t.appDb, b.userId, b.workspaceId, async (db) => {
    for (const table of ['source', 'item', 'enrichment', 'subscription', 'edition']) {
      const result = await sql.raw(`select * from ${table}`).execute(db);
      assert.equal(result.rows.length, 0, table);
    }
  });
  const config = readEnrichConfig();
  assert.equal((await ensureThemeEmbeddings(t.systemDb, ['private theme'], config)).size, 0);
  assert.equal((await ensureThemeQueryEmbeddings(t.systemDb, ['private theme'], config)).size, 0);
  assert.equal((await sql`select * from theme_embedding`.execute(t.systemDb)).rows.length, 0);
});

test('OPML nested folder order, shared identity, personal override and soft unsubscribe', async () => {
  const { importOpml } = await import('../src/feeds/opml.ts');
  const { addFeed, listFeeds, unsubscribeFeed } = await import('../src/feeds/admin.ts');
  const a = await createWorkspaceUser(t.systemDb, 'OPML A', 'a');
  const b = await createWorkspaceUser(t.systemDb, 'OPML B', 'b');
  const xml = '<opml><body><outline text="Z"><outline text="Nested"><outline text="A" xmlUrl="https://EXAMPLE.com:443/a#x"/></outline></outline><outline text="B"><outline text="Secret" xmlUrl="https://example.com/feed?Token=x"/></outline></body></opml>';
  await importOpml(t.systemDb,a.workspaceId,xml);
  await importOpml(t.systemDb,a.workspaceId,xml);
  const rows = await listFeeds(t.systemDb,a.workspaceId) as Array<{id:string;folder:string;scope:string}>;
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map(r=>r.folder),['Z / Nested','B']);
  assert.deepEqual(rows.map(r=>r.scope),['shared','personal']);
  assert.equal(await addFeed(t.systemDb,b.workspaceId,'https://example.com/a'),rows[0]!.id);
  assert.notEqual(await addFeed(t.systemDb,b.workspaceId,'https://example.com/a',{personal:true}),rows[0]!.id);
  assert.equal(await unsubscribeFeed(t.systemDb,a.workspaceId,rows[0]!.id),true);
  assert.equal((await listFeeds(t.systemDb,a.workspaceId)).length,2);
});
