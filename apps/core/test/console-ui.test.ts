// Operator console UI (#29): admin-only pages, suspend/unsuspend, plan assignment, CSV, paging,
// action log, and the no-content guarantee. Invented data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, createWorkspaceUser, type TestDb } from './helpers.ts';
import { createApp } from '../src/server/app.ts';
import { readConfig } from '../src/config.ts';
import { createLoginAuth, inviteUser, SUSPENDED_ERROR } from '../src/login-auth.ts';
import { withSystem } from '../src/db/scope.ts';
import { createPlan } from '../src/quotas.ts';
import { blockedHosts, noteHostRefusal } from '../src/enrich/host-limit.ts';
import { runArticleText } from '../src/enrich/article-text.ts';
import { Browser, field } from './ui-helpers.ts';

let t: TestDb;
const PASSWORD = 'a synthetic console UI password';
const PREFIX = 'PRIVMARK';
const marker = (name: string) => `${PREFIX}_${name}`;

before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

async function account(name: string, opts: { admin?: boolean } = {}) {
  const ws = await createWorkspaceUser(t.systemDb, name, 'reader');
  const email = `${ws.slug}@example.test`;
  const token = await withSystem(t.systemDb, db => inviteUser(db, ws.slug, email));
  const auth = createLoginAuth(t.systemDb);
  const result = await auth.finishSetup(token, PASSWORD);
  if (typeof result === 'string') throw new Error(result);
  await sql`update app_user set is_admin=${opts.admin === true} where id=${ws.userId}`.execute(t.systemDb);
  const config = readConfig();
  const app = createApp({ config: { ...config, db: t.config }, appDb: t.appDb, systemDb: t.systemDb });
  const browser = new Browser(app, config.publicBaseUrl);
  browser.cookies.set('lf_session', result.token);
  return { ...ws, email, app, browser, session: result.session, sessionToken: result.token };
}

async function freshAdmin(name: string) {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  return account(name, { admin: true });
}

function emailsInTable(body: string): string[] {
  const dom = new JSDOM(body);
  try {
    return Array.from(dom.window.document.querySelectorAll('table tbody th a')).map(a => a.textContent?.trim() ?? '');
  } finally { dom.window.close(); }
}

test('console queries module stays within its content-free table allowlist', async () => {
  const source = (await readFile(new URL('../src/console/queries.ts', import.meta.url), 'utf8'))
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const tables = [...source.matchAll(/\b(?:from|join)\s+([a-z_][a-z0-9_.]*)/gi)]
    .map(match => match[1]!.toLowerCase());
  const allowed = new Set([
    'app_user', 'login_identity', 'workspace', 'edition', 'membership', 'user_session',
    'pipeline_run', 'pipeline_step', 'graphile_worker._private_jobs', 'graphile_worker._private_tasks',
    'source', 'subscription', 'enrichment', 'admin_action', 'error_event', 'waitlist_entry', 'limit_hit',
    'workspace_billing', 'consent_record',
  ]);
  assert.ok(tables.length > 0);
  assert.deepEqual([...new Set(tables)].filter(table => !allowed.has(table)).sort(), [],
    'console queries reference a table outside the allowlist');
  assert.doesNotMatch(source, /\b(content_text|content_html|theme_text|provenance|appearance_key|secret)\b/i);
});

test('only admins can reach console routes; non-admins and suspended admins get 403', { timeout: 30000 }, async () => {
  const admin = await freshAdmin('Console routes admin');
  const otherAdmin = await account('Console routes second admin', { admin: true });
  const reader = await account('Console routes reader');

  assert.match(await admin.browser.get('/settings/edition'), /href="\/admin"/);
  assert.match(await admin.browser.get('/settings/instance'), /href="\/admin"/);
  assert.doesNotMatch(await reader.browser.get('/settings/edition'), /href="\/admin"/);

  const pages = ['/admin', '/admin/accounts', `/admin/accounts/${reader.userId}`];
  for (const path of pages) {
    const response = await reader.browser.request(path);
    assert.equal(response.status, 403, `non-admin GET ${path}`);
    assert.match(await response.text(), /Not allowed/i);
  }
  const readerCsrf = field(await reader.browser.get('/account'), 'csrf');
  assert.equal((await reader.browser.post('/admin/accounts.csv', { q: 'x' }, readerCsrf)).status, 403);
  for (const path of [`/admin/accounts/${admin.userId}/suspend`, `/admin/accounts/${admin.userId}/unsuspend`, `/admin/accounts/${admin.userId}/plan`]) {
    const response = await reader.browser.post(path, { note: 'synthetic', plan: 'default' }, readerCsrf);
    assert.equal(response.status, 403, `non-admin POST ${path}`);
  }
  assert.equal((await sql<{ disabled_at: Date | null }>`select disabled_at from login_identity where user_id=${admin.userId}`.execute(t.systemDb)).rows[0]!.disabled_at, null);

  for (const path of [...pages, `/admin/accounts/${admin.userId}`]) {
    const response = await admin.browser.request(path);
    assert.equal(response.status, 200, `admin GET ${path}`);
  }
  assert.match(await admin.browser.get('/admin'), /Operator console/);
  const accountHeading = new JSDOM(await admin.browser.get(`/admin/accounts/${admin.userId}`)).window.document.querySelector('h1.page-title')!;
  assert.equal(accountHeading.textContent, `Account ${admin.email}`);
  assert.match(accountHeading.innerHTML, /@<wbr>/);
  assert.match(accountHeading.innerHTML, /\.<wbr>/);
  const adminCsrf = field(await admin.browser.get('/admin/accounts'), 'csrf');
  const csv = await admin.browser.post('/admin/accounts.csv', { sort: 'email', dir: 'asc' }, adminCsrf);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type')!, /text\/csv/);
  const missing = await admin.browser.request('/admin/accounts/00000000-0000-0000-0000-000000000000');
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /This account is not available/);

  // A second admin suspends the first through the console; the old admin cookie gets 403 on every console route.
  const csrf = field(await otherAdmin.browser.get(`/admin/accounts/${admin.userId}`), 'csrf');
  const suspend = await otherAdmin.browser.post(`/admin/accounts/${admin.userId}/suspend`, { note: 'Synthetic admin suspension' }, csrf);
  assert.equal(suspend.status, 303);
  for (const path of pages) {
    const response = await admin.browser.request(path);
    assert.equal(response.status, 403, `suspended admin GET ${path}`);
  }
  assert.equal((await admin.browser.post('/admin/accounts.csv', { sort: 'email', dir: 'asc' }, adminCsrf)).status, 403);
  const suspendedPost = await admin.browser.post(`/admin/accounts/${reader.userId}/suspend`, { note: 'x' }, field(await reader.browser.get('/account'), 'csrf'));
  assert.equal(suspendedPost.status, 403);
  assert.equal((await admin.browser.request('/today')).status, 303, 'the suspended admin is signed out of ordinary pages');
});

test('suspend and unsuspend through the console refuse sign-in with a plain message and log every action', { timeout: 30000 }, async () => {
  const admin = await freshAdmin('Console suspend admin');
  const reader = await account('Console suspend reader');
  const csrf = field(await admin.browser.get(`/admin/accounts/${reader.userId}`), 'csrf');

  const suspended = await admin.browser.post(`/admin/accounts/${reader.userId}/suspend`, { note: 'Synthetic operator note' }, csrf);
  assert.equal(suspended.status, 303);
  let detail = await admin.browser.get(`/admin/accounts/${reader.userId}`);
  assert.match(detail, /Account suspended\./);
  assert.match(detail, /Suspended since/);
  assert.match(detail, /This account is suspended/);
  assert.doesNotMatch(detail, /Synthetic operator note/);

  const anon = new Browser(reader.app, readConfig().publicBaseUrl);
  const loginForm = await anon.get('/login');
  const loginCsrf = field(loginForm, 'csrf');
  const loginPost = await anon.post('/login', { email: reader.email, password: PASSWORD }, loginCsrf);
  assert.equal(loginPost.status, 303);
  const loginAfter = await anon.get('/login');
  assert.ok(loginAfter.includes(SUSPENDED_ERROR), 'suspended sign-in shows a plain message');
  assert.ok(!/Email or password is incorrect/.test(loginAfter));
  assert.equal((await reader.browser.request('/today')).status, 303, 'existing session is signed out');

  const overview = await admin.browser.get('/admin');
  assert.match(overview, new RegExp(admin.email.replace(/[.]/g, '\\.')));
  assert.match(overview, new RegExp(reader.email.replace(/[.]/g, '\\.')));
  assert.match(overview, /Suspended account/);
  assert.match(overview, /Synthetic operator note/);

  const detailCsrf = field(await admin.browser.get(`/admin/accounts/${reader.userId}`), 'csrf');
  const unsuspended = await admin.browser.post(`/admin/accounts/${reader.userId}/unsuspend`, { note: 'Synthetic restore note' }, detailCsrf);
  assert.equal(unsuspended.status, 303);
  detail = await admin.browser.get(`/admin/accounts/${reader.userId}`);
  assert.match(detail, /Account unsuspended\./);
  const loginAgain = await anon.post('/login', { email: reader.email, password: PASSWORD }, field(await anon.get('/login'), 'csrf'));
  assert.equal(loginAgain.status, 303);
  assert.equal(loginAgain.headers.get('location'), '/today');

  // An over-long note is a plain validation message, not a 500.
  const longNote = await admin.browser.post(`/admin/accounts/${reader.userId}/suspend`, { note: 'x'.repeat(1001) }, field(await admin.browser.get(`/admin/accounts/${reader.userId}`), 'csrf'));
  assert.equal(longNote.status, 303);
  const afterLongNote = await admin.browser.get(`/admin/accounts/${reader.userId}`);
  assert.match(afterLongNote, /The note must be 1000 characters or fewer\./);
  assert.match(afterLongNote, /Active/);

  // Plan assignment uses #26's plan, shows the same usage, and logs the action.
  await createPlan(t.systemDb, 'console-ui-plan', { active_feeds: 11, model_tokens_per_day: 1234 });
  const planCsrf = field(await admin.browser.get(`/admin/accounts/${reader.userId}`), 'csrf');
  const assigned = await admin.browser.post(`/admin/accounts/${reader.userId}/plan`, { plan: 'console-ui-plan' }, planCsrf);
  assert.equal(assigned.status, 303);
  detail = await admin.browser.get(`/admin/accounts/${reader.userId}`);
  assert.match(detail, /Plan changed to console-ui-plan\./);
  assert.match(detail, /Active feeds/);
  assert.match(detail, /11/);
  assert.match(detail, /Model tokens today/);
  assert.match(detail, /1,234/, 'plan usage counts use thousands separators');
  assert.equal((await sql<{ plan: string }>`select plan from workspace where id=${reader.workspaceId}`.execute(t.systemDb)).rows[0]!.plan, 'console-ui-plan');
  assert.match(await admin.browser.get('/admin'), /Assigned plan/);

  // CSV export is a CSRF-protected form POST, and logs that a search was used without storing its text.
  const csvCsrf = field(await admin.browser.get('/admin/accounts'), 'csrf');
  const csv = await admin.browser.post('/admin/accounts.csv', { q: 'console-suspend-reader', sort: 'email', dir: 'asc' }, csvCsrf);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type')!, /text\/csv/);
  assert.match(csv.headers.get('content-disposition')!, /attachment; filename="accounts\.csv"/);
  const csvText = await csv.text();
  assert.equal(csvText.split(/\r?\n/)[0], 'Email,Created,Verified,Plan,Billing status,Last edition,Workspaces,Suspended,Last sign-in');
  assert.match(csvText, /console-suspend-reader@example\.test/);
  assert.match(await admin.browser.get('/admin'), /Exported accounts CSV/);

  const rows = (await sql<{ actor_user_id: string | null; target_user_id: string | null; action: string; note: string | null; source: string; detail: Record<string, unknown> }>`
    select actor_user_id, target_user_id, action, note, source, detail from admin_action
    where target_user_id=${reader.userId} or action='export' order by created_at, id`.execute(t.systemDb)).rows;
  const forReader = rows.filter(r => r.target_user_id === reader.userId);
  assert.deepEqual(forReader.map(r => r.action), ['suspend', 'unsuspend', 'plan_assign']);
  assert.equal(forReader[0]!.note, 'Synthetic operator note');
  assert.equal(forReader[0]!.actor_user_id, admin.userId);
  assert.equal(forReader[0]!.source, 'console');
  assert.equal(forReader[1]!.note, 'Synthetic restore note');
  assert.equal(forReader[2]!.detail.plan, 'console-ui-plan');
  const exported = rows.find(r => r.action === 'export' && r.actor_user_id === admin.userId)!;
  assert.ok(exported);
  assert.equal(exported.target_user_id, null);
  assert.equal(exported.detail.searched, true);
  assert.equal('search' in exported.detail, false, 'the search text is never stored');
  assert.ok(!JSON.stringify(exported.detail).includes('console-suspend-reader'));

  // The last active admin cannot be suspended from the console.
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  await sql`update app_user set is_admin=true where id=${admin.userId}`.execute(t.systemDb);
  await sql`update login_identity set disabled_at=null where user_id=${admin.userId}`.execute(t.systemDb);
  await sql`update login_identity set disabled_at=now() where user_id <> ${admin.userId}`.execute(t.systemDb);
  const adminCsrf = field(await admin.browser.get(`/admin/accounts/${admin.userId}`), 'csrf');
  const refused = await admin.browser.post(`/admin/accounts/${admin.userId}/suspend`, { note: 'No' }, adminCsrf);
  assert.equal(refused.status, 303);
  assert.match(await admin.browser.get(`/admin/accounts/${admin.userId}`), /last active instance admin/i);
  assert.equal((await sql<{ disabled_at: Date | null }>`select disabled_at from login_identity where user_id=${admin.userId}`.execute(t.systemDb)).rows[0]!.disabled_at, null);
});

test('paging, search, sorting and CSV columns', { timeout: 30000 }, async () => {
  await sql`update app_user set is_admin=false`.execute(t.systemDb);
  const admin = await account('Console paging admin', { admin: true });
  const emails: string[] = [];
  for (let i = 0; i < 28; i++) {
    const suffix = String(i).padStart(2, '0');
    const email = `page-reader-${suffix}@example.test`;
    const handle = `page-reader-${suffix}`;
    const userId = (await sql<{ id: string }>`insert into app_user(workspace_id,handle) values (${admin.workspaceId},${handle}) returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into login_identity(user_id,email,normalized_email) values (${userId},${email},${email})`.execute(t.systemDb);
    await sql`insert into membership(workspace_id,user_id,role) values (${admin.workspaceId},${userId},'member')`.execute(t.systemDb);
    emails.push(email);
  }
  await sql`update login_identity set disabled_at=now() where normalized_email='page-reader-05@example.test'`.execute(t.systemDb);
  // Give one account a second workspace and a different plan to check those columns and sorting.
  const five = (await sql<{ user_id: string }>`select user_id from login_identity where normalized_email='page-reader-05@example.test'`.execute(t.systemDb)).rows[0]!.user_id;
  const extra = await createWorkspaceUser(t.systemDb, 'Console paging extra', 'extra');
  await sql`insert into membership(workspace_id,user_id,role) values (${extra.workspaceId},${five},'member')`.execute(t.systemDb);
  await createPlan(t.systemDb, 'paging-plan', { active_feeds: 5 });
  await sql`update workspace set plan='paging-plan' where id=${admin.workspaceId}`.execute(t.systemDb);

  const page1 = await admin.browser.get('/admin/accounts?q=page-reader&sort=email&dir=asc');
  assert.match(page1, /Page 1 of 2/);
  assert.equal(emailsInTable(page1).length, 25);
  assert.equal(emailsInTable(page1)[0], 'page-reader-00@example.test');
  assert.match(page1, /Suspended /);

  const page2 = await admin.browser.get('/admin/accounts?q=page-reader&sort=email&dir=asc&page=2');
  assert.match(page2, /Page 2 of 2/);
  assert.equal(emailsInTable(page2).length, 3);

  const desc = await admin.browser.get('/admin/accounts?q=page-reader&sort=email&dir=desc');
  assert.equal(emailsInTable(desc)[0], 'page-reader-27@example.test');

  const sparse = await admin.browser.get('/admin/accounts?q=page-reader-05');
  assert.equal(emailsInTable(sparse).length, 1);
  assert.match(sparse, /Workspaces/);
  assert.match(sparse, /paging-plan/);
  const dom = new JSDOM(sparse);
  try {
    const cells = Array.from(dom.window.document.querySelectorAll('table tbody tr td')).map(td => td.textContent?.trim() ?? '');
    assert.ok(cells.includes('2'), 'two workspaces');
    assert.ok(cells.some(cell => cell.startsWith('Suspended')), 'suspended status shown');
  } finally { dom.window.close(); }

  const missing = await admin.browser.get('/admin/accounts?q=no-such-account-anywhere');
  assert.match(missing, /No accounts match that search/);
  const hugeResponse = await admin.browser.request('/admin/accounts?page=999999999999999999999999999999');
  assert.equal(hugeResponse.status, 200);
  const huge = await hugeResponse.text();
  assert.match(huge, /Page must be a whole number from 1 to 1000000\./);
  assert.equal(emailsInTable(huge).length, 25, 'falls back to the first page');

  const csvCsrf = field(await admin.browser.get('/admin/accounts'), 'csrf');
  const csv = await (await admin.browser.post('/admin/accounts.csv', { sort: 'email', dir: 'asc' }, csvCsrf)).text();
  const lines = csv.trimEnd().split(/\r?\n/);
  const accountCount = Number((await sql<{ n: number }>`select count(*)::int as n from login_identity`.execute(t.systemDb)).rows[0]!.n);
  assert.equal(lines.length, accountCount + 1, 'header plus one line per account');
  assert.equal(lines[0], 'Email,Created,Verified,Plan,Billing status,Last edition,Workspaces,Suspended,Last sign-in');
  assert.ok(lines.some(line => line.startsWith('page-reader-05@example.test,') && line.includes(',paging-plan,')));
  const row05 = lines.find(line => line.startsWith('page-reader-05@example.test,'))!;
  const cells = row05.split(',');
  assert.ok(cells[1], 'created date');
  assert.equal(cells[2], '', 'not verified');
  assert.equal(cells[5], '', 'no edition yet');
  assert.equal(cells[6], '2', 'two workspaces');
  assert.equal(cells[7], 'yes', 'suspended');
  assert.equal(cells[8], '', 'no recorded sign-in');
  const filtered = await (await admin.browser.post('/admin/accounts.csv', { q: 'page-reader-05', sort: 'email', dir: 'asc' }, csvCsrf)).text();
  assert.equal(filtered.trimEnd().split(/\r?\n/).length, 2);
});

test('CSV export prefixes spreadsheet formula characters in hostile emails', { timeout: 30000 }, async () => {
  const admin = await freshAdmin('Console hostile csv admin');
  const hostile = [
    '+1+1@example.test', '=HYPERLINK("x")@example.test', '-minus@example.test',
    '@at@example.test', '\tTab@example.test', '\rCR@example.test',
  ];
  for (const [i, email] of hostile.entries()) {
    const userId = (await sql<{ id: string }>`insert into app_user(workspace_id,handle) values (${admin.workspaceId},${`hostile-${i}`}) returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into login_identity(user_id,email,normalized_email) values (${userId},${email},${email.toLowerCase()})`.execute(t.systemDb);
    await sql`insert into membership(workspace_id,user_id,role) values (${admin.workspaceId},${userId},'member')`.execute(t.systemDb);
  }
  const csrf = field(await admin.browser.get('/admin/accounts'), 'csrf');
  const csv = await (await admin.browser.post('/admin/accounts.csv', { sort: 'email', dir: 'asc' }, csrf)).text();
  assert.ok(csv.includes("'+1+1@example.test,"), 'plus-prefixed cell is neutralised');
  assert.ok(csv.includes("\"'=HYPERLINK(\"\"x\"\")@example.test\""), 'equals-prefixed quoted cell is neutralised');
  assert.ok(csv.includes("'-minus@example.test,"), 'minus-prefixed cell is neutralised');
  assert.ok(csv.includes("'@at@example.test,"), 'at-prefixed cell is neutralised');
  assert.ok(csv.includes("\"'\tTab@example.test\""), 'tab-prefixed cell is neutralised');
  assert.ok(csv.includes("\"'\rCR@example.test\""), 'carriage-return-prefixed cell is neutralised');
});

test('instance health shows queue, runs, feeds, model errors, blocked hosts and storage', { timeout: 30000 }, async () => {
  const admin = await freshAdmin('Console health admin');
  const job = (await sql<{ id: string }>`select id from graphile_worker.add_job('pipeline_build','{}'::json, queue_name := 'console-health-queue')`.execute(t.systemDb)).rows[0]!.id;
  const delayed = (await sql<{ id: string }>`select id from graphile_worker.add_job('pipeline_build','{}'::json, queue_name := 'console-health-queue', run_at := now() + interval '1 day')`.execute(t.systemDb)).rows[0]!.id;
  try {
    await sql`insert into pipeline_run(workspace_id,user_id,day,requested_steps,origin,status,created_at)
      values (${admin.workspaceId},${admin.userId},'2026-12-01',array['build'],'manual','done',now())`.execute(t.systemDb);
    const source = (await sql<{ id: string }>`insert into source(kind,platform,key,scope)
      values ('rss','rss','console-health-source','shared') returning id`.execute(t.systemDb)).rows[0]!.id;
    const item = (await sql<{ id: string }>`insert into item(source_id,source_platform,source_item_id,type,title)
      values (${source},'rss','console-health-item','article','Synthetic health item') returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,error,updated_at) values
      (${item},'article_summary','health-1','v1','synthetic-model','failed','model-http-429',now()),
      (${item},'article_summary','health-2','v1','synthetic-model','failed','model-http-429',now()-interval '2 days'),
      (${item},'article_summary','health-3','v1','synthetic-model','failed','model-timeout',now())`.execute(t.systemDb);
    const now = Date.now();
    noteHostRefusal('console-blocked.example', '/a', 'access was denied', now, 'hn-item:one', 'hn');
    noteHostRefusal('console-blocked.example', '/b', 'access was denied', now, 'hn-item:two', 'hn');
    noteHostRefusal('console-blocked.example', '/c', 'access was denied', now, 'hn-item:one', 'hn');

    const body = await admin.browser.get('/admin');
    assert.match(body, /Waiting jobs by task/);
    assert.match(body, /pipeline_build/);
    assert.match(body, /Oldest waiting job: pipeline_build/);
    assert.match(body, /Runs in the last 24 hours/);
    assert.match(body, /console-blocked\.example/);
    assert.match(body, /access was denied/);
    assert.match(body, /model-http-429/);
    assert.match(body, /model-timeout/);
    assert.match(body, /Disk free:/);
    assert.match(body, /Database size:/);
    // The old error row is outside the 24-hour window; the new one counts once.
    const dom = new JSDOM(body);
    try {
      const rows = Array.from(dom.window.document.querySelectorAll('#health-models tbody tr')).map(tr => Array.from(tr.querySelectorAll('th,td')).map(c => c.textContent?.trim()));
      assert.ok(rows.some(row => row[0] === 'model-http-429' && row[1] === '1'));
      assert.ok(rows.some(row => row[0] === 'model-timeout' && row[1] === '1'));
      const queueRows = Array.from(dom.window.document.querySelectorAll('#health-queue tbody tr')).map(tr => Array.from(tr.querySelectorAll('th,td')).map(c => c.textContent?.trim()));
      assert.deepEqual(queueRows, [['pipeline_build', '1', queueRows[0]![2]]], 'a delayed job is not counted as waiting');
    } finally { dom.window.close(); }
  } finally {
    await sql`delete from graphile_worker._private_jobs where id in (${job}, ${delayed})`.execute(t.systemDb);
  }
});

test('feed and blocked host names obey the 3-workspace k-anonymity threshold', { timeout: 30000 }, async () => {
  const admin = await freshAdmin('Console threshold admin');
  const workspaces = [admin.workspaceId];
  for (let i = 1; i <= 3; i++) {
    const ws = await createWorkspaceUser(t.systemDb, `Console threshold workspace ${i}`, `threshold-${i}`);
    workspaces.push(ws.workspaceId);
  }
  async function sharedSource(key: string, host: string, subscribers: number) {
    const source = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,config)
      values ('rss','rss',${key},'shared',${JSON.stringify({ url: `https://${host}/feed.xml`, title: 'Synthetic feed' })}::jsonb)
      returning id`.execute(t.systemDb)).rows[0]!.id;
    for (const ws of workspaces.slice(0, subscribers)) {
      await sql`insert into subscription(workspace_id,source_id) values (${ws},${source})`.execute(t.systemDb);
    }
  }
  await sharedSource('threshold:many-feed', 'many-feed.example.test', 3);
  await sharedSource('threshold:few-feed', 'few-feed.example.test', 1);
  await sharedSource('threshold:many-blocked', 'many-blocked.example.test', 3);
  await sharedSource('threshold:few-blocked', 'few-blocked.example.test', 1);
  const now = Date.now();
  for (const [host, scope] of [
    ['many-blocked.example.test', 'shared'], ['few-blocked.example.test', 'shared'],
    ['hn-public.example.test', 'hn'], ['personal-blocked.example.test', 'personal'],
  ] as const) {
    noteHostRefusal(host, '/a', 'access was denied', now, 'source-one', scope);
    noteHostRefusal(host, '/b', 'access was denied', now, 'source-two', scope);
    noteHostRefusal(host, '/c', 'access was denied', now, 'source-one', scope);
  }
  const body = await admin.browser.get('/admin');
  assert.match(body, /many-feed\.example\.test/, '3 workspaces name the feed host');
  assert.match(body, /many-blocked\.example\.test/, '3 workspaces name the blocked shared host');
  assert.match(body, /hn-public\.example\.test/, 'Hacker News evidence is public and names the host');
  assert.doesNotMatch(body, /few-feed\.example\.test/, '1 workspace hides the feed host');
  assert.doesNotMatch(body, /few-blocked\.example\.test/, '1 workspace hides the blocked shared host');
  assert.doesNotMatch(body, /personal-blocked\.example\.test/, 'personal evidence never names a blocked host');
  const dom = new JSDOM(body);
  try {
    const feeds = dom.window.document.querySelector('#health-feeds')?.textContent ?? '';
    const blockedSection = dom.window.document.querySelector('#health-blocked')?.textContent ?? '';
    assert.match(feeds, /2 other hosts\./, 'two hidden feed hosts are counted, not named');
    assert.doesNotMatch(feeds, /few-feed|few-blocked/);
    assert.match(blockedSection, /1 other host\./, 'only the hidden shared blocked host is counted');
    assert.doesNotMatch(blockedSection, /few-blocked|personal-blocked/);
  } finally { dom.window.close(); }
});

test('a personal item fetched through article-text records personal evidence and is never named', { timeout: 30000 }, async () => {
  const admin = await freshAdmin('Personal fetch admin');
  const reader = await account('Personal fetch reader');
  const host = 'personal-fetch-block.example.test';
  const sourceIds: string[] = [];
  for (const key of ['one', 'two']) {
    sourceIds.push((await sql<{ id: string }>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
      values ('rss','rss',${`personal-fetch-${key}`},'personal',${reader.workspaceId},${JSON.stringify({ url: `https://${host}/feed-${key}`, title: 'Synthetic personal feed' })}::jsonb)
      returning id`.execute(t.systemDb)).rows[0]!.id);
  }
  const items = await Promise.all([
    ['one', 'a'], ['one', 'b'], ['two', 'c'],
  ].map(async ([sourceIndex, path]) => (await sql<{ id: string }>`insert into item(source_id,source_platform,source_item_id,type,title,url,owner_workspace_id)
    values (${sourceIds[sourceIndex === 'one' ? 0 : 1]},'rss',${`personal-fetch-${path}`},'article',${`Synthetic personal article ${path}`},${`https://${host}/${path}`},${reader.workspaceId})
    returning id`.execute(t.systemDb)).rows[0]!.id));
  const deps = {
    resolveFn: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchFn: async (url: string) => url.endsWith('/robots.txt') ? new Response('') : new Response('', { status: 403 }),
  };
  for (const id of items) {
    const status = await runArticleText(t.systemDb, id, undefined, deps);
    assert.notEqual(status, 'done');
  }
  const evidence = blockedHosts(Date.now()).find(entry => entry.host === host);
  assert.ok(evidence, 'the host is blocked for politeness');
  assert.equal(evidence.shared, false, 'article-text records a personal source as personal evidence');
  assert.equal(evidence.hn, false);
  const body = await admin.browser.get('/admin');
  assert.ok(!body.toLowerCase().includes(host), 'the console never names the personal item host');
  const dom = new JSDOM(body);
  try {
    const blockedSection = dom.window.document.querySelector('#health-blocked')?.textContent ?? '';
    assert.ok(!blockedSection.toLowerCase().includes(host));
  } finally { dom.window.close(); }
});

test('no console page or CSV ever shows reader content markers', { timeout: 60000 }, async () => {
  const admin = await freshAdmin('Marker admin');
  const target = await account('Marker target');
  const ws = target.workspaceId;
  const user = target.userId;
  await sql`update workspace set name=${marker('workspace-name')} where id=${ws}`.execute(t.systemDb);

  const sharedSource = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,config)
    values ('rss','rss',${marker('shared-key')},'shared',${JSON.stringify({ url: `https://shared.example.test/${marker('shared-path')}?token=${marker('shared-token')}`, title: marker('shared-title') })}::jsonb)
    returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id,source_id,folder) values (${ws},${sharedSource},${marker('folder')})`.execute(t.systemDb);
  // Two more workspaces follow this shared host: it crosses the 3-workspace naming threshold.
  for (const i of [1, 2]) {
    const extra = (await sql<{ id: string }>`insert into workspace(name,slug) values (${`Marker extra workspace ${i}`}, ${`marker-extra-${i}`})
      on conflict (slug) do update set name=excluded.name returning id`.execute(t.systemDb)).rows[0]!.id;
    await sql`insert into subscription(workspace_id,source_id,folder) values (${extra},${sharedSource},'Extra')`.execute(t.systemDb);
  }
  // A shared host followed by only one workspace stays hidden and is counted only.
  const hiddenSharedSource = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,config)
    values ('rss','rss',${marker('hidden-shared-key')},'shared',${JSON.stringify({ url: `https://shared-hidden.example.test/${marker('hidden-path')}`, title: marker('hidden-title') })}::jsonb)
    returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id,source_id,folder) values (${ws},${hiddenSharedSource},'Hidden')`.execute(t.systemDb);
  const personalSource = (await sql<{ id: string }>`insert into source(kind,platform,key,scope,owner_workspace_id,config)
    values ('rss','rss',${marker('personal-key')},'personal',${ws},${JSON.stringify({
      url: `https://privmark-personal.example.test/${marker('personal-path')}`, title: marker('personal-title'),
      consecutiveErrors: 2, lastError: marker('last-error'), deferredReason: marker('deferred'),
    })}::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into subscription(workspace_id,source_id,folder) values (${ws},${personalSource},${marker('personal-folder')})`.execute(t.systemDb);
  const item = (await sql<{ id: string }>`insert into item(source_id,source_platform,source_item_id,type,url,title,content_text,content_html,actor,provenance,raw,owner_workspace_id)
    values (${personalSource},'rss',${marker('source-item')},'article',${`https://privmark-personal.example.test/${marker('item-url')}`},
      ${marker('item-title')},${marker('item-text')},${`<p>${marker('item-html')}</p>`},${JSON.stringify({ name: marker('actor') })}::jsonb,
      ${JSON.stringify({ device: marker('device') })}::jsonb,${JSON.stringify({ marker: marker('raw') })}::jsonb,${ws}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const item2 = (await sql<{ id: string }>`insert into item(source_id,source_platform,source_item_id,type,title,owner_workspace_id)
    values (${personalSource},'rss',${marker('source-item-2')},'article',${marker('item-title-2')},${ws}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const listing = (await sql<{ id: string }>`insert into listing(source_id,key) values (${personalSource},${marker('listing-key')}) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into listing_entry(listing_id,item_id,rank) values (${listing},${item},0)`.execute(t.systemDb);
  await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output,error)
    values (${item},'article_summary',${marker('enrich-hash')},'v1',${marker('enrich-model')},'done',${JSON.stringify({ summary: marker('enrich-summary') })}::jsonb,null)`.execute(t.systemDb);
  await sql`insert into enrichment(item_id,kind,input_hash,prompt_version,model,status,output,error)
    values (${item},'article_summary',${marker('leak-hash')},'v1',${marker('leak-model')},'failed',null,${`model-${marker('leak-code')}`})`.execute(t.systemDb);
  await sql`insert into edition(workspace_id,kind,period,title,html,trace)
    values (${ws},'daily','2026-12-18',${marker('edition-title')},${`<p>${marker('edition-html')}</p>`},${JSON.stringify({ marker: marker('trace') })}::jsonb)`.execute(t.systemDb);
  await sql`insert into edition_topic(id,workspace_id,day,title,centroid)
    values (gen_random_uuid(),${ws},'2026-12-18',${marker('topic-title')},array[0.1,0.2]::real[])`.execute(t.systemDb);
  const interest = (await sql<{ id: string }>`insert into interest(workspace_id,user_id,text,note,direction,weight,examples,origin,status)
    values (${ws},${user},${marker('interest')},${marker('interest-note')},'more',1,${JSON.stringify([marker('interest-example')])}::jsonb,'manual','accepted')
    returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into interest_proposal(workspace_id,user_id,text,note,direction,weight,kind,status,support,centroid,flags,prompt_version)
    values (${ws},${user},${marker('proposal-text')},${marker('proposal-note')},'more',1,'new','proposed',
      ${JSON.stringify({ marker: marker('support') })}::jsonb,array[0.1]::real[],array[${marker('flag')}],'v1')`.execute(t.systemDb);
  await sql`insert into interest_job(workspace_id,user_id,status,message) values (${ws},${user},'done',${marker('job-message')})`.execute(t.systemDb);
  await sql`insert into text_mute(workspace_id,text) values (${ws},${marker('mute-text')})`.execute(t.systemDb);
  await sql`insert into preference_event(workspace_id,user_id,kind,theme_text) values (${ws},${user},'like_theme',${marker('theme-text')})`.execute(t.systemDb);
  await sql`insert into social_digest(workspace_id,day,status,digest,model_usage,message)
    values (${ws},'2026-12-19','done',${JSON.stringify({ marker: marker('digest') })}::jsonb,${JSON.stringify({ marker: marker('model-usage') })}::jsonb,${marker('digest-message')})`.execute(t.systemDb);
  const credential = (await sql<{ id: string }>`insert into source_credential(id,workspace_id,user_id,network,account_id,handle,server,secret,session_tokens)
    values (gen_random_uuid(),${ws},${user},'bluesky',${marker('account-id')},${marker('handle')},${marker('server')},${marker('secret')},${marker('tokens')}) returning id`.execute(t.systemDb)).rows[0]!.id;
  const socialFeed = (await sql<{ id: string }>`insert into social_feed(workspace_id,credential_id,source_id,kind,external_id,title,cursor_state)
    values (${ws},${credential},${personalSource},'following',${marker('external-id')},${marker('social-title')},${JSON.stringify({ marker: marker('cursor') })}::jsonb) returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into item_appearance(workspace_id,item_id,social_feed_id,appearance_key,reposted_by,position)
    values (${ws},${item},${socialFeed},${marker('appearance')},${JSON.stringify({ handle: marker('repost') })}::jsonb,0)`.execute(t.systemDb);
  await sql`insert into newsletter_connection(id,workspace_id,user_id,source_id,settings,secret)
    values (gen_random_uuid(),${ws},${user},${personalSource},${JSON.stringify({ host: marker('mail-host') })}::jsonb,${marker('mail-secret')})`.execute(t.systemDb);
  await sql`insert into theme_embedding(theme_text,theme_norm,model,input_hash,embedding,query_embedding)
    values (${marker('shared-theme')},${marker('shared-theme-norm')},${marker('theme-model')},${marker('theme-hash')},array[0.1]::real[],array[0.2]::real[])`.execute(t.systemDb);
  await sql`insert into workspace_theme_embedding(workspace_id,theme_norm,model,query_embedding)
    values (${ws},${marker('ws-theme')},${marker('ws-model')},array[0.3]::real[])`.execute(t.systemDb);
  const [a, b] = [item, item2].sort();
  await sql`insert into story_pair_answer(workspace_id,item_a,item_b,prompt_version,answer,model)
    values (${ws},${a},${b},'v1',true,${marker('pair-model')})`.execute(t.systemDb);
  await sql`insert into story_pair_answer_shared(item_a,item_b,prompt_version,answer,model)
    values (${a},${b},'v1',true,${marker('shared-pair-model')})`.execute(t.systemDb);
  await sql`insert into work_claim(key,holder,expires_at) values (${marker('claim-key')},${marker('claim-holder')},now()+interval '1 hour')`.execute(t.systemDb);
  await sql`insert into workspace_setting(workspace_id,key,value) values (${ws},'synthetic.marker',${JSON.stringify(marker('setting'))}::jsonb)`.execute(t.systemDb);
  await sql`insert into setting_change(workspace_id,user_id,key,old_value,new_value)
    values (${ws},${user},'synthetic.marker',${JSON.stringify(marker('old-setting'))}::jsonb,${JSON.stringify(marker('new-setting'))}::jsonb)`.execute(t.systemDb);
  await sql`insert into edition_schedule(workspace_id,enabled,local_time,last_day,last_outcome,last_message,updated_by)
    values (${ws},true,'06:00','2026-12-18','missed',${marker('schedule-message')},${user})`.execute(t.systemDb);
  const run = (await sql<{ id: string }>`insert into pipeline_run(workspace_id,user_id,day,requested_steps,origin,status)
    values (${ws},${user},${marker('run-day')},array['hn','build'],'manual','failed') returning id`.execute(t.systemDb)).rows[0]!.id;
  await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,message,counts)
    values (${run},${ws},'build',0,'failed',${marker('step-message')},${JSON.stringify({ marker: marker('step-counts') })}::jsonb)`.execute(t.systemDb);
  await sql`insert into pipeline_step(run_id,workspace_id,name,position,status,message,counts)
    values (${run},${ws},${marker('step-name')},1,'done','Done.', '{}'::jsonb)`.execute(t.systemDb);
  await sql`insert into hn_fetch_claim(day) values (${marker('claim-day')})`.execute(t.systemDb);
  await sql`insert into embedding_job(status,model,counts,message,requested_by)
    values ('done',${marker('embed-model')},${JSON.stringify({ marker: marker('embed-counts') })}::jsonb,${marker('embed-message')},${user})`.execute(t.systemDb);
  await sql`insert into instance_setting(key,value) values ('synthetic.marker',${JSON.stringify(marker('instance-setting'))}::jsonb)`.execute(t.systemDb);
  await sql`insert into instance_setting_change(user_id,key,old_value,new_value)
    values (${user},${marker('instance-key')},${JSON.stringify(marker('old-instance'))}::jsonb,${JSON.stringify(marker('new-instance'))}::jsonb)`.execute(t.systemDb);
  await sql`insert into api_token(user_id,workspace_id,name,scopes,token_hash)
    values (${user},${ws},${marker('token-name')},array['ingest'],${marker('token-hash')})`.execute(t.systemDb);
  await sql`insert into quota_exclusion(item_id,workspace_id,day,reason)
    values (${item},${ws},'2026-12-18','captures')`.execute(t.systemDb);
  await sql`update user_session set flash=${JSON.stringify({ message: marker('flash') })}::jsonb where user_id=${user}`.execute(t.systemDb);
  // A personal item's host goes through the limiter too; politeness blocks it, but the console never names it.
  const blockedAt = Date.now();
  noteHostRefusal('privmark-personal.example.test', '/a', 'access was denied', blockedAt, 'source:privmark-one', 'personal');
  noteHostRefusal('privmark-personal.example.test', '/b', 'access was denied', blockedAt, 'source:privmark-two', 'personal');
  noteHostRefusal('privmark-personal.example.test', '/c', 'access was denied', blockedAt, 'source:privmark-one', 'personal');
  // Keep a marker-free workspace name for the admin's own workspace; the target account remains searchable by email.
  const paths = [
    '/admin', '/admin/accounts', `/admin/accounts?q=${encodeURIComponent(target.email)}`,
    `/admin/accounts/${admin.userId}`, `/admin/accounts/${target.userId}`,
  ];
  const bodies: Array<[string, string]> = [];
  for (const path of paths) {
    const response = await admin.browser.request(path);
    assert.equal(response.status, 200, path);
    bodies.push([path, await response.text()]);
  }
  const csvCsrf = field(await admin.browser.get('/admin/accounts'), 'csrf');
  for (const [label, q] of [['csv all', ''], ['csv search', target.email]] as const) {
    const response = await admin.browser.post('/admin/accounts.csv', { q, sort: 'email', dir: 'asc' }, csvCsrf);
    assert.equal(response.status, 200, label);
    bodies.push([label, await response.text()]);
  }
  for (const [path, body] of bodies) {
    assert.ok(!body.toLowerCase().includes(PREFIX.toLowerCase()), `marker leaked on ${path}`);
  }
  const health = bodies.find(([path]) => path === '/admin')![1];
  assert.match(health, /shared\.example\.test/, '3-workspace shared feed host is shown');
  assert.doesNotMatch(health, /shared-hidden\.example\.test/i, 'single-workspace shared host is hidden');
  assert.match(health, /other host/, 'hidden hosts are counted');
  assert.doesNotMatch(health, /privmark-personal\.example\.test/i, 'personal feed/blocked host is never shown');
  assert.ok(!health.toLowerCase().includes('shared-path'), 'shared feed path is not shown');
  assert.doesNotMatch(health, /PRIVMARK_leak-code/i, 'model error codes are allowlisted');
  assert.doesNotMatch(health, /PRIVMARK_step-name/i, 'run step names are allowlisted');
  const targetCsv = bodies.find(([path]) => path === 'csv search')![1];
  assert.match(targetCsv, new RegExp(target.email.replace(/[.]/g, '\\.')));
  assert.ok(targetCsv.includes(',2026-'), 'last edition date is shown');
});
