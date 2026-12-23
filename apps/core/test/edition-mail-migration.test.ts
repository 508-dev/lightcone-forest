// The 0042 edition mail migration adds edition.data, the account opt-in columns and the
// mail_send edition link to an existing database with rows, keeping every row intact.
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

test('0042 migrates a database with rows and enforces one edition send per account', { timeout: 60000 }, async () => {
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
    await migrateTo(owner, '0040_signup');

    const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ('Existing edition workspace','existing-edition-ws') returning id`)).rows[0].id as string;
    const user = (await scratch.query(`insert into lf.app_user(workspace_id,handle,is_admin) values ($1,'reader',true) returning id`, [ws])).rows[0].id as string;
    await scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'owner')`, [ws, user]);
    await scratch.query(`insert into lf.login_identity(user_id,email,normalized_email,email_verified_at)
      values ($1,'reader@example.test','reader@example.test',now())`, [user]);
    const edition = (await scratch.query(`insert into lf.edition(workspace_id,kind,period,title,html,trace)
      values ($1,'daily','2025-01-01','Existing edition','<p>Existing</p>','{}'::jsonb) returning id`, [ws])).rows[0].id as string;
    const oldMail = (await scratch.query(`insert into lf.mail_send(workspace_id,user_id,recipient,kind,status,attempts)
      values ($1,$2,'reader@example.test','test','sent',1) returning id`, [ws, user])).rows[0].id as string;
    const before = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.login_identity) as logins,
      (select count(*)::int from lf.edition) as editions,
      (select count(*)::int from lf.mail_send) as mails`)).rows[0];

    await migrate(owner);

    const after = (await scratch.query(`select
      (select count(*)::int from lf.workspace) as workspaces,
      (select count(*)::int from lf.login_identity) as logins,
      (select count(*)::int from lf.edition) as editions,
      (select count(*)::int from lf.mail_send) as mails`)).rows[0];
    assert.deepEqual(after, before, 'existing rows are untouched');
    assert.equal((await scratch.query(`select title, data from lf.edition where id=$1`, [edition])).rows[0].title, 'Existing edition');
    assert.equal((await scratch.query(`select data from lf.edition where id=$1`, [edition])).rows[0].data, null, 'old editions have no data');
    const identity = (await scratch.query(`select edition_mail_enabled, edition_mail_error_code, edition_mail_error_at
      from lf.login_identity where user_id=$1`, [user])).rows[0];
    assert.deepEqual(identity, { edition_mail_enabled: false, edition_mail_error_code: null, edition_mail_error_at: null });
    const old = (await scratch.query(`select kind, edition_id from lf.mail_send where id=$1`, [oldMail])).rows[0];
    assert.deepEqual(old, { kind: 'test', edition_id: null });

    await scratch.query(`update lf.edition set data = '{"day":"2025-01-01","leads":[]}'::jsonb where id=$1`, [edition]);
    assert.equal((await scratch.query(`select data->>'day' as day from lf.edition where id=$1`, [edition])).rows[0].day, '2025-01-01');

    await scratch.query(`insert into lf.mail_send(workspace_id,user_id,edition_id,recipient,kind,status,attempts)
      values ($1,$2,$3,'reader@example.test','edition','queued',0)`, [ws, user, edition]);
    await assert.rejects(
      scratch.query(`insert into lf.mail_send(workspace_id,user_id,edition_id,recipient,kind,status,attempts)
        values ($1,$2,$3,'reader@example.test','edition','queued',0)`, [ws, user, edition]),
      /mail_send_edition_once_idx/,
      'one edition send per account and edition',
    );
    await assert.rejects(
      scratch.query(`insert into lf.mail_send(workspace_id,user_id,recipient,kind,status,attempts)
        values ($1,$2,'reader@example.test','edition','queued',0)`, [ws, user]),
      /mail_send_edition_check/,
      'edition mail needs an edition id',
    );
    await assert.rejects(
      scratch.query(`insert into lf.mail_send(workspace_id,user_id,edition_id,recipient,kind,status,attempts)
        values ($1,$2,$3,'reader@example.test','test','queued',0)`, [ws, user, edition]),
      /mail_send_edition_check/,
      'other mail kinds cannot carry an edition id',
    );

    appPool = createPool(config, config.app);
    const app = await appPool.connect();
    try {
      await app.query('begin');
      await app.query(`select set_config('app.user_id', $1, true)`, [user]);
      await app.query(`select set_config('app.workspace_id', $1, true)`, [ws]);
      assert.equal((await app.query(`select data->>'day' as day from lf.edition where id=$1`, [edition])).rows[0].day, '2025-01-01');
      await assert.rejects(app.query(`select edition_mail_enabled from lf.login_identity`), /permission denied/);
      await app.query('rollback');
      await app.query('begin');
      await app.query(`select set_config('app.user_id', $1, true)`, [user]);
      await app.query(`select set_config('app.workspace_id', $1, true)`, [ws]);
      await assert.rejects(app.query(`select edition_id from lf.mail_send`), /permission denied/);
      await app.query('rollback');
    } finally { app.release(); }

    // Deleting an edition that has send rows cascades those rows; other mail records stay.
    await scratch.query(`delete from lf.edition where id=$1`, [edition]);
    assert.equal((await scratch.query(`select count(*)::int as n from lf.mail_send where edition_id=$1`, [edition])).rows[0].n, 0);
    assert.equal((await scratch.query(`select count(*)::int as n from lf.mail_send where id=$1`, [oldMail])).rows[0].n, 1);

    // Deleting a whole workspace that still has edition send rows also cascades them.
    const ws2 = (await scratch.query(`insert into lf.workspace(name,slug) values ('Cascade workspace','cascade-ws') returning id`)).rows[0].id as string;
    const user2 = (await scratch.query(`insert into lf.app_user(workspace_id,handle,is_admin) values ($1,'reader2',false) returning id`, [ws2])).rows[0].id as string;
    await scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'owner')`, [ws2, user2]);
    await scratch.query(`insert into lf.login_identity(user_id,email,normalized_email,email_verified_at) values ($1,'second@example.test','second@example.test',now())`, [user2]);
    const edition2 = (await scratch.query(`insert into lf.edition(workspace_id,kind,period,title,html,trace,data)
      values ($1,'daily','2025-01-02','Second edition','<p>Second</p>','{}'::jsonb,'{"day":"2025-01-02"}'::jsonb) returning id`, [ws2])).rows[0].id as string;
    await scratch.query(`insert into lf.mail_send(workspace_id,user_id,edition_id,recipient,kind,status,attempts)
      values ($1,$2,$3,'second@example.test','edition','sent',1)`, [ws2, user2, edition2]);
    await scratch.query(`delete from lf.workspace where id=$1`, [ws2]);
    assert.equal((await scratch.query(`select count(*)::int as n from lf.mail_send where workspace_id=$1`, [ws2])).rows[0].n, 0);
    assert.equal((await scratch.query(`select count(*)::int as n from lf.edition where id=$1`, [edition2])).rows[0].n, 0);
  } finally {
    if (appPool) await appPool.end().catch(() => {});
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
