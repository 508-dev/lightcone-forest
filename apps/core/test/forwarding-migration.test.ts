// The 0041 forwarding migration must add its tables to an existing 0040 database (signup tables included) with rows, keep every
// existing row intact, force row-level security on the new tables, and work for a workspace that
// already has newsletters (an IMAP connection, its source and items).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { readConfig } from '../src/config.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { migrate, migrateTo } from '../src/db/migrate.ts';
import { createAddress, resolveRecipient } from '../src/forwarding/address.ts';

const bootstrapSql = readFileSync(fileURLToPath(new URL('../src/db/bootstrap.sql', import.meta.url)), 'utf8');

test('0041 migrates a database with rows, adds the forwarding tables with forced RLS, and a workspace with IMAP newsletters can forward too', { timeout: 60000 }, async () => {
  const base = readConfig();
  const name = `lf_test_mig_${process.pid}_${randomBytes(4).toString('hex')}`;
  const adminPostgres = new Client({
    host: base.db.host, port: base.db.port, user: base.db.admin.user, password: base.db.admin.password, database: 'postgres',
  });
  let scratch: Client | undefined;
  let ownerPool: ReturnType<typeof createPool> | undefined;
  let systemPool: ReturnType<typeof createPool> | undefined;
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
    assert.equal((await scratch.query(`select to_regclass('lf.forwarding_address') as t`)).rows[0].t, null, 'not there before');

    // Realistic rows from before: two workspaces, a newsletter connection with its source and an item, a mail record.
    const workspaces: string[] = [];
    const users: string[] = [];
    for (const slug of ['has-imap', 'plain']) {
      const ws = (await scratch.query(`insert into lf.workspace(name,slug) values ($1,$2) returning id`, [`Existing ${slug}`, slug])).rows[0].id as string;
      const user = (await scratch.query(`insert into lf.app_user(workspace_id,handle,is_admin) values ($1,'reader',true) returning id`, [ws])).rows[0].id as string;
      await scratch.query(`insert into lf.membership(workspace_id,user_id,role) values ($1,$2,'owner')`, [ws, user]);
      workspaces.push(ws); users.push(user);
    }
    const mailSource = (await scratch.query(`insert into lf.source(kind,platform,key,scope,owner_workspace_id,config)
      values ('imap','email','newsletters','personal',$1,'{"title":"Newsletters"}'::jsonb) returning id`, [workspaces[0]])).rows[0].id as string;
    await scratch.query(`insert into lf.newsletter_connection(id,workspace_id,user_id,source_id,settings,secret)
      values (gen_random_uuid(),$1,$2,$3,'{"host":"mail.example.test","port":993,"user":"reader@example.test","folder":"INBOX","markSeen":true}'::jsonb,'synthetic-secret')`,
      [workspaces[0], users[0], mailSource]);
    await scratch.query(`insert into lf.item(source_id,source_platform,source_item_id,type,title,content_text,owner_workspace_id)
      values ($1,'email','existing-issue','article','Existing issue','Words',$2)`, [mailSource, workspaces[0]]);
    await scratch.query(`insert into lf.mail_send(workspace_id,user_id,recipient,kind,status) values ($1,$2,'reader@example.test','test','sent')`, [workspaces[0], users[0]]);
    // And what signup (0040) added: a verified and a self-registered login, a waitlist entry with its token,
    // a cap-hit counter, a signup request and the admin action that records an invitation.
    await scratch.query(`insert into lf.login_identity(user_id,email,normalized_email,password_hash,password_changed_at,email_verified_at,self_registered)
      values ($1,'reader@example.test','reader@example.test','scrypt$17$8$1$00$00',now(),'2025-01-02T03:04:05Z',false)`, [users[0]]);
    await scratch.query(`insert into lf.login_identity(user_id,email,normalized_email,password_hash,password_changed_at,self_registered)
      values ($1,'plain@example.test','plain@example.test','scrypt$17$8$1$00$00',now(),true)`, [users[1]]);
    const waiting = (await scratch.query(`insert into lf.waitlist_entry(email,removal_nonce,removal_token_hash)
      values ('waiting@example.test',gen_random_uuid(),$1) returning id`, ['a'.repeat(64)])).rows[0].id as string;
    await scratch.query(`insert into lf.setup_token(waitlist_entry_id,token_hash,purpose,expires_at)
      values ($1,$2,'waitlist_confirm',now()+interval '7 days')`, [waiting, 'b'.repeat(64)]);
    await scratch.query(`insert into lf.limit_hit(kind) values ('signup')`);
    await scratch.query(`insert into lf.signup_request(kind,email) values ('waitlist-join','waiting@example.test')`);
    await scratch.query(`insert into lf.admin_action(source,action,detail) values ('console','waitlist_invite','{}'::jsonb)`);
    const count = async () => (await scratch!.query(`select
      (select count(*)::int from lf.workspace) as workspaces, (select count(*)::int from lf.app_user) as users,
      (select count(*)::int from lf.source) as sources, (select count(*)::int from lf.item) as items,
      (select count(*)::int from lf.newsletter_connection) as connections, (select count(*)::int from lf.mail_send) as mail,
      (select count(*)::int from lf.login_identity) as logins, (select count(*)::int from lf.waitlist_entry) as waitlist,
      (select count(*)::int from lf.setup_token) as tokens, (select count(*)::int from lf.limit_hit) as limit_hits,
      (select count(*)::int from lf.signup_request) as signup_requests, (select count(*)::int from lf.admin_action) as admin_actions`)).rows[0];
    const before = await count();

    await migrate(owner);

    assert.deepEqual(await count(), before, 'existing rows are untouched');
    assert.equal((await scratch.query(`select to_regclass('lf.signup_request') as t`)).rows[0].t, 'signup_request', 'the signup tables are still there');
    const ran = (await scratch.query(`select name from kysely_migration order by name`)).rows.map(r => r.name as string);
    assert.ok(ran.indexOf('0041_forwarding') > ran.indexOf('0040_signup'), '0041 ran after 0040');
    assert.equal(ran[ran.length - 1], '0044_timezone_backfill');
    for (const table of ['forwarding_address', 'forwarding_message']) {
      const row: { relrowsecurity: boolean; relforcerowsecurity: boolean } = (await scratch.query(`select relrowsecurity, relforcerowsecurity from pg_class where oid = $1::regclass`, [`lf.${table}`])).rows[0];
      assert.deepEqual([row.relrowsecurity, row.relforcerowsecurity], [true, true], `${table} forces RLS`);
      assert.equal((await scratch.query(`select count(*)::int as n from lf.${table}`)).rows[0].n, 0);
    }

    systemPool = createPool(config, config.system);
    const system = createKysely(systemPool);
    // The workspace that already has newsletters keeps its source and its items, and gains an address on the same source.
    const address = await createAddress(system, workspaces[0]!, users[0]!);
    assert.equal(address.sourceId, mailSource);
    assert.equal((await scratch.query(`select count(*)::int as n from lf.source where owner_workspace_id = $1 and key = 'newsletters'`, [workspaces[0]])).rows[0].n, 1);
    assert.equal((await resolveRecipient(system, `${address.localPart}@in.example.net`, 'in.example.net'))?.workspaceId, workspaces[0]);
    // A workspace with no newsletters gets its source made.
    const plain = await createAddress(system, workspaces[1]!, users[1]!);
    assert.notEqual(plain.sourceId, mailSource);
    assert.notEqual(plain.localPart, address.localPart);
    // One address per workspace, a well-formed local part, and the message table needs its address.
    await assert.rejects(scratch.query(`insert into lf.forwarding_address(workspace_id,source_id,local_part) values ($1,$2,'abcdefghjkmnpqrstuvw')`, [workspaces[0], mailSource]), /unique|duplicate/);
    await assert.rejects(scratch.query(`insert into lf.forwarding_address(workspace_id,source_id,local_part) values ($1,$2,'0ILo')`, [workspaces[1], mailSource]), /check/);
    await assert.rejects(scratch.query(`insert into lf.forwarding_message(address_id,workspace_id,message_key,sender,subject)
      values (gen_random_uuid(),$1,'k','a','b')`, [workspaces[0]]), /foreign key/);

    // lf_app can read its own workspace's rows and nothing else, and write nothing.
    appPool = createPool(config, config.app);
    const app = await appPool.connect();
    try {
      await app.query('begin');
      await app.query(`select set_config('app.user_id', $1, true)`, [users[1]]);
      await app.query(`select set_config('app.workspace_id', $1, true)`, [workspaces[1]]);
      const visible = await app.query(`select workspace_id from lf.forwarding_address`);
      assert.deepEqual(visible.rows.map(r => r.workspace_id), [workspaces[1]]);
      await assert.rejects(app.query(`delete from lf.forwarding_address`), /permission denied/);
      await app.query('rollback');
    } finally { app.release(); }

    // Deleting a workspace takes its address with it.
    await scratch.query(`delete from lf.workspace where id = $1`, [workspaces[1]]);
    assert.equal((await scratch.query(`select count(*)::int as n from lf.forwarding_address where workspace_id = $1`, [workspaces[1]])).rows[0].n, 0);
  } finally {
    if (appPool) await appPool.end().catch(() => {});
    if (systemPool) await systemPool.end().catch(() => {});
    if (scratch) await scratch.end().catch(() => {});
    if (ownerPool) await ownerPool.end().catch(() => {});
    await adminPostgres.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await adminPostgres.end().catch(() => {});
  }
});
