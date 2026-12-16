// M8: calibrate story grouping on the stored titles and story embeddings, read-only.
//
//   node apps/core/scripts/group-calibrate.ts [--workspace <uuid>] [--days 30] [--threshold 0.6] [--band 0.1] [--overlap 0.8] [--pool]
//
// --pool compares every candidate of the period at once (the time limit still applies), for more pairs than single days give.
//
// Connects as lf_system with default_transaction_read_only=on (and checks it), so nothing can be written.
// No model calls and no network: it reads what the enrich step stored. For each workspace and edition day it
// loads the candidates exactly as the build does (the HN listing plus the day's window), then runs the
// grouping with no model, so band pairs stay apart. It prints counts only; the titles behind the pairs go to
// var/m8-calibration/ (gitignored: they are real data), for judging by reading.
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { readConfig } from '../src/config.ts';
import type { Database } from '../src/db/types.ts';
import { loadEnrichments, loadListingId, loadStories } from '../src/edition/build.ts';
import { groupStories, type PairEvidence } from '../src/edition/group.ts';
import { dayCandidate, type DayCandidate } from '../src/edition/group-store.ts';
import { GROUPING_DEFAULTS, loadEditionSettings } from '../src/edition/settings.ts';
import { loadWindowItems } from '../src/edition/window.ts';
import { dot, unit } from '../src/signals/vectors.ts';

const OUT = fileURLToPath(new URL('../../../var/m8-calibration/', import.meta.url));
const FILE = process.argv.includes('--pool') ? 'pairs-pooled.md' : 'pairs.md';
const { values: args } = parseArgs({ options: { workspace: { type: 'string' }, days: { type: 'string' }, threshold: { type: 'string' },
  band: { type: 'string' }, overlap: { type: 'string' }, pool: { type: 'boolean' } } });
const settings = { ...GROUPING_DEFAULTS, modelChecks: 0,
  ...(args.threshold ? { meaningThreshold: Number(args.threshold) } : {}), ...(args.band ? { meaningBand: Number(args.band) } : {}),
  ...(args.overlap ? { titleOverlap: Number(args.overlap) } : {}) };
const days = Number(args.days ?? 30);

const config = readConfig();
const pool = new Pool({ host: config.db.host, port: config.db.port, database: config.db.database, user: config.db.system.user,
  password: config.db.system.password, max: 1, options: '-c default_transaction_read_only=on' });
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });

interface Pair { day: string; ws: string; centred: number | null; raw: number | null; overlap: number; mutual: boolean; a: DayCandidate[]; b: DayCandidate[] }
const bucket = (v: number, width = 0.05) => (Math.floor(v / width) * width).toFixed(2);
try {
  const readOnly = (await sql<{ v: string }>`select current_setting('default_transaction_read_only') as v`.execute(db)).rows[0]!.v;
  if (readOnly !== 'on') throw new Error('refusing to run: the connection is not read-only');
  const workspaces = (await sql<{ id: string }>`select w.id from workspace w where
    (${args.workspace ?? null}::uuid is null or w.id=${args.workspace ?? null}::uuid) and
    exists(select 1 from subscription sub where sub.workspace_id=w.id and sub.ended_at is null) order by w.id`.execute(db)).rows;
  const pairs: Pair[] = [];
  const perDay: Array<{ ws: string; day: string; items: number; vectors: number; centred: boolean; groups: number; grouped: number; ms: number; tiers: Record<string, number> }> = [];
  const groupsOut: Array<{ day: string; titles: string[]; tiers: string[] }> = [];
  for (const { id: ws } of workspaces) {
    const zone = (await loadEditionSettings(db, ws)).timezone;
    const dayRows = (await sql<{ day: string }>`select distinct to_char(d, 'YYYY-MM-DD') as day from (
      select substr(l.key, length('hn:front:') + 1)::date as d from listing l where l.key like 'hn:front:%'
      union select (coalesce(i.published_at, i.fetched_at, i.created_at) at time zone ${zone})::date from item i
        where i.source_platform in ('rss','email','reddit')) x
      where d >= current_date - ${days}::int and d <= current_date order by 1`.execute(db)).rows;
    const pooled = new Map<string, DayCandidate>();
    for (const { day } of dayRows) {
      const listing = await loadListingId(db, day);
      const hn = listing ? await loadStories(db, listing, ws) : [];
      const window = await loadWindowItems(db, ws, day, zone);
      const rows = [...hn, ...window.map(w => ({ ...w, is_hn: false, is_reddit: w.source_platform === 'reddit' }))];
      if (rows.length < 2) continue;
      const byItem = await loadEnrichments(db, rows.map(r => r.id));
      const candidates = rows.map(r => dayCandidate(r, byItem.get(r.id))).filter(c => c.title);
      if (args.pool) { for (const c of candidates) pooled.set(c.id, c); continue; }
      await run(ws, day, candidates);
    }
    if (args.pool) await run(ws, 'pooled', [...pooled.values()]);
  }
  async function run(ws: string, day: string, candidates: DayCandidate[]) {
      const result = await groupStories(candidates, settings, { cache: new Map(), onPair: (p: PairEvidence<DayCandidate>) => {
        const ra = unit(p.a.items.find(i => i.vec)?.vec as number[] | undefined), rb = unit(p.b.items.find(i => i.vec)?.vec as number[] | undefined);
        pairs.push({ day, ws, centred: p.similarity, raw: ra && rb && ra.length === rb.length ? dot(ra, rb) : null, overlap: p.overlap, mutual: p.mutual, a: p.a.items, b: p.b.items });
      } });
      const tiers: Record<string, number> = {};
      for (const g of result.groups) for (const j of g.joins) if (j.tier) tiers[j.tier] = (tiers[j.tier] ?? 0) + 1;
      perDay.push({ ws, day, items: candidates.length, vectors: result.stats.vectors, centred: result.stats.centred, groups: result.groups.length,
        grouped: result.stats.grouped, ms: result.stats.ms, tiers });
      for (const g of result.groups.filter(g => g.items.length > 1)) groupsOut.push({ day, titles: g.items.map(i => `${i.title} [${i.sourceName}]`),
        tiers: g.joins.map(j => j.tier ? `${j.tier}${j.similarity !== null ? ` ${j.similarity}` : ''}${j.titleOverlap !== null ? ` t${j.titleOverlap}` : ''}` : 'anchor') });
  }

  // Counts only on the console.
  const centredPairs = pairs.filter(p => p.centred !== null);
  console.log(`workspaces ${workspaces.length}, edition days ${perDay.length}, candidates ${perDay.reduce((n, d) => n + d.items, 0)}, ` +
    `days centred ${perDay.filter(d => d.centred).length}, compatible pairs ${pairs.length}, with vectors ${centredPairs.length}`);
  console.log(`slowest day ${Math.max(0, ...perDay.map(d => d.ms))} ms; settings ${JSON.stringify(settings)}`);
  const hist = (values: number[], width = 0.05) => { const h = new Map<string, number>(); for (const v of values) h.set(bucket(v, width), (h.get(bucket(v, width)) ?? 0) + 1);
    return [...h].sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, v]) => `${k}:${v}`).join(' '); };
  console.log(`centred cosine (all pairs, 0.05 bins): ${hist(centredPairs.map(p => p.centred!))}`);
  console.log(`centred cosine (mutual top-5 pairs): ${hist(centredPairs.filter(p => p.mutual).map(p => p.centred!))}`);
  console.log(`raw cosine (all pairs, 0.05 bins): ${hist(pairs.filter(p => p.raw !== null).map(p => p.raw!))}`);
  console.log(`title overlap > 0 (0.1 bins): ${hist(pairs.filter(p => p.overlap > 0).map(p => p.overlap), 0.1)}`);
  const floor = settings.meaningThreshold - settings.meaningBand;
  console.log(`tiers at these settings: title ${pairs.filter(p => p.overlap >= settings.titleOverlap && (p.centred === null || p.centred > 0)).length}, ` +
    `meaning ${centredPairs.filter(p => p.centred! >= settings.meaningThreshold).length}, band ${centredPairs.filter(p => p.centred! >= floor && p.centred! < settings.meaningThreshold).length} ` +
    `(mutual ${centredPairs.filter(p => p.mutual && p.centred! >= floor && p.centred! < settings.meaningThreshold).length})`);
  console.log(`groups of 2+: ${groupsOut.length}, largest ${Math.max(0, ...groupsOut.map(g => g.titles.length))}`);

  await mkdir(OUT, { recursive: true });
  const t = (cs: DayCandidate[]) => cs.map(c => `${c.title.replace(/\|/g, '/')} [${c.sourceName.replace(/\|/g, '/')}]`).join(' + ');
  const row = (p: Pair) => `| ${p.centred?.toFixed(3) ?? ''} | ${p.raw?.toFixed(3) ?? ''} | ${p.overlap.toFixed(2)} | ${p.mutual ? 'yes' : ''} | ${p.day} | ${t(p.a)} | ${t(p.b)} |`;
  const head = '| centred | raw | title | mutual | day | A | B |\n|---|---|---|---|---|---|---|';
  const top = [...centredPairs].sort((x, y) => y.centred! - x.centred!).slice(0, 80);
  const titles = pairs.filter(p => p.overlap >= 0.4).sort((x, y) => y.overlap - x.overlap);
  const rawTop = pairs.filter(p => p.raw !== null).sort((x, y) => y.raw! - x.raw!).slice(0, 40);
  await writeFile(`${OUT}${FILE}`, `# Story grouping pairs (PRIVATE: real titles; never commit)\n\nSettings ${JSON.stringify(settings)}\n\n` +
    `## Days\n\n${perDay.map(d => `- ${d.day}: ${d.items} candidates, ${d.vectors} vectors${d.centred ? '' : ' (not centred)'}, ${d.groups} groups, ${d.grouped} grouped items, ${d.ms} ms ${JSON.stringify(d.tiers)}`).join('\n')}\n\n` +
    `## Groups at these settings\n\n${groupsOut.map(g => `- ${g.day}: ${g.titles.map((x, i) => `${x} (${g.tiers[i]})`).join(' + ')}`).join('\n')}\n\n` +
    `## Closest pairs by centred cosine\n\n${head}\n${top.map(row).join('\n')}\n\n## Title overlap ≥ 0.4\n\n${head}\n${titles.map(row).join('\n')}\n\n` +
    `## Closest pairs by raw cosine\n\n${head}\n${rawTop.map(row).join('\n')}\n`);
  console.log(`titles of the pairs: var/m8-calibration/${FILE}`);
} finally { await db.destroy(); }
