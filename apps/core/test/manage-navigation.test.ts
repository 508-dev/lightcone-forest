import { test } from 'node:test';
import assert from 'node:assert/strict';
import { html, page, withRequestPath, sourcesSubnav, settingsSubnav, subnav } from '../src/server/ui/html.ts';
import type { Session } from '../src/login-auth.ts';
import { JSDOM } from 'jsdom';
import { interestFields } from '../src/server/ui/interests.ts';

const reader: Session = { id: 'session', userId: 'user', workspaceId: 'workspace', csrfSecret: 'secret' };

test('the main navigation groups management pages and marks the current destination', () => {
  for (const [path, destination] of [
    ['/today', '/today'], ['/runs/one', '/today'], ['/start', '/today'], ['/start/sources', '/today'], ['/editions/one', '/editions'], ['/sources', '/sources'],
    ['/social/one/disconnect', '/sources'], ['/settings/delivery', '/settings'],
    ['/sources/social', '/sources'], ['/sources/newsletters', '/sources'], ['/sources/feed-reader', '/sources'],
    ['/newsletters/forwarding/rotate', '/sources'], ['/newsletters/forwarding/disable', '/sources'],
    ['/sources/one/unsubscribe', '/sources'], ['/feed-reader/one/revoke', '/settings'],
    ['/settings', '/settings'], ['/settings/edition', '/settings'], ['/settings/interests', '/settings'], ['/settings/models', '/settings'],
    ['/settings/usage', '/settings'], ['/settings/schedule', '/settings'], ['/settings/instance', '/settings'],
    ['/admin', '/settings'], ['/admin/accounts', '/settings'], ['/admin/waitlist', '/settings'], ['/admin/components', '/settings'],
    ['/account', '/account'], ['/account/devices', '/account'], ['/devices', '/account'], ['/devices/one/revoke', '/account'],
    ['/settings/export', '/account'], ['/settings/account/delete', '/account'], ['/settings/billing', '/account'],
  ]) {
    const result = withRequestPath(path!, () => page('Test', html``, reader));
    const nav = result.match(/<nav class="nav"[\s\S]*?<\/nav>/)?.[0] ?? '';
    assert.match(nav, new RegExp(`href="${destination}" aria-current="page"`), path);
    assert.equal((nav.match(/aria-current="page"/g) ?? []).length, 1, path);
    assert.equal((nav.match(/<li>/g) ?? []).length, 5, path);
    assert.doesNotMatch(nav, /Sign out/);
  }
});

test('interest editors use distinct explicit labels', () => {
  const document = new JSDOM(`${interestFields(undefined, 'one')}${interestFields(undefined, 'two')}`).window.document;
  const controls = [...document.querySelectorAll('input, select')];
  assert.equal(controls.length, 8);
  assert.equal(new Set(controls.map(control => control.id)).size, controls.length);
  for (const control of controls) assert.equal(document.querySelectorAll(`label[for="${control.id}"]`).length, 1);
});

test('second-level navigation marks one current page and lists destinations in order', () => {
  const sources = new JSDOM(`${sourcesSubnav('newsletters')}`).window.document;
  assert.deepEqual([...sources.querySelectorAll('nav[aria-label="Sources"] a')].map(a => a.textContent), ['Feeds', 'Social', 'Newsletters']);
  assert.deepEqual([...sources.querySelectorAll('[aria-current="page"]')].map(a => a.textContent), ['Newsletters']);
  const admin = { ...reader, isAdmin: true };
  const settings = new JSDOM(`${settingsSubnav(admin, 'models', { readerSchedules: true, usage: true })}`).window.document;
  assert.deepEqual([...settings.querySelectorAll('nav[aria-label="Settings"] a')].map(a => a.textContent),
    ['Edition', 'Interests', 'Delivery', 'Usage', 'Models', 'Instance schedule', 'Instance', 'Operator console', 'Edition', 'Interests', 'Delivery', 'Usage', 'Models', 'Instance schedule', 'Instance', 'Operator console']);
  assert.deepEqual([...settings.querySelectorAll('.subnav--tabs .subnav__group-list a[aria-current="page"]')].map(a => a.textContent), ['Models']);
  assert.deepEqual([...settings.querySelectorAll('.subnav--menu .subnav__group-list a[aria-current="page"]')].map(a => a.textContent), ['Models']);
  assert.deepEqual([...settings.querySelectorAll('.subnav--tabs .subnav__group-label')].map(p => p.textContent), ['Your edition', 'This instance']);
  assert.ok(settings.querySelector('.subnav--tabs .subnav__group--instance'), 'the instance group is visibly separate');
  const summary = settings.querySelector('summary.subnav-menu__summary');
  assert.equal(summary?.getAttribute('aria-current'), null, 'aria-current stays on the current link, not the summary');
  assert.equal(summary?.textContent?.replace(/\s+/g, ' ').trim(), 'Settings: Models');
  const readerSettings = new JSDOM(`${settingsSubnav(reader, 'edition', { readerSchedules: false, usage: false })}`).window.document;
  assert.deepEqual([...readerSettings.querySelectorAll('nav[aria-label="Settings"] a')].map(a => a.textContent), ['Edition', 'Interests', 'Delivery']);
  assert.deepEqual([...readerSettings.querySelectorAll('nav.subnav--inline [aria-current="page"]')].map(a => a.textContent), ['Edition']);
  assert.equal(readerSettings.querySelector('.subnav-menu'), null, 'readers get one row of tabs, not a phone menu');
  assert.equal(readerSettings.querySelector('.subnav__group-label'), null);
  assert.equal(readerSettings.querySelector('.subnav__group--instance'), null);
  assert.doesNotMatch(readerSettings.body.innerHTML, /This instance|Operator console|settings\/models|\/admin/);
  assert.equal(subnav('Empty', []).value, '<nav class="subnav manage-subnav" aria-label="Empty"><ul></ul></nav>');
});

test('the first-run flow and run pages stay under Today for aria-current', () => {
  for (const path of ['/start', '/start/models', '/start/sources', '/start/schedule', '/start/first-edition', '/runs', '/runs/one', '/runs/one/progress']) {
    const result = withRequestPath(path, () => page('Test', html``, reader));
    const nav = result.match(/<nav class="nav"[\s\S]*?<\/nav>/)?.[0] ?? '';
    assert.match(nav, /href="\/today" aria-current="page"/, path);
    assert.equal((nav.match(/aria-current="page"/g) ?? []).length, 1, path);
  }
});

test('Billing is not a top-level destination even when billing is on', () => {
  const billingReader: Session = { ...reader, billing: true };
  const result = withRequestPath('/settings/billing', () => page('Billing', html``, billingReader));
  const nav = result.match(/<nav class="nav"[\s\S]*?<\/nav>/)?.[0] ?? '';
  assert.match(nav, /href="\/account" aria-current="page"/);
  assert.equal((nav.match(/<li>/g) ?? []).length, 5);
  assert.doesNotMatch(nav, /href="\/settings\/billing"/);
  assert.match(result, /<nav aria-label="Account"><a href="\/account">Back to Account<\/a><\/nav>/);
});
