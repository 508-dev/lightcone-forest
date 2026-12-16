import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

const STATEMENTS: string[] = [
  // A reader's section name for a subscribed source, kept from the OPML folder.
  `alter table subscription add column folder text`,
  // Unsubscribing sets ended_at and keeps the row (soft unsubscribe).
  `alter table subscription add column ended_at timestamptz`,
  `alter table subscription add column folder_order integer not null default 0`,
  `create policy subscription_update on subscription for update
    using (workspace_id = lf.current_workspace_id())
    with check (workspace_id = lf.current_workspace_id())`,
  `alter policy item_select on item using (
    owner_workspace_id = lf.current_workspace_id()
    or exists (
      select 1 from source s join subscription sub on sub.source_id = s.id
      where s.id = item.source_id and s.scope = 'shared'
        and sub.workspace_id = lf.current_workspace_id() and sub.ended_at is null
    )
  )`,
];

export async function up(db: Kysely<Database>): Promise<void> {
  for (const stmt of STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  throw new Error('Subscription history migration is forward-only');
}
