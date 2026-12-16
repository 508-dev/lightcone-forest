import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

const STATEMENTS: string[] = [
  // item_insert: only personal items, into the current workspace's own source.
  `drop policy if exists item_insert on item`,
  `create policy item_insert on item for insert with check (
    owner_workspace_id = lf.current_workspace_id()
    and exists (
      select 1 from source s
      where s.id = item.source_id
        and s.scope = 'personal'
        and s.owner_workspace_id = lf.current_workspace_id()
    )
  )`,

  // item_update: the same rule applied to both the old (USING) and the new
  // (WITH CHECK) row, so an update cannot move an item into a shared source or
  // into another workspace.
  `drop policy if exists item_update on item`,
  `create policy item_update on item for update
    using (owner_workspace_id = lf.current_workspace_id())
    with check (
      owner_workspace_id = lf.current_workspace_id()
      and exists (
        select 1 from source s
        where s.id = item.source_id
          and s.scope = 'personal'
          and s.owner_workspace_id = lf.current_workspace_id()
      )
    )`,

  // Column privileges: lf_app may only refresh engagement/updated_at; it can
  // never move an item to a different source or owner.
  `revoke update on item from lf_app`,
  `grant update (engagement, updated_at) on item to lf_app`,

  // Invariant trigger, applies to every role (lf_system included): an item's
  // owner must be consistent with its source's scope.
  `create function lf.item_owner_invariant() returns trigger language plpgsql as $$
  declare
    src_scope text;
    src_owner uuid;
  begin
    select s.scope, s.owner_workspace_id into src_scope, src_owner
    from source s where s.id = new.source_id;
    if not found then
      return new;
    end if;
    if src_scope = 'shared' and new.owner_workspace_id is not null then
      raise exception 'item in shared source must have null owner_workspace_id';
    end if;
    if src_scope = 'personal' and new.owner_workspace_id is distinct from src_owner then
      raise exception 'item in personal source must be owned by the source owner workspace';
    end if;
    return new;
  end;
  $$`,
  `create trigger item_owner_invariant before insert or update on item
     for each row execute function lf.item_owner_invariant()`,

  // membership.role: owner | member.
  `alter table membership add constraint membership_role_check
     check (role in ('owner', 'member'))`,

  // api_token.source_id: deleting a source deletes its service tokens, so a
  // service token can never silently become a personal token.
  `alter table api_token drop constraint if exists api_token_source_id_fkey`,
  `alter table api_token add constraint api_token_source_id_fkey
     foreign key (source_id) references source(id) on delete cascade`,

  // Shared sources (and their config) are readable by every authenticated
  // user; never store secrets there.
  `comment on table source is 'A feed source. Never store secrets (API keys, credentials) in config for shared sources: shared sources and their config are readable by every authenticated user (source_select RLS).'`,
];

export async function up(db: Kysely<Database>): Promise<void> {
  for (const stmt of STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql.raw('drop trigger if exists item_owner_invariant on item').execute(db);
  await sql.raw('drop function if exists lf.item_owner_invariant()').execute(db);
  await sql.raw('alter table membership drop constraint if exists membership_role_check').execute(db);
}
