// The 0043 billing migration on a database with rows: adds workspace_billing and stripe_event,
// the hosted quota plan, new admin_action values and the billing-paused schedule outcome, without
// touching existing rows. Invented data only.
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

test('0043 migrates a database with rows, adds the hosted plan and keeps existing data intact', { timeout: 60000 }, async () => {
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
    await migrateTo(owner, '0042_edition_mail');

    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Existing billing workspace','existing-billing-ws') returning id`)).rows[0].id as string;
    const user = (await scratch.query(`insert into lf.app_user(workspace_id,handle,is_admin) values ($1,'reader',true) returning id`, [ws])).rows[0].id as string;
    await scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'owner')`, [ws, user]);
    await scratch.query(`insert into lf.login_identity(user_id,email,normalized_email,email_verified_at)
      values ($1,'reader@example.test','reader@example.test',now())`, [user]);
    const edition = (await scratch.query(`insert into lf.edition(workspace_id,kind,period,title,html,trace)
      values ($1,'daily','2025-01-01','Existing edition','<p>Existing</p>','{}'::jsonb) returning id`, [ws])).rows[0].id as string;
    await scratch.query(`insert into lf.edition_schedule(workspace_id,enabled,local_time,last_day,last_outcome)
      values ($1,true,'06:00','2025-01-01','missed')`, [ws]);
    const oldMail = (await scratch.query(`insert into lf.mail_send(workspace_id,user_id,recipient,kind,status,attempts)
      values ($1,$2,'reader@example.test','test','sent',1) returning id`, [ws, user])).rows[0].id as string;
    const before = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.login_identity) as logins,
      (select count(*)::int from lf.edition) as editions,
      (select count(*)::int from lf.mail_send) as mails,
      (select count(*)::int from lf.edition_schedule) as schedules`)).rows[0];
    const oldPlan = (await scratch.query(`select plan from lf.workspace where id=$1`, [ws])).rows[0].plan;

    await migrate(owner);

    const after = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.login_identity) as logins,
      (select count(*)::int from lf.edition) as editions,
      (select count(*)::int from lf.mail_send) as mails,
      (select count(*)::int from lf.edition_schedule) as schedules`)).rows[0];
    assert.deepEqual(after, before, 'existing rows are untouched');
    assert.equal((await scratch.query(`select title from lf.edition where id=$1`, [edition])).rows[0].title, 'Existing edition');
    assert.equal((await scratch.query(`select kind from lf.mail_send where id=$1`, [oldMail])).rows[0].kind, 'test');
    assert.equal((await scratch.query(`select plan from lf.workspace where id=$1`, [ws])).rows[0].plan, oldPlan, 'existing workspace plan unchanged');
    assert.equal((await scratch.query(`select last_outcome from lf.edition_schedule where workspace_id=$1`, [ws])).rows[0].last_outcome, 'missed');

    const hosted = (await scratch.query(`select limits from lf.quota_plan where name='hosted'`)).rows[0];
    assert.ok(hosted, 'hosted quota plan exists');
    assert.equal(hosted.limits.active_feeds, 200);
    assert.equal(hosted.limits.model_tokens_per_day, 200000);
    assert.equal((await scratch.query(`select limits from lf.quota_plan where name='default'`)).rows[0].limits.active_feeds, 200);

    for (const table of ['workspace_billing', 'stripe_event']) {
      const forcedRows: Array<{ relforcerowsecurity: boolean }> = (await scratch.query(`select relforcerowsecurity from pg_class where oid = $1::regclass`, [`lf.${table}`])).rows;
      assert.equal(forcedRows[0]?.relforcerowsecurity, true, `${table} has forced RLS`);
    }
    const billing = (await scratch.query(`insert into lf.workspace_billing(workspace_id, customer_id, subscription_id, subscription_status, current_period_end)
      values ($1,'cus_migration_fake','sub_migration_fake','active','2027-01-01T00:00:00Z')
      returning cancel_at_period_end, subscription_created_at, subscription_ended_at, sync_seq, applied_seq, customer_creation_seq`, [ws])).rows[0];
    assert.equal(billing.cancel_at_period_end, false, 'new boolean column defaults false');
    assert.equal(billing.subscription_created_at, null);
    assert.equal(billing.subscription_ended_at, null);
    assert.equal(billing.sync_seq, 0, 'sync sequence starts at zero');
    assert.equal(billing.applied_seq, 0, 'applied sequence starts at zero');
    assert.equal(billing.customer_creation_seq, 0, 'customer creation counter starts at zero');
    await scratch.query(`insert into lf.stripe_event(id) values ('evt_migration_fake')`);
    await scratch.query(`insert into lf.admin_action(source,action) values ('console','billing_comp')`);
    await scratch.query(`update lf.edition_schedule set last_outcome='billing-paused' where workspace_id=$1`, [ws]);

    appPool = createPool(config, config.app);
    const app = await appPool.connect();
    try {
      for (const table of ['workspace_billing', 'stripe_event']) {
        await app.query('begin');
        await app.query(`select set_config('app.user_id', $1, true)`, [user]);
        await app.query(`select set_config('app.workspace_id', $1, true)`, [ws]);
        await assert.rejects(app.query(`select * from lf.${table}`), /permission denied/);
        await app.query('rollback');
      }
    } finally { app.release(); }

    // A workspace deletion cascades its billing row.
    await scratch.query(`delete from lf.workspace where id=$1`, [ws]);
    assert.equal((await scratch.query(`select count(*)::int as n from lf.workspace_billing where workspace_id=$1`, [ws])).rows[0].n, 0);
  } finally {
    if (appPool) await appPool.end().catch(() => {});
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
