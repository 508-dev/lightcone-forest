// The 0035 console migration must leave an existing 0034 database intact, add the action log, and
// anonymise actor and target links (and the target's notes) when an account is deleted. Invented data only.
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

test('0035 migrates an existing 0034 database, adds the action log, and keeps existing rows', { timeout: 60000 }, async () => {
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
    await migrateTo(owner, '0034_quotas');

    // Realistic rows from before the console existed. The superuser connection bypasses RLS.
    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Existing workspace','existing-ws') returning id`)).rows[0].id as string;
    const actor = (await scratch.query(`insert into lf.app_user(workspace_id,handle,is_admin) values ($1,'operator',true) returning id`, [ws])).rows[0].id as string;
    const target = (await scratch.query(`insert into lf.app_user(workspace_id,handle) values ($1,'reader') returning id`, [ws])).rows[0].id as string;
    await scratch.query(`insert into lf.login_identity(user_id,email,normalized_email) values
      ($1,'operator@example.test','operator@example.test'), ($2,'reader@example.test','reader@example.test')`, [actor, target]);
    const source = (await scratch.query(`insert into lf.source(kind,platform,key,scope,config)
      values ('rss','rss','existing:rss','shared','{}'::jsonb) returning id`)).rows[0].id as string;
    await scratch.query(`insert into lf.subscription(workspace_id,source_id) values ($1,$2)`, [ws, source]);
    const item = (await scratch.query(`insert into lf.item(source_id,source_platform,source_item_id,type,title)
      values ($1,'rss','existing-item','article','Existing story') returning id`, [source])).rows[0].id as string;
    await scratch.query(`insert into lf.edition(workspace_id,kind,period,title,html,trace)
      values ($1,'daily','2026-01-01','Existing edition','<p>Existing</p>','{}'::jsonb)`, [ws]);
    const run = (await scratch.query(`insert into lf.pipeline_run(workspace_id,user_id,day,requested_steps,origin,status)
      values ($1,$2,'2026-01-01',array['build'],'schedule','done') returning id`, [ws, actor])).rows[0].id as string;
    await scratch.query(`insert into lf.pipeline_step(run_id,workspace_id,name,position,status)
      values ($1,$2,'build',0,'done')`, [run, ws]);
    await scratch.query(`insert into lf.edition_schedule(workspace_id,enabled,local_time,last_day,last_outcome,last_message,updated_by)
      values ($1,true,'06:00','2026-01-01','missed','Old message',$2)`, [ws, actor]);
    const before = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.subscription) as subscriptions,
      (select count(*)::int from lf.item) as items,
      (select count(*)::int from lf.edition) as editions,
      (select count(*)::int from lf.pipeline_run) as runs,
      (select count(*)::int from lf.edition_schedule) as schedules`)).rows[0];

    await migrate(owner);

    const after = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.subscription) as subscriptions,
      (select count(*)::int from lf.item) as items,
      (select count(*)::int from lf.edition) as editions,
      (select count(*)::int from lf.pipeline_run) as runs,
      (select count(*)::int from lf.edition_schedule) as schedules`)).rows[0];
    assert.deepEqual(after, before, 'existing rows are untouched');
    assert.equal((await scratch.query(`select title from lf.item where id=$1`, [item])).rows[0].title, 'Existing story');
    assert.equal((await scratch.query(`select last_outcome from lf.edition_schedule where workspace_id=$1`, [ws])).rows[0].last_outcome, 'missed');
    await scratch.query(`update lf.edition_schedule set last_outcome='suspended' where workspace_id=$1`, [ws]);
    assert.equal((await scratch.query(`select last_outcome from lf.edition_schedule where workspace_id=$1`, [ws])).rows[0].last_outcome, 'suspended');

    const forced = (await scratch.query(`select relname, relforcerowsecurity from pg_class
      where oid = 'lf.admin_action'::regclass`)).rows[0];
    assert.equal(forced.relforcerowsecurity, true, 'admin_action forces RLS');

    const action = (await scratch.query(`insert into lf.admin_action(actor_user_id,target_user_id,source,action,note,detail)
      values ($1,$2,'console','suspend','synthetic note','{"reason":"test"}'::jsonb) returning id,created_at`, [actor, target])).rows[0];
    assert.ok(action.id && action.created_at);

    // Account deletion clears actor and target links; the action and time stay.
    await scratch.query(`delete from lf.app_user where id=$1`, [actor]);
    let row = (await scratch.query(`select actor_user_id,target_user_id,action,note from lf.admin_action where id=$1`, [action.id])).rows[0];
    assert.equal(row.actor_user_id, null);
    assert.equal(row.target_user_id, target);
    assert.equal(row.action, 'suspend');
    assert.equal(row.note, 'synthetic note');
    await scratch.query(`delete from lf.app_user where id=$1`, [target]);
    row = (await scratch.query(`select actor_user_id,target_user_id,action,note from lf.admin_action where id=$1`, [action.id])).rows[0];
    assert.equal(row.target_user_id, null);
    assert.equal(row.action, 'suspend', 'the anonymised action stays');
    assert.equal(row.note, null, 'the free-text note of a deleted target is cleared');

    // lf_app cannot read or write the action log.
    appPool = createPool(config, config.app);
    const app = await appPool.connect();
    try {
      await app.query('begin');
      await app.query(`select set_config('lf.current_user_id', $1, true)`, [target]);
      await app.query(`select set_config('lf.current_workspace_id', $1, true)`, [ws]);
      await assert.rejects(app.query(`select id from lf.admin_action`), /permission denied/);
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
