// 0045 adds consent_record to a 0044 database with rows: existing accounts and settings stay intact,
// the table forces RLS, lf_app cannot read it, and deleting an account removes its consent rows.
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

test('0045 migrates a database with rows, leaves accounts and settings intact, and protects consent records', { timeout: 60000 }, async () => {
  const base = readConfig();
  const name = `lf_test_consent_mig_${process.pid}_${randomBytes(4).toString('hex')}`;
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
    await migrateTo(owner, '0044_timezone_backfill');

    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Existing consent workspace','existing-consent-ws') returning id`)).rows[0].id as string;
    const user = (await scratch.query(`insert into lf.app_user(workspace_id,handle,is_admin) values ($1,'reader',true) returning id`, [ws])).rows[0].id as string;
    await scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'owner')`, [ws, user]);
    await scratch.query(`insert into lf.login_identity(user_id,email,normalized_email,password_hash,password_changed_at,created_at)
      values ($1,'existing-consent@example.test','existing-consent@example.test','scrypt$17$8$1$00$00',now(),'2025-01-02T03:04:05Z')`, [user]);
    await scratch.query(`insert into lf.workspace_setting(workspace_id,key,value) values ($1,'edition.timezone','"Europe/London"'::jsonb)`, [ws]);
    await scratch.query(`insert into lf.instance_setting(key,value) values ('legal',$1::jsonb)`,
      [JSON.stringify({ terms: { version: '2026-12-01', url: 'https://terms.example.test/' }, privacy: { version: '2026-12-01', url: 'https://privacy.example.test/' } })]);
    const before = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.login_identity) as logins,
      (select count(*)::int from lf.workspace_setting) as settings`)).rows[0];

    await migrate(owner);

    const after = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.login_identity) as logins,
      (select count(*)::int from lf.workspace_setting) as settings`)).rows[0];
    assert.deepEqual(after, before, 'existing rows are untouched');
    const legal = (await scratch.query(`select value from lf.instance_setting where key='legal'`)).rows[0]!.value;
    assert.equal(legal.terms.version, '2026-12-01');

    const table = (await scratch.query(`select relname, relforcerowsecurity from pg_class where oid = 'lf.consent_record'::regclass`)).rows[0];
    assert.equal(table.relforcerowsecurity, true, 'consent_record forces RLS');
    await scratch.query(`insert into lf.consent_record(user_id, document, version, accepted_at)
      values ($1,'terms','2026-12-01','2026-12-02T03:04:05Z'), ($1,'privacy','2026-12-01','2026-12-02T03:04:05Z')`, [user]);
    await assert.rejects(scratch.query(`insert into lf.consent_record(user_id, document, version) values ($1,'marketing','v1')`, [user]),
      /consent_record_document_check/);
    await assert.rejects(scratch.query(`insert into lf.consent_record(user_id, document, version) values ($1,'terms','')`, [user]),
      /consent_record_version_check/);
    await assert.rejects(scratch.query(`insert into lf.consent_record(user_id, document, version) values ($1,'terms','2026-12-01')`, [user]),
      /duplicate key|unique constraint/);

    // lf_app cannot read or write consent records.
    appPool = createPool(config, config.app);
    const app = await appPool.connect();
    try {
      await app.query('begin');
      await app.query(`select set_config('app.user_id', $1, true)`, [user]);
      await app.query(`select set_config('app.workspace_id', $1, true)`, [ws]);
      await assert.rejects(app.query(`select version from lf.consent_record`), /permission denied/);
      await app.query('rollback');
    } finally { app.release(); }

    // Deleting the account cascades to its consent records.
    await scratch.query(`delete from lf.app_user where id = $1`, [user]);
    assert.equal((await scratch.query(`select count(*)::int as n from lf.consent_record`)).rows[0].n, 0);
  } finally {
    if (appPool) await appPool.end().catch(() => {});
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
