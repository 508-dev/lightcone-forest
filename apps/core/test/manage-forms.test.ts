import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, PASSWORD } from './run-fixtures.ts';
import { addFeed } from '../src/feeds/admin.ts';
import { formValues } from './ui-helpers.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

/** Every visible field needs a label, and every hint or error needs an id tied to its field. */
function assertFormsAndHints(page: string, path: string): void {
  const document = new JSDOM(page).window.document;
  const controls = [...document.querySelectorAll('input, select, textarea')]
    .filter(el => !el.matches('input[type="hidden"], input[type="submit"], input[type="button"], input[type="reset"], input[type="image"]')) as Array<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>;
  const described = new Set<string>();
  for (const control of controls) {
    const labelled = (control.labels && control.labels.length > 0)
      || (control.getAttribute('aria-label') ?? '').trim().length > 0
      || (control.getAttribute('aria-labelledby') ?? '').trim().length > 0;
    assert.ok(labelled, `${path}: ${control.outerHTML.slice(0, 120)} needs a label`);
    for (const id of (control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)) {
      assert.ok(document.getElementById(id), `${path}: aria-describedby="${id}" points at nothing`);
      described.add(id);
    }
  }
  for (const element of document.querySelectorAll('.hint, .field__error, .field .small.muted, .field small, .field + .small.muted, .field + small, fieldset > .small.muted, fieldset > small')) {
    assert.ok(element.id, `${path}: ${element.outerHTML.slice(0, 120)} needs an id`);
    assert.ok(described.has(element.id), `${path}: #${element.id} is not tied to its field with aria-describedby`);
  }
  for (const form of document.querySelectorAll('form')) {
    if ((form.getAttribute('method') ?? 'get').toLowerCase() !== 'post') continue;
    assert.ok(form.querySelector('input[name="csrf"]'), `${path}: POST form ${form.getAttribute('action') ?? ''} needs a CSRF token`);
  }
}

test('every management form field has a label and every hint and error is tied to its field', async () => {
  await sql`insert into instance_setting(key,value) values ('feature.reader_schedules','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const reader = await signedIn(t, 'Manage forms reader', { jobsEnabled: false });
  for (const path of ['/sources', '/sources/social', '/sources/newsletters', '/sources/devices',
    '/settings', '/settings/edition', '/settings/interests', '/settings/delivery', '/account', '/settings/account/delete']) {
    assertFormsAndHints(await reader.browser.get(path), path);
  }
  await sql`update app_user set is_admin=true where id=${reader.userId}`.execute(t.systemDb);
  for (const path of ['/settings/models', '/settings/schedule', '/settings/instance', '/admin', '/admin/accounts', '/admin/waitlist', '/admin/components']) {
    assertFormsAndHints(await reader.browser.get(path), path);
  }
});

test('a saved confirmation is announced through the live region, and several errors get a summary tied to their fields', async () => {
  await sql`insert into instance_setting(key,value) values ('feature.reader_schedules','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const reader = await signedIn(t, 'Manage live region', { jobsEnabled: false });
  const saved = await reader.browser.post('/settings/delivery/schedule', { enabled: '1', time: '06:30' }, reader.csrf);
  assert.equal(saved.status, 303);
  const afterSave = new JSDOM(await reader.browser.get('/settings/delivery')).window.document;
  assert.equal((afterSave.querySelector('#live-status')!.textContent ?? '').trim(), '', 'the live region starts empty');
  const savedNotice = afterSave.querySelector('.notice--ok[data-announce]');
  assert.ok(savedNotice, 'the saved notice carries data-announce');
  assert.equal(savedNotice.getAttribute('role'), 'status');
  assert.equal(savedNotice.getAttribute('data-announce'), 'Schedule saved.');
  assert.match(savedNotice.textContent ?? '', /Schedule saved/);
  const appJs = await readFile(new URL('../src/server/ui/app.js', import.meta.url), 'utf8');
  assert.match(appJs, /notice--ok\[data-announce\]/);
  assert.match(appJs, /savedNotice\.focus/);
  assert.match(appJs, /announce\(text\)/);

  const bad = await reader.browser.post('/settings/delivery/schedule', { enabled: '1', time: '25:99' }, reader.csrf);
  assert.equal(bad.status, 303);
  const afterError = new JSDOM(await reader.browser.get('/settings/delivery')).window.document;
  assert.equal(afterError.querySelector('#time-error')?.textContent, 'Enter a time such as 06:00.');
  assert.equal(afterError.querySelector('#time')?.getAttribute('aria-invalid'), 'true');
  assert.match(afterError.querySelector('#time')?.getAttribute('aria-describedby') ?? '', /\btime-error\b/);

  const path = '/settings/edition';
  const values = formValues(await reader.browser.get(path), path);
  values['edition.word_budget'] = 'not a number';
  values['edition.min_leads'] = '0';
  await reader.browser.post(path, values, values.csrf!);
  const errors = new JSDOM(await reader.browser.get(path)).window.document;
  const summary = errors.querySelector('.notice--err[role="alert"]');
  assert.ok(summary, 'a form-level error summary');
  assert.equal(summary.querySelectorAll('li a').length, 2);
  assert.match(summary.textContent ?? '', /Word budget/);
  assert.match(summary.textContent ?? '', /Minimum leads/);
  assert.equal(errors.querySelector('#edition\\.word_budget-error') !== null || errors.querySelector('[aria-invalid="true"]') !== null, true);
});

test('the Account page Sign out form carries its own CSRF token', async () => {
  const reader = await signedIn(t, 'Manage sign out csrf', { jobsEnabled: false });
  const account = new JSDOM(await reader.browser.get('/account')).window.document;
  const signOut = [...account.querySelectorAll('form')].find(form => form.getAttribute('action') === '/logout');
  assert.ok(signOut, 'the Account page has a Sign out form posting to /logout');
  const csrf = signOut.querySelector('input[name="csrf"]')?.getAttribute('value') ?? '';
  assert.ok(csrf.length > 10, 'the Sign out form has a CSRF token');
  assert.equal((await reader.browser.post('/logout', {}, '')).status, 403);
  assert.match(account.querySelector('.account-identity')?.textContent ?? '', new RegExp(reader.email));
  assert.match(account.querySelector('.account-identity')?.textContent ?? '', /Manage sign out csrf/);
  assert.equal((await reader.browser.post('/logout', {}, csrf)).status, 303);
  assert.equal((await reader.browser.request('/account')).status, 303);
});

test('confirmation pages keep a short heading, show the target below it, and name their actions', async () => {
  const reader = await signedIn(t, 'Manage confirm targets', { jobsEnabled: false });
  const sourceId = await addFeed(t.systemDb, reader.workspaceId, 'https://confirm.example.test/feed', { title: 'Target feed' });
  const feedId = (await sql<{ id: string }>`select id from subscription where workspace_id=${reader.workspaceId} and source_id=${sourceId}`.execute(t.systemDb)).rows[0]!.id;
  const devicePage = await reader.browser.post('/sources/devices', { name: 'Target device' }, reader.csrf);
  assert.equal(devicePage.status, 200);
  const deviceId = (await sql<{ id: string }>`select id from api_token where workspace_id=${reader.workspaceId} and name='Target device'`.execute(t.systemDb)).rows[0]!.id;
  const readerPage = await reader.browser.post('/settings/delivery/feed-reader', { name: 'Target reader' }, reader.csrf);
  assert.equal(readerPage.status, 200);
  const readerId = (await sql<{ id: string }>`select id from api_token where workspace_id=${reader.workspaceId} and name='Target reader'`.execute(t.systemDb)).rows[0]!.id;
  const cases: Array<[string, RegExp, string]> = [
    [`/sources/${feedId}/unsubscribe`, /^Unsubscribe from this feed\?$/, 'Target feed'],
    [`/devices/${deviceId}/revoke`, /^Revoke this device\?$/, 'Target device'],
    [`/feed-reader/${readerId}/revoke`, /^Revoke this feed reader\?$/, 'Target reader'],
    ['/settings/account/delete', /^Delete your account\?$/, reader.email],
  ];
  for (const [path, heading, target] of cases) {
    const page = await reader.browser.get(path);
    const doc = new JSDOM(page).window.document;
    assert.match(doc.querySelector('h1.page-title')?.textContent?.trim() ?? '', heading, `${path} heading`);
    assert.match(doc.querySelector('.confirm .kv')?.textContent ?? '', new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${path} names its target below the heading`);
    assert.equal(doc.querySelectorAll('.confirm .btn--danger').length, 1, `${path} has one danger action`);
    assert.equal(doc.querySelectorAll('.confirm a.btn--text').length, 1, `${path} has one way out`);
  }
});

test('empty management lists show a next-action notice with a single action', async () => {
  const reader = await signedIn(t, 'Manage empty states', { jobsEnabled: false });
  for (const [path, text] of [
    ['/sources', 'No feeds yet'],
    ['/sources/social', 'No social accounts yet'],
    ['/sources/devices', 'No connected devices yet'],
    ['/settings/delivery', 'No feed reader links yet'],
    ['/settings/interests', 'no accepted interests yet'],
  ] as const) {
    const doc = new JSDOM(await reader.browser.get(path)).window.document;
    const notices = [...doc.querySelectorAll('#main .notice')];
    const match = notices.find(n => (n.textContent ?? '').toLowerCase().includes(text.toLowerCase()));
    assert.ok(match, `${path}: empty-state notice with "${text}"`);
    assert.ok((match.textContent ?? '').trim().length > 20, `${path}: notice text is not blank`);
    assert.equal(match.querySelectorAll('a, button').length, 1, `${path}: notice has one next action`);
  }
});

test('Interests only offers Back to accepted interests when an accepted interest exists', async () => {
  const reader = await signedIn(t, 'Manage interests empty link', { jobsEnabled: false });
  const empty = new JSDOM(await reader.browser.get('/settings/interests')).window.document;
  assert.doesNotMatch(empty.querySelector('#main')?.textContent ?? '', /Back to accepted interests/);
  assert.match(empty.querySelector('#main')?.textContent ?? '', /Add an interest/);
  const added = await reader.browser.post('/settings/interests/add', { text: 'Local gardens', direction: 'more', weight: '1', note: '' }, reader.csrf);
  assert.equal(added.status, 303);
  const withAccepted = new JSDOM(await reader.browser.get('/settings/interests')).window.document;
  assert.match(withAccepted.querySelector('#main')?.textContent ?? '', /Local gardens/);
  assert.match(withAccepted.querySelector('#main')?.textContent ?? '', /Back to accepted interests/);
});
