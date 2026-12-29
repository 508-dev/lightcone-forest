import { createHash } from 'node:crypto';
import type { SocialSettings } from '../edition/settings.ts';
import { averageLinkClusters, centerVectors, mergeClusters } from './cluster.ts';
import { meaningEligible, type SignalPost, type SignalStory, type Network } from './load.ts';
import { matchPosts, judgeMessages, judgeSchema, clusterJudgeMessages, type Match } from './match.ts';
import { ModelBudgetExceeded, modelErrorCode, type SignalModel, type ModelUsage } from './model.ts';
import { storyReaction } from './reactions.ts';
import { editorialSummary, summaryInput } from './summary.ts';
import { rankTopics, summarizeTopic, topicLinks, type TopicCandidate, type TopicPreferences } from './topics.ts';
import { centroid, unit, dot } from './vectors.ts';
import type { DigestCluster, DigestFeed, DigestMatch, DigestPost, DigestStory, DigestTopic, SocialDigest } from './types.ts';

/** Second-pass merge of kept clusters by centroid. Calibrated on real data, Dec 2026. */
export const TOPIC_MERGE = 0.4;
/** Bounds on model work per run, so a busy day can't hold the GPU for hours. */
export const LIMITS = { postChecks: 60, clusterChecks: 12, reactions: 8, topicAttempts: 2 };
/** Reactions need matched posts from at least this many distinct authors. */
export const MIN_REACTION_AUTHORS = 2;

export interface DigestInput {
  day: string; timezone: string; settings: SocialSettings; style: 'editorial' | 'bullets';
  stories: SignalStory[]; posts: SignalPost[]; feeds: DigestFeed[];
  preferences: TopicPreferences;
  previous?: Pick<SocialDigest, 'judgeCache'> | null;
  /** Story keys in lead order for a given social attention, from the build's own ranking (dry run). */
  rankLeads?: (attention: Map<string, number>) => Promise<string[]>;
  /** Display source of each story (section name), for the summary's network check. */
  sources?: Map<string, string>;
}
export interface DigestDeps { model?: SignalModel; check?: () => Promise<void>; now?: () => Date }

const idOf = (members: string[]) => createHash('sha256').update([...members].sort().join(',')).digest('hex').slice(0, 16);
const round = (v: number[]) => v.map(x => Math.round(x * 1e5) / 1e5);

function authorsOf(posts: SignalPost[]) {
  const weight = new Map<string, number>();
  for (const p of posts) weight.set(p.author.id, Math.max(weight.get(p.author.id) ?? 0, p.weight));
  return { authors: weight.size, attention: [...weight.values()].reduce((a, b) => a + b, 0) };
}
const networksOf = (posts: SignalPost[]) => [...new Set(posts.map(p => p.network))].sort() as Network[];

/**
 * LLM proposes, code disposes. Code matches, clusters, counts and ranks; the model only answers yes/no in
 * the uncertain band and writes prose from inputs code built, which code then checks.
 */
export async function computeDigest(input: DigestInput, deps: DigestDeps = {}): Promise<SocialDigest> {
  const settings = input.settings, model = deps.model;
  const errors: string[] = [];
  const cache: Record<string, boolean> = { ...(input.previous?.judgeCache ?? {}) };
  const posts = input.posts;
  const byId = new Map(posts.map(p => [p.id, p]));
  const storyBy = new Map(input.stories.map(s => [s.key, s]));
  const eligible = new Set(posts.filter(p => p.vec && meaningEligible(p)).map(p => p.id));
  const units = new Map(posts.map(p => [p.id, eligible.has(p.id) ? unit(p.vec) : null]));
  let postChecks = 0, clusterChecks = 0, quotaBlocked = false;
  const recordError = (error: unknown) => {
    const code = modelErrorCode(error);
    errors.push(code);
    if (code === 'quota-exceeded') quotaBlocked = true;
  };
  const ask = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (quotaBlocked) return undefined;
    try { return await fn(); }
    catch (error) {
      if (!(error instanceof ModelBudgetExceeded)) recordError(error);
      return undefined;
    }
  };

  // 1. Match posts to stories.
  const matchResult = await matchPosts(
    posts.map(p => ({ id: p.id, selfKeys: p.selfKeys, links: p.links, quoteLinks: p.quoteLinks, parents: p.parents, vec: units.get(p.id) ?? null })),
    input.stories.map(s => ({ key: s.key, linkKeys: s.linkKeys, vec: unit(s.vec) })),
    { threshold: settings.matchThreshold, band: settings.matchBand, cache, check: deps.check,
      judge: model ? async (postId, storyKey) => {
        if (quotaBlocked || postChecks++ >= LIMITS.postChecks) throw new ModelBudgetExceeded();
        const story = storyBy.get(storyKey)!;
        const answer = await model.json('match', judgeMessages(byId.get(postId)!.text, story), judgeSchema, 1024);
        return answer.answer === 'yes';
      } : undefined,
      onJudgeError: error => { if (!(error instanceof ModelBudgetExceeded)) recordError(error); } });
  for (const j of matchResult.judged) cache[`${j.post}|${j.story}`] = j.answer;
  const matches = new Map<string, DigestMatch & { story: string }>([...matchResult.matches].map(([post, m]: [string, Match]) => [post, { post, ...m }]));

  // 2. Cluster the rest on day-centered vectors; keep clusters with enough distinct authors; merge close ones.
  const rest = posts.filter(p => !matches.has(p.id) && units.get(p.id));
  const space = centerVectors(rest.map(p => units.get(p.id)!));
  const first = averageLinkClusters(space, settings.clusterThreshold);
  const enough = (c: number[]) => new Set(c.map(i => rest[i]!.author.id)).size >= settings.minClusterAuthors;
  const kept = mergeClusters(space, first.filter(enough), TOPIC_MERGE);
  // Short replies and quotes join the cluster their parent is in (they count, they're rarely quoted).
  const clusterOfKey = new Map<string, number>();
  kept.forEach((c, ci) => c.forEach(i => rest[i]!.selfKeys.forEach(k => clusterOfKey.set(k, ci))));
  const members: SignalPost[][] = kept.map(c => c.map(i => rest[i]!));
  for (const p of posts) {
    if (matches.has(p.id) || units.get(p.id)) continue;
    const ci = p.parents.map(k => clusterOfKey.get(k)).find(v => v !== undefined);
    if (ci !== undefined) members[ci]!.push(p);
  }

  // 3. Link whole clusters to stories: centroid close to a story → one model check (never automatic).
  const clusters: DigestCluster[] = [];
  const unlinked: Array<{ cluster: DigestCluster; posts: SignalPost[] }> = [];
  for (const group of members) {
    const id = idOf(group.map(p => p.id));
    const vecs = group.map(p => units.get(p.id)).filter((v): v is Float64Array => !!v);
    const center = centroid(vecs);
    let bestStory: { key: string; score: number } | undefined;
    if (center) for (const s of input.stories) {
      const sv = unit(s.vec); if (!sv) continue;
      const v = dot(center, sv); if (!bestStory || v > bestStory.score) bestStory = { key: s.key, score: v };
    }
    const cluster: DigestCluster = { id, members: group.map(p => p.id), authors: authorsOf(group).authors, networks: networksOf(group),
      engagement: group.reduce((n, p) => n + p.engagement, 0) };
    if (bestStory && bestStory.score >= settings.matchThreshold - settings.matchBand) {
      const key = `cluster:${id}|${bestStory.key}`;
      let answer = cache[key], cached = answer !== undefined;
      if (answer === undefined && model && clusterChecks < LIMITS.clusterChecks && !quotaBlocked) {
        clusterChecks++;
        await deps.check?.();
        const sample = [...group].sort((a, b) => b.engagement - a.engagement || (a.id < b.id ? -1 : 1)).slice(0, 5).map(p => p.text);
        const result = await ask(() => model.json('cluster_match', clusterJudgeMessages(sample, storyBy.get(bestStory!.key)!), judgeSchema, 1024));
        if (result) { answer = result.answer === 'yes'; cached = false; cache[key] = answer; }
      }
      cluster.centroidStory = { ...bestStory, ...(answer !== undefined ? { answer, cached } : {}) };
      if (answer) {
        cluster.linkedStory = bestStory.key;
        for (const p of group) if (!matches.has(p.id)) matches.set(p.id, { post: p.id, story: bestStory.key, method: 'cluster', score: bestStory.score });
      }
    }
    clusters.push(cluster);
    if (!cluster.linkedStory) unlinked.push({ cluster, posts: group });
  }

  // 4. Per-story counts and the ranking feature.
  const stories: DigestStory[] = [];
  for (const s of input.stories) {
    const ms = [...matches.values()].filter(m => m.story === s.key);
    if (!ms.length) continue;
    const ps = ms.map(m => byId.get(m.post)!);
    stories.push({ key: s.key, itemIds: s.itemIds, title: s.title, matches: ms.map(({ story: _story, ...m }) => m),
      ...authorsOf(ps), networks: networksOf(ps), reactions: [] });
  }
  stories.sort((a, b) => b.attention - a.attention || (a.key < b.key ? -1 : 1));
  const attention = new Map(stories.map(s => [s.key, s.attention]));
  const leads = input.rankLeads ? await input.rankLeads(attention).catch(error => { errors.push(`lead-ranking-failed: ${error instanceof Error ? error.name : 'error'}`); return [] as string[]; }) : [];
  const leadRank = new Map(leads.map((k, i) => [k, i]));

  // 5. Reactions, leads first.
  const reactable = stories.filter(s => s.authors >= MIN_REACTION_AUTHORS)
    .sort((a, b) => (leadRank.get(a.key) ?? 1e9) - (leadRank.get(b.key) ?? 1e9) || b.attention - a.attention);
  if (model && !quotaBlocked) for (const s of reactable.slice(0, LIMITS.reactions)) {
    if (quotaBlocked) break;
    await deps.check?.();
    const story = storyBy.get(s.key)!;
    const result = await ask(() => storyReaction(model, story, s.matches.map(m => byId.get(m.post)!)));
    if (result) { s.reactions = result.reactions; s.reactionTrace = result.trace; }
  }

  // 6. Topics: rank, then summarize the top few (a failed summary yields to the next candidate).
  const candidates: TopicCandidate[] = unlinked.map(({ cluster, posts: ps }) => {
    const w = authorsOf(ps);
    return { id: cluster.id, posts: ps, authors: w.authors, weightedAuthors: w.attention, engagement: cluster.engagement, networks: cluster.networks,
      centroid: centroid(ps.map(p => units.get(p.id)).filter((v): v is Float64Array => !!v)) ?? [] };
  });
  const ranked = rankTopics(candidates, input.preferences);
  const topics: DigestTopic[] = [];
  let attempts = 0;
  if (model && !quotaBlocked) for (const c of ranked) {
    if (quotaBlocked || topics.length >= settings.topicsMax || attempts >= settings.topicsMax + LIMITS.topicAttempts) break;
    attempts++;
    await deps.check?.();
    const result = await ask(() => summarizeTopic(model, c));
    if (!result || 'error' in result) continue;
    topics.push({ id: c.id, title: result.title, summary: result.summary, networks: c.networks,
      counts: { posts: c.posts.length, authors: c.authors, networks: c.networks.length }, links: topicLinks(c.posts),
      score: Math.round(c.score * 1000) / 1000, reasons: c.reasons, centroid: round(c.centroid), trace: result.trace });
  }

  // 7. The editorial summary, about the provisional leads and the topics, when there is something social to say.
  const leadStories = (leads.length ? leads : stories.map(s => s.key)).slice(0, 3)
    .map(k => ({ key: k, story: storyBy.get(k), digest: stories.find(s => s.key === k) })).filter(l => l.story);
  let summary: SocialDigest['summary'] = null;
  if (settings.summary && (stories.some(s => s.reactions.length) || topics.length)) {
    await deps.check?.();
    const privateTexts = posts.filter(p => !p.quotable).map(p => p.text);
    summary = await editorialSummary(quotaBlocked ? undefined : model, summaryInput(
      leadStories.map(l => ({ title: l.story!.title, source: input.sources?.get(l.key) ?? '', reactions: l.digest?.reactions ?? [] })),
      topics), settings.summaryWords, input.style, privateTexts);
    if (summary.trace?.rejected['quota-exceeded'] && !quotaBlocked) {
      errors.push('quota-exceeded');
      quotaBlocked = true;
    }
  }

  // 8. The trace: only posts the digest refers to, text only where it may be shown.
  const referenced = new Set([...matches.keys(), ...clusters.flatMap(c => c.members)]);
  const digestPosts: Record<string, DigestPost> = {};
  for (const id of [...referenced].sort()) {
    const p = byId.get(id)!;
    digestPosts[id] = { id, network: p.network, handle: p.author.handle, ...(p.author.name ? { name: p.author.name } : {}), url: p.quotable ? p.url : null,
      text: p.quotable ? p.text.slice(0, 1000) : null, quotable: p.quotable, sensitive: p.sensitive,
      engagement: p.engagement, weight: p.weight, feeds: p.feeds };
  }
  const feedCounts = new Map<string, number>();
  for (const p of posts) for (const f of p.feeds) feedCounts.set(f, (feedCounts.get(f) ?? 0) + 1);
  const usage: ModelUsage = model?.usage ?? { calls: 0, inputTokens: 0, outputTokens: 0, byFeature: {} };
  return {
    version: 1, day: input.day, timezone: input.timezone, builtAt: (deps.now?.() ?? new Date()).toISOString(), settings,
    counts: { posts: posts.length, eligible: eligible.size, matched: matches.size, clustered: members.reduce((n, m) => n + m.length, 0),
      clusters: clusters.length, topics: topics.length, judged: matchResult.judged.length },
    feeds: input.feeds.map(f => ({ ...f, posts: feedCounts.get(f.id) ?? 0 })),
    posts: digestPosts, stories, clusters, topics, leads: leadStories.map(l => l.key), summary,
    judged: matchResult.judged, judgeCache: cache, usage, errors,
  };
}
