import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import { normalizeTheme, ensureStoryQueryEmbeddings, ensureThemeQueryEmbeddings } from '../enrich/embedding.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { listInterests, type Interest } from '../interests/store.ts';
import type { PreferenceVectors } from './score.ts';

interface PreferenceEventRow {
  id: string;
  kind: string;
  item_id: string | null;
  theme_text: string | null;
}

async function loadStoryEmbeddings(
  db: Kysely<Database>,
  itemIds: string[],
  model: string,
): Promise<Map<string, number[]>> {
  if (itemIds.length === 0) return new Map();
  const rows = await sql<{ item_id: string; output: Record<string, unknown> | null }>`
    select item_id, output from enrichment
    where kind = 'embedding' and status = 'done' and model = ${model} and item_id = any(${itemIds}::uuid[])
  `.execute(db);
  const map = new Map<string, number[]>();
  for (const row of rows.rows) {
    const embedding = (row.output as { embedding?: number[] } | null)?.embedding;
    if (Array.isArray(embedding) && embedding.length > 0) map.set(row.item_id, embedding);
  }
  return map;
}

async function loadThemeEmbeddings(
  db: Kysely<Database>,
  themes: string[],
  model: string,
): Promise<Map<string, number[]>> {
  if (themes.length === 0) return new Map();
  const norms = themes.map(normalizeTheme).filter(Boolean);
  const rows = await sql<{ theme_norm: string; embedding: number[] }>`
    select theme_norm, embedding from theme_embedding
    where theme_norm = any(${norms}::text[]) and model = ${model}
  `.execute(db);
  const map = new Map<string, number[]>();
  for (const row of rows.rows) map.set(row.theme_norm, row.embedding);
  // Re-key by the original theme text so callers can look up by text.
  const byTheme = new Map<string, number[]>();
  for (const theme of themes) {
    const embedding = map.get(normalizeTheme(theme));
    if (embedding) byTheme.set(theme, embedding);
  }
  return byTheme;
}

/**
 * Load the workspace's active (not undone) feedback as embedding vectors:
 * liked/less-liked story vectors and liked/less-liked theme vectors.
 *
 * The preference side is embedded as a *query* (worded with the embedding
 * query template, if one is set), because candidates are plain documents and
 * some models separate query-vs-document better. Every vector comes from the
 * current embedding model. When a query embedding cannot be
 * computed (the embedding service is down, or a test runs without a model),
 * the loader falls back to the document embedding so the edition still builds.
 */
export async function loadPreferenceVectors(
  db: Kysely<Database>,
  workspaceId: string,
  config: EnrichConfig,
  cacheOnly = false,
  preview?: { interests: Interest[]; absorbedIds: string[] },
  signal?: AbortSignal,
): Promise<PreferenceVectors> {
  const events = await sql<PreferenceEventRow>`
    select p.id, kind, item_id, theme_text from preference_event p
    where workspace_id = ${workspaceId} and undone_at is null
      and not exists(select 1 from interest i where i.id=p.interest_id and i.workspace_id=p.workspace_id and i.status='accepted')
  `.execute(db);

  const likeStoryIds: string[] = [];
  const lessStoryIds: string[] = [];
  const likeThemes: string[] = [];
  const lessThemes: string[] = [];
  for (const event of events.rows) {
    if(preview?.absorbedIds.includes(event.id))continue;
    if (event.kind === 'like_story' && event.item_id) likeStoryIds.push(event.item_id);
    else if (event.kind === 'less_story' && event.item_id) lessStoryIds.push(event.item_id);
    else if (event.kind === 'like_theme' && event.theme_text) likeThemes.push(event.theme_text);
    else if (event.kind === 'less_theme' && event.theme_text) lessThemes.push(event.theme_text);
  }

  const storyIds = [...new Set([...likeStoryIds, ...lessStoryIds])];
  const themeList = [...new Set([...likeThemes, ...lessThemes])];

  let storyQuery = new Map<string, number[]>();
  let themeQuery = new Map<string, number[]>();
  try {
    storyQuery = await ensureStoryQueryEmbeddings(db, storyIds, config, cacheOnly, workspaceId, signal);
  } catch {
    storyQuery = new Map();
  }
  try {
    themeQuery = await ensureThemeQueryEmbeddings(db, themeList, config, cacheOnly, workspaceId, signal);
  } catch {
    themeQuery = new Map();
  }

  const storyDoc = await loadStoryEmbeddings(db, storyIds, config.embedding.model);
  const themeDoc = await loadThemeEmbeddings(db, themeList, config.embedding.model);

  const storyVec = (id: string): number[] | undefined => storyQuery.get(id) ?? storyDoc.get(id);
  const themeVec = (theme: string): number[] | undefined => themeQuery.get(theme) ?? themeDoc.get(theme);

  const interests=(preview?.interests??await listInterests(db,workspaceId)).filter(i=>i.status==='accepted');
  let interestVectors=new Map<string,number[]>();
  try { interestVectors=await ensureThemeQueryEmbeddings(db,interests.map(i=>i.text),config,cacheOnly,workspaceId); } catch { /* Cached values still rank during an outage. */
    interestVectors=await ensureThemeQueryEmbeddings(db,interests.map(i=>i.text),config,true,workspaceId);
  }
  const interestThemes=(direction:string)=>interests.filter(i=>i.direction===direction).flatMap(i=> {
    const vec=interestVectors.get(i.text);return vec?[{theme:i.text,vec,weight:i.weight,interest:true}]:[];
  });
  return {
    likeStory: likeStoryIds.map(storyVec).filter((v): v is number[] => v != null),
    lessStory: lessStoryIds.map(storyVec).filter((v): v is number[] => v != null),
    likeTheme: [...interestThemes('more'), ...likeThemes
      .map((theme) => ({ theme, vec: themeVec(theme) }))
      .filter((e): e is { theme: string; vec: number[] } => e.vec != null)],
    lessTheme: [...interestThemes('less'), ...lessThemes
      .map((theme) => ({ theme, vec: themeVec(theme) }))
      .filter((e): e is { theme: string; vec: number[] } => e.vec != null)],
  };
}
