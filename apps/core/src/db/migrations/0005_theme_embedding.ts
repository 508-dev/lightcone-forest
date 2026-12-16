import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.ts';

const STATEMENTS: string[] = [
  // One embedding per unique theme string, cached by normalized text. Themes are
  // shared across stories and workspaces (they come from shared HN discussions),
  // so a dedicated table with a `real[]` vector column is used instead of the
  // enrichment table (whose uniqueness is keyed by item).
  `create table theme_embedding (
    id uuid primary key default gen_random_uuid(),
    theme_text text not null,
    theme_norm text not null unique,
    model text not null,
    input_hash text not null,
    embedding real[] not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`,
  `create index theme_embedding_norm_idx on theme_embedding (theme_norm)`,

  // RLS: shared data, readable by every authenticated user; only lf_system
  // (BYPASSRLS) writes it.
  `alter table theme_embedding enable row level security`,
  `alter table theme_embedding force row level security`,
  `create policy theme_embedding_select on theme_embedding for select using (true)`,
];

export async function up(db: Kysely<Database>): Promise<void> {
  for (const stmt of STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql.raw('drop table if exists theme_embedding cascade').execute(db);
}
