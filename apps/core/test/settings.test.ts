import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceUser, setupTestDb, teardownTestDb, type Fixture, type TestDb } from './helpers.ts';
import { withSystem } from '../src/db/scope.ts';
import {
  getSetting,
  loadEditionSettings,
  setSetting,
  validateSetting,
} from '../src/edition/settings.ts';
import { DEFAULT_WEIGHTS } from '../src/edition/score.ts';

let t: TestDb;
let a: Fixture;

before(async () => {
  t = await setupTestDb();
  a = await createWorkspaceUser(t.systemDb, 'Settings Alpha', 'alice');
});
after(async () => {
  await teardownTestDb(t);
});

test('validateSetting rejects unknown keys and bad values', () => {
  assert.equal(validateSetting('nope', 1).ok, false);
  const badStyle = validateSetting('edition.style', 'comic-sans');
  assert.equal(badStyle.ok, false);
  const goodStyle = validateSetting('edition.style', 'bullets');
  assert.equal(goodStyle.ok, true);
});

test('loadEditionSettings returns defaults when nothing is stored', async () => {
  const settings = await withSystem(t.systemDb, (db) => loadEditionSettings(db, a.workspaceId));
  assert.equal(settings.wordBudget, 3000);
  assert.equal(settings.minLeads, 3);
  assert.equal(settings.maxLeads, 6);
  assert.equal(settings.style, 'editorial');
  assert.equal(settings.showThemeLinks, true);
  assert.deepEqual(settings.weights, DEFAULT_WEIGHTS);
});

test('setSetting stores a value and loadEditionSettings reflects it', async () => {
  await withSystem(t.systemDb, (db) => setSetting(db, a.workspaceId, 'edition.word_budget', 1500));
  await withSystem(t.systemDb, (db) => setSetting(db, a.workspaceId, 'edition.style', 'bullets'));
  const settings = await withSystem(t.systemDb, (db) => loadEditionSettings(db, a.workspaceId));
  assert.equal(settings.wordBudget, 1500);
  assert.equal(settings.style, 'bullets');
  assert.equal(settings.minLeads, 3); // still default

  const stored = await withSystem(t.systemDb, (db) => getSetting(db, a.workspaceId, 'edition.word_budget'));
  assert.equal(stored, 1500);
});

test('setSetting rejects an invalid value', async () => {
  await assert.rejects(
    withSystem(t.systemDb, (db) => setSetting(db, a.workspaceId, 'edition.max_leads', 0)),
    /invalid value/,
  );
});
