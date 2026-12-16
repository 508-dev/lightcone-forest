import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';
/**
 * M7: "Mute this topic", and topic feedback that survives a rebuild.
 *
 * - `mute_topic` is a new preference kind, shaped like topic votes: the topic's title and its centroid,
 *   on the workspace's own event. It only hides "Among people you follow" topics; it never ranks.
 * - `edition_topic` keeps, per workspace and day, the title and centroid of every topic an edition
 *   linked to. Topic links name these rows, which a rebuild of the day's digest never overwrites or
 *   deletes, so a vote or mute from an older build still resolves.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table preference_event drop constraint if exists preference_event_kind_check`.execute(db);
  await sql`alter table preference_event drop constraint if exists preference_event_check`.execute(db);
  await sql`alter table preference_event add constraint preference_event_kind_check
    check (kind in ('like_story','less_story','like_theme','less_theme','like_topic','less_topic','mute_topic'))`.execute(db);
  await sql`alter table preference_event add constraint preference_event_check check (
    (kind in ('like_story','less_story') and item_id is not null and theme_text is null and topic_embedding is null)
    or (kind in ('like_theme','less_theme') and theme_text is not null and item_id is null and topic_embedding is null)
    or (kind in ('like_topic','less_topic','mute_topic') and theme_text is not null and item_id is null and cardinality(topic_embedding) > 0))`.execute(db);

  // Written by the build (lf_system), read by the feedback handler (lf_app, own workspace only).
  await sql`create table edition_topic (
    id uuid primary key,
    workspace_id uuid not null references workspace(id) on delete cascade,
    day text not null check (day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
    title text not null check (length(title) between 1 and 500),
    centroid real[] not null check (cardinality(centroid) > 0),
    created_at timestamptz not null default now()
  )`.execute(db);
  await sql`create index edition_topic_workspace_day_idx on edition_topic (workspace_id, day)`.execute(db);
  await sql`revoke all on edition_topic from public,lf_app`.execute(db);
  await sql`grant select on edition_topic to lf_app`.execute(db);
  await sql`grant select,insert on edition_topic to lf_system`.execute(db);
  await sql`alter table edition_topic enable row level security`.execute(db);
  await sql`alter table edition_topic force row level security`.execute(db);
  await sql`create policy edition_topic_select on edition_topic for select
    using (workspace_id = lf.current_workspace_id())`.execute(db);
}
export async function down(): Promise<void> { throw new Error('The topic mutes migration is forward-only'); }
