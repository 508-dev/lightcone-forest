import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * The public demo edition (#33).
 *
 * A workspace is the demo when `workspace.is_demo` is true; there is at most one per instance.
 * The demo is shown by setting `demo.workspace_id` under Settings → Instance and subscribing it
 * to shared sources only. Data-layer triggers refuse what a real account may have and the demo
 * never should: a personal source, a personal item, a social account, a mailbox connection, a
 * forwarding address, a device token or a subscription to anything but a shared source. Triggers
 * run for every role, including lf_system, so a UI shortcut or a script cannot bypass them.
 */
const DEMO_MESSAGE = 'demo workspace';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table workspace add column is_demo boolean not null default false`.execute(db);
  await sql`create unique index workspace_one_demo_idx on workspace ((true)) where is_demo`.execute(db);

  await sql`create function lf.demo_refuse_personal_source() returns trigger language plpgsql as $$
  begin
    if new.scope = 'personal' and exists(select 1 from workspace w where w.id = new.owner_workspace_id and w.is_demo) then
      raise exception 'demo workspace allows shared sources only' using errcode = 'check_violation';
    end if;
    return new;
  end;
  $$`.execute(db);
  await sql`create trigger demo_refuse_personal_source before insert or update on source
    for each row execute function lf.demo_refuse_personal_source()`.execute(db);

  await sql`create function lf.demo_refuse_personal_subscription() returns trigger language plpgsql as $$
  declare source_scope text;
  begin
    if exists(select 1 from workspace w where w.id = new.workspace_id and w.is_demo) then
      select s.scope into source_scope from source s where s.id = new.source_id;
      if source_scope is distinct from 'shared' then
        raise exception 'demo workspace allows shared sources only' using errcode = 'check_violation';
      end if;
    end if;
    return new;
  end;
  $$`.execute(db);
  await sql`create trigger demo_refuse_personal_subscription before insert or update on subscription
    for each row execute function lf.demo_refuse_personal_subscription()`.execute(db);

  await sql`create function lf.demo_refuse_personal_item() returns trigger language plpgsql as $$
  begin
    if new.owner_workspace_id is not null
      and exists(select 1 from workspace w where w.id = new.owner_workspace_id and w.is_demo) then
      raise exception 'demo workspace holds no personal items' using errcode = 'check_violation';
    end if;
    return new;
  end;
  $$`.execute(db);
  await sql`create trigger demo_refuse_personal_item before insert or update on item
    for each row execute function lf.demo_refuse_personal_item()`.execute(db);

  const workspaceTables: Array<[table: string, message: string]> = [
    ['source_credential', 'demo workspace cannot connect a social account'],
    ['social_feed', 'demo workspace cannot connect a social account'],
    ['newsletter_connection', 'demo workspace cannot connect a mailbox'],
    ['forwarding_address', 'demo workspace cannot have a forwarding address'],
    ['api_token', 'demo workspace cannot have devices or tokens'],
  ];
  for (const [table, message] of workspaceTables) {
    await sql.raw(`create function lf.demo_refuse_${table}() returns trigger language plpgsql as $$
  begin
    if exists(select 1 from workspace w where w.id = new.workspace_id and w.is_demo) then
      raise exception '${message}' using errcode = 'check_violation';
    end if;
    return new;
  end;
  $$`).execute(db);
    await sql.raw(`create trigger demo_refuse_${table} before insert or update on ${table}
      for each row execute function lf.demo_refuse_${table}()`).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  for (const table of ['source', 'subscription', 'item', 'source_credential', 'social_feed', 'newsletter_connection', 'forwarding_address', 'api_token']) {
    const name = table === 'source' ? 'personal_source' : table === 'subscription' ? 'personal_subscription' : table === 'item' ? 'personal_item' : table;
    await sql.raw(`drop trigger if exists demo_refuse_${name} on ${table}`).execute(db);
    await sql.raw(`drop function if exists lf.demo_refuse_${name}()`).execute(db);
  }
  await sql`drop index if exists workspace_one_demo_idx`.execute(db);
  await sql`alter table workspace drop column if exists is_demo`.execute(db);
}
