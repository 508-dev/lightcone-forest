// 0047 adds hn_fetch_claim.refill_attempts to a 0046 database with existing claims: rows stay
// intact, existing days start at zero attempts, and forced RLS stays on.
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

test('0047 migrates a database with claims and adds refill_attempts', { timeout: 60000 }, async () => {
  const base = readConfig();
  const name = `lf_test_hn_refill_mig_${process.pid}_${randomBytes(4).toString('hex')}`;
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
    await migrateTo(owner, '0046_demo');

    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Existing workspace','existing-ws') returning id`)).rows[0].id as string;
    const user = (await scratch.query(`insert into lf.app_user(workspace_id,handle) values ($1,'reader') returning id`, [ws])).rows[0].id as string;
    const run = (await scratch.query(`insert into lf.pipeline_run(workspace_id,user_id,day,requested_steps,status)
      values ($1,$2,'2026-03-02',array['hn'],'running') returning id`, [ws, user])).rows[0].id as string;
    await scratch.query(`insert into lf.hn_fetch_claim(day,completed_at) values ('2026-03-01',now())`);
    await scratch.query(`insert into lf.hn_fetch_claim(day,run_id) values ('2026-03-02',$1)`, [run]);

    await migrate(owner);

    const rows = (await scratch.query(`select day, completed_at, run_id, refill_attempts
      from lf.hn_fetch_claim order by day`)).rows as Array<{ day: string; completed_at: Date | null; run_id: string | null; refill_attempts: number }>;
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.day, '2026-03-01');
    assert.ok(rows[0]!.completed_at);
    assert.equal(rows[0]!.refill_attempts, 0);
    assert.equal(rows[1]!.day, '2026-03-02');
    assert.equal(rows[1]!.completed_at, null);
    assert.equal(rows[1]!.run_id, run);
    assert.equal(rows[1]!.refill_attempts, 0);
    const forced = (await scratch.query(`select relforcerowsecurity from pg_class where oid='lf.hn_fetch_claim'::regclass`)).rows[0];
    assert.equal(forced.relforcerowsecurity, true, 'forced RLS stays on');
    await scratch.query(`update lf.hn_fetch_claim set refill_attempts = refill_attempts + 1 where day='2026-03-02'`);
    assert.equal((await scratch.query(`select refill_attempts from lf.hn_fetch_claim where day='2026-03-02'`)).rows[0].refill_attempts, 1);
  } finally {
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
