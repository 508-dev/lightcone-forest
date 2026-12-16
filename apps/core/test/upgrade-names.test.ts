import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client, Pool } from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { readConfig, checkBindAddress, type DbConfig } from '../src/config.ts';
import { readEnrichConfig } from '../src/enrich/config.ts';
import { applyLegacyEnv, legacyEnv, withLegacyEnv } from '../src/env.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { migrate, migrationsPending } from '../src/db/migrate.ts';
import { migrateGraphileWorker } from '../src/db/graphile.ts';
import { withUserScope } from '../src/db/scope.ts';
import { LINK_SECRET_NOTE, linkSecretWarning, renamedBeforeRelease, renamedSearchPath, upgradeNames, UpgradeRefused, type DbNames } from '../src/db/upgrade-names.ts';
import { resolveToken } from '../src/auth.ts';
import { getSetting, setSetting } from '../src/edition/settings.ts';
import type { Database } from '../src/db/types.ts';
import { createWorkspaceUser, makeToken, setupTestDb, teardownTestDb } from './helpers.ts';

test('LF_ names are read, and an old GF_ name is used only when the LF_ name is unset', () => {
  const env = { GF_HOST: '127.0.0.2', GF_DB_NAME: 'gf', LF_DB_NAME: 'mine', GF_LLM_MODEL: 'old-model', LF_PORT: '1234' };
  const config = readConfig(env);
  assert.equal(config.host, '127.0.0.2');
  assert.equal(config.db.database, 'mine');
  assert.equal(config.port, 1234);
  assert.equal(readEnrichConfig(env).articleSummary.model, 'old-model');
  assert.deepEqual(legacyEnv(env), { used: ['GF_HOST', 'GF_LLM_MODEL'], ignored: ['GF_DB_NAME'] });
  assert.equal(withLegacyEnv({ LF_HOST: 'x' }).LF_HOST, 'x');
  assert.equal(readConfig({}).db.database, 'lightcone');
  assert.equal(readConfig({}).db.owner.user, 'lf_owner');
  assert.throws(() => checkBindAddress(readConfig({ LF_HOST: '0.0.0.0' }), {}), /LF_ALLOW_NON_LOOPBACK/);
  assert.match(checkBindAddress(readConfig({ LF_HOST: '0.0.0.0' }), { GF_ALLOW_NON_LOOPBACK: '1' }) ?? '', /WARNING/);
});

test('applyLegacyEnv fills LF_ names and warns once, listing the old names in use', () => {
  const warnings: string[] = [];
  const env: NodeJS.ProcessEnv = { GF_SECRETS_KEY: 'k', GF_JOBS: 'off', LF_HOST: '127.0.0.1', GF_HOST: '127.0.0.3' };
  const warning = applyLegacyEnv(env, (m) => warnings.push(m));
  assert.equal(warnings.length, 1);
  assert.equal(warning, warnings[0]);
  assert.match(warning!, /old environment names in use: GF_JOBS, GF_SECRETS_KEY\b/);
  assert.match(warning!, /Rename them to LF_JOBS, LF_SECRETS_KEY/);
  assert.match(warning!, /Ignored because the LF_ name is also set: GF_HOST/);
  assert.equal(env.LF_SECRETS_KEY, 'k');
  assert.equal(env.LF_JOBS, 'off');
  assert.equal(env.LF_HOST, '127.0.0.1');
  assert.equal(applyLegacyEnv({ LF_HOST: 'x' }, (m) => warnings.push(m)), null);
  assert.equal(warnings.length, 1, 'no warning without old names');
});

test('search_path settings are rewritten element by element', () => {
  assert.deepEqual(renamedSearchPath('search_path=gf, public', 'gf', 'lf'), ['lf', 'public']);
  assert.deepEqual(renamedSearchPath('search_path="gf", public', 'gf', 'lf'), ['lf', 'public']);
  assert.equal(renamedSearchPath('search_path=lf, public', 'gf', 'lf'), null);
  assert.equal(renamedSearchPath('work_mem=4MB', 'gf', 'lf'), null);
});

/*
 * Roles are cluster-wide, and the development cluster also holds a real
 * gf-named database. So this test never touches gf_* or lf_* roles: it builds
 * a database with the old layout under per-run role names, by rewriting the
 * bootstrap and the migrations' SQL text, and renames those.
 */
const bootstrapSql = readFileSync(fileURLToPath(new URL('../src/db/bootstrap.sql', import.meta.url)), 'utf8');

function names(prefix: string, schema: string): DbNames {
  return { schema, owner: `${prefix}_owner`, app: `${prefix}_app`, system: `${prefix}_system` };
}

function toOld(from: DbNames) {
  return (text: string) => text
    .replace(/\blf_(owner|app|system)\b/g, (_, key: 'owner' | 'app' | 'system') => from[key])
    .replace(/\blf\b/g, from.schema);
}

/** A pool whose clients rewrite every SQL text before sending it. */
function rewritingPool(pool: Pool, rewrite: (text: string) => string) {
  return {
    options: pool.options,
    end: () => pool.end(),
    connect: async () => {
      const client = await pool.connect();
      return new Proxy(client, {
        get(target, prop) {
          if (prop === 'query') {
            return (text: unknown, ...rest: unknown[]) =>
              (target.query as (...a: unknown[]) => unknown)(typeof text === 'string' ? rewrite(text) : text, ...rest);
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
}

function dbConfig(base: DbConfig, database: string, roles: DbNames, passwords: Record<'owner' | 'app' | 'system', string>): DbConfig {
  return {
    ...base,
    database,
    owner: { user: roles.owner, password: passwords.owner },
    app: { user: roles.app, password: passwords.app },
    system: { user: roles.system, password: passwords.system },
  };
}

async function adminClient(base: DbConfig, database: string): Promise<Client> {
  const client = new Client({ host: base.host, port: base.port, user: base.admin.user, password: base.admin.password, database });
  await client.connect();
  return client;
}

const SNAPSHOT = `select json_build_object(
  'schemas', (select json_agg(nspname order by nspname) from pg_namespace where nspname !~ '^pg_' and nspname <> 'information_schema'),
  'roles', (select json_agg(json_build_object('name', r.rolname, 'password', r.rolpassword,
     'config', (select setconfig from pg_db_role_setting s where s.setrole = r.oid and s.setdatabase = 0)) order by r.rolname)
     from pg_authid r where r.rolname = any($1::text[])),
  'policies', (select json_agg(json_build_object('t', tablename, 'p', policyname, 'roles', roles, 'q', qual, 'c', with_check) order by tablename, policyname) from pg_policies),
  'acl', (select json_agg(json_build_object('r', c.oid::regclass::text, 'owner', c.relowner::regrole::text, 'acl', c.relacl::text) order by c.oid::regclass::text)
     from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('lf', 'graphile_worker')),
  'functions', (select json_agg(p.oid::regprocedure::text order by 1) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'lf')
) as snapshot`;

test('lf upgrade-names renames an old-named database in place, keeps it working, and a second run changes nothing', async () => {
  const base = readConfig().db;
  const run = randomBytes(4).toString('hex');
  const from = names(`gfu_${run}`, 'gf');
  const to = names(`lfu_${run}`, 'lf');
  const database = `lf_test_upgrade_${run}`;
  const devPasswords = { owner: 'lf_owner_dev', app: 'lf_app_dev', system: 'lf_system_dev' };
  const newPasswords = { owner: `owner_${run}`, app: `app_${run}`, system: `system_${run}` };
  const allRoles = [from, to].flatMap((n) => [n.owner, n.app, n.system]);

  const postgres = await adminClient(base, 'postgres');
  await postgres.query(`create database "${database}"`);
  try {
    // 1. A database with the old names: schema gf, roles named like gf_owner.
    const setup = await adminClient(base, database);
    await setup.query(toOld(from)(bootstrapSql));
    await setup.end();
    const oldConfig = dbConfig(base, database, from, devPasswords);
    const ownerPool = createPool(oldConfig, oldConfig.owner);
    await migrate(new Kysely<Database>({ dialect: new PostgresDialect({ pool: rewritingPool(ownerPool, toOld(from)) }) }));
    await ownerPool.end();
    const oldSystemPool = createPool(oldConfig, oldConfig.system);
    await migrateGraphileWorker(oldSystemPool);
    const oldSystem = createKysely(oldSystemPool);
    const oldAppPool = createPool(oldConfig, oldConfig.app);
    const oldApp = createKysely(oldAppPool);

    const a = await createWorkspaceUser(oldSystem, 'Upgrade A', 'reader-a');
    const b = await createWorkspaceUser(oldSystem, 'Upgrade B', 'reader-b');
    const { token } = await makeToken(oldSystem, { workspaceSlug: a.slug, userHandle: a.handle, name: 'device', scopes: ['ingest'] });
    await withUserScope(oldApp, a.userId, a.workspaceId, (db) => setSetting(db, a.workspaceId, 'edition.max_leads', 4));
    const oldSchema = (await sql<{ s: string }>`select current_schema() as s`.execute(oldApp)).rows[0]!.s;
    assert.equal(oldSchema, 'gf', 'the old-named database really uses the gf schema');

    const admin = await adminClient(base, database);
    try {
      // 2. Refused while the core is connected.
      await assert.rejects(upgradeNames(admin, { from, to, passwords: newPasswords }), (error: unknown) =>
        error instanceof UpgradeRefused && /is connected .*as gfu_/.test(error.message));
      await oldAppPool.end();
      await oldSystemPool.end();

      // 3. A new-named role that is in use blocks the rename; an unused one needs the flag.
      await admin.query(`create role "${to.app}"`);
      await admin.query(`grant usage on schema graphile_worker to "${to.app}"`);
      await assert.rejects(upgradeNames(admin, { from, to, passwords: newPasswords }), /is in use/);
      await admin.query(`revoke usage on schema graphile_worker from "${to.app}"`);
      await assert.rejects(upgradeNames(admin, { from, to, passwords: newPasswords }), /--replace-unused-roles/);
      const untouched = (await admin.query(SNAPSHOT, [allRoles])).rows[0].snapshot;
      assert.deepEqual(untouched.schemas.filter((s: string) => s === 'gf' || s === 'lf'), ['gf'], 'a refusal changes nothing');

      // 4. The upgrade.
      assert.equal(await renamedBeforeRelease(admin), false, 'no marker before the upgrade');
      const first = await upgradeNames(admin, { from, to, passwords: newPasswords, replaceUnusedRoles: true, linkSecretSet: false });
      assert.ok(first.changed.includes('schema gf → lf'));
      assert.ok(first.changed.includes(`dropped the unused role ${to.app}`));
      for (const key of ['owner', 'app', 'system'] as const) {
        assert.ok(first.changed.some((c) => c.startsWith(`role ${from[key]} → ${to[key]}`)), key);
        assert.ok(first.changed.some((c) => c.startsWith(`search_path of ${to[key]} → lf, public`)), key);
      }
      assert.ok(first.notes.includes(`Set LF_DB_NAME=${database} for the core and the CLI.`));
      assert.ok(first.notes.includes(LINK_SECRET_NOTE), 'says how to keep old feedback links');
      assert.match(LINK_SECRET_NOTE, /set LF_LINK_SECRET=gf_link_secret_dev/);
      assert.equal(await renamedBeforeRelease(admin), true, 'the database remembers it predates the rename');
      const after = (await admin.query(SNAPSHOT, [allRoles])).rows[0].snapshot;
      assert.ok(after.schemas.includes('lf') && !after.schemas.includes('gf'));
      assert.deepEqual(after.roles.map((r: { name: string }) => r.name), [to.app, to.owner, to.system]);
      for (const role of after.roles) assert.deepEqual(role.config, ['search_path=lf, public']);
      assert.ok(after.policies.length > 20);
      assert.ok(after.policies.some((p: { roles: string[] }) => p.roles.includes(to.app)), 'policies follow the renamed role');
      assert.ok(after.policies.every((p: { roles: string[] }) => !p.roles.some((r) => r.startsWith('gfu_'))));
      assert.ok(after.acl.every((r: { owner: string; acl: string | null }) => !r.owner.startsWith('gfu_') && !(r.acl ?? '').includes('gfu_')));
      assert.ok(after.functions.includes('lf.current_workspace_id()'));

      // 5. The app works under the new names, with the data it had.
      const newConfig = dbConfig(base, database, to, newPasswords);
      const ownerDb = createKysely(createPool(newConfig, newConfig.owner));
      const systemDb = createKysely(createPool(newConfig, newConfig.system));
      const appDb = createKysely(createPool(newConfig, newConfig.app));
      try {
        assert.equal(await migrationsPending(systemDb), false);
        await migrate(ownerDb);
        assert.equal((await resolveToken(systemDb, token))?.workspaceId, a.workspaceId, 'API tokens keep working');
        await withUserScope(appDb, a.userId, a.workspaceId, async (db) => {
          assert.equal((await sql<{ s: string }>`select current_schema() as s`.execute(db)).rows[0]!.s, 'lf');
          const visible = (await sql<{ id: string }>`select id from workspace`.execute(db)).rows.map((r) => r.id);
          assert.deepEqual(visible, [a.workspaceId], 'row-level security still isolates workspaces');
          assert.equal(await getSetting(db, a.workspaceId, 'edition.max_leads'), 4);
          await setSetting(db, a.workspaceId, 'edition.max_leads', 5);
        });
        await withUserScope(appDb, b.userId, b.workspaceId, async (db) => {
          assert.equal(await getSetting(db, b.workspaceId, 'edition.max_leads'), 6, "another workspace doesn't see A's setting");
        });
        await assert.rejects(withUserScope(appDb, b.userId, b.workspaceId, (db) =>
          sql`insert into workspace_setting (workspace_id, key, value) values (${a.workspaceId}, 'edition.max_leads', '1'::jsonb)`.execute(db)),
        /row-level security/);
      } finally {
        await Promise.all([ownerDb.destroy(), systemDb.destroy(), appDb.destroy()]);
      }

      // 6. A second run changes nothing.
      const before = (await admin.query(SNAPSHOT, [allRoles])).rows[0].snapshot;
      const second = await upgradeNames(admin, { from, to, passwords: { owner: 'x', app: 'y', system: 'z' } });
      assert.deepEqual(second.changed, []);
      assert.match(second.notes[0]!, /^Already upgraded\. Nothing was changed\. Role passwords were not set again; lf bootstrap sets them/);
      assert.ok(!second.notes.includes(LINK_SECRET_NOTE), 'no link-secret note when the secret is set (linkSecretSet unknown)');
      const third = await upgradeNames(admin, { from, to, passwords: newPasswords, linkSecretSet: false });
      assert.ok(third.notes.includes(LINK_SECRET_NOTE), 'a re-run without a link secret repeats the note');
      assert.deepEqual((await admin.query(SNAPSHOT, [allRoles])).rows[0].snapshot, before, 'not even a password changes');
    } finally {
      await admin.end();
    }
  } finally {
    await postgres.query(`drop database if exists "${database}" with (force)`);
    for (const role of allRoles) await postgres.query(`drop role if exists "${role}"`);
    await postgres.end();
  }
});

test('--rename-existing-roles sets in-use new-named roles aside, renames the old ones into place, and drops nothing', async () => {
  const base = readConfig().db;
  const run = randomBytes(4).toString('hex');
  const from = names(`gfr_${run}`, 'gf');
  const to = names(`lfr_${run}`, 'lf');
  const suffix = 'tests';
  const aside = names(`lfr_${run}`, 'lf');
  for (const key of ['owner', 'app', 'system'] as const) aside[key] = `${to[key]}_${suffix}`;
  const database = `lf_test_rename_${run}`;
  const leftover = `lf_test_leftover_${run}`;
  const allRoles = [from, to, aside].flatMap((n) => [n.owner, n.app, n.system]);
  const passwords = { owner: `owner_${run}`, app: `app_${run}`, system: `system_${run}` };

  const postgres = await adminClient(base, 'postgres');
  try {
    // An old-named database, and new-named roles that a leftover test database uses.
    await postgres.query(`create database "${database}"`);
    const setup = await adminClient(base, database);
    await setup.query(toOld(from)(bootstrapSql));
    await setup.end();
    for (const key of ['owner', 'app', 'system'] as const) await postgres.query(`create role "${to[key]}" login`);
    await postgres.query(`create database "${leftover}" owner "${to.owner}"`);
    await postgres.query(`grant connect on database "${leftover}" to "${to.app}", "${to.system}"`);
    const oids = async (n: DbNames) => Object.fromEntries(await Promise.all((['owner', 'app', 'system'] as const).map(async (k) =>
      [k, (await postgres.query('select oid::int as oid from pg_roles where rolname = $1', [n[k]])).rows[0]?.oid ?? null])));
    const oldOids = await oids(from);
    const inUseOids = await oids(to);

    const admin = await adminClient(base, database);
    try {
      await assert.rejects(upgradeNames(admin, { from, to, passwords }), (error: unknown) =>
        error instanceof UpgradeRefused && /is in use/.test(error.message) && /--rename-existing-roles <suffix>/.test(error.message));
      await assert.rejects(upgradeNames(admin, { from, to, passwords, replaceUnusedRoles: true }), /is in use/,
        '--replace-unused-roles never drops a role in use');
      await assert.rejects(upgradeNames(admin, { from, to, passwords, renameExistingRoles: 'No Spaces!' }), /needs a suffix/);
      await assert.rejects(upgradeNames(admin, { from, to, passwords, renameExistingRoles: suffix, replaceUnusedRoles: true }), /not both/);

      // A set-aside name that is taken stops everything, and the transaction leaves nothing half done.
      await postgres.query(`create role "${aside.system}"`);
      await assert.rejects(upgradeNames(admin, { from, to, passwords, renameExistingRoles: suffix }), /already exists.*Choose another suffix/);
      assert.deepEqual(await oids(to), inUseOids, 'a refusal renames nothing');
      assert.equal((await admin.query(`select 1 from pg_namespace where nspname = 'gf'`)).rows.length, 1);
      await postgres.query(`drop role "${aside.system}"`);

      const result = await upgradeNames(admin, { from, to, passwords, renameExistingRoles: suffix });
      for (const key of ['owner', 'app', 'system'] as const) {
        assert.ok(result.changed.some((c) => c.startsWith(`role ${to[key]} → ${aside[key]} (set aside`)), key);
        assert.ok(result.changed.some((c) => c.startsWith(`role ${from[key]} → ${to[key]}`)), key);
      }
      assert.ok(!result.changed.some((c) => c.startsWith('dropped')), 'nothing is dropped');
      assert.ok(result.notes.some((n) => n.startsWith(`Set aside: ${aside.owner}, ${aside.app}, ${aside.system}.`)));
      assert.deepEqual(await oids(to), oldOids, 'the old roles now carry the new names');
      assert.deepEqual(await oids(aside), inUseOids, 'the roles that were in use are kept under the set-aside names');
      const owner = (await postgres.query(`select pg_get_userbyid(datdba) as owner from pg_database where datname = $1`, [leftover])).rows[0].owner;
      assert.equal(owner, aside.owner, 'the leftover database keeps its owner, under the new name');
      assert.deepEqual((await admin.query(`select nspname from pg_namespace where nspname in ('gf', 'lf')`)).rows.map((r) => r.nspname), ['lf']);

      const again = await upgradeNames(admin, { from, to, passwords, renameExistingRoles: suffix });
      assert.deepEqual(again.changed, [], 'a second run changes nothing');
    } finally {
      await admin.end();
    }
  } finally {
    for (const db of [database, leftover]) await postgres.query(`drop database if exists "${db}" with (force)`);
    for (const role of allRoles) await postgres.query(`drop role if exists "${role}"`);
    await postgres.end();
  }
});

test('the core warns at start when a database from before the rename has no link secret', async () => {
  const t = await setupTestDb();
  const base = readConfig().db;
  try {
    assert.equal(await linkSecretWarning(t.systemPool, {}), null, 'a new database: the new default is fine');
    const admin = await adminClient(base, t.name);
    try {
      await admin.query(`comment on schema lf is 'Lightcone Forest: renamed from great-filter by lf upgrade-names, 2026-12-16T00:00:00Z'`);
    } finally { await admin.end(); }
    const warning = await linkSecretWarning(t.systemPool, {});
    assert.equal(warning, `WARNING: ${LINK_SECRET_NOTE}`);
    assert.match(warning!, /set LF_LINK_SECRET=gf_link_secret_dev for the core/);
    assert.match(warning!, /Later, set a long random LF_LINK_SECRET/);
    assert.equal(await linkSecretWarning(t.systemPool, { LF_LINK_SECRET: 'set' }), null);
    // GF_LINK_SECRET counts: the core copies it into LF_LINK_SECRET before this check.
    const env: NodeJS.ProcessEnv = { GF_LINK_SECRET: 'old' };
    applyLegacyEnv(env, () => {});
    assert.equal(await linkSecretWarning(t.systemPool, env), null);
  } finally {
    await teardownTestDb(t);
  }
});
