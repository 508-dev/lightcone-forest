import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
export async function up(db: Kysely<Database>): Promise<void> {
  // Ownership/source/first-capture columns remain immutable to lf_app; RLS
  // still confines these snapshot updates to the current personal workspace.
  await sql`grant update (title, content_text, raw, actor, provenance) on item to lf_app`.execute(db);
}
export async function down(db: Kysely<Database>): Promise<void> {
  await sql`revoke update (title, content_text, raw, actor, provenance) on item from lf_app`.execute(db);
}
