// 0044 billing review migration on a populated 0043 database: adds the new columns with defaults
// and keeps existing billing rows intact. Invented data only.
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

test('0044 migrates a database with billing rows and preserves them', { timeout: 60000 }, async () => {
  const base = readConfig();
  const name = `lf_test_mig_${process.pid}_${randomBytes(4).toString('hex')}`;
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
    await migrateTo(owner, '0043_billing');

    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Billing review workspace','billing-review-ws') returning id`)).rows[0].id as string;
    const user = (await scratch.query(`insert into lf.app_user(workspace_id,handle,is_admin) values ($1,'reader',false) returning id`, [ws])).rows[0].id as string;
    await scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'owner')`, [ws, user]);
    await scratch.query(`insert into lf.workspace_billing(workspace_id, customer_id, subscription_id, subscription_status, current_period_end, grace_ends_at, comped_at, trial_ends_at)
      values ($1,'cus_review_fake','sub_review_fake','past_due','2027-01-01T00:00:00Z','2027-01-10T00:00:00Z',null,'2026-12-31T00:00:00Z')`, [ws]);
    const before = (await scratch.query(`select customer_id, subscription_id, subscription_status, current_period_end, grace_ends_at, comped_at, trial_ends_at
      from lf.workspace_billing where workspace_id=$1`, [ws])).rows[0];

    await migrate(owner);

    const after = (await scratch.query(`select customer_id, subscription_id, subscription_status, current_period_end, grace_ends_at, comped_at, trial_ends_at,
      cancel_at_period_end, subscription_created_at, subscription_ended_at, sync_seq
      from lf.workspace_billing where workspace_id=$1`, [ws])).rows[0];
    assert.deepEqual({
      customer_id: after.customer_id, subscription_id: after.subscription_id, subscription_status: after.subscription_status,
      current_period_end: new Date(after.current_period_end).toISOString(), grace_ends_at: new Date(after.grace_ends_at).toISOString(),
      comped_at: after.comped_at, trial_ends_at: new Date(after.trial_ends_at).toISOString(),
    }, {
      customer_id: before.customer_id, subscription_id: before.subscription_id, subscription_status: before.subscription_status,
      current_period_end: new Date(before.current_period_end).toISOString(), grace_ends_at: new Date(before.grace_ends_at).toISOString(),
      comped_at: before.comped_at, trial_ends_at: new Date(before.trial_ends_at).toISOString(),
    });
    assert.equal(after.cancel_at_period_end, false, 'new boolean defaults false');
    assert.equal(after.subscription_created_at, null);
    assert.equal(after.subscription_ended_at, null);
    assert.equal(after.sync_seq, 0, 'new sequence starts at zero');
    const forced = (await scratch.query(`select relforcerowsecurity from pg_class where oid='lf.workspace_billing'::regclass`)).rows[0].relforcerowsecurity;
    assert.equal(forced, true, 'forced RLS stays on');
  } finally {
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
