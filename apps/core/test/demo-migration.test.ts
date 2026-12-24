// 0046 adds workspace.is_demo and the demo refusals to a 0045 database with rows: existing data
// stays intact, ordinary workspaces keep working, and the demo refuses personal paths at the database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { readConfig } from '../src/config.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { migrate, migrateTo } from '../src/db/migrate.ts';

const bootstrapSql = readFileSync(fileURLToPath(new URL('../src/db/bootstrap.sql', import.meta.url)), 'utf8');

test('0046 migrates a database with rows and installs the demo data-layer refusals', { timeout: 60000 }, async () => {
  const base = readConfig();
  const name = `lf_test_demo_mig_${process.pid}_${randomBytes(4).toString('hex')}`;
  const adminPostgres = new Client({
    host: base.db.host, port: base.db.port, user: base.db.admin.user, password: base.db.admin.password, database: 'postgres',
  });
  let scratch: Client | undefined;
  let ownerPool: ReturnType<typeof createPool> | undefined;
  await adminPostgres.connect();
  await adminPostgres.query(`create database "${name}"`);
  try {
    scratch = new Client({
      host: base.db.host, port: base.db.port, user: base.db.admin.user, password: base.db.admin.password, database: name,
    });
    await scratch.connect();
    await scratch.query(bootstrapSql);
    await scratch.query('set search_path to lf, public');

    const config = { ...base.db, database: name };
    ownerPool = createPool(config, config.owner);
    const owner = createKysely(ownerPool);
    await migrateTo(owner, '0045_consent');

    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Existing workspace','existing-ws') returning id`)).rows[0].id as string;
    const user = (await scratch.query(`insert into lf.app_user(workspace_id,handle) values ($1,'reader') returning id`, [ws])).rows[0].id as string;
    await scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'owner')`, [ws, user]);
    const shared = (await scratch.query(`insert into lf.source(kind,platform,key,scope,config)
      values ('hn','hacker-news','hn:front','shared','{}'::jsonb) returning id`)).rows[0].id as string;
    const personal = (await scratch.query(`insert into lf.source(kind,platform,key,scope,owner_workspace_id,config)
      values ('rss','rss','existing-personal','personal',$1,'{}'::jsonb) returning id`, [ws])).rows[0].id as string;
    await scratch.query(`insert into lf.subscription(workspace_id,source_id) values ($1,$2),($1,$3)`, [ws, shared, personal]);
    const item = (await scratch.query(`insert into lf.item(source_id,source_platform,source_item_id,type,title,owner_workspace_id)
      values ($1,'rss','existing-item','article','Existing story',$2) returning id`, [personal, ws])).rows[0].id as string;
    await scratch.query(`insert into lf.edition(workspace_id,kind,period,title,html,trace)
      values ($1,'daily','2026-01-01','Existing edition','<p>Existing</p>','{}'::jsonb)`, [ws]);
    const before = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.source) as sources,
      (select count(*)::int from lf.subscription) as subscriptions,
      (select count(*)::int from lf.item) as items,
      (select count(*)::int from lf.edition) as editions`)).rows[0];

    await migrate(owner);

    const after = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.source) as sources,
      (select count(*)::int from lf.subscription) as subscriptions,
      (select count(*)::int from lf.item) as items,
      (select count(*)::int from lf.edition) as editions`)).rows[0];
    assert.deepEqual(after, before, 'existing rows are untouched');
    assert.equal((await scratch.query(`select is_demo from lf.workspace where id=$1`, [ws])).rows[0].is_demo, false);
    assert.equal((await scratch.query(`select title from lf.item where id=$1`, [item])).rows[0].title, 'Existing story');
    const forced = (await scratch.query(`select relforcerowsecurity from pg_class where oid='lf.workspace'::regclass`)).rows[0];
    assert.equal(forced.relforcerowsecurity, true, 'forced RLS stays on');

    // A marked demo workspace refuses every personal path, even for the system/superuser connection.
    const demo = (await scratch.query(`insert into lf.workspace(name,slug,is_demo) values ('Demo edition','demo',true) returning id`)).rows[0].id as string;
    const demoUser = (await scratch.query(`insert into lf.app_user(workspace_id,handle) values ($1,'demo') returning id`, [demo])).rows[0].id as string;
    await scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'owner')`, [demo, demoUser]);
    await assert.rejects(scratch.query(`insert into lf.workspace(name,slug,is_demo) values ('Second demo','demo-2',true)`), /workspace_one_demo_idx|duplicate key/);
    await assert.rejects(scratch.query(`update lf.workspace set is_demo = false where id = $1`, [demo]), /is_demo cannot be changed/);
    await assert.rejects(scratch.query(`update lf.workspace set is_demo = true where id = $1`, [ws]), /is_demo cannot be changed/);
    // No sign-in, extra user or extra member may be attached to the demo.
    await assert.rejects(scratch.query(`insert into lf.app_user(workspace_id,handle) values ($1,'second')`, [demo]),
      /demo workspace has only its demo owner/);
    await assert.rejects(scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'member')`, [demo, user]),
      /demo workspace has only its demo owner/);
    await assert.rejects(scratch.query(`insert into lf.login_identity(user_id,email,normalized_email)
      values ($1,'demo-owner@example.test','demo-owner@example.test')`, [demoUser]), /demo workspace has no sign-in/);
    await assert.rejects(scratch.query(`insert into lf.user_session(user_id,workspace_id,token_hash,csrf_secret)
      values ($1,$2,$3,'csrf')`, [demoUser, demo, 'a'.repeat(64)]), /demo workspace has no sign-in/);
    await assert.rejects(scratch.query(`insert into lf.setup_token(user_id,token_hash,purpose)
      values ($1,$2,'setup')`, [demoUser, 'b'.repeat(64)]), /demo workspace has no sign-in/);
    await assert.rejects(scratch.query(`insert into lf.preference_event(workspace_id,user_id,kind,theme_text)
      values ($1,$2,'like_theme','ferries')`, [demo, demoUser]), /reader feedback or taste/);
    await assert.rejects(scratch.query(`insert into lf.interest(workspace_id,user_id,text,direction,weight,origin,status)
      values ($1,$2,'ferries','more',1,'manual','accepted')`, [demo, demoUser]), /reader interests/);
    await assert.rejects(scratch.query(`insert into lf.interest_proposal(workspace_id,user_id,text,direction,weight,kind,support,centroid,prompt_version)
      values ($1,$2,'ferries','more',1,'new','{}'::jsonb,array[0.1,0.2]::real[],'v1')`, [demo, demoUser]), /reader interests/);
    await assert.rejects(scratch.query(`insert into lf.interest_job(workspace_id,user_id) values ($1,$2)`, [demo, demoUser]), /reader interests/);
    await assert.rejects(scratch.query(`insert into lf.text_mute(workspace_id,text) values ($1,'ferries')`, [demo]), /reader mutes/);
    await assert.rejects(scratch.query(`insert into lf.source(kind,platform,key,scope,owner_workspace_id)
      values ('rss','rss','demo-personal','personal',$1)`, [demo]), /demo workspace allows shared sources only/);
    await assert.rejects(scratch.query(`insert into lf.source(kind,platform,key,scope,owner_workspace_id)
      values ('imap','email','newsletters','personal',$1)`, [demo]), /demo workspace allows shared sources only/);
    await assert.rejects(scratch.query(`insert into lf.subscription(workspace_id,source_id) values ($1,$2)`, [demo, personal]),
      /demo workspace allows shared sources only/);
    await assert.rejects(scratch.query(`insert into lf.source_credential(id,workspace_id,user_id,network,account_id,handle,server)
      values (gen_random_uuid(),$1,$2,'bluesky','did:example:demo','demo.example.test','https://pds.example.test')`, [demo, demoUser]),
      /demo workspace cannot connect a social account/);
    await assert.rejects(scratch.query(`insert into lf.newsletter_connection(id,workspace_id,user_id,source_id,settings,secret)
      values (gen_random_uuid(),$1,$2,$3,'{}'::jsonb,'synthetic')`, [demo, demoUser, shared]),
      /demo workspace cannot connect a mailbox/);
    await assert.rejects(scratch.query(`insert into lf.forwarding_address(workspace_id,user_id,source_id,local_part)
      values ($1,$2,$3,'23456789abcdefghjkm')`, [demo, demoUser, shared]),
      /demo workspace cannot have a forwarding address/);
    await assert.rejects(scratch.query(`insert into lf.api_token(user_id,workspace_id,name,scopes,token_hash)
      values ($1,$2,'demo device',array['ingest'],$3)`, [demoUser, demo, 'a'.repeat(64)]),
      /demo workspace cannot have devices or tokens/);
    await assert.rejects(scratch.query(`insert into lf.item(source_id,source_platform,source_item_id,type,title,owner_workspace_id)
      values ($1,'rss','demo-item','article','Demo item',$2)`, [shared, demo]),
      /demo workspace holds no personal items/);

    // The demo may still subscribe to shared sources.
    await scratch.query(`insert into lf.source(kind,platform,key,scope,config)
      values ('rss','rss','demo-shared','shared','{}'::jsonb)`);
    await scratch.query(`insert into lf.subscription(workspace_id,source_id)
      select $1,id from lf.source where key='demo-shared' and scope='shared'`, [demo]);
    // Ordinary workspaces keep their personal sources and subscriptions.
    await scratch.query(`insert into lf.source(kind,platform,key,scope,owner_workspace_id)
      values ('rss','rss','ordinary-personal','personal',$1)`, [ws]);
  } finally {
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
