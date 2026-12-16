import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

const STATEMENTS: string[] = [
  // A listing is bound to exactly one source; keys are unique per source.
  `alter table listing add column source_id uuid not null references source(id) on delete cascade`,
  `alter table listing drop constraint if exists listing_key_key`,
  `alter table listing add constraint listing_source_key_uq unique (source_id, key)`,

  // A listing is visible when its source is visible.
  `drop policy if exists listing_select on listing`,
  `create policy listing_select on listing for select using (
    exists (
      select 1 from source s
      where s.id = listing.source_id
        and (s.scope = 'shared' or s.owner_workspace_id = lf.current_workspace_id())
    )
  )`,

  // Every listing_entry's item must belong to the listing's source, enforced
  // in the database (not only in code).
  `create function lf.listing_entry_source_invariant() returns trigger language plpgsql as $$
  declare
    listing_src uuid;
    item_src uuid;
  begin
    select source_id into listing_src from listing l where l.id = new.listing_id;
    select source_id into item_src from item i where i.id = new.item_id;
    if listing_src is distinct from item_src then
      raise exception 'listing_entry item must belong to the listing source';
    end if;
    return new;
  end;
  $$`,
  `create trigger listing_entry_source_invariant before insert or update on listing_entry
     for each row execute function lf.listing_entry_source_invariant()`,
];

export async function up(db: Kysely<Database>): Promise<void> {
  for (const stmt of STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql.raw('drop trigger if exists listing_entry_source_invariant on listing_entry').execute(db);
  await sql.raw('drop function if exists lf.listing_entry_source_invariant()').execute(db);
}
