// The 0034 migration must work on a non-empty 0033 database: forced RLS hides rows from the owner's
// backfill update unless the migration lifts it, exactly like subscription.added_at. Invented data only.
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

test('0034 migrates existing pipeline runs, subscriptions, usage and workspaces under forced RLS', { timeout: 60000 }, async () => {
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

    const config = { ...base.db, database: name };
    ownerPool = createPool(config, config.owner);
    const owner = createKysely(ownerPool);
    await migrateTo(owner, '0033_work_claims');

    // Real rows that existed before quotas. The superuser seed connection bypasses RLS, as the old app did.
    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Legacy workspace','legacy-ws') returning id`)).rows[0].id as string;
    const user = (await scratch.query(`insert into lf.app_user(workspace_id,handle) values ($1,'legacy-reader') returning id`, [ws])).rows[0].id as string;
    const source = (await scratch.query(`insert into lf.source(kind,platform,key,scope,config)
      values ('rss','rss','legacy:rss','shared','{}'::jsonb) returning id`)).rows[0].id as string;
    await scratch.query(`insert into lf.subscription(workspace_id,source_id,created_at)
      values ($1,$2,'2026-01-02T03:04:05.000Z')`, [ws, source]);
    await scratch.query(`insert into lf.pipeline_run(workspace_id,user_id,day,requested_steps,status,created_at,finished_at)
      values ($1,$2,'2026-01-01',array['build'],'done','2026-01-01T06:00:00.000Z','2026-01-01T06:05:00.000Z')`, [ws, user]);
    await scratch.query(`insert into lf.llm_usage(workspace_id,feature,model,input_tokens,output_tokens,created_at)
      values ($1,'article_summary','legacy-model',123,45,'2026-01-01T06:01:00.000Z')`, [ws]);
    await scratch.query(`insert into lf.llm_usage(workspace_id,feature,model,input_tokens,output_tokens,created_at)
      values (null,'article_summary','legacy-model',10,5,'2026-01-01T06:02:00.000Z')`);

    await migrate(owner);

    const run = (await scratch.query(`select origin, requested_steps, day from lf.pipeline_run`)).rows[0];
    assert.equal(run.origin, 'schedule', 'pre-migration runs are backfilled and do not count as manual');
    assert.deepEqual(run.requested_steps, ['build']);
    assert.equal(run.day, '2026-01-01');
    const subscription = (await scratch.query(`select added_at from lf.subscription`)).rows[0];
    assert.equal(new Date(subscription.added_at).toISOString(), '2026-01-02T03:04:05.000Z');
    const workspace = (await scratch.query(`select plan from lf.workspace where id=$1`, [ws])).rows[0];
    assert.equal(workspace.plan, 'default');
    const plan = (await scratch.query(`select limits from lf.quota_plan where name='default'`)).rows[0];
    assert.equal(plan.limits.active_feeds, 200);
    assert.equal(plan.limits.model_tokens_per_day, 200000);
    const usage = (await scratch.query(`select workspace_id, input_tokens, output_tokens, estimated from lf.llm_usage order by input_tokens`)).rows;
    assert.equal(usage.length, 2);
    assert.deepEqual(usage.map(row => [row.workspace_id, row.input_tokens, row.output_tokens, row.estimated]), [
      [null, 10, 5, false], [ws, 123, 45, false],
    ]);
    assert.ok((await scratch.query(`select to_regclass('lf.quota_exclusion') as t`)).rows[0].t);
    const forced = (await scratch.query(`select relname, relforcerowsecurity from pg_class
      where oid in ('lf.pipeline_run'::regclass, 'lf.subscription'::regclass, 'lf.quota_exclusion'::regclass) order by relname`)).rows;
    assert.ok(forced.every(row => row.relforcerowsecurity === true), 'forced RLS is restored after both backfills');
  } finally {
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
