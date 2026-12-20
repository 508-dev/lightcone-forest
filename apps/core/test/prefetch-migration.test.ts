// The 0037 index must apply cleanly to a database that already has shared items.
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

test('0037 shared prefetch index applies to a database with existing rows', { timeout: 60_000 }, async () => {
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
    await migrateTo(owner, '0034_quotas');
    await scratch.query(`insert into lf.workspace(name,slug) values ('Index workspace','index-ws')`);
    const source = (await scratch.query(`insert into lf.source(kind,platform,key,scope,config)
      values ('rss','rss','index-feed','shared','{}'::jsonb) returning id`)).rows[0].id as string;
    await scratch.query(`insert into lf.item(source_id,source_platform,source_item_id,type,title,published_at)
      values ($1,'rss','index-item','article','Index item',now() - interval '1 hour')`, [source]);
    await migrate(owner);
    const index = await scratch.query(`select indexdef from pg_indexes where schemaname='lf' and indexname='item_shared_recent_idx'`);
    assert.equal(index.rows.length, 1);
    assert.match(index.rows[0].indexdef, /WHERE \(\(owner_workspace_id IS NULL\) AND \(thread_parent IS NULL\)\)/);
  } finally {
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
