import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

const STATEMENTS: string[] = [
  // A second embedding per theme, computed with the query-side instruction
  // prefix (Qwen3-Embedding expects `Instruct: <task>\nQuery: <text>` on the
  // query side). The document embedding (`embedding`) is used when a theme is a
  // candidate; the query embedding (`query_embedding`) is used when a theme is a
  // preference (a liked/less theme the reader expressed feedback on).
  `alter table theme_embedding add column query_embedding real[]`,
];

export async function up(db: Kysely<Database>): Promise<void> {
  for (const stmt of STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql.raw('alter table theme_embedding drop column if exists query_embedding').execute(db);
}
