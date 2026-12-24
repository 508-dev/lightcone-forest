import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Consent records (#32 follow-up).
 *
 * One row per accepted document version: which account, which document (`terms` or `privacy`),
 * the version the operator had published, and when it was accepted. Nothing else is stored: no IP
 * address, no user agent, no document text. The row belongs to the account and cascades away when
 * the account is deleted. Only `lf_system` reads or writes the table; account export and the
 * operator console reach it through that boundary, and the reader UI only checks and inserts
 * through the same trusted server actions.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table consent_record (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app_user(id) on delete cascade,
    document text not null check (document in ('terms','privacy')),
    version text not null check (length(version) between 1 and 100),
    accepted_at timestamptz not null default now(),
    unique (user_id, document, version)
  )`.execute(db);
  await sql`create index consent_record_user_idx on consent_record (user_id, accepted_at desc)`.execute(db);
  await sql`revoke all on consent_record from public, lf_app`.execute(db);
  await sql`grant select, insert, update, delete on consent_record to lf_system`.execute(db);
  await sql`alter table consent_record enable row level security`.execute(db);
  await sql`alter table consent_record force row level security`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The consent migration is forward-only');
}
