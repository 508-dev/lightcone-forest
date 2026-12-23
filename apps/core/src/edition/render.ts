export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * An href-safe URL: only absolute http(s) URLs pass, everything else
 * (javascript:, data:, relative or malformed) becomes `fallback`. Escaping
 * alone does not neutralize a hostile scheme. Story URLs come from bridges,
 * which may be personal sources, so they are untrusted.
 */
export function safeHref(url: string | null | undefined, fallback: string): string {
  if (!url) return fallback;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : fallback;
  } catch {
    return fallback;
  }
}

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** Word count for the reading-time estimate (230 wpm) and the budget. */
export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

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
  leftOut?: { count: number; href: string };
}

function commentUrl(commentId: string): string {
  return `https://news.ycombinator.com/item?id=${escapeHtml(commentId)}`;
}

function renderArticle(lead: LeadStory, style: 'editorial' | 'bullets'): string {
  if (style === 'bullets' && lead.keyPoints.length > 0) {
    return `<ul>${lead.keyPoints.map((k) => `<li>${escapeHtml(k)}</li>`).join('')}</ul>`;
  }
  if (lead.summary) return `<p>${escapeHtml(lead.summary)}</p>`;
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
 * A group of vote links. Feed readers and email see "Like · Less like this"; the web reader draws the
 * group as quiet text and hides the separators.
 */
function votes(links: Vote[], subject: string, tag: 'p' | 'span' = 'p', lead = ''): string {
  const parts = links.map(link => voteLink(link, `${link[0]}: ${subject}`)).filter(Boolean);
  if (!parts.length) return '';
  return `<${tag} class="votes">${lead ? `<span class="sep">${lead}</span>` : ''}${parts.join('<span class="sep"> · </span>')}</${tag}>`;
}

/**
 * Theme tuning sits behind a disclosure so a story shows two controls, never eight. Each theme names
 * itself in plain words, so "Repair" never stands alone.
 */
function tuneThemes(lead: LeadStory): string {
  const rows = lead.themeLinks.map(t => {
    const pair = [voteLink(['More', t.likeHref], `More like theme ${t.theme}: ${lead.title}`),
      voteLink(['Less', t.lessHref, 'less'], `Less like theme ${t.theme}: ${lead.title}`)].filter(Boolean);
    return pair.length ? `<li><span class="theme">${escapeHtml(t.theme)}</span> <span class="pair">${pair.join('<span class="sep"> · </span>')}</span></li>` : '';
  }).filter(Boolean);
  if (!rows.length) return '';
  return `<details class="tune"><summary>Tune themes <span class="count">(${rows.length})</span></summary>` +
    `<p class="tune__note">Themes are the topics people argued about. More or Less here shapes tomorrow’s ranking, not just this story’s.</p>` +
    `<ul>${rows.join('')}</ul></details>`;
}

export function renderLead(lead: LeadStory, style: 'editorial' | 'bullets', showThemeLinks: boolean): string {
  const out: string[] = [];
  out.push(`<h2${anchorAttr(lead.anchor)}>${linked(lead.title, safeHref(lead.url, safeHref(lead.discussionUrl, '')))}</h2>`);
  const meta = [escapeHtml(lead.domain || lead.sourceTitle || '')];
  if (lead.isHn !== false || lead.isReddit) {
    meta.push(`${lead.points} points`, `${lead.comments} comments`, linked('discussion',lead.discussionUrl));
  }
  if (lead.isReddit) meta.unshift('Reddit');
  if (lead.archived) meta.push('archived copy');
  meta.push(...coverage(lead));
  out.push(`<p>${meta.filter(Boolean).join(' · ')}</p>`);
  out.push(renderArticle(lead, style));

  if ((lead.isHn !== false || lead.isReddit) && lead.narrative) {
    out.push('<h3 class="discussion__title">Discussion</h3>');
    out.push(`<p>${escapeHtml(lead.narrative)}</p>`);
  }
  for (const quote of (lead.isHn !== false || lead.isReddit) ? lead.quotes : []) {
    const redditLink = /^https:\/\/www\.reddit\.com\/r\/[A-Za-z0-9_]{2,21}\/comments\/[a-z0-9]{1,32}\/$/.test(lead.discussionUrl) && /^t1_[a-z0-9]{1,32}$/.test(quote.commentId)
      ? `${lead.discussionUrl}_/${quote.commentId.slice(3)}/` : '';
    out.push(`<blockquote>${escapeHtml(quote.text)} — ${lead.isReddit ? linked('a commenter',redditLink) : `<a rel="noopener noreferrer" href="${commentUrl(quote.commentId)}">${escapeHtml(quote.author)}</a>`}</blockquote>`);
  }

  if (lead.reactions?.length) out.push(renderReactions(lead.reactions));
  out.push(votes([['Like', lead.likeHref], ['Less like this', lead.lessHref, 'less']], lead.title));
  if (showThemeLinks && lead.isHn !== false) out.push(tuneThemes(lead));
  return out.join('\n');
}

const STANCE_PHRASE: Record<string, string> = { supportive: 'were mostly supportive', skeptical: 'were mostly skeptical',
  mocking: 'mostly mocked it', mixed: 'were divided', informational: 'mostly shared the news' };

function socialLink(link: SocialLink): string {
  return linked(`@${link.handle}`, link.url ?? '');
}

/**
 * One "Reactions" paragraph: per network, the checked gist (or a plain stance phrase) and up to two
 * verified quotes from public posts, each linked to its post.
 */
export function renderReactions(reactions: RenderReaction[]): string {
  const parts = reactions.map(r => {
    const said = r.gist ?? `People you follow on ${r.network} ${STANCE_PHRASE[r.stance] ?? 'discussed it'}.`;
    const lead = new RegExp(`\\b${r.network}\\b`, 'i').test(said) ? '' : `On ${escapeHtml(r.network)}: `;
    const quotes = r.quotes.map(q => ` “${escapeHtml(q.text)}” (${socialLink(q)})`).join('');
    return `${lead}${escapeHtml(said)}${quotes}`;
  });
  return `<p>Reactions: ${parts.join(' ')}</p>`;
}

/** "Among people you follow": each topic's checked summary, code-supplied counts, 1–3 linked public posts. */
export function renderTopics(topics: RenderTopic[]): string {
  if (!topics.length) return '';
  const out = ['<h2>Among people you follow</h2>'];
  for (const t of topics) {
    out.push(`<h3>${escapeHtml(t.title)}</h3>`);
    const counts = `${t.people} ${t.people === 1 ? 'person' : 'people'} you follow · ${t.posts} ${t.posts === 1 ? 'post' : 'posts'} · ${t.networks.join(', ')}`;
    out.push(`<p>${escapeHtml(t.summary)} (${escapeHtml(counts)})</p>`);
    if (t.links.length) out.push(`<ul>${t.links.map(l => `<li>${socialLink(l)}: ${escapeHtml(l.text)}</li>`).join('')}</ul>`);
    out.push(votes([['Like', t.likeHref], ['Less like this', t.lessHref, 'less'], ...(t.muteHref ? [['Mute this topic', t.muteHref, 'mute'] as Vote] : [])], t.title));
  }
  return out.join('\n');
}

const anchorAttr = (anchor?: string) => anchor && /^[A-Za-z0-9_-]+$/.test(anchor) ? ` id="${anchor}"` : '';

function linked(text: string, url: string): string {
  const href = safeHref(url, '');
  if (!href) return escapeHtml(text);
  return `<a rel="noopener noreferrer" href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;
}

/**
 * "Widely covered · N sources" and "Also covered by" with each source linked to its own item (M8), or the
 * older unlinked "also in". Returns escaped HTML parts.
 */
function coverage(story: { alsoIn?: string[]; alsoCovered?: CoveredBy[]; widely?: number }): string[] {
  const parts: string[] = [];
  if (story.widely) parts.push(`Widely covered · ${story.widely} sources`);
  if (story.alsoCovered?.length) parts.push(`Also covered by: ${story.alsoCovered.map(c => linked(c.source, c.url)).join(', ')}`);
  else if (story.alsoIn?.length) parts.push(`also in: ${escapeHtml(story.alsoIn.join(', '))}`);
  return parts;
}

export function renderBrief(brief: BriefStory): string {
  const meta = [escapeHtml(brief.domain || brief.sourceTitle || '')];
  if (brief.isHn !== false) meta.push(`${brief.points} points`);
  meta.push(...coverage(brief));
  const line = brief.oneLine && brief.oneLine !== brief.title ? ` — ${escapeHtml(brief.oneLine)}` : '';
  const briefVotes: Vote[] = [['Like', brief.likeHref], ...(brief.lessHref ? [['Less like this', brief.lessHref, 'less'] as Vote] : [])];
  return `<p${anchorAttr(brief.anchor)}>${linked(brief.title,brief.url)}${line} (${meta.filter(Boolean).join(' · ')})${votes(briefVotes, brief.title, 'span', ' · ')}</p>`;
}

/** Counts only generated, escaped HTML; never used to sanitize source HTML. */
export function renderedWords(html: string): number {
  return countWords(html.replace(/<[^>]*>/g, ' '));
}

/**
 * Render an edition as plain, RSS-friendly HTML (h2, h3, p, ul, blockquote),
 * with no CSS and no JavaScript. Every untrusted string is escaped; feedback
 * links are signed URLs minted by the caller.
 */
export function renderEdition(input: EditionRenderInput): string {
  const out: string[] = [];
  out.push(`<h2>${input.sections ? '' : 'Hacker News — '}${escapeHtml(input.day)}</h2>`);
  out.push(`<p>${input.storyCount} stories · about ${input.minutes} ${input.minutes === 1 ? 'minute' : 'minutes'}</p>`);
  if (input.social?.summary) out.push(`<p>${escapeHtml(input.social.summary)}</p>`);

  for (const lead of input.leads) {
    out.push(renderLead(lead, input.style, input.showThemeLinks));
  }
  if (input.social?.topics.length) out.push(renderTopics(input.social.topics));

  if (input.sections) {
    if (input.sections.some(s => s.briefs.length || s.omittedCount)) out.push('<h2>In brief</h2>');
    for (const section of input.sections) {
      if (!section.briefs.length && !section.omittedCount) continue;
      out.push(`<h3 class="brief-section">${escapeHtml(section.name)}</h3>`);
      for (const brief of section.briefs) out.push(renderBrief(brief));
      if (section.omittedCount) {
        const more = `and ${section.omittedCount} more`;
        const leftOut = input.leftOut?.href ?? '';
        // HN keeps its front-page link; every section also links to what the edition left out.
        out.push(`<p>${section.isHn ? `${linked(more,`https://news.ycombinator.com/front?day=${encodeURIComponent(input.day)}`)}${leftOut ? ` · ${linked('left out here', leftOut)}` : ''}`
          : linked(more, leftOut)}</p>`);
      }
    }
  } else {
    if (input.briefs.length) {
      out.push('<h3 class="brief-section">In brief</h3>');
      for (const brief of input.briefs) out.push(renderBrief(brief));
    }
    if (input.omittedCount) out.push(`<p>and ${input.omittedCount} more on the ${linked('front page',`https://news.ycombinator.com/front?day=${encodeURIComponent(input.day)}`)}</p>`);
  }

  if (input.leftOut?.count) out.push(`<p>${linked(`What was left out (${input.leftOut.count})`, input.leftOut.href)}</p>`);
  if (input.models.length > 0) {
    out.push(`<p>Models: ${escapeHtml(input.models.join(', '))}</p>`);
  }
  return out.join('\n');
}
