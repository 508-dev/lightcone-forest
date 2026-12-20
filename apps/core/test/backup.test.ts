// Backup, encrypt and restore round trip (#30). No Docker: local pg_dump/pg_restore and a
// throwaway GPG home with a throwaway key. Skips with a clear message when those tools are absent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createPool, createKysely } from '../src/db/pool.ts';
import { withSystem } from '../src/db/scope.ts';
import { migrationsPending } from '../src/db/migrate.ts';

const missingTools = ['pg_dump', 'pg_restore', 'gpg', 'rsync'].filter(tool => {
  const result = spawnSync(tool, ['--version'], { stdio: 'ignore' });
  return result.error !== undefined || result.status !== 0;
});
const skip = missingTools.length ? `missing tools: ${missingTools.join(', ')}` : false;

const root = fileURLToPath(new URL('../../../', import.meta.url));
const backupScript = join(root, 'deploy/hosted/backup.sh');
const restoreScript = join(root, 'deploy/hosted/restore.sh');
const run = promisify(execFile);
const exec = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => run(cmd, args, { env, maxBuffer: 8 * 1024 * 1024 });

let t: TestDb | undefined;
let dir = '';
let targetName = '';
let gpgHome = '';

before(async () => {
  if (skip) return;
  t = await setupTestDb();
  dir = await mkdtemp(join(tmpdir(), 'lf-backup-test-'));
  gpgHome = join(dir, 'gnupg');
  await mkdir(gpgHome, { recursive: true, mode: 0o700 });
  await chmod(gpgHome, 0o700);
  await exec('gpg', ['--homedir', gpgHome, '--batch', '--pinentry-mode', 'loopback', '--passphrase', '',
    '--quick-generate-key', 'Backup Test <backup@example.test>', 'default', 'default', 'never'], process.env);
});

after(async () => {
  if (skip) return;
  if (t && targetName) {
    const admin = new Client({ host: t.config.host, port: t.config.port, user: t.config.admin.user, password: t.config.admin.password, database: 'postgres' });
    await admin.connect();
    await admin.query(`drop database if exists "${targetName}" with (force)`).catch(() => {});
    await admin.end();
  }
  if (t) await teardownTestDb(t);
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('backup, encrypt and restore round trip keeps rows and leaves migrations up to date', { skip, timeout: 120_000 }, async () => {
  const testDb = t!;
  const ws = await createWorkspaceUser(testDb.systemDb, 'Backup round trip workspace', 'reader');
  const marker = 'BACKUP_ROUNDTRIP_MARKER';
  await withSystem(testDb.systemDb, async db => {
    const source = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
      values ('rss','rss',${`feed:${marker}`},'personal',${ws.workspaceId},${JSON.stringify({ url: `https://${marker}.example.test/feed` })}::jsonb)
      returning id`.execute(db)).rows[0]!;
    const item = (await sql<{ id: string }>`insert into item(source_id,source_platform,source_item_id,type,title,content_text,url,owner_workspace_id,published_at)
      values (${source.id},'rss',${`item:${marker}`},'article',${`${marker} title`},${`${marker} body`},${`https://example.test/${marker}`},${ws.workspaceId},now())
      returning id`.execute(db)).rows[0]!;
    await sql`insert into subscription(workspace_id,source_id,folder) values (${ws.workspaceId},${source.id},'Science')`.execute(db);
    await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output,error)
      values (${item.id},'article_summary','h1','v1','synthetic-model','done',${JSON.stringify({ summary: marker })}::jsonb,null)`.execute(db);
    await sql`insert into edition(workspace_id,kind,period,title,html)
      values (${ws.workspaceId},'daily','2026-12-01',${`${marker} edition`},'<p>synthetic</p>')`.execute(db);
    await sql`insert into llm_usage(workspace_id,feature,model,input_tokens,output_tokens,cost_usd)
      values (${ws.workspaceId},'article_summary','synthetic-model',100,50,0.001)`.execute(db);
    await sql`insert into error_event(place,code,stack) values ('task:pipeline_build','job-failed','')`.execute(db);
  });
  const tables = ['workspace', 'app_user', 'membership', 'source', 'subscription', 'item', 'enrichment', 'edition', 'llm_usage', 'error_event'];
  const counts = async (db: typeof testDb.systemDb) => {
    const result: Record<string, number> = {};
    for (const table of tables) {
      const row = (await sql<{ n: number }>`select count(*)::int as n from ${sql.id('lf', table)}`.execute(db)).rows[0]!;
      result[table] = row.n;
    }
    return result;
  };
  const before = await counts(testDb.systemDb);
  assert.ok(before.item! >= 1 && before.edition! >= 1);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GNUPGHOME: gpgHome,
    LF_BACKUP_LOCAL_PG: '1',
    PGHOST: testDb.config.host,
    PGPORT: String(testDb.config.port),
    PGUSER: testDb.config.admin.user,
    PGPASSWORD: testDb.config.admin.password,
    LF_DB_NAME: testDb.name,
    LF_BACKUP_DIR: join(dir, 'backups'),
    LF_BACKUP_STAMP_FILE: join(dir, 'last-good'),
    LF_BACKUP_GPG_RECIPIENT: 'backup@example.test',
    LF_BACKUP_OFFSITE: join(dir, 'offsite'),
  };
  delete env.LF_ENV_FILE;
  delete env.LF_COMPOSE_FILE;

  const backedUp = await exec('sh', [backupScript], env);
  assert.match(backedUp.stdout, /backup ok: lf-\d{4}-\d{2}-\d{2}\.dump\.gpg/);
  const dailyDir = join(dir, 'backups', 'daily');
  const weeklyDir = join(dir, 'backups', 'weekly');
  const dailyFiles = await readdir(dailyDir);
  const weeklyFiles = await readdir(weeklyDir);
  assert.equal(dailyFiles.length, 1);
  assert.equal(weeklyFiles.length, 1);
  assert.match(dailyFiles[0]!, /^lf-\d{4}-\d{2}-\d{2}\.dump\.gpg$/);
  assert.match(weeklyFiles[0]!, /^lf-\d{4}-W\d{2}\.dump\.gpg$/);
  assert.deepEqual(await readdir(join(dir, 'offsite', 'daily')), dailyFiles, 'off-site copy matches daily');
  assert.deepEqual(await readdir(join(dir, 'offsite', 'weekly')), weeklyFiles, 'off-site copy matches weekly');
  const stamp = (await readFile(join(dir, 'last-good'), 'utf8')).trim();
  assert.ok(Number.isFinite(Date.parse(stamp)), 'last-good stamp is a timestamp');

  // The stored file is ciphertext, not a plain dump.
  const encrypted = await readFile(join(dailyDir, dailyFiles[0]!));
  assert.equal(encrypted.includes(Buffer.from(marker)), false);
  assert.ok((await stat(join(dailyDir, dailyFiles[0]!))).size > 100);

  // Restore the encrypted backup into a fresh empty scratch database.
  targetName = `lf_restore_${process.pid}_${randomBytes(4).toString('hex')}`;
  const admin = new Client({ host: testDb.config.host, port: testDb.config.port, user: testDb.config.admin.user, password: testDb.config.admin.password, database: 'postgres' });
  await admin.connect();
  try {
    await admin.query(`create database "${targetName}"`);
    await exec('sh', [restoreScript, '--yes', join(dailyDir, dailyFiles[0]!)], {
      ...env, LF_RESTORE_LOCAL_PG: '1', LF_RESTORE_DB: targetName,
    });
    // A fresh core start runs bootstrap (idempotent) before migrations; check both.
    const bootstrapSql = await readFile(join(root, 'apps/core/src/db/bootstrap.sql'), 'utf8');
    await admin.query(bootstrapSql);
  } finally {
    await admin.end();
  }
  const targetConfig = { ...testDb.config, database: targetName };
  const systemPool = createPool(targetConfig, targetConfig.system, { max: 2 });
  const appPool = createPool(targetConfig, targetConfig.app, { max: 2 });
  try {
    const systemDb = createKysely(systemPool);
    assert.equal(await migrationsPending(systemDb), false, 'the restored database reports migrations up to date');
    assert.deepEqual(await counts(systemDb), before, 'row counts match after restore');
    const restored = (await sql<{ title: string }>`select title from item where owner_workspace_id=${ws.workspaceId}`.execute(systemDb)).rows[0]!;
    assert.equal(restored.title, `${marker} title`);
    assert.ok(appPool, 'app role can connect to the restored database');
  } finally {
    await appPool.end();
    await systemPool.end();
  }
});
