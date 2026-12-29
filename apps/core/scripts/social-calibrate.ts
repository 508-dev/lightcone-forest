// v6: calibrate social matching and clustering on a real workspace, read-only.
//
//   node apps/core/scripts/social-calibrate.ts --workspace <uuid> [--days 2026-12-13,2026-12-12]
//     [--stages links,meaning,judge,recipe,cluster,cluster-judge] [--threshold 0.6 --band 0.1]
//     [--judge-band 0.5,0.7] [--cluster-cuts 0.3,0.35,0.4] [--center] [--merge 0.4]
//     [--embed-missing] [--all-posts] [--max-llm 0] [--max-embed 0] [--samples 25]
//
// Connects as lf_system with default_transaction_read_only=on (and checks it), so nothing can be
// written to the database. Reports go to var/v6-calibration/, which is gitignored: they contain real
// post text and must never be committed. Model calls are off unless --max-llm / --max-embed allow them;
// they run one at a time, stop at the first call slower than 60 s, and are tallied across runs in
// var/v6-calibration/model-calls.json against the build budget (400 LLM, 5,000 embedding inputs).
// Re-embeddings (--embed-missing, recipe) stay in memory, with a cache under var/v6-calibration/.
// The chosen defaults and the evidence are in var/v6-calibration/REPORT.md.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { parseArgs } from 'node:util';
import { readConfig } from '../src/config.ts';
import { resolveEnrichConfig } from '../src/models/settings.ts';
import { parseJsonContent } from '../src/enrich/complete.ts';
import type { ChatMessage } from '../src/enrich/llm.ts';
import type { Database } from '../src/db/types.ts';
import { getSetting } from '../src/edition/settings.ts';
import { loadSignalStories, loadSignalPosts, meaningEligible, type SignalPost } from '../src/signals/load.ts';
import { matchPosts, judgeMessages, judgeSchema, clusterJudgeMessages } from '../src/signals/match.ts';
import { averageLinkClusters, centerVectors, mergeClusters } from '../src/signals/cluster.ts';
import { unit, dot, centroid } from '../src/signals/vectors.ts';

const OUT = fileURLToPath(new URL('../../../var/v6-calibration/', import.meta.url));
const BUDGET = { llm: 400, embed: 5000 };
const SLOW_MS = 60_000;
const { values: args } = parseArgs({ options: {
  workspace: { type: 'string' }, days: { type: 'string', default: '2026-12-13,2026-12-12' },
  stages: { type: 'string', default: 'links,meaning,cluster' }, threshold: { type: 'string', default: '0.6' },
  band: { type: 'string', default: '0.1' }, 'judge-band': { type: 'string', default: '0.5,0.7' },
  'cluster-cuts': { type: 'string', default: '0.5,0.55,0.6,0.65,0.7,0.75' },
  'all-posts': { type: 'boolean', default: false }, center: { type: 'boolean', default: false }, 'embed-missing': { type: 'boolean', default: false }, merge: { type: 'string', default: '0' }, 'max-llm': { type: 'string', default: '0' }, 'max-embed': { type: 'string', default: '0' }, samples: { type: 'string', default: '25' },
} });
if (!args.workspace || !/^[0-9a-f-]{36}$/.test(args.workspace)) throw new Error('--workspace <uuid> is required');
const workspace = args.workspace;
const days = args.days!.split(',');
const stages = new Set(args.stages!.split(','));
const threshold = Number(args.threshold), band = Number(args.band), samples = Number(args.samples);
const [judgeLow, judgeHigh] = args['judge-band']!.split(',').map(Number) as [number, number];

// ---------------------------------------------------------------- read-only database
const config = readConfig();
const pool = new Pool({ host: config.db.host, port: config.db.port, database: config.db.database, user: config.db.system.user,
  password: config.db.system.password, max: 2, options: '-c default_transaction_read_only=on' });
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
const readOnly = (await sql<{ v: string }>`select current_setting('default_transaction_read_only') as v`.execute(db)).rows[0]!.v;
if (readOnly !== 'on') throw new Error('refusing to run: the connection is not read-only');

// ---------------------------------------------------------------- model budget
await mkdir(OUT, { recursive: true });
const ledgerPath = `${OUT}model-calls.json`;
const ledger: { llm: number; embed: number; slowest: number; log: string[] } =
  JSON.parse(await readFile(ledgerPath, 'utf8').catch(() => '{"llm":0,"embed":0,"slowest":0,"log":[]}'));
const runLimit = { llm: Number(args['max-llm']), embed: Number(args['max-embed']) };
const used = { llm: 0, embed: 0 };
let stopped = '';
async function saveLedger() { await writeFile(ledgerPath, JSON.stringify(ledger, null, 2)); }
function allowed(kind: 'llm' | 'embed', n = 1): boolean {
  return !stopped && used[kind] + n <= runLimit[kind] && ledger[kind] + n <= BUDGET[kind];
}
async function timed<T>(kind: 'llm' | 'embed', n: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
  if (!allowed(kind, n)) return undefined;
  const start = Date.now();
  used[kind] += n; ledger[kind] += n;
  try { return await fn(AbortSignal.timeout(SLOW_MS)); }
  catch (error) {
    stopped = `${kind} call failed or took over 60 s: ${error instanceof Error ? error.message : String(error)}`;
    ledger.log.push(`${new Date().toISOString()} STOP ${stopped}`);
    return undefined;
  } finally {
    const ms = Date.now() - start; ledger.slowest = Math.max(ledger.slowest, ms);
    if (ms > SLOW_MS && !stopped) stopped = `${kind} call took ${ms} ms`;
    await saveLedger();
  }
}
const models = await resolveEnrichConfig(db); // Settings → Models over the environment
async function embed(inputs: string[]): Promise<number[][] | undefined> {
  return timed('embed', inputs.length, async signal => {
    const res = await fetch(`${models.embedding.baseUrl}/embeddings`, { method: 'POST', signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: models.embedding.model, input: inputs }) });
    if (!res.ok) throw new Error(`embedding HTTP ${res.status}`);
    return ((await res.json()) as { data: Array<{ embedding: number[] }> }).data.map(d => d.embedding);
  });
}
async function chat(messages: ChatMessage[]): Promise<string | undefined> {
  return timed('llm', 1, async signal => {
    const res = await fetch(`${models.articleSummary.baseUrl}/chat/completions`, { method: 'POST', signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: models.articleSummary.model, messages, max_tokens: 1024, temperature: 0 }) });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
    return ((await res.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content ?? '';
  });
}

// ---------------------------------------------------------------- helpers
const short = (text: string, n = 280) => text.replace(/\s+/g, ' ').trim().slice(0, n);
const pick = <T extends { id: string }>(rows: T[], n: number) =>
  [...rows].sort((a, b) => hash(a.id) < hash(b.id) ? -1 : 1).slice(0, n);
function hash(s: string) { return createHash('sha256').update(s).digest('hex'); }
function histogram(values: number[], step = 0.05) {
  const bins: Record<string, number> = {};
  for (const v of values) { const b = (Math.floor(v / step) * step).toFixed(2); bins[b] = (bins[b] ?? 0) + 1; }
  return Object.fromEntries(Object.entries(bins).sort());
}
function quantiles(values: number[]) {
  const s = [...values].sort((a, b) => a - b), q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? NaN;
  return { n: s.length, p10: q(0.1), p25: q(0.25), p50: q(0.5), p75: q(0.75), p90: q(0.9), p99: q(0.99), max: s.at(-1) ?? NaN };
}
const unitVec = (v: number[] | null) => unit(v);
async function write(name: string, body: string | object) {
  await writeFile(`${OUT}${name}`, typeof body === 'string' ? body : JSON.stringify(body, null, 2));
  console.log(`wrote var/v6-calibration/${name}`);
}

// ---------------------------------------------------------------- per day
const timezone = String(await getSetting(db, workspace, 'edition.timezone'));
const loadOpts = { enabled: { bluesky: true, mastodon: true, instagram: true }, feedWeights: {} };
for (const day of days) {
  const stories = await loadSignalStories(db, workspace, day, timezone);
  const { window, posts } = await loadSignalPosts(db, workspace, day, timezone, loadOpts);
  console.log(`${day}: ${posts.length} posts, ${stories.length} stories (${stories.filter(s => s.vec).length} with vectors)`);
  if (args['embed-missing']) {
    // In memory only: never written back to the database.
    // Cached under var/ (gitignored) so a rerun doesn't spend the embedding budget again.
    const cachePath = `${OUT}embed-cache-${day}.json`;
    const cache: Record<string, number[]> = JSON.parse(await readFile(cachePath, 'utf8').catch(() => '{}'));
    const input = (p: SignalPost) => [p.text, p.cardTitle, p.quoteText].filter(Boolean).join('\n');
    const missing = posts.filter(p => !p.vec && meaningEligible(p));
    for (const p of missing) p.vec = cache[hash(input(p))] ?? null;
    const todo = missing.filter(p => !p.vec);
    for (let i = 0; i < todo.length; i += 32) {
      const chunk = todo.slice(i, i + 32);
      const vecs = await embed(chunk.map(input));
      if (!vecs) break;
      chunk.forEach((p, j) => { p.vec = vecs[j] ?? null; if (p.vec) cache[hash(input(p))] = p.vec; });
    }
    await writeFile(cachePath, JSON.stringify(cache));
    console.log(`embedded ${missing.filter(p => p.vec).length} of ${missing.length} posts without a stored vector, in memory`);
  }
  const storyUnits = stories.map(s => ({ key: s.key, linkKeys: s.linkKeys, vec: unitVec(s.vec) }));
  // --all-posts keeps short posts in meaning matching and clustering, to measure the filter.
  const postUnits = posts.map(p => ({ ...p, vec: args['all-posts'] || meaningEligible(p) ? unitVec(p.vec) : null }));
  const storyBy = new Map(stories.map(s => [s.key, s]));
  const postBy = new Map(posts.map(p => [p.id, p]));
  const linksOnly = await matchPosts(postUnits, storyUnits, { threshold: 2, band: 0 });

  if (stages.has('links')) {
    const net = (n: string) => window.filter(p => p.network === n);
    const byNetwork = Object.fromEntries(['bluesky', 'mastodon'].map(n => {
      const ps = net(n);
      const urlish = ps.filter(p => /(https?:\/\/|\b[a-z0-9-]+\.(com|org|net|io|dev|app|co)\/)/i.test(p.text));
      const hosts: Record<string, number> = {};
      for (const p of ps) for (const l of p.links) { const h = new URL(l).hostname; hosts[h] = (hosts[h] ?? 0) + 1; }
      return [n, { posts: ps.length, withLinks: ps.filter(p => p.links.length).length,
        withCard: ps.filter(p => p.data.external).length, quotes: ps.filter(p => p.data.quote).length,
        quotesWithViewText: ps.filter(p => p.data.quote?.text).length, replies: ps.filter(p => p.data.reply).length,
        withMedia: ps.filter(p => p.data.mediaDescriptions.length).length,
        urlishText: urlish.length, urlishTextWithoutLinks: urlish.filter(p => !p.links.length).length,
        topLinkHosts: Object.entries(hosts).sort((a, b) => b[1] - a[1]).slice(0, 12) }];
    }));
    const methods: Record<string, number> = {};
    for (const m of linksOnly.matches.values()) methods[m.method] = (methods[m.method] ?? 0) + 1;
    const matchedStories = new Set([...linksOnly.matches.values()].map(m => m.story));
    await write(`links-${day}.json`, { day, byNetwork, linkMatches: methods, storiesMatchedByLink: matchedStories.size,
      storyCount: stories.length });
  }

  if (stages.has('meaning')) {
    const best = linksOnly.best;
    const all = [...best.values()].map(b => b.score);
    // Link-matched posts give ground truth: does meaning pick the story the post links to?
    const truth = [...linksOnly.matches.entries()].filter(([id]) => best.has(id));
    const agreement = truth.map(([id, m]) => {
      const p = postUnits.find(x => x.id === id)!, s = storyUnits.find(x => x.key === m.story)!;
      return { score: best.get(id)!.score, agree: best.get(id)!.story === m.story, trueScore: p.vec && s.vec ? dot(p.vec, s.vec) : NaN };
    });
    const bands: Array<[number, number]> = [[0.8, 2], [0.7, 0.8], [0.6, 0.7], [0.5, 0.6], [0.4, 0.5]];
    const perBand = bands.map(([lo, hi]) => {
      const rows = agreement.filter(a => a.score >= lo && a.score < hi);
      return { band: `${lo}-${hi}`, posts: all.filter(v => v >= lo && v < hi).length, linkTruth: rows.length, agree: rows.filter(r => r.agree).length };
    });
    let md = `# Meaning samples, ${day}\n\nBest story by cosine for posts without a link match. Judge each: same story (Y) or not (N).\n`;
    for (const [lo, hi] of bands) {
      const rows = pick(posts.filter(p => !linksOnly.matches.has(p.id) && (best.get(p.id)?.score ?? -1) >= lo && best.get(p.id)!.score < hi), samples);
      md += `\n## ${lo}–${hi} (${rows.length} shown)\n\n`;
      for (const p of rows) {
        const b = best.get(p.id)!, s = storyBy.get(b.story)!;
        md += `- **${b.score.toFixed(3)}** [${p.network}] ${short(p.text)}${p.cardTitle ? ` ⟨card: ${short(p.cardTitle, 100)}⟩` : ''}\n  → ${short(s.title, 140)}\n`;
      }
    }
    await write(`meaning-${day}.json`, { day, bestCosine: quantiles(all), histogram: histogram(all), perBand,
      linkTruth: { n: agreement.length, agree: agreement.filter(a => a.agree).length, trueScore: quantiles(agreement.map(a => a.trueScore).filter(Number.isFinite)) } });
    await write(`meaning-samples-${day}.md`, md);
  }

  if (stages.has('judge')) {
    const best = linksOnly.best;
    const band = pick(posts.filter(p => !linksOnly.matches.has(p.id) && (best.get(p.id)?.score ?? -1) >= judgeLow && best.get(p.id)!.score < judgeHigh), samples);
    let md = `# Model yes/no checks, ${day}, band ${judgeLow}–${judgeHigh}\n\n`;
    const answers: Array<{ score: number; answer: string }> = [];
    for (const p of band) {
      const b = best.get(p.id)!, s = storyBy.get(b.story)!;
      const content = await chat(judgeMessages(p.text, s));
      if (content === undefined) { md += `\n(stopped: ${stopped || 'run limit reached'})\n`; break; }
      const parsed = judgeSchema.safeParse(parseJsonContent(content));
      const answer = parsed.success ? parsed.data.answer : `invalid: ${short(content, 60)}`;
      answers.push({ score: b.score, answer });
      md += `- **${b.score.toFixed(3)} → ${answer}** [${p.network}] ${short(p.text)}\n  → ${short(s.title, 140)}\n`;
    }
    await write(`judge-${day}.md`, md);
    await write(`judge-${day}.json`, { day, band: [judgeLow, judgeHigh], answers });
  }

  if (stages.has('recipe')) {
    // Posts whose story is known from a link or an in-window parent; compare embedding inputs.
    const truth = [...linksOnly.matches.entries()].filter(([id]) => postBy.get(id)!.vec);
    const sample = pick(truth.map(([id, m]) => ({ id, story: m.story })), samples);
    const parentText = (p: SignalPost) => p.quoteText || p.parents.map(k => posts.find(q => q.selfKeys.includes(k))?.text).find(Boolean) || '';
    const recipes = {
      text: (p: SignalPost) => p.text,
      textCard: (p: SignalPost) => [p.text, p.cardTitle].filter(Boolean).join('\n'),
      textCardQuote: (p: SignalPost) => [p.text, p.cardTitle, parentText(p)].filter(Boolean).join('\n'),
    };
    const result: Record<string, { meanTrue: number; top1: number; meanRank: number; n: number }> = {};
    const rank = (vec: Float64Array, story: string) => {
      const scored = storyUnits.filter(s => s.vec).map(s => ({ key: s.key, v: dot(vec, s.vec!) })).sort((a, b) => b.v - a.v);
      return { rank: scored.findIndex(s => s.key === story) + 1, score: scored.find(s => s.key === story)?.v ?? NaN };
    };
    for (const [name, recipe] of Object.entries(recipes)) {
      const inputs = sample.map(s => recipe(postBy.get(s.id)!) || ' ');
      const vecs = await embed(inputs);
      if (!vecs) { result[name] = { meanTrue: NaN, top1: NaN, meanRank: NaN, n: 0 }; continue; }
      const ranks = sample.map((s, i) => rank(unit(vecs[i]!)!, s.story));
      result[name] = { n: ranks.length, meanTrue: ranks.reduce((n, r) => n + r.score, 0) / ranks.length,
        top1: ranks.filter(r => r.rank === 1).length, meanRank: ranks.reduce((n, r) => n + r.rank, 0) / ranks.length };
    }
    const stored = sample.map(s => rank(unit(postBy.get(s.id)!.vec)!, s.story));
    result.stored = { n: stored.length, meanTrue: stored.reduce((n, r) => n + r.score, 0) / stored.length,
      top1: stored.filter(r => r.rank === 1).length, meanRank: stored.reduce((n, r) => n + r.rank, 0) / stored.length };
    const withExtra = sample.filter(s => { const p = postBy.get(s.id)!; return !!(p.cardTitle || parentText(p)); }).length;
    await write(`recipe-${day}.json`, { day, sample: sample.length, withCardOrParent: withExtra, result, stopped });
  }

  if (stages.has('cluster')) {
    const matched = await matchPosts(postUnits, storyUnits, { threshold, band: 0 });
    const rest = postUnits.filter(p => !matched.matches.has(p.id) && p.vec);
    const summary: Array<Record<string, unknown>> = [];
    const centroidScores: Array<{ cut: number; scores: number[] }> = [];
    const clusterJudged: Array<{ cut: number; score: number; answer: string }> = [];
    for (const cut of args['cluster-cuts']!.split(',').map(Number)) {
      const start = Date.now();
      const space = args.center ? centerVectors(rest.map(p => p.vec!)) : rest.map(p => p.vec!);
      const first = averageLinkClusters(space, cut);
      const authorsOf = (c: number[]) => new Set(c.map(i => rest[i]!.author.id)).size;
      const merge = Number(args.merge);
      const clusters = merge > 0 ? [...mergeClusters(space, first.filter(c => authorsOf(c) >= 3), merge), ...first.filter(c => authorsOf(c) < 3)]
        .sort((x, y) => y.length - x.length || x[0]! - y[0]!) : first;
      const ms = Date.now() - start;
      const authors = (c: number[]) => new Set(c.map(i => rest[i]!.author.id)).size;
      const multi = clusters.filter(c => c.length > 1);
      const kept = clusters.filter(c => authors(c) >= 3);
      summary.push({ cut, ms, posts: rest.length, clusters: clusters.length, multiPost: multi.length, authors2: clusters.filter(c => authors(c) >= 2).length,
        authors3: kept.length, authors5: clusters.filter(c => authors(c) >= 5).length, postsInKept: kept.reduce((n, c) => n + c.length, 0),
        largest: clusters.slice(0, 5).map(c => c.length) });
      let md = `# Clusters at cosine ${cut}, ${day}\n\n${kept.length} clusters with ≥3 authors, from ${rest.length} unmatched posts.\n`;
      // Pairs of kept clusters by centroid cosine in the clustering space: are trends split?
      const cents = kept.map(c => centroid(c.map(i => space[i]!))!);
      const pairs: string[] = [];
      for (let i = 0; i < kept.length; i++) for (let j = i + 1; j < kept.length; j++) {
        const v = dot(cents[i]!, cents[j]!);
        if (v >= 0.25) pairs.push(`${v.toFixed(3)} #${i + 1} "${short(rest[kept[i]![0]!]!.text, 60)}" ~ #${j + 1} "${short(rest[kept[j]![0]!]!.text, 60)}"`);
      }
      await write(`cluster-pairs-${day}-${cut}.txt`, pairs.sort().reverse().join('\n'));
      const toStory = kept.map(c => {
        const mean = centroid(c.map(i => rest[i]!.vec!))!;
        let best = { key: '', v: -1 };
        for (const s of storyUnits) if (s.vec) { const v = dot(mean, s.vec); if (v > best.v) best = { key: s.key, v }; }
        return best;
      });
      centroidScores.push({ cut, scores: toStory.map(b => Number(b.v.toFixed(3))).sort((a, b) => b - a) });
      const verdicts: string[] = [];
      if (stages.has('cluster-judge')) for (const [i, c] of kept.entries()) {
        if (toStory[i]!.v < judgeLow) { verdicts[i] = ''; continue; }
        const content = await chat(clusterJudgeMessages(c.slice(0, 5).map(j => rest[j]!.text), storyBy.get(toStory[i]!.key)!));
        const parsed = content === undefined ? undefined : judgeSchema.safeParse(parseJsonContent(content));
        verdicts[i] = parsed?.success ? parsed.data.answer : content === undefined ? 'not asked' : 'invalid';
        clusterJudged.push({ cut, score: toStory[i]!.v, answer: verdicts[i]! });
      }
      for (const [i, c] of kept.slice(0, 40).entries()) {
        md += `\n## ${i + 1}. ${c.length} posts, ${authors(c)} authors; centroid → ${toStory[i]!.v.toFixed(3)}${verdicts[i] ? ` (model: ${verdicts[i]})` : ''} ${short(storyBy.get(toStory[i]!.key)?.title ?? '', 80)}\n\n`;
        for (const idx of c.slice(0, 8)) md += `- [${rest[idx]!.network}] ${short(rest[idx]!.text, 200)}\n`;
      }
      await write(`clusters-${day}-${args.center ? 'c' : ''}${cut}${merge > 0 ? `-m${merge}` : ''}.md`, md);
    }
    await write(`clusters-${day}${args.center ? '-centered' : ''}.json`, { day, threshold, centered: !!args.center, summary, centroidScores, clusterJudged });
  }
}
console.log(`model calls this run: ${used.llm} LLM, ${used.embed} embedding inputs; build total ${ledger.llm} LLM, ${ledger.embed} embedding${stopped ? `; STOPPED: ${stopped}` : ''}`);
await saveLedger();
await db.destroy();
