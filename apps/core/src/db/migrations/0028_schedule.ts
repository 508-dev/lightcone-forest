import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * M10, the daily edition on a schedule. One row per workspace that has ever had a schedule; off by
 * default. `last_day` is the local date of the last slot the scheduler handled (queued, skipped or
 * missed), so each local day runs at most once, whatever the clocks do. Only lf_system reads or writes it.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table edition_schedule (
    workspace_id uuid primary key references workspace(id),
    enabled boolean not null default false,
    local_time text not null default '06:00' check (local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
    last_day text check (last_day ~ '^\\d{4}-\\d{2}-\\d{2}$'),
    last_outcome text check (last_outcome in ('queued','missed','already-running','no-account')),
    last_message text,
    last_run_id uuid references pipeline_run(id),
    last_at timestamptz,
    updated_by uuid references app_user(id),
    updated_at timestamptz not null default now()
  )`.execute(db);
  await sql`revoke all on edition_schedule from public, lf_app`.execute(db);
  await sql`grant select, insert, update on edition_schedule to lf_system`.execute(db);
  await sql`alter table edition_schedule enable row level security`.execute(db);
  await sql`alter table edition_schedule force row level security`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`drop table edition_schedule`.execute(db);
}
