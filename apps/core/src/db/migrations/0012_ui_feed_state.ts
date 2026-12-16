import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table source add column ui_last_fetch_at timestamptz`.execute(db);
  await sql`alter table user_session add column draft jsonb`.execute(db);
}
export async function down(): Promise<void> { throw new Error('UI feed state migration is forward-only'); }
