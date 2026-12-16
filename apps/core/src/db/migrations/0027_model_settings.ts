import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * M10, model settings in the UI:
 * - `instance_setting`: instance-wide values (the two model endpoints, the embedding query template, the
 *   last embedding model seen, a notice). Only lf_system reads or writes it; API keys in it are encrypted.
 * - `app_user.is_admin`: the instance admin, who alone may change instance-wide settings.
 * - Vectors are only ever compared with vectors from the same embedding model. Stored topic centroids get
 *   the model that made them (`embedding_model`), and the shared theme cache records which query template
 *   made each query vector (`query_template`). Existing rows are tagged with the model that made the
 *   existing item embeddings, and with the Qwen3 instruction the code used until now.
 * - `embedding_job`: the on-demand "Re-embed recent items" job and its progress.
 * - A threshold reset caused by an embedding model change is recorded with no user.
 */
const LEGACY_TEMPLATE = 'Instruct: Given a news story or discussion theme, retrieve the most similar stories and themes\nQuery: {text}';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table instance_setting (
    key text primary key,
    value jsonb not null,
    updated_at timestamptz not null default now()
  )`.execute(db);
  await sql`revoke all on instance_setting from public, lf_app`.execute(db);
  await sql`grant select, insert, update, delete on instance_setting to lf_system`.execute(db);
  await sql`alter table instance_setting enable row level security`.execute(db);
  await sql`alter table instance_setting force row level security`.execute(db);

  await sql`alter table app_user add column is_admin boolean not null default false`.execute(db);
  // An existing install's admin is its first user who can sign in.
  await sql`update app_user set is_admin = true where id = (
    select u.id from app_user u join login_identity l on l.user_id = u.id
    where l.disabled_at is null order by l.created_at, u.created_at limit 1)`.execute(db);

  await sql`create table embedding_job (
    id uuid primary key default gen_random_uuid(),
    status text not null check (status in ('queued','running','done','failed')),
    model text not null,
    counts jsonb not null default '{}',
    message text not null default '',
    requested_by uuid references app_user(id),
    created_at timestamptz not null default now(),
    started_at timestamptz,
    finished_at timestamptz
  )`.execute(db);
  await sql`create unique index embedding_job_one_active on embedding_job ((true)) where status in ('queued','running')`.execute(db);
  await sql`revoke all on embedding_job from public, lf_app`.execute(db);
  await sql`grant select, insert, update on embedding_job to lf_system`.execute(db);
  await sql`alter table embedding_job enable row level security`.execute(db);
  await sql`alter table embedding_job force row level security`.execute(db);

  const legacy = (await sql<{ model: string }>`select model from enrichment where kind = 'embedding' and status = 'done'
    group by model order by count(*) desc, model limit 1`.execute(db)).rows[0]?.model ?? null;
  for (const table of ['preference_event', 'edition_topic']) {
    await sql`alter table ${sql.table(table)} add column embedding_model text`.execute(db);
  }
  if (legacy) {
    await sql`update preference_event set embedding_model = ${legacy} where topic_embedding is not null`.execute(db);
    await sql`update edition_topic set embedding_model = ${legacy}`.execute(db);
    await sql`update social_digest set digest = jsonb_set(digest, '{embeddingModel}', to_jsonb(${legacy}::text))
      where jsonb_typeof(digest->'topics') = 'array'`.execute(db);
  }

  await sql`alter table theme_embedding add column query_template text`.execute(db);
  await sql`update theme_embedding set query_template = ${LEGACY_TEMPLATE} where query_embedding is not null`.execute(db);

  // The per-workspace query cache is keyed by a JSON array; the template joins the key.
  const rows = (await sql<{ model: string }>`select distinct model from workspace_theme_embedding`.execute(db)).rows;
  for (const row of rows) {
    let key: unknown;
    try { key = JSON.parse(row.model); } catch { continue; }
    if (!Array.isArray(key) || key.length !== 3) continue;
    await sql`update workspace_theme_embedding set model = ${JSON.stringify([...key, LEGACY_TEMPLATE])}
      where model = ${row.model}`.execute(db);
  }

  await sql`alter table setting_change alter column user_id drop not null`.execute(db);
  await sql`alter table setting_change add column reason text`.execute(db);
}

export async function down(): Promise<void> { throw new Error('The model settings migration is forward-only'); }
