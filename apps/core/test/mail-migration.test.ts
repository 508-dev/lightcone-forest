// The 0039 mail migration must add the send-record table to an existing 0038 database with rows,
// keeping every existing row intact. The new table forces RLS and is not readable by lf_app.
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

test('0039 migrates a database with rows, adds mail_send with forced RLS, and keeps existing data', { timeout: 60000 }, async () => {
  const base = readConfig();
  const name = `lf_test_mig_${process.pid}_${randomBytes(4).toString('hex')}`;
  const adminPostgres = new Client({
    host: base.db.host, port: base.db.port, user: base.db.admin.user, password: base.db.admin.password, database: 'postgres',
  });
  let scratch: Client | undefined;
  let ownerPool: ReturnType<typeof createPool> | undefined;
  let appPool: ReturnType<typeof createPool> | undefined;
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
    await migrateTo(owner, '0038_operations');

    // Realistic rows from before the mail migration. The superuser connection bypasses RLS.
    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Existing mail workspace','existing-mail-ws') returning id`)).rows[0].id as string;
    const user = (await scratch.query(`insert into lf.app_user(workspace_id,handle,is_admin) values ($1,'reader',true) returning id`, [ws])).rows[0].id as string;
    await scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'owner')`, [ws, user]);
    await scratch.query(`insert into lf.login_identity(user_id,email,normalized_email) values ($1,'reader@example.test','reader@example.test')`, [user]);
    const source = (await scratch.query(`insert into lf.source(kind,platform,key,scope,config)
      values ('rss','rss','existing:mail:rss','shared','{"url":"https://example.test/feed","title":"Fixture"}'::jsonb) returning id`)).rows[0].id as string;
    await scratch.query(`insert into lf.subscription(workspace_id,source_id) values ($1,$2)`, [ws, source]);
    const item = (await scratch.query(`insert into lf.item(source_id,source_platform,source_item_id,type,title)
      values ($1,'rss','existing-mail-item','article','Existing story') returning id`, [source])).rows[0].id as string;
    await scratch.query(`insert into lf.edition(workspace_id,kind,period,title,html,trace)
      values ($1,'daily','2026-01-01','Existing edition','<p>Existing</p>','{}'::jsonb)`, [ws]);
    const run = (await scratch.query(`insert into lf.pipeline_run(workspace_id,user_id,day,requested_steps,origin,status)
      values ($1,$2,'2026-01-01',array['build'],'schedule','done') returning id`, [ws, user])).rows[0].id as string;
    await scratch.query(`insert into lf.pipeline_step(run_id,workspace_id,name,position,status)
      values ($1,$2,'build',0,'done')`, [run, ws]);
    await scratch.query(`insert into lf.llm_usage(workspace_id,feature,model,input_tokens,output_tokens)
      values ($1,'article_summary','fixture',10,5)`, [ws]);
    const before = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.login_identity) as logins,
      (select count(*)::int from lf.subscription) as subscriptions,
      (select count(*)::int from lf.item) as items,
      (select count(*)::int from lf.edition) as editions,
      (select count(*)::int from lf.pipeline_run) as runs,
      (select count(*)::int from lf.llm_usage) as usage`)).rows[0];

    await migrate(owner);

    const after = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.login_identity) as logins,
      (select count(*)::int from lf.subscription) as subscriptions,
      (select count(*)::int from lf.item) as items,
      (select count(*)::int from lf.edition) as editions,
      (select count(*)::int from lf.pipeline_run) as runs,
      (select count(*)::int from lf.llm_usage) as usage`)).rows[0];
    assert.deepEqual(after, before, 'existing rows are untouched');
    assert.equal((await scratch.query(`select title from lf.item where id=$1`, [item])).rows[0].title, 'Existing story');

    const table = (await scratch.query(`select relname, relforcerowsecurity from pg_class where oid = 'lf.mail_send'::regclass`)).rows[0];
    assert.equal(table.relforcerowsecurity, true, 'mail_send forces RLS');
    assert.equal((await scratch.query(`select count(*)::int as n from lf.mail_send`)).rows[0].n, 0);

    const inserted = (await scratch.query(`insert into lf.mail_send(workspace_id,user_id,recipient,kind,status,attempts)
      values ($1,$2,'reader+tag@example.test','test','sent',1) returning id, rate_key, token_nonce, message_id`, [ws, user])).rows[0];
    assert.ok(inserted.id);
    assert.equal(inserted.rate_key, 'reader@example.test', 'the generated rate key strips +tag and keeps the real address');
    assert.ok(inserted.token_nonce && inserted.message_id);
    assert.notEqual(inserted.token_nonce, inserted.message_id, 'token nonce and Message-ID value are separate random values');
    assert.notEqual(inserted.message_id, inserted.id);

    // lf_app cannot read recipients.
    appPool = createPool(config, config.app);
    const app = await appPool.connect();
    try {
      await app.query('begin');
      await app.query(`select set_config('app.user_id', $1, true)`, [user]);
      await app.query(`select set_config('app.workspace_id', $1, true)`, [ws]);
      await assert.rejects(app.query(`select recipient from lf.mail_send`), /permission denied/);
      await app.query('rollback');
    } finally { app.release(); }
  } finally {
    if (appPool) await appPool.end().catch(() => {});
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
