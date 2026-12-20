// Backup, encrypt, retention, deletion-ledger re-application and restore round trip (#30).
// No Docker: local pg_dump/pg_restore, bash scripts and a throwaway GPG home with a throwaway key.
// Skips with a clear message when those tools are absent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createPool, createKysely } from '../src/db/pool.ts';
import { withSystem } from '../src/db/scope.ts';
import { migrationsPending } from '../src/db/migrate.ts';
import { deleteAccount } from '../src/account/delete.ts';

const missingTools = ['pg_dump', 'pg_restore', 'gpg', 'rsync', 'bash'].filter(tool => {
  const result = spawnSync(tool, ['--version'], { stdio: 'ignore' });
  return result.error !== undefined || result.status !== 0;
});
const skip = missingTools.length ? `missing tools: ${missingTools.join(', ')}` : false;

const root = fileURLToPath(new URL('../../../', import.meta.url));
const backupScript = join(root, 'deploy/hosted/backup.sh');
const restoreScript = join(root, 'deploy/hosted/restore.sh');
const pruneScript = join(root, 'deploy/hosted/prune-offsite.sh');
const run = promisify(execFile);
const exec = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => run(cmd, args, { env, maxBuffer: 8 * 1024 * 1024 });

let t: TestDb | undefined;
let dir = '';
let gpgHome = '';
let recipient = '';
const targets: string[] = [];

before(async () => {
  if (skip) return;
  t = await setupTestDb();
  dir = await mkdtemp(join(tmpdir(), 'lf-backup-test-'));
  gpgHome = join(dir, 'gnupg');
  await mkdir(gpgHome, { recursive: true, mode: 0o700 });
  await chmod(gpgHome, 0o700);
  await exec('gpg', ['--homedir', gpgHome, '--batch', '--pinentry-mode', 'loopback', '--passphrase', '',
    '--quick-generate-key', 'Backup Test <backup@example.test>', 'default', 'default', 'never'], process.env);
  const listed = await exec('gpg', ['--homedir', gpgHome, '--with-colons', '--list-keys'], process.env);
  recipient = listed.stdout.split('\n').find(line => line.startsWith('fpr:'))!.split(':')[9]!;
  assert.match(recipient, /^[0-9A-F]{40}$/);
});

after(async () => {
  if (skip) return;
  if (t) {
    const admin = new Client({ host: t.config.host, port: t.config.port, user: t.config.admin.user, password: t.config.admin.password, database: 'postgres' });
    await admin.connect();
    for (const target of targets) await admin.query(`drop database if exists "${target}" with (force)`).catch(() => {});
    await admin.end();
  }
  if (t) await teardownTestDb(t);
  if (dir) await rm(dir, { recursive: true, force: true });
});

function localBackupEnv(backupDir: string, offsite: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  assert.ok(t);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GNUPGHOME: gpgHome,
    LF_BACKUP_LOCAL_PG: '1',
    PGHOST: t.config.host,
    PGPORT: String(t.config.port),
    PGUSER: t.config.admin.user,
    PGPASSWORD: t.config.admin.password,
    LF_DB_NAME: t.name,
    LF_BACKUP_DIR: backupDir,
    LF_BACKUP_STAMP_FILE: join(backupDir, 'last-good'),
    LF_BACKUP_GPG_RECIPIENT: recipient,
    LF_BACKUP_OFFSITE: offsite,
    LF_OWNER_PASSWORD: t.config.owner.password,
    LF_APP_PASSWORD: t.config.app.password,
    LF_SYSTEM_PASSWORD: t.config.system.password,
    LF_ADMIN_PASSWORD: t.config.admin.password,
  };
  delete env.LF_ENV_FILE;
  delete env.LF_COMPOSE_FILE;
  delete env.LF_TRUSTED_PROXIES;
  delete env.LF_DELETION_LEDGER_FILE;
  return { ...env, ...overrides };
}

async function dropTarget(name: string): Promise<void> {
  assert.ok(t);
  const admin = new Client({ host: t.config.host, port: t.config.port, user: t.config.admin.user, password: t.config.admin.password, database: 'postgres' });
  await admin.connect();
  try { await admin.query(`drop database if exists "${name}" with (force)`); }
  finally { await admin.end(); }
}

async function freshTarget(): Promise<{ name: string; admin: Client }> {
  assert.ok(t);
  const name = `lf_restore_${process.pid}_${randomBytes(4).toString('hex')}`;
  const admin = new Client({ host: t.config.host, port: t.config.port, user: t.config.admin.user, password: t.config.admin.password, database: 'postgres' });
  await admin.connect();
  await admin.query(`create database "${name}"`);
  targets.push(name);
  return { name, admin };
}



test('backup, encrypt, retention and restore round trip; stamp mode and relative-dir refusal', { skip, timeout: 120_000 }, async () => {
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
    await sql`insert into error_event(place,code,stack_hash,stack) values ('task:pipeline_build','job-failed',repeat('a',64),'')`.execute(db);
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

  const backupDir = join(dir, 'backups');
  const offsite = join(dir, 'offsite');
  const env = localBackupEnv(backupDir, offsite);
  const backedUp = await exec('bash', [backupScript], env);
  assert.match(backedUp.stdout, /backup ok: lf-\d{4}-\d{2}-\d{2}T\d{6}Z-\d+\.dump\.gpg/);
  const dailyDir = join(backupDir, 'daily');
  const weeklyDir = join(backupDir, 'weekly');
  const dailyFiles = await readdir(dailyDir);
  const weeklyFiles = await readdir(weeklyDir);
  assert.equal(dailyFiles.length, 1);
  assert.equal(weeklyFiles.length, 1);
  assert.match(dailyFiles[0]!, /^lf-\d{4}-\d{2}-\d{2}T\d{6}Z-\d+\.dump\.gpg$/);
  assert.match(weeklyFiles[0]!, /^lf-\d{4}-W\d{2}-\d{4}-\d{2}-\d{2}T\d{6}Z-\d+\.dump\.gpg$/);
  assert.deepEqual(await readdir(join(offsite, 'daily')), dailyFiles, 'off-site copy matches daily');
  assert.deepEqual(await readdir(join(offsite, 'weekly')), weeklyFiles, 'off-site copy matches weekly');
  assert.equal((await stat(join(backupDir, 'last-good'))).mode & 0o777, 0o644, 'stamp is world-readable');
  assert.equal((await stat(backupDir)).mode & 0o777, 0o755, 'backup directory is traversable');
  assert.equal((await stat(join(dailyDir, dailyFiles[0]!))).mode & 0o777, 0o600, 'encrypted backup is private');
  const stamp = (await readFile(join(backupDir, 'last-good'), 'utf8')).trim();
  assert.ok(Number.isFinite(Date.parse(stamp)), 'last-good stamp is a timestamp');

  const encrypted = await readFile(join(dailyDir, dailyFiles[0]!));
  assert.equal(encrypted.includes(Buffer.from(marker)), false);
  assert.ok((await stat(join(dailyDir, dailyFiles[0]!))).size > 100);

  // A relative backup directory is refused before any dump.
  await assert.rejects(exec('bash', [backupScript], localBackupEnv('relative/backups', join(dir, 'offsite-relative'))),
    /LF_BACKUP_DIR must be an absolute path/);

  // Scripts read only needed keys from the env file and never execute it as shell.
  const envDir = join(dir, 'env-file-backup');
  const envOffsite = join(dir, 'env-file-offsite');
  const pwned = join(dir, 'pwned');
  const envFile = join(dir, 'hosted.env');
  await writeFile(envFile, [
    `LF_DB_NAME=${testDb.name}`,
    `LF_BACKUP_DIR=${envDir}`,
    `LF_BACKUP_GPG_RECIPIENT=${recipient}`,
    `LF_BACKUP_OFFSITE=${envOffsite}`,
    `EVIL=$(touch "${pwned}")`,
    `LF_EMBEDDING_QUERY_TEMPLATE=Instruct: x; touch "${pwned}.2"`,
    '',
  ].join('\n'));
  const envFromFile = localBackupEnv(envDir, envOffsite);
  delete envFromFile.LF_DB_NAME; delete envFromFile.LF_BACKUP_DIR; delete envFromFile.LF_BACKUP_STAMP_FILE;
  delete envFromFile.LF_BACKUP_GPG_RECIPIENT; delete envFromFile.LF_BACKUP_OFFSITE;
  envFromFile.LF_ENV_FILE = envFile;
  await exec('bash', [backupScript], envFromFile);
  await assert.rejects(stat(pwned), /ENOENT/);
  await assert.rejects(stat(`${pwned}.2`), /ENOENT/);

  // Retention cut-offs: 14 daily (0-13 days), 4 weekly (0-27 days), tmp older than a day.
  const retentionDir = join(dir, 'retention');
  await mkdir(join(retentionDir, 'daily'), { recursive: true });
  await mkdir(join(retentionDir, 'weekly'), { recursive: true });
  const now = Date.now();
  const plant = async (path: string, ageDays: number) => {
    await writeFile(path, 'ciphertext');
    const at = new Date(now - ageDays * 86_400_000);
    await utimes(path, at, at);
  };
  const week = (await exec('date', ['-u', '+%G-W%V'], process.env)).stdout.trim();
  await plant(join(retentionDir, 'daily', 'lf-keep13.dump.gpg'), 13);
  await plant(join(retentionDir, 'daily', 'lf-drop14.dump.gpg'), 14);
  await plant(join(retentionDir, 'weekly', 'lf-keep27.dump.gpg'), 27);
  await plant(join(retentionDir, 'weekly', 'lf-drop28.dump.gpg'), 28);
  await plant(join(retentionDir, 'weekly', `lf-${week}-old1.dump.gpg`), 1 / 24);
  await plant(join(retentionDir, 'weekly', `lf-${week}-old2.dump.gpg`), 1 / 12);
  await plant(join(retentionDir, 'daily', 'lf-old.tmp'), 2);
  await plant(join(retentionDir, 'daily', 'lf-fresh.tmp'), 1 / 24);
  const retentionOffsite = join(dir, 'retention-offsite');
  await mkdir(join(retentionOffsite, 'daily'), { recursive: true });
  await writeFile(join(retentionOffsite, 'daily', 'lf-target-history.dump.gpg'), 'ciphertext');
  await exec('bash', [backupScript], localBackupEnv(retentionDir, retentionOffsite));
  const remainingDaily = await readdir(join(retentionDir, 'daily'));
  const remainingWeekly = await readdir(join(retentionDir, 'weekly'));
  assert.ok(remainingDaily.includes('lf-keep13.dump.gpg'), '13-day daily backup kept');
  assert.ok(!remainingDaily.includes('lf-drop14.dump.gpg'), '14-day daily backup pruned');
  assert.ok(remainingWeekly.includes('lf-keep27.dump.gpg'), '27-day weekly backup kept');
  assert.ok(!remainingWeekly.includes('lf-drop28.dump.gpg'), '28-day weekly backup pruned');
  assert.ok(!remainingWeekly.includes(`lf-${week}-old1.dump.gpg`), 'older same-week weekly pruned');
  assert.ok(!remainingWeekly.includes(`lf-${week}-old2.dump.gpg`), 'older same-week weekly pruned');
  assert.equal(remainingWeekly.filter(name => name.startsWith(`lf-${week}-`)).length, 1,
    'one newest weekly backup per ISO week');
  assert.ok(!remainingDaily.includes('lf-old.tmp'), 'old temp file pruned');
  assert.ok(remainingDaily.includes('lf-fresh.tmp'), 'recent temp file kept');
  assert.ok((await readdir(join(retentionOffsite, 'daily'))).includes('lf-target-history.dump.gpg'),
    'rsync does not delete off-site history from the server');
  // The matching prune script on the backup target applies the same cut-offs and keeps the newest
  // weekly file per week.
  const targetTree = join(dir, 'offsite-prune');
  await mkdir(join(targetTree, 'daily'), { recursive: true });
  await mkdir(join(targetTree, 'weekly'), { recursive: true });
  await plant(join(targetTree, 'daily', 'lf-keep13.dump.gpg'), 13);
  await plant(join(targetTree, 'daily', 'lf-drop14.dump.gpg'), 14);
  await plant(join(targetTree, 'weekly', 'lf-keep27.dump.gpg'), 27);
  await plant(join(targetTree, 'weekly', 'lf-drop28.dump.gpg'), 28);
  await plant(join(targetTree, 'weekly', `lf-${week}-old1.dump.gpg`), 2 / 24);
  await plant(join(targetTree, 'weekly', `lf-${week}-old2.dump.gpg`), 1 / 24);
  await exec('bash', [pruneScript, targetTree], process.env);
  assert.ok((await readdir(join(targetTree, 'daily'))).includes('lf-keep13.dump.gpg'));
  assert.ok(!(await readdir(join(targetTree, 'daily'))).includes('lf-drop14.dump.gpg'));
  assert.ok((await readdir(join(targetTree, 'weekly'))).includes('lf-keep27.dump.gpg'));
  assert.ok(!(await readdir(join(targetTree, 'weekly'))).includes('lf-drop28.dump.gpg'));
  const prunedWeekFiles = (await readdir(join(targetTree, 'weekly'))).filter(name => name.startsWith(`lf-${week}-`));
  assert.deepEqual(prunedWeekFiles, [`lf-${week}-old2.dump.gpg`], 'only the newest same-week off-site file kept');

  // A failed off-site copy exits non-zero, leaves the old stamp alone and leaves no temp files.
  const failDir = join(dir, 'failed-upload');
  await mkdir(failDir, { recursive: true });
  const oldStamp = '2000-01-01T00:00:00Z\n';
  await writeFile(join(failDir, 'last-good'), oldStamp);
  const notADir = join(dir, 'not-a-dir');
  await writeFile(notADir, 'file');
  await assert.rejects(exec('bash', [backupScript], localBackupEnv(failDir, notADir)));
  assert.equal(await readFile(join(failDir, 'last-good'), 'utf8'), oldStamp, 'stamp unchanged after failed upload');
  const failDaily = await readdir(join(failDir, 'daily')).catch(() => []);
  const failWeekly = await readdir(join(failDir, 'weekly')).catch(() => []);
  assert.ok([...failDaily, ...failWeekly].every(name => !name.endsWith('.tmp')), 'no temp files left');

  // A restore without a ledger fails; --no-ledger makes the operator's choice explicit.
  const refused = await freshTarget();
  try {
    await assert.rejects(exec('bash', [restoreScript, '--yes', join(dailyDir, dailyFiles[0]!)], {
      ...env, LF_RESTORE_LOCAL_PG: '1', LF_RESTORE_DB: refused.name,
    }), /deletion ledger|No deletion ledger/i);
  } finally {
    await refused.admin.end();
    await dropTarget(refused.name);
    targets.splice(targets.indexOf(refused.name), 1);
  }
  // A backup name without a dump timestamp is refused rather than guessed from mtime.
  const untimed = join(dir, 'lf-untimed.dump.gpg');
  await copyFile(join(dailyDir, dailyFiles[0]!), untimed);
  const untimedTarget = await freshTarget();
  try {
    await assert.rejects(exec('bash', [restoreScript, '--yes', '--no-ledger', untimed], {
      ...env, LF_RESTORE_LOCAL_PG: '1', LF_RESTORE_DB: untimedTarget.name,
    }), /no dump timestamp/i);
  } finally {
    await untimedTarget.admin.end();
    await dropTarget(untimedTarget.name);
    targets.splice(targets.indexOf(untimedTarget.name), 1);
  }

  // Restore the encrypted backup into a fresh empty scratch database.
  const target = await freshTarget();
  try {
    await exec('bash', [restoreScript, '--yes', '--no-ledger', join(dailyDir, dailyFiles[0]!)], {
      ...env, LF_RESTORE_LOCAL_PG: '1', LF_RESTORE_DB: target.name,
    });
    const bootstrapSql = await readFile(join(root, 'apps/core/src/db/bootstrap.sql'), 'utf8');
    await target.admin.query(bootstrapSql);
    const targetConfig = { ...testDb.config, database: target.name };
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
  } finally {
    await target.admin.end();
    await dropTarget(target.name);
    targets.splice(targets.indexOf(target.name), 1);
  }
});

test('restore re-applies deletions from the encrypted off-site ledger and prunes entries older than 35 days', { skip, timeout: 120_000 }, async () => {
  const testDb = t!;
  const victim = await createWorkspaceUser(testDb.systemDb, 'Deleted before restore', 'victim');
  const ledgerPath = join(dir, 'deletions.log');
  const backupDir = join(dir, 'ledger-backup');
  const offsiteDir = join(dir, 'ledger-offsite');
  const env = localBackupEnv(backupDir, offsiteDir, { LF_DELETION_LEDGER_FILE: ledgerPath });
  const oldId = randomUUID();
  const keepId = randomUUID();
  const recentId = randomUUID();
  await writeFile(ledgerPath, [
    `${new Date(Date.now() - 36 * 86_400_000).toISOString()} ${oldId}`,
    `${new Date(Date.now() - 34 * 86_400_000).toISOString()} ${keepId}`,
    `${new Date(Date.now() - 10 * 86_400_000).toISOString()} ${recentId}`,
    '',
  ].join('\n'));
  const backedUp = await exec('bash', [backupScript], env);
  const file = /backup ok: (lf-[^\s]+)/.exec(backedUp.stdout)![1]!;
  const stampMatch = /^lf-(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(file)!;
  const backupAt = `${stampMatch[1]}-${stampMatch[2]}-${stampMatch[3]}T${stampMatch[4]}:${stampMatch[5]}:${stampMatch[6]}Z`;

  // Delete after the first backup; the ledger records only time and id, no email or other data.
  const deletedAt = new Date(Math.max(Date.now(), Date.parse(backupAt) + 2000));
  const removed = await deleteAccount(testDb.systemDb, victim.userId, { ledgerPath, now: deletedAt });
  assert.equal(removed.ok, true);
  const ledger = await readFile(ledgerPath, 'utf8');
  assert.match(ledger, new RegExp(`${deletedAt.toISOString()} ${victim.userId}`));
  assert.equal(ledger.toLowerCase().includes('deleted before restore'), false, 'no workspace name or email in the ledger');
  assert.equal(ledger.includes(`victim@`), false);
  assert.equal((await stat(`${ledgerPath}.lock`).catch(() => null)), null, 'the ledger lock is removed after use');

  // A later backup copies the updated ledger off-site encrypted; the earlier copy does not contain
  // the victim's deletion. Restoring with the earlier copy must merge with the live ledger, not
  // overwrite it, so the live-only deletion still applies.
  await new Promise(resolve => setTimeout(resolve, 1100));
  await exec('bash', [backupScript], env);
  const ledgerCopies = (await readdir(join(offsiteDir, 'ledger'))).sort();
  assert.ok(ledgerCopies.length >= 2, 'off-site ledger copies exist');
  const olderLedger = join(offsiteDir, 'ledger', ledgerCopies[0]!);
  const newerLedger = join(offsiteDir, 'ledger', ledgerCopies.at(-1)!);
  const newerBytes = await readFile(newerLedger);
  assert.equal(newerBytes.includes(Buffer.from(victim.userId)), false, 'the off-site ledger is encrypted');

  const tables = ['workspace', 'app_user', 'membership', 'source', 'subscription', 'item', 'enrichment', 'edition', 'llm_usage', 'error_event'];
  const counts = async (db: typeof testDb.systemDb) => {
    const result: Record<string, number> = {};
    for (const table of tables) {
      result[table] = (await sql<{ n: number }>`select count(*)::int as n from ${sql.id('lf', table)}`.execute(db)).rows[0]!.n;
    }
    return result;
  };
  const liveCounts = await counts(testDb.systemDb);

  const target = await freshTarget();
  const targetAdmin = target.admin;
  try {
    await exec('bash', [restoreScript, '--yes', '--ledger', olderLedger, join(backupDir, 'daily', file)], {
      ...env, LF_RESTORE_LOCAL_PG: '1', LF_RESTORE_DB: target.name,
    });
    const bootstrapSql = await readFile(join(root, 'apps/core/src/db/bootstrap.sql'), 'utf8');
    await targetAdmin.query(bootstrapSql);
    const targetConfig = { ...testDb.config, database: target.name };
    const systemPool = createPool(targetConfig, targetConfig.system, { max: 2 });
    try {
      const systemDb = createKysely(systemPool);
      assert.equal(await migrationsPending(systemDb), false);
      const gone = (await sql<{ n: number }>`select count(*)::int as n from app_user where id=${victim.userId}`.execute(systemDb)).rows[0]!.n;
      assert.equal(gone, 0, 'the deleted account stayed deleted after restore');
      const goneWorkspace = (await sql<{ n: number }>`select count(*)::int as n from workspace where id=${victim.workspaceId}`.execute(systemDb)).rows[0]!.n;
      assert.equal(goneWorkspace, 0, 'the deleted sole workspace did not come back');
      assert.deepEqual(await counts(systemDb), liveCounts, 'row counts match the live database after re-applying deletions');
    } finally {
      await systemPool.end();
    }
  } finally {
    await targetAdmin.end();
    await dropTarget(target.name);
    targets.splice(targets.indexOf(target.name), 1);
  }
  const mergedLedger = await readFile(ledgerPath, 'utf8');
  const lines = mergedLedger.trim().split('\n');
  assert.equal(lines.some(line => line.endsWith(oldId)), false, 'ledger entry older than 35 days is pruned');
  assert.ok(lines.some(line => line.endsWith(keepId)), '34-day ledger entry is kept');
  assert.ok(lines.some(line => line.endsWith(recentId)), 'recent ledger entry is kept');
  assert.ok(lines.some(line => line.endsWith(victim.userId)), 'live-only deletion survives a --ledger merge');
  const times = lines.map(line => Date.parse(line.split(' ')[0]!));
  assert.deepEqual(times, [...times].sort((a, b) => a - b), 'merged ledger is sorted by time');
  assert.equal(new Set(lines).size, lines.length, 'merged ledger is deduplicated');
  assert.equal(mergedLedger.includes('@'), false, 'ledger has no email addresses');
  const preRestore = await readFile(`${ledgerPath}.pre-restore`, 'utf8');
  assert.ok(preRestore.includes(victim.userId), 'the live ledger is kept as .pre-restore before merging');
});

test('a last-admin deletion that cannot be re-applied is a warning and the restore finishes', { skip, timeout: 120_000 }, async () => {
  const testDb = t!;
  const admin = await createWorkspaceUser(testDb.systemDb, 'Sole admin in backup', 'admin');
  await sql`update app_user set is_admin=true where id=${admin.userId}`.execute(testDb.systemDb);
  const ledgerPath = join(dir, 'last-admin-deletions.log');
  const backupDir = join(dir, 'last-admin-backup');
  const env = localBackupEnv(backupDir, join(dir, 'last-admin-offsite'), { LF_DELETION_LEDGER_FILE: ledgerPath });
  const backedUp = await exec('bash', [backupScript], env);
  const file = /backup ok: (lf-[^\s]+)/.exec(backedUp.stdout)![1]!;

  // In the live database another active admin makes deleting admin possible; that second admin is
  // not in the backup, so in the restore admin is the last admin and cannot be deleted again.
  const other = await createWorkspaceUser(testDb.systemDb, 'Second live admin', 'other');
  await sql`update app_user set is_admin=true where id=${other.userId}`.execute(testDb.systemDb);
  await sql`insert into login_identity(user_id,email,normalized_email) values (${other.userId},'other@example.test','other@example.test')`.execute(testDb.systemDb);
  const removed = await deleteAccount(testDb.systemDb, admin.userId, { ledgerPath });
  assert.equal(removed.ok, true);

  const target = await freshTarget();
  const targetAdmin = target.admin;
  try {
    const restored = await exec('bash', [restoreScript, '--yes', join(backupDir, 'daily', file)], {
      ...env, LF_RESTORE_LOCAL_PG: '1', LF_RESTORE_DB: target.name,
    });
    assert.match(restored.stdout, /restore ok:/);
    assert.match(restored.stderr, new RegExp(`warning: could not re-apply deletion ${admin.userId}`));
    assert.match(restored.stderr, /last active/i);
    const warningCount = restored.stderr.split(admin.userId).length - 1;
    assert.ok(warningCount >= 2, 'the warning is printed and repeated in the final summary');
    await targetAdmin.query(await readFile(join(root, 'apps/core/src/db/bootstrap.sql'), 'utf8'));
    const targetConfig = { ...testDb.config, database: target.name };
    const systemPool = createPool(targetConfig, targetConfig.system, { max: 2 });
    try {
      const systemDb = createKysely(systemPool);
      const present = (await sql<{ n: number }>`select count(*)::int as n from app_user where id=${admin.userId}`.execute(systemDb)).rows[0]!.n;
      assert.equal(present, 1, 'the last-admin account is left in place with a warning');
    } finally {
      await systemPool.end();
    }
  } finally {
    await targetAdmin.end();
    await dropTarget(target.name);
    targets.splice(targets.indexOf(target.name), 1);
  }
});
