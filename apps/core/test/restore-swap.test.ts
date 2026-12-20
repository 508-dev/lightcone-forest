// Hosted restore swap trap test (#30) with a docker stub on PATH. Injects failures at each swap
// step and checks the live database, allow_connections and the core restart are restored.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';

const missingTools = ['pg_dump', 'pg_restore', 'gpg', 'rsync', 'bash'].filter(tool => {
  const result = spawnSync(tool, ['--version'], { stdio: 'ignore' });
  return result.error !== undefined || result.status !== 0;
});
const skip = missingTools.length ? `missing tools: ${missingTools.join(', ')}` : false;

const root = fileURLToPath(new URL('../../../', import.meta.url));
const backupScript = join(root, 'deploy/hosted/backup.sh');
const restoreScript = join(root, 'deploy/hosted/restore.sh');
const run = promisify(execFile);
const exec = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => run(cmd, args, { env, maxBuffer: 8 * 1024 * 1024 });

const STUB = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, args.join(' ') + '\\n');
let i = 0;
if (args[i] === 'compose') i++;
while (args[i] === '--env-file' || args[i] === '-f') i += 2;
const cmd = args[i++];
const rest = args.slice(i);
const failMatch = process.env.STUB_FAIL_MATCH || '';
const failOnce = process.env.STUB_FAIL_ONCE || '';
if (cmd === 'exec') {
  let j = 0;
  while (rest[j] && rest[j].startsWith('-')) j++;
  const service = rest[j++];
  const command = rest.slice(j);
  if (service !== 'db') process.exit(0);
  const text = command.join(' ');
  if (failMatch && text.includes(failMatch)) {
    if (!failOnce || !fs.existsSync(failOnce)) {
      if (failOnce) fs.writeFileSync(failOnce, '1');
      process.exit(1);
    }
  }
  if (!command.length) process.exit(0);
  const result = spawnSync(command[0], command.slice(1), { stdio: 'inherit', env: process.env });
  process.exit(result.status === null ? 1 : result.status);
}
process.exit(0);
`;

let source: TestDb | undefined;
let dir = '';
let gpgHome = '';
let recipient = '';
let backupFile = '';
const createdDatabases: string[] = [];

before(async () => {
  if (skip) return;
  source = await setupTestDb();
  dir = await mkdtemp(join(tmpdir(), 'lf-swap-test-'));
  gpgHome = join(dir, 'gnupg');
  await mkdir(gpgHome, { recursive: true, mode: 0o700 });
  await chmod(gpgHome, 0o700);
  await exec('gpg', ['--homedir', gpgHome, '--batch', '--pinentry-mode', 'loopback', '--passphrase', '',
    '--quick-generate-key', 'Swap Test <swap@example.test>', 'default', 'default', 'never'], process.env);
  const listed = await exec('gpg', ['--homedir', gpgHome, '--with-colons', '--list-keys'], process.env);
  recipient = listed.stdout.split('\n').find(line => line.startsWith('fpr:'))!.split(':')[9]!;
  const backupEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GNUPGHOME: gpgHome,
    LF_BACKUP_LOCAL_PG: '1',
    PGHOST: source.config.host,
    PGPORT: String(source.config.port),
    PGUSER: source.config.admin.user,
    PGPASSWORD: source.config.admin.password,
    LF_DB_NAME: source.name,
    LF_BACKUP_DIR: join(dir, 'backups'),
    LF_BACKUP_STAMP_FILE: join(dir, 'backups', 'last-good'),
    LF_BACKUP_GPG_RECIPIENT: recipient,
    LF_BACKUP_OFFSITE: join(dir, 'offsite'),
  };
  delete backupEnv.LF_ENV_FILE;
  delete backupEnv.LF_COMPOSE_FILE;
  delete backupEnv.LF_DELETION_LEDGER_FILE;
  const backedUp = await exec('bash', [backupScript], backupEnv);
  const file = /backup ok: (lf-[^\s]+)/.exec(backedUp.stdout)![1]!;
  backupFile = join(dir, 'backups', 'daily', file);
});

after(async () => {
  if (skip) return;
  if (source) {
    const admin = new Client({ host: source.config.host, port: source.config.port, user: source.config.admin.user, password: source.config.admin.password, database: 'postgres' });
    await admin.connect();
    for (const name of createdDatabases) await admin.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await admin.end();
    await teardownTestDb(source);
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function adminQuery(sqlText: string): Promise<Array<Record<string, unknown>>> {
  assert.ok(source);
  const admin = new Client({ host: source.config.host, port: source.config.port, user: source.config.admin.user, password: source.config.admin.password, database: 'postgres' });
  await admin.connect();
  try { return (await admin.query(sqlText)).rows; }
  finally { await admin.end(); }
}

async function liveMarker(name: string): Promise<number | null> {
  assert.ok(source);
  const client = new Client({ host: source.config.host, port: source.config.port, user: source.config.admin.user, password: source.config.admin.password, database: name });
  await client.connect();
  try {
    const result = await client.query<{ id: number }>('select id from marker');
    return result.rows[0]?.id ?? null;
  } finally { await client.end(); }
}

test('injected swap failures keep the live database, re-enable connections and restart the core', { skip, timeout: 120_000 }, async () => {
  assert.ok(source);
  const stubBin = join(dir, 'bin');
  await mkdir(stubBin, { recursive: true });
  const docker = join(stubBin, 'docker');
  await writeFile(docker, STUB, { mode: 0o755 });
  await chmod(docker, 0o755);

  const scenarios: Array<{ label: string; match: (live: string) => string; rolledBack: boolean }> = [
    { label: 'restored -> swap', match: live => `rename to "${live}_swap_`, rolledBack: false },
    { label: 'live -> old', match: live => `rename to "${live}_old_`, rolledBack: false },
    { label: 'swap -> live', match: live => `rename to "${live}"`, rolledBack: true },
  ];

  for (const scenario of scenarios) {
    const live = `lf_swap_live_${process.pid}_${randomBytes(4).toString('hex')}`;
    createdDatabases.push(live);
    await adminQuery(`create database "${live}"`);
    const seed = new Client({ host: source.config.host, port: source.config.port, user: source.config.admin.user, password: source.config.admin.password, database: live });
    await seed.connect();
    await seed.query('create table marker(id int)');
    await seed.query('insert into marker values (7)');
    await seed.end();

    const envFile = join(dir, `hosted-${scenario.label.replace(/[^a-z]/g, '')}.env`);
    await writeFile(envFile, [`LF_DB_NAME=${live}`, 'LF_DELETION_LEDGER_FILE=var/deletions.log', 'LF_RESTORE_READY_TIMEOUT_SECONDS=4', ''].join('\n'));
    const log = join(dir, `stub-${scenario.label.replace(/[^a-z]/g, '')}.log`);
    const failOnce = join(dir, `fail-${scenario.label.replace(/[^a-z]/g, '')}.flag`);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${stubBin}:${process.env.PATH ?? ''}`,
      LF_ENV_FILE: envFile,
      GNUPGHOME: gpgHome,
      PGHOST: source.config.host,
      PGPORT: String(source.config.port),
      PGUSER: source.config.admin.user,
      PGPASSWORD: source.config.admin.password,
      STUB_LOG: log,
      STUB_FAIL_MATCH: scenario.match(live),
      STUB_FAIL_ONCE: failOnce,
    };
    let stderr = '';
    try {
      await exec('bash', [restoreScript, '--yes', '--no-ledger', backupFile], env);
      assert.fail(`${scenario.label}: restore unexpectedly succeeded`);
    } catch (error) {
      stderr = (error as { stderr?: string }).stderr ?? '';
      assert.match(stderr, /Restore failed/);
    }
    assert.equal(await liveMarker(live), 7, `${scenario.label}: live database intact`);
    const state = await adminQuery(`select datallowconn from pg_database where datname = '${live}'`);
    assert.equal(state[0]!.datallowconn, true, `${scenario.label}: allow_connections re-enabled`);
    const leftovers = await adminQuery(`select datname from pg_database where datname like '${live}_%'`);
    assert.deepEqual(leftovers, [], `${scenario.label}: temporary databases cleaned up`);
    const calls = await readFile(log, 'utf8');
    assert.match(calls, /stop core/, `${scenario.label}: core stopped`);
    const stopIndex = calls.lastIndexOf('stop core');
    const restartIndex = calls.lastIndexOf('up -d core');
    assert.ok(restartIndex > stopIndex, `${scenario.label}: trap restarted the core`);
    assert.equal(/Rolled back:/.test(stderr), scenario.rolledBack, `${scenario.label}: rollback message only when a rename ran`);
    assert.doesNotMatch(stderr, /Start it with:/, `${scenario.label}: no stale start instruction`);
  }
});
