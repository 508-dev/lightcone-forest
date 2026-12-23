import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, PASSWORD } from './run-fixtures.ts';
import { field } from './ui-helpers.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

type Reader = Awaited<ReturnType<typeof signedIn>>;

async function setAdmin(userId: string, admin: boolean) {
  await sql`update app_user set is_admin = ${admin} where id = ${userId}`.execute(t.systemDb);
}

/** Seed one representative row for each table that belongs to a workspace and user. */
async function seedWorkspace(workspaceId: string, userId: string, label: string) {
  const sharedSource = await sql<{ id: string }>`
    insert into source(kind, platform, key, scope, config) values ('rss', 'rss', ${`shared:${label}`}, 'shared', ${JSON.stringify({ url: `https://shared-${label}.example.test/feed`, title: `Shared ${label}` })}::jsonb)
    on conflict do nothing returning id`.execute(t.systemDb);
  let sharedId = sharedSource.rows[0]?.id;
  if (!sharedId) sharedId = (await sql<{ id: string }>`select id from source where key=${`shared:${label}`} and scope='shared'`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id, source_id, folder) values (${workspaceId}, ${sharedId}, 'Shared folder')
    on conflict (workspace_id, source_id) do update set ended_at=null`.execute(t.systemDb);
  const sharedItem = (await sql<{ id: string }>`
    insert into item(source_id, source_platform, source_item_id, type, url, title, published_at)
    values (${sharedId}, 'rss', ${`shared-${label}`}, 'article', ${`https://story-${label}.example.test/a`}, 'Shared story', now()) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into listing(source_id, key) values (${sharedId}, ${`listing:${label}`}) on conflict do nothing`.execute(t.systemDb);

  const personal = (await sql<{ id: string }>`
    insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('rss', 'rss', ${`personal:${label}`}, 'personal', ${workspaceId}, ${JSON.stringify({ url: `https://personal-${label}.example.test/feed`, title: `Personal ${label}` })}::jsonb)
    returning id`.execute(t.systemDb)).rows[0]!.id;
  const personalItem = (await sql<{ id: string }>`
    insert into item(source_id, source_platform, source_item_id, type, url, title, published_at, owner_workspace_id)
    values (${personal}, 'rss', ${`p-${label}`}, 'article', ${`https://private-${label}.example.test/a`}, 'Private story', now(), ${workspaceId})
    returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into item(source_id, source_platform, source_item_id, type, content_text, thread_root, thread_parent, owner_workspace_id)
    values (${personal}, 'rss', ${`p-${label}-c`}, 'comment', 'A comment', ${`p-${label}`}, ${`p-${label}`}, ${workspaceId})`.execute(t.systemDb);
  await sql`insert into enrichment(item_id, kind, input_hash, prompt_version, model, status, output)
    values (${personalItem}, 'article_summary', 'h', 'v1', 'fixture', 'done', '{"summary":"summary"}')`.execute(t.systemDb);
  await sql`insert into listing_entry(listing_id, item_id, rank)
    select id, ${sharedItem}, 1 from listing where key=${`listing:${label}`}
    on conflict do nothing`.execute(t.systemDb);

  // Private newsletter source and connection.
  const newsletterSource = (await sql<{ id: string }>`
    insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('imap', 'email', ${`newsletters:${label}`}, 'personal', ${workspaceId}, '{"title":"Newsletters"}'::jsonb)
    returning id`.execute(t.systemDb)).rows[0]!.id;
  const newsletterItem = (await sql<{ id: string }>`
    insert into item(source_id, source_platform, source_item_id, type, title, content_text, owner_workspace_id)
    values (${newsletterSource}, 'email', ${`mail-${label}`}, 'article', 'Newsletter issue', 'Body', ${workspaceId})
    returning id`.execute(t.systemDb)).rows[0]!.id;
  const connection = (await sql<{ id: string }>`
    insert into newsletter_connection(id, workspace_id, user_id, source_id, settings, secret)
    values (gen_random_uuid(), ${workspaceId}, ${userId}, ${newsletterSource}, '{"host":"mail.example.test","port":993,"user":"reader@example.test","folder":"INBOX","markSeen":true}'::jsonb, 'synthetic-mailbox-secret')
    on conflict (workspace_id) do update set user_id=excluded.user_id, secret=excluded.secret returning id`.execute(t.systemDb)).rows[0]!.id;

  // Captured Reddit item.
  const captureSource = (await sql<{ id: string }>`
    insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('capture', 'reddit', ${`capture:reddit:${label}`}, 'personal', ${workspaceId}, '{"title":"Reddit"}'::jsonb)
    returning id`.execute(t.systemDb)).rows[0]!.id;
  const captureItem = (await sql<{ id: string }>`
    insert into item(source_id, source_platform, source_item_id, type, url, title, raw, owner_workspace_id)
    values (${captureSource}, 'reddit', ${`reddit-${label}`}, 'post', ${`https://reddit-${label}.example.test/r/a/comments/1/x`}, 'Captured post', '{"capture":{"kind":"post"}}'::jsonb, ${workspaceId})
    returning id`.execute(t.systemDb)).rows[0]!.id;

  // Social credential, source, feed and appearance.
  const credentialId = (await sql<{ id: string }>`
    insert into source_credential(id, workspace_id, user_id, network, account_id, handle, server, secret, session_tokens)
    values (gen_random_uuid(), ${workspaceId}, ${userId}, 'bluesky', ${`did:example:${label}`}, ${`reader-${label}.example.test`}, 'https://pds.example.test', 'synthetic-credential-secret', 'synthetic-session-token')
    returning id`.execute(t.systemDb)).rows[0]!.id;
  const socialSource = (await sql<{ id: string }>`
    insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('capture', 'bluesky', ${`social:${credentialId}`}, 'personal', ${workspaceId}, '{}'::jsonb)
    returning id`.execute(t.systemDb)).rows[0]!.id;
  const socialFeed = (await sql<{ id: string }>`
    insert into social_feed(id, workspace_id, credential_id, source_id, kind, external_id, title)
    values (gen_random_uuid(), ${workspaceId}, ${credentialId}, ${socialSource}, 'following', ${`following-${label}`}, 'Following') returning id`.execute(t.systemDb)).rows[0]!.id;
  const socialItem = (await sql<{ id: string }>`
    insert into item(source_id, source_platform, source_item_id, type, content_text, owner_workspace_id)
    values (${socialSource}, 'bluesky', ${`post-${label}`}, 'post', 'A post', ${workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into item_appearance(workspace_id, item_id, social_feed_id, appearance_key, position)
    values (${workspaceId}, ${socialItem}, ${socialFeed}, ${`appearance-${label}`}, 0)`.execute(t.systemDb);

  // Device token, edition, topic, digest, taste, settings, history, schedule and runs.
  await sql`insert into api_token(user_id, workspace_id, name, scopes, token_hash)
    values (${userId}, ${workspaceId}, 'Synthetic device', array['ingest']::text[], ${`hash-${label}`})`.execute(t.systemDb);
  const edition = (await sql<{ id: string }>`
    insert into edition(workspace_id, kind, period, title, html, trace)
    values (${workspaceId}, 'daily', '2026-12-18', 'Edition', '<p>Edition</p>', '{"stories":[]}'::jsonb)
    on conflict (workspace_id, kind, period) do update set title=excluded.title returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into edition_topic(id, workspace_id, day, title, centroid, embedding_model)
    values (gen_random_uuid(), ${workspaceId}, '2026-12-18', 'A topic', '{1,0,0}'::real[], 'fixture')`.execute(t.systemDb);
  await sql`insert into social_digest(workspace_id, day, status, digest)
    values (${workspaceId}, '2026-12-18', 'done', '{"version":1,"day":"2026-12-18","topics":[]}'::jsonb)
    on conflict (workspace_id, day) do update set status='done'`.execute(t.systemDb);
  await sql`insert into preference_event(workspace_id, user_id, kind, item_id, edition_id)
    values (${workspaceId}, ${userId}, 'like_story', ${personalItem}, ${edition})`.execute(t.systemDb);
  const interest = (await sql<{ id: string }>`
    insert into interest(workspace_id, user_id, text, direction, weight, examples, origin, status)
    values (${workspaceId}, ${userId}, ${`Interest ${label}`}, 'more', 1.5, '[]'::jsonb, 'manual', 'accepted') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into interest_proposal(workspace_id, user_id, text, direction, weight, kind, support, centroid, flags, prompt_version)
    values (${workspaceId}, ${userId}, ${`Proposal ${label}`}, 'more', 1, 'new', '[]'::jsonb, '{1,0,0}'::real[], '{}'::text[], 'v1')`.execute(t.systemDb);
  await sql`insert into interest_job(workspace_id, user_id, status, message)
    values (${workspaceId}, ${userId}, 'done', 'Done.')`.execute(t.systemDb);
  await sql`insert into text_mute(workspace_id, text) values (${workspaceId}, 'Muted topic')`.execute(t.systemDb);
  await sql`insert into workspace_setting(workspace_id, key, value) values (${workspaceId}, 'edition.word_budget', '2500'::jsonb)
    on conflict (workspace_id, key) do update set value=excluded.value`.execute(t.systemDb);
  await sql`insert into setting_change(workspace_id, user_id, key, old_value, new_value)
    values (${workspaceId}, ${userId}, 'edition.word_budget', '3000'::jsonb, '2500'::jsonb)`.execute(t.systemDb);
  await sql`insert into edition_schedule(workspace_id, enabled, local_time, last_day, updated_by)
    values (${workspaceId}, true, '06:00', '2026-12-18', ${userId})
    on conflict (workspace_id) do update set enabled=true, updated_by=excluded.updated_by`.execute(t.systemDb);
  const run = (await sql<{ id: string }>`
    insert into pipeline_run(workspace_id, user_id, day, requested_steps, status)
    values (${workspaceId}, ${userId}, '2026-12-18', array['hn','feeds','enrich','signals','build']::text[], 'done') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into pipeline_step(run_id, workspace_id, name, position, status)
    values (${run}, ${workspaceId}, 'hn', 0, 'done')`.execute(t.systemDb);
  await sql`insert into embedding_job(id, status, model, requested_by)
    values (gen_random_uuid(), 'done', 'fixture', ${userId})`.execute(t.systemDb);
  await sql`insert into instance_setting_change(user_id, key, old_value, new_value)
    values (${userId}, 'synthetic.key', 'null'::jsonb, 'true'::jsonb)`.execute(t.systemDb);
  await sql`insert into workspace_theme_embedding(workspace_id, theme_norm, model, query_embedding)
    values (${workspaceId}, ${`interest-${label}`}, 'fixture', '{1,0,0}'::real[])`.execute(t.systemDb);
  await sql`insert into story_pair_answer(workspace_id, item_a, item_b, prompt_version, answer)
    values (${workspaceId}, ${[personalItem, sharedItem].sort()[0]!}, ${[personalItem, sharedItem].sort()[1]!}, 'v1', true)`.execute(t.systemDb);
  await sql`insert into llm_usage(workspace_id, feature, model, input_tokens, output_tokens)
    values (${workspaceId}, 'synthetic', 'fixture', 10, 5)`.execute(t.systemDb);

  return { personal, personalItem, sharedId, sharedItem, newsletterSource, newsletterItem, connection, captureSource, captureItem,
    credentialId, socialSource, socialFeed, socialItem, edition, interest, run };
}

test('deleting an account removes the user and their sole workspace, leaves a shared workspace working, and keeps only anonymised usage', async () => {
  const owner = await signedIn(t, 'Sole workspace owner', { jobsEnabled: false });
  const remaining = await signedIn(t, 'Shared workspace member', { jobsEnabled: false });
  await sql`update app_user set is_admin = false`.execute(t.systemDb);
  const sharedWorkspace = remaining.workspaceId;
  await sql`insert into membership(workspace_id, user_id, role) values (${sharedWorkspace}, ${owner.userId}, 'member')`.execute(t.systemDb);

  const soleData = await seedWorkspace(owner.workspaceId, owner.userId, 'sole');
  const sharedData = await seedWorkspace(sharedWorkspace, owner.userId, 'shared');
  // The remaining member has their own vote and setting change in the shared workspace.
  const remainingVote = (await sql<{ id: string }>`
    insert into preference_event(workspace_id, user_id, kind, theme_text)
    values (${sharedWorkspace}, ${remaining.userId}, 'like_theme', 'Remaining member theme') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into setting_change(workspace_id, user_id, key, old_value, new_value)
    values (${sharedWorkspace}, ${remaining.userId}, 'edition.style', '"editorial"'::jsonb, '"bullets"'::jsonb)`.execute(t.systemDb);

  const page = await owner.browser.get('/settings/account/delete');
  assert.match(page, /What gets deleted/); assert.match(page, /What stays/); assert.match(page, /cannot be undone, not even by the operator/);
  assert.match(page, /Shared items and their enrichments/); assert.match(page, /Usage counts/);
  const csrf = field(page, 'csrf');
  const response = await owner.browser.post('/settings/account/delete', { password: PASSWORD }, csrf);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Account deleted/);
  assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);

  // The account, its home workspace and its personal sources are gone.
  assert.equal((await sql`select 1 from app_user where id=${owner.userId}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from workspace where id=${owner.workspaceId}`.execute(t.systemDb)).rows.length, 0);
  for (const id of [soleData.personal, soleData.newsletterSource, soleData.captureSource, soleData.socialSource]) {
    assert.equal((await sql`select 1 from source where id=${id}`.execute(t.systemDb)).rows.length, 0);
  }
  assert.equal((await sql`select 1 from newsletter_connection where id=${soleData.connection}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from source_credential where id=${soleData.credentialId}`.execute(t.systemDb)).rows.length, 0);

  // No row in any table still stores the deleted user's id or sole workspace id.
  const columns = (await sql<{ table_name: string; column_name: string }>`
    select table_name, column_name from information_schema.columns
    where table_schema='lf' and data_type='uuid' and table_name not like 'kysely%'
    order by table_name, column_name`.execute(t.systemDb)).rows;
  const references: string[] = [];
  for (const { table_name, column_name } of columns) {
    for (const id of [owner.userId, owner.workspaceId]) {
      const count = Number((await sql<{ n: string }>`select count(*)::text as n from ${sql.table(table_name)}
        where ${sql.ref(column_name)}::text = ${id}`.execute(t.systemDb)).rows[0]!.n);
      if (count > 0) references.push(`${table_name}.${column_name}`);
    }
  }
  assert.deepEqual([...new Set(references)], []);

  // Usage keeps its counts: the sole workspace's rows lose their link; the shared workspace still exists.
  const usage = (await sql<{ workspace_id: string | null; input_tokens: number; output_tokens: number }>`
    select workspace_id, input_tokens, output_tokens from llm_usage where feature='synthetic' order by created_at`.execute(t.systemDb)).rows;
  assert.equal(usage.length, 2);
  assert.ok(usage.every(row => row.input_tokens === 10 && row.output_tokens === 5));
  assert.ok(usage.some(row => row.workspace_id === null), 'deleted workspace usage is anonymised');
  assert.ok(usage.some(row => row.workspace_id === sharedWorkspace), 'shared workspace usage stays with the workspace');

  // Shared workspace stays, with shared content intact and owner-specific rows removed or anonymised.
  assert.equal((await sql`select 1 from workspace where id=${sharedWorkspace}`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql`select 1 from item where id=${sharedData.sharedItem}`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql`select 1 from subscription where workspace_id=${sharedWorkspace} and source_id=${sharedData.sharedId}`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql`select 1 from membership where workspace_id=${sharedWorkspace} and user_id=${owner.userId}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from item where id=${sharedData.personalItem}`.execute(t.systemDb)).rows.length, 1, 'shared workspace personal content stays for the others');
  assert.equal((await sql`select 1 from edition where id=${sharedData.edition}`.execute(t.systemDb)).rows.length, 1);
  const ownerVotes = (await sql`select 1 from preference_event where workspace_id=${sharedWorkspace} and user_id=${owner.userId}`.execute(t.systemDb)).rows.length;
  assert.equal(ownerVotes, 0);
  assert.equal((await sql`select 1 from preference_event where id=${remainingVote}`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql<{ user_id: string | null }>`select user_id from setting_change where workspace_id=${sharedWorkspace} and key='edition.word_budget'`.execute(t.systemDb)).rows[0]!.user_id, null);
  const anonInterest = (await sql<{ user_id: string | null }>`select user_id from interest where id=${sharedData.interest}`.execute(t.systemDb)).rows[0];
  assert.equal(anonInterest?.user_id, null);
  const anonRun = (await sql<{ user_id: string | null }>`select user_id from pipeline_run where id=${sharedData.run}`.execute(t.systemDb)).rows[0];
  assert.equal(anonRun?.user_id, null);
  const anonSchedule = (await sql<{ updated_by: string | null }>`select updated_by from edition_schedule where workspace_id=${sharedWorkspace}`.execute(t.systemDb)).rows[0];
  assert.equal(anonSchedule?.updated_by, null);
  assert.equal((await sql<{ user_id: string | null }>`select user_id from instance_setting_change where key='synthetic.key'`.execute(t.systemDb)).rows.length >= 1, true);
  assert.ok((await sql<{ user_id: string | null }>`select user_id from instance_setting_change where key='synthetic.key'`.execute(t.systemDb)).rows.every(row => row.user_id === null));
  const anonEmbedding = (await sql<{ requested_by: string | null }>`select requested_by from embedding_job where model='fixture'`.execute(t.systemDb)).rows;
  assert.ok(anonEmbedding.length > 0 && anonEmbedding.every(row => row.requested_by === null));

  // The remaining member can keep using the shared workspace.
  for (const path of ['/today', '/sources', '/sources/social', '/sources/newsletters', '/sources/devices', '/sources/feed-reader', '/editions', '/settings/edition', '/settings/interests']) {
    assert.equal((await remaining.browser.request(path)).status, 200, path);
  }
  const remainingCsrf = field(await remaining.browser.get('/settings/interests'), 'csrf');
  const add = await remaining.browser.post('/settings/interests/add', { text: 'Remaining member interest', direction: 'more', weight: '1' }, remainingCsrf);
  assert.equal(add.status, 303);
  assert.match(await remaining.browser.get('/settings/interests'), /Remaining member interest/);
});

test('a wrong password deletes nothing', async () => {
  const reader = await signedIn(t, 'Wrong password account', { jobsEnabled: false });
  await sql`update app_user set is_admin = false where id = ${reader.userId}`.execute(t.systemDb);
  await seedWorkspace(reader.workspaceId, reader.userId, 'wrong-password');
  const tables = (await sql<{ table_name: string }>`
    select table_name from information_schema.tables where table_schema='lf' and table_type='BASE TABLE' order by table_name`.execute(t.systemDb)).rows;
  const counts = async () => {
    const result: Record<string, number> = {};
    for (const { table_name } of tables) {
      result[table_name] = Number((await sql<{ n: string }>`select count(*)::text as n from ${sql.table(table_name)}`.execute(t.systemDb)).rows[0]!.n);
    }
    return result;
  };
  const before = await counts();
  const page = await reader.browser.get('/settings/account/delete');
  const csrf = field(page, 'csrf');
  const refused = await reader.browser.post('/settings/account/delete', { password: 'definitely not the password' }, csrf);
  assert.equal(refused.status, 303);
  assert.equal(refused.headers.get('location'), '/settings/account/delete');
  assert.match(await reader.browser.get('/settings/account/delete'), /Password is incorrect/);
  assert.deepEqual(await counts(), before);
  assert.equal((await sql`select 1 from app_user where id=${reader.userId}`.execute(t.systemDb)).rows.length, 1);
});

test('the last instance admin cannot delete their account, and the page says what to do instead', async () => {
  const admin = await signedIn(t, 'Last admin account', { jobsEnabled: false });
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  await setAdmin(admin.userId, true);
  const page = await admin.browser.get('/settings/account/delete');
  assert.match(page, /last instance admin/);
  assert.match(page, /lf users promote --email/);
  assert.doesNotMatch(page, /Delete my account/);
  const csrf = field(await admin.browser.get('/account'), 'csrf');
  const refused = await admin.browser.post('/settings/account/delete', { password: PASSWORD }, csrf);
  assert.equal(refused.status, 303);
  assert.equal((await sql`select 1 from app_user where id=${admin.userId}`.execute(t.systemDb)).rows.length, 1);
  assert.equal((await sql`select 1 from workspace where id=${admin.workspaceId}`.execute(t.systemDb)).rows.length, 1);
  const after = await admin.browser.get('/settings/account/delete');
  assert.match(after, /last instance admin/);
});

test('the CLI deletes by email only after confirmation or --yes', async () => {
  const reader = await signedIn(t, 'CLI delete account', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${reader.userId}`.execute(t.systemDb);
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const env = { ...process.env, LF_DB_NAME: t.name };
  // Declining the prompt keeps the account.
  const child = spawn(process.execPath, [cli, 'account', 'delete', reader.email], { env });
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += chunk;
    if (stderr.includes('Type "yes"')) child.stdin.end('no\n');
  });
  const code = await new Promise<number | null>(resolve => child.on('close', resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /cancelled/i);
  assert.equal((await sql`select 1 from app_user where id=${reader.userId}`.execute(t.systemDb)).rows.length, 1);
  const output = (await promisify(execFile)(process.execPath, [cli, 'account', 'delete', reader.email, '--yes'], { env })).stdout;
  assert.match(output, /"deleted":true/);
  assert.equal((await sql`select 1 from app_user where id=${reader.userId}`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from workspace where id=${reader.workspaceId}`.execute(t.systemDb)).rows.length, 0);
});
