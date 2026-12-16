// M9: how an imported text mute (a title embedded on the query side) compares with topic centroids.
//
//   node apps/core/scripts/text-mute-calibrate.ts [--workspace <uuid>]
//
// Read-only: connects as lf_system with default_transaction_read_only=on and checks it. Uses stored vectors only,
// so it makes no model calls. Prints counts and cosine percentiles; titles go to var/m9-calibration/ (gitignored).
//
// Evidence:
// - same text: a theme's query-side vector against its own document vector, the ceiling for an exact match;
// - theme text against topic centroids: short query-side text against raw post centroids, almost all unrelated;
// - member posts against their own topic's centroid, and other days' posts against it (document side only).
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { readConfig } from '../src/config.ts';
import type { Database } from '../src/db/types.ts';
import { dot, unit } from '../src/signals/vectors.ts';

const OUT = fileURLToPath(new URL('../../../var/m9-calibration/', import.meta.url));
const { values: args } = parseArgs({ options: { workspace: { type: 'string' } } });
const config = readConfig();
const pool = new Pool({ host: config.db.host, port: config.db.port, database: config.db.database, user: config.db.system.user,
  password: config.db.system.password, max: 1, options: '-c default_transaction_read_only=on' });
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
const pct = (xs: number[], p: number) => { const v = [...xs].sort((x, y) => x - y); return v.length ? v[Math.min(v.length - 1, Math.floor(p * (v.length - 1)))]! : NaN; };
const describe = (xs: number[]) => xs.length ? { n: xs.length, min: pct(xs, 0), p50: pct(xs, 0.5), p90: pct(xs, 0.9), p99: pct(xs, 0.99), max: pct(xs, 1) } : { n: 0 };
try {
  const readOnly = (await sql<{ v: string }>`select current_setting('default_transaction_read_only') as v`.execute(db)).rows[0]!.v;
  if (readOnly !== 'on') throw new Error('refusing to run: the connection is not read-only');
  const themes = (await sql<{ theme_text: string; embedding: number[]; query_embedding: number[] }>`
    select theme_text, embedding, query_embedding from theme_embedding where query_embedding is not null order by theme_norm`.execute(db)).rows;
  const digests = (await sql<{ day: string; topics: Array<{ id: string; title: string; centroid: number[] }> | null;
    clusters: Array<{ id: string; members: string[] }> | null }>`
    select day, digest->'topics' as topics, digest->'clusters' as clusters from social_digest
    where status='done' and (${args.workspace ?? null}::uuid is null or workspace_id=${args.workspace ?? null}::uuid) order by day`.execute(db)).rows;
  const topics = digests.flatMap(d => (d.topics ?? []).flatMap(t => {
    const vec = unit(t.centroid); const members = (d.clusters ?? []).find(c => c.id === t.id)?.members ?? [];
    return vec ? [{ day: d.day, title: t.title, vec, members }] : [];
  }));
  const memberIds = [...new Set(topics.flatMap(t => t.members))];
  const postVecs = new Map((await sql<{ item_id: string; embedding: number[] }>`
    select distinct on (item_id) item_id, output->'embedding' as embedding from enrichment
    where kind='embedding' and status='done' and item_id::text = any(${memberIds}::text[]) order by item_id, created_at desc`.execute(db)).rows
    .flatMap(r => { const v = unit(r.embedding); return v ? [[r.item_id, v] as const] : []; }));

  const sameText = themes.flatMap(t => { const q = unit(t.query_embedding), d = unit(t.embedding); return q && d && q.length === d.length ? [dot(q, d)] : []; });
  const themeVsTopic: Array<{ s: number; theme: string; topic: string }> = [];
  for (const t of themes) { const q = unit(t.query_embedding); if (!q) continue;
    for (const topic of topics) if (topic.vec.length === q.length) themeVsTopic.push({ s: dot(q, topic.vec), theme: t.theme_text, topic: topic.title }); }
  const own: number[] = [], otherDay: number[] = [];
  for (const topic of topics) for (const other of topics) for (const id of other.members) {
    const v = postVecs.get(id); if (!v || v.length !== topic.vec.length) continue;
    if (other === topic) own.push(dot(v, topic.vec)); else if (other.day !== topic.day) otherDay.push(dot(v, topic.vec));
  }
  const summary = { themes: themes.length, topics: topics.length, days: digests.length, memberPostsWithVectors: postVecs.size,
    sameTextQueryVsDocument: describe(sameText), themeQueryVsTopicCentroid: describe(themeVsTopic.map(p => p.s)),
    memberPostVsOwnCentroid: describe(own), otherDayPostVsCentroid: describe(otherDay) };
  await mkdir(OUT, { recursive: true });
  await writeFile(`${OUT}text-mutes.json`, JSON.stringify({ ...summary, closestThemeTopicPairs: themeVsTopic.sort((a, b) => b.s - a.s).slice(0, 15) }, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
} finally { await db.destroy(); }
