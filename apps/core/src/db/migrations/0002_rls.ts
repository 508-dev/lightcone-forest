import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

const TABLE_NAMES = [
  'workspace',
  'app_user',
  'membership',
  'source',
  'subscription',
  'item',
  'listing',
  'listing_entry',
  'enrichment',
  'edition',
  'api_token',
  'llm_usage',
];

const ITEM_VISIBILITY = `(
  i.owner_workspace_id = lf.current_workspace_id()
  or exists (
    select 1 from source s
    join subscription sub on sub.source_id = s.id
      and sub.workspace_id = lf.current_workspace_id()
    where s.id = i.source_id and s.scope = 'shared'
  )
)`;

const STATEMENTS: string[] = [
  // Helper functions (SECURITY INVOKER by default): read the caller's
  // transaction-local settings. Used by the row-level security policies.
  `create function lf.current_workspace_id() returns uuid
   language sql stable as $$
     select current_setting('app.workspace_id', true)::uuid
   $$`,
  `create function lf.current_user_id() returns uuid
   language sql stable as $$
     select current_setting('app.user_id', true)::uuid
   $$`,

  // Enable and FORCE RLS on every table that holds items or workspace data.
  ...TABLE_NAMES.map((t) => `alter table ${t} enable row level security`),
  ...TABLE_NAMES.map((t) => `alter table ${t} force row level security`),

  // workspace: read your own workspace.
  `create policy workspace_select on workspace for select
     using (id = lf.current_workspace_id())`,

  // app_user: members of the same workspace are visible to each other.
  `create policy app_user_select on app_user for select
     using (workspace_id = lf.current_workspace_id())`,

  // membership: visible within the workspace.
  `create policy membership_select on membership for select
     using (workspace_id = lf.current_workspace_id())`,

  // source: shared sources are readable by everyone; personal sources only by
  // their owner. Personal sources can only be created for the current workspace.
  `create policy source_select on source for select
     using (scope = 'shared' or owner_workspace_id = lf.current_workspace_id())`,
  `create policy source_insert on source for insert
     with check (scope = 'personal' and owner_workspace_id = lf.current_workspace_id())`,

  // subscription: scoped to the workspace.
  `create policy subscription_select on subscription for select
     using (workspace_id = lf.current_workspace_id())`,
  `create policy subscription_insert on subscription for insert
     with check (workspace_id = lf.current_workspace_id())`,
  `create policy subscription_delete on subscription for delete
     using (workspace_id = lf.current_workspace_id())`,

  // item: the visibility rule — read if the source is shared and subscribed,
  // or the item belongs to the workspace. Personal inserts/updates only.
  `create policy item_select on item for select
     using (
       owner_workspace_id = lf.current_workspace_id()
       or exists (
         select 1 from source s
         join subscription sub on sub.source_id = s.id
           and sub.workspace_id = lf.current_workspace_id()
         where s.id = item.source_id and s.scope = 'shared'
       )
     )`,
  `create policy item_insert on item for insert
     with check (owner_workspace_id = lf.current_workspace_id())`,
  `create policy item_update on item for update
     using (owner_workspace_id = lf.current_workspace_id())`,

  // enrichment: visible exactly when its item is.
  `create policy enrichment_select on enrichment for select
     using (
       exists (
         select 1 from item i
         where i.id = enrichment.item_id and ${ITEM_VISIBILITY}
       )
     )`,

  // listing: shared catalogue (keys like "hn:front:<day>").
  `create policy listing_select on listing for select using (true)`,

  // listing_entry: visible exactly when its item is.
  `create policy listing_entry_select on listing_entry for select
     using (
       exists (
         select 1 from item i
         where i.id = listing_entry.item_id and ${ITEM_VISIBILITY}
       )
     )`,

  // edition: workspace-scoped.
  `create policy edition_select on edition for select
     using (workspace_id = lf.current_workspace_id())`,
  `create policy edition_insert on edition for insert
     with check (workspace_id = lf.current_workspace_id())`,

  // api_token: a user can see and revoke their own tokens.
  `create policy api_token_select on api_token for select
     using (user_id = lf.current_user_id())`,
  `create policy api_token_update on api_token for update
     using (user_id = lf.current_user_id())`,
  `create policy api_token_delete on api_token for delete
     using (user_id = lf.current_user_id())`,

  // llm_usage: shared rows (workspace_id null) are visible to everyone;
  // otherwise workspace-scoped.
  `create policy llm_usage_select on llm_usage for select
     using (workspace_id is null or workspace_id = lf.current_workspace_id())`,

  // Privileges: lf_app and lf_system can issue DML, restricted by the policies
  // above (lf_system bypasses them via BYPASSRLS).
  `grant select, insert, update, delete on all tables in schema lf to lf_app, lf_system`,
  `grant execute on function lf.current_workspace_id() to lf_app, lf_system`,
  `grant execute on function lf.current_user_id() to lf_app, lf_system`,
  `alter default privileges in schema lf grant select, insert, update, delete on tables to lf_app, lf_system`,
  `alter default privileges in schema lf grant execute on functions to lf_app, lf_system`,
];

export async function up(db: Kysely<Database>): Promise<void> {
  for (const stmt of STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql.raw('drop function if exists lf.current_workspace_id() cascade').execute(db);
  await sql.raw('drop function if exists lf.current_user_id() cascade').execute(db);
}
