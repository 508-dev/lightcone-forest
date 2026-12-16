import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { ensureThemeQueryEmbeddings } from '../enrich/embedding.ts';
import { dot, unit } from './vectors.ts';

/**
 * The default for `social.mute_threshold`: the cosine between a muted topic's centroid and a new topic's
 * centroid at or above which the new topic is hidden. Topic centroids are raw (not day-centered) unit means
 * of post embeddings, so even unrelated topics score well above zero. Calibrated in M7 on the v6 digests
 * (scripts/mute-calibrate.ts): unrelated topics on different days reached 0.66, related but distinct
 * topics 0.68–0.72, and the same subject told several ways 0.59–0.83. 0.75 hides only close matches.
 */
export const MUTE_THRESHOLD = 0.75;

/**
 * The default for `social.text_mute_threshold` (M9): a mute imported from a filter file has only its title, embedded
 * on the query side, and is compared with raw topic centroids. That never reaches the centroid-to-centroid scale:
 * on stored vectors (scripts/text-mute-calibrate.ts) a theme's own query and document vectors agree only 0.75–0.86,
 * and short query texts against 9 real topic centroids gave p50 0.31, p90 0.43 and at most 0.62, the top pairs
 * being related but distinct subjects. 0.62 sits just above them, so a text mute hides only a closer topic.
 */
export const TEXT_MUTE_THRESHOLD = 0.62;

/** A mute. A text mute (imported title, no centroid) carries its own threshold. */
export interface TopicMute { id: string; title: string; vec: Float64Array; threshold?: number }

/**
 * The workspace's active mutes. Mutes only hide topics; ranking never reads them. Text mutes need the enrichment
 * config: their titles are embedded with this install's model (cached per workspace), or read from the cache only
 * when `cacheOnly` (dry runs) or when the model is unavailable.
 */
export async function loadTopicMutes(db: Kysely<Database>, workspaceId: string, config?: EnrichConfig, cacheOnly = false,
  textThreshold = TEXT_MUTE_THRESHOLD): Promise<TopicMute[]> {
  const rows = (await sql<{ id: string; theme_text: string; topic_embedding: number[] | null; embedding_model: string | null }>`
    select id, theme_text, topic_embedding, embedding_model from preference_event
    where workspace_id=${workspaceId} and kind='mute_topic' and undone_at is null order by created_at`.execute(db)).rows;
  // A mute's centroid is comparable only with topics from the same embedding model. A mute from another
  // model keeps working by its title, like an imported mute.
  const current = (r: { embedding_model: string | null }) => !config || r.embedding_model === config.embedding.model;
  const topics = rows.filter(current).flatMap(r => { const vec = unit(r.topic_embedding); return vec ? [{ id: r.id, title: r.theme_text, vec }] : []; });
  if (!config) return topics;
  const textMutes = [...(await sql<{ id: string; text: string }>`select id, text from text_mute
    where workspace_id=${workspaceId} and retired_at is null order by created_at, id`.execute(db)).rows,
    ...rows.filter(r => !current(r)).map(r => ({ id: r.id, text: r.theme_text }))];
  if (!textMutes.length) return topics;
  const texts = textMutes.map(m => m.text);
  let embedded: Map<string, number[]>;
  try { embedded = await ensureThemeQueryEmbeddings(db, texts, config, cacheOnly, workspaceId); }
  catch { embedded = await ensureThemeQueryEmbeddings(db, texts, config, true, workspaceId); }
  const imported = textMutes.flatMap(m => { const vec = unit(embedded.get(m.text)); return vec ? [{ id: m.id, title: m.text, vec, threshold: textThreshold }] : []; });
  return [...topics, ...imported];
}

/** The closest mute at or above the threshold, if any. Vectors of another embedding size never match. */
export function matchingMute(centroid: readonly number[], mutes: TopicMute[], threshold = MUTE_THRESHOLD): { mute: TopicMute; similarity: number } | null {
  const vec = unit(centroid);
  if (!vec) return null;
  let best: { mute: TopicMute; similarity: number } | null = null;
  for (const mute of mutes) {
    if (mute.vec.length !== vec.length) continue;
    const similarity = dot(vec, mute.vec);
    if (similarity >= (mute.threshold ?? threshold) && (!best || similarity > best.similarity)) best = { mute, similarity };
  }
  return best;
}

/**
 * A stable id for a topic as an edition showed it: the same workspace, day, title and centroid always give
 * the same id, so rebuilding an unchanged digest adds no rows, and a changed one adds rows beside the old.
 */
export function editionTopicId(workspaceId: string, day: string, title: string, centroid: readonly number[]): string {
  const hex = createHash('sha256').update(JSON.stringify([workspaceId, day, title, centroid])).digest('hex');
  // RFC 4122 layout, version 8 (custom), variant 10xx.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${(8 | (parseInt(hex[16]!, 16) & 3)).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
