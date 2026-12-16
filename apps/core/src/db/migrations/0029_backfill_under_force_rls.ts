import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

/**
 * 0027's data backfills changed nothing on existing installs. Migrations run as the owner, which has no
 * BYPASSRLS, and these tables FORCE row-level security, so every select saw no rows and every update
 * matched none. The install was left with no instance admin, and with topic votes, mutes, stored topics,
 * digests and query caches that name no embedding model (so they were ignored rather than compared).
 *
 * This repeats those backfills with the force lifted inside this migration's transaction, as 0020 does.
 * Each step only fills what is still missing, so it is a no-op on fresh installs and on a second run.
 */
const LEGACY_TEMPLATE = 'Instruct: Given a news story or discussion theme, retrieve the most similar stories and themes\nQuery: {text}';
const TABLES = ['app_user', 'login_identity', 'enrichment', 'preference_event', 'edition_topic', 'social_digest',
  'theme_embedding', 'workspace_theme_embedding'] as const;

export async function up(db: Kysely<Database>): Promise<void> {
  for (const table of TABLES) await sql`alter table ${sql.table(table)} no force row level security`.execute(db);

  // An existing install's admin is its first user who can sign in, unless it has one already.
  await sql`update app_user set is_admin = true where not exists (select 1 from app_user where is_admin) and id = (
    select u.id from app_user u join login_identity l on l.user_id = u.id
    where l.disabled_at is null order by l.created_at, u.created_at limit 1)`.execute(db);

  // Stored centroids were made by the install's embedding model before M10: the one most stories used.
  const legacy = (await sql<{ model: string }>`select model from enrichment where kind = 'embedding' and status = 'done'
    group by model order by count(*) desc, model limit 1`.execute(db)).rows[0]?.model ?? null;
  if (legacy) {
    await sql`update preference_event set embedding_model = ${legacy}
      where topic_embedding is not null and embedding_model is null`.execute(db);
    await sql`update edition_topic set embedding_model = ${legacy} where embedding_model is null`.execute(db);
    await sql`update social_digest set digest = jsonb_set(digest, '{embeddingModel}', to_jsonb(${legacy}::text))
      where jsonb_typeof(digest->'topics') = 'array' and digest->'embeddingModel' is null`.execute(db);
  }

  await sql`update theme_embedding set query_template = ${LEGACY_TEMPLATE}
    where query_embedding is not null and query_template is null`.execute(db);
  // The per-workspace query cache key gains the template; keys that already have it are left alone.
  const rows = (await sql<{ model: string }>`select distinct model from workspace_theme_embedding`.execute(db)).rows;
  for (const row of rows) {
    let key: unknown;
    try { key = JSON.parse(row.model); } catch { continue; }
    if (!Array.isArray(key) || key.length !== 3) continue;
    // A core that already ran after 0027 may have cached the same text under the new key; keep that row.
    const next = JSON.stringify([...key, LEGACY_TEMPLATE]);
    await sql`update workspace_theme_embedding w set model = ${next} where w.model = ${row.model}
      and not exists (select 1 from workspace_theme_embedding n
        where n.workspace_id = w.workspace_id and n.theme_norm = w.theme_norm and n.model = ${next})`.execute(db);
  }

  for (const table of TABLES) await sql`alter table ${sql.table(table)} force row level security`.execute(db);
}

export async function down(): Promise<void> { throw new Error('The backfill repair is forward-only'); }
