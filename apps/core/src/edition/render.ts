export { countWords, domainOf, escapeHtml, safeHref } from './text.ts';
import { escapeHtml, safeHref, domainOf, countWords, reactionParts, redditQuoteUrl, hnCommentUrl, topicCountsText, socialLinkLabel } from './text.ts';

export interface EditionQuote {
  author: string;
  text: string;
  commentId: string;
}

export interface ThemeLink {
  theme: string;
  likeHref: string;
  lessHref: string;
}

/** M8: another source's own item for the same story. */
export interface CoveredBy { source: string; url: string }

export interface LeadStory {
  /** The item's id: the web reader fills in this story's "Why is this here?" from it. */
  itemId?: string;
  /** The section the story belongs to ("Hacker News", "Science"), shown above its headline. */
  section?: string;
  isReddit?: boolean;
  isHn?: boolean;
  sourceTitle?: string;
  alsoIn?: string[];
  /** M8: the other sources, each linked to its own item. Replaces `alsoIn` when present. */
  alsoCovered?: CoveredBy[];
  /** M8: the number of distinct sources, when the story counts as widely covered. */
  widely?: number;
  /** M8: an id for links to this story from the left-out page. */
  anchor?: string;
  rank: number;
  title: string;
  url: string;
  domain: string;
  points: number;
  comments: number;
  discussionUrl: string;
  summary: string;
  keyPoints: string[];
  narrative: string;
  quotes: EditionQuote[];
  likeHref: string;
  lessHref: string;
  themeLinks: ThemeLink[];
  archived: boolean;
  /** v6: how people the reader follows reacted, per network. */
  reactions?: RenderReaction[];
}

export interface SocialLink { text: string; handle: string; url: string | null }
export interface RenderReaction { network: string; gist: string | null; stance: string; quotes: SocialLink[] }
export interface RenderTopic {
  title: string; summary: string; people: number; posts: number; networks: string[];
  links: SocialLink[]; likeHref: string; lessHref: string;
  /** M7: hide future topics like this one. Optional: editions without it render as before. */
  muteHref?: string;
}
export interface SocialRender { summary: string | null; topics: RenderTopic[] }

export interface BriefStory {
  itemId?: string;
  isHn?: boolean;
  sourceTitle?: string;
  alsoIn?: string[];
  alsoCovered?: CoveredBy[];
  widely?: number;
  anchor?: string;
  lessHref?: string;
  title: string;
  url: string;
  domain: string;
  points: number;
  oneLine: string;
  likeHref: string;
}

export interface EditionSection { name: string; briefs: BriefStory[]; omittedCount: number; isHn: boolean }

export interface EditionRenderInput {
  sections?: EditionSection[];
  day: string;
  leads: LeadStory[];
  briefs: BriefStory[];
  omittedCount: number;
  models: string[];
  style: 'editorial' | 'bullets';
  showThemeLinks: boolean;
  storyCount: number;
  minutes: number;
  social?: SocialRender;
  /** M8: how many candidates the edition didn't show, and the page that lists them (signed in). */
  leftOut?: { count: number; href: string; tally?: LeftOutTally };
}

/** How many candidates the edition left out, by the reason a reader can understand. */
export interface LeftOutTally { lowered: number; notReady: number; grouped: number; didntFit: number; held: number }


/**
 * The markup version. A stored edition that starts with this comment was written by the renderer
 * below (story articles, sections with ids); one without it is older plain markup, which the web
 * reader still shows, styled by the same stylesheet.
 */
export const EDITION_MARKUP = '<!--lf:edition:3-->';
/** The marker carried by editions stored before the phone iteration (h2n). */
export const LEGACY_EDITION_MARKUP = '<!--lf:edition:2-->';
/**
 * Web-only slots. Feed readers see HTML comments as nothing; the web reader replaces each one with
 * the story's "Why is this here?" (from the edition's trace), a link to the index entry, or the
 * contents entry for the index. Nothing in the stored edition depends on them being filled.
 */
export const whyMarker = (itemId: string): string => /^[0-9a-f-]{36}$/.test(itemId) ? `<!--lf:why:${itemId}-->` : '';
export const whyLinkMarker = (itemId: string): string => /^[0-9a-f-]{36}$/.test(itemId) ? `<!--lf:why-link:${itemId}-->` : '';
export const WHY_INDEX_MARKER = '<!--lf:why-index-->';
/** Where the web page puts its link to Today, in an edition with nothing in it. */
export const TODAY_MARKER = '<!--lf:today-->';
/** Where the web page puts the build details inside "How this edition was made". */
export const HOW_MARKER = '<!--lf:how-->';

const dirAuto = ' dir="auto"';
const SEP = '<span class="sep"> · </span>';

const CONTENTS_LINK = '<p class="contents-link"><a href="#inside-h">Contents</a></p>';

/** About three lines at the phone body size: split at a sentence or clause boundary, never mid-word. */
export const OPENING_FOLD_CHARS = 120;
export interface OpeningFold { preview: string; full: string }

/**
 * Where to cut a long opening summary for the phone preview. The preview and the full sentence end
 * at the same text, so the full summary stays intact in the stored edition; only the browser shows
 * one or the other.
 */
export function splitOpeningSummary(summary: string): OpeningFold | null {
  if (summary.length <= OPENING_FOLD_CHARS) return null;
  let cut = 0;
  const consider = (end: number) => { if (end <= OPENING_FOLD_CHARS && end > cut) cut = end; };
  for (const match of summary.matchAll(/[.!?](?=\s|$)/g)) consider((match.index ?? 0) + 1);
  for (const match of summary.matchAll(/[,;:](?=\s|$)|[—–](?=\s)/g)) consider(match.index ?? 0);
  if (!cut) {
    for (let i = Math.min(OPENING_FOLD_CHARS, summary.length - 1); i > 0; i--) {
      if (/\s/.test(summary[i]!)) { cut = i; break; }
    }
  }
  if (cut <= 0 || cut >= summary.length) return null;
  const preview = summary.slice(0, cut);
  if (!preview.trim() || !summary.slice(cut).trim()) return null;
  return { preview, full: summary };
}

export interface LeadFoldSummary { label: string; count: number }

/** What a lead's phone disclosure holds: its reactions and any quotes folded out of Discussion. */
export function leadFoldSummary(extraQuotes: number, reactionQuotes: number, networks: number): LeadFoldSummary {
  if (extraQuotes > 0) {
    return { label: extraQuotes === 1 ? 'Reactions and a quote' : `Reactions and ${extraQuotes} quotes`, count: extraQuotes + reactionQuotes };
  }
  return { label: 'Reactions', count: reactionQuotes > 0 ? reactionQuotes : Math.max(1, networks) };
}

function renderArticle(lead: LeadStory, style: 'editorial' | 'bullets'): string {
  if (style === 'bullets' && lead.keyPoints.length > 0) {
    return `<ul class="story__points"${dirAuto}>${lead.keyPoints.map((k) => `<li>${escapeHtml(k)}</li>`).join('')}</ul>`;
  }
  if (lead.summary) return `<p class="story__summary"${dirAuto}>${escapeHtml(lead.summary)}</p>`;
  // A lead is only eligible when it has a summary, so no placeholder is ever
  // rendered for one.
  return '';
}

/** A vote: its words, its signed link, and how the web reader draws it (a plus by default). */
type Vote = [text: string, url: string, kind?: 'less' | 'mute'];

/**
 * One vote link. The visible words stay short; the accessible name starts with them and adds the story
 * (or theme) it is about, so a screen reader's list of links is not forty "Like"s. The classes are inert
 * outside the web reader.
 */
function voteLink([text, url, kind]: Vote, name: string): string {
  const href = safeHref(url, '');
  if (!href) return '';
  const label = name ? ` aria-label="${escapeHtml(name)}"` : '';
  return `<a class="vote${kind ? ` vote--${kind}` : ''}"${label} rel="noopener noreferrer" href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;
}
/**
 * A group of vote links. Feed readers see "Like · Less like this"; the web reader draws the group as
 * quiet text and hides the separators.
 */
function votes(links: Vote[], subject: string, tag: 'p' | 'span' = 'p'): string {
  const parts = links.map(link => voteLink(link, `${link[0]}: ${subject}`)).filter(Boolean);
  if (!parts.length) return '';
  return `<${tag} class="votes">${parts.join(SEP)}</${tag}>`;
}

/**
 * Theme tuning sits behind a disclosure so a story shows two controls, never eight. Each theme names
 * itself in plain words, so "Repair" never stands alone.
 */
function tuneThemes(lead: LeadStory): string {
  const rows = lead.themeLinks.map(t => {
    const pair = [voteLink(['More', t.likeHref], `More like theme ${t.theme}: ${lead.title}`),
      voteLink(['Less', t.lessHref, 'less'], `Less like theme ${t.theme}: ${lead.title}`)].filter(Boolean);
    return pair.length ? `<li><span class="theme">${escapeHtml(t.theme)}</span> <span class="pair">${pair.join(SEP)}</span></li>` : '';
  }).filter(Boolean);
  if (!rows.length) return '';
  return `<details class="tune"><summary>Tune themes <span class="count">(${rows.length})</span></summary>` +
    `<p class="tune__note">Themes are the topics people argued about. More or Less here shapes tomorrow’s ranking, not just this story’s.</p>` +
    `<ul>${rows.join('')}</ul></details>`;
}

const anchorAttr = (anchor?: string) => anchor && /^[A-Za-z0-9_-]+$/.test(anchor) ? ` id="${anchor}"` : '';

function linked(text: string, url: string): string {
  const href = safeHref(url, '');
  if (!href) return escapeHtml(text);
  return `<a rel="noopener noreferrer" href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;
}

/**
 * "Widely covered · N sources" as a tag, and "Also covered by" with each source linked to its own item
 * (M8), or the older unlinked "also in". Returns escaped HTML.
 */
function widelyTag(story: { widely?: number }): string {
  return story.widely ? `<span class="tag tag--muted">Widely covered · ${story.widely} sources</span>` : '';
}
function alsoCovered(story: { alsoIn?: string[]; alsoCovered?: CoveredBy[] }): string {
  if (story.alsoCovered?.length) return `Also covered by ${story.alsoCovered.map(c => linked(c.source, c.url)).join(', ')}`;
  if (story.alsoIn?.length) return `Also in ${escapeHtml(story.alsoIn.join(', '))}`;
  return '';
}

const hasDiscussion = (lead: LeadStory) => (lead.isHn !== false || !!lead.isReddit) && (!!lead.narrative || lead.quotes.length > 0);
/** A lead with nothing beyond its summary: it sits in the short-leads row. */
export const isShortLead = (lead: LeadStory): boolean => !hasDiscussion(lead) && !lead.reactions?.length;

type LeadVariant = 'splash' | 'full' | 'short';

/** A quote from the discussion: a real blockquote, the commenter after an em dash. */
function discussionQuote(lead: LeadStory, quote: EditionQuote): string {
  const redditLink = redditQuoteUrl(lead.discussionUrl, quote.commentId);
  const who = lead.isReddit ? linked('a commenter', redditLink) : `<a rel="noopener noreferrer" href="${escapeHtml(hnCommentUrl(quote.commentId))}">${escapeHtml(quote.author)}</a>`;
  return `<blockquote class="quote"><p${dirAuto}>“${escapeHtml(quote.text)}”</p><footer>— ${who}</footer></blockquote>`;
}

/** The first of a list stays in view; the rest fold behind one line, so a phone is not a wall of quotes. */
function foldedRest(items: string[], word: string): string {
  if (items.length <= 1) return items.join('');
  const rest = items.slice(1);
  return `${items[0]}<details class="more"><summary>${rest.length === 1 ? `One more ${word}` : `${rest.length} more ${word}s`}</summary>${rest.join('')}</details>`;
}

export function renderLead(lead: LeadStory, style: 'editorial' | 'bullets', showThemeLinks: boolean, variant: LeadVariant = isShortLead(lead) ? 'short' : 'full'): string {
  const id = lead.anchor && /^[A-Za-z0-9_-]+$/.test(lead.anchor) ? lead.anchor : '';
  const titleId = id ? `t-${id}` : '';
  const kicker = lead.section || (lead.isReddit ? 'Reddit' : lead.isHn !== false ? 'Hacker News' : lead.sourceTitle || '');
  const cover = widelyTag(lead);
  const discussed = lead.isHn !== false || !!lead.isReddit;
  const byline = [`<span>${escapeHtml(lead.domain || lead.sourceTitle || '')}</span>`];
  if (discussed) {
    byline.push(`<span class="num">${lead.points} points</span>`, `<span class="num">${lead.comments} comments</span>`);
  }
  if (lead.archived) byline.push('<span>archived copy</span>');
  if (discussed) byline.push(linked(`${lead.isReddit ? 'Reddit' : 'Hacker News'} discussion`, lead.discussionUrl));
  const bylineHtml = byline.filter(b => b !== '<span></span>');
  const also = alsoCovered(lead);
  const link = safeHref(lead.url, safeHref(lead.discussionUrl, ''));
  const out: string[] = [];
  out.push(`<article class="story ${variant === 'short' ? 'story--short' : `lead${variant === 'splash' ? ' story--splash' : ''}${lead.reactions?.length ? '' : ' lead--solo'}`}"${id ? ` id="${id}"` : ''}${titleId ? ` aria-labelledby="${titleId}"` : ''}>`);
  out.push('<div class="story__head">');
  if (kicker || cover) out.push(`<p class="kicker">${kicker ? `<span>${escapeHtml(kicker)}</span>` : ''}${kicker && cover ? ' ' : ''}${cover}</p>`);
  out.push(`<h3 class="story__title"${titleId ? ` id="${titleId}"` : ''}>${link
    ? `<a rel="noopener noreferrer" href="${escapeHtml(link)}"${dirAuto}>${escapeHtml(lead.title)}</a>` : `<span${dirAuto}>${escapeHtml(lead.title)}</span>`}</h3>`);
  if (bylineHtml.length) out.push(`<p class="byline">${bylineHtml.join(SEP)}</p>`);
  if (also) out.push(`<p class="also">${also}</p>`);
  out.push('</div>');

  const main: string[] = [renderArticle(lead, style)];
  const hasReactions = variant !== 'short' && !!lead.reactions?.length;
  let discussionRest = '';
  if (variant !== 'short' && hasDiscussion(lead)) {
    const quotes = lead.quotes.map(q => discussionQuote(lead, q));
    if (hasReactions) {
      // On a phone the first quote stays in Discussion with the narrative; the rest of the quotes
      // move into the lead's one disclosure with the reactions rail. From 56em both sit as before.
      const rest = quotes.slice(1);
      if (rest.length) discussionRest = `<details class="more discussion-rest"><summary>${rest.length === 1 ? 'One more quote' : `${rest.length} more quotes`}</summary>${rest.join('')}</details>`;
      main.push(`<section class="discussion"><h4>Discussion</h4>${lead.narrative ? `<p${dirAuto}>${escapeHtml(lead.narrative)}</p>` : ''}${quotes[0] ?? ''}</section>`);
    } else {
      main.push(`<section class="discussion"><h4>Discussion</h4>${lead.narrative ? `<p${dirAuto}>${escapeHtml(lead.narrative)}</p>` : ''}${foldedRest(quotes, 'quote')}</section>`);
    }
  }
  out.push(`<div class="story__main">${main.join('')}</div>`);
  if (hasReactions) {
    const extraQuotes = discussionRest ? lead.quotes.length - 1 : 0;
    const reactionQuotes = lead.reactions!.reduce((n, r) => n + r.quotes.length, 0);
    const label = leadFoldSummary(extraQuotes, reactionQuotes, lead.reactions!.length);
    out.push(`<details class="lead-more"><summary>${escapeHtml(label.label)} <span class="count">(${label.count})</span></summary>${discussionRest}${renderReactions(lead.reactions!, 'story__rail')}</details>`);
  }

  const foot = [votes([['Like', lead.likeHref], ['Less like this', lead.lessHref, 'less']], lead.title)];
  if (showThemeLinks && lead.isHn !== false) foot.push(tuneThemes(lead));
  if (lead.itemId) foot.push(whyMarker(lead.itemId));
  out.push(`<footer class="story__foot">${foot.join('')}</footer>`);
  out.push('</article>');
  return out.join('\n');
}

function socialLink(link: SocialLink): string {
  return linked(socialLinkLabel(link), link.url ?? '');
}

/**
 * The reactions block: one section per network with the checked gist (or a plain stance phrase) and up
 * to two verified quotes from public posts, each a real blockquote linked to its post. One quote is in view;
 * the others fold behind a line that says how many.
 */
export function renderReactions(reactions: RenderReaction[], wrapper: 'story__rail' | '' = ''): string {
  // The wording is shared with the email (edition/text.ts). Under a network's own heading the "On X:" lead-in is not needed.
  const networks = reactionParts(reactions).map((r, i) => {
    const said = r.said;
    const quotes = r.quotes.map(q => `<blockquote class="rquote"><p${dirAuto}>“${escapeHtml(q.text)}”</p><footer>— ${socialLink(q)}</footer></blockquote>`);
    // Every network keeps its gist in view. The first network's first quote shows; the other quotes fold.
    const body = i === 0 ? foldedRest(quotes, 'quote')
      : quotes.length ? `<details class="more"><summary>${quotes.length === 1 ? 'A quote' : `${quotes.length} quotes`} from ${escapeHtml(r.network)}</summary>${quotes.join('')}</details>` : '';
    return `<div class="network"><h5>${escapeHtml(r.network)}</h5><p${dirAuto}>${escapeHtml(said)}</p>${body}</div>`;
  });
  const section = `<section class="reactions"><h4>Reactions</h4>${networks.join('')}</section>`;
  return wrapper ? `<aside class="${wrapper}" aria-label="Reactions from people you follow">${section}</aside>` : section;
}

/** "Among people you follow": each topic's checked summary, code-supplied counts, 1–3 linked public posts. */
export function renderTopics(topics: RenderTopic[]): string {
  if (!topics.length) return '';
  const out = [`<section id="among" class="among" aria-labelledby="among-h"><h2 id="among-h" class="section-title"><span>Among people you follow</span> <span class="label">${topics.length} ${topics.length === 1 ? 'topic' : 'topics'}</span></h2><div class="among__grid">`];
  for (const t of topics) {
    const counts = topicCountsText(t);
    out.push(`<article class="topic"><h3${dirAuto}>${escapeHtml(t.title)}</h3><p class="topic__gist"${dirAuto}>${escapeHtml(t.summary)}</p><p class="topic__meta">${escapeHtml(counts)}</p>`);
    // One post stays in view; the others fold behind a line that says how many.
    const posts = t.links.map(l => `<li><span class="handle">${socialLink(l)}</span><span class="sep">: </span><span${dirAuto}>${escapeHtml(l.text)}</span></li>`);
    if (posts.length) out.push(`<ul class="posts">${posts[0]}</ul>${posts.length > 1 ? `<details class="more"><summary>${posts.length === 2 ? 'One more post' : `${posts.length - 1} more posts`}</summary><ul class="posts">${posts.slice(1).join('')}</ul></details>` : ''}`);
    out.push(`<footer class="story__foot">${votes([['Like', t.likeHref], ['Less like this', t.lessHref, 'less'], ...(t.muteHref ? [['Mute this topic', t.muteHref, 'mute'] as Vote] : [])], t.title)}</footer></article>`);
  }
  out.push(`</div>${CONTENTS_LINK}</section>`);
  return out.join('\n');
}

export function renderBrief(brief: BriefStory): string {
  const meta = [`<span>${escapeHtml(brief.domain || brief.sourceTitle || '')}</span>`];
  if (brief.isHn !== false) meta.push(`<span class="num">${brief.points} points</span>`);
  if (brief.widely) meta.push(`<span>Widely covered · ${brief.widely} sources</span>`);
  const also = alsoCovered(brief);
  if (also) meta.push(`<span>${also}</span>`);
  const sum = brief.oneLine && brief.oneLine !== brief.title ? `<p class="brief__sum"${dirAuto}>${escapeHtml(brief.oneLine)}</p>` : '';
  const briefVotes: Vote[] = [['Like', brief.likeHref], ...(brief.lessHref ? [['Less like this', brief.lessHref, 'less'] as Vote] : [])];
  const id = brief.anchor && /^[A-Za-z0-9_-]+$/.test(brief.anchor) ? brief.anchor : '';
  const link = safeHref(brief.url, '');
  return `<li class="brief"${id ? ` id="${id}"` : ''}><h4>${link ? `<a rel="noopener noreferrer" href="${escapeHtml(link)}"${dirAuto}>${escapeHtml(brief.title)}</a>` : `<span${dirAuto}>${escapeHtml(brief.title)}</span>`}</h4>${sum}` +
    `<p class="brief__meta"><span class="brief__src">${meta.filter(m => m !== '<span></span>').join(SEP)}</span> <span class="brief__acts">${votes(briefVotes, brief.title, 'span')}${brief.itemId ? whyLinkMarker(brief.itemId) : ''}</span></p></li>`;
}

/** Counts only generated, escaped HTML; never used to sanitize source HTML. */
export function renderedWords(html: string): number {
  // The contents box, the colophon (the tally, the models), the empty-edition note, back-to-contents links,
  // the phone preview of the opening (the full summary inside stays), and the labels of folded briefs
  // ("3 more stories in Science") and lead extras are furniture, not reading: they don't count against the
  // word budget or the reading time. (The folded briefs and summaries themselves do.)
  return countWords(html.replace(/<nav class="inside"[\s\S]*?<\/nav>/g, ' ').replace(/<section class="colophon"[\s\S]*?<\/section>/g, ' ')
    .replace(/<div class="edition__empty">[\s\S]*?<\/div>/g, ' ').replace(/<p class="contents-link">[\s\S]*?<\/p>/g, ' ')
    .replace(/<p class="opening__text opening__text--peek"[^>]*>[\s\S]*?<\/p>/g, ' ')
    .replace(/<details class="opening__full"><summary>[\s\S]*?<\/summary>/g, ' ')
    .replace(/<details class="more-briefs"><summary>[\s\S]*?<\/summary>/g, ' ').replace(/<details class="lead-more"><summary>[\s\S]*?<\/summary>/g, ' ')
    // The old "and N more" (and "· left out here") counted a fixed few words; keep the budget and reading
    // time unchanged while the reader-facing label says "N left out of Science".
    .replace(/<p class="more-line[^"]*">[\s\S]*?<\/p>/g, (line) => line.includes('more-line--hn') && line.includes('more-line--left') ? ' and 1 more · left out here ' : ' and 1 more ')
    .replace(/<[^>]*>/g, ' '));
}

export const sectionSlug = (name: string) => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'section';
const slug = sectionSlug;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function renderLeads(leads: LeadStory[], input: EditionRenderInput): string {
  if (!leads.length) return '';
  const out: string[] = [`<section id="front" aria-labelledby="front-h"><h2 id="front-h" class="section-title"><span>Front page</span> <span class="label">${plural(leads.length, 'lead story', 'lead stories')}</span></h2>`];
  let shortRun: string[] = [];
  const flush = () => { if (shortRun.length) out.push(`<div class="short-leads">${shortRun.join('\n')}</div>`); shortRun = []; };
  leads.forEach((lead, i) => {
    if (isShortLead(lead)) { shortRun.push(renderLead(lead, input.style, input.showThemeLinks, 'short')); return; }
    flush();
    out.push(renderLead(lead, input.style, input.showThemeLinks, i === 0 ? 'splash' : 'full'));
  });
  flush();
  out.push(`${CONTENTS_LINK}</section>`);
  return out.join('\n');
}

/**
 * A section with more than BRIEFS_FOLDED_ABOVE stories shows its first BRIEFS_SHOWN; the rest are one tap away.
 * In brief is the longest part of an edition (a phone scrolls past fifty of them), and the part a reader skims,
 * so the top of each section stays in view and the tail folds. Every story is still in the markup, and from
 * 56em the stylesheet shows the folded ones too.
 */
const BRIEFS_SHOWN = 2;
const BRIEFS_FOLDED_ABOVE = 3;

interface BriefGroup { id: string; name: string; briefs: BriefStory[]; omittedCount: number; isHn: boolean }

function renderBriefs(groups: BriefGroup[], input: EditionRenderInput, headed: boolean): string {
  if (!groups.length) return '';
  const out: string[] = [`<section id="in-brief" class="briefs-wrap" aria-labelledby="brief-h"><h2 id="brief-h" class="section-title"><span>In brief</span> <span class="label">One sentence each${headed ? ', by section' : ''}</span></h2>`];
  const day = encodeURIComponent(input.day);
  const leftOut = input.leftOut?.href ?? '';
  for (const g of groups) {
    const leftName = `<span dir="auto">${escapeHtml(g.name)}</span>`;
    // One element inside the link: .more-line a is inline-flex, and a bare text node before the
    // name span would become its own flex item and lose its trailing space ("left out ofScience").
    const leftLabel = `<span>${g.omittedCount} left out of ${leftName}</span>`;
    const leftTarget = safeHref(leftOut, '');
    const leftHref = leftTarget ? `${leftTarget}#left-out-${sectionSlug(g.name)}` : '';
    const leftAnchor = (href: string) => `<a rel="noopener noreferrer" href="${escapeHtml(href)}">${leftLabel}</a>`;
    const moreClass = `more-line${g.isHn ? ' more-line--hn' : ''}${leftTarget ? ' more-line--left' : ''}`;
    const more = g.omittedCount ? `<p class="${moreClass}">${leftHref ? leftAnchor(leftHref)
      : g.isHn ? leftAnchor(`https://news.ycombinator.com/front?day=${day}`) : leftLabel}</p>` : '';
    const shown = g.briefs.length > BRIEFS_FOLDED_ABOVE ? g.briefs.slice(0, BRIEFS_SHOWN) : g.briefs;
    const folded = g.briefs.slice(shown.length);
    out.push(`<section class="brief-section" id="${g.id}" aria-labelledby="h-${g.id}"><h3 id="h-${g.id}"><span dir="auto">${escapeHtml(g.name)}</span> <span class="label">${plural(g.briefs.length, 'story', 'stories')}</span></h3>` +
      `${shown.length ? `<ul class="briefs">${shown.map(renderBrief).join('')}</ul>` : ''}` +
      `${folded.length ? `<details class="more-briefs"><summary><span>${folded.length} more ${folded.length === 1 ? 'story' : 'stories'} in <span dir="auto">${escapeHtml(g.name)}</span></span></summary><ul class="briefs">${folded.map(renderBrief).join('')}</ul></details>` : ''}${more}</section>`);
  }
  out.push(`${CONTENTS_LINK}</section>`);
  return out.join('\n');
}

function renderContents(input: EditionRenderInput, groups: BriefGroup[], topics: number): string {
  const items: string[] = [];
  const row = (href: string, label: string, count?: number) =>
    `<a href="${href}"><span>${escapeHtml(label)}</span>${count == null ? '' : ` <span class="num">${count}</span>`}</a>`;
  if (input.leads.length) items.push(`<li>${row('#front', 'Front page', input.leads.length)}</li>`);
  if (topics) items.push(`<li>${row('#among', 'Among people you follow', topics)}</li>`);
  const shown = groups.reduce((n, g) => n + g.briefs.length, 0);
  if (groups.length) {
    items.push(`<li>${row('#in-brief', 'In brief', shown)}` +
      (groups.length > 1 ? `<ul>${groups.map(g => `<li>${row(`#${g.id}`, g.name, g.briefs.length)}</li>`).join('')}</ul>` : '') + '</li>');
  }
  items.push(WHY_INDEX_MARKER);
  const leftOut = input.leftOut;
  if (leftOut?.count && safeHref(leftOut.href, '')) items.push(`<li>${row(safeHref(leftOut.href, ''), 'What was left out', leftOut.count)}</li>`);
  return `<nav class="inside" aria-labelledby="inside-h"><h2 id="inside-h" class="kicker">In this edition</h2><ul>${items.join('')}</ul></nav>`;
}

function renderColophon(input: EditionRenderInput): string {
  const left = input.leftOut;
  const showLeft = !!left?.count;
  const parts: string[] = [];
  if (left && showLeft) {
    const t = left.tally;
    const cell = (n: number, label: string, warn = false) => n ? `<div${warn ? ' class="is-warn"' : ''}><dt>${label}</dt><dd>${n}</dd></div>` : '';
    const href = safeHref(left.href, '');
    parts.push(`<div><h2 id="colo-h">What was left out</h2><p>This edition considered ${input.storyCount + left.count} stories and showed ${input.storyCount}. ` +
      `The rest are listed with the reason each one missed, so a good story the filter got wrong can be put right.</p>` +
      (t ? `<dl class="tally">${cell(t.lowered, 'lowered by your feedback', true)}${cell(t.notReady, 'weren’t ready')}${cell(t.grouped, 'grouped with another story')}${cell(t.didntFit, 'didn’t fit the word budget')}${cell(t.held, 'held back by a daily limit')}</dl>` : '') +
      (href ? `<p><a class="btn" href="${escapeHtml(href)}">Read what was left out (${left.count})</a></p>` : '') + '</div>');
  }
  parts.push(`<div><h2${showLeft ? '' : ' id="colo-h"'}>How this edition was made</h2><p>Language models wrote the summaries. Ordinary code decided what was grouped, what ranked, and what is shown. ` +
    `Quotes are checked against the thread they came from. Like and Less like this steer tomorrow’s ranking; they don’t train a model.</p>` +
    (input.models.length ? `<p class="models">Models: ${escapeHtml(input.models.join(', '))}</p>` : '') + HOW_MARKER + '</div>');
  return `<section class="colophon" aria-labelledby="colo-h">${parts.join('')}</section>`;
}

/**
 * Render an edition as plain HTML (h2 sections, h3 stories, h4 discussion and reactions, real
 * blockquotes), with no CSS and no JavaScript. It reads as a document in a feed reader: glyphs and
 * rules come from the stylesheet only. Every untrusted string is escaped; feedback links are signed
 * URLs minted by the caller. The edition's day is not in it: the page and the feed entry carry the date.
 */
export function renderEdition(input: EditionRenderInput): string {
  const out: string[] = [EDITION_MARKUP];
  const hasStories = input.leads.length > 0 || (input.sections ?? []).some(s => s.briefs.length) || input.briefs.length > 0 || (input.social?.topics.length ?? 0) > 0;
  if (hasStories || input.storyCount > 0) out.push(`<p class="edition__stats">${input.storyCount} ${input.storyCount === 1 ? 'story' : 'stories'} · about ${input.minutes} ${input.minutes === 1 ? 'minute' : 'minutes'}</p>`);

  let groups: BriefGroup[];
  const used = new Set<string>();
  const idFor = (name: string) => { let id = `brief-${slug(name)}`; for (let n = 2; used.has(id); n++) id = `brief-${slug(name)}-${n}`; used.add(id); return id; };
  const headed = !!input.sections;
  if (input.sections) {
    groups = input.sections.filter(s => s.briefs.length || s.omittedCount).map(s => ({ id: idFor(s.name), name: s.name, briefs: s.briefs, omittedCount: s.omittedCount, isHn: s.isHn }));
  } else {
    groups = input.briefs.length || input.omittedCount ? [{ id: idFor('In brief'), name: 'In brief', briefs: input.briefs, omittedCount: input.omittedCount, isHn: true }] : [];
  }
  const topics = input.social?.topics.length ?? 0;
  const summary = input.social?.summary;
  const hasAnything = input.leads.length || groups.length || topics;
  // The opening is named by "At a glance" when there is one; without a summary it is only the contents box.
  if (summary) {
    const fold = splitOpeningSummary(summary);
    const openingText = fold
      ? `<p class="opening__text opening__text--peek"${dirAuto}>${escapeHtml(fold.preview)}</p><details class="opening__full"><summary>Read the full summary</summary><p class="opening__text"${dirAuto}>${escapeHtml(fold.full)}</p></details>`
      : `<p class="opening__text"${dirAuto}>${escapeHtml(summary)}</p>`;
    out.push(`<section class="opening" aria-labelledby="open-h"><div><h2 id="open-h" class="label">At a glance</h2>${openingText}</div>` +
      `${hasAnything ? renderContents(input, groups, topics) : ''}</section>`);
  }
  else if (hasAnything) out.push(`<div class="opening">${renderContents(input, groups, topics)}</div>`);
  if (!hasAnything) out.push(`<div class="edition__empty"><p>No stories made this edition. Nothing was ready to show.</p>${TODAY_MARKER}</div>`);

  out.push(renderLeads(input.leads, input));
  if (topics) out.push(renderTopics(input.social!.topics));
  out.push(renderBriefs(groups, input, headed));
  if (hasAnything || input.leftOut?.count) out.push(renderColophon(input));
  return out.filter(Boolean).join('\n');
}
