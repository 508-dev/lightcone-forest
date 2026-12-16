import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
/**
 * v6: one social-signals digest per workspace and edition day, written by the `signals` pipeline step
 * (lf_system) and read by the build, the preview and the admin UI (lf_app, own workspace only).
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table social_digest (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id),
    day text not null check (day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
    status text not null check (status in ('done','skipped','failed')),
    digest jsonb not null default '{}',
    model_usage jsonb not null default '{}',
    message text not null default '',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (workspace_id, day)
  )`.execute(db);
  await sql`revoke all on social_digest from public,lf_app`.execute(db);
  await sql`grant select on social_digest to lf_app`.execute(db);
  await sql`grant select,insert,update on social_digest to lf_system`.execute(db);
  await sql`alter table social_digest enable row level security`.execute(db);
  await sql`alter table social_digest force row level security`.execute(db);
  await sql`create policy social_digest_select on social_digest for select to lf_app
    using (workspace_id=lf.current_workspace_id())`.execute(db);
  // Topic feedback: theme-style preferences carrying the topic's centroid. The vector is personal, so it
  // lives on the workspace's own event, never in the shared theme_embedding cache.
  await sql`alter table preference_event add column topic_embedding real[]`.execute(db);
  await sql`alter table preference_event drop constraint if exists preference_event_kind_check`.execute(db);
  await sql`alter table preference_event drop constraint if exists preference_event_check`.execute(db);
  await sql`alter table preference_event add constraint preference_event_kind_check
    check (kind in ('like_story','less_story','like_theme','less_theme','like_topic','less_topic'))`.execute(db);
  await sql`alter table preference_event add constraint preference_event_check check (
    (kind in ('like_story','less_story') and item_id is not null and theme_text is null and topic_embedding is null)
    or (kind in ('like_theme','less_theme') and theme_text is not null and item_id is null and topic_embedding is null)
    or (kind in ('like_topic','less_topic') and theme_text is not null and item_id is null and cardinality(topic_embedding) > 0))`.execute(db);
}
export async function down(): Promise<void> { throw new Error('Social digest migration is forward-only'); }
