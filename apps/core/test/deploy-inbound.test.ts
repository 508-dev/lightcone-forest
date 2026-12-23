// The hosted inbound-mail deployment (#23): optional, unprivileged, and cut off from Caddy's key store.
// Static checks of the compose files and a real run of the certificate copy script on temporary directories.
// No Docker is used; `docker compose config` was run by hand for both the old and the enabled environment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = promisify(execFile);
const hosted = fileURLToPath(new URL('../../../deploy/hosted/', import.meta.url));
const read = (name: string) => readFile(join(hosted, name), 'utf8');

test('the base compose file and Caddyfile need no inbound variable and start no mail service', async () => {
  const compose = await read('compose.yaml');
  const caddyfile = await read('Caddyfile');
  assert.doesNotMatch(compose, /INBOUND|inbound|2525|"25:/, 'compose.yaml knows nothing of forwarding');
  assert.doesNotMatch(caddyfile, /\{\$LF_INBOUND/, 'the Caddyfile needs no MX host variable');
  assert.match(caddyfile, /^import \/etc\/caddy\/inbound\/\*\.caddy$/m, 'the MX site is only an optional import');
  assert.doesNotMatch(await read('env.example'), /^LF_INBOUND/m, 'the example env enables nothing by default');
});

test('the inbound override runs unprivileged, sees no Caddy data and is limited', async () => {
  const override = await read('compose.inbound.yaml');
  const service = /^  inbound:\n([\s\S]*?)^  caddy:/m.exec(override)![1]!;
  assert.match(service, /user: "10025:10025"/);
  assert.doesNotMatch(service, /user: "0|root/);
  assert.match(service, /read_only: true/);
  assert.match(service, /cap_drop:\n\s+- ALL/);
  assert.match(service, /no-new-privileges:true/);
  assert.match(service, /mem_limit: 256m/);
  assert.match(service, /pids_limit:/);
  assert.match(service, /- "25:2525"/);
  assert.match(service, /- mx_cert:\/mx-cert:ro/);
  assert.doesNotMatch(service, /caddy_data|caddy-data/, 'the bridge never mounts Caddy storage');
  assert.match(service, /LF_INBOUND_TLS_KEY_FILE: \/mx-cert\/mx\.key/);
  assert.match(override, /\.\/Caddyfile\.inbound:\/etc\/caddy\/inbound\/mx\.caddy:ro/);
  assert.match(await read('Caddyfile.inbound'), /^\{\$LF_INBOUND_MX_HOST\} \{/m);
});

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'lf-mx-cert-'));
  const host = 'mx.example.net';
  const storage = join(dir, 'caddy');
  const certDir = join(storage, 'caddy/certificates/acme-v02.api.letsencrypt.org-directory', host);
  await mkdir(certDir, { recursive: true });
  await mkdir(join(storage, 'caddy/certificates/acme-v02.api.letsencrypt.org-directory/other.example.net'), { recursive: true });
  await writeFile(join(certDir, `${host}.crt`), 'CERT-1');
  await writeFile(join(certDir, `${host}.key`), 'KEY-1', { mode: 0o600 });
  await writeFile(join(storage, 'caddy/certificates/acme-v02.api.letsencrypt.org-directory/other.example.net/other.example.net.key'), 'OTHER-KEY');
  await writeFile(join(storage, 'caddy/acme-account.key'), 'ACCOUNT-KEY');
  await mkdir(join(storage, 'caddy/locks'), { recursive: true });
  return { dir, host, storage, certDir, dest: join(dir, 'mx-cert') };
}
const copy = (s: { storage: string; dest: string; host: string }, host = s.host) =>
  run('sh', [join(hosted, 'copy-mx-cert.sh'), s.storage, s.dest, host, String(process.getuid?.() ?? 0)]).then(r => ({ code: 0, out: r.stdout }), (e: { code: number; stderr: string }) => ({ code: e.code, out: e.stderr }));

test('the certificate copy takes only the MX host certificate and key, with the key at 0400', async () => {
  const s = await scratch();
  try {
    assert.equal((await copy(s)).code, 0);
    assert.deepEqual((await readdir(s.dest)).sort(), ['mx.crt', 'mx.key'], 'nothing else of Caddy storage is copied');
    assert.equal(await readFile(join(s.dest, 'mx.crt'), 'utf8'), 'CERT-1');
    assert.equal(await readFile(join(s.dest, 'mx.key'), 'utf8'), 'KEY-1');
    assert.equal((await stat(join(s.dest, 'mx.key'))).mode & 0o777, 0o400);
    assert.equal((await stat(join(s.dest, 'mx.crt'))).mode & 0o777, 0o444);
    // Nothing changed: untouched (same modification time). A renewal is picked up.
    const before = (await stat(join(s.dest, 'mx.key'))).mtimeMs;
    assert.match((await copy(s)).out, /already up to date/);
    assert.equal((await stat(join(s.dest, 'mx.key'))).mtimeMs, before);
    await chmod(s.dest, 0o755);
    await writeFile(join(s.certDir, `${s.host}.crt`), 'CERT-2');
    await writeFile(join(s.certDir, `${s.host}.key`), 'KEY-2');
    assert.equal((await copy(s)).code, 0);
    assert.equal(await readFile(join(s.dest, 'mx.crt'), 'utf8'), 'CERT-2');
    assert.equal(await readFile(join(s.dest, 'mx.key'), 'utf8'), 'KEY-2');
    assert.equal((await stat(join(s.dest, 'mx.key'))).mode & 0o777, 0o400);
  } finally { await chmod(s.dest, 0o755).catch(() => {}); await rm(s.dir, { recursive: true, force: true }); }
});

test('the certificate copy fails without touching the destination when Caddy has no certificate, and refuses odd host names', async () => {
  const s = await scratch();
  try {
    await mkdir(s.dest);
    await writeFile(join(s.dest, 'mx.crt'), 'KEEP');
    const missing = await copy(s, 'nothere.example.net');
    assert.equal(missing.code, 1);
    assert.match(missing.out, /no certificate for the MX host yet/);
    assert.equal(await readFile(join(s.dest, 'mx.crt'), 'utf8'), 'KEEP');
    for (const host of ['../../etc', 'a/b', '.hidden', 'a..b', '']) assert.equal((await copy(s, host)).code, host === '' ? 1 : 2, host);
  } finally { await rm(s.dir, { recursive: true, force: true }); }
});

test('the sync script runs one throwaway container with no network and only the two volumes', async () => {
  const script = await read('sync-mx-cert.sh');
  assert.match(script, /--network none/);
  assert.match(script, /--read-only/);
  assert.match(script, /--cap-drop ALL/);
  assert.match(script, /\$\{PROJECT\}_caddy_data:\/caddy-data:ro/);
  assert.match(script, /\$\{PROJECT\}_mx_cert:\/mx-cert/);
  assert.doesNotMatch(script, /--privileged|docker\.sock/);
  assert.match(await read('systemd/lightcone-mx-cert.timer'), /OnCalendar=daily/);
});

test('deploy.sh passes every file of a colon-separated LF_COMPOSE_FILE to compose, in order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lf-deploy-files-'));
  try {
    const bin = join(dir, 'bin');
    await mkdir(bin);
    const log = join(dir, 'docker.log');
    await writeFile(join(bin, 'docker'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
    const envFile = join(dir, 'hosted.env');
    await writeFile(envFile, ['LF_DB_NAME=testdb', 'LF_DEPLOY_READY_TIMEOUT_SECONDS=2', `LF_BACKUP_DIR=${join(dir, 'backups')}`, ''].join('\n'));
    const files = `${join(hosted, 'compose.yaml')}:${join(hosted, 'compose.inbound.yaml')}`;
    const result = await run('bash', [join(hosted, 'deploy.sh')], { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, LF_ENV_FILE: envFile, LF_COMPOSE_FILE: files } });
    assert.match(result.stdout, /Deploy complete\./);
    const calls = await readFile(log, 'utf8');
    assert.match(calls, new RegExp(`-f ${join(hosted, 'compose.yaml')} -f ${join(hosted, 'compose.inbound.yaml')} up -d --remove-orphans`));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
