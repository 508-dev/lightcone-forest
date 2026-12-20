// The image and compose files: what they promise, checked statically (no Docker needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertSafeConfig, checkBindAddress, readConfig } from '../src/config.ts';
import { loopbackHost } from '../src/pipeline/steps.ts';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const secrets = { LF_OWNER_PASSWORD: 'o-secret', LF_APP_PASSWORD: 'a-secret', LF_SYSTEM_PASSWORD: 's-secret', LF_LINK_SECRET: 'l-secret' };

test('the core in a container starts without the superuser password; the CLI still needs a real one', () => {
  const inContainer = readConfig({ ...secrets, LF_HOST: '0.0.0.0', LF_DB_HOST: 'db' });
  assert.doesNotThrow(() => assertSafeConfig(inContainer, { superuser: false }));
  assert.throws(() => assertSafeConfig(inContainer), /LF_ADMIN_PASSWORD/);
  assert.throws(() => assertSafeConfig(readConfig({ ...secrets, LF_APP_PASSWORD: 'lf_app_dev', LF_DB_HOST: 'db' }), { superuser: false }), /development default/);
  assert.doesNotThrow(() => assertSafeConfig(readConfig({})), 'loopback development is unchanged');
  assert.throws(() => assertSafeConfig(readConfig({ ...secrets, LF_LINK_SECRET: 'gf_link_secret_dev', LF_DB_HOST: 'db' }), { superuser: false }),
    /development default/, 'the link secret default from before the rename is a development secret too');
  assert.match(checkBindAddress(inContainer, { LF_ALLOW_NON_LOOPBACK: '1', LF_CONTAINER: '1' })!, /inside the container/);
  assert.match(checkBindAddress(inContainer, { LF_ALLOW_NON_LOOPBACK: '1' })!, /^WARNING/);
  assert.equal(loopbackHost('0.0.0.0'), '127.0.0.1');
  assert.equal(loopbackHost('::'), '[::1]');
  assert.equal(loopbackHost('127.0.0.1'), '127.0.0.1');
});

test('image and compose: non-root, health check, no private files, loopback by default, superuser only for bootstrap', () => {
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /^FROM node:22-slim AS deps$/m);
  assert.match(dockerfile, /pnpm install --frozen-lockfile --prod/);
  assert.match(dockerfile, /apt-get install -y --no-install-recommends python3/);
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^HEALTHCHECK .*\n.*\/healthz/m);
  assert.doesNotMatch(dockerfile, /^# syntax=/m, 'no frontend image to pull');
  const ignored = read('.dockerignore').split('\n');
  for (const path of ['.git', 'var', 'research', '.env', '**/node_modules']) assert.ok(ignored.includes(path), path);

  const compose = read('compose.yaml');
  assert.match(compose, /image: postgres:17/);
  assert.match(compose, /"\$\{LF_BIND_ADDRESS:-127\.0\.0\.1\}:\$\{LF_BIND_PORT:-47801\}:47801"/);
  assert.match(compose, /pgdata:\/var\/lib\/postgresql\/data/);
  assert.match(compose, /state:\/app\/var/);
  assert.doesNotMatch(compose.split('core:')[0]!, /ports:/, 'the database is not published');
  const entrypoint = read('docker/entrypoint.sh');
  assert.ok(entrypoint.indexOf('cli.ts bootstrap') < entrypoint.indexOf('cli.ts migrate'));
  assert.ok(entrypoint.indexOf('unset LF_ADMIN_PASSWORD') < entrypoint.indexOf('exec node apps/core/src/index.ts'));

  // The development compose file keeps its pre-rename volume and database names, so existing volumes keep working.
  const dev = read('compose.dev.yaml');
  assert.match(dev, /gf_pgdata:\/var\/lib\/postgresql\/data/);
  assert.match(dev, /POSTGRES_DB: gf/);

  // Every LF_* variable the code reads is in .env.example (test-only ones aside).
  const example = read('.env.example');
  const used = new Set(['LF_HOST', 'LF_PORT', 'LF_DB_HOST', 'LF_DB_PORT', 'LF_DB_NAME', 'LF_OWNER_PASSWORD', 'LF_APP_PASSWORD', 'LF_SYSTEM_PASSWORD',
    'LF_ADMIN_PASSWORD', 'LF_LINK_SECRET', 'LF_PUBLIC_BASE_URL', 'LF_SECRETS_KEY', 'LF_JOBS', 'LF_ALLOW_NON_LOOPBACK', 'LF_MAX_BODY_BYTES',
    'LF_MAX_ITEMS', 'LF_LLM_BASE_URL', 'LF_LLM_MODEL', 'LF_LLM_API_KEY', 'LF_EMBEDDING_BASE_URL', 'LF_EMBEDDING_MODEL', 'LF_EMBEDDING_API_KEY',
    'LF_EMBEDDING_QUERY_TEMPLATE', 'LF_EMBEDDING_BATCH_SIZE', 'LF_WAYBACK_FALLBACK', 'LF_EDITION_WAIT_MS', 'LF_ARTICLE_SUMMARY_MAX_INPUT',
    'LF_DISCUSSION_MAX_REPLIES', 'LF_DISCUSSION_MAX_CHARS', 'LF_DISCUSSION_COMMENT_TRUNCATE',
    'LF_JOB_CONCURRENCY', 'LF_MODEL_CONCURRENCY_CHAT', 'LF_MODEL_CONCURRENCY_EMBEDDING',
    'LF_METRICS', 'LF_METRICS_TOKEN', 'LF_TRUSTED_PROXIES', 'LF_DELETION_LEDGER_FILE',
    'LF_CHECK_QUEUE_STUCK_SECONDS', 'LF_CHECK_RUN_FAILURE_RATE',
    'LF_CHECK_MODEL_ERROR_RATE', 'LF_CHECK_MIN_SAMPLE', 'LF_CHECK_MIN_DISK_GB', 'LF_CHECK_BACKUP_MAX_AGE_HOURS',
    'LF_BACKUP_STAMP_FILE', 'LF_BACKUP_DIR', 'LF_BACKUP_GPG_RECIPIENT', 'LF_BACKUP_OFFSITE']);
  for (const name of used) assert.match(example, new RegExp(`^#? ?${name}=`, 'm'), name);
  assert.doesNotMatch(example, /^LF_SECRETS_KEY=\S/m, 'no key in the example');
});
