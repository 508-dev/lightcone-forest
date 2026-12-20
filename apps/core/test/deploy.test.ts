// First-deploy backup skip in deploy.sh (#30), tested with a docker stub on PATH (no Docker).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const deployScript = join(root, 'deploy/hosted/deploy.sh');

let dir = '';

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lf-deploy-test-'));
});
after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function stubDocker(mode: 'first' | 'ps-fails'): Promise<{ bin: string; log: string }> {
  const bin = join(dir, `bin-${mode}`);
  await mkdir(bin, { recursive: true });
  const log = join(dir, `docker-${mode}.log`);
  const script = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${log}"
if [[ "$*" == *"ps -a -q db"* ]]; then
  ${mode === 'first' ? 'exit 0' : 'exit 1'}
fi
if [[ "$*" == *"pg_dump"* ]]; then
  exit 1
fi
if [[ "$*" == *"psql"* ]]; then
  echo none
  exit 0
fi
exit 0
`;
  await writeFile(join(bin, 'docker'), script, { mode: 0o755 });
  await chmod(join(bin, 'docker'), 0o755);
  return { bin, log };
}

function hostedEnvFile(): string {
  const file = join(dir, 'hosted.env');
  return file;
}

test('first deploy with no db container skips the pre-deploy backup and prints a notice', async () => {
  const stub = await stubDocker('first');
  const envFile = hostedEnvFile();
  await writeFile(envFile, [
    'LF_DB_NAME=testdb',
    'LF_DEPLOY_READY_TIMEOUT_SECONDS=2',
    'LF_IMAGE=ghcr.io/example/lightcone:0.1.0',
    `LF_BACKUP_DIR=${join(dir, 'backups')}`,
    'LF_BACKUP_GPG_RECIPIENT=AAAA',
    `LF_BACKUP_OFFSITE=${join(dir, 'offsite')}`,
    '',
  ].join('\n'));
  const env = { ...process.env, PATH: `${stub.bin}:${process.env.PATH ?? ''}`, LF_ENV_FILE: envFile };
  const result = await run('bash', [deployScript], { env });
  assert.match(result.stdout, /No db container yet \(first deploy\); skipping the pre-deploy backup\./);
  assert.match(result.stdout, /Deploy complete\./);
  const calls = await readFile(stub.log, 'utf8');
  assert.match(calls, /compose .*ps -a -q db/);
  assert.match(calls, /compose .*pull/);
  assert.match(calls, /compose .*up -d --remove-orphans/);
  assert.doesNotMatch(calls, /pg_dump/, 'the backup was not attempted on a first deploy');
});

test('a failing compose ps is not treated as a first deploy; the backup is attempted', async () => {
  const stub = await stubDocker('ps-fails');
  const envFile = hostedEnvFile();
  await writeFile(envFile, [
    'LF_DB_NAME=testdb',
    'LF_DEPLOY_READY_TIMEOUT_SECONDS=2',
    `LF_BACKUP_DIR=${join(dir, 'backups-fail')}`,
    'LF_BACKUP_GPG_RECIPIENT=AAAA',
    `LF_BACKUP_OFFSITE=${join(dir, 'offsite-fail')}`,
    '',
  ].join('\n'));
  // Make the backup directory absolute and present so backup.sh reaches the docker stub.
  await mkdir(join(dir, 'backups-fail'), { recursive: true });
  const env = { ...process.env, PATH: `${stub.bin}:${process.env.PATH ?? ''}`, LF_ENV_FILE: envFile };
  await assert.rejects(run('bash', [deployScript], { env }));
  const calls = await readFile(stub.log, 'utf8');
  assert.match(calls, /ps -a -q db/);
  assert.match(calls, /pg_dump/, 'a failed ps must not skip the backup');
});
