import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { setupTestDb, teardownTestDb } from './helpers.ts';
import { createKysely, createPool } from '../src/db/pool.ts';
import { up } from '../src/db/migrations/0030_usage_cost.ts';

test('usage migration clears old costs under forced row security', async () => {
  const t = await setupTestDb();
  const pool = createPool(t.config, t.config.owner);
  const owner = createKysely(pool);
  const rollback = new Error('rollback');
  try {
    await assert.rejects(owner.transaction().execute(async trx => {
      // Recreate the old schema inside a rolled-back scratch transaction.
      await sql`drop table instance_setting_change`.execute(trx);
      await sql`alter table llm_usage no force row level security`.execute(trx);
      await sql`insert into llm_usage(feature,model,input_tokens,output_tokens,cost_usd) values ('legacy','old',1,0,0)`.execute(trx);
      await sql`alter table llm_usage alter column cost_usd set not null, alter column cost_usd set default 0`.execute(trx);
      await sql`alter table llm_usage force row level security`.execute(trx);
      await up(trx);
      const forced = await sql<{relforcerowsecurity:boolean}>`select relforcerowsecurity from pg_class where oid='lf.llm_usage'::regclass`.execute(trx);
      assert.equal(forced.rows[0]!.relforcerowsecurity, true);
      await sql`alter table llm_usage no force row level security`.execute(trx);
      const rows = await sql<{cost_usd:string|null}>`select cost_usd from llm_usage where feature='legacy'`.execute(trx);
      assert.equal(rows.rows[0]!.cost_usd, null);
      const column = await sql<{is_nullable:string;column_default:string|null}>`select is_nullable,column_default from information_schema.columns
        where table_schema='lf' and table_name='llm_usage' and column_name='cost_usd'`.execute(trx);
      assert.deepEqual(column.rows[0], { is_nullable: 'YES', column_default: null });
      throw rollback;
    }), error => error === rollback);
  } finally { await pool.end(); await teardownTestDb(t); }
});
