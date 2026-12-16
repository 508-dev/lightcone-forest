// M7: calibrate the "Mute this topic" threshold on the topic centroids the v6 digests stored, read-only.
//
//   node apps/core/scripts/mute-calibrate.ts [--workspace <uuid>] [--threshold 0.8]
//
// Connects as lf_system with default_transaction_read_only=on (and checks it), so nothing can be written.
// Reads stored social digests only: no model calls, no network. Prints counts and cosine percentiles; the
// topic titles behind the closest pairs go to var/m7-calibration/ (gitignored: they are real data).
//
// Evidence it gathers, measured against the centroid similarities the v6 clustering produces:
// - same-day pairs: distinct topics of one digest. v6 already merged clusters whose centered centroids
//   were within its 0.40 average-link cut, so these are topics the system itself treats as different.
// - cross-day pairs: the closest ones are the candidates for "the same topic again", judged by title.
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { readConfig } from '../src/config.ts';
import type { Database } from '../src/db/types.ts';
import { MUTE_THRESHOLD } from '../src/signals/mutes.ts';
import { dot, unit } from '../src/signals/vectors.ts';

const OUT = fileURLToPath(new URL('../../../var/m7-calibration/', import.meta.url));
const { values: args } = parseArgs({ options: { workspace: { type: 'string' }, threshold: { type: 'string' } } });
const threshold = args.threshold ? Number(args.threshold) : MUTE_THRESHOLD;

const config = readConfig();
const pool = new Pool({ host: config.db.host, port: config.db.port, database: config.db.database, user: config.db.system.user,
  password: config.db.system.password, max: 1, options: '-c default_transaction_read_only=on' });
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
try {
  const readOnly = (await sql<{ v: string }>`select current_setting('default_transaction_read_only') as v`.execute(db)).rows[0]!.v;
  if (readOnly !== 'on') throw new Error('refusing to run: the connection is not read-only');
  const rows = (await sql<{ workspace_id: string; day: string; topics: Array<{ title: string; centroid: number[] }> | null }>`
    select workspace_id, day, digest->'topics' as topics from social_digest
    where status='done' and (${args.workspace ?? null}::uuid is null or workspace_id=${args.workspace ?? null}::uuid)
    order by workspace_id, day`.execute(db)).rows;
  interface T { ws: string; day: string; title: string; vec: Float64Array }
  const topics: T[] = rows.flatMap(r => (r.topics ?? []).flatMap(t => { const vec = unit(t.centroid); return vec ? [{ ws: r.workspace_id, day: r.day, title: t.title, vec }] : []; }));
  const same: number[] = [], cross: Array<{ s: number; a: T; b: T }> = [];
  for (let i = 0; i < topics.length; i++) for (let j = i + 1; j < topics.length; j++) {
    const a = topics[i]!, b = topics[j]!;
    if (a.ws !== b.ws || a.vec.length !== b.vec.length) continue;
    const s = dot(a.vec, b.vec);
    if (a.day === b.day) same.push(s); else cross.push({ s, a, b });
  }
  const pct = (xs: number[], p: number) => { const v = [...xs].sort((x, y) => x - y); return v.length ? v[Math.min(v.length - 1, Math.floor(p * (v.length - 1)))]! : NaN; };
  const describe = (xs: number[]) => xs.length ? `n=${xs.length} min ${pct(xs, 0).toFixed(3)} p50 ${pct(xs, 0.5).toFixed(3)} p90 ${pct(xs, 0.9).toFixed(3)} p99 ${pct(xs, 0.99).toFixed(3)} max ${pct(xs, 1).toFixed(3)}` : 'n=0';
  const crossS = cross.map(c => c.s);
  const days = new Set(topics.map(t => `${t.ws}:${t.day}`));
  console.log(`digests ${rows.length}, workspace-days with topics ${days.size}, topics ${topics.length}, dimensions ${[...new Set(topics.map(t => t.vec.length))].join(',')}`);
  console.log(`same-day distinct topics: ${describe(same)}`);
  console.log(`cross-day pairs:          ${describe(crossS)}`);
  for (const cut of [0.7, 0.75, 0.8, 0.85, 0.9]) {
    console.log(`at ${cut.toFixed(2)}: same-day pairs at or above ${same.filter(s => s >= cut).length}/${same.length}, cross-day ${crossS.filter(s => s >= cut).length}/${crossS.length}`);
  }
  await mkdir(OUT, { recursive: true });
  const closest = [...cross].sort((x, y) => y.s - x.s).slice(0, 40);
  const sameClosest: Array<{ s: number; a: T; b: T }> = [];
  for (let i = 0; i < topics.length; i++) for (let j = i + 1; j < topics.length; j++) {
    const a = topics[i]!, b = topics[j]!;
    if (a.ws === b.ws && a.day === b.day && a.vec.length === b.vec.length) sameClosest.push({ s: dot(a.vec, b.vec), a, b });
  }
  sameClosest.sort((x, y) => y.s - x.s);
  const line = (c: { s: number; a: T; b: T }) => `| ${c.s.toFixed(3)} | ${c.a.day} | ${c.a.title.replace(/\|/g, '/')} | ${c.b.day} | ${c.b.title.replace(/\|/g, '/')} | ${c.s >= threshold ? 'hidden' : ''} |`;
  await writeFile(`${OUT}topic-pairs.md`, `# Topic centroid pairs (PRIVATE: real topic titles; never commit)\n\nThreshold ${threshold}.\n\n` +
    `Same-day: ${describe(same)}\n\nCross-day: ${describe(crossS)}\n\n## Closest cross-day pairs\n\n| cosine | day | topic | day | topic | at threshold |\n|---|---|---|---|---|---|\n${closest.map(line).join('\n')}\n\n` +
    `## Closest same-day pairs (distinct topics)\n\n| cosine | day | topic | day | topic | at threshold |\n|---|---|---|---|---|---|\n${sameClosest.slice(0, 20).map(line).join('\n')}\n`);
  console.log(`titles of the closest pairs: var/m7-calibration/topic-pairs.md`);
} finally { await db.destroy(); }
