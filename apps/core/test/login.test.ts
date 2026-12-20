import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createLoginAuth, inviteUser, disableLogin, resetLink } from '../src/login-auth.ts';
import { hashPassword, verifyPassword, passwordError, needsRehash, DUMMY_HASH } from '../src/passwords.ts';
import { withSystem, withUserScope } from '../src/db/scope.ts';
import { scrypt, randomBytes } from 'node:crypto';
import { createUser, createWorkspace } from '../src/admin.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });
const password = 'a long synthetic password';

test('scrypt format, normalization, verification and password rules', async () => {
  const hash = await hashPassword('１２３４５６７８９０ab');
  assert.match(hash, /^scrypt\$17\$8\$1\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
  assert.equal(await verifyPassword('1234567890ab', hash), true);
  assert.equal(await verifyPassword('wrong', hash), false);
  assert.equal(needsRehash(hash), false);
  assert.equal(needsRehash(hash.replace('$17$', '$16$')), true);
  assert.equal(passwordError('123456789012', 'reader@example.test'), null);
  assert.ok(passwordError('short', 'reader@example.test'));
  assert.ok(passwordError('x'.repeat(257), 'reader@example.test'));
  assert.ok(passwordError('reader@example.test', 'reader@example.test'));
});

test('invite attaches the single existing user; setup is one-time; login, backoff, disable', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Login fixture', 'reader');
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, ' Reader@example.test '));
  const auth = createLoginAuth(t.systemDb);
  assert.ok(await auth.setupInfo(token));
  assert.ok(await auth.setupInfo(token));
  const created = await auth.finishSetup(token, password);
  assert.notEqual(typeof created, 'string');
  if (typeof created === 'string') throw new Error(created);
  assert.equal(created.session.userId, ws.userId);
  assert.equal(await auth.setupInfo(token), null);
  assert.equal(typeof await auth.finishSetup(token, password), 'string');
  assert.ok(await auth.resolve(created.token));
  assert.equal(await auth.login('reader@example.test', 'wrong'), null);
  assert.equal(await auth.login('reader@example.test', password), null);
  await sql`update login_identity set next_allowed_at=now()-interval '1 second' where user_id=${ws.userId}`.execute(t.systemDb);
  const signedIn = await auth.login('reader@example.test', password);
  assert.ok(signedIn);
  assert.notEqual(signedIn.token, created.token);
  // Disabling the last active instance admin is refused; this fixture tests ordinary account disabling.
  await sql`update app_user set is_admin=false where id=${ws.userId}`.execute(t.systemDb);
  await withSystem(t.systemDb, db => disableLogin(db, 'reader@example.test'));
  assert.equal(await auth.resolve(signedIn.token), null);
  assert.equal(await auth.login('reader@example.test', password), null);
});

test('unknown email performs a dummy verification', async () => {
  const observed: string[] = [];
  const auth = createLoginAuth(t.systemDb, async (_password, hash) => { observed.push(hash); return false; });
  assert.equal(await auth.login('missing@example.test', password), null);
  assert.deepEqual(observed, [DUMMY_HASH]);
});

test('reset expires, revokes sessions, and auth tables deny lf_app', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'Reset fixture', 'reader');
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, 'reset@example.test'));
  const auth = createLoginAuth(t.systemDb);
  const first = await auth.finishSetup(token, password);
  assert.notEqual(typeof first, 'string');
  if (typeof first === 'string') throw new Error(first);
  let reset = await withSystem(t.systemDb, db => resetLink(db, 'reset@example.test'));
  await sql`update setup_token set expires_at=now()-interval '1 second' where user_id=${ws.userId}`.execute(t.systemDb);
  assert.equal(await auth.setupInfo(reset), null);
  assert.equal(typeof await auth.finishSetup(reset, password), 'string');
  reset = await withSystem(t.systemDb, db => resetLink(db, 'reset@example.test'));
  assert.notEqual(typeof await auth.finishSetup(reset, password), 'string');
  assert.equal(await auth.resolve(first.token), null);
  for (const table of ['login_identity', 'user_session', 'setup_token']) {
    await assert.rejects(withUserScope(t.appDb, ws.userId, ws.workspaceId,
      db => sql.raw(`select * from ${table}`).execute(db)), /permission denied/);
  }
});

test('successful login upgrades an older scrypt hash', async () => {
  const ws=await createWorkspaceUser(t.systemDb,'Rehash fixture','reader');
  await withSystem(t.systemDb,db=>inviteUser(db,ws.slug,'rehash@example.test'));
  const salt=randomBytes(16);
  const key=await new Promise<Buffer>((resolve,reject)=>scrypt(password,salt,64,{N:2**16,r:8,p:1,maxmem:128*1024*1024},(err,key)=>err?reject(err):resolve(key)));
  const old=`scrypt$16$8$1$${salt.toString('hex')}$${key.toString('hex')}`;
  await sql`update login_identity set password_hash=${old} where user_id=${ws.userId}`.execute(t.systemDb);
  assert.ok(await createLoginAuth(t.systemDb).login('rehash@example.test',password));
  const stored=(await sql<{password_hash:string}>`select password_hash from login_identity where user_id=${ws.userId}`.execute(t.systemDb)).rows[0]!.password_hash;
  assert.equal(needsRehash(stored),false);assert.equal(await verifyPassword(password,stored),true);
});

test('backoff doubles to fifteen minutes, then success clears it',async()=>{
  const ws=await createWorkspaceUser(t.systemDb,'Backoff fixture','reader');
  const token=await withSystem(t.systemDb,db=>inviteUser(db,ws.slug,'backoff@example.test'));
  const auth=createLoginAuth(t.systemDb);await auth.finishSetup(token,password);
  for(const [count,expected] of [[0,1],[1,2],[2,4],[10,900],[20,900]]) {
    await sql`update login_identity set failed_attempts=${count},next_allowed_at=null where user_id=${ws.userId}`.execute(t.systemDb);
    await auth.login('backoff@example.test','wrong');
    const row=(await sql<{seconds:number}>`select extract(epoch from next_allowed_at-updated_at)::float as seconds from login_identity where user_id=${ws.userId}`.execute(t.systemDb)).rows[0]!;
    assert.equal(row.seconds,expected);
  }
  await sql`update login_identity set next_allowed_at=null where user_id=${ws.userId}`.execute(t.systemDb);
  assert.ok(await auth.login('backoff@example.test',password));
  const row=(await sql<{failed_attempts:number;next_allowed_at:Date|null}>`select failed_attempts,next_allowed_at from login_identity where user_id=${ws.userId}`.execute(t.systemDb)).rows[0]!;
  assert.equal(row.failed_attempts,0);assert.equal(row.next_allowed_at,null);
});

test('invite creates an owner when no unclaimed user or multiple unclaimed users exist',async()=>{
  for(const count of [0,2]) {
    const ws=await withSystem(t.systemDb,async db=>{
      const ws=await createWorkspace(db,`Invite branch ${count}`);
      for(let i=0;i<count;i++)await createUser(db,ws.slug,`reader-${i}`);
      return ws;
    });
    const email=`invite-${count}@example.test`;
    await withSystem(t.systemDb,db=>inviteUser(db,ws.slug,email));
    const rows=(await sql<{role:string}>`select m.role from membership m join login_identity l on l.user_id=m.user_id where l.normalized_email=${email}`.execute(t.systemDb)).rows;
    assert.deepEqual(rows,[{role:'owner'}]);
    await assert.rejects(withSystem(t.systemDb,db=>inviteUser(db,ws.slug,email)),/already exists/);
  }
});
