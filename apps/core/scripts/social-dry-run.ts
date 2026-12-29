// v6: the social-signals stages for one real day, read-only and in memory.
//
//   node apps/core/scripts/social-dry-run.ts --workspace <uuid> [--day 2026-12-13] [--max-llm 120]
//
// The database connection is read-only (the script refuses to run otherwise): no digest, edition,
// llm_usage or preference rows are written. Model calls are sequential, single attempt (plus one
// retry on invalid JSON), aborted after 60 s, and counted in var/v6-calibration/model-calls.json
// against the build's overall budget. Output goes only to var/v6-calibration/ (gitignored).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';
import type { ZodType } from 'zod';
import { readConfig } from '../src/config.ts';
import { resolveEnrichConfig } from '../src/models/settings.ts';
import { parseJsonContent } from '../src/enrich/complete.ts';
import type { ChatMessage } from '../src/enrich/llm.ts';
import type { Database } from '../src/db/types.ts';
import { loadEditionSettings } from '../src/edition/settings.ts';
import { buildEditionForWorkspace } from '../src/edition/build.ts';
import { escapeHtml } from '../src/edition/render.ts';
import { computeDigest } from '../src/signals/digest.ts';
import { loadSignalPosts, loadSignalStories } from '../src/signals/load.ts';
import { ModelBudgetExceeded, type SignalModel } from '../src/signals/model.ts';
import { feedsOf, leadRanker, topicPreferences } from '../src/signals/step.ts';

const OUT = fileURLToPath(new URL('../../../var/v6-calibration/', import.meta.url));
const BUDGET = { llm: 400, embed: 5000 };
const SLOW_MS = 60_000;
const { values: args } = parseArgs({ options: {
  workspace: { type: 'string' }, day: { type: 'string', default: '2026-12-13' }, 'max-llm': { type: 'string', default: '120' },
} });
if (!args.workspace || !/^[0-9a-f-]{36}$/.test(args.workspace)) throw new Error('--workspace <uuid> is required');
const workspace = args.workspace, day = args.day!, maxLlm = Number(args['max-llm']);

const config = readConfig();
const pool = new Pool({ host: config.db.host, port: config.db.port, database: config.db.database, user: config.db.system.user,
  password: config.db.system.password, max: 2, options: '-c default_transaction_read_only=on' });
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
const readOnly = (await sql<{ v: string }>`select current_setting('default_transaction_read_only') as v`.execute(db)).rows[0]!.v;
if (readOnly !== 'on') throw new Error('refusing to run: the connection is not read-only');

await mkdir(OUT, { recursive: true });
const ledgerPath = `${OUT}model-calls.json`;
const ledger: { llm: number; embed: number; slowest: number; log: string[] } =
  JSON.parse(await readFile(ledgerPath, 'utf8').catch(() => '{"llm":0,"embed":0,"slowest":0,"log":[]}'));
const saveLedger = () => writeFile(ledgerPath, JSON.stringify(ledger, null, 2));
let stopped = '', used = 0;
const timings: Array<{ feature: string; ms: number; ok: boolean }> = [];
const models = await resolveEnrichConfig(db); // Settings → Models over the environment

/** The configured LLM, metered: every HTTP call counts, none is recorded in the database. */
function meteredModel(): SignalModel {
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0, byFeature: {} as Record<string, number> };
  return {
    usage,
    async json<T>(feature: string, messages: ChatMessage[], schema: ZodType<T>, maxTokens = 2048): Promise<T> {
      let last = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        if (stopped || used >= maxLlm || ledger.llm + 1 > BUDGET.llm) throw new ModelBudgetExceeded();
        used++; ledger.llm++; usage.calls++; usage.byFeature[feature] = (usage.byFeature[feature] ?? 0) + 1;
        const start = Date.now();
        let ok = false;
        try {
          const res = await fetch(`${models.articleSummary.baseUrl}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(SLOW_MS),
            headers: { 'content-type': 'application/json', ...(models.articleSummary.apiKey ? { authorization: `Bearer ${models.articleSummary.apiKey}` } : {}) },
            body: JSON.stringify({ model: models.articleSummary.model, max_tokens: maxTokens, temperature: 0,
              messages: attempt ? [...messages, { role: 'assistant', content: last }, { role: 'user', content: 'That was not valid JSON in the requested shape. Return only the JSON object.' }] : messages }) });
          if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
          const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
          usage.inputTokens += data.usage?.prompt_tokens ?? 0; usage.outputTokens += data.usage?.completion_tokens ?? 0;
          last = data.choices?.[0]?.message?.content ?? '';
          ok = true;
        } catch (error) {
          stopped = `LLM call failed or took over 60 s (${feature}): ${error instanceof Error ? error.message : String(error)}`;
          ledger.log.push(`${new Date().toISOString()} dry run STOP ${stopped}`);
          throw new ModelBudgetExceeded();
        } finally {
          const ms = Date.now() - start;
          timings.push({ feature, ms, ok });
          ledger.slowest = Math.max(ledger.slowest, ms);
          if (ms > SLOW_MS && !stopped) stopped = `LLM call took ${ms} ms (${feature})`;
          await saveLedger();
        }
        const parsed = schema.safeParse(parseJsonContent(last.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, '')));
        if (parsed.success) return parsed.data;
      }
      throw new Error(`${feature}: the model returned invalid JSON twice`);
    },
  };
}

// The same stages as the signals step, minus the two reads that need the v6 migration on this database.
const migrated = (await sql<{ ok: boolean }>`select to_regclass('social_digest') is not null as ok`.execute(db)).rows[0]!.ok;
const settings = await loadEditionSettings(db, workspace);
const social = settings.social;
const { posts } = await loadSignalPosts(db, workspace, day, settings.timezone, { enabled: social.enabled, feedWeights: social.feedWeights });
const stories = await loadSignalStories(db, workspace, day, settings.timezone);
const model = meteredModel();
const started = Date.now();
const digest = await computeDigest({
  day, timezone: settings.timezone, settings: social, style: settings.style, stories, posts,
  feeds: await feedsOf(db, workspace, social.feedWeights),
  preferences: { ...await topicPreferences(db, workspace, models, true, migrated), minSimilarity: settings.minSimilarity },
  previous: null,
  sources: new Map(stories.map(s => [s.key, s.source])),
  rankLeads: leadRanker(db, workspace, day, models, stories),
}, { model });
const digestMs = Date.now() - started;
const built = await buildEditionForWorkspace(db, workspace, day, { dryRun: true, waitMs: 0, linkSecret: '', publicBaseUrl: 'http://127.0.0.1',
  enrichConfig: models, socialDigest: digest });
ledger.log.push(`${new Date().toISOString()} dry run ${day}: ${used} LLM calls, 0 embedding calls${stopped ? `; stopped: ${stopped}` : ''}`);
await saveLedger();

const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dry run ${day}</title></head><body>
<p>Read-only dry run of the v6 social-signals stages for ${day}. Nothing was written to the database.</p>
<article>${built?.html ?? '<p>No edition could be built for this day.</p>'}</article>
<h2>Trace</h2><pre>${escapeHtml(JSON.stringify(built?.trace ?? null, null, 2))}</pre>
<h2>Digest</h2><pre>${escapeHtml(JSON.stringify(digest, (key, value) => key === 'centroid' ? undefined : value, 2))}</pre>
</body></html>`;
await writeFile(`${OUT}edition-${day}.html`, page);
await writeFile(`${OUT}digest-${day}.json`, JSON.stringify(digest, null, 2));

// Numbers only on the console.
const byMethod: Record<string, number> = {};
for (const s of digest.stories) for (const m of s.matches) byMethod[m.method] = (byMethod[m.method] ?? 0) + 1;
const ms = timings.map(t => t.ms).sort((a, b) => a - b);
console.log(JSON.stringify({
  day, migrated, posts: posts.length, stories: stories.length, counts: digest.counts, matchesByMethod: byMethod,
  storiesWithSignals: digest.stories.length, reactions: digest.stories.filter(s => s.reactions.length).length,
  quotes: digest.stories.reduce((n, s) => n + s.reactions.reduce((m, r) => m + r.quotes.length, 0), 0),
  topics: digest.topics.length, summary: digest.summary ? { fallback: digest.summary.fallback, words: digest.summary.text.split(/\s+/).length,
    sentences: digest.summary.sentences.length, dropped: digest.summary.sentences.filter(s => !s.ok).length } : null,
  errors: digest.errors.length, llmCalls: used, byFeature: model.usage.byFeature, medianMs: ms[Math.floor(ms.length / 2)] ?? 0, slowestMs: ms.at(-1) ?? 0,
  digestSeconds: Math.round(digestMs / 100) / 10, editionWords: built?.wordCount ?? 0, ledger: { llm: ledger.llm, embed: ledger.embed }, stopped: stopped || null,
}, null, 2));
await db.destroy();
