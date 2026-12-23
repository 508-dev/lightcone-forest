// The hosted inbound-mail deployment (#23): optional, unprivileged, and cut off from Caddy's key store.
// Static checks of the compose files and a real run of the certificate copy script on temporary directories.
// No Docker is used; `docker compose config` was run by hand for both the old and the enabled environment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, writeFile } from 'node:fs/promises';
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
  assert.match(service, /LF_INBOUND_TLS_CERT_FILE: \/mx-cert\/current\/mx\.crt/);
  assert.doesNotMatch(service, /caddy_data|caddy-data/, 'the bridge never mounts Caddy storage');
  assert.match(service, /LF_INBOUND_TLS_KEY_FILE: \/mx-cert\/current\/mx\.key/);
  assert.match(override, /\.\/Caddyfile\.inbound:\/etc\/caddy\/inbound\/mx\.caddy:ro/);
  assert.match(await read('Caddyfile.inbound'), /^\{\$LF_INBOUND_MX_HOST\} \{/m);
});

const hasOpenssl = await run('openssl', ['version']).then(() => true, () => false);

/** A real self-signed certificate and key (throwaway, in a temporary directory). */
async function makePair(dir: string, name: string, host = 'mx.example.net') {
  const cert = join(dir, `${name}.crt`);
  const key = join(dir, `${name}.key`);
  await run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', `/CN=${host}`]);
  return { cert: await readFile(cert, 'utf8'), key: await readFile(key, 'utf8') };
}

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'lf-mx-cert-'));
  const host = 'mx.example.net';
  const storage = join(dir, 'caddy');
  const certDir = join(storage, 'caddy/certificates/acme-v02.api.letsencrypt.org-directory', host);
  await mkdir(certDir, { recursive: true });
  const otherDir = join(storage, 'caddy/certificates/acme-v02.api.letsencrypt.org-directory/other.example.net');
  await mkdir(otherDir, { recursive: true });
  const first = await makePair(dir, 'first');
  await writeFile(join(certDir, `${host}.crt`), first.cert);
  await writeFile(join(certDir, `${host}.key`), first.key, { mode: 0o600 });
  await writeFile(join(otherDir, 'other.example.net.key'), 'OTHER-KEY');
  await writeFile(join(storage, 'caddy/acme-account.key'), 'ACCOUNT-KEY');
  return { dir, host, storage, certDir, dest: join(dir, 'mx-cert'), first };
}
type Scratch = Awaited<ReturnType<typeof scratch>>;
const copy = (s: Scratch, host = s.host, env: Record<string, string> = {}) =>
  run('sh', [join(hosted, 'copy-mx-cert.sh'), s.storage, s.dest, host, String(process.getuid?.() ?? 0)], { env: { ...process.env, ...env } })
    .then(r => ({ code: 0, out: r.stdout }), (e: { code: number; stderr: string }) => ({ code: e.code, out: e.stderr }));
const current = async (s: Scratch) => ({
  target: await readlink(join(s.dest, 'current')),
  cert: await readFile(join(s.dest, 'current/mx.crt'), 'utf8'), key: await readFile(join(s.dest, 'current/mx.key'), 'utf8'),
});
/** Does this directory's pair load together? (the check the bridge itself makes when it starts) */
const loads = (dir: string) => run('python3', ['-I', '-c', 'import ssl, sys\nc = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)\nc.load_cert_chain(sys.argv[1], sys.argv[2])',
  join(dir, 'mx.crt'), join(dir, 'mx.key')]).then(() => true, () => false);
const cleanup = async (s: Scratch) => { await run('chmod', ['-R', 'u+w', s.dir]).catch(() => {}); await rm(s.dir, { recursive: true, force: true }); };

/** A directory on PATH whose `mv` fails on its Nth call, to interrupt a publication between its steps. */
async function failingMv(dir: string, failOn: number) {
  const bin = join(dir, `bin-${failOn}`);
  await mkdir(bin);
  const real = (await run('sh', ['-c', 'command -v mv'])).stdout.trim();
  const counter = join(dir, `mv-count-${failOn}`);
  await writeFile(counter, '0');
  await writeFile(join(bin, 'mv'), `#!/bin/sh\nn=$(($(cat "${counter}") + 1))\necho $n > "${counter}"\nif [ "$n" = "${failOn}" ]; then echo "injected mv failure" >&2; exit 9; fi\nexec ${real} "$@"\n`, { mode: 0o755 });
  return `${bin}:${process.env.PATH ?? ''}`;
}

test('the certificate copy publishes a checked pair as a new release, key 0400, and copies nothing else', { skip: !hasOpenssl }, async () => {
  const s = await scratch();
  try {
    assert.equal((await copy(s)).code, 0);
    assert.deepEqual((await readdir(s.dest)).filter(n => !n.startsWith('.')).sort(), ['current', 'releases']);
    const published = await current(s);
    assert.equal(published.cert, s.first.cert);
    assert.equal(published.key, s.first.key);
    assert.match(published.target, /^releases\/r\d{8}T\d{6}Z-\d+$/);
    assert.equal((await stat(join(s.dest, 'current/mx.key'))).mode & 0o777, 0o400);
    assert.equal((await stat(join(s.dest, 'current/mx.crt'))).mode & 0o777, 0o444);
    assert.deepEqual(await readdir(join(s.dest, 'current')), ['mx.crt', 'mx.key'], 'nothing else of Caddy storage is copied');
    assert.equal(await loads(join(s.dest, 'current')), true);
    // Nothing changed: untouched.
    assert.match((await copy(s)).out, /already up to date/);
    assert.equal((await current(s)).target, published.target);
  } finally { await cleanup(s); }
});

test('a renewal switches to a new release atomically, keeps the previous one and prunes older ones', { skip: !hasOpenssl }, async () => {
  const s = await scratch();
  try {
    const targets: string[] = [];
    for (const name of ['second', 'third', 'fourth']) {
      assert.equal((await copy(s)).code, 0);
      targets.push((await current(s)).target);
      const next = await makePair(s.dir, name);
      await writeFile(join(s.certDir, `${s.host}.crt`), next.cert);
      await writeFile(join(s.certDir, `${s.host}.key`), next.key);
      await new Promise(resolve => setTimeout(resolve, 1100));   // release ids have one-second resolution
    }
    assert.equal((await copy(s)).code, 0);
    targets.push((await current(s)).target);
    assert.equal(new Set(targets).size, 4, 'each renewal is its own release');
    const releases = (await readdir(join(s.dest, 'releases'))).sort();
    assert.deepEqual(releases.map(n => `releases/${n}`), targets.slice(-2), 'the current and the previous release remain');
    assert.equal(await loads(join(s.dest, 'current')), true);
  } finally { await cleanup(s); }
});

test('an interrupted publication leaves the old pair in place and loadable, and a rerun finishes the job', { skip: !hasOpenssl }, async () => {
  const s = await scratch();
  try {
    assert.equal((await copy(s)).code, 0);
    const before = await current(s);
    const renewed = await makePair(s.dir, 'renewed');
    await writeFile(join(s.certDir, `${s.host}.crt`), renewed.cert);
    await writeFile(join(s.certDir, `${s.host}.key`), renewed.key);
    await new Promise(resolve => setTimeout(resolve, 1100));
    // The mv calls are: 1 the new release into place, 2 the switch of `current`. Fail each in turn.
    for (const failOn of [1, 2]) {
      const failed = await copy(s, s.host, { PATH: await failingMv(s.dir, failOn) });
      assert.equal(failed.code, 9, `mv ${failOn} was made to fail`);
      const after = await current(s);
      assert.deepEqual(after, before, `the old pair is intact after a failure at mv ${failOn}`);
      assert.equal(await loads(join(s.dest, 'current')), true, 'and a restart would load a consistent pair');
      assert.deepEqual((await readdir(join(s.dest, 'releases'))).filter(n => n.startsWith('.new-')), [], 'no half-built release is left');
      // Nor a release that was moved into place and never became `current`, nor the half-made symlink.
      assert.deepEqual((await readdir(join(s.dest, 'releases'))).map(n => `releases/${n}`), [before.target], `no orphan release after a failure at mv ${failOn}`);
      assert.deepEqual((await readdir(s.dest)).filter(n => n.startsWith('.') && n !== '.lock'), [], 'no .current.new is left');
    }
    assert.equal((await copy(s)).code, 0, 'the retry succeeds');
    const done = await current(s);
    assert.equal(done.cert, renewed.cert);
    assert.equal(done.key, renewed.key);
    assert.equal(await loads(join(s.dest, 'current')), true);
  } finally { await cleanup(s); }
});

test('the prune keeps exactly the current release and the newest one before it, even when one name is inside another', { skip: !hasOpenssl }, async () => {
  const s = await scratch();
  try {
    assert.equal((await copy(s)).code, 0);
    const first = (await current(s)).target;
    // An old release whose name is inside a kept name (the kept name minus its last digit, so it sorts before it): a
    // substring test would keep it, an exact one removes it.
    const kept = first.replace('releases/', '');
    for (const name of [kept.slice(0, -1), 'r20200101T000000Z-1']) {
      await mkdir(join(s.dest, 'releases', name));
      await writeFile(join(s.dest, 'releases', name, 'mx.crt'), 'old');
    }
    const renewed = await makePair(s.dir, 'renewed');
    await writeFile(join(s.certDir, `${s.host}.crt`), renewed.cert);
    await writeFile(join(s.certDir, `${s.host}.key`), renewed.key);
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal((await copy(s)).code, 0);
    const now = (await current(s)).target;
    assert.notEqual(now, first);
    // The previous release is the newest by name other than the current one: here a fake 2020 one is older than the real first.
    assert.deepEqual((await readdir(join(s.dest, 'releases'))).map(n => `releases/${n}`).sort(), [first, now].sort());
  } finally { await cleanup(s); }
});

test('a key that does not match the certificate is never published', { skip: !hasOpenssl }, async () => {
  const s = await scratch();
  try {
    assert.equal((await copy(s)).code, 0);
    const before = await current(s);
    const other = await makePair(s.dir, 'other');
    await writeFile(join(s.certDir, `${s.host}.crt`), other.cert);           // a new certificate, the old key
    const mismatched = await copy(s);
    assert.equal(mismatched.code, 4);
    assert.match(mismatched.out, /do not match/);
    assert.deepEqual(await current(s), before);
    await writeFile(join(s.certDir, `${s.host}.crt`), 'not a certificate');
    assert.equal((await copy(s)).code, 4);
    assert.deepEqual(await current(s), before);
  } finally { await cleanup(s); }
});

test('two syncs at once take turns', { skip: !hasOpenssl }, async () => {
  const s = await scratch();
  try {
    const results = await Promise.all([copy(s), copy(s), copy(s)]);
    assert.ok(results.every(r => [0, 3].includes(r.code)), JSON.stringify(results));
    assert.ok(results.some(r => r.code === 0));
    assert.equal(await loads(join(s.dest, 'current')), true);
    assert.equal((await readdir(join(s.dest, 'releases'))).length, 1);
  } finally { await cleanup(s); }
});

test('the certificate copy fails without touching the destination when Caddy has no certificate, and refuses odd host names', { skip: !hasOpenssl }, async () => {
  const s = await scratch();
  try {
    assert.equal((await copy(s)).code, 0);
    const before = await current(s);
    const missing = await copy(s, 'nothere.example.net');
    assert.equal(missing.code, 1);
    assert.match(missing.out, /no certificate for the MX host yet/);
    assert.deepEqual(await current(s), before);
    for (const host of ['../../etc', 'a/b', '.hidden', 'a..b', '']) assert.equal((await copy(s, host)).code, host === '' ? 1 : 2, host);
  } finally { await cleanup(s); }
});

test('the sync script runs one throwaway container with no network and only the two volumes', async () => {
  const script = await read('sync-mx-cert.sh');
  assert.match(script, /--network none/);
  assert.match(script, /--read-only/);
  assert.match(script, /--cap-drop ALL/);
  assert.match(script, /\$\{PROJECT\}_caddy_data:\/caddy-data:ro/);
  assert.match(script, /\$\{PROJECT\}_mx_cert:\/mx-cert/);
  assert.doesNotMatch(script, /--privileged|docker\.sock/);
  assert.doesNotMatch(script, /LF_INBOUND_UID/, 'the bridge user is fixed, in one place per file, and not a setting');
  assert.match(script, /^OWNER=10025$/m);
  assert.match(await read('compose.inbound.yaml'), /user: "10025:10025"/);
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
