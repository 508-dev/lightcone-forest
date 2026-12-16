import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

const STATEMENTS: string[] = [
  // The only update the app makes to a preference event is Undo, which sets
  // `undone_at`. Limit lf_app to that column so an event's workspace, user,
  // kind or target can never be rewritten, and add an explicit WITH CHECK.
  `revoke update on preference_event from lf_app`,
  `grant update (undone_at) on preference_event to lf_app`,
  `drop policy preference_event_update on preference_event`,
  `create policy preference_event_update on preference_event for update
     using (workspace_id = lf.current_workspace_id() and user_id = lf.current_user_id())
     with check (workspace_id = lf.current_workspace_id() and user_id = lf.current_user_id())`,
];

export async function up(db: Kysely<Database>): Promise<void> {
  for (const stmt of STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql.raw('drop policy if exists preference_event_update on preference_event').execute(db);
  await sql
    .raw(
      `create policy preference_event_update on preference_event for update
         using (workspace_id = lf.current_workspace_id())`,
    )
    .execute(db);
  await sql.raw('grant update on preference_event to lf_app').execute(db);
}
