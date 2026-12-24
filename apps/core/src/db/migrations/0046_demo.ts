import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * The public demo edition (#33).
 *
 * A workspace is the demo when `workspace.is_demo` is true; there is at most one per instance.
 * The demo is shown by setting `demo.workspace_id` under Settings → Instance and subscribing it
 * to shared sources only. Data-layer triggers refuse what a real account may have and the demo
 * never should: a personal source, a personal item, a social account, a mailbox connection, a
 * forwarding address, a device token, a subscription to anything but a shared source, any reader
 * content (feedback, interests, mutes) and any sign-in or extra member. Triggers run for every
 * role, including lf_system, so a UI shortcut or a script cannot bypass them.
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table workspace add column is_demo boolean not null default false`.execute(db);
  await sql`create unique index workspace_one_demo_idx on workspace ((true)) where is_demo`.execute(db);

  // The marker is set once at creation; changing it on an existing workspace is refused.
  await sql`create function lf.demo_keep_workspace_marker() returns trigger language plpgsql as $$
  begin
    if new.is_demo is distinct from old.is_demo then
      raise exception 'workspace.is_demo cannot be changed' using errcode = 'check_violation';
    end if;
    return new;
  end;
  $$`.execute(db);
  await sql`create trigger demo_keep_workspace_marker before update on workspace
    for each row execute function lf.demo_keep_workspace_marker()`.execute(db);

  // Shared-source and personal-data rules.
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

  // The demo has only its non-login owner: one app_user (handle demo), its owner membership,
  // and no login_identity, session or setup token at all.
  await sql`create function lf.demo_refuse_demo_app_user() returns trigger language plpgsql as $$
  begin
    if exists(select 1 from workspace w where w.id = new.workspace_id and w.is_demo) then
      if new.handle is distinct from 'demo'
        or exists(select 1 from login_identity l where l.user_id = new.id) then
        raise exception 'demo workspace has only its demo owner' using errcode = 'check_violation';
      end if;
    end if;
    return new;
  end;
  $$`.execute(db);
  await sql`create trigger demo_refuse_demo_app_user before insert or update on app_user
    for each row execute function lf.demo_refuse_demo_app_user()`.execute(db);

  await sql`create function lf.demo_refuse_demo_membership() returns trigger language plpgsql as $$
  begin
    if exists(select 1 from workspace w where w.id = new.workspace_id and w.is_demo) then
      if new.role is distinct from 'owner'
        or not exists(select 1 from app_user u where u.id = new.user_id and u.workspace_id = new.workspace_id and u.handle = 'demo') then
        raise exception 'demo workspace has only its demo owner' using errcode = 'check_violation';
      end if;
    end if;
    return new;
  end;
  $$`.execute(db);
  await sql`create trigger demo_refuse_demo_membership before insert or update on membership
    for each row execute function lf.demo_refuse_demo_membership()`.execute(db);

  await sql`create function lf.demo_refuse_login_identity() returns trigger language plpgsql as $$
  begin
    if exists(select 1 from app_user u join workspace w on w.id = u.workspace_id
      where u.id = new.user_id and w.is_demo) then
      raise exception 'demo workspace has no sign-in' using errcode = 'check_violation';
    end if;
    return new;
  end;
  $$`.execute(db);
  await sql`create trigger demo_refuse_login_identity before insert or update on login_identity
    for each row execute function lf.demo_refuse_login_identity()`.execute(db);

  await sql`create function lf.demo_refuse_demo_user_session() returns trigger language plpgsql as $$
  begin
    if exists(select 1 from app_user u join workspace w on w.id = u.workspace_id
        where u.id = new.user_id and w.is_demo)
      or exists(select 1 from workspace w where w.id = new.workspace_id and w.is_demo) then
      raise exception 'demo workspace has no sign-in' using errcode = 'check_violation';
    end if;
    return new;
  end;
  $$`.execute(db);
  await sql`create trigger demo_refuse_demo_user_session before insert or update on user_session
    for each row execute function lf.demo_refuse_demo_user_session()`.execute(db);

  await sql`create function lf.demo_refuse_demo_setup_token() returns trigger language plpgsql as $$
  begin
    if new.user_id is not null and exists(select 1 from app_user u join workspace w on w.id = u.workspace_id
      where u.id = new.user_id and w.is_demo) then
      raise exception 'demo workspace has no sign-in' using errcode = 'check_violation';
    end if;
    return new;
  end;
  $$`.execute(db);
  await sql`create trigger demo_refuse_demo_setup_token before insert or update on setup_token
    for each row execute function lf.demo_refuse_demo_setup_token()`.execute(db);

  const workspaceTables: Array<[table: string, message: string]> = [
    ['source_credential', 'demo workspace cannot connect a social account'],
    ['social_feed', 'demo workspace cannot connect a social account'],
    ['newsletter_connection', 'demo workspace cannot connect a mailbox'],
    ['forwarding_address', 'demo workspace cannot have a forwarding address'],
    ['api_token', 'demo workspace cannot have devices or tokens'],
    ['preference_event', 'demo workspace holds no reader feedback or taste'],
    ['interest', 'demo workspace holds no reader interests'],
    ['interest_proposal', 'demo workspace holds no reader interests'],
    ['interest_job', 'demo workspace holds no reader interests'],
    ['text_mute', 'demo workspace holds no reader mutes'],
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
  await sql`drop trigger if exists demo_keep_workspace_marker on workspace`.execute(db);
  await sql`drop function if exists lf.demo_keep_workspace_marker()`.execute(db);
  for (const [table, name] of [
    ['source', 'personal_source'],
    ['subscription', 'personal_subscription'],
    ['item', 'personal_item'],
    ['app_user', 'demo_app_user'],
    ['membership', 'demo_membership'],
    ['login_identity', 'login_identity'],
    ['user_session', 'demo_user_session'],
    ['setup_token', 'demo_setup_token'],
    ['source_credential', 'source_credential'],
    ['social_feed', 'social_feed'],
    ['newsletter_connection', 'newsletter_connection'],
    ['forwarding_address', 'forwarding_address'],
    ['api_token', 'api_token'],
    ['preference_event', 'preference_event'],
    ['interest', 'interest'],
    ['interest_proposal', 'interest_proposal'],
    ['interest_job', 'interest_job'],
    ['text_mute', 'text_mute'],
  ] as Array<[table: string, name: string]>) {
    await sql.raw(`drop trigger if exists demo_refuse_${name} on ${table}`).execute(db);
    await sql.raw(`drop function if exists lf.demo_refuse_${name}()`).execute(db);
  }
  await sql`drop index if exists workspace_one_demo_idx`.execute(db);
  await sql`alter table workspace drop column if exists is_demo`.execute(db);
}
