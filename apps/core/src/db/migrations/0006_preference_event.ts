import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

const STATEMENTS: string[] = [
  // A reader's feedback on a story or a theme, recorded through the signed
  // feedback links in an edition. `undone_at` is a soft delete so an "Undo"
  // never destroys the audit trail; scoring ignores undone rows.
  `create table preference_event (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspace(id) on delete cascade,
    user_id uuid not null references app_user(id) on delete cascade,
    kind text not null check (kind in ('like_story', 'less_story', 'like_theme', 'less_theme')),
    item_id uuid references item(id) on delete cascade,
    theme_text text,
    edition_id uuid references edition(id) on delete set null,
    created_at timestamptz not null default now(),
    undone_at timestamptz,
    check (
      (kind in ('like_story', 'less_story') and item_id is not null and theme_text is null)
      or (kind in ('like_theme', 'less_theme') and theme_text is not null and item_id is null)
    )
  )`,
  `create index preference_event_workspace_idx on preference_event (workspace_id, kind) where undone_at is null`,

  // RLS: scoped to the workspace; inserts must name the current user too.
  `alter table preference_event enable row level security`,
  `alter table preference_event force row level security`,
  `create policy preference_event_select on preference_event for select
     using (workspace_id = lf.current_workspace_id())`,
  `create policy preference_event_insert on preference_event for insert
     with check (workspace_id = lf.current_workspace_id() and user_id = lf.current_user_id())`,
  `create policy preference_event_update on preference_event for update
     using (workspace_id = lf.current_workspace_id())`,
];

export async function up(db: Kysely<Database>): Promise<void> {
  for (const stmt of STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql.raw('drop table if exists preference_event cascade').execute(db);
}
