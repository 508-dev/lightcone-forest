import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, chmod, readFile, readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { readConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { requestRun } from '../src/pipeline/runs.ts';
import { startJobs } from '../src/pipeline/runner.ts';
import { pipelineHandlers } from '../src/pipeline/steps.ts';
import { newsletterHandler } from '../src/newsletters/fetch.ts';
import { runMailbox, type ImapDeps } from '../src/newsletters/process.ts';
import { saveMailbox } from '../src/newsletters/store.ts';
import { signedIn, assertCsrf, waitFor, fakeModels, enrichFor } from './run-fixtures.ts';

const MAIL_PASSWORD = 'synthetic-mailbox-password-7f3a';
let t: TestDb, dir: string, fake: string, item: unknown;
let models: Awaited<ReturnType<typeof fakeModels>>;
const previousKey = process.env.LF_SECRETS_KEY;

/** A stand-in for python3: records what it was given, then behaves by IMAP_HOST. */
const FAKE = (records: string, payload: string) => `#!/usr/bin/env node
const fs = require('node:fs');
const env = process.env, argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('Python 3.12.0'); process.exit(0); }
const mode = file => file && fs.existsSync(file) ? (fs.statSync(file).mode & 0o777) : null;
fs.writeFileSync(${JSON.stringify(records)} + '/' + process.pid + '.json', JSON.stringify({argv, env, pid: process.pid,
  passwordMode: mode(env.IMAP_PASSWORD_FILE), tokenMode: mode(env.IMAP_CORE_TOKEN_FILE),
  password: env.IMAP_PASSWORD_FILE ? fs.readFileSync(env.IMAP_PASSWORD_FILE, 'utf8') : null,
  token: env.IMAP_CORE_TOKEN_FILE ? fs.readFileSync(env.IMAP_CORE_TOKEN_FILE, 'utf8') : null}));
const host = env.IMAP_HOST;
if (host === 'refused.example.test') { console.error('Traceback: LOGIN failed for ' + fs.readFileSync(env.IMAP_PASSWORD_FILE, 'utf8')); console.error(JSON.stringify({error: 'login'})); process.exit(1); }
if (host === 'nofolder.example.test') { console.error(JSON.stringify({error: 'folder'})); process.exit(1); }
if (host === 'corerefused.example.test') { console.error('urllib.error.HTTPError: HTTP Error 401'); console.error(JSON.stringify({error: 'core'})); process.exit(1); }
if (host === 'slow.example.test') { setTimeout(() => {}, 60000); return; }
if (argv.includes('--test-connection')) { console.log(JSON.stringify({messages: 7})); process.exit(0); }
(async () => {
  const token = fs.readFileSync(env.IMAP_CORE_TOKEN_FILE, 'utf8');
  const response = await fetch(env.IMAP_CORE_URL + '/api/v1/ingest', {method: 'POST',
    headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'}, body: JSON.stringify({source: 'imap', items: [${payload}]})});
  if (!response.ok) { console.error(JSON.stringify({error: 'bridge'})); process.exit(1); }
  console.log('progress line');
  console.log(JSON.stringify({accepted: 1, duplicates: 0}));
})();
`;
async function records(): Promise<Array<{argv: string[]; env: Record<string, string>; pid: number; passwordMode: number | null; tokenMode: number | null; password: string | null; token: string | null}>> {
  const files = (await readdir(join(dir, 'records'))).sort();
  return Promise.all(files.map(async f => JSON.parse(await readFile(join(dir, 'records', f), 'utf8'))));
}
const resetRecords = async () => { for (const f of await readdir(join(dir, 'records'))) await rm(join(dir, 'records', f)); };
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
const settings = (host: string) => ({host, port: 993 as const, user: 'reader@mail.example.test', folder: 'Newsletters', markSeen: true});

before(async () => {
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  t = await setupTestDb(); models = await fakeModels();
  dir = await mkdtemp(join(tmpdir(), 'lf-imap-test-'));
  await promisify(execFile)('mkdir', [join(dir, 'records'), join(dir, 'state')]);
  const {stdout} = await promisify(execFile)('python3', ['-B', '-c',
    "import sys,json; sys.path.insert(0,'bridges/imap/test'); from test_bridge import bridge,DIGEST; print(json.dumps(bridge.email_item(DIGEST)))"]);
  item = JSON.parse(stdout);
  fake = join(dir, 'python3');
  await writeFile(fake, FAKE(join(dir, 'records'), JSON.stringify(item)).replace('#!/usr/bin/env node\n', `#!${process.execPath}\n`));
  await chmod(fake, 0o700);
  // CommonJS so the fake needs no package.json next to it.
  await writeFile(join(dir, 'package.json'), '{"type":"commonjs"}');
});
after(async () => {
  if (models) await models.close();
  if (t) await teardownTestDb(t);
  if (dir) await rm(dir, {recursive: true, force: true});
  if (previousKey === undefined) delete process.env.LF_SECRETS_KEY; else process.env.LF_SECRETS_KEY = previousKey;
});

test('the panel saves the mailbox encrypted, tests the connection without secrets in argv, and refuses CSRF', async () => {
  const deps: ImapDeps = {python: fake, stateRoot: join(dir, 'state')};
  const a = await signedIn(t, 'Mail panel', {...deps, enrich: enrichFor(models.url)});
  let page = await a.browser.get('/sources/newsletters');
  assert.match(page, /<section class="section" id="newsletters"[^>]*>/);
  assert.doesNotMatch(page, /Python 3 is not available/);
  const saved = await a.browser.post('/newsletters', {host: 'mail.example.test', port: '993', user: 'reader@mail.example.test', password: MAIL_PASSWORD, folder: 'Newsletters', markSeen: '1'}, a.csrf);
  assert.equal(saved.status, 303);
  const row = (await sql<{secret: string; settings: Record<string, unknown>}>`select secret,settings from newsletter_connection where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.doesNotMatch(row.secret, new RegExp(MAIL_PASSWORD));
  assert.equal(JSON.stringify(row.settings).includes(MAIL_PASSWORD), false);
  assert.equal((await sql`select id from source where owner_workspace_id=${a.workspaceId} and key='newsletters' and scope='personal'`.execute(t.systemDb)).rows.length, 1, 'newsletters source created');
  page = await a.browser.get('/sources/newsletters');
  assert.doesNotMatch(page, new RegExp(MAIL_PASSWORD), 'the password is never shown');
  assert.match(page, /Connected\. Fetch newsletters from Today/);

  await resetRecords();
  const tested = await a.browser.post('/newsletters/test', {}, a.csrf);
  assert.equal(tested.status, 303);
  page = await a.browser.get('/sources/newsletters');
  assert.match(page, /Connection works\. The folder has 7 messages\. Nothing was fetched or marked\./);
  const [record] = await records();
  assert.equal(record!.argv.at(-1), '--test-connection');
  assert.ok(record!.argv.every(arg => !arg.includes(MAIL_PASSWORD)), 'no secret in argv');
  assert.ok(Object.entries(record!.env).every(([, value]) => !String(value).includes(MAIL_PASSWORD)), 'no secret in the environment');
  assert.equal(record!.env.IMAP_PASSWORD, undefined);
  assert.equal(record!.env.IMAP_CORE_TOKEN_FILE, undefined, 'no core token to test a connection');
  assert.equal(record!.passwordMode, 0o600);
  assert.equal(record!.password, MAIL_PASSWORD);
  assert.equal(existsSync(record!.env.IMAP_PASSWORD_FILE!), false, 'temporary password file removed');
  assert.equal(record!.env.IMAP_ALLOW_PRIVATE_HOSTS, undefined, 'the private-host refusal stays on');

  await assertCsrf(a.browser, a.csrf, ['/newsletters', '/newsletters/test'], {host: 'evil.example.test', port: '993', user: 'x', password: 'x', folder: 'INBOX'});
  assert.equal((await sql<{settings: {host: string}}>`select settings from newsletter_connection where workspace_id=${a.workspaceId}`.execute(t.systemDb)).rows[0]!.settings.host, 'mail.example.test');
  // Another workspace sees none of it.
  const b = await signedIn(t, 'Mail other', {...deps, enrich: enrichFor(models.url)});
  assert.doesNotMatch(await b.browser.get('/sources/newsletters'), /mail\.example\.test|Connected\. Fetch newsletters/);
});

test('known failures map to plain messages and never echo stderr or the password', async () => {
  const deps: ImapDeps = {python: fake, stateRoot: join(dir, 'state')};
  const a = await signedIn(t, 'Mail failures', {...deps, enrich: enrichFor(models.url)});
  for (const [host, message] of [['refused.example.test', 'Mailbox login refused. Check the user and password.'],
    ['nofolder.example.test', "That folder doesn't exist on the mailbox. Check the folder name."],
    ['corerefused.example.test', 'Lightcone Forest refused the newsletter upload. Try again; if it keeps happening, check the server log.']] as const) {
    await saveMailbox(t.systemDb, a.workspaceId, a.userId, settings(host), MAIL_PASSWORD);
    await a.browser.post('/newsletters/test', {}, a.csrf);
    const page = await a.browser.get('/sources/newsletters');
    assert.ok(page.replaceAll('&#39;', "'").includes(message), message);
    assert.doesNotMatch(page, /Traceback|LOGIN failed|HTTPError/);
    assert.doesNotMatch(page, new RegExp(MAIL_PASSWORD));
  }
});

test('the newsletters step ingests with a per-run token that is revoked afterwards, with nothing secret in messages or logs', async () => {
  const spawned: Array<{argv: readonly string[]; env: NodeJS.ProcessEnv}> = [];
  const deps: ImapDeps = {python: fake, stateRoot: join(dir, 'state'), onSpawn: (argv, env) => { spawned.push({argv, env}); }};
  const a = await signedIn(t, 'Mail fetch', {...deps, enrich: enrichFor(models.url), jobsEnabled: true});
  await saveMailbox(t.systemDb, a.workspaceId, a.userId, settings('mail.example.test'), MAIL_PASSWORD);
  const core = serve({fetch: createApp({config: {...readConfig(), db: t.config}, appDb: t.appDb, systemDb: t.systemDb}).fetch, hostname: '127.0.0.1', port: 0});
  await new Promise(resolve => core.once('listening', resolve));
  const coreUrl = `http://127.0.0.1:${(core.address() as {port: number}).port}`;
  const logged: string[] = [];
  const originals = {log: console.log, error: console.error, warn: console.warn};
  for (const name of ['log', 'error', 'warn'] as const) console[name] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {newsletters: newsletterHandler(t.systemDb, coreUrl, deps)}));
  try {
    await resetRecords();
    const run = await requestRun(t.systemDb, a.workspaceId, a.userId, '2026-02-10', ['newsletters']);
    await waitFor(async () => (await sql<{status: string}>`select status from pipeline_run where id=${run.id}`.execute(t.systemDb)).rows[0]!.status, s => s === 'done');
    const step = (await sql<{status: string; message: string; counts: Record<string, number>}>`select status,message,counts from pipeline_step where run_id=${run.id}`.execute(t.systemDb)).rows[0]!;
    assert.equal(step.status, 'done');
    assert.deepEqual(step.counts, {fetched: 1, new: 1, duplicates: 0});
    const [record] = await records();
    assert.deepEqual(record!.argv.slice(1), ['--once']);
    assert.ok(record!.argv.every(arg => !arg.includes(MAIL_PASSWORD)));
    assert.equal(record!.tokenMode, 0o600);
    // The spawn hook sees exactly what the child gets: secrets only as *_FILE paths.
    assert.equal(spawned.length, 1);
    const token = record!.token!;
    assert.match(token, /^lf_/);
    for (const secret of [MAIL_PASSWORD, token]) {
      assert.ok(spawned[0]!.argv.every(arg => !arg.includes(secret)), 'not in argv');
      assert.ok(Object.values(spawned[0]!.env).every(value => !String(value).includes(secret)), 'not in the environment');
    }
    assert.deepEqual(Object.keys(spawned[0]!.env).filter(key => /PASSWORD|TOKEN/.test(key)).sort(), ['IMAP_CORE_TOKEN_FILE', 'IMAP_PASSWORD_FILE']);
    assert.equal(spawned[0]!.env.IMAP_PASSWORD_FILE, record!.env.IMAP_PASSWORD_FILE);
    assert.equal(record!.env.IMAP_STATE_FILE, join(dir, 'state', `${a.workspaceId}.json`));
    assert.equal(existsSync(record!.env.IMAP_CORE_TOKEN_FILE!), false, 'temporary token file removed');
    assert.equal(existsSync(record!.env.IMAP_PASSWORD_FILE!), false, 'temporary password file removed');
    const tokens = (await sql<{revoked_at: Date | null; scopes: string[]}>`select revoked_at,scopes from api_token where pipeline_run_id=${run.id}`.execute(t.systemDb)).rows;
    assert.equal(tokens.length, 1); assert.deepEqual(tokens[0]!.scopes, ['ingest']);
    assert.ok(tokens[0]!.revoked_at, 'per-run token revoked');
    assert.equal((await sql`select i.id from item i join source s on s.id=i.source_id where s.owner_workspace_id=${a.workspaceId} and s.key='newsletters'`.execute(t.systemDb)).rows.length, 1);

    // A refused login: plain message, no secret anywhere the reader or a log could see.
    await saveMailbox(t.systemDb, a.workspaceId, a.userId, settings('refused.example.test'), MAIL_PASSWORD);
    const failed = await requestRun(t.systemDb, a.workspaceId, a.userId, '2026-02-11', ['newsletters', 'build']);
    await waitFor(async () => (await sql<{status: string}>`select status from pipeline_run where id=${failed.id}`.execute(t.systemDb)).rows[0]!.status, s => !['queued', 'running'].includes(s));
    const steps = (await sql<{name: string; status: string; message: string}>`select name,status,message from pipeline_step where run_id=${failed.id} order by position`.execute(t.systemDb)).rows;
    assert.equal(steps[0]!.status, 'failed');
    assert.equal(steps[0]!.message, 'Mailbox login refused. Check the user and password.');
    assert.equal(steps[1]!.message, 'No stories are available for this day.', 'a failed fetch does not stop the run: build still ran');
    assert.equal((await sql<{status: string}>`select status from pipeline_run where id=${failed.id}`.execute(t.systemDb)).rows[0]!.status, 'done');
    assert.ok((await sql<{revoked_at: Date | null}>`select revoked_at from api_token where pipeline_run_id=${failed.id}`.execute(t.systemDb)).rows[0]!.revoked_at);
    const today = await a.browser.get(`/today?run=${failed.id}`);
    assert.match(today, /Mailbox login refused/);
    for (const text of [today, ...logged, JSON.stringify(steps)]) assert.doesNotMatch(text, new RegExp(`${MAIL_PASSWORD}|Traceback`));
  } finally {
    await jobs.stop();
    Object.assign(console, originals);
    await new Promise(resolve => core.close(resolve));
  }
});

test('Stop during a newsletter fetch terminates the bridge and still revokes the per-run token', async () => {
  const deps: ImapDeps = {python: fake, stateRoot: join(dir, 'state')};
  const a = await signedIn(t, 'Mail cancel', {...deps, enrich: enrichFor(models.url), jobsEnabled: true});
  await saveMailbox(t.systemDb, a.workspaceId, a.userId, settings('slow.example.test'), MAIL_PASSWORD);
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {newsletters: newsletterHandler(t.systemDb, 'http://127.0.0.1:9', deps)}));
  try {
    await resetRecords();
    const run = await requestRun(t.systemDb, a.workspaceId, a.userId, '2026-02-13', ['newsletters', 'enrich', 'build']);
    const [record] = await waitFor(records, list => list.length > 0);
    assert.equal(gone(record!.pid), false, 'bridge running');
    const stop = await a.browser.post(`/runs/${run.id}/stop`, {}, a.csrf);
    assert.equal(stop.status, 303);
    await waitFor(async () => (await sql<{status: string}>`select status from pipeline_run where id=${run.id}`.execute(t.systemDb)).rows[0]!.status, s => s === 'cancelled', 10_000);
    await waitFor(async () => gone(record!.pid), Boolean, 5000);
    const steps = (await sql<{status: string}>`select status from pipeline_step where run_id=${run.id} order by position`.execute(t.systemDb)).rows.map(r => r.status);
    assert.deepEqual(steps, ['cancelled', 'cancelled', 'cancelled']);
    assert.ok((await sql<{revoked_at: Date | null}>`select revoked_at from api_token where pipeline_run_id=${run.id}`.execute(t.systemDb)).rows[0]!.revoked_at, 'revoked after cancel');
    assert.equal(existsSync(record!.env.IMAP_PASSWORD_FILE!), false);
    assert.equal(existsSync(record!.env.IMAP_CORE_TOKEN_FILE!), false);
  } finally { await jobs.stop(); }
});

test('cancel terminates the child process and removes its temporary files', async () => {
  await resetRecords();
  const controller = new AbortController();
  const pending = runMailbox(settings('slow.example.test'), MAIL_PASSWORD, {test: false, workspace: '00000000-0000-0000-0000-000000000001',
    source: '00000000-0000-0000-0000-000000000002', coreUrl: 'http://127.0.0.1:9', token: 'gf_synthetic', signal: controller.signal},
    {python: fake, stateRoot: join(dir, 'state')});
  const [record] = await waitFor(records, list => list.length > 0);
  assert.equal(gone(record!.pid), false, 'child running');
  controller.abort();
  await assert.rejects(pending, /Stopped by the reader/);
  await waitFor(async () => gone(record!.pid), Boolean, 5000);
  assert.equal(existsSync(record!.env.IMAP_PASSWORD_FILE!), false);
  assert.equal(existsSync(record!.env.IMAP_CORE_TOKEN_FILE!), false);
  // A timeout terminates it the same way.
  await resetRecords();
  await assert.rejects(runMailbox(settings('slow.example.test'), MAIL_PASSWORD, {test: true, workspace: 'w', source: 's', coreUrl: 'http://127.0.0.1:9'},
    {python: fake, timeoutMs: 300}), /did not finish in time/);
  const [slow] = await records();
  await waitFor(async () => gone(slow!.pid), Boolean, 5000);
});

test('a missing python3 gets the plain message on the panel and in the step', async () => {
  const missing: ImapDeps = {python: join(dir, 'no-such-python3'), stateRoot: join(dir, 'state')};
  const a = await signedIn(t, 'Mail no python', {...missing, enrich: enrichFor(models.url)});
  assert.match(await a.browser.get('/sources/newsletters'), /Python 3 is not available\. Install Python 3 to fetch newsletters\./);
  await assert.rejects(runMailbox(settings('mail.example.test'), MAIL_PASSWORD, {test: true, workspace: a.workspaceId, source: 's', coreUrl: 'http://127.0.0.1:9'}, missing),
    /Python 3 is not available\. Install Python 3 to fetch newsletters\./);
  assert.equal((await stat(dir)).isDirectory(), true);
});

// Opt-in: LF_TEST_GREENMAIL=1, IMAP_CA_FILE and GreenMail on loopback ports 993/143 (see bridges/imap/README.md).
const greenmail = process.env.LF_TEST_GREENMAIL === '1' && !!process.env.IMAP_CA_FILE;
test('against GreenMail: test connection, a missing folder, and a fetch that ingests with a revoked per-run token', {skip: !greenmail && 'GreenMail integration is opt-in'}, async () => {
  const {stdout: folder} = await promisify(execFile)('python3', ['-B', '-c', `
import sys,os; sys.path.insert(0,'bridges/imap/test'); from test_bridge import bridge,DIGEST,ESSAY
c=bridge.connect('localhost',993,10,os.environ['IMAP_CA_FILE']); c.login('news','synthetic')
name='Core '+os.urandom(5).hex(); c.create(bridge.quote_mailbox(name))
c.append(bridge.quote_mailbox(name),None,None,DIGEST); c.append(bridge.quote_mailbox(name),None,None,ESSAY); c.logout(); print(name)`], {env: {...process.env, IMAP_ALLOW_PRIVATE_HOSTS: '1'}});
  const deps: ImapDeps = {allowPrivateHosts: true, caFile: process.env.IMAP_CA_FILE, stateRoot: join(dir, 'state')};
  const a = await signedIn(t, 'Mail GreenMail', {...deps, enrich: enrichFor(models.url), jobsEnabled: true});
  const mailbox = {host: 'localhost', port: 993 as const, user: 'news', folder: folder.trim(), markSeen: true};
  await saveMailbox(t.systemDb, a.workspaceId, a.userId, {...mailbox, folder: 'No such folder'}, 'synthetic');
  await a.browser.post('/newsletters/test', {}, a.csrf);
  assert.ok((await a.browser.get('/sources/newsletters')).replaceAll('&#39;', "'").includes("That folder doesn't exist on the mailbox."));
  await saveMailbox(t.systemDb, a.workspaceId, a.userId, mailbox, 'synthetic');
  await a.browser.post('/newsletters/test', {}, a.csrf);
  assert.match(await a.browser.get('/sources/newsletters'), /The folder has 2 messages/);
  const core = serve({fetch: createApp({config: {...readConfig(), db: t.config}, appDb: t.appDb, systemDb: t.systemDb}).fetch, hostname: '127.0.0.1', port: 0});
  await new Promise(resolve => core.once('listening', resolve));
  const coreUrl = `http://127.0.0.1:${(core.address() as {port: number}).port}`;
  const jobs = await startJobs(t.systemPool, t.systemDb, pipelineHandlers(t.systemDb, readConfig(), {newsletters: newsletterHandler(t.systemDb, coreUrl, deps)}));
  try {
    const run = await requestRun(t.systemDb, a.workspaceId, a.userId, '2026-02-12', ['newsletters']);
    await waitFor(async () => (await sql<{status: string}>`select status from pipeline_run where id=${run.id}`.execute(t.systemDb)).rows[0]!.status, s => s === 'done', 60_000);
    const step = (await sql<{status: string; message: string; counts: Record<string, number>}>`select status,message,counts from pipeline_step where run_id=${run.id}`.execute(t.systemDb)).rows[0]!;
    assert.equal(step.status, 'done', step.message);
    assert.equal(step.counts.new, 2);
    assert.ok((await sql<{revoked_at: Date | null}>`select revoked_at from api_token where pipeline_run_id=${run.id}`.execute(t.systemDb)).rows[0]!.revoked_at);
    assert.equal((await sql`select i.id from item i join source s on s.id=i.source_id where s.owner_workspace_id=${a.workspaceId} and s.key='newsletters'`.execute(t.systemDb)).rows.length, 2);
  } finally { await jobs.stop(); await new Promise(resolve => core.close(resolve)); }
});
