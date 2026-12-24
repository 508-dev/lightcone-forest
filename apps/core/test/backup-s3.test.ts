// Off-site backups to an S3-compatible target (Backblaze B2): signed uploads, skip-existing,
// verification, stamp behaviour, S3 restore, SigV4 validation and SSH target regression.
// Uses a fake HTTPS S3 server on loopback written with Node built-ins, a throwaway GPG key and
// local tools; no Docker and no network calls outside loopback.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createPool, createKysely } from '../src/db/pool.ts';
import { withSystem } from '../src/db/scope.ts';
import { migrationsPending } from '../src/db/migrate.ts';

const toolChecks: Array<[string, string[]]> = [
  ['pg_dump', ['--version']],
  ['pg_restore', ['--version']],
  ['gpg', ['--version']],
  ['rsync', ['--version']],
  ['bash', ['--version']],
  ['curl', ['--version']],
  ['md5sum', ['--version']],
  ['openssl', ['version']],
];
const missingTools = toolChecks.filter(([tool, args]) => {
  const result = spawnSync(tool, args, { stdio: 'ignore' });
  return result.error !== undefined || result.status !== 0;
}).map(([tool]) => tool);
const skip = missingTools.length ? `missing tools: ${missingTools.join(', ')}` : false;

const root = fileURLToPath(new URL('../../../', import.meta.url));
const backupScript = join(root, 'deploy/hosted/backup.sh');
const restoreScript = join(root, 'deploy/hosted/restore.sh');
const run = promisify(execFile);
const exec = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => run(cmd, args, { env, maxBuffer: 8 * 1024 * 1024 });

const KEY_ID = 'test-key-id-not-real';
const SECRET = 'test-secret-not-real';
const REGION = 'eu-central-003';
const BUCKET = 'test-bucket';
const realCurl = spawnSync('sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).stdout.trim();
const realRsync = spawnSync('sh', ['-c', 'command -v rsync'], { encoding: 'utf8' }).stdout.trim();

interface StoredObject {
  body: Buffer;
  etag: string;
  sizeOverride?: number;
}

interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  validSignature: boolean;
  signatureError?: string;
}

interface Behavior {
  failPutRemaining: number;
  failPutStatus: number;
  failListRemaining: number;
  failListStatus: number;
  corruptEtagNext: boolean;
  corruptSizeNext: boolean;
  corruptGetEtagNext: boolean;
  shortGetBodyRemaining: number;
}

class FakeS3 {
  url = '';
  readonly certPath: string;
  readonly objects = new Map<string, StoredObject>();
  requests: RecordedRequest[] = [];
  expectedKeyId = KEY_ID;
  expectedSecret = SECRET;
  expectedRegion = REGION;
  expectedService = 's3';
  behavior: Behavior = FakeS3.defaultBehavior();
  private readonly server;

  constructor(keyPath: string, certPath: string) {
    this.certPath = certPath;
    this.server = createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (req, res) => {
      this.handle(req, res).catch(error => {
        res.writeHead(500);
        res.end(String(error));
      });
    });
  }

  static defaultBehavior(): Behavior {
    return {
      failPutRemaining: 0,
      failPutStatus: 500,
      failListRemaining: 0,
      failListStatus: 500,
      corruptEtagNext: false,
      corruptSizeNext: false,
      corruptGetEtagNext: false,
      shortGetBodyRemaining: 0,
    };
  }

  async listen(): Promise<void> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    if (address === null || typeof address === 'string') throw new Error('fake S3 did not get a port');
    this.url = `https://127.0.0.1:${address.port}`;
  }

  reset(): void {
    this.objects.clear();
    this.requests = [];
    this.expectedKeyId = KEY_ID;
    this.expectedSecret = SECRET;
    this.expectedRegion = REGION;
    this.expectedService = 's3';
    this.behavior = FakeS3.defaultBehavior();
  }

  seed(key: string, body: Buffer): void {
    const etag = `"${createHash('md5').update(body).digest('hex')}"`;
    this.objects.set(`/${BUCKET}/${key}`, { body, etag });
  }

  close(): Promise<void> {
    return new Promise(resolve => this.server.close(() => resolve()));
  }

  private verify(req: IncomingMessage): { ok: boolean; reason?: string } {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string') return { ok: false, reason: 'missing authorization' };
    const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
    if (!match) return { ok: false, reason: 'authorization header shape' };
    const [, keyId, date, region, service, signedHeadersText, signature] = match;
    if (keyId !== this.expectedKeyId) return { ok: false, reason: 'unknown key id' };
    if (region !== this.expectedRegion) return { ok: false, reason: `wrong region ${region}` };
    if (service !== this.expectedService) return { ok: false, reason: `wrong service ${service}` };
    const amzDate = req.headers['x-amz-date'];
    const payloadHash = req.headers['x-amz-content-sha256'];
    if (typeof amzDate !== 'string' || typeof payloadHash !== 'string') return { ok: false, reason: 'missing signing headers' };
    if (!amzDate.startsWith(date)) return { ok: false, reason: 'credential date mismatch' };
    const signedHeaders = signedHeadersText!.split(';');
    if (!signedHeaders.includes('host') || !signedHeaders.includes('x-amz-date') || !signedHeaders.includes('x-amz-content-sha256')) {
      return { ok: false, reason: 'signed headers missing host/date/payload' };
    }
    if (req.method === 'PUT' && !signedHeaders.includes('content-md5')) {
      return { ok: false, reason: 'SignedHeaders missing content-md5 for PUT' };
    }
    const raw = req.url ?? '/';
    const qIndex = raw.indexOf('?');
    const pathname = qIndex === -1 ? raw : raw.slice(0, qIndex);
    const awsEncode = (part: string) => {
      let decoded = part;
      try { decoded = decodeURIComponent(part); } catch { /* keep raw */ }
      return encodeURIComponent(decoded).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
    };
    const query = qIndex === -1 ? '' : raw.slice(qIndex + 1).split('&').filter(Boolean).map(part => {
      const eq = part.indexOf('=');
      const key = eq === -1 ? part : part.slice(0, eq);
      const value = eq === -1 ? '' : part.slice(eq + 1);
      return `${awsEncode(key)}=${awsEncode(value)}`;
    }).sort().join('&');
    let canonicalHeaders = '';
    for (const name of signedHeaders) {
      const value = req.headers[name];
      if (value === undefined) return { ok: false, reason: `signed header missing: ${name}` };
      const text = (Array.isArray(value) ? value.join(',') : value).replace(/\s+/g, ' ').trim();
      canonicalHeaders += `${name}:${text}\n`;
    }
    const canonicalRequest = [
      req.method ?? 'GET',
      pathname,
      query,
      canonicalHeaders,
      signedHeaders.join(';'),
      payloadHash,
    ].join('\n');
    const scope = `${date}/${region}/${service}/aws4_request`;
    const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${createHash('sha256').update(canonicalRequest).digest('hex')}`;
    const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();
    const kDate = hmac(`AWS4${this.expectedSecret}`, date!);
    const kRegion = hmac(kDate, region!);
    const kService = hmac(kRegion, service!);
    const kSigning = hmac(kService, 'aws4_request');
    const expected = hmac(kSigning, stringToSign).toString('hex');
    if (expected.length !== signature!.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(signature!))) {
      return { ok: false, reason: 'signature mismatch' };
    }
    return { ok: true };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = req.url ?? '/';
    const qIndex = raw.indexOf('?');
    const path = qIndex === -1 ? raw : raw.slice(0, qIndex);
    const query = qIndex === -1 ? '' : raw.slice(qIndex + 1);
    const verification = this.verify(req);
    const record = () => this.requests.push({
      method: req.method ?? '',
      path,
      query,
      validSignature: verification.ok,
      signatureError: verification.reason,
    });

    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
      record();
      if (!verification.ok) {
        res.writeHead(403, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
        return;
      }
      if (this.behavior.failPutRemaining > 0) {
        this.behavior.failPutRemaining--;
        res.writeHead(this.behavior.failPutStatus, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>InternalError</Code></Error>');
        return;
      }
      const body = Buffer.concat(chunks);
      const expectedMd5 = createHash('md5').update(body).digest('base64');
      if (req.headers['content-md5'] !== expectedMd5) {
        res.writeHead(400, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>BadDigest</Code></Error>');
        return;
      }
      let etag = `"${createHash('md5').update(body).digest('hex')}"`;
      let sizeOverride: number | undefined;
      if (this.behavior.corruptEtagNext) {
        etag = '"0123456789abcdef0123456789abcdef"';
        this.behavior.corruptEtagNext = false;
      }
      if (this.behavior.corruptSizeNext) {
        sizeOverride = Math.max(0, body.length - 1);
        this.behavior.corruptSizeNext = false;
      }
      this.objects.set(path, { body, etag, sizeOverride });
      res.writeHead(200, { ETag: etag, 'Content-Length': '0' });
      res.end();
      return;
    }

    record();
    if (!verification.ok) {
      res.writeHead(403, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
      return;
    }
    if (req.method === 'GET' && path === `/${BUCKET}` && new URLSearchParams(query).get('list-type') === '2') {
      if (this.behavior.failListRemaining > 0) {
        this.behavior.failListRemaining--;
        res.writeHead(this.behavior.failListStatus, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>InternalError</Code></Error>');
        return;
      }
      const prefix = new URLSearchParams(query).get('prefix') ?? '';
      const contents: string[] = [];
      for (const objectPath of this.objects.keys()) {
        const objectKey = objectPath.slice(`/${BUCKET}/`.length);
        if (objectPath.startsWith(`/${BUCKET}/${prefix}`)) {
          contents.push(`<Contents><Key>${objectKey}</Key></Contents>`);
        }
      }
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${BUCKET}</Name><Prefix>${prefix}</Prefix>${contents.join('')}</ListBucketResult>`;
      res.writeHead(200, { 'Content-Type': 'application/xml', 'Content-Length': String(Buffer.byteLength(xml)) });
      res.end(xml);
      return;
    }
    if (req.method === 'HEAD' || req.method === 'GET') {
      const entry = this.objects.get(path);
      if (!entry) {
        res.writeHead(404, { 'Content-Length': '0' });
        res.end();
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Length': String(entry.sizeOverride ?? entry.body.length),
          ETag: entry.etag,
        });
        res.end();
      } else if (this.behavior.shortGetBodyRemaining > 0) {
        this.behavior.shortGetBodyRemaining--;
        const truncated = entry.body.subarray(0, Math.max(0, entry.body.length - 16));
        res.writeHead(200, {
          'Content-Length': String(entry.body.length),
          ETag: entry.etag,
          Connection: 'close',
        });
        res.write(truncated);
        res.end();
      } else if (this.behavior.corruptGetEtagNext) {
        this.behavior.corruptGetEtagNext = false;
        res.writeHead(200, {
          'Content-Length': String(entry.body.length),
          ETag: '"0123456789abcdef0123456789abcdef"',
        });
        res.end(entry.body);
      } else {
        res.writeHead(200, { 'Content-Length': String(entry.body.length), ETag: entry.etag });
        res.end(entry.body);
      }
      return;
    }
    if (req.method === 'DELETE') {
      this.objects.delete(path);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  }
}

let t: TestDb | undefined;
let fake: FakeS3;
let dir = '';
let gpgHome = '';
let recipient = '';
let stubBin = '';
let argvLog = '';
const targets: string[] = [];

before(async () => {
  if (skip) return;
  t = await setupTestDb();
  dir = await mkdtemp(join(tmpdir(), 'lf-s3-test-'));
  gpgHome = join(dir, 'gnupg');
  await mkdir(gpgHome, { recursive: true, mode: 0o700 });
  await chmod(gpgHome, 0o700);
  await exec('gpg', ['--homedir', gpgHome, '--batch', '--pinentry-mode', 'loopback', '--passphrase', '',
    '--quick-generate-key', 'S3 Backup Test <backup-s3@example.test>', 'default', 'default', 'never'], process.env);
  const listed = await exec('gpg', ['--homedir', gpgHome, '--with-colons', '--list-keys'], process.env);
  recipient = listed.stdout.split('\n').find(line => line.startsWith('fpr:'))!.split(':')[9]!;
  assert.match(recipient, /^[0-9A-F]{40}$/);

  const tlsDir = join(dir, 'tls');
  await mkdir(tlsDir, { recursive: true });
  const keyPath = join(tlsDir, 'key.pem');
  const certPath = join(tlsDir, 'cert.pem');
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], process.env);
  fake = new FakeS3(keyPath, certPath);
  await fake.listen();

  stubBin = join(dir, 'bin');
  await mkdir(stubBin, { recursive: true });
  argvLog = join(dir, 'curl-argv.log');
  await writeFile(join(stubBin, 'curl'), `#!/bin/sh
{
  for arg in "$@"; do printf '%s\\n' "$arg"; done
  printf '%s\\n' '--'
} >> "$CURL_ARGV_LOG"
exec "$REAL_CURL" "$@"
`, { mode: 0o755 });
  await chmod(join(stubBin, 'curl'), 0o755);
});

after(async () => {
  if (skip) return;
  if (fake) await fake.close();
  if (t) {
    const admin = new Client({ host: t.config.host, port: t.config.port, user: t.config.admin.user, password: t.config.admin.password, database: 'postgres' });
    await admin.connect();
    for (const target of targets) await admin.query(`drop database if exists "${target}" with (force)`).catch(() => {});
    await admin.end();
    await teardownTestDb(t);
  }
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
  delete env.LF_BACKUP_S3_ENDPOINT;
  delete env.LF_BACKUP_S3_REGION;
  delete env.LF_BACKUP_S3_KEY_ID;
  delete env.LF_BACKUP_S3_SECRET;
  delete env.HTTP_PROXY;
  delete env.HTTPS_PROXY;
  delete env.ALL_PROXY;
  delete env.http_proxy;
  delete env.https_proxy;
  delete env.all_proxy;
  env.NO_PROXY = '127.0.0.1';
  env.no_proxy = '127.0.0.1';
  return { ...env, ...overrides };
}

function s3Env(backupDir: string, prefix: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const tmp = join(dir, `tmp-${randomBytes(4).toString('hex')}`);
  mkdirSync(tmp, { recursive: true });
  return localBackupEnv(backupDir, `s3://${BUCKET}/${prefix}`, {
    LF_BACKUP_S3_ENDPOINT: fake.url,
    LF_BACKUP_S3_REGION: REGION,
    LF_BACKUP_S3_KEY_ID: KEY_ID,
    LF_BACKUP_S3_SECRET: SECRET,
    CURL_CA_BUNDLE: fake.certPath,
    PATH: `${stubBin}:${process.env.PATH ?? ''}`,
    REAL_CURL: realCurl,
    CURL_ARGV_LOG: argvLog,
    TMPDIR: tmp,
    ...overrides,
  });
}

async function freshTarget(): Promise<{ name: string; admin: Client }> {
  assert.ok(t);
  const name = `lf_s3_restore_${process.pid}_${randomBytes(4).toString('hex')}`;
  const admin = new Client({ host: t.config.host, port: t.config.port, user: t.config.admin.user, password: t.config.admin.password, database: 'postgres' });
  await admin.connect();
  await admin.query(`create database "${name}"`);
  targets.push(name);
  return { name, admin };
}

async function dropTarget(name: string): Promise<void> {
  assert.ok(t);
  const admin = new Client({ host: t.config.host, port: t.config.port, user: t.config.admin.user, password: t.config.admin.password, database: 'postgres' });
  await admin.connect();
  try { await admin.query(`drop database if exists "${name}" with (force)`); }
  finally { await admin.end(); }
}

async function lfTableCount(name: string): Promise<number> {
  assert.ok(t);
  const client = new Client({ host: t.config.host, port: t.config.port, user: t.config.admin.user, password: t.config.admin.password, database: name });
  await client.connect();
  try {
    const result = await client.query<{ n: number }>("select count(*)::int as n from pg_tables where schemaname = 'lf'");
    return result.rows[0]?.n ?? 0;
  } finally {
    await client.end();
  }
}

async function listFilesRecursive(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) files.push(...await listFilesRecursive(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

async function assertCredentialsHidden(texts: string[], dirs: string[]): Promise<void> {
  for (const text of texts) {
    assert.equal(text.includes(SECRET), false, 'secret must not appear in output or argv');
    assert.equal(text.includes(KEY_ID), false, 'key id must not appear in output or argv');
    assert.equal(/X-Amz-Signature/i.test(text), false, 'no signed URL in output or argv');
  }
  for (const rootDir of dirs) {
    for (const file of await listFilesRecursive(rootDir)) {
      const bytes = await readFile(file);
      assert.equal(bytes.includes(Buffer.from(SECRET)), false, `secret leaked to file ${file}`);
      assert.equal(bytes.includes(Buffer.from(KEY_ID)), false, `key id leaked to file ${file}`);
    }
  }
}

function resetArgvLog(): void {
  spawnSync('rm', ['-f', argvLog]);
}

async function readArgvLog(): Promise<string> {
  return readFile(argvLog, 'utf8').catch(() => '');
}

test('S3 upload uses signed PUTs under prefixes, skips existing files, verifies, logs no secrets and sends no DELETE', { skip, timeout: 120_000 }, async () => {
  assert.ok(t);
  fake.reset();
  resetArgvLog();
  const backupDir = join(dir, 's3-basic');
  const prefix = 'forest-a';
  const tmpDir = join(dir, 'tmp-s3-basic');
  await mkdir(tmpDir, { recursive: true });
  for (const sub of ['daily', 'weekly', 'ledger']) await mkdir(join(backupDir, sub), { recursive: true });

  // Seed one local file per prefix and the matching remote object, so all three prefixes exercise
  // the same-size skip path.
  const seeded: Array<{ sub: string; name: string; body: Buffer }> = [
    { sub: 'daily', name: 'lf-2020-01-01T000000Z-1.dump.gpg', body: Buffer.from('seeded-daily-ciphertext') },
    { sub: 'weekly', name: 'lf-2020-W01-2020-01-01T000000Z-1.dump.gpg', body: Buffer.from('seeded-weekly-ciphertext') },
    { sub: 'ledger', name: 'lf-2020-01-01T000000Z-1.log.gpg', body: Buffer.from('seeded-ledger-ciphertext') },
  ];
  for (const item of seeded) {
    await writeFile(join(backupDir, item.sub, item.name), item.body, { mode: 0o600 });
    fake.seed(`${prefix}/${item.sub}/${item.name}`, item.body);
  }
  // A remote object with a different size must be uploaded again, not skipped.
  const resized = {
    sub: 'daily',
    name: 'lf-2020-01-02T000000Z-2.dump.gpg',
    body: Buffer.from('resized-local-daily-ciphertext'),
  };
  await writeFile(join(backupDir, resized.sub, resized.name), resized.body, { mode: 0o600 });
  fake.seed(`${prefix}/${resized.sub}/${resized.name}`, Buffer.from('old'));
  const ledgerPath = join(dir, 's3-basic-deletions.log');
  await writeFile(ledgerPath, `${new Date(Date.now() - 40 * 86_400_000).toISOString()} ${randomUUID()}\n`);

  // S3 settings and the off-site target come from an env file; shell metacharacters are not run.
  const pwned = join(dir, 's3-env-pwned');
  const envDir = join(dir, 's3-envfile');
  await mkdir(envDir, { recursive: true });
  const envFile = join(envDir, 'hosted.env');
  await writeFile(envFile, [
    `LF_DB_NAME=${t.name}`,
    `LF_BACKUP_DIR=${backupDir}`,
    `LF_BACKUP_GPG_RECIPIENT=${recipient}`,
    `LF_BACKUP_OFFSITE=s3://${BUCKET}/${prefix}`,
    `LF_DELETION_LEDGER_FILE=${ledgerPath}`,
    `LF_BACKUP_S3_ENDPOINT=${fake.url}`,
    `LF_BACKUP_S3_REGION=${REGION}`,
    `LF_BACKUP_S3_KEY_ID=${KEY_ID}`,
    `LF_BACKUP_S3_SECRET=${SECRET}`,
    `EVIL=$(touch "${pwned}")`,
    '',
  ].join('\n'), { mode: 0o600 });
  const env = s3Env(backupDir, prefix, { LF_ENV_FILE: envFile, TMPDIR: tmpDir });
  delete env.LF_DB_NAME; delete env.LF_BACKUP_DIR; delete env.LF_BACKUP_STAMP_FILE;
  delete env.LF_BACKUP_GPG_RECIPIENT; delete env.LF_BACKUP_OFFSITE; delete env.LF_DELETION_LEDGER_FILE;
  delete env.LF_BACKUP_S3_ENDPOINT; delete env.LF_BACKUP_S3_REGION;
  delete env.LF_BACKUP_S3_KEY_ID; delete env.LF_BACKUP_S3_SECRET;

  const backedUp = await exec('bash', [backupScript], env);
  await assert.rejects(stat(pwned), /ENOENT/);
  assert.match(backedUp.stdout, /backup ok: /);
  for (const item of seeded) {
    assert.match(backedUp.stdout, new RegExp(`skip existing: ${prefix}/${item.sub}/${item.name.replace(/\./g, '\\.')}`));
  }
  assert.equal(fake.requests.some(r => r.method === 'DELETE'), false, 'no DELETE request sent');
  assert.ok(fake.requests.length > 0);
  for (const request of fake.requests) {
    assert.equal(request.validSignature, true, `${request.method} ${request.path} failed SigV4 validation: ${request.signatureError ?? ''}`);
    assert.notEqual(request.method, 'DELETE');
  }

  const putPaths = fake.requests.filter(r => r.method === 'PUT').map(r => r.path);
  const allLocal = async (sub: string, pattern: RegExp) => (await readdir(join(backupDir, sub))).filter(name => pattern.test(name));
  const dailyNames = await allLocal('daily', /^lf-.*\.dump\.gpg$/);
  const weeklyNames = await allLocal('weekly', /^lf-.*\.dump\.gpg$/);
  const ledgerNames = await allLocal('ledger', /^lf-.*\.log\.gpg$/);
  assert.ok(dailyNames.length >= 2 && weeklyNames.length >= 2 && ledgerNames.length >= 2);

  for (const item of seeded) {
    assert.equal(putPaths.includes(`/${BUCKET}/${prefix}/${item.sub}/${item.name}`), false, `seeded ${item.sub} file was re-uploaded`);
  }
  const resizedPath = `/${BUCKET}/${prefix}/${resized.sub}/${resized.name}`;
  assert.ok(putPaths.includes(resizedPath), 'different-size remote object was re-uploaded');
  assert.equal(fake.objects.get(resizedPath)!.body.equals(resized.body), true, 'different-size object replaced with local bytes');
  for (const [sub, names] of [['daily', dailyNames], ['weekly', weeklyNames], ['ledger', ledgerNames]] as const) {
    for (const name of names) {
      if (seeded.some(item => item.sub === sub && item.name === name)) continue;
      const path = `/${BUCKET}/${prefix}/${sub}/${name}`;
      assert.ok(putPaths.includes(path), `PUT sent for ${path}`);
      const stored = fake.objects.get(path);
      assert.ok(stored, `object stored at ${path}`);
      const localBytes = await readFile(join(backupDir, sub, name));
      assert.equal(stored!.body.equals(localBytes), true, 'uploaded bytes match the encrypted local file');
      const headCount = fake.requests.filter(r => r.method === 'HEAD' && r.path === path).length;
      assert.ok(headCount >= 2, `HEAD before and after PUT for ${path}`);
    }
  }
  const stamp = (await readFile(join(backupDir, 'last-good'), 'utf8')).trim();
  assert.ok(Number.isFinite(Date.parse(stamp)), 'last-good stamp is a timestamp after verification');
  assert.equal((await listFilesRecursive(tmpDir)).length, 0, 'no temporary files left behind by mktemp');

  const argv = await readArgvLog();
  assert.match(argv, /--aws-sigv4/);
  assert.match(argv, /-K/);
  await assertCredentialsHidden([backedUp.stdout, backedUp.stderr, argv], [backupDir, tmpDir, argvLog]);
});

test('weekly uploads once per ISO week, and a failed weekly list leaves the stamp untouched', { skip, timeout: 120_000 }, async () => {
  fake.reset();
  resetArgvLog();
  const backupDir = join(dir, 's3-weekly-once');
  const env = s3Env(backupDir, 'weekly-once');
  const first = await exec('bash', [backupScript], env);
  assert.match(first.stdout, /backup ok: /);
  const firstWeeklyPuts = fake.requests.filter(r => r.method === 'PUT' && r.path.includes('/weekly/'));
  assert.equal(firstWeeklyPuts.length, 1, 'first run uploads one weekly object');

  fake.requests = [];
  const second = await exec('bash', [backupScript], env);
  assert.match(second.stdout, /backup ok: /);
  const secondWeeklyPuts = fake.requests.filter(r => r.method === 'PUT' && r.path.includes('/weekly/'));
  assert.equal(secondWeeklyPuts.length, 0, 'second run in the same ISO week does not PUT a weekly object');
  assert.ok(fake.requests.some(r => r.method === 'GET' && r.path === `/${BUCKET}`
    && r.query.includes('list-type=2') && r.query.includes('prefix=weekly-once%2Fweekly%2Flf-')), 'weekly check uses ListObjectsV2 with percent-encoded prefix');
  assert.match(second.stdout, /skip existing: weekly-once\/weekly\/lf-/);
  assert.ok(fake.requests.every(r => r.validSignature));
  assert.equal(fake.requests.some(r => r.method === 'DELETE'), false);

  // A list failure fails the run, not just the weekly copy, and the stamp stays old.
  fake.reset();
  resetArgvLog();
  const failDir = join(dir, 's3-weekly-list-fail');
  const oldStamp = '2000-01-01T00:00:00Z\n';
  await mkdir(failDir, { recursive: true });
  await writeFile(join(failDir, 'last-good'), oldStamp);
  fake.behavior.failListRemaining = 99;
  fake.behavior.failListStatus = 403;
  await assert.rejects(exec('bash', [backupScript], s3Env(failDir, 'list-fail')), /weekly list failed|S3 GET failed \(HTTP 403\)/);
  assert.equal(await readFile(join(failDir, 'last-good'), 'utf8'), oldStamp, 'stamp unchanged after failed weekly list');
  assert.equal(fake.requests.some(r => r.method === 'DELETE'), false);
});

test('a failed PUT leaves the stamp untouched, and a transient failure is retried with backoff', { skip, timeout: 120_000 }, async () => {
  fake.reset();
  resetArgvLog();
  const failDir = join(dir, 's3-failed-put');
  const oldStamp = '2000-01-01T00:00:00Z\n';
  await mkdir(failDir, { recursive: true });
  await writeFile(join(failDir, 'last-good'), oldStamp);

  fake.behavior.failPutRemaining = 99;
  fake.behavior.failPutStatus = 403;
  const failEnv = s3Env(failDir, 'fail-site');
  await assert.rejects(exec('bash', [backupScript], failEnv), /S3 PUT failed \(HTTP 403\)/);
  assert.equal(await readFile(join(failDir, 'last-good'), 'utf8'), oldStamp, 'stamp unchanged after failed PUT');
  assert.equal(fake.requests.some(r => r.method === 'DELETE'), false, 'no DELETE after failure');
  assert.ok(fake.requests.some(r => r.method === 'PUT'));
  const leftovers = [...await readdir(join(failDir, 'daily')), ...await readdir(join(failDir, 'weekly'))];
  assert.ok(leftovers.every(name => !name.endsWith('.tmp')), 'no temp files left');

  // One 503 then success: the PUT is retried and the backup completes.
  fake.reset();
  resetArgvLog();
  const retryDir = join(dir, 's3-retry');
  fake.behavior.failPutRemaining = 1;
  fake.behavior.failPutStatus = 503;
  const retried = await exec('bash', [backupScript], s3Env(retryDir, 'retry-site'));
  assert.match(retried.stdout, /backup ok: /);
  const puts = fake.requests.filter(r => r.method === 'PUT');
  assert.ok(puts.length >= 2, 'failed PUT was retried');
  assert.equal(puts.filter(r => r.path.includes('/daily/')).length, 2, 'daily PUT was attempted twice');
  assert.ok(fake.requests.every(r => r.validSignature));
});

test('a size or ETag mismatch fails the run and leaves the stamp untouched', { skip, timeout: 120_000 }, async () => {
  for (const mode of ['etag', 'size'] as const) {
    fake.reset();
    resetArgvLog();
    const backupDir = join(dir, `s3-mismatch-${mode}`);
    const oldStamp = '2000-01-01T00:00:00Z\n';
    await mkdir(backupDir, { recursive: true });
    await writeFile(join(backupDir, 'last-good'), oldStamp);
    if (mode === 'etag') fake.behavior.corruptEtagNext = true;
    else fake.behavior.corruptSizeNext = true;
    const env = s3Env(backupDir, `mismatch-${mode}`);
    await assert.rejects(exec('bash', [backupScript], env), mode === 'etag' ? /ETag does not match/i : /size mismatch/i);
    assert.equal(await readFile(join(backupDir, 'last-good'), 'utf8'), oldStamp, `stamp unchanged after ${mode} mismatch`);
    assert.equal(fake.requests.some(r => r.method === 'DELETE'), false, 'no DELETE after verification failure');
  }
});

test('a secret with quotes, backslash, hash and space signs correctly and bash -x does not print it', { skip, timeout: 120_000 }, async () => {
  assert.ok(t);
  fake.reset();
  resetArgvLog();
  const specialSecret = 'a"b\\c#d e';
  fake.expectedSecret = specialSecret;
  const backupDir = join(dir, 's3-special-secret');
  const envDir = join(dir, 's3-special-env');
  await mkdir(envDir, { recursive: true });
  const envFile = join(envDir, 'hosted.env');
  await writeFile(envFile, [
    `LF_DB_NAME=${t.name}`,
    `LF_BACKUP_DIR=${backupDir}`,
    `LF_BACKUP_GPG_RECIPIENT=${recipient}`,
    `LF_BACKUP_OFFSITE=s3://${BUCKET}/special-secret`,
    `LF_BACKUP_S3_ENDPOINT=${fake.url}`,
    `LF_BACKUP_S3_REGION=${REGION}`,
    `LF_BACKUP_S3_KEY_ID=${KEY_ID}`,
    `LF_BACKUP_S3_SECRET=${specialSecret}`,
    '',
  ].join('\n'), { mode: 0o600 });
  const env = s3Env(backupDir, 'special-secret', { LF_ENV_FILE: envFile });
  delete env.LF_DB_NAME; delete env.LF_BACKUP_DIR; delete env.LF_BACKUP_STAMP_FILE;
  delete env.LF_BACKUP_GPG_RECIPIENT; delete env.LF_BACKUP_OFFSITE;
  delete env.LF_BACKUP_S3_ENDPOINT; delete env.LF_BACKUP_S3_REGION;
  delete env.LF_BACKUP_S3_KEY_ID; delete env.LF_BACKUP_S3_SECRET;

  const backedUp = await exec('bash', ['-x', backupScript], env);
  assert.match(backedUp.stdout, /backup ok: /);
  assert.ok(fake.requests.length > 0);
  assert.ok(fake.requests.every(r => r.validSignature), 'special secret produced a valid signature');
  assert.equal(fake.requests.some(r => r.method === 'DELETE'), false);
  assert.equal(backedUp.stdout.includes(specialSecret), false, 'secret not in stdout');
  assert.equal(backedUp.stderr.includes(specialSecret), false, 'bash -x must not print the secret');
  assert.equal(backedUp.stdout.includes(KEY_ID), false, 'key id not in stdout');
  assert.equal(backedUp.stderr.includes(KEY_ID), false, 'bash -x must not print the key id');
  const argv = await readArgvLog();
  assert.equal(argv.includes(specialSecret), false, 'secret not in argv');
  assert.equal(argv.includes(KEY_ID), false, 'key id not in argv');
});

test('files over 5 GB are refused before any S3 request, using a stubbed stat', { skip, timeout: 120_000 }, async () => {
  fake.reset();
  const statStub = join(dir, 'stat-stub');
  await mkdir(statStub, { recursive: true });
  await writeFile(join(statStub, 'stat'), '#!/bin/sh\nprintf "%s\\n" "$FAKE_STAT_SIZE"\n', { mode: 0o755 });
  await chmod(join(statStub, 'stat'), 0o755);
  const backupDir = join(dir, 's3-too-big');
  const oldStamp = '2000-01-01T00:00:00Z\n';
  await mkdir(backupDir, { recursive: true });
  await writeFile(join(backupDir, 'last-good'), oldStamp);
  const env = s3Env(backupDir, 'too-big', {
    PATH: `${statStub}:${stubBin}:${process.env.PATH ?? ''}`,
    FAKE_STAT_SIZE: String(5 * 1024 * 1024 * 1024 + 1),
  });
  await assert.rejects(exec('bash', [backupScript], env), /over 5 GB.*single-part PUT/i);
  assert.equal(fake.requests.length, 0, 'no S3 request for an oversized file');
  assert.equal(await readFile(join(backupDir, 'last-good'), 'utf8'), oldStamp, 'stamp untouched');
});

test('SigV4 signing validates against the fake server; wrong region or service and plain http are refused', { skip, timeout: 120_000 }, async () => {
  fake.reset();
  resetArgvLog();
  const okDir = join(dir, 's3-sig-ok');
  await exec('bash', [backupScript], s3Env(okDir, 'sig-ok'));
  assert.ok(fake.requests.length > 0);
  assert.ok(fake.requests.every(r => r.validSignature), 'real curl signature validates with the same algorithm');

  for (const wrong of ['region', 'service'] as const) {
    fake.reset();
    resetArgvLog();
    const backupDir = join(dir, `s3-wrong-${wrong}`);
    const oldStamp = '2000-01-01T00:00:00Z\n';
    await mkdir(backupDir, { recursive: true });
    await writeFile(join(backupDir, 'last-good'), oldStamp);
    if (wrong === 'region') fake.expectedRegion = 'us-west-004';
    else fake.expectedService = 'ec2';
    await assert.rejects(exec('bash', [backupScript], s3Env(backupDir, `wrong-${wrong}`)), /S3 HEAD failed \(HTTP 403\)/);
    assert.ok(fake.requests.length > 0);
    assert.ok(fake.requests.every(r => !r.validSignature), `wrong ${wrong} is rejected by signature validation`);
    assert.equal(await readFile(join(backupDir, 'last-good'), 'utf8'), oldStamp, 'stamp untouched');
  }

  fake.reset();
  const httpDir = join(dir, 's3-http');
  const httpStamp = '2000-01-01T00:00:00Z\n';
  await mkdir(httpDir, { recursive: true });
  await writeFile(join(httpDir, 'last-good'), httpStamp);
  await assert.rejects(exec('bash', [backupScript], s3Env(httpDir, 'http-site', { LF_BACKUP_S3_ENDPOINT: 'http://127.0.0.1:1' })), /https:\/\/ endpoint/i);
  assert.equal(fake.requests.length, 0);
  assert.equal(await readFile(join(httpDir, 'last-good'), 'utf8'), httpStamp);
});

test('curl preflight rejects a curl without --aws-sigv4 before any S3 request', { skip, timeout: 120_000 }, async () => {
  fake.reset();
  resetArgvLog();
  const oldCurlDir = join(dir, 'old-curl');
  await mkdir(oldCurlDir, { recursive: true });
  const oldCurl = join(oldCurlDir, 'curl');
  await writeFile(oldCurl, `#!/bin/sh
case " $* " in
  *" --help "*) printf '%s\\n' 'Usage: curl [options...] <url>'; exit 0 ;;
esac
printf '%s\\n' "$*" >> "$OLD_CURL_LOG"
exit 2
`, { mode: 0o755 });
  await chmod(oldCurl, 0o755);
  const backupDir = join(dir, 's3-old-curl');
  const oldStamp = '2000-01-01T00:00:00Z\n';
  await mkdir(backupDir, { recursive: true });
  await writeFile(join(backupDir, 'last-good'), oldStamp);
  const env = s3Env(backupDir, 'old-curl-site', {
    PATH: `${oldCurlDir}:${stubBin}:${process.env.PATH ?? ''}`,
    OLD_CURL_LOG: join(dir, 'old-curl.log'),
  });
  await assert.rejects(exec('bash', [backupScript], env), /needs curl 7\.75 or newer with --aws-sigv4/);
  assert.equal(fake.requests.length, 0, 'no S3 request before the curl preflight');
  assert.equal(await readFile(join(backupDir, 'last-good'), 'utf8'), oldStamp, 'stamp untouched');
});

test('restore fetches and decrypts a backup and ledger from S3 into a fresh database', { skip, timeout: 120_000 }, async () => {
  assert.ok(t);
  fake.reset();
  resetArgvLog();
  const marker = 'S3_RESTORE_MARKER';
  const ws = await createWorkspaceUser(t.systemDb, 'S3 restore workspace', 'reader');
  await withSystem(t.systemDb, async db => {
    const source = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
      values ('rss','rss',${`feed:${marker}`},'personal',${ws.workspaceId},${JSON.stringify({ url: `https://${marker}.example.test/feed` })}::jsonb)
      returning id`.execute(db)).rows[0]!;
    await sql`insert into item(source_id,source_platform,source_item_id,type,title,content_text,url,owner_workspace_id,published_at)
      values (${source.id},'rss',${`item:${marker}`},'article',${`${marker} title`},${`${marker} body`},${`https://example.test/${marker}`},${ws.workspaceId},now())`.execute(db);
  });

  const backupDir = join(dir, 's3-restore-backup');
  const ledgerPath = join(dir, 's3-restore-deletions.log');
  await writeFile(ledgerPath, `${new Date(Date.now() - 40 * 86_400_000).toISOString()} ${randomUUID()}\n`);
  const env = s3Env(backupDir, 'restore-site', { LF_DELETION_LEDGER_FILE: ledgerPath });
  const backedUp = await exec('bash', [backupScript], env);
  const file = /backup ok: (lf-[^\s]+)/.exec(backedUp.stdout)![1]!;
  const ledgerName = (await readdir(join(backupDir, 'ledger'))).find(name => name.endsWith('.log.gpg'))!;
  assert.ok(ledgerName);

  const target = await freshTarget();
  const restoreTmp = join(dir, 'tmp-s3-restore');
  await mkdir(restoreTmp, { recursive: true });
  const restoreEnv = {
    ...env,
    TMPDIR: restoreTmp,
    LF_RESTORE_LOCAL_PG: '1',
    LF_RESTORE_DB: target.name,
  };
  try {
    const restored = await exec('bash', [
      restoreScript, '--yes',
      '--ledger', `s3://${BUCKET}/restore-site/ledger/${ledgerName}`,
      `s3://${BUCKET}/restore-site/daily/${file}`,
    ], restoreEnv);
    assert.match(restored.stdout, /restore ok: /);
    await target.admin.query(await readFile(join(root, 'apps/core/src/db/bootstrap.sql'), 'utf8'));
    const targetConfig = { ...t.config, database: target.name };
    const systemPool = createPool(targetConfig, targetConfig.system, { max: 2 });
    try {
      const systemDb = createKysely(systemPool);
      assert.equal(await migrationsPending(systemDb), false, 'restored database migrations are up to date');
      const restoredItem = (await sql<{ title: string }>`select title from item where owner_workspace_id=${ws.workspaceId}`.execute(systemDb)).rows[0]!;
      assert.equal(restoredItem.title, `${marker} title`);
    } finally {
      await systemPool.end();
    }
  } finally {
    await target.admin.end();
    await dropTarget(target.name);
    targets.splice(targets.indexOf(target.name), 1);
  }

  const gets = fake.requests.filter(r => r.method === 'GET').map(r => r.path);
  assert.ok(gets.includes(`/${BUCKET}/restore-site/daily/${file}`), 'backup fetched with GET');
  assert.ok(gets.includes(`/${BUCKET}/restore-site/ledger/${ledgerName}`), 'ledger fetched with GET');
  assert.equal(fake.requests.some(r => r.method === 'DELETE'), false, 'no DELETE request sent');
  assert.ok(fake.requests.every(r => r.validSignature));
  assert.equal((await listFilesRecursive(restoreTmp)).length, 0, 'fetched ciphertext and temp dirs removed on exit');
  const argv = await readArgvLog();
  await assertCredentialsHidden([backedUp.stdout, backedUp.stderr, argv], [restoreTmp, argvLog]);
});

test('restore refuses an S3 download with a wrong ETag or a short body without decrypting', { skip, timeout: 120_000 }, async () => {
  assert.ok(t);
  fake.reset();
  resetArgvLog();
  const backupDir = join(dir, 's3-restore-bad-download');
  const env = s3Env(backupDir, 'restore-bad');
  const backedUp = await exec('bash', [backupScript], env);
  const file = /backup ok: (lf-[^\s]+)/.exec(backedUp.stdout)![1]!;

  for (const mode of ['etag', 'short'] as const) {
    if (mode === 'etag') fake.behavior.corruptGetEtagNext = true;
    else fake.behavior.shortGetBodyRemaining = 99;
    const target = await freshTarget();
    const restoreTmp = join(dir, `tmp-s3-bad-${mode}`);
    await mkdir(restoreTmp, { recursive: true });
    const restoreEnv = {
      ...env,
      TMPDIR: restoreTmp,
      LF_RESTORE_LOCAL_PG: '1',
      LF_RESTORE_DB: target.name,
    };
    let failed = false;
    let stderr = '';
    let stdout = '';
    try {
      const result = await exec('bash', [
        restoreScript, '--yes', '--no-ledger',
        `s3://${BUCKET}/restore-bad/daily/${file}`,
      ], restoreEnv);
      stdout = result.stdout;
    } catch (error) {
      failed = true;
      stderr = (error as { stderr?: string }).stderr ?? '';
      stdout = (error as { stdout?: string }).stdout ?? '';
    }
    try {
      assert.equal(failed, true, `${mode}: restore unexpectedly succeeded`);
      if (mode === 'etag') assert.match(stderr, /Downloaded object ETag mismatch/i);
      else assert.match(stderr, /S3 GET failed|Downloaded object size mismatch|transfer closed/i);
      assert.doesNotMatch(stdout, /restore ok/);
      assert.equal(await lfTableCount(target.name), 0, `${mode}: target database was not restored or decrypted`);
      assert.equal((await listFilesRecursive(restoreTmp)).length, 0, `${mode}: temp download removed on exit`);
    } finally {
      await target.admin.end();
      await dropTarget(target.name);
      targets.splice(targets.indexOf(target.name), 1);
    }
    fake.behavior.shortGetBodyRemaining = 0;
  }
  assert.equal(fake.requests.some(r => r.method === 'DELETE'), false);
});

test('the SSH target still uses ssh mkdir and rsync without --delete', { skip, timeout: 120_000 }, async () => {
  const remoteRoot = join(dir, 'ssh-remote-root');
  await mkdir(remoteRoot, { recursive: true });
  const sshLog = join(dir, 'ssh.log');
  const rsyncLog = join(dir, 'rsync.log');
  const sshStub = join(dir, 'ssh-stub');
  const rsyncStub = join(dir, 'rsync-stub');
  await mkdir(sshStub, { recursive: true });
  await mkdir(rsyncStub, { recursive: true });
  const sshPath = join(sshStub, 'ssh');
  const rsyncPath = join(rsyncStub, 'rsync');
  await writeFile(sshPath, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.STUB_SSH_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
`, { mode: 0o755 });
  await writeFile(rsyncPath, `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_RSYNC_LOG, JSON.stringify(args) + '\\n');
const dest = args[args.length - 1];
const src = args[args.length - 2];
const match = /^[^:]+:(.*)$/.exec(dest);
const localDest = match ? process.env.STUB_REMOTE_ROOT + match[1] : dest;
fs.mkdirSync(localDest, { recursive: true });
const result = spawnSync(process.env.REAL_RSYNC, [...args.slice(0, -1), localDest], { stdio: 'inherit' });
process.exit(result.status === null ? 1 : result.status);
`, { mode: 0o755 });
  await chmod(sshPath, 0o755);
  await chmod(rsyncPath, 0o755);

  const backupDir = join(dir, 'ssh-backup');
  const env = localBackupEnv(backupDir, 'backup@example.test:/srv/lightcone-backups', {
    PATH: `${sshStub}:${rsyncStub}:${stubBin}:${process.env.PATH ?? ''}`,
    STUB_SSH_LOG: sshLog,
    STUB_RSYNC_LOG: rsyncLog,
    STUB_REMOTE_ROOT: remoteRoot,
    REAL_RSYNC: realRsync,
  });
  const backedUp = await exec('bash', [backupScript], env);
  assert.match(backedUp.stdout, /backup ok: /);
  const sshCalls = (await readFile(sshLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.ok(sshCalls.some(call => call.includes('backup@example.test') && call.join(' ').includes('mkdir -p') && call.join(' ').includes('/srv/lightcone-backups/daily')));
  const rsyncCalls = (await readFile(rsyncLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.equal(rsyncCalls.length, 3, 'daily, weekly and ledger copied with rsync');
  for (const call of rsyncCalls) {
    assert.equal(call.includes('--delete'), false, 'never delete off-site files from the server');
    assert.ok(call.some(arg => arg.startsWith('backup@example.test:/srv/lightcone-backups/')));
  }
  const remoteDaily = await readdir(join(remoteRoot, 'srv/lightcone-backups/daily'));
  const remoteWeekly = await readdir(join(remoteRoot, 'srv/lightcone-backups/weekly'));
  assert.ok(remoteDaily.some(name => /^lf-.*\.dump\.gpg$/.test(name)));
  assert.ok(remoteWeekly.some(name => /^lf-.*\.dump\.gpg$/.test(name)));
  assert.equal((await stat(join(backupDir, 'last-good'))).mode & 0o777, 0o644);
});
