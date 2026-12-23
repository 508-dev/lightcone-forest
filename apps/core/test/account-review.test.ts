import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql, type Kysely } from 'kysely';
import { setupTestDb, teardownTestDb, createWorkspaceUser, makeToken, type TestDb } from './helpers.ts';
import { signedIn, enrichFor, PASSWORD, assertCsrf } from './run-fixtures.ts';
import { createApp } from '../src/server/app.ts';
import { createLoginAuth, inviteUser, disableLogin } from '../src/login-auth.ts';
import { createSystemActions } from '../src/server/ui/system-actions.ts';
import { readConfig } from '../src/config.ts';
import { withSystem } from '../src/db/scope.ts';
import { createPool } from '../src/db/pool.ts';
import * as admin from '../src/admin.ts';
import { Browser, field } from './ui-helpers.ts';
import { zipArchive, readZip, type ZipFileInput } from '../src/archive/zip.ts';
import { importAccountExport, ExportImportError, sanitizeEditionHtml, MAX_IMPORT_ZIP_BYTES } from '../src/account/import.ts';
import { exportAccount } from '../src/account/export.ts';
import { deleteAccount, isLastInstanceAdmin } from '../src/account/delete.ts';
import { resolveToken } from '../src/auth.ts';
import { generateSecretsKey } from '../src/social/crypto.ts';
import { saveMailbox } from '../src/newsletters/store.ts';
import { newsletterHandler } from '../src/newsletters/fetch.ts';
import { normalizeEmail } from '../src/passwords.ts';
import { parseOpml } from '../src/feeds/opml.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

type Reader = Awaited<ReturnType<typeof signedIn>>;
const ZIP_LIMITS = { maxZipBytes: MAX_IMPORT_ZIP_BYTES, maxEntries: 5000, maxEntryBytes: 32 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 };
const CONFIG = enrichFor('http://127.0.0.1:1/v1');

const baseFilter = (overrides: Record<string, unknown> = {}) => ({
  format: 'lightcone-forest-filter', version: 1, name: 'Synthetic export', exportedAt: '2026-12-18T00:00:00.000Z',
  interests: [], mutes: [], edition: {}, social: {}, ...overrides,
});

async function collectZip(entries: ZipFileInput[]): Promise<Buffer> {
  async function* generate() { for (const entry of entries) yield entry; }
  const chunks: Buffer[] = [];
  for await (const chunk of zipArchive(generate())) chunks.push(chunk);
  return Buffer.concat(chunks);
}

interface ArchiveOptions {
  manifest?: unknown;
  filter?: unknown;
  opml?: string;
  votes?: unknown;
  settings?: unknown;
  editions?: Array<{ name?: string; json: unknown; html?: string }>;
  extra?: ZipFileInput[];
}
async function makeArchive(opts: ArchiveOptions = {}): Promise<Buffer> {
  const files: ZipFileInput[] = [
    { name: 'manifest.json', data: JSON.stringify(opts.manifest ?? { format: 'lightcone-forest-export', version: 1, exportedAt: '2026-12-18T00:00:00.000Z' }) },
    { name: 'filter.json', data: JSON.stringify(opts.filter ?? baseFilter()) },
    { name: 'subscriptions.opml', data: opts.opml ?? '<?xml version="1.0"?><opml version="2.0"><head><title>Synthetic</title></head><body><outline text="Folder"/></body></opml>' },
    { name: 'votes.json', data: JSON.stringify(opts.votes ?? { votes: [] }) },
  ];
  if (opts.settings !== undefined) files.push({ name: 'settings.json', data: JSON.stringify(opts.settings) });
  for (const edition of opts.editions ?? []) {
    const base = `editions/${edition.name ?? 'daily-2026-12-18'}`;
    files.push({ name: `${base}.json`, data: typeof edition.json === 'string' ? edition.json : JSON.stringify(edition.json) });
    if (edition.html !== undefined) files.push({ name: `${base}.html`, data: edition.html });
  }
  if (opts.extra) files.push(...opts.extra);
  return collectZip(files);
}

const byName = (files: Map<string, Buffer>, name: string) => files.get(name)!.toString('utf8');
const allText = (files: Map<string, Buffer>) => [...files.entries()].map(([name, data]) => `${name}\n${data.toString('utf8')}`).join('\n');

async function loginToWorkspace(t: TestDb, workspace: { workspaceId: string; slug: string }, handle: string, create = true) {
  const user = create ? await withSystem(t.systemDb, db => admin.createUser(db, workspace.slug, handle)) : null;
  const email = `${workspace.slug}-${handle}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, workspace.slug, email));
  const app = createApp({ config: { ...readConfig(), db: t.config }, appDb: t.appDb, systemDb: t.systemDb });
  const browser = new Browser(app, readConfig().publicBaseUrl);
  const auth = createLoginAuth(t.systemDb);
  const result = await auth.finishSetup(token, PASSWORD);
  if (typeof result === 'string') throw new Error(result);
  browser.cookies.set('lf_session', result.token);
  const csrf = field(await browser.get('/account'), 'csrf');
  const userId = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email=${normalizeEmail(email)}`.execute(t.systemDb)).rows[0]!.user_id;
  return { workspaceId: workspace.workspaceId, slug: workspace.slug, userId, handle: user?.handle ?? handle, email, browser, csrf, session: result.session, app };
}

async function exportFiles(reader: Pick<Reader, 'browser'>): Promise<Map<string, Buffer>> {
  const response = await reader.browser.request('/settings/export');
  assert.equal(response.status, 200);
  return readZip(Buffer.from(await response.arrayBuffer()), ZIP_LIMITS);
}

// B1: hostile traces are rejected or rendered defensively.
test('B1: edition traces are structurally validated, deep JSON is rejected, and hostile traces cannot break editions pages', async () => {
  const reader = await signedIn(t, 'B1 trace target', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${reader.userId}`.execute(t.systemDb);
  const attempt = (zip: Buffer) => importAccountExport(t.systemDb, reader.workspaceId, reader.userId, zip, CONFIG);

  const badTrace = await makeArchive({ editions: [{ json: { kind: 'daily', period: '2026-12-18', title: 'Bad trace', html: '<p>ok</p>', trace: { stories: 'not-an-array' } } }] });
  await assert.rejects(attempt(badTrace), error => error instanceof ExportImportError && /not valid/.test(error.message));
  const primitiveTrace = await makeArchive({ editions: [{ json: { kind: 'daily', period: '2026-12-18', title: 'Primitive trace', trace: 'x' } }] });
  await assert.rejects(attempt(primitiveTrace), error => error instanceof ExportImportError && /not valid/.test(error.message));
  const deep = '['.repeat(2000) + '0' + ']'.repeat(2000);
  const deepZip = await makeArchive({ editions: [{ json: `{"kind":"daily","period":"2026-12-18","title":"Deep","trace":${deep}}` }] });
  await assert.rejects(attempt(deepZip), error => error instanceof ExportImportError && /nested too deeply/.test(error.message));
  assert.equal((await sql<{ n: string }>`select count(*)::text as n from edition where workspace_id=${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.n, '0');

  // Defensive rendering even if an old or manually edited row has a broken trace.
  const one = (await sql<{ id: string }>`insert into edition(workspace_id, kind, period, title, html, trace)
    values (${reader.workspaceId}, 'daily', '2026-12-17', 'String trace', '<p>ok</p>', '"x"'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  const two = (await sql<{ id: string }>`insert into edition(workspace_id, kind, period, title, html, trace)
    values (${reader.workspaceId}, 'daily', '2026-12-16', 'Bad stories trace', '<p>ok</p>', '{"stories":"not-an-array"}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  const nested = (await sql<{ id: string }>`insert into edition(workspace_id, kind, period, title, html, trace)
    values (${reader.workspaceId}, 'daily', '2026-12-15', 'Nested nulls', '<p>ok</p>',
      '{"stories":[{"title":"x","reasons":[null],"group":{"members":[null]},"social":{"networks":[null],"matches":[null],"reactions":[null]}},{"title":"y","leftOut":{"reason":"lowered","preferences":null,"cut":1,"score":2}}],"social":{"feeds":[null],"topics":[null],"clusters":[null],"muted":[null],"summary":{"sentences":[null]}},"grouping":{"questions":[null],"errors":[null]}}'::jsonb)
    returning id`.execute(t.systemDb)).rows[0]!.id;
  for (const path of ['/editions', `/editions/${one}`, `/editions/${two}`, `/editions/${nested}`,
    `/editions/${one}/left-out`, `/editions/${two}/left-out`, `/editions/${nested}/left-out`]) {
    assert.equal((await reader.browser.request(path)).status, 200, path);
  }
});

// B2: one transaction and no PostgreSQL constraint/NUL crashes.
test('B2: import is atomic, normalises story votes, and rejects NUL or out-of-range values before writing', async () => {
  const reader = await signedIn(t, 'B2 atomic target', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${reader.userId}`.execute(t.systemDb);
  const attempt = (zip: Buffer) => importAccountExport(t.systemDb, reader.workspaceId, reader.userId, zip, CONFIG);

  // A story vote with stray theme text is normalised, not a PostgreSQL constraint error.
  const normalise = await makeArchive({
    filter: baseFilter({ interests: [{ text: 'Imported normal interest', direction: 'more', weight: 1 }] }),
    votes: { votes: [{ kind: 'like_story', themeText: 'oops', item: { url: 'https://example.test/1', title: 'T' } }] },
  });
  const ok = await attempt(normalise);
  assert.equal(ok.restored.votes, 1);
  const vote = (await sql<{ item_id: string | null; theme_text: string | null }>`select item_id,theme_text from preference_event where workspace_id=${reader.workspaceId}`.execute(t.systemDb)).rows[0]!;
  assert.ok(vote.item_id); assert.equal(vote.theme_text, null);
  assert.equal((await sql<{ text: string }>`select text from interest where workspace_id=${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.text, 'Imported normal interest');

  // A NUL byte in an edition title is rejected before any database write.
  const nulZip = await makeArchive({
    filter: baseFilter({ interests: [{ text: 'Should not be imported', direction: 'more', weight: 1 }] }),
    editions: [{ json: { kind: 'daily', period: '2026-12-19', title: 'bad\0title', html: '<p>ok</p>', trace: { stories: [] } } }],
  });
  await assert.rejects(attempt(nulZip), error => error instanceof ExportImportError && /NUL/.test(error.message));
  assert.equal((await sql`select 1 from interest where workspace_id=${reader.workspaceId} and text='Should not be imported'`.execute(t.systemDb)).rows.length, 0);
  assert.equal((await sql`select 1 from edition where workspace_id=${reader.workspaceId} and period='2026-12-19'`.execute(t.systemDb)).rows.length, 0);

  // A failure after the filter step rolls the whole import back, including the filter.
  const target = await signedIn(t, 'B2 rollback target', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${target.userId}`.execute(t.systemDb);
  const ownerPool = createPool(t.config, t.config.owner);
  try {
    await ownerPool.query(`create or replace function lf.test_review_fail() returns trigger language plpgsql as $$ begin raise exception 'synthetic import failure'; end $$`);
    await ownerPool.query(`create trigger test_review_fail before insert on lf.preference_event for each row execute function lf.test_review_fail()`);
    const failing = await makeArchive({
      filter: baseFilter({ edition: { wordBudget: 2222 }, interests: [{ text: 'Rollback interest', direction: 'more', weight: 1 }] }),
      editions: [{ json: { kind: 'daily', period: '2026-12-18', title: 'Rollback edition', html: '<p>ok</p>', trace: { stories: [] } } }],
      votes: { votes: [{ kind: 'like_story', item: { url: 'https://example.test/rollback', title: 'Rollback vote' } }] },
    });
    await assert.rejects(importAccountExport(t.systemDb, target.workspaceId, target.userId, failing, CONFIG),
      error => error instanceof ExportImportError && /Nothing was changed/.test(error.message));
    for (const table of ['interest', 'text_mute', 'edition', 'preference_event', 'setting_change']) {
      assert.equal((await sql<{ n: string }>`select count(*)::text as n from ${sql.table(table)} where workspace_id=${target.workspaceId}`.execute(t.systemDb)).rows[0]!.n, '0', table);
    }
    assert.equal((await sql<{ n: string }>`select count(*)::text as n from workspace_setting where workspace_id=${target.workspaceId} and key='edition.word_budget'`.execute(t.systemDb)).rows[0]!.n, '0');
  } finally {
    await ownerPool.query('drop trigger if exists test_review_fail on lf.preference_event');
    await ownerPool.query('drop function if exists lf.test_review_fail()');
    await ownerPool.end();
  }
});

// B3: only active admins count, and disableLogin protects the last active admin.
test('B3: disabled and login-less admins do not protect the last active admin, and disabling the last active admin is refused', async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const active = await signedIn(t, 'B3 active admin', { jobsEnabled: false });
  const quiet = await signedIn(t, 'B3 quiet admin', { jobsEnabled: false });
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  await sql`update app_user set is_admin=true where id in (${active.userId}, ${quiet.userId})`.execute(t.systemDb);
  // Quiet admin is disabled; a second admin row has no login_identity at all.
  await sql`update login_identity set disabled_at=now() where user_id=${quiet.userId}`.execute(t.systemDb);
  await sql`insert into app_user(workspace_id, handle, is_admin) values (${quiet.workspaceId}, 'ghost-admin', true)`.execute(t.systemDb);

  assert.equal(await isLastInstanceAdmin(t.systemDb, active.userId), true);
  const page = await active.browser.get('/settings/account/delete');
  assert.match(page, /last instance admin/);
  assert.doesNotMatch(page, /Delete my account/);
  const refused = await active.browser.post('/settings/account/delete', { password: PASSWORD }, field(page, 'csrf'));
  assert.equal(refused.status, 303);
  assert.equal((await sql`select 1 from app_user where id=${active.userId}`.execute(t.systemDb)).rows.length, 1);
  assert.equal(((await deleteAccount(t.systemDb, active.userId, { password: PASSWORD })).error), 'last-admin');
  await assert.rejects(disableLogin(t.systemDb, active.email), /last active instance admin/);
  assert.equal((await sql<{ disabled_at: Date | null }>`select disabled_at from login_identity where user_id=${active.userId}`.execute(t.systemDb)).rows[0]!.disabled_at, null);

  // With a second active admin, deletion succeeds.
  const second = await signedIn(t, 'B3 second active admin', { jobsEnabled: false });
  await sql`update app_user set is_admin=true where id=${second.userId}`.execute(t.systemDb);
  assert.equal(await isLastInstanceAdmin(t.systemDb, active.userId), false);
  const deleted = await deleteAccount(t.systemDb, active.userId, { password: PASSWORD });
  assert.equal(deleted.ok, true);
});

// S1: a run whose user was deleted uses the mailbox owner for the per-run token.
test('S1: newsletters step works when pipeline_run.user_id became null after account deletion', async () => {
  const previousKey = process.env.LF_SECRETS_KEY;
  process.env.LF_SECRETS_KEY = generateSecretsKey();
  try {
    const owner = await signedIn(t, 'S1 newsletter owner', { jobsEnabled: false });
    await sql`update app_user set is_admin=false where id=${owner.userId}`.execute(t.systemDb);
    await saveMailbox(t.systemDb, owner.workspaceId, owner.userId,
      { host: 'mail.example.test', port: 993, user: 'owner@mail.example.test', folder: 'INBOX', markSeen: true }, 'synthetic-mail-password');
    const runId = (await sql<{ id: string }>`
      insert into pipeline_run(workspace_id, user_id, day, requested_steps, status)
      values (${owner.workspaceId}, null, '2026-12-18', array['newsletters']::text[], 'running') returning id
    `.execute(t.systemDb)).rows[0]!.id;
    const run = (await sql<Record<string, unknown>>`select * from pipeline_run where id=${runId}`.execute(t.systemDb)).rows[0]!;
    const handler = newsletterHandler(t.systemDb, 'http://127.0.0.1:9', { python: '/bin/false' });
    try {
      await handler({
        run: run as never, signal: new AbortController().signal, check: async () => {}, progress: async () => {},
      });
    } catch { /* the fake python fails after the token is created and revoked */ }
    const tokens = (await sql<{ user_id: string; revoked_at: Date | null }>`
      select user_id, revoked_at from api_token where workspace_id=${owner.workspaceId} and name='Newsletter run'
    `.execute(t.systemDb)).rows;
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0]!.user_id, owner.userId);
    assert.ok(tokens[0]!.revoked_at, 'per-run token is revoked in the finally block');
  } finally {
    if (previousKey === undefined) delete process.env.LF_SECRETS_KEY; else process.env.LF_SECRETS_KEY = previousKey;
  }
});

// S2 + S6.1(a)(b)(c)(d): CSRF, non-admin import rejection, rate limit and post-deletion revocation.
test('S2 and S6.1: import rejects non-admins before reading, CSRF/Origin is enforced, delete is rate-limited and revokes sessions and tokens', async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const adminReader = await signedIn(t, 'S2 admin', { jobsEnabled: false });
  const plain = await signedIn(t, 'S2 non-admin', { jobsEnabled: false });
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  await sql`update app_user set is_admin=true where id=${adminReader.userId}`.execute(t.systemDb);

  // CSRF and Origin rejection on both POSTs.
  await assertCsrf(adminReader.browser, adminReader.csrf, ['/settings/instance/import']);
  await assertCsrf(plain.browser, plain.csrf, ['/settings/account/delete'], { password: PASSWORD });

  // Non-admin POSTs are refused with 403, even with a valid CSRF token and a non-trivial file.
  for (const size of [0, 2 * 1024 * 1024]) {
    const form = new FormData();
    form.set('csrf', plain.csrf);
    form.set('export', new File([Buffer.alloc(size)], 'export.zip', { type: 'application/zip' }));
    const response = await plain.browser.request('/settings/instance/import', { method: 'POST', headers: { origin: plain.browser.origin }, body: form });
    assert.equal(response.status, 403);
    assert.match(await response.text(), /Only the instance admin/);
  }

  // Admin empty upload still redirects with a plain message; no import performed.
  const adminForm = new FormData();
  adminForm.set('csrf', adminReader.csrf);
  adminForm.set('export', new File([], 'empty.zip', { type: 'application/zip' }));
  const adminResponse = await adminReader.browser.request('/settings/instance/import', { method: 'POST', headers: { origin: adminReader.browser.origin }, body: adminForm });
  assert.equal(adminResponse.status, 303);
  assert.match(await adminReader.browser.get('/settings/instance'), /Choose an export archive/);

  // Rate limit: ten allowed attempts, then a correct password is refused.
  const limited = await signedIn(t, 'S2 rate limited', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${limited.userId}`.execute(t.systemDb);
  const csrf = field(await limited.browser.get('/settings/account/delete'), 'csrf');
  for (let i = 0; i < 10; i++) {
    const attempt = await limited.browser.post('/settings/account/delete', { password: 'wrong password' }, csrf);
    assert.equal(attempt.status, 303);
    await sql`update login_identity set failed_attempts=0,next_allowed_at=null where user_id=${limited.userId}`.execute(t.systemDb);
  }
  const blocked = await limited.browser.post('/settings/account/delete', { password: PASSWORD }, csrf);
  assert.equal(blocked.status, 303);
  assert.match(await limited.browser.get('/settings/account/delete'), /Too many attempts/);
  assert.equal((await sql`select 1 from app_user where id=${limited.userId}`.execute(t.systemDb)).rows.length, 1);

  // Deletion clears a second session and an API token.
  const reader = await signedIn(t, 'S6.1 revoke target', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${reader.userId}`.execute(t.systemDb);
  const second = await createLoginAuth(t.systemDb).login(reader.email, PASSWORD);
  assert.ok(second);
  const secondBrowser = new Browser(reader.app, reader.browser.origin);
  secondBrowser.cookies.set('lf_session', second.token);
  const deviceToken = await createSystemActions(t.appDb, t.systemDb).createDevice(reader.session, 'Second device');
  assert.ok(await resolveToken(t.systemDb, deviceToken));
  const deletePage = await reader.browser.get('/settings/account/delete');
  const deleted = await reader.browser.post('/settings/account/delete', { password: PASSWORD }, field(deletePage, 'csrf'));
  assert.equal(deleted.status, 200);
  assert.equal(await createLoginAuth(t.systemDb).resolve(second.token), null);
  assert.equal(await resolveToken(t.systemDb, deviceToken), null);
  assert.equal((await secondBrowser.request('/today')).status, 303);
});

// S3: zip-bomb protection, skipping unused HTML, and CLI file-size check.
test('S3: high-ratio and lying-size zips are rejected, unused edition HTML is skipped, and CLI checks file size before reading', async () => {
  const target = await signedIn(t, 'S3 zip target', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${target.userId}`.execute(t.systemDb);
  const attempt = (zip: Buffer) => importAccountExport(t.systemDb, target.workspaceId, target.userId, zip, CONFIG);

  const big = Buffer.alloc(2 * 1024 * 1024);
  // Exactly 1 MiB: the old ratio guard skipped the boundary; the new >= 256 KiB threshold catches it.
  const highRatio = await makeArchive({ extra: [{ name: 'captures.json', data: Buffer.alloc(1024 * 1024) }] });
  await assert.rejects(attempt(highRatio), error => error instanceof ExportImportError && /too large/.test(error.message));
  // Unknown nested paths are not skipped, so they reach the unknown-file check.
  const nestedUnknown = await makeArchive({ extra: [{ name: 'editions/sub/evil.html', data: 'x' }] });
  await assert.rejects(attempt(nestedUnknown), error => error instanceof ExportImportError && /unknown file/.test(error.message));

  const lying = await makeArchive({ extra: [{ name: 'captures.json', data: big }] });
  // Patch central and local declared uncompressed sizes to 10 bytes while the deflate stream expands to 2 MB.
  for (let pos = 0; pos + 4 <= lying.length; pos++) {
    if (lying.readUInt32LE(pos) === 0x02014b50) {
      const nameLen = lying.readUInt16LE(pos + 28);
      const name = lying.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
      if (name === 'captures.json') lying.writeUInt32LE(10, pos + 24);
    } else if (lying.readUInt32LE(pos) === 0x04034b50) {
      const nameLen = lying.readUInt16LE(pos + 26);
      const name = lying.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
      if (name === 'captures.json') lying.writeUInt32LE(10, pos + 22);
    }
  }
  await assert.rejects(attempt(lying), error => error instanceof ExportImportError && /invalid or oversized|corrupt/.test(error.message));

  // An unused edition HTML entry is skipped without inflating even when it is repetitive.
  const skipped = await makeArchive({ extra: [{ name: 'editions/big.html', data: Buffer.alloc(900 * 1024) }] });
  const result = await attempt(skipped);
  assert.equal(result.restored.editions, 0);

  // CLI refuses a too-large file based on stat before reading it.
  const dir = await mkdtemp(join(tmpdir(), 'lf-review-zip-'));
  try {
    const path = join(dir, 'too-big.zip');
    const handle = await open(path, 'w');
    await handle.truncate(MAX_IMPORT_ZIP_BYTES + 1);
    await handle.close();
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    await assert.rejects(
      promisify(execFile)(process.execPath, [cli, 'account', 'import', path, '--email', target.email], { env: { ...process.env, LF_DB_NAME: t.name } }),
      (error: unknown) => /too large/.test(String((error as { stderr?: string }).stderr ?? error)),
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// S4: CLI chooses the user's home workspace and supports --workspace.
test('S4: CLI account export and import pick the home workspace and accept --workspace for another membership', async () => {
  const home = await signedIn(t, 'S4 home workspace', { jobsEnabled: false });
  const otherWorkspace = await createWorkspaceUser(t.systemDb, 'S4 second workspace', 'owner');
  await sql`update app_user set is_admin=false where id in (${home.userId}, ${otherWorkspace.userId})`.execute(t.systemDb);
  await sql`insert into membership(workspace_id, user_id, role, created_at) values (${otherWorkspace.workspaceId}, ${home.userId}, 'member', now() - interval '2 days')`.execute(t.systemDb);
  await sql`insert into edition(workspace_id, kind, period, title, html, trace)
    values (${home.workspaceId}, 'daily', '2026-12-18', 'HOME-ONLY-MARKER', '<p>home</p>', '{"stories":[]}'::jsonb),
      (${otherWorkspace.workspaceId}, 'daily', '2026-12-18', 'SECOND-WORKSPACE-MARKER', '<p>second</p>', '{"stories":[]}'::jsonb)`.execute(t.systemDb);
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const env = { ...process.env, LF_DB_NAME: t.name };
  const runCli = async (...args: string[]) => (await promisify(execFile)(process.execPath, [cli, ...args], { env, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })).stdout as Buffer;
  const homeZip = await runCli('account', 'export', home.email);
  const homeText = allText(readZip(Buffer.from(homeZip), ZIP_LIMITS));
  assert.match(homeText, /HOME-ONLY-MARKER/); assert.doesNotMatch(homeText, /SECOND-WORKSPACE-MARKER/);
  const secondZip = await runCli('account', 'export', home.email, '--workspace', otherWorkspace.slug);
  const secondText = allText(readZip(Buffer.from(secondZip), ZIP_LIMITS));
  assert.match(secondText, /SECOND-WORKSPACE-MARKER/); assert.doesNotMatch(secondText, /HOME-ONLY-MARKER/);

  const target = await signedIn(t, 'S4 import target', { jobsEnabled: false });
  const extra = await createWorkspaceUser(t.systemDb, 'S4 import extra', 'owner');
  await sql`update app_user set is_admin=false where id in (${target.userId}, ${extra.userId})`.execute(t.systemDb);
  await sql`insert into membership(workspace_id, user_id, role, created_at) values (${extra.workspaceId}, ${target.userId}, 'member', now() - interval '2 days')`.execute(t.systemDb);
  const dir = await mkdtemp(join(tmpdir(), 'lf-review-s4-'));
  try {
    const zipPath = join(dir, 'export.zip');
    await writeFile(zipPath, homeZip);
    // Without --workspace, the import goes to the user's home workspace.
    const first = JSON.parse((await promisify(execFile)(process.execPath, [cli, 'account', 'import', zipPath, '--email', target.email], { env })).stdout);
    assert.equal(first.restored.editions, 1);
    assert.equal((await sql`select 1 from edition where workspace_id=${target.workspaceId} and title='HOME-ONLY-MARKER'`.execute(t.systemDb)).rows.length, 1);
    assert.equal((await sql`select 1 from edition where workspace_id=${extra.workspaceId} and title='HOME-ONLY-MARKER'`.execute(t.systemDb)).rows.length, 0);
    // With --workspace, it goes to that membership instead.
    await sql`insert into edition(workspace_id, kind, period, title, html, trace)
      values (${extra.workspaceId}, 'daily', '2026-12-17', 'EXTRA-TARGET-MARKER', '<p>extra</p>', '{"stories":[]}'::jsonb)`.execute(t.systemDb);
    const extraZipPath = join(dir, 'extra.zip');
    const extraZip = await runCli('account', 'export', home.email, '--workspace', otherWorkspace.slug);
    await writeFile(extraZipPath, Buffer.from(extraZip));
    const second = JSON.parse((await promisify(execFile)(process.execPath, [cli, 'account', 'import', extraZipPath, '--email', target.email, '--workspace', extra.slug], { env })).stdout);
    assert.equal(second.restored.editions, 1);
    assert.equal((await sql`select 1 from edition where workspace_id=${extra.workspaceId} and title='SECOND-WORKSPACE-MARKER'`.execute(t.systemDb)).rows.length, 1);
    await assert.rejects(
      promisify(execFile)(process.execPath, [cli, 'account', 'import', zipPath, '--email', target.email, '--workspace', 'not-a-member'], { env }),
      (error: unknown) => /not a member/.test(String((error as { stderr?: string }).stderr ?? error)),
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// S5 + S6.1(f): URL schemes, canonical URL trust, and hostile edition HTML.
test('S5 and S6.1: javascript URLs and forged canonical URLs are refused, and hostile HTML vectors are stripped', async () => {
  const target = await signedIn(t, 'S5 target', { jobsEnabled: false });
  await sql`update app_user set is_admin=false where id=${target.userId}`.execute(t.systemDb);
  const attempt = (zip: Buffer) => importAccountExport(t.systemDb, target.workspaceId, target.userId, zip, CONFIG);

  const badOpml = await makeArchive({
    opml: '<?xml version="1.0"?><opml version="2.0"><head><title>x</title></head><body><outline text="Feed" xmlUrl="https://ok.example.test/feed" htmlUrl="javascript:alert(1)"/></body></opml>',
  });
  await assert.rejects(attempt(badOpml), error => error instanceof ExportImportError && /not valid/.test(error.message));
  const badVote = await makeArchive({ votes: { votes: [{ kind: 'like_story', item: { url: 'javascript:alert(1)', title: 'Bad' } }] } });
  await assert.rejects(attempt(badVote), error => error instanceof ExportImportError && /not valid/.test(error.message));

  const forged = await makeArchive({
    votes: { votes: [{ kind: 'like_story', item: { url: 'https://real.example.test/story', canonicalUrl: 'https://evil.example.test/forged', title: 'Real story' } }] },
  });
  await attempt(forged);
  const item = (await sql<{ url: string }>`select i.url from item i join preference_event p on p.item_id=i.id
    where p.workspace_id=${target.workspaceId} limit 1`.execute(t.systemDb)).rows[0]!;
  assert.equal(item.url, 'https://real.example.test/story');

  const hostile = [
    '<p>ok</p><style>body{display:none}</style>',
    '<p>ok</p><form action="/steal"><input name="x"></form>',
    '<p>ok</p><a href="data:text/html,<script>alert(1)</script>">data</a>',
    '<p>ok</p><svg onload="alert(1)"><circle/></svg>',
    '<p>ok</p><noscript><p title="</noscript><img src=x onerror=alert(1)>">mXSS</p></noscript>',
    '<p>ok</p><a href="java\nscript:alert(1)">newline</a>',
    '<p class="errors notice" id="main">ok</p>',
    '<a href=" https://example.test/a \n" class="votes vote" id="story-abc">link</a>',
  ];
  for (const input of hostile) {
    const clean = sanitizeEditionHtml(input);
    assert.doesNotMatch(clean, /<style|<form|<svg|<noscript|<img|onerror|onload|data:|javascript:|errors|notice|id="main"/i);
  }
  assert.equal(sanitizeEditionHtml('<a href=" https://example.test/a \n" class="votes vote" id="story-abc">link</a>'),
    '<a href="https://example.test/a" class="votes vote" id="story-abc" rel="noopener noreferrer">link</a>');
  assert.equal(sanitizeEditionHtml('<p class="errors notice" id="main">ok</p>'), '<p>ok</p>');
  // The theme-tuning disclosure and the accessible names of vote links survive; handlers and unknown attributes do not.
  assert.equal(sanitizeEditionHtml('<details class="tune" open onclick="x()"><summary>Tune themes</summary><ul><li><span class="theme">T</span> <a class="vote vote--less" aria-label="Less: T" onclick="x()" href="https://example.test/f/a.b">Less</a></li></ul></details>'),
    '<details class="tune"><summary>Tune themes</summary><ul><li><span class="theme">T</span> <a class="vote vote--less" aria-label="Less: T" href="https://example.test/f/a.b" rel="noopener noreferrer">Less</a></li></ul></details>');
});

// S6.1(e) and S6.2: instance settings never leave; shared-workspace export is member-scoped.
test('S6.1(e) and S6.2: instance settings stay out, and shared-workspace exports contain only each member\'s own user-owned rows', async () => {
  const ws = await createWorkspaceUser(t.systemDb, 'S6 shared workspace', 'alice');
  const alice = await loginToWorkspace(t, ws, 'alice', false);
  const bob = await loginToWorkspace(t, ws, 'bob');
  await sql`update app_user set is_admin=false where id in (${alice.userId}, ${bob.userId})`.execute(t.systemDb);
  await sql`insert into instance_setting(key, value) values ('models', '{"chat":{"apiKey":"secret-model-api-key-XYZ"}}'::jsonb),
    ('instance.marker', '"instance-setting-secret-XYZ"'::jsonb)`.execute(t.systemDb);

  // Shared workspace content.
  const shared = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, config)
    values ('rss', 'rss', 'shared:s6', 'shared', '{"url":"https://shared-s6.example.test/feed","title":"Shared S6 feed"}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id, source_id, folder) values (${ws.workspaceId}, ${shared}, 'Shared folder')`.execute(t.systemDb);
  await sql`insert into edition(workspace_id, kind, period, title, html, trace)
    values (${ws.workspaceId}, 'daily', '2026-12-18', 'SHARED-EDITION-MARKER', '<p>shared</p>', '{"stories":[]}'::jsonb)`.execute(t.systemDb);
  await sql`insert into interest(workspace_id, user_id, text, direction, weight, examples, origin, status)
    values (${ws.workspaceId}, ${alice.userId}, 'SHARED-INTEREST-MARKER', 'more', 1, '[]'::jsonb, 'manual', 'accepted')`.execute(t.systemDb);
  await sql`insert into workspace_setting(workspace_id, key, value) values (${ws.workspaceId}, 'edition.word_budget', '2100'::jsonb)
    on conflict (workspace_id, key) do update set value=excluded.value`.execute(t.systemDb);

  // Alice's user-owned rows.
  const aliceCred = (await sql<{ id: string }>`insert into source_credential(id, workspace_id, user_id, network, account_id, handle, server, secret)
    values (gen_random_uuid(), ${ws.workspaceId}, ${alice.userId}, 'bluesky', 'alice-account-id-XYZ', 'alice-handle.example.test', 'https://alice-pds.example.test', 'alice-secret')
    returning id`.execute(t.systemDb)).rows[0]!.id;
  const aliceSocialSource = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('capture', 'bluesky', ${`social:${aliceCred}`}, 'personal', ${ws.workspaceId}, '{}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  const aliceFeed = (await sql<{ id: string }>`insert into social_feed(id, workspace_id, credential_id, source_id, kind, external_id, title)
    values (gen_random_uuid(), ${ws.workspaceId}, ${aliceCred}, ${aliceSocialSource}, 'following', 'alice-following', 'Alice Following') returning id`.execute(t.systemDb)).rows[0]!.id;
  const aliceSocialItem = (await sql<{ id: string }>`insert into item(source_id, source_platform, source_item_id, type, content_text, owner_workspace_id)
    values (${aliceSocialSource}, 'bluesky', 'alice-post', 'post', 'ALICE-SOCIAL-POST-MARKER', ${ws.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into item_appearance(workspace_id, item_id, social_feed_id, appearance_key, position)
    values (${ws.workspaceId}, ${aliceSocialItem}, ${aliceFeed}, 'alice-appearance', 0)`.execute(t.systemDb);
  await sql`insert into api_token(user_id, workspace_id, name, scopes, token_hash) values (${alice.userId}, ${ws.workspaceId}, 'Alice device', array['ingest']::text[], 'alice-token-hash')`.execute(t.systemDb);
  const captureSource = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('capture', 'reddit', 'capture:reddit', 'personal', ${ws.workspaceId}, '{"title":"Reddit"}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into item(source_id, source_platform, source_item_id, type, title, provenance, owner_workspace_id)
    values (${captureSource}, 'reddit', 'alice-reddit', 'post', 'ALICE-REDDIT-CAPTURE-MARKER', '{"device":"Alice device"}'::jsonb, ${ws.workspaceId})`.execute(t.systemDb);
  await sql`insert into preference_event(workspace_id, user_id, kind, theme_text) values (${ws.workspaceId}, ${alice.userId}, 'like_theme', 'ALICE-VOTE-MARKER')`.execute(t.systemDb);
  const newsletterSource = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('imap', 'email', 'newsletters', 'personal', ${ws.workspaceId}, '{"title":"Newsletters"}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into newsletter_connection(id, workspace_id, user_id, source_id, settings, secret)
    values (gen_random_uuid(), ${ws.workspaceId}, ${alice.userId}, ${newsletterSource},
      '{"host":"alice-mail.example.test","port":993,"user":"alice-mailbox@example.test","folder":"INBOX","markSeen":true}'::jsonb, 'alice-mail-secret')`.execute(t.systemDb);
  await sql`insert into item(source_id, source_platform, source_item_id, type, title, content_text, owner_workspace_id)
    values (${newsletterSource}, 'email', 'alice-newsletter', 'article', 'ALICE-NEWSLETTER-MARKER', 'mail body', ${ws.workspaceId})`.execute(t.systemDb);

  // Bob's user-owned rows.
  const bobCred = (await sql<{ id: string }>`insert into source_credential(id, workspace_id, user_id, network, account_id, handle, server, secret)
    values (gen_random_uuid(), ${ws.workspaceId}, ${bob.userId}, 'mastodon', 'bob-account-id-XYZ', 'bob-handle@example.test', 'https://bob-masto.example.test', 'bob-secret')
    returning id`.execute(t.systemDb)).rows[0]!.id;
  const bobSocialSource = (await sql<{ id: string }>`insert into source(kind, platform, key, scope, owner_workspace_id, config)
    values ('capture', 'mastodon', ${`social:${bobCred}`}, 'personal', ${ws.workspaceId}, '{}'::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  const bobFeed = (await sql<{ id: string }>`insert into social_feed(id, workspace_id, credential_id, source_id, kind, external_id, title)
    values (gen_random_uuid(), ${ws.workspaceId}, ${bobCred}, ${bobSocialSource}, 'home', 'bob-home', 'Bob Home') returning id`.execute(t.systemDb)).rows[0]!.id;
  const bobSocialItem = (await sql<{ id: string }>`insert into item(source_id, source_platform, source_item_id, type, content_text, owner_workspace_id)
    values (${bobSocialSource}, 'mastodon', 'bob-post', 'post', 'BOB-SOCIAL-POST-MARKER', ${ws.workspaceId}) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into item_appearance(workspace_id, item_id, social_feed_id, appearance_key, position)
    values (${ws.workspaceId}, ${bobSocialItem}, ${bobFeed}, 'bob-appearance', 0)`.execute(t.systemDb);
  await sql`insert into api_token(user_id, workspace_id, name, scopes, token_hash) values (${bob.userId}, ${ws.workspaceId}, 'Bob device', array['ingest']::text[], 'bob-token-hash')`.execute(t.systemDb);
  await sql`insert into item(source_id, source_platform, source_item_id, type, title, provenance, owner_workspace_id)
    values (${captureSource}, 'reddit', 'bob-reddit', 'post', 'BOB-REDDIT-CAPTURE-MARKER', '{"device":"Bob device"}'::jsonb, ${ws.workspaceId})`.execute(t.systemDb);
  await sql`insert into preference_event(workspace_id, user_id, kind, theme_text) values (${ws.workspaceId}, ${bob.userId}, 'like_theme', 'BOB-VOTE-MARKER')`.execute(t.systemDb);

  const aliceFiles = await exportFiles(alice);
  const aliceText = allText(aliceFiles);
  for (const marker of ['SHARED-EDITION-MARKER', 'SHARED-INTEREST-MARKER', 'alice-handle.example.test', 'alice-account-id-XYZ',
    'ALICE-SOCIAL-POST-MARKER', 'ALICE-REDDIT-CAPTURE-MARKER', 'ALICE-VOTE-MARKER', 'alice-mailbox@example.test', 'ALICE-NEWSLETTER-MARKER']) {
    assert.ok(aliceText.includes(marker), `Alice export missing ${marker}`);
  }
  for (const forbidden of ['bob-handle@example.test', 'bob-account-id-XYZ', 'BOB-SOCIAL-POST-MARKER',
    'BOB-REDDIT-CAPTURE-MARKER', 'BOB-VOTE-MARKER', 'secret-model-api-key-XYZ', 'instance-setting-secret-XYZ']) {
    assert.ok(!aliceText.includes(forbidden), `Alice export leaked ${forbidden}`);
  }
  const aliceCaptures = JSON.parse(byName(aliceFiles, 'captures.json'));
  assert.ok(aliceCaptures.items.some((item: { title?: string }) => item.title === 'ALICE-REDDIT-CAPTURE-MARKER'));
  assert.ok(aliceCaptures.items.every((item: { id?: string }) => typeof item.id === 'string'));
  assert.ok(aliceCaptures.appearances.every((appearance: { itemId: string }) => aliceCaptures.items.some((item: { id: string }) => item.id === appearance.itemId)));

  const bobFiles = await exportFiles(bob);
  const bobText = allText(bobFiles);
  for (const marker of ['SHARED-EDITION-MARKER', 'SHARED-INTEREST-MARKER', 'bob-handle@example.test', 'bob-account-id-XYZ',
    'BOB-SOCIAL-POST-MARKER', 'BOB-REDDIT-CAPTURE-MARKER', 'BOB-VOTE-MARKER']) {
    assert.ok(bobText.includes(marker), `Bob export missing ${marker}`);
  }
  for (const forbidden of ['alice-handle.example.test', 'alice-account-id-XYZ', 'ALICE-SOCIAL-POST-MARKER',
    'ALICE-REDDIT-CAPTURE-MARKER', 'ALICE-VOTE-MARKER', 'alice-mailbox@example.test', 'ALICE-NEWSLETTER-MARKER',
    'alice-mail.example.test', 'secret-model-api-key-XYZ', 'instance-setting-secret-XYZ']) {
    assert.ok(!bobText.includes(forbidden), `Bob export leaked ${forbidden}`);
  }
  const bobNewsletters = JSON.parse(byName(bobFiles, 'newsletters.json'));
  assert.equal(bobNewsletters.connection, null);
  assert.deepEqual(bobNewsletters.items, []);
  const bobCaptures = JSON.parse(byName(bobFiles, 'captures.json'));
  assert.ok(bobCaptures.items.some((item: { title?: string }) => item.title === 'BOB-REDDIT-CAPTURE-MARKER'));
  assert.ok(!bobCaptures.items.some((item: { title?: string }) => item.title === 'ALICE-REDDIT-CAPTURE-MARKER'));
  const bobSocial = JSON.parse(byName(bobFiles, 'social.json'));
  assert.equal(bobSocial.accounts[0].handle, 'bob-handle@example.test');
  assert.ok(!bobSocial.accounts.some((account: { handle: string }) => account.handle === 'alice-handle.example.test'));
  // The OPML/feed list still includes the shared subscription.
  assert.ok(parseOpml(byName(bobFiles, 'subscriptions.opml')).some(feed => feed.url === 'https://shared-s6.example.test/feed'));
});
