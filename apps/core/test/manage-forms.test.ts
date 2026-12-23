import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { JSDOM } from 'jsdom';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { signedIn, PASSWORD } from './run-fixtures.ts';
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
    const labelled = (control.labels && control.labels.length > 0) || control.hasAttribute('aria-label') || control.hasAttribute('aria-labelledby');
    assert.ok(labelled, `${path}: ${control.outerHTML.slice(0, 120)} needs a label`);
    for (const id of (control.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)) {
      assert.ok(document.getElementById(id), `${path}: aria-describedby="${id}" points at nothing`);
      described.add(id);
    }
  }
  for (const element of document.querySelectorAll('.hint, .field__error')) {
    assert.ok(element.id, `${path}: ${element.outerHTML.slice(0, 120)} needs an id`);
    assert.ok(described.has(element.id), `${path}: #${element.id} is not tied to its field with aria-describedby`);
  }
}

test('every management form field has a label and every hint and error is tied to its field', async () => {
  await sql`insert into instance_setting(key,value) values ('feature.reader_schedules','true'::jsonb)
    on conflict (key) do update set value=excluded.value`.execute(t.systemDb);
  const reader = await signedIn(t, 'Manage forms reader', { jobsEnabled: false });
  for (const path of ['/sources', '/sources/social', '/sources/newsletters', '/sources/devices', '/sources/feed-reader',
    '/settings', '/settings/edition', '/settings/interests', '/settings/my-schedule', '/account', '/settings/account/delete']) {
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
  const saved = await reader.browser.post('/settings/my-schedule', { enabled: '1', time: '06:30' }, reader.csrf);
  assert.equal(saved.status, 303);
  const afterSave = new JSDOM(await reader.browser.get('/settings/my-schedule')).window.document;
  assert.match(afterSave.querySelector('#live-status')!.textContent ?? '', /Schedule saved/);
  assert.match(afterSave.querySelector('.notice--ok')?.textContent ?? '', /Schedule saved/);

  const bad = await reader.browser.post('/settings/my-schedule', { enabled: '1', time: '25:99' }, reader.csrf);
  assert.equal(bad.status, 303);
  const afterError = new JSDOM(await reader.browser.get('/settings/my-schedule')).window.document;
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
