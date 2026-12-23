/**
 * Text and link helpers shared by the web edition renderer and the email renderer (#22). Keeping
 * the wording here means the two renderers don't drift; mail renders from edition data, not HTML.
 */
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

export const STANCE_PHRASE: Record<string, string> = {
  supportive: 'were mostly supportive', skeptical: 'were mostly skeptical',
  mocking: 'mostly mocked it', mixed: 'were divided', informational: 'mostly shared the news',
};

export function topicCountsText(topic: { people: number; posts: number; networks: string[] }): string {
  return `${topic.people} ${topic.people === 1 ? 'person' : 'people'} you follow · ${topic.posts} ${topic.posts === 1 ? 'post' : 'posts'} · ${topic.networks.join(', ')}`;
}

export function socialLinkLabel(link: { handle: string }): string {
  return `@${link.handle}`;
}

export function redditQuoteUrl(discussionUrl: string, commentId: string): string {
  return /^https:\/\/www\.reddit\.com\/r\/[A-Za-z0-9_]{2,21}\/comments\/[a-z0-9]{1,32}\/$/.test(discussionUrl)
    && /^t1_[a-z0-9]{1,32}$/.test(commentId) ? `${discussionUrl}_/${commentId.slice(3)}/` : '';
}

export function hnCommentUrl(commentId: string): string {
  return `https://news.ycombinator.com/item?id=${commentId}`;
}

/** Theme votes name the theme in plain words, so "Repair" never stands alone. */
export function themeVoteLinks(
  lead: { isHn?: boolean; themeLinks: Array<{ theme: string; likeHref: string; lessHref: string }> },
  showThemeLinks: boolean,
): Array<[string, string]> {
  if (!showThemeLinks || lead.isHn === false) return [];
  return lead.themeLinks.flatMap(t => [[`More like theme: ${t.theme}`, t.likeHref], [`Less like theme: ${t.theme}`, t.lessHref]] as Array<[string, string]>);
}

export interface ReactionTextPart {
  network: string;
  prefix: string;
  said: string;
  quotes: Array<{ text: string; handle: string; url: string | null }>;
}

/** The checked reaction text for one network, before HTML escaping or plain-text wrapping. */
export function reactionParts(reactions: Array<{
  network: string; gist: string | null; stance: string;
  quotes: Array<{ text: string; handle: string; url: string | null }>;
}>): ReactionTextPart[] {
  return reactions.map(r => {
    const said = r.gist ?? `People you follow on ${r.network} ${STANCE_PHRASE[r.stance] ?? 'discussed it'}.`;
    const prefix = new RegExp(`\\b${r.network}\\b`, 'i').test(said) ? '' : `On ${r.network}: `;
    return { network: r.network, prefix, said, quotes: r.quotes };
  });
}
