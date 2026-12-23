import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * Newsletter forwarding addresses (#23).
 *
 * `forwarding_address` holds a workspace's one private address: a random local part on the instance's
 * inbound domain (the domain itself is a setting, never stored). Rotating deletes the row and makes a
 * new one, so the old address stops at once; turning it off deletes the row. The local part is the
 * only thing that finds the workspace, so it is random and the table maps it to no one else.
 *
 * `forwarding_message` keeps the last few messages received at the address for 7 days: the sender, the
 * subject, the time and, for a message that looks like a forwarding confirmation, its text, so the
 * reader can find the code. It holds no other message content. It goes with the address (rotation,
 * turning it off) and with the workspace.
 *
 * Both tables force row level security. A workspace can read its own rows as lf_app; lf_system manages
 * them (the UI authorises the reader first). lf_app may also INSERT a message row, only for its own
 * workspace and only for that workspace's own address: a delivery records the message in the very
 * transaction that re-checks the address and ingests the item, so a failure anywhere aborts all three
 * (nothing else, no update and no delete, is granted). The orchestrator renumbers this migration at
 * merge (#19 takes 0040).
 */
export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table forwarding_address (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null unique references workspace(id) on delete cascade,
    user_id uuid references app_user(id) on delete set null,
    source_id uuid not null references source(id) on delete cascade,
    local_part text not null unique check (local_part ~ '^[2-9a-hjkmnp-z]{16,64}$'),
    created_at timestamptz not null default now()
  )`.execute(db);
  await sql`create table forwarding_message (
    id uuid primary key default gen_random_uuid(),
    address_id uuid not null references forwarding_address(id) on delete cascade,
    workspace_id uuid not null references workspace(id) on delete cascade,
    message_key text not null check (length(message_key) between 1 and 128),
    sender text not null check (length(sender) <= 320),
    subject text not null check (length(subject) <= 500),
    confirmation_text text check (confirmation_text is null or length(confirmation_text) <= 4000),
    received_at timestamptz not null default now(),
    unique (address_id, message_key)
  )`.execute(db);
  await sql`create index forwarding_message_address_idx on forwarding_message (address_id, received_at desc)`.execute(db);
  await sql`create index forwarding_message_received_idx on forwarding_message (received_at)`.execute(db);
  await sql`create index forwarding_message_workspace_idx on forwarding_message (workspace_id)`.execute(db);
  await sql`create index forwarding_address_source_idx on forwarding_address (source_id)`.execute(db);
  for (const table of ['forwarding_address', 'forwarding_message']) {
    await sql.raw(`revoke all on ${table} from public, lf_app`).execute(db);
    await sql.raw(`grant select on ${table} to lf_app`).execute(db);
    await sql.raw(`grant select, insert, update, delete on ${table} to lf_system`).execute(db);
    await sql.raw(`alter table ${table} enable row level security`).execute(db);
    await sql.raw(`alter table ${table} force row level security`).execute(db);
    await sql.raw(`create policy ${table}_select on ${table} for select to lf_app
      using (workspace_id = lf.current_workspace_id())`).execute(db);
  }
  await sql`grant insert on forwarding_message to lf_app`.execute(db);
  await sql`create policy forwarding_message_insert on forwarding_message for insert to lf_app
    with check (workspace_id = lf.current_workspace_id()
      and exists (select 1 from forwarding_address a where a.id = address_id and a.workspace_id = forwarding_message.workspace_id))`.execute(db);
}

export async function down(): Promise<void> {
  throw new Error('The forwarding migration is forward-only');
}
