import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import { loadEditionSettings } from '../edition/settings.ts';
import { buildEditionForWorkspace } from '../edition/build.ts';
import { loadPreferenceVectors } from '../edition/preferences.ts';
import { validateDay } from '../edition/window.ts';
import { computeDigest } from './digest.ts';
import { loadSignalPosts, loadSignalStories, DEFAULT_FEED_WEIGHTS, type Network, type SignalStory } from './load.ts';
import { signalModel, type SignalModel } from './model.ts';
import type { DigestFeed, SocialDigest } from './types.ts';
import { unit } from './vectors.ts';
import { sameStoryMessages, sameStorySchema } from '../edition/group-store.ts';
import { quotasEnabled } from '../quotas.ts';
import { SOCIAL_PLATFORMS } from '../social/types.ts';

export interface SignalsOptions {
  enrich: EnrichConfig;
  /** Overrides the configured model (tests, and the read-only dry run's metered client). */
  model?: SignalModel;
  check?: () => Promise<void>;
  signal?: AbortSignal;
  /** Read only: no digest row, no llm_usage rows, no new preference embeddings. */
  dryRun?: boolean;
  now?: () => Date;
}
export interface SignalsResult { status: 'done' | 'skipped'; message: string; digest: SocialDigest | null }

export async function feedsOf(db: Kysely<Database>, workspaceId: string, weights: Record<string, number>, kinds: Record<string,number> = {}): Promise<DigestFeed[]> {
  const rows = (await sql<{ id: string; title: string; kind: keyof typeof DEFAULT_FEED_WEIGHTS; network: Network }>`
    select f.id, f.title, f.kind, c.network from social_feed f
    join source_credential c on c.id=f.credential_id and c.workspace_id=f.workspace_id
    where f.workspace_id=${workspaceId} order by c.network, f.kind, f.title, f.id`.execute(db)).rows;
  return rows.map(r => ({ id: r.id, title: r.title, kind: r.kind, network: r.network, posts: 0, weight: weights[r.id] ?? kinds[r.kind] ?? DEFAULT_FEED_WEIGHTS[r.kind] ?? 0 }));
}

/**
 * Topic feedback (v6) plus liked/less themes: what topic ranking leans towards or away from.
 * `topics: false` reads themes only (a database the v6 migration hasn't reached yet).
 */
export async function topicPreferences(db: Kysely<Database>, workspaceId: string, enrich: EnrichConfig, cacheOnly: boolean, topicEvents = true, signal?: AbortSignal) {
  const prefs = await loadPreferenceVectors(db, workspaceId, enrich, cacheOnly, undefined, signal);
  // Topic votes carry a centroid from the embedding model of their day; another model's centroids don't count.
  const topics = !topicEvents ? [] : (await sql<{ kind: string; topic_embedding: number[] | null }>`select kind, topic_embedding from preference_event p
    where workspace_id=${workspaceId} and undone_at is null and kind in ('like_topic','less_topic')
      and embedding_model is not distinct from ${enrich.embedding.model}
      and not exists(select 1 from interest i where i.id=p.interest_id and i.workspace_id=p.workspace_id and i.status='accepted')`.execute(db)).rows;
  const vecs = (kind: string) => topics.filter(t => t.kind === kind && t.topic_embedding?.length).map(t => [...unit(t.topic_embedding)!]);
  return {
    like: [...prefs.likeTheme.map(t => [...unit(t.vec)!]), ...vecs('like_topic')],
    less: [...prefs.lessTheme.map(t => [...unit(t.vec)!]), ...vecs('less_topic')],
  };
}

/** The leads a build would pick given provisional social attention: a dry-run build, no model calls. */
export function leadRanker(db: Kysely<Database>, workspaceId: string, day: string, enrich: EnrichConfig, stories: SignalStory[]) {
  const storyBy = new Map(stories.map(s => [s.key, s]));
  const keyOfItem = new Map(stories.flatMap(s => s.itemIds.map(id => [id, s.key] as const)));
  return async (attention: Map<string, number>): Promise<string[]> => {
    const byItem = new Map([...attention].flatMap(([key, value]) => (storyBy.get(key)?.itemIds ?? []).map(id => [id, value] as const)));
    const built = await buildEditionForWorkspace(db, workspaceId, day, { dryRun: true, waitMs: 0, linkSecret: '', publicBaseUrl: 'http://127.0.0.1',
      enrichConfig: enrich, socialAttention: byItem });
    return [...new Set((built?.leadIds ?? []).map(id => keyOfItem.get(id)).filter((k): k is string => !!k))];
  };
}

/**
 * The `signals` step for one workspace and day: load what the edition would consider and the day's posts,
 * compute the digest, and store it (unless dry run). Social is additive: callers record a failure and the
 * build goes ahead without social signals.
 */
export async function runSignals(db: Kysely<Database>, workspaceId: string, day: string, opts: SignalsOptions): Promise<SignalsResult> {
  validateDay(day);
  const settings = await loadEditionSettings(db, workspaceId);
  const social = settings.social;
  const save = async (status: 'done' | 'skipped', message: string, digest: SocialDigest | null) => {
    if (!opts.dryRun) await sql`insert into social_digest(workspace_id, day, status, digest, model_usage, message)
      values (${workspaceId}, ${day}, ${status}, ${JSON.stringify(digest ?? {})}::jsonb, ${JSON.stringify(digest?.usage ?? {})}::jsonb, ${message})
      on conflict (workspace_id, day) do update set status=excluded.status, digest=excluded.digest,
        model_usage=excluded.model_usage, message=excluded.message, updated_at=now()`.execute(db);
    return { status, message, digest };
  };
  if (!SOCIAL_PLATFORMS.some(network => social.enabled[network])) return save('skipped', 'Skipped: every social network is off in Settings → Edition.', null);
  const { posts } = await loadSignalPosts(db, workspaceId, day, settings.timezone, { enabled: social.enabled, feedWeights: social.feedWeights, feedKindWeights:social.feedKindWeights,
    embeddingModel: opts.enrich.embedding.model });
  if (!posts.length) return save('skipped', 'No social posts from people you follow for this day.', null);
  const model = opts.model ?? signalModel(db, workspaceId, opts.enrich.articleSummary, { record: !opts.dryRun, signal: opts.signal });
  // The build's groups (M8): uncertain pairs asked here are cached, so the build asks nothing new.
  const quotasOn = await quotasEnabled(db);
  const stories = await loadSignalStories(db, workspaceId, day, settings.timezone, { settings: settings.grouping, record: !opts.dryRun,
    embeddingModel: opts.enrich.embedding.model,
    check: opts.check, signal: opts.signal, model: opts.enrich.articleSummary.model,
    judge: async (a, b) => (await model.json('story_group', sameStoryMessages(a, b), sameStorySchema, 1024, { enforceBudget: false })).answer === 'yes' }, quotasOn);
  const previous = (await sql<{ digest: SocialDigest }>`select digest from social_digest where workspace_id=${workspaceId} and day=${day}`.execute(db)).rows[0]?.digest;
  const digest = await computeDigest({
    day, timezone: settings.timezone, settings: social, style: settings.style, stories, posts,
    feeds: await feedsOf(db, workspaceId, social.feedWeights, social.feedKindWeights),
    preferences: { ...await topicPreferences(db, workspaceId, opts.enrich, !!opts.dryRun, true, opts.signal), minSimilarity: settings.minSimilarity },
    previous: previous?.version === 1 ? previous : null,
    sources: new Map(stories.map(s => [s.key, s.source])),
    rankLeads: leadRanker(db, workspaceId, day, opts.enrich, stories),
  }, { model, check: opts.check, now: opts.now });
  // Topic centroids are only comparable with vectors from the same model (mutes, topic votes).
  digest.embeddingModel = opts.enrich.embedding.model;
  const message = `${digest.counts.matched} posts matched to ${digest.stories.length} stories; ${digest.topics.length} topics` +
    `${digest.summary ? digest.summary.fallback ? '; template summary' : '; summary written' : ''}.`;
  return save('done', message, digest);
}

/** Record a failed step so the build won't use an older digest for this day. */
export async function markSignalsFailed(db: Kysely<Database>, workspaceId: string, day: string, message: string): Promise<void> {
  await sql`insert into social_digest(workspace_id, day, status, message) values (${workspaceId}, ${day}, 'failed', ${message})
    on conflict (workspace_id, day) do update set status='failed', digest='{}', model_usage='{}', message=excluded.message, updated_at=now()`.execute(db);
}
