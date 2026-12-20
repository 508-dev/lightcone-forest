import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client, Pool } from 'pg';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { readConfig, type DbConfig } from '../src/config.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
import { migrateGraphileWorker } from '../src/db/graphile.ts';
import { withSystem } from '../src/db/scope.ts';
import * as admin from '../src/admin.ts';
import type { Database } from '../src/db/types.ts';

export interface TestDb {
  name: string;
  config: DbConfig;
  appPool: Pool;
  systemPool: Pool;
  appDb: Kysely<Database>;
  systemDb: Kysely<Database>;
}

const bootstrapSql = readFileSync(
  fileURLToPath(new URL('../src/db/bootstrap.sql', import.meta.url)),
  'utf8',
);

/**
 * Create an isolated test database, bootstrap roles/schemas, and run both the
 * application and graphile-worker migrations. Uses the postgres superuser from
 * config to create/drop the database; the roles are created cluster-wide and
 * are idempotent.
 */
export async function setupTestDb(options: { systemPoolMax?: number; idleInTransactionTimeoutMs?: number } = {}): Promise<TestDb> {
  const base = readConfig();
  const name = `lf_test_${process.pid}_${randomBytes(4).toString('hex')}`;

  const adminClient = new Client({
    host: base.db.host,
    port: base.db.port,
    user: base.db.admin.user,
    password: base.db.admin.password,
    database: 'postgres',
  });
  await adminClient.connect();
  await adminClient.query(`create database "${name}"`);
  await adminClient.end();

  const dbClient = new Client({
    host: base.db.host,
    port: base.db.port,
    user: base.db.admin.user,
    password: base.db.admin.password,
    database: name,
  });
  await dbClient.connect();
  for (let attempt = 0; ; attempt++) {
    try { await dbClient.query(bootstrapSql); break; }
    catch (error) {
      if (attempt >= 5 || !(error instanceof Error) || !/tuple concurrently updated/.test(error.message)) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  if (options.idleInTransactionTimeoutMs !== undefined) {
    await dbClient.query(`alter database "${name}" set idle_in_transaction_session_timeout = '${Math.max(1, Math.floor(options.idleInTransactionTimeoutMs))}ms'`);
  }
  await dbClient.end();

  const config: DbConfig = { ...base.db, database: name };

  const ownerPool = createPool(config, config.owner);
  await migrate(createKysely(ownerPool));
  await ownerPool.end();

  const systemPool = createPool(config, config.system, { max: options.systemPoolMax });
  await migrateGraphileWorker(systemPool);

  const appPool = createPool(config, config.app);
  return {
    name,
    config,
    appPool,
    systemPool,
    appDb: createKysely(appPool),
    systemDb: createKysely(systemPool),
  };
}

export async function teardownTestDb(t: TestDb): Promise<void> {
  await t.appPool.end();
  await t.systemPool.end();
  const adminClient = new Client({
    host: t.config.host,
    port: t.config.port,
    user: t.config.admin.user,
    password: t.config.admin.password,
    database: 'postgres',
  });
  await adminClient.connect();
  await adminClient.query(`drop database if exists "${t.name}" with (force)`);
  await adminClient.end();
}

export interface Fixture {
  workspaceId: string;
  slug: string;
  userId: string;
  handle: string;
}

/** Create a workspace and a single user in it, as lf_system. */
export async function createWorkspaceUser(
  systemDb: Kysely<Database>,
  name: string,
  handle: string,
): Promise<Fixture> {
  return withSystem(systemDb, async (db) => {
    const ws = await admin.createWorkspace(db, name);
    const user = await admin.createUser(db, ws.slug, handle);
    return { workspaceId: ws.id, slug: ws.slug, userId: user.id, handle: user.handle };
  });
}

export async function makeToken(
  systemDb: Kysely<Database>,
  opts: admin.CreateTokenOptions,
): Promise<{ token: string; id: string }> {
  return withSystem(systemDb, async (db) => {
    const { token, id } = await admin.createToken(db, opts);
    return { token, id };
  });
}

export async function itemIdBySourceItemId(
  systemDb: Kysely<Database>,
  sourceItemId: string,
): Promise<string> {
  return withSystem(systemDb, async (db) => {
    const result = await sql<{ id: string }>`
      select id from item where source_item_id = ${sourceItemId}
    `.execute(db);
    return result.rows[0]!.id;
  });
}

export async function addEnrichment(
  systemDb: Kysely<Database>,
  itemId: string,
  kind = 'summary',
): Promise<void> {
  await withSystem(systemDb, async (db) => {
    await sql`
      insert into enrichment (item_id, kind, input_hash, prompt_version, model, status)
      values (${itemId}, ${kind}, 'h1', 'v1', 'test-model', 'done')
    `.execute(db);
  });
}
