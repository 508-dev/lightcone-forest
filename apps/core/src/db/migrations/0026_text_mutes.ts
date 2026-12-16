import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
export async function up(db:Kysely<Database>):Promise<void>{
  await sql`create table text_mute(
    id uuid primary key default gen_random_uuid(),workspace_id uuid not null references workspace(id),
    text text not null check(length(text) between 1 and 500),created_at timestamptz not null default now(),retired_at timestamptz
  )`.execute(db);
  await sql`create index text_mute_active_idx on text_mute(workspace_id) where retired_at is null`.execute(db);
  await sql`revoke all on text_mute from public,lf_app`.execute(db);
  await sql`grant select on text_mute to lf_app`.execute(db);
  await sql`grant update(retired_at) on text_mute to lf_app`.execute(db);
  await sql`grant select,insert,update on text_mute to lf_system`.execute(db);
  await sql`alter table text_mute enable row level security`.execute(db);
  await sql`alter table text_mute force row level security`.execute(db);
  await sql`create policy own_select on text_mute for select to lf_app using(workspace_id=lf.current_workspace_id())`.execute(db);
  await sql`create policy own_update on text_mute for update to lf_app using(workspace_id=lf.current_workspace_id()) with check(workspace_id=lf.current_workspace_id())`.execute(db);
}
export async function down():Promise<void>{throw new Error('The text mutes migration is forward-only');}
