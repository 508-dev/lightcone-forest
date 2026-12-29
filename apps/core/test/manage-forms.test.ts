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
  for (const path of ['/sources', '/sources/social', '/sources/newsletters', '/account/devices',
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
  assert.equal(savedNotice.getAttribute('role'), null, 'the visible notice is not a second live region');
  assert.equal(savedNotice.getAttribute('data-announce'), 'Schedule saved.');
  assert.match(savedNotice.textContent ?? '', /Schedule saved/);
  assert.ok(afterSave.querySelector('#my-schedule .notice--ok[data-announce]'), 'the visible saved notice sits inside the targeted section');
  assert.equal(afterSave.querySelector('#main > .notice--ok'), null, 'the saved notice is not above the fold outside the section');
  assert.match(afterSave.querySelector('#live-status')?.getAttribute('role') ?? '', /status/);
  const appJs = await readFile(new URL('../src/server/ui/app.js', import.meta.url), 'utf8');
  assert.match(appJs, /notice--ok\[data-announce\]/);
  assert.match(appJs, /setTimeout\(\(\) => announce\(text\), 100\)/);
  assert.doesNotMatch(appJs, /savedNotice\.focus/);
  assert.doesNotMatch(appJs, /savedNotice\.setAttribute\('tabindex'/);

  const bad = await reader.browser.post('/settings/delivery/schedule', { enabled: '1', time: '25:99' }, reader.csrf);
  assert.equal(bad.status, 303);
  const afterError = new JSDOM(await reader.browser.get('/settings/delivery')).window.document;
  assert.match(afterError.querySelector('#time-error')?.textContent ?? '', /25:99.*not a valid time.*06:00/);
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

test('schedule wording uses the configured time at 18:30, never says morning, and the first-run label is time-free', async () => {
  await sql`insert into instance_setting(key,value) values ('feature.reader_schedules','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const reader = await signedIn(t, 'Manage schedule wording', { jobsEnabled: true });
  const saved = await reader.browser.post('/settings/delivery/schedule', { enabled: '1', time: '18:30' }, reader.csrf);
  assert.equal(saved.status, 303);
  const delivery = new JSDOM(await reader.browser.get('/settings/delivery')).window.document;
  const deliveryText = (delivery.body.textContent ?? '').replace(/\s+/g, ' ');
  assert.match(deliveryText, /When your edition is built, and how it reaches you: editions by email and feed reader links\./);
  assert.match(deliveryText, /Build a new edition every day at 18:30 in your workspace’s time zone\./);
  assert.equal(delivery.querySelector('h2#my-schedule-heading')?.textContent, 'When your edition is built');
  assert.match(delivery.querySelector('label[for="enabled"] .choice__title')?.textContent ?? '', /Build a new edition every day/);
  assert.doesNotMatch(deliveryText, /every morning|morning at/i);
  const firstRun = new JSDOM(await reader.browser.get('/start/schedule')).window.document;
  assert.equal((firstRun.querySelector('#start-time') as HTMLInputElement | null)?.value, '18:30');
  assert.equal(firstRun.querySelector('label[for="start-enabled"] .choice__title')?.textContent, 'Build a new edition every day');
  assert.doesNotMatch((firstRun.body.textContent ?? '').replace(/\s+/g, ' '), /every morning|morning at/i);
  await sql`update app_user set is_admin=true where id=${reader.userId}`.execute(t.systemDb);
  const adminSchedule = new JSDOM(await reader.browser.get('/settings/schedule')).window.document;
  assert.equal(adminSchedule.querySelector('h1.page-title')?.textContent, 'Instance schedule');
  const adminScheduleText = (adminSchedule.body.textContent ?? '').replace(/\s+/g, ' ');
  assert.match(adminScheduleText, /This is the instance-wide schedule: one row per workspace, showing when its edition is built\./);
  assert.match(adminSchedule.querySelector('a[href="/settings/delivery#my-schedule"]')?.textContent ?? '', /Delivery/);
  assert.match(adminSchedule.querySelector('label[for^="enabled-"] .choice__title')?.textContent ?? '', /Build a new edition every day/);
  assert.ok([...adminSchedule.querySelectorAll<HTMLInputElement>('input[name="time"]')].some(input => input.value === '18:30'), 'the schedule page shows the configured 18:30 time');
  assert.doesNotMatch(adminScheduleText, /every morning|morning at/i);
  await sql`update app_user set is_admin=false where id=${reader.userId}`.execute(t.systemDb);
});

test('the Account page Sign out form carries its own CSRF token and sits at the top', async () => {
  const reader = await signedIn(t, 'Manage sign out csrf', { jobsEnabled: false });
  const account = new JSDOM(await reader.browser.get('/account')).window.document;
  const signOut = [...account.querySelectorAll('form')].find(form => form.getAttribute('action') === '/logout');
  assert.ok(signOut, 'the Account page has a Sign out form posting to /logout');
  const top = account.querySelector('.account-top');
  assert.ok(top?.querySelector('form[action="/logout"] button'), 'Sign out is at the top of Account');
  const password = account.querySelector('#password-heading');
  assert.ok(password && (top!.compareDocumentPosition(password) & 4), 'Sign out comes before the password form');
  assert.equal(account.querySelectorAll('form[action="/logout"]').length, 1, 'one Sign out form on Account');
  assert.equal(account.querySelectorAll('h2').length > 0 && [...account.querySelectorAll('h2')].some(h => /Session/.test(h.textContent ?? '')), false, 'no Session duplicate at the foot');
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
  const devicePage = await reader.browser.post('/account/devices', { name: 'Target device' }, reader.csrf);
  assert.equal(devicePage.status, 200);
  const deviceId = (await sql<{ id: string }>`select id from api_token where workspace_id=${reader.workspaceId} and name='Target device'`.execute(t.systemDb)).rows[0]!.id;
  const readerPage = await reader.browser.post('/settings/delivery/feed-reader', { name: 'Target reader' }, reader.csrf);
  assert.equal(readerPage.status, 200);
  const readerId = (await sql<{ id: string }>`select id from api_token where workspace_id=${reader.workspaceId} and name='Target reader'`.execute(t.systemDb)).rows[0]!.id;
  const cases: Array<[string, RegExp, string]> = [
    [`/sources/${feedId}/unsubscribe`, /^Unsubscribe from this feed\?$/, 'Target feed'],
    [`/account/devices/${deviceId}/revoke`, /^Revoke this device\?$/, 'Target device'],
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
    ['/account/devices', 'No connected devices yet'],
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
  const social = new JSDOM(await reader.browser.get('/sources/social')).window.document;
  assert.match(social.querySelector('#main')?.textContent ?? '', /Set LF_SECRETS_KEY to connect accounts/);
  assert.doesNotMatch(social.querySelector('#main')?.textContent ?? '', /No social accounts yet/);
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

test('the Delivery reader-name error is tied to its field', async () => {
  const reader = await signedIn(t, 'Manage delivery reader error', { jobsEnabled: false });
  const response = await reader.browser.post('/settings/delivery/feed-reader', { name: '' }, reader.csrf);
  assert.equal(response.status, 400);
  const doc = new JSDOM(await response.text()).window.document;
  const input = doc.querySelector('#name');
  const error = doc.querySelector('#name-error');
  assert.ok(input); assert.ok(error);
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.match(input.getAttribute('aria-describedby') ?? '', /\bname-error\b/);
  assert.match(error.textContent ?? '', /Enter a reader name/);
});

test('the 503 database update page Sign out form carries its own CSRF token', async () => {
  const reader = await signedIn(t, 'Manage 503 sign out csrf', { jobsEnabled: false });
  await sql`update kysely_migration set name='__pending_0042_test__' where name='0042_edition_mail'`.execute(t.systemDb);
  try {
    const response = await reader.browser.request('/account');
    assert.equal(response.status, 503);
    const doc = new JSDOM(await response.text()).window.document;
    const signOut = [...doc.querySelectorAll('form')].find(form => form.getAttribute('action') === '/logout');
    assert.ok(signOut, 'the 503 page has a Sign out form');
    const token = signOut.querySelector('input[name="csrf"]')?.getAttribute('value') ?? '';
    assert.ok(token.length > 10, 'the Sign out form has a CSRF token');
    assert.equal((await reader.browser.post('/logout', {}, '')).status, 403);
    assert.equal((await reader.browser.post('/logout', {}, token)).status, 303);
  } finally {
    await sql`update kysely_migration set name='0042_edition_mail' where name='__pending_0042_test__'`.execute(t.systemDb);
  }
});

test('management pages use plain labels for raw options and token types', async () => {
  const reader = await signedIn(t, 'Manage plain words', { jobsEnabled: false });
  await sql`insert into instance_setting(key,value) values ('feature.quotas','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  await sql`update app_user set is_admin=true where id=${reader.userId}`.execute(t.systemDb);
  const instance = new JSDOM(await reader.browser.get('/settings/instance')).window.document;
  const options = [...instance.querySelectorAll('#instance-settings option')].map(option => option.textContent?.trim());
  assert.ok(options.includes('Closed') && options.includes('Waitlist') && options.includes('Open'));
  assert.ok(options.includes('Off') && options.includes('On'));
  assert.ok(!options.includes('closed') && !options.includes('off') && !options.includes('waitlist'));
  await reader.browser.post('/account/devices', { name: 'Plain device' }, reader.csrf);
  const devices = new JSDOM(await reader.browser.get('/account/devices')).window.document;
  assert.match(devices.body.textContent ?? '', /Browser extension/);
  assert.doesNotMatch(devices.body.textContent ?? '', /\bingest\b/);
  const usage = new JSDOM(await reader.browser.get('/settings/usage')).window.document;
  assert.doesNotMatch(usage.body.textContent ?? '', /Not daily/);
  assert.match(usage.body.textContent ?? '', /No daily reset/);
  assert.match(usage.body.textContent ?? '', /Resets daily/);
});
