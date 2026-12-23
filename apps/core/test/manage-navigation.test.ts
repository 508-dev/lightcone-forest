import { test } from 'node:test';
import assert from 'node:assert/strict';
import { html, page, withRequestPath } from '../src/server/ui/html.ts';
import type { Session } from '../src/login-auth.ts';
import { JSDOM } from 'jsdom';
import { interestFields } from '../src/server/ui/interests.ts';

const reader: Session = { id: 'session', userId: 'user', workspaceId: 'workspace', csrfSecret: 'secret' };

test('the main navigation groups management pages and marks the current destination', () => {
  for (const [path, destination] of [
    ['/today', '/today'], ['/editions/one', '/editions'], ['/sources', '/sources'],
    ['/social/one/disconnect', '/sources'], ['/devices', '/sources'], ['/feed-reader', '/sources'],
    ['/settings', '/settings'], ['/settings/interests', '/settings'], ['/settings/models', '/settings'],
    ['/settings/usage', '/settings'], ['/admin', '/settings'], ['/account', '/account'],
    ['/settings/account/delete', '/account'],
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
