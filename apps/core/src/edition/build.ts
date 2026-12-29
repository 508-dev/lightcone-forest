import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { EnrichConfig } from '../enrich/config.ts';
import type { EnrichmentRow } from '../enrich/db.ts';
import { ensureThemeEmbeddings, normalizeTheme } from '../enrich/embedding.ts';
import { buildFeedbackUrl, type FeedbackAction, type LinkPayload } from '../links.ts';
import { renderEdition, domainOf, type EditionQuote, type EditionRenderInput, type LeftOutTally } from './render.ts';
import { loadEditionSettings } from './settings.ts';
import { editionName } from './day.ts';
import { loadPreferenceVectors } from './preferences.ts';
import {
  engagementFeatures,
  rankStories,
} from './score.ts';
import { allocateSections, scoreSections } from './sections.ts';
import { loadWindowItems, validateDay } from './window.ts';
import { canonicalUrl } from '../feeds/canonical.ts';
import { dayCandidate, groupDay, modelJudge } from './group-store.ts';
import type { StoryGroup } from './group.ts';
import type { DayCandidate } from './group-store.ts';
import { renderLead, renderBrief, renderedWords, type LeadStory, type BriefStory, type EditionSection, type SocialRender, type RenderReaction } from './render.ts';
import type { SocialSettings } from './settings.ts';
import { recheckSummary, summaryInput } from '../signals/summary.ts';
import { words } from '../signals/text.ts';
import type { SocialDigest } from '../signals/types.ts';
import { loadTopicMutes, matchingMute, editionTopicId, type TopicMute } from '../signals/mutes.ts';
import { loadQuotaExclusions, localDayBounds, quotasEnabled, type QuotaExclusionReason } from '../quotas.ts';
import { workspaceEmailVerified } from '../signup/verification.ts';
import { isDemoWorkspace } from '../instance/demo.ts';
import { SOCIAL_PLATFORMS, SOCIAL_PLATFORM_LABELS } from '../social/types.ts';

/** The day's social-signals digest, when the `signals` step finished. Any other status means none. */
export async function loadSocialDigest(db: Kysely<Database>, workspaceId: string, day: string): Promise<SocialDigest | null> {
  const row = (await sql<{ digest: SocialDigest }>`select digest from social_digest
    where workspace_id=${workspaceId} and day=${day} and status='done'`.execute(db)).rows[0];
  return row?.digest?.version === 1 ? row.digest : null;
}

const HN_SOURCE_KEY = 'hn:front';
const EDITION_KIND = 'daily';
const WORDS_PER_MINUTE = 230;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Yesterday in HN's UTC day convention (see bridges/hn). */
export function yesterdayUtc(now: Date = new Date()): string {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export interface StoryRow {
  source_id: string;
  source_title: string;
  section: string;
  is_hn: boolean;
  is_reddit?: boolean;
  permalink?: string | null;
  folder_order: number;
  published_at: Date;
  scope: string;
  id: string;
  source_item_id: string;
  type: string;
  url: string | null;
  title: string | null;
  points: number;
  comments: number;
  rank: number;
  /** M8: one source for coverage, and its display name (a newsletter is its sender). */
  source_key?: string;
  source_name?: string;
}

interface ResolvedStory {
  sourceId: string;
  sourceTitle: string;
  sourceKey: string;
  sourceName: string;
  section: string;
  isHn: boolean;
  isReddit: boolean;
  permalink: string;
  folderOrder: number;
  published: number;
  id: string;
  sourceItemId: string;
  rank: number;
  title: string;
  url: string;
  domain: string;
  type: string;
  points: number;
  comments: number;
  summary: string | null;
  keyPoints: string[];
  oneLine: string | null;
  postText: string | null;
  narrative: string;
  themes: string[];
  quotes: EditionQuote[];
  storyVec: number[] | null;
  themeVecs: Array<{ theme: string; vec: number[] }>;
  wayback: { url: string; timestamp: string } | null;
  fetchReason: string | null;
}

export async function loadListingId(db: Kysely<Database>, day: string): Promise<string | null> {
  const result = await sql<{ id: string }>`
    select l.id from listing l
    join source s on s.id = l.source_id
    where s.scope = 'shared' and s.key = ${HN_SOURCE_KEY} and l.key = ${`${HN_SOURCE_KEY}:${day}`}
  `.execute(db);
  return result.rows[0]?.id ?? null;
}

export async function loadStories(db: Kysely<Database>, listingId: string, workspaceId: string): Promise<StoryRow[]> {
  const result = await sql<StoryRow>`
    select i.id, i.source_item_id, i.type, i.url, i.title, i.source_id,
           'Hacker News' as source_title, 'Hacker News' as section, true as is_hn, -1 as folder_order,
           s.id::text as source_key, 'Hacker News' as source_name,
           coalesce(i.published_at,i.created_at) as published_at, s.scope,
           coalesce((i.engagement->>'points')::int, 0) as points,
           coalesce((i.engagement->>'comments')::int, 0) as comments,
           le.rank
    from listing_entry le
    join item i on i.id = le.item_id
    join source s on s.id = i.source_id
    join subscription sub on sub.source_id=s.id and sub.workspace_id=${workspaceId} and sub.ended_at is null
    where le.listing_id = ${listingId}
      and not (i.source_platform = any(${[...SOCIAL_PLATFORMS]}::text[]))
    order by le.rank
  `.execute(db);
  return result.rows;
}

/**
 * Each item's enrichments by kind, preferring a done row. With `embeddingModel`, an embedding made by
 * another model counts as done (the story is ready) but has no vector: vectors of different models are
 * never compared, so such a story simply lacks the meaning signals until it is re-embedded.
 */
export async function loadEnrichments(
  db: Kysely<Database>,
  itemIds: string[],
  embeddingModel?: string,
): Promise<Map<string, Map<string, EnrichmentRow>>> {
  const result = await sql<EnrichmentRow>`
    select e.id, e.item_id, e.kind, e.input_hash, e.prompt_version, e.model, e.status, e.output, e.error
    from enrichment e
    where e.item_id = any(${itemIds}::uuid[])
    order by (e.status='done') desc, (e.kind not in ('embedding','embedding_query') or e.model = ${embeddingModel ?? ''}) desc,
      e.updated_at desc, e.created_at desc, e.id
  `.execute(db);
  const byItem = new Map<string, Map<string, EnrichmentRow>>();
  for (const raw of result.rows) {
    const stale = embeddingModel !== undefined && (raw.kind === 'embedding' || raw.kind === 'embedding_query') && raw.model !== embeddingModel;
    const row = stale ? { ...raw, output: null } : raw;
    const kinds = byItem.get(row.item_id) ?? new Map<string, EnrichmentRow>();
    const existing = kinds.get(row.kind);
    if (!existing || (row.status === 'done' && existing.status !== 'done')) {
      kinds.set(row.kind, row);
    }
    byItem.set(row.item_id, kinds);
  }
  return byItem;
}

export function summaryOf(
  row: EnrichmentRow | undefined,
): { summary: string; key_points: string[]; one_line: string } | null {
  if (!row || row.status !== 'done' || row.output == null) return null;
  const output = row.output as { summary?: string; key_points?: string[]; one_line?: string };
  if (typeof output.summary !== 'string') return null;
  return {
    summary: output.summary,
    key_points: Array.isArray(output.key_points) ? output.key_points.filter((k) => typeof k === 'string') : [],
    one_line: typeof output.one_line === 'string' ? output.one_line : '',
  };
}

function discussionOf(
  row: EnrichmentRow | undefined,
): {
  narrative: string;
  themes: string[];
  pushback: string;
  corrections: string;
  quotes: EditionQuote[];
} | null {
  if (!row || row.status !== 'done' || row.output == null) return null;
  const output = row.output as {
    narrative?: string;
    themes?: string[];
    pushback?: string;
    corrections?: string;
    quotes?: Array<{ author?: string; text?: string; commentId?: string }>;
  };
  const themes = Array.isArray(output.themes) ? output.themes.filter((t) => typeof t === 'string') : [];
  const quotes = Array.isArray(output.quotes)
    ? output.quotes
        .filter((q) => q && typeof q.author === 'string' && typeof q.text === 'string' && typeof q.commentId === 'string')
        .map((q) => ({ author: q.author!, text: q.text!, commentId: q.commentId! }))
    : [];
  return {
    narrative: typeof output.narrative === 'string' ? output.narrative : '',
    themes,
    pushback: typeof output.pushback === 'string' ? output.pushback : '',
    corrections: typeof output.corrections === 'string' ? output.corrections : '',
    quotes,
  };
}

export function embeddingOf(row: EnrichmentRow | undefined): number[] | null {
  if (!row || row.status !== 'done' || row.output == null) return null;
  const embedding = (row.output as { embedding?: number[] }).embedding;
  return Array.isArray(embedding) && embedding.length > 0 ? embedding : null;
}

interface TraceEnrichment {
  id: string | null;
  model: string;
  promptVersion: string;
  status: string;
}

function traceOf(kinds: Map<string, EnrichmentRow> | undefined, kind: string): TraceEnrichment | null {
  const row = kinds?.get(kind);
  if (!row) return null;
  return { id: row.id, model: row.model, promptVersion: row.prompt_version, status: row.status };
}

/** Whether all expected enrichments for `stories` have a row yet. */
function allResolved(stories: StoryRow[], byItem: Map<string, Map<string, EnrichmentRow>>): boolean {
  for (const story of stories) {
    const kinds = byItem.get(story.id);
    const articleText = kinds?.get('article_text');
    if (articleText?.status === 'done' && !kinds?.has('article_summary')) return false;
    if (articleText?.status === 'done' && kinds?.has('article_summary') && !kinds?.has('embedding')) return false;
    if (story.comments > 0 && !kinds?.has('discussion_summary')) return false;
  }
  return true;
}

async function waitForEnrichments(
  db: Kysely<Database>,
  itemIds: string[],
  stories: StoryRow[],
  waitMs: number,
  embeddingModel: string,
): Promise<Map<string, Map<string, EnrichmentRow>>> {
  const deadline = Date.now() + waitMs;
  let byItem = await loadEnrichments(db, itemIds, embeddingModel);
  while (!allResolved(stories, byItem) && Date.now() < deadline) {
    await sleep(1000);
    byItem = await loadEnrichments(db, itemIds, embeddingModel);
  }
  return byItem;
}

async function resolveWorkspaceUser(db: Kysely<Database>, workspaceId: string): Promise<string | null> {
  const result = await sql<{ id: string }>`
    select u.id from app_user u
    join membership m on m.user_id = u.id
    where m.workspace_id = ${workspaceId}
    order by (m.role = 'owner') desc, u.created_at asc
    limit 1
  `.execute(db);
  return result.rows[0]?.id ?? null;
}

function storyOf(
  story: StoryRow,
  kinds: Map<string, EnrichmentRow> | undefined,
  themeVecByItem: Map<string, Array<{ theme: string; vec: number[] }>>,
): ResolvedStory {
  const articleSummary = summaryOf(kinds?.get('article_summary'));
  const discussion = (story.is_hn && story.scope === 'shared') || story.is_reddit ? discussionOf(kinds?.get('discussion_summary')) : null;
  const articleText = kinds?.get('article_text')?.output as
    | { text?: string; excerpt?: string; wayback?: { url: string; timestamp: string }; fetchReason?: string }
    | null
    | undefined;
  const postText =
    story.type === 'note' ? (articleText?.excerpt ?? articleText?.text ?? null) : null;
  const url = story.url ?? (story.is_hn ? `https://news.ycombinator.com/item?id=${story.source_item_id}` : '');

  return {
    sourceId: story.source_id, sourceTitle: story.source_title, section: story.section,
    sourceKey: story.source_key ?? story.source_id, sourceName: story.is_hn ? 'Hacker News' : story.source_name ?? story.source_title,
    isHn: story.is_hn, isReddit: !!story.is_reddit, permalink: story.permalink ?? '', folderOrder: story.folder_order, published: new Date(story.published_at).getTime(),
    id: story.id,
    sourceItemId: story.source_item_id,
    rank: story.rank,
    title: story.title ?? '',
    url,
    domain: domainOf(url),
    type: story.type,
    points: story.points,
    comments: story.comments,
    summary: articleSummary?.summary ?? null,
    keyPoints: articleSummary?.key_points ?? [],
    oneLine: articleSummary?.one_line ?? null,
    postText,
    narrative: discussion?.narrative ?? '',
    themes: discussion?.themes ?? [],
    quotes: discussion?.quotes ?? [],
    storyVec: embeddingOf(kinds?.get('embedding')),
    themeVecs: themeVecByItem.get(story.id) ?? [],
    wayback: articleText?.wayback ?? null,
    fetchReason: ['blocked by robots.txt; used feed content', 'blocked by robots.txt; used archived copy']
      .includes(articleText?.fetchReason ?? '') ? articleText!.fetchReason! : null,
  };
}

/** The first sentence of a text, or the empty string. */
function firstSentence(text: string): string {
  const match = text.match(/^.*?[.!?](?:\s|$)/);
  return match ? match[0].trim() : '';
}

/**
 * The brief line for a story: its `one_line` when present, else the first
 * sentence of the discussion narrative, else the title. Never empty, so the
 * edition never renders a placeholder.
 */
function briefLine(story: ResolvedStory): string {
  if (story.oneLine && story.oneLine.trim()) return story.oneLine.trim();
  const sentence = firstSentence(story.narrative);
  if (sentence) return sentence;
  return story.title;
}

/** A story is eligible to be a lead only when it has an article summary (a text
 * post counts when its own text was summarized). */
function leadEligible(story: ResolvedStory): boolean {
  return story.summary != null && story.summary.trim().length > 0;
}

function feedbackPayload(
  workspaceId: string,
  userId: string,
  action: FeedbackAction,
  target: string,
  day: string,
): LinkPayload {
  return {
    workspace: workspaceId,
    user: userId,
    action,
    target,
    edition: day,
    exp: Math.floor(Date.now() / 1000) + 60 * 24 * 3600,
  };
}

const NETWORK_NAME: Record<string,string> = SOCIAL_PLATFORM_LABELS;

/** The lead's reactions, minus any network switched off since the digest was built. */
function leadReactions(story: SocialDigest['stories'][number] | undefined, social: SocialSettings): RenderReaction[] {
  return (story?.reactions ?? []).filter(r=>social.enabled[r.network]).map(r=>({network:NETWORK_NAME[r.network]!,gist:r.gist,stance:r.stance,
    quotes:r.quotes.map(q=>({text:q.text,handle:q.handle,url:q.url}))}));
}

/**
 * The topics to show under the current network switches, minus topics close to a mute: counts and networks
 * recomputed from the members on networks still switched on. Mutes hide topics only; they never rank.
 */
function shownTopics(digest: SocialDigest, social: SocialSettings, mutes: TopicMute[] = []) {
  return digest.topics.filter(t=>t.networks.some(n=>social.enabled[n]) && !matchingMute(t.centroid,mutes,social.muteThreshold)).slice(0,social.topicsMax).map(t=>{
    const members=(digest.clusters.find(c=>c.id===t.id)?.members ?? []).map(id=>digest.posts[id]).filter(p=>p && social.enabled[p.network]);
    const all=!members.length;
    return {...t,networks:t.networks.filter(n=>social.enabled[n]),
      counts:all?t.counts:{posts:members.length,authors:new Set(members.map(p=>`${p!.network}:${p!.handle}`)).size,networks:new Set(members.map(p=>p!.network)).size}};
  });
}
/** Which of the digest's topics a mute hid, for the trace. */
function mutedTopics(digest: SocialDigest | null, mutes: TopicMute[], threshold: number) {
  return (digest?.topics ?? []).flatMap(t=>{const m=matchingMute(t.centroid,mutes,threshold);
    return m?[{title:t.title,mute:m.mute.title,similarity:Number(m.similarity.toFixed(3))}]:[];});
}
export interface EditionTopicRow { id: string; title: string; centroid: number[] }

/**
 * The topics block, and the stored summary until the build re-checks it against the rendered edition.
 * Topic links name an edition_topic id (title and centroid kept apart from the digest, so a rebuild never
 * breaks them); `snapshots` collects the rows to store with the edition.
 */
function socialRender(digest: SocialDigest | null, social: SocialSettings, link: (action: FeedbackAction, target: string) => string,
  mutes: TopicMute[], topicId: (title: string, centroid: number[]) => string, snapshots: EditionTopicRow[]): SocialRender | undefined {
  if (!digest) return undefined;
  const topics = shownTopics(digest,social,mutes).map(t=>{
    const id=t.centroid.length?topicId(t.title,t.centroid):t.id;
    if (t.centroid.length) snapshots.push({id,title:t.title,centroid:t.centroid});
    return {title:t.title,summary:t.summary,people:t.counts.authors,posts:t.counts.posts,networks:t.networks.map(n=>NETWORK_NAME[n]!),
      links:t.links.filter(l=>social.enabled[digest.posts[l.postId]?.network ?? 'bluesky']).map(l=>({text:l.text,handle:l.handle,url:l.url})),
      likeHref:link('like_topic',id),lessHref:link('less_topic',id),muteHref:t.centroid.length?link('mute_topic',id):''};
  });
  return {summary:social.summary ? digest.summary?.text || null : null,topics};
}

/** Where a story came from, as the signals step names it. */
function sourceName(story: {isHn:boolean;isReddit?:boolean;section:string;sourceTitle?:string}): string {
  return story.isHn?'Hacker News':story.isReddit?'Reddit':story.section==='Newsletters'?'Newsletters':story.sourceTitle ?? '';
}

/** What the edition trace keeps of the digest: enough to answer "why is this here?" as built. */
function socialTrace(digest: SocialDigest | null) {
  if (!digest) return null;
  const post = (id: string) => { const p = digest.posts[id]; return p ? {id,network:p.network,handle:p.handle,text:p.quotable?p.text:null,url:p.quotable?p.url:null} : {id}; };
  return {builtAt:digest.builtAt,counts:digest.counts,settings:digest.settings,feeds:digest.feeds,usage:digest.usage,errors:digest.errors,
    summary:digest.summary,leads:digest.leads,judged:digest.judged,
    topics:digest.topics.map(({centroid:_c,...t})=>t),
    clusters:digest.clusters.map(c=>({id:c.id,size:c.members.length,authors:c.authors,networks:c.networks,engagement:c.engagement,
      centroidStory:c.centroidStory ?? null,linkedStory:c.linkedStory ?? null,
      top:[...c.members].sort((a,b)=>(digest.posts[b]?.engagement ?? 0)-(digest.posts[a]?.engagement ?? 0)).slice(0,5).map(post)}))};
}

type DigestStory = SocialDigest['stories'][number];
const codepoint = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
/** A group's social story: one member's as is, or the union of several, counted by distinct authors. */
export function groupSocial(stories: DigestStory[], digest: SocialDigest): DigestStory | undefined {
  if (stories.length <= 1) return stories[0];
  const matches = [...new Map(stories.flatMap(s=>s.matches).map(m=>[m.post,m])).values()];
  const weight = new Map<string,number>();
  for (const m of matches) {
    const p = digest.posts[m.post]; if (!p) continue;
    const author = `${p.network}:${p.handle}`;
    weight.set(author,Math.max(weight.get(author) ?? 0,p.weight));
  }
  // Reactions are model prose about one story's posts; they can't be merged, so the strongest member's are kept.
  const strongest = [...stories].sort((a,b)=>b.attention-a.attention || codepoint(a.key,b.key))[0]!;
  return {...strongest,itemIds:[...new Set(stories.flatMap(s=>s.itemIds))],matches,authors:weight.size,
    attention:[...weight.values()].reduce((a,b)=>a+b,0),networks:[...new Set(stories.flatMap(s=>s.networks))].sort()};
}

/** A source's own page for an item: the HN discussion, the Reddit thread, else the item's link. */
function ownUrl(story: ResolvedStory): string {
  return story.isHn ? `https://news.ycombinator.com/item?id=${story.sourceItemId}` : story.isReddit ? story.permalink || story.url : story.url;
}

/** Best score first; equal scores by source title, then item id, in codepoint order (stable across builds and machines). */
export const representativeOrder = (score: (id: string) => number) => (a: {id:string;sourceTitle:string}, b: {id:string;sourceTitle:string}) =>
  score(b.id)-score(a.id) || codepoint(a.sourceTitle,b.sourceTitle) || codepoint(a.id,b.id);

/**
 * A group as one story: the best-scoring member leads (equal scores: source title, then id, in codepoint
 * order), and every other source is linked once, to its own best-scoring item.
 */
function representativeOf(group: StoryGroup<DayCandidate>, byId: Map<string,ResolvedStory>, scores: Map<string,{score:number}>) {
  const members = group.items.map(i=>byId.get(i.id)!).sort(representativeOrder(id=>scores.get(id)!.score));
  const representative = members[0]!;
  const others = new Map<string,ResolvedStory>();
  for (const m of members) if (m.sourceKey!==representative.sourceKey && !others.has(m.sourceKey)) others.set(m.sourceKey,m);
  const alsoCovered = [...others.values()].map(m=>({source:m.sourceName,url:ownUrl(m)}));
  return {...representative,group,alsoCovered,alsoIn:alsoCovered.map(a=>a.source),coverage:group.sources,
    duplicates:members.slice(1).map(m=>m.id)};
}

/** Why a story the edition didn't show was left out, in reason codes the left-out page words plainly. */
export type LeftOutReason =
  | { reason: 'didnt_fit'; rank: number; score: number; cut: number | null }
  | { reason: 'not_ready'; rank: number; score: number; cut: number | null; text: string; summary: string }
  | { reason: 'lowered'; rank: number; score: number; cut: number; without: number; preferences: string[] };
export type HeldBackReason = 'over_newsletter_limit' | 'over_capture_limit' | 'over_model_token_limit';
export interface HeldBackItem {
  itemId: string; title: string; sender: string; section: string; reason: HeldBackReason;
}
const HELD_REASON: Record<QuotaExclusionReason, HeldBackReason> = {
  newsletters: 'over_newsletter_limit', captures: 'over_capture_limit', model_tokens: 'over_model_token_limit',
};
const round3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * The cut is the lowest score shown in the story's section (else anywhere). Feedback "lowered" a story when
 * its less-like-this terms are negative and, without them, it would have scored at or above that cut.
 * "Not ready": its article text or summary was missing or failed when the edition was built.
 */
function leftOutReasons(ranked: Array<{id:string;score:number;reasons:string[];features:{storySimilarity:number;themeSimilarity:number}}>,
  byId: Map<string,{section:string;summary:string|null}>, decision: Map<string,string>, weights: {storySimilarity:number;themeSimilarity:number},
  byItem: Map<string,Map<string,EnrichmentRow>>) {
  const rank = new Map<string,number>(), counts = new Map<string,number>(), cuts = new Map<string,number>();
  for (const s of ranked) {
    const section = byId.get(s.id)!.section;
    counts.set(section,(counts.get(section) ?? 0)+1); rank.set(s.id,counts.get(section)!);
    if (decision.has(s.id)) cuts.set(section,Math.min(cuts.get(section) ?? Infinity,s.score));
  }
  const anywhere = Math.min(...cuts.values());
  const reasons = new Map<string,LeftOutReason>();
  for (const s of ranked) {
    if (decision.has(s.id)) continue;
    const story = byId.get(s.id)!;
    const cut = cuts.get(story.section) ?? (Number.isFinite(anywhere) ? anywhere : null);
    const feedback = s.features.storySimilarity*weights.storySimilarity+s.features.themeSimilarity*weights.themeSimilarity;
    const base = {rank:rank.get(s.id)!,score:round3(s.score),cut:cut===null?null:round3(cut)};
    const status = (kind: string) => {
      const row = byItem.get(s.id)?.get(kind);
      return kind === 'article_text' && (row?.error === 'site opted out' || row?.error === 'blocked by robots.txt')
        ? row.error : row?.status ?? 'missing';
    };
    if (feedback<0 && cut!==null && s.score-feedback>=cut) reasons.set(s.id,{...base,reason:'lowered',cut:round3(cut),without:round3(s.score-feedback),
      preferences:s.reasons.filter(r=>r.startsWith('avoids '))});
    else if (!story.summary?.trim()) reasons.set(s.id,{...base,reason:'not_ready',text:status('article_text'),summary:status('article_summary')});
    else reasons.set(s.id,{...base,reason:'didnt_fit'});
  }
  return {rank,reasons};
}

/** What "Why these stories?" shows of a group: each member, the tier that joined it, the similarity and any model answer. */
function groupTrace(group: StoryGroup<DayCandidate>, byId: Map<string,ResolvedStory>) {
  if (group.items.length<2) return null;
  return {key:group.key,sources:group.sources,members:group.joins.map(j=>{const m=byId.get(j.itemId)!;return {
    itemId:j.itemId,title:m.title,source:m.sourceName,url:ownUrl(m),tier:j.tier,with:j.with,similarity:j.similarity,titleOverlap:j.titleOverlap,
    ...(j.answer!==undefined?{answer:j.answer,cached:j.cached}:{})};})};
}

export interface BuildEditionOptions {
  /** Reviewed-interest simulation only; used exclusively by a dry run. */
  preferenceOverride?: import('./score.ts').PreferenceVectors;
  /** Read only: cached enrichments, no model calls, tokens or edition writes. */
  dryRun?: boolean;
  /** Called before each model question; may throw to stop the build. */
  check?: () => Promise<void>;
  /** Aborts a model request or a wait for a model slot (Stop). */
  signal?: AbortSignal;
  waitMs: number;
  linkSecret: string;
  publicBaseUrl: string;
  enrichConfig: EnrichConfig;
  /** The social digest to use; undefined loads the day's finished digest, null builds without social signals. */
  socialDigest?: SocialDigest | null;
  /** Social attention by item id, overriding the digest (the signals step's provisional lead ranking). */
  socialAttention?: Map<string, number>;
}

export interface BuildEditionResult {
  editionId: string | null;
  html?: string;
  /** Dry runs only: the trace a saved edition would store. */
  trace?: unknown;
  storyCount: number;
  wordCount: number;
  models: string[];
  /** Item ids of the leads, in order. */
  leadIds: string[];
  /** Stored personal items left out over a daily quota (newsletters, captures or model tokens). */
  overLimit?: number;
}

/** Words of frame (stats line, "At a glance", the "Front page" and "In brief" headings and counts) that only an edition with stories carries. */
const FRAME_WORDS = 18;

export async function buildEditionForWorkspace(
  db: Kysely<Database>, workspaceId: string, day: string, opts: BuildEditionOptions,
): Promise<BuildEditionResult | null> {
  validateDay(day);
  // Unverified accounts get no editions, whether the build is manual, scheduled or from the CLI.
  if (!opts.dryRun && !await workspaceEmailVerified(db, workspaceId)) return null;
  const settings = await loadEditionSettings(db, workspaceId);
  const quotasOn = !(await isDemoWorkspace(db, workspaceId)) && await quotasEnabled(db);
  const currentDay = localDayBounds(settings.timezone).day;
  const listingId = await loadListingId(db, day);
  const allHn = listingId ? await loadStories(db, listingId, workspaceId) : [];
  const allWindow = await loadWindowItems(db,workspaceId,day,settings.timezone,{includeHeld:true});
  const exclusions = quotasOn
    ? await loadQuotaExclusions(db, workspaceId, [...allHn.map(s=>s.id), ...allWindow.map(i=>i.id)], { day, currentDay, timezone: settings.timezone })
    : new Map<string, QuotaExclusionReason>();
  const heldBack: HeldBackItem[] = [];
  for (const item of allWindow) {
    const reason = exclusions.get(item.id);
    if (!reason) continue;
    heldBack.push({
      itemId: item.id, title: item.title ?? '(untitled)', sender: item.source_name,
      section: item.source_platform === 'reddit' ? 'Reddit' : item.source_platform === 'email' ? 'Newsletters' : item.folder || 'Feeds',
      reason: HELD_REASON[reason],
    });
  }
  const hn = allHn.filter(s => !exclusions.has(s.id));
  const window = allWindow.filter(i => !exclusions.has(i.id));
  const stories: StoryRow[] = [...hn,...window.map(i=>({...i,source_title:i.source_title,
    section:i.source_platform==='reddit'?'Reddit':i.source_platform==='email'?'Newsletters':i.folder || 'Feeds',
    is_hn:false,is_reddit:i.source_platform==='reddit',rank:0}))];
  if (!stories.length && !heldBack.length) return null;
  const byItem = await waitForEnrichments(db, stories.map(s=>s.id), stories, opts.dryRun ? 0 : opts.waitMs, opts.enrichConfig.embedding.model);
  const userId = await resolveWorkspaceUser(db,workspaceId);
  const allThemes = hn.flatMap(s=>discussionOf(byItem.get(s.id)?.get('discussion_summary'))?.themes ?? []);
  const themeEmbeddings = await ensureThemeEmbeddings(db,allThemes,opts.enrichConfig,opts.dryRun,opts.signal);
  const themeVecByItem = new Map(hn.map(s=>[s.id,
    (discussionOf(byItem.get(s.id)?.get('discussion_summary'))?.themes ?? [])
      .map(theme=>({theme,vec:themeEmbeddings.get(normalizeTheme(theme))}))
      .filter((t): t is {theme:string;vec:number[]}=>t.vec!=null)]));
  const resolved = stories.map(s=>storyOf(s,byItem.get(s.id),themeVecByItem));
  // M8: the same news event from several sources is one story. A dry run asks no model; it uses cached answers.
  const judgeCfg = opts.enrichConfig.articleSummary;
  const grouping = await groupDay(db,workspaceId,stories.map(s=>dayCandidate(s,byItem.get(s.id))),{settings:settings.grouping,
    judge:opts.dryRun?undefined:modelJudge(db,workspaceId,judgeCfg,!opts.dryRun,opts.signal),check:opts.check,signal:opts.signal,record:!opts.dryRun,model:judgeCfg.model});
  const groupOf = new Map(grouping.groups.flatMap(g=>g.items.map(i=>[i.id,g] as const)));
  const sectionEngagement = new Map<string,number>();
  for (const group of [hn, stories.filter(s=>s.is_reddit)]) {
    const values = engagementFeatures(group);
    group.forEach((s,i)=>sectionEngagement.set(s.id,values[i]!));
  }
  const preferences = opts.dryRun && opts.preferenceOverride ? opts.preferenceOverride : await loadPreferenceVectors(db,workspaceId,opts.enrichConfig,opts.dryRun,undefined,opts.signal);
  const scored = scoreSections(resolved.map(s=>({id:s.id,section:s.section,isHn:s.isHn,useEngagement:s.isHn || s.isReddit,
    published:s.published,coverage:groupOf.get(s.id)!.sources,canonicalKey:groupOf.get(s.id)!.key,title:s.title ?? '',
    engagement:sectionEngagement.get(s.id) ?? 0,vectors:{storyVec:s.storyVec,themes:s.themeVecs}})),preferences,{
      weights:settings.weights,minSimilarity:settings.minSimilarity,sectionWeights:settings.sectionWeights,coverageWeight:settings.coverageWeight,
    });
  // Social attention: distinct authors who engaged, weighted by feed weight, log-scaled to the day's maximum.
  const digest = opts.socialAttention ? null : opts.socialDigest === undefined ? await loadSocialDigest(db,workspaceId,day) : opts.socialDigest;
  // A group's reactions are the union of its members', counted by distinct authors.
  const digestBy = new Map((digest?.stories ?? []).flatMap(s=>s.itemIds.map(id=>[id,s] as const)));
  const socialOf = new Map(grouping.groups.map(g=>[g.key,digest?groupSocial([...new Set(g.items.map(i=>digestBy.get(i.id)).filter(s=>!!s))],digest):undefined]));
  const groupAttention = (id: string) => opts.socialAttention ? Math.max(0,...groupOf.get(id)!.items.map(i=>opts.socialAttention!.get(i.id) ?? 0))
    : socialOf.get(groupOf.get(id)!.key)?.attention ?? 0;
  const attention = new Map(resolved.map(s=>[s.id,groupAttention(s.id)]));
  const maxAttention = Math.max(0,...attention.values());
  for (const s of scored) {
    const value = attention.get(s.id) ?? 0;
    const feature = maxAttention>0 ? Math.log1p(value)/Math.log1p(maxAttention) : 0;
    (s.features as Record<string,number>).social = feature;
    if (value>0) {
      s.score += feature*settings.socialWeight;
      s.reasons.push(`social: ${socialOf.get(groupOf.get(s.id)!.key)?.authors ?? Math.round(value)} people you follow (weighted ${value.toFixed(2)}, +${(feature*settings.socialWeight).toFixed(2)})`);
    }
  }
  const scores = new Map(scored.map(s=>[s.id,s]));
  const storyById = new Map(resolved.map(s=>[s.id,s]));
  const representatives = grouping.groups.map(g=>representativeOf(g,storyById,scores));
  const byId = new Map(representatives.map(s=>[s.id,s]));
  const ranked = rankStories(representatives.map(s=>scores.get(s.id)!),
    s=>({canonicalKey:canonicalUrl(byId.get(s.id)!.url) ?? s.id,title:byId.get(s.id)!.title ?? '',id:s.id}));
  const defaultOrder = [...new Set([...representatives].sort((a,b)=>
    (a.isHn?-1:a.section==='Newsletters'?1:0)-(b.isHn?-1:b.section==='Newsletters'?1:0) || a.folderOrder-b.folderOrder
  ).map(s=>s.section))];
  const sectionOrder = [...new Set([...settings.sectionOrder,...defaultOrder])].filter(n=>defaultOrder.includes(n));
  const link = (action:FeedbackAction,target:string) => userId && !opts.dryRun ? buildFeedbackUrl(opts.publicBaseUrl,opts.linkSecret,
    feedbackPayload(workspaceId,userId,action,target,day)) : '';
  // Mutes are compared with the digest's topic centroids only when both come from the same embedding model.
  const mutes = digest?.embeddingModel === opts.enrichConfig.embedding.model
    ? await loadTopicMutes(db,workspaceId,opts.enrichConfig,!!opts.dryRun,settings.social.textMuteThreshold) : [];
  const snapshots: EditionTopicRow[] = [];
  const social = socialRender(digest,settings.social,link,mutes,(title,centroid)=>editionTopicId(workspaceId,day,title,centroid),snapshots);
  const leadById = new Map<string,LeadStory>(); const briefById = new Map<string,BriefStory>();
  for (const story of representatives) {
    leadById.set(story.id,{
      itemId:story.id,section:story.section,rank:story.rank,title:story.title,url:story.url,domain:story.domain,points:story.points,comments:story.comments,
      discussionUrl:story.isHn?`https://news.ycombinator.com/item?id=${story.sourceItemId}`:story.permalink,
      summary:story.summary ?? '',keyPoints:story.keyPoints,narrative:story.narrative,quotes:story.quotes.slice(0,2),
      likeHref:link('like_story',story.id),lessHref:link('less_story',story.id),
      themeLinks:story.themeVecs.map(t=>({theme:t.theme,likeHref:link('like_theme',t.theme),lessHref:link('less_theme',t.theme)})),
      archived:story.wayback!=null,isHn:story.isHn,isReddit:story.isReddit,sourceTitle:story.sourceTitle,alsoIn:story.alsoIn,
      reactions:leadReactions(socialOf.get(story.group.key),settings.social),
      alsoCovered:story.alsoCovered,widely:story.coverage>=settings.widelyCovered?story.coverage:undefined,anchor:`story-${story.id}`,
    });
    briefById.set(story.id,{itemId:story.id,title:story.title,url:story.url,domain:story.domain,points:story.points,oneLine:briefLine(story),
      likeHref:link('like_story',story.id),lessHref:link('less_story',story.id),isHn:story.isHn,sourceTitle:story.sourceTitle,alsoIn:story.alsoIn,
      alsoCovered:story.alsoCovered,widely:story.coverage>=settings.widelyCovered?story.coverage:undefined,anchor:`story-${story.id}`});
  }
  const models=[...new Set(stories.flatMap(s=>[...(byItem.get(s.id)?.values() ?? [])]
    .filter(e=>e.status==='done'&&e.model!=='readability'&&e.model!=='newsletter-blurb').map(e=>e.model)))];
  // The edition's id is needed for its "What was left out" link: an existing edition keeps its id on rebuild.
  const editionId = opts.dryRun ? null : (await sql<{id:string}>`select id from edition where workspace_id=${workspaceId}
    and kind=${EDITION_KIND} and period=${day}`.execute(db)).rows[0]?.id ?? randomUUID();
  const leftOutHref = editionId ? `${opts.publicBaseUrl.replace(/\/+$/,'')}/editions/${editionId}/left-out` : '';
  // A full tally, so the colophon never renders longer than reserved (it is not counted against the budget).
  let leftOut: NonNullable<EditionRenderInput['leftOut']> = {count:1,href:leftOutHref,tally:{lowered:1,notReady:1,grouped:1,didntFit:1,held:1}};
  const render = (leads:LeadStory[],sections:EditionSection[],storyCount:number,minutes:number) => renderEdition({
    day,leads,sections,briefs:[],omittedCount:0,models,style:settings.style,showThemeLinks:settings.showThemeLinks,storyCount,minutes,social,leftOut});
  // Reserve headers, model footer and every section's possible overflow before allocating body words.
  const envelope = sectionOrder.map(name=>({name,briefs:[],omittedCount:1,isHn:name==='Hacker News'}));
  // The frame an edition with stories has and an empty one lacks: the stats line, "At a glance" and the headings of the front page and In brief.
  const overhead=renderedWords(render([],envelope,0,1))+FRAME_WORDS;
  const budgetItems=ranked.map(s=>({id:s.id,section:byId.get(s.id)!.section,leadEligible:leadEligible(byId.get(s.id)!),
    leadWords:renderedWords(renderLead(leadById.get(s.id)!,settings.style,settings.showThemeLinks)),
    briefWords:renderedWords(renderBrief(briefById.get(s.id)!))}));
  const allocation=allocateSections(budgetItems,{wordBudget:Math.max(0,settings.wordBudget-overhead),maxLeads:settings.maxLeads,sectionOrder});
  const leads=allocation.leads.map(i=>leadById.get(i.id)!);
  // The summary was written before the build, about provisional leads: check it against this edition.
  const summaryCheck = social && digest?.summary && settings.social.summary ? recheckSummary(digest.summary, summaryInput(
    allocation.leads.map(i=>{const story=byId.get(i.id)!;const ds=socialOf.get(story.group.key);
      return {title:story.title,source:sourceName(story),reactions:(ds?.reactions ?? []).filter(r=>settings.social.enabled[r.network])};}),
    shownTopics(digest,settings.social,mutes)),
    // No longer than the stored summary, whose length the word budget reserved.
    Math.min(settings.social.summaryWords,words(digest.summary.text))) : null;
  if (social) social.summary = summaryCheck?.text ?? null;
  const sections=sectionOrder.map(name=>({name,isHn:name==='Hacker News',
    briefs:allocation.briefs.filter(i=>i.section===name).map(i=>briefById.get(i.id)!),
    omittedCount:allocation.omitted.filter(i=>i.section===name).length}));
  // Every candidate the edition doesn't show as its own story: the omitted, and the members grouped into another.
  const decision = new Map([...allocation.leads.map(i=>[i.id,'lead'] as const),...allocation.briefs.map(i=>[i.id,'brief'] as const)]);
  const why = leftOutReasons(ranked,byId,decision,settings.weights,byItem);
  const grouped = representatives.reduce((n,r)=>n+r.duplicates.length,0);
  const omittedReasons = allocation.omitted.map(i=>why.reasons.get(i.id)?.reason);
  const tally:LeftOutTally = {lowered:omittedReasons.filter(r=>r==='lowered').length,notReady:omittedReasons.filter(r=>r==='not_ready').length,
    grouped,didntFit:omittedReasons.filter(r=>r!=='lowered'&&r!=='not_ready').length,held:heldBack.length};
  leftOut = {count:allocation.omitted.length+grouped+heldBack.length,href:leftOutHref,tally};
  // If even headings exceed a tiny budget, retain only the section headers that fit.
  const storyCount=allocation.leads.length+allocation.briefs.length;
  let html=render(leads,sections,storyCount,1);
  while (renderedWords(html)>settings.wordBudget && sections.length && !sections.at(-1)!.briefs.length) {
    sections.pop();html=render(leads,sections,storyCount,1);
  }
  const totalWords=renderedWords(html);
  const minutes=Math.max(1,Math.ceil(totalWords/WORDS_PER_MINUTE));
  html=render(leads,sections,storyCount,minutes);
  const trace={weights:settings.weights,sectionWeights:settings.sectionWeights,sectionOrder,coverageWeight:settings.coverageWeight,
    minSimilarity:settings.minSimilarity,wordBudget:settings.wordBudget,wordCount:totalWords,minutes,
    dedupeHits:resolved.length-representatives.length,socialWeight:settings.socialWeight,social:digest?{...socialTrace(digest),summaryCheck,muted:mutedTopics(digest,mutes,settings.social.muteThreshold)}:null,
    grouping:{settings:settings.grouping,widelyCovered:settings.widelyCovered,stats:grouping.stats,errors:grouping.errors,
      questions:grouping.questions.map(q=>({...q,titleA:storyById.get(q.a)?.title ?? '',titleB:storyById.get(q.b)?.title ?? ''}))},
    leftOutCount:leftOut.count,
    ...(heldBack.length?{heldBack}:{}),
    grouped:representatives.flatMap(r=>r.duplicates.map(id=>{const m=storyById.get(id)!;const join=r.group.joins.find(j=>j.itemId===id);return {
      itemId:id,title:m.title,url:ownUrl(m),gist:m.oneLine ?? null,source:m.sourceName,section:m.section,score:scores.get(id)!.score,
      groupedInto:r.id,groupedIntoTitle:r.title,groupedIntoShown:decision.has(r.id),tier:join?.tier ?? null,similarity:join?.similarity ?? null};})),
    stories:ranked.map(s=>{const story=byId.get(s.id)!;const kinds=byItem.get(s.id);const ds=socialOf.get(story.group.key);return {
      itemId:s.id,sourceItemId:story.sourceItemId,title:story.title,sourceTitle:story.sourceTitle,section:story.section,
      url:ownUrl(story),gist:story.oneLine ?? null,source:story.sourceName,sectionRank:why.rank.get(s.id) ?? null,leftOut:why.reasons.get(s.id) ?? null,fetchReason:story.fetchReason,
      rank:story.rank,articleText:traceOf(kinds,'article_text'),articleSummary:traceOf(kinds,'article_summary'),
      discussionSummary:traceOf(kinds,'discussion_summary'),embedding:traceOf(kinds,'embedding'),
      score:s.score,features:s.features,preferences:s.details,decision:decision.get(s.id) ?? 'omitted',reasons:s.reasons,
      alsoIn:story.alsoIn,coverage:story.coverage,duplicates:story.duplicates,group:groupTrace(story.group,storyById),
      social:ds?{authors:ds.authors,attention:ds.attention,networks:ds.networks,
        matches:ds.matches.map(m=>({...m,network:digest!.posts[m.post]?.network,handle:digest!.posts[m.post]?.handle,text:digest!.posts[m.post]?.text ?? null})),
        reactions:ds.reactions,reactionTrace:ds.reactionTrace ?? null}:null,
    };})};
  const title=editionName(EDITION_KIND,day,null);
  if (opts.dryRun) {
    // This is our escaped renderer output, not source HTML. Preview links are
    // plain text, including quotes and story links; no tokens were minted.
    html = html.replace(/<a\b[^>]*>([\s\S]*?)<\/a>/g, '$1');
    return {editionId:null,html,trace,storyCount,wordCount:totalWords,models,leadIds:allocation.leads.map(i=>i.id),
      ...(heldBack.length?{overLimit:heldBack.length}:{})};
  }
  // Topic links stay valid across rebuilds: keep every topic an edition linked to (never overwritten).
  for (const t of snapshots) await sql`insert into edition_topic(id,workspace_id,day,title,centroid,embedding_model)
    values (${t.id},${workspaceId},${day},${t.title.slice(0,500)},${`{${t.centroid.map(Number).join(',')}}`}::real[],${digest?.embeddingModel ?? null})
    on conflict (id) do nothing`.execute(db);
  const editionData: EditionRenderInput = {
    day, leads, sections, briefs: [], omittedCount: 0, models, style: settings.style,
    showThemeLinks: settings.showThemeLinks, storyCount, minutes, social, leftOut,
  };
  const result=await sql<{id:string}>`insert into edition(id,workspace_id,kind,period,title,html,trace,data)
    values (${editionId},${workspaceId},${EDITION_KIND},${day},${title},${html},${JSON.stringify(trace)},${JSON.stringify(editionData)}::jsonb)
    on conflict(workspace_id,kind,period) do update set title=excluded.title,html=excluded.html,trace=excluded.trace,data=excluded.data,updated_at=now()
    returning id`.execute(db);
  return {editionId:result.rows[0]!.id,storyCount,wordCount:totalWords,models,leadIds:allocation.leads.map(i=>i.id),
    ...(heldBack.length?{overLimit:heldBack.length}:{})};
}

export interface BuildDayResult { workspaces: number; editions: BuildEditionResult[] }
export async function buildEditionsForDay(db:Kysely<Database>,day:string,opts:BuildEditionOptions):Promise<BuildDayResult> {
  const workspaces=await sql<{id:string}>`select w.id from workspace w where
    exists(select 1 from subscription sub where sub.workspace_id=w.id and sub.ended_at is null)
    or exists(select 1 from source s where s.owner_workspace_id=w.id and s.platform in ('email','reddit'))`.execute(db);
  const editions:BuildEditionResult[]=[];
  for(const workspace of workspaces.rows) {const built=await buildEditionForWorkspace(db,workspace.id,day,opts);if(built) editions.push(built);}
  return {workspaces:workspaces.rows.length,editions};
}
