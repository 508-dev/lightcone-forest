// 0040 migrates a 0039 database with rows: existing accounts become verified, self-serve columns
// default safely, waitlist_entry forces RLS and lf_app cannot read it, and new token/action kinds work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { readConfig } from '../src/config.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { migrate, migrateTo } from '../src/db/migrate.ts';
import { inviteUser } from '../src/login-auth.ts';

const bootstrapSql = readFileSync(fileURLToPath(new URL('../src/db/bootstrap.sql', import.meta.url)), 'utf8');

test('0040 migrates a database with rows, backfills verified accounts, and protects the waitlist', { timeout: 60000 }, async () => {
  const base = readConfig();
  const name = `lf_test_mig_${process.pid}_${randomBytes(4).toString('hex')}`;
  const adminPostgres = new Client({
    host: base.db.host, port: base.db.port, user: base.db.admin.user, password: base.db.admin.password, database: 'postgres',
  });
  let scratch: Client | undefined;
  let ownerPool: ReturnType<typeof createPool> | undefined;
  let appPool: ReturnType<typeof createPool> | undefined;
  let systemPool: ReturnType<typeof createPool> | undefined;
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
    await migrateTo(owner, '0039_mail');

    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Existing signup workspace','existing-signup-ws') returning id`)).rows[0].id as string;
    const user = (await scratch.query(`insert into lf.app_user(workspace_id,handle,is_admin) values ($1,'reader',true) returning id`, [ws])).rows[0].id as string;
    await scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'owner')`, [ws, user]);
    await scratch.query(`insert into lf.login_identity(user_id,email,normalized_email,password_hash,password_changed_at,created_at)
      values ($1,'existing@example.test','existing@example.test','scrypt$17$8$1$00$00',now(),'2025-01-02T03:04:05Z')`, [user]);
    await scratch.query(`insert into lf.setup_token(user_id,token_hash,purpose) values ($1,$2,'reset')`, [user, '1'.repeat(64)]);
    const before = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.login_identity) as logins,
      (select count(*)::int from lf.setup_token) as tokens`)).rows[0];

    await migrate(owner);

    const after = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.login_identity) as logins,
      (select count(*)::int from lf.setup_token) as tokens`)).rows[0];
    assert.deepEqual(after, before, 'existing rows are untouched');
    const identity = (await scratch.query(`select email_verified_at, self_registered, last_verification_mail_at from lf.login_identity where user_id=$1`, [user])).rows[0];
    assert.ok(identity.email_verified_at, 'existing account is backfilled as verified');
    assert.equal(new Date(identity.email_verified_at).toISOString(), '2025-01-02T03:04:05.000Z');
    assert.equal(identity.self_registered, false);
    assert.equal(identity.last_verification_mail_at, null);
    assert.equal((await scratch.query(`select purpose from lf.setup_token where user_id=$1`, [user])).rows[0].purpose, 'reset');

    const waitlist = (await scratch.query(`select relname, relforcerowsecurity from pg_class where oid = 'lf.waitlist_entry'::regclass`)).rows[0];
    assert.equal(waitlist.relforcerowsecurity, true, 'waitlist_entry forces RLS');
    const entry = (await scratch.query(`insert into lf.waitlist_entry(email, removal_nonce, removal_token_hash)
      values ('waiting@example.test',$1,$2) returning id`, ['00000000-0000-0000-0000-000000000000', 'a'.repeat(64)])).rows[0].id as string;
    const token = (await scratch.query(`insert into lf.setup_token(waitlist_entry_id, token_hash, purpose, expires_at)
      values ($1,$2,'waitlist_confirm',now()+interval '7 days') returning id`, [entry, 'b'.repeat(64)]));
    assert.ok(token.rows[0].id);
    await assert.rejects(scratch.query(`insert into lf.setup_token(user_id, waitlist_entry_id, token_hash, purpose)
      values ($1,$2,$3,'waitlist_confirm')`, [user, entry, 'c'.repeat(64)]), /setup_token_subject_check/);
    await assert.rejects(scratch.query(`insert into lf.setup_token(waitlist_entry_id, token_hash, purpose)
      values (null,$1,'verify')`, ['d'.repeat(64)]), /setup_token_subject_check/);
    await scratch.query(`insert into lf.admin_action(source, action, detail) values ('console','waitlist_invite','{}'::jsonb)`);
    await scratch.query(`insert into lf.admin_action(source, action, detail) values ('cli','waitlist_remove','{}'::jsonb)`);
    const limitHit = (await scratch.query(`select relname, relforcerowsecurity from pg_class where oid = 'lf.limit_hit'::regclass`)).rows[0];
    assert.equal(limitHit.relforcerowsecurity, true, 'limit_hit forces RLS');
    await scratch.query(`insert into lf.limit_hit(kind, count) values ('signup-cap', 1)`);
    const signupRequest = (await scratch.query(`select relname, relforcerowsecurity from pg_class where oid = 'lf.signup_request'::regclass`)).rows[0];
    assert.equal(signupRequest.relforcerowsecurity, true, 'signup_request forces RLS');
    await scratch.query(`insert into lf.signup_request(kind, email) values ('password-reset', 'pending@example.test')`);

    // CLI-created accounts count as verified too.
    systemPool = createPool(config, config.system);
    const systemDb = createKysely(systemPool);
    const invite = await inviteUser(systemDb, 'existing-signup-ws', 'cli-created@example.test');
    assert.ok(invite);
    const cliIdentity = (await scratch.query(`select email_verified_at, self_registered from lf.login_identity where normalized_email='cli-created@example.test'`)).rows[0];
    assert.ok(cliIdentity.email_verified_at, 'CLI-created account is verified');
    assert.equal(cliIdentity.self_registered, false);

    // lf_app cannot read the waitlist.
    appPool = createPool(config, config.app);
    const app = await appPool.connect();
    try {
      await app.query('begin');
      await app.query(`select set_config('app.user_id', $1, true)`, [user]);
      await app.query(`select set_config('app.workspace_id', $1, true)`, [ws]);
      await assert.rejects(app.query(`select email from lf.waitlist_entry`), /permission denied/);
      await app.query('rollback');
      await app.query('begin');
      await app.query(`select set_config('app.user_id', $1, true)`, [user]);
      await app.query(`select set_config('app.workspace_id', $1, true)`, [ws]);
      await assert.rejects(app.query(`select kind from lf.limit_hit`), /permission denied/);
      await app.query('rollback');
      await app.query('begin');
      await app.query(`select set_config('app.user_id', $1, true)`, [user]);
      await app.query(`select set_config('app.workspace_id', $1, true)`, [ws]);
      await assert.rejects(app.query(`select email from lf.signup_request`), /permission denied/);
      await app.query('rollback');
    } finally { app.release(); }
  } finally {
    if (appPool) await appPool.end().catch(() => {});
    if (systemPool) await systemPool.end().catch(() => {});
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
