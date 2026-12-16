import { readConfig } from './config.ts';
import { createKysely, createPool } from './db/pool.ts';
import { withSystem } from './db/scope.ts';
import { sql } from 'kysely';
import type { Database } from './db/types.ts';
import { cosineSimilarity } from './enrich/embedding.ts';

/**
 * Measure how well the feedback signal separates from noise, on the real
 * 2026-12-09 and 2026-12-10 data and the existing (active) feedback events.
 *
 * Prints:
 *  - the distribution (mean, p50, p90, max) of story-to-liked-story and
 *    theme-to-liked-theme cosines across each day's stories;
 *  - for each liked theme, the 10 closest story themes with their cosines.
 *
 * Run with: node apps/core/src/measure.ts
 */
// The workspace to measure, given as its slug on the command line. Required.
const WORKSPACE_SLUG = process.argv[2];
if (!WORKSPACE_SLUG || WORKSPACE_SLUG.startsWith('-')) {
  console.error('Usage: node apps/core/src/measure.ts <workspace slug> [YYYY-MM-DD ...]. Name the workspace to measure.');
  process.exit(2);
}
const DAYS = process.argv.slice(3).length > 0 ? process.argv.slice(3) : ['2026-12-09', '2026-12-10'];

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const a = sorted[base]!;
  const b = sorted[base + 1] ?? a;
  return a + rest * (b - a);
}

function stats(values: number[]): { n: number; mean: number; std: number; p50: number; p90: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.length === 0 ? NaN : sorted.reduce((s, v) => s + v, 0) / sorted.length;
  const variance = sorted.length === 0 ? NaN : sorted.reduce((s, v) => s + (v - mean) * (v - mean), 0) / sorted.length;
  return {
    n: sorted.length,
    mean,
    std: Math.sqrt(variance),
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    max: sorted.length === 0 ? NaN : sorted[sorted.length - 1]!,
  };
}

function fmt(s: { n: number; mean: number; std: number; p50: number; p90: number; max: number }): string {
  return `n=${s.n} mean=${s.mean.toFixed(4)} σ=${s.std.toFixed(4)} p50=${s.p50.toFixed(4)} p90=${s.p90.toFixed(4)} max=${s.max.toFixed(4)}`;
}

interface ThemeVec {
  theme: string;
  vec: number[];
}

async function main(): Promise<void> {
  const config = readConfig();
  const systemPool = createPool(config.db, config.db.system);
  const db = createKysely(systemPool);
  try {
    await withSystem(db, async (d) => {
      const ws = await sql<{ id: string }>`
        select id from workspace where slug = ${WORKSPACE_SLUG}
      `.execute(d);
      const workspaceId = ws.rows[0]?.id;
      if (!workspaceId) throw new Error(`workspace not found: ${WORKSPACE_SLUG}`);

      // Active feedback events.
      const events = await sql<{ kind: string; item_id: string | null; theme_text: string | null }>`
        select kind, item_id, theme_text from preference_event
        where workspace_id = ${workspaceId} and undone_at is null
      `.execute(d);

      const likeStoryIds = events.rows.filter((e) => e.kind === 'like_story' && e.item_id).map((e) => e.item_id!);
      const lessStoryIds = events.rows.filter((e) => e.kind === 'less_story' && e.item_id).map((e) => e.item_id!);
      const likeThemes = events.rows.filter((e) => e.kind === 'like_theme' && e.theme_text).map((e) => e.theme_text!);
      const lessThemes = events.rows.filter((e) => e.kind === 'less_theme' && e.theme_text).map((e) => e.theme_text!);

      console.log('active like_story ids:', likeStoryIds.length, likeStoryIds);
      console.log('active less_story ids:', lessStoryIds.length);
      console.log('active like_themes:', likeThemes);
      console.log('active less_themes:', lessThemes);

      // Load story embeddings for the liked/less story items.
      const storyEmbById = new Map<string, number[]>();
      for (const id of [...likeStoryIds, ...lessStoryIds]) {
        const r = await sql<{ output: Record<string, unknown> | null }>`
          select output from enrichment
          where item_id = ${id} and kind = 'embedding' and status = 'done'
          order by updated_at desc limit 1
        `.execute(d);
        const vec = (r.rows[0]?.output as { embedding?: number[] } | undefined)?.embedding;
        if (vec) storyEmbById.set(id, vec);
      }

      // Load theme embeddings for the liked/less themes.
      const themeEmbByName = new Map<string, number[]>();
      for (const theme of [...likeThemes, ...lessThemes]) {
        const norm = theme.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const r = await sql<{ embedding: number[] }>`
          select embedding from theme_embedding where theme_norm = ${norm}
        `.execute(d);
        if (r.rows[0]) themeEmbByName.set(theme, r.rows[0].embedding);
      }

      for (const day of DAYS) {
        console.log(`\n===== ${day} =====`);

        // Stories in the listing.
        const stories = await sql<{ id: string; source_item_id: string; title: string | null }>`
          select i.id, i.source_item_id, i.title
          from listing_entry le
          join listing l on l.id = le.listing_id
          join item i on i.id = le.item_id
          where l.key = ${`hn:front:${day}`}
          order by le.rank
        `.execute(d);

        // Story embeddings for the day.
        const dayStoryVec = new Map<string, number[]>();
        for (const story of stories.rows) {
          const r = await sql<{ output: Record<string, unknown> | null }>`
            select output from enrichment
            where item_id = ${story.id} and kind = 'embedding' and status = 'done'
            order by updated_at desc limit 1
          `.execute(d);
          const vec = (r.rows[0]?.output as { embedding?: number[] } | undefined)?.embedding;
          if (vec) dayStoryVec.set(story.id, vec);
        }

        // Story-to-liked-story cosines.
        const likedStoryVecs = [...storyEmbById.values()];
        const storyCos: number[] = [];
        for (const story of stories.rows) {
          const vec = dayStoryVec.get(story.id);
          if (!vec) continue;
          for (const lv of likedStoryVecs) storyCos.push(cosineSimilarity(vec, lv));
        }
        console.log('story-to-liked-story cosines:', fmt(stats(storyCos)));

        // The day's story themes and their embeddings.
        const dayThemes = new Map<string, ThemeVec>(); // keyed by normalized theme
        for (const story of stories.rows) {
          const ds = await sql<{ output: Record<string, unknown> | null }>`
            select output from enrichment
            where item_id = ${story.id} and kind = 'discussion_summary' and status = 'done'
            order by updated_at desc limit 1
          `.execute(d);
          const themes = (ds.rows[0]?.output as { themes?: string[] } | undefined)?.themes ?? [];
          for (const theme of themes) {
            const norm = theme.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
            if (dayThemes.has(norm)) continue;
            const te = await sql<{ embedding: number[] }>`
              select embedding from theme_embedding where theme_norm = ${norm}
            `.execute(d);
            if (te.rows[0]) dayThemes.set(norm, { theme, vec: te.rows[0].embedding });
          }
        }
        console.log(`day has ${stories.rows.length} stories, ${dayThemes.size} distinct themes`);

        // Theme-to-liked-theme cosines.
        const themeCos: number[] = [];
        for (const { vec } of dayThemes.values()) {
          for (const name of likeThemes) {
            const lv = themeEmbByName.get(name);
            if (!lv) continue;
            themeCos.push(cosineSimilarity(vec, lv));
          }
        }
        console.log('theme-to-liked-theme cosines:', fmt(stats(themeCos)));

        // 10 closest story themes for each liked theme.
        for (const name of likeThemes) {
          const lv = themeEmbByName.get(name);
          if (!lv) {
            console.log(`liked theme has no embedding: ${name}`);
            continue;
          }
          const ranked = [...dayThemes.values()]
            .map(({ theme, vec }) => ({ theme, cosine: cosineSimilarity(lv, vec) }))
            .sort((a, b) => b.cosine - a.cosine)
            .slice(0, 10);
          console.log(`10 closest story themes to liked theme "${name.slice(0, 40)}…":`);
          for (const r of ranked) {
            console.log(`  ${r.cosine.toFixed(4)}  ${r.theme.slice(0, 80)}`);
          }
        }

        // Also: story-to-less-theme and story-to-less-story, for context.
        const lessThemeCos: number[] = [];
        for (const { vec } of dayThemes.values()) {
          for (const name of lessThemes) {
            const lv = themeEmbByName.get(name);
            if (!lv) continue;
            lessThemeCos.push(cosineSimilarity(vec, lv));
          }
        }
        console.log('theme-to-less-theme cosines:', fmt(stats(lessThemeCos)));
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
