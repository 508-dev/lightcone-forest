import { html, join, raw, type Html } from './html.ts';
import { SOCIAL_PLATFORM_LABELS } from '../../social/types.ts';

/**
 * "Why is this here?": one story's entry in an edition's trace, told in this order.
 * 1. A short paragraph of reasons, in words.
 * 2. "How it scored": a ledger whose rows add up to the score.
 * 3. The sources it was merged from, and what the people you follow said.
 * 4. The raw trace, last, in a nested "Technical trace".
 * No item id and no long float appears before the raw trace.
 */

const NETWORK: Record<string, string> = SOCIAL_PLATFORM_LABELS;
const networkName = (n: string) => NETWORK[n] ?? n;

interface Sentence { ok: boolean; text?: string; reasons?: string[] }
export interface WhyFeatures { engagement?: number; coverage?: number; sectionPercentile?: number; social?: number; storySimilarity?: number; themeSimilarity?: number }
export interface WhyDetails { storyLike?: number; storyLess?: number; themeLike?: { theme: string; similarity: number; interest?: boolean } | null; themeLess?: { theme: string; similarity: number; interest?: boolean } | null }
interface GroupMember { itemId?: string; title: string; source: string; url?: string; tier: string | null; similarity: number | null; titleOverlap: number | null; cached?: boolean }
export interface WhyStory {
  itemId: string; title: string; decision: string; section?: string; score: number; reasons?: string[];
  coverage?: number; alsoIn?: string[]; features?: WhyFeatures | unknown; preferences?: WhyDetails | unknown;
  group?: { key?: string; sources: number; members: GroupMember[] } | null;
  articleText?: unknown; articleSummary?: unknown; discussionSummary?: unknown; embedding?: unknown;
  social?: { authors: number; attention: number; networks: string[]; reactions?: Array<{ network: string; stance: string; gist: string | null }>;
    matches: Array<{ post: string; method: string; score?: number | null; network?: string; handle?: string; text?: string | null }>; reactionTrace?: unknown } | null;
}
/** What the edition's trace says about how scores are put together. */
export interface WhyContext { weights?: { engagement?: number; storySimilarity?: number; themeSimilarity?: number }; coverageWeight?: number; socialWeight?: number; sectionWeights?: Record<string, number> }
export type { Sentence };

const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const obj = <T,>(v: unknown): Partial<T> => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Partial<T>;
const three = (v: number) => v.toFixed(3);
const signed = (v: number) => `${v < 0 ? '−' : '+'}${Math.abs(v).toFixed(3)}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export interface LedgerRow { name: string; text: string; value: string; total?: boolean; raw: number }

/** The rows of "How it scored", or null when the trace is too old to say. Each value is a contribution; they add up to the score. */
export function ledgerOf(story: WhyStory, ctx: WhyContext): LedgerRow[] | null {
  const f = obj<WhyFeatures>(story.features);
  const d = obj<WhyDetails>(story.preferences);
  const w = ctx.weights;
  const base = num(f.engagement);
  if (!w || num(w.engagement) === null || base === null) return null;
  const rows: LedgerRow[] = [];
  const section = story.section ?? 'its section';
  const percentile = num(f.sectionPercentile);
  const sectionWeight = ctx.sectionWeights?.[story.section ?? ''] ?? 1;
  rows.push({ name: 'Base', text: percentile === null ? `Ranked in ${section}` : `${section}: percentile ${percentile.toFixed(2)} × section weight ${sectionWeight.toFixed(2)}`, value: three(base * w.engagement!), raw: base * w.engagement! });
  const coverage = (num(f.coverage) ?? 0) * (ctx.coverageWeight ?? 0);
  if (Math.abs(coverage) >= 0.0005) rows.push({ name: 'Coverage', text: `Carried by ${plural(story.coverage ?? story.group?.sources ?? 2, 'source', 'sources')}`, value: signed(coverage), raw: coverage });
  const story2 = (num(f.storySimilarity) ?? 0) * (w.storySimilarity ?? 0);
  if (Math.abs(story2) >= 0.0005) rows.push({ name: 'Preference', text: story2 > 0 ? 'Similar to a story you liked' : 'Similar to a story you gave Less like this', value: signed(story2), raw: story2 });
  const theme = (num(f.themeSimilarity) ?? 0) * (w.themeSimilarity ?? 0);
  if (Math.abs(theme) >= 0.0005) {
    const m = theme > 0 ? d.themeLike : d.themeLess;
    const words = theme > 0 ? (m?.interest ? 'Matches your interest' : 'Matches a theme you liked') : (m?.interest ? 'Matches a topic you have turned down' : 'Matches a theme you gave Less like this');
    rows.push({ name: m?.interest ? 'Interest' : 'Themes', text: m?.theme ? `${words} “${m.theme}”` : words, value: signed(theme), raw: theme });
  }
  const social = (num(f.social) ?? 0) * (ctx.socialWeight ?? 0);
  if (Math.abs(social) >= 0.0005) rows.push({ name: 'Social', text: story.social?.authors ? `${plural(story.social.authors, 'person', 'people')} you follow wrote about it` : 'People you follow wrote about it', value: signed(social), raw: social });
  const sum = rows.reduce((n, r) => n + r.raw, 0);
  if (Math.abs(sum - story.score) > 0.0006) return null;
  rows.push({ name: 'Score', text: 'Higher scores are placed first, within the word budget.', value: three(story.score), total: true, raw: story.score });
  return rows;
}

/** One short paragraph: where it was shown, and the reasons a reader can follow. */
export function ledeOf(story: WhyStory): string {
  const f = obj<WhyFeatures>(story.features);
  const d = obj<WhyDetails>(story.preferences);
  const place = `Shown ${story.decision === 'lead' ? 'as a lead' : story.decision === 'brief' ? 'in brief' : 'here'}${story.section ? ` in ${story.section}` : ''}.`;
  const reasons: string[] = [];
  const sources = story.coverage ?? story.group?.sources ?? 1;
  if (sources > 1) reasons.push(`was carried by ${sources} sources`);
  if ((num(f.storySimilarity) ?? 0) > 0) reasons.push('is similar to a story you liked');
  if ((num(f.storySimilarity) ?? 0) < 0) reasons.push('is similar to a story you gave Less like this');
  if ((num(f.themeSimilarity) ?? 0) > 0 && d.themeLike?.theme) reasons.push(`matches ${d.themeLike.interest ? 'your interest' : 'a theme you liked'} “${d.themeLike.theme}”`);
  if ((num(f.themeSimilarity) ?? 0) < 0 && d.themeLess?.theme) reasons.push(`matches ${d.themeLess.interest ? 'a topic you have turned down' : 'a theme you gave Less like this'} “${d.themeLess.theme}”`);
  if (story.social?.authors) reasons.push(`was discussed by ${plural(story.social.authors, 'person', 'people')} you follow`);
  if (!reasons.length) return `${place} It ranked well in its section on its own.`;
  const last = reasons.pop()!;
  return `${place} It ${reasons.length ? `${reasons.join(', ')}${reasons.length > 1 ? ',' : ''} and ${last}` : last}.`;
}

/** How a member joined its group, in plain words. */
function joinedBy(m: GroupMember): string {
  const sim = m.similarity != null ? ` (closeness ${Number(m.similarity).toFixed(2)})` : '';
  switch (m.tier) {
    case null: return 'the first of the group';
    case 'link': return 'the same link';
    case 'title': return `nearly the same title (${Math.round(Number(m.titleOverlap) * 100)}% of the words)`;
    case 'meaning': return `the same story by meaning${sim}`;
    case 'judged': return `a close match the model confirmed as the same story${sim}${m.cached ? ', answer reused' : ''}`;
    default: return String(m.tier);
  }
}

const postLabel = (p: { text?: string | null }) => p.text == null ? '(not public; not shown)' : p.text.replace(/\s+/g, ' ').slice(0, 200);

function groupBlock(story: WhyStory, h: string): Html {
  const members = Array.isArray(story.group?.members) ? story.group!.members.filter(m => m && typeof m === 'object') : [];
  if (members.length > 1) {
    return html`<div><${raw(h)}>One story from ${story.group!.sources} sources, shown once</${raw(h)}><ul class="group-list">${join(members.map(m => html`<li>${m.url && /^https?:\/\//.test(m.url) ? html`<a href="${m.url}" rel="noopener noreferrer" dir="auto">${m.title || '(untitled)'}</a>` : html`<span dir="auto">${m.title || '(untitled)'}</span>`}
      <span class="src">· ${m.source} · ${joinedBy(m)}</span></li>`))}</ul></div>`;
  }
  if (Array.isArray(story.alsoIn) && story.alsoIn.length) return html`<div><${raw(h)}>Also in</${raw(h)}><p>${story.alsoIn.join(', ')}</p></div>`;
  return html``;
}

const STANCE: Record<string, string> = { supportive: 'supportive', skeptical: 'skeptical', mocking: 'mocking', mixed: 'mixed', informational: 'informational' };
function socialBlock(story: WhyStory, h: string): Html {
  const s = story.social;
  if (!s) return html``;
  const networks = Array.isArray(s.networks) ? s.networks.filter(n => typeof n === 'string') : [];
  const reactions = Array.isArray(s.reactions) ? s.reactions.filter(r => r && typeof r === 'object') : [];
  const matches = Array.isArray(s.matches) ? s.matches.filter(m => m && typeof m === 'object') : [];
  return html`<div><${raw(h)}>People you follow</${raw(h)}>
    <p class="why__fine">${plural(Number(s.authors), 'person', 'people')} you follow on ${networks.map(networkName).join(' and ')}</p>
    ${reactions.length ? html`<ul class="stance-list">${join(reactions.map(r => html`<li><span class="stance">${networkName(r.network)}: ${STANCE[r.stance] ?? r.stance}.</span>${r.gist ? html` ${r.gist}` : html``}</li>`))}</ul>` : html``}
    ${matches.length ? html`<details><summary>Matched posts (${matches.length})</summary><ul>${join(matches.map(m =>
      html`<li><span class="match">${m.method}${m.score != null ? ` ${Number(m.score).toFixed(2)}` : ''}</span> · ${networkName(m.network ?? '')} @${m.handle ?? '?'}: ${postLabel(m)}</li>`))}</ul></details>` : html``}</div>`;
}

/** The raw trace: the one place ids and long numbers are allowed. */
function rawTrace(story: WhyStory): string {
  return JSON.stringify({ score: story.score, features: story.features, preferences: story.preferences, reasons: story.reasons, coverage: story.coverage,
    articleText: story.articleText, articleSummary: story.articleSummary, discussionSummary: story.discussionSummary, embedding: story.embedding,
    reactionTrace: story.social?.reactionTrace }, null, 2);
}

export interface WhyOptions { canChangeScoring?: boolean }

/** The inside of a "Why is this here?" panel. `level` is the heading level of its blocks (4 under a lead, 3 in the index). */
export function whyPanel(story: WhyStory, ctx: WhyContext, level: 3 | 4, opts: WhyOptions = {}): Html {
  const h = `h${level}`;
  const rows = ledgerOf(story, ctx);
  const reasons = Array.isArray(story.reasons) ? story.reasons.filter(r => typeof r === 'string') : [];
  const changeLink = opts.canChangeScoring && rows ? html`<p class="small"><a href="/settings/edition#scoring">Change how much each part counts</a></p>` : html``;
  return html`<div class="why__panel"><p class="why__lede">${ledeOf(story)}</p>
    <div><${raw(h)}>How it scored</${raw(h)}>${rows
      ? html`<dl class="ledger">${join(rows.map(r => html`<div class="ledger__row${r.total ? ' ledger__total' : ''}"><dt>${r.name}</dt><dd>${r.text}</dd><dd class="val">${r.value}</dd></div>`))}</dl>${changeLink}`
      : html`<ul class="group-list">${join(reasons.map(r => html`<li>${r}</li>`))}</ul>`}</div>
    <div>${groupBlock(story, h)}${socialBlock(story, h)}</div>
    <div class="why__raw"><details><summary>Technical trace</summary><pre class="raw" tabindex="0">${rawTrace(story)}</pre></details></div></div>`;
}

/** The disclosure in a lead's foot: closed, it is one line. */
export function whyDisclosure(story: WhyStory, ctx: WhyContext, opts: WhyOptions = {}): Html {
  return html`<details class="why"><summary>Why is this here?</summary>${whyPanel(story, ctx, 4, opts)}</details>`;
}

/** The "Why is this here?" link on an in-brief story: it goes to that story's entry in the index. */
export function whyLink(story: WhyStory): Html {
  // `?why=` is for a reader without scripts: the page renders that entry open. With scripts the click opens it in place.
  return html`<span class="sep"> · </span><a class="why-link" href="?why=${story.itemId}#why-${story.itemId}" aria-label="Why is this here? ${story.title}">Why is this here?</a>`;
}

/** One entry in the "Why these stories?" index. The targeted entry is highlighted by CSS (:target). */
export function whyEntry(story: WhyStory, ctx: WhyContext, open = false, opts: WhyOptions = {}): Html {
  return html`<details class="entry" id="why-${story.itemId}"${open ? raw(' open') : raw('')}><summary><span class="entry__title" dir="auto">${story.title}</span>
    <span class="entry__sec"><span class="sr">Score </span>${three(story.score)}</span></summary>${whyPanel(story, ctx, 3, opts)}</details>`;
}
