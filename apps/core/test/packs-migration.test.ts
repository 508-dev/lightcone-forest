// The 0037 migration adds a nullable pack_id column to subscription. It changes no rows, but it must
// still migrate a database that already has subscriptions under forced RLS without disturbing them.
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

test('0037 migrates subscriptions with rows under forced RLS', { timeout: 60000 }, async () => {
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
    await migrateTo(owner, '0035_console');

    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Pack workspace','pack-ws') returning id`)).rows[0].id as string;
    const source = (await scratch.query(`insert into lf.source(kind,platform,key,scope,config)
      values ('rss','rss','pack:rss','shared','{"url":"https://example.test/feed","title":"Fixture"}'::jsonb) returning id`)).rows[0].id as string;
    await scratch.query(`insert into lf.subscription(workspace_id,source_id,folder,folder_order)
      values ($1,$2,'Science',2)`, [ws, source]);

    await migrate(owner);

    const rows = (await scratch.query(`select folder, folder_order, pack_id, ended_at from lf.subscription`)).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].folder, 'Science');
    assert.equal(rows[0].folder_order, 2);
    assert.equal(rows[0].pack_id, null);
    assert.equal(rows[0].ended_at, null);
    assert.ok((await scratch.query(`select to_regclass('lf.subscription') as t`)).rows[0].t);
    const forced = (await scratch.query(`select relforcerowsecurity from pg_class where oid='lf.subscription'::regclass`)).rows[0];
    assert.equal(forced.relforcerowsecurity, true, 'forced RLS stays on');
  } finally {
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
