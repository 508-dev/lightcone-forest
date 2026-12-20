import { readConfig } from './config.ts';
import { createKysely, createPool } from './db/pool.ts';
import { withSystem } from './db/scope.ts';
import { sql } from 'kysely';
import {
  cosineSimilarity,
  ensureStoryQueryEmbeddings,
  ensureThemeQueryEmbeddings,
  normalizeTheme,
  queryEmbeddingInput,
} from './enrich/embedding.ts';
import { readEnrichConfig } from './enrich/config.ts';

/**
 * Measure the two candidate fixes on the real 2026-12-09/2026-12-10 data:
 *  1. Instruction prefix — embed the preference side as queries and the
 *     candidates as documents, then compare query-vs-document cosines.
 *  2. Within-day standardization — report the z-score of the top match, which
 *     is what the standardized feature amplifies.
 *
 * The query embeddings are computed (and cached) through the same code the
 * edition build uses, so the numbers reflect the shipped path.
 */
const WORKSPACE_SLUG = process.argv[2];
if (!WORKSPACE_SLUG || WORKSPACE_SLUG.startsWith('-')) {
  console.error('Usage: node apps/core/src/measure-fixes.ts <workspace slug> [YYYY-MM-DD ...]. Name the workspace to measure.');
  process.exit(2);
}
const DAYS = process.argv.slice(3).length > 0 ? process.argv.slice(3) : ['2026-12-09', '2026-12-10'];

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return (sorted[base] ?? 0) + rest * ((sorted[base + 1] ?? sorted[base] ?? 0) - (sorted[base] ?? 0));
}

function stats(values: number[]): { n: number; mean: number; std: number; p50: number; p90: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((s, v) => s + v, 0) / sorted.length;
  const variance = sorted.reduce((s, v) => s + (v - mean) * (v - mean), 0) / sorted.length;
  return {
    n: sorted.length,
    mean,
    std: Math.sqrt(variance),
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    max: sorted[sorted.length - 1] ?? NaN,
  };
}

function fmt(s: { n: number; mean: number; std: number; p50: number; p90: number; max: number }): string {
  return `n=${s.n} mean=${s.mean.toFixed(4)} σ=${s.std.toFixed(4)} p50=${s.p50.toFixed(4)} p90=${s.p90.toFixed(4)} max=${s.max.toFixed(4)}`;
}

async function main(): Promise<void> {
  const config = readConfig();
  const enrichConfig = readEnrichConfig();
  const systemPool = createPool(config.db, config.db.system);
  const db = createKysely(systemPool);
  try {
    await withSystem(db, async (d) => {
      const ws = await sql<{ id: string }>`
        select id from workspace where slug = ${WORKSPACE_SLUG}
      `.execute(d);
      const workspaceId = ws.rows[0]?.id;
      if (!workspaceId) throw new Error(`workspace not found: ${WORKSPACE_SLUG}`);

      const events = await sql<{ kind: string; item_id: string | null; theme_text: string | null }>`
        select kind, item_id, theme_text from preference_event
        where workspace_id = ${workspaceId} and undone_at is null
      `.execute(d);
      const likeStoryIds = events.rows.filter((e) => e.kind === 'like_story' && e.item_id).map((e) => e.item_id!);
      const likeThemes = events.rows.filter((e) => e.kind === 'like_theme' && e.theme_text).map((e) => e.theme_text!);
      const lessThemes = events.rows.filter((e) => e.kind === 'less_theme' && e.theme_text).map((e) => e.theme_text!);

      // Compute and cache query embeddings through the shipped helpers.
      const storyQuery = await ensureStoryQueryEmbeddings(d, likeStoryIds, enrichConfig, false, workspaceId);
      const themeQuery = await ensureThemeQueryEmbeddings(d, [...likeThemes, ...lessThemes], enrichConfig, false, workspaceId);

      console.log('like story query embedding computed:', likeStoryIds.map((id) => [id, storyQuery.has(id)]));
      console.log('theme query embeddings computed:', [...themeQuery.keys()].map((t) => `${t.slice(0, 30)}…:${themeQuery.get(t) != null}`));

      const likedThemeVec = likeThemes.map((t) => themeQuery.get(t)).find((v) => v != null);
      const lessThemeVec = lessThemes.map((t) => themeQuery.get(t)).find((v) => v != null);
      const likedStoryVec = likeStoryIds.map((id) => storyQuery.get(id)).find((v) => v != null);

      for (const day of DAYS) {
        console.log(`\n===== ${day} =====`);
        const stories = await sql<{ id: string }>`
          select i.id
          from listing_entry le
          join listing l on l.id = le.listing_id
          join item i on i.id = le.item_id
          where l.key = ${`hn:front:${day}`}
          order by le.rank
        `.execute(d);

        // Candidate story document embeddings.
        const storyDocCos: number[] = [];
        for (const story of stories.rows) {
          const r = await sql<{ output: Record<string, unknown> | null }>`
            select output from enrichment where item_id = ${story.id} and kind = 'embedding' and status = 'done'
            order by updated_at desc limit 1
          `.execute(d);
          const vec = (r.rows[0]?.output as { embedding?: number[] } | undefined)?.embedding;
          if (vec && likedStoryVec) storyDocCos.push(cosineSimilarity(vec, likedStoryVec));
        }
        const storyDoc = stats(storyDocCos);

        // Candidate theme document embeddings, keyed by norm.
        const themeVecByNorm = new Map<string, { theme: string; vec: number[] }>();
        for (const story of stories.rows) {
          const ds = await sql<{ output: Record<string, unknown> | null }>`
            select output from enrichment where item_id = ${story.id} and kind = 'discussion_summary' and status = 'done'
            order by updated_at desc limit 1
          `.execute(d);
          const themes = (ds.rows[0]?.output as { themes?: string[] } | undefined)?.themes ?? [];
          for (const theme of themes) {
            const norm = normalizeTheme(theme);
            if (themeVecByNorm.has(norm)) continue;
            const te = await sql<{ embedding: number[] }>`
              select embedding from theme_embedding where theme_norm = ${norm}
            `.execute(d);
            if (te.rows[0]) themeVecByNorm.set(norm, { theme, vec: te.rows[0].embedding });
          }
        }

        // Query-vs-document theme cosines for the liked theme.
        if (likedThemeVec) {
          const cos: number[] = [];
          for (const { vec } of themeVecByNorm.values()) cos.push(cosineSimilarity(likedThemeVec, vec));
          const s = stats(cos);
          console.log(`[fix1] liked-theme query-vs-doc cosines: ${fmt(s)}`);
          const ranked = [...themeVecByNorm.values()]
            .map(({ theme, vec }) => ({ theme, c: cosineSimilarity(likedThemeVec, vec) }))
            .sort((a, b) => b.c - a.c)
            .slice(0, 5);
          for (const r of ranked) {
            const z = s.std > 0 ? (r.c - s.mean) / s.std : 0;
            console.log(`        ${r.c.toFixed(4)} (z=${z.toFixed(2)})  ${r.theme.slice(0, 70)}`);
          }
        }

        // Query-vs-document story cosines for the liked story.
        if (likedStoryVec) {
          console.log(`[fix1] liked-story query-vs-doc cosines: ${fmt(storyDoc)}`);
        }

        // less-theme query-vs-document, to see whether "less" now separates.
        if (lessThemeVec) {
          const cos: number[] = [];
          for (const { vec } of themeVecByNorm.values()) cos.push(cosineSimilarity(lessThemeVec, vec));
          console.log(`[fix1] less-theme query-vs-doc cosines: ${fmt(stats(cos))}`);
        }
      }
    });
  } finally {
    await systemPool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
