import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb, type TestDb } from './helpers.ts';
import { ACCOUNT_INVENTORY, USER_OWNED_TABLES, deletionTreatment, exportTreatment } from '../src/account/inventory.ts';

let t: TestDb;
before(async () => { t = await setupTestDb(); });
after(async () => { if (t) await teardownTestDb(t); });

test('the account inventory classifies every table in the schema', async () => {
  const tables = (await sql<{ table_name: string }>`
    select table_name from information_schema.tables
    where table_schema = 'lf' and table_type = 'BASE TABLE'
    order by table_name
  `.execute(t.systemDb)).rows.map(row => row.table_name);
  assert.ok(tables.length > 0);
  const listed = Object.keys(ACCOUNT_INVENTORY).sort();
  const missing = tables.filter(table => !listed.includes(table));
  const extra = listed.filter(table => !tables.includes(table));
  assert.deepEqual(missing, [], `tables missing from the account inventory: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `inventory entries for tables that do not exist: ${extra.join(', ')}`);
  for (const table of tables) {
    const entry = ACCOUNT_INVENTORY[table]!;
    assert.ok(entry.link.trim().length > 0, `${table} needs a link`);
    assert.ok(['delete', 'anonymise', 'keep'].includes(entry.delete), `${table} needs a deletion treatment`);
    assert.ok(['include', 'exclude'].includes(entry.export.mode), `${table} needs an export treatment`);
    if (entry.export.mode === 'exclude') assert.ok(entry.export.reason.trim().length >= 10, `${table} needs a reason for exclusion`);
  }
});

test('the inventory helpers default unknown tables to the safe side', () => {
  assert.equal(deletionTreatment('no_such_table'), 'keep');
  assert.equal(exportTreatment('no_such_table').mode, 'exclude');
  assert.equal(ACCOUNT_INVENTORY.llm_usage!.delete, 'anonymise');
  assert.equal(ACCOUNT_INVENTORY.instance_setting_change!.delete, 'anonymise');
  // Shared-workspace export scopes these tables to the exporting member.
  assert.deepEqual([...USER_OWNED_TABLES].sort(), [
    'api_token', 'consent_record', 'interest_job', 'login_identity', 'newsletter_connection',
    'preference_event', 'setup_token', 'source_credential', 'user_session',
  ]);
  // Both interest and proposal anonymise their user link in a shared workspace.
  assert.equal(ACCOUNT_INVENTORY.interest!.delete, 'anonymise');
  assert.equal(ACCOUNT_INVENTORY.interest_proposal!.delete, 'anonymise');
});
