import {
  escapeHtml, safeHref, hnCommentUrl, reactionParts, redditQuoteUrl,
  socialLinkLabel, themeVoteLinks, topicCountsText,
} from '../edition/text.ts';
import type { BriefStory, EditionRenderInput, LeadStory, RenderTopic } from '../edition/render.ts';

/** Keep the HTML part under 100 KB so Gmail does not clip the message. */
export const EDITION_EMAIL_MAX_HTML_BYTES = 100_000;

const PAPER = '#f8f3e6';
const DESK = '#e8dfca';
const PAPER_2 = '#efe7d2';
const INK = '#1d1a15';
const INK_2 = '#413a2f';
const MUTED = '#655b4c';
const HAIRLINE = '#c9bca1';
const ACCENT = '#1b5a37';
const SERIF = "Georgia, 'Times New Roman', serif";

const S = {
  body: `margin:0;padding:0;background-color:${DESK};`,
  outer: `background-color:${DESK};padding:20px 10px;`,
  sheet: `max-width:640px;margin:0 auto;background-color:${PAPER};color:${INK};font-family:${SERIF};font-size:17px;line-height:1.55;border-top:3px solid ${INK};border-bottom:3px solid ${INK};`,
  inner: 'padding:20px 22px 24px;',
  brand: `margin:0 0 4px;font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:${ACCENT};font-weight:bold;`,
  title: `margin:0 0 6px;font-size:28px;line-height:1.15;font-weight:normal;color:${INK};`,
  meta: `margin:0 0 8px;font-size:13px;line-height:1.4;color:${MUTED};`,
  label: `margin:24px 0 10px;padding-bottom:5px;border-bottom:1px solid ${INK};font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:${ACCENT};font-weight:bold;`,
  sublabel: `margin:18px 0 8px;font-size:11px;letter-spacing:0.11em;text-transform:uppercase;color:${MUTED};font-weight:bold;`,
  story: `margin:0 0 22px;padding:0 0 16px;border-bottom:1px solid ${HAIRLINE};`,
  leadTitle: `margin:0 0 8px;font-size:23px;line-height:1.18;font-weight:normal;`,
  briefTitle: `margin:0 0 4px;font-size:17px;line-height:1.3;font-weight:bold;`,
  summary: `margin:0 0 10px;color:${INK_2};font-size:17px;line-height:1.6;`,
  discussionHead: `margin:14px 0 5px;font-size:11px;letter-spacing:0.1em;text-transform:uppercase;color:${MUTED};font-weight:bold;`,
  quote: `margin:9px 0;padding:2px 0 2px 12px;border-left:2px solid ${HAIRLINE};color:${INK_2};font-style:italic;`,
  small: `margin:0 0 6px;font-size:13px;line-height:1.45;color:${MUTED};`,
  links: `margin:8px 0 0;font-size:13px;line-height:1.6;`,
  footer: `margin:0;font-size:12px;line-height:1.55;color:${MUTED};`,
  hr: `border:0;border-top:1px solid ${HAIRLINE};margin:20px 0;`,
  ul: `margin:6px 0 10px;padding-left:20px;color:${INK_2};`,
  li: `margin:0 0 4px;`,
};

function anchorStyle(color = ACCENT): string {
  return `color:${color};text-decoration:underline;`;
}

function a(url: string, label: string, style = anchorStyle()): string {
  const href = safeHref(url, '');
  if (!href) return escapeHtml(label);
  return `<a href="${escapeHtml(href)}" rel="noopener noreferrer" style="${style}">${escapeHtml(label)}</a>`;
}

function anchorUrl(editionUrl: string, anchor?: string): string {
  return anchor && /^[A-Za-z0-9_-]+$/.test(anchor) ? `${editionUrl}#${anchor}` : editionUrl;
}

function sourceLabel(story: { domain?: string; sourceTitle?: string }): string {
  return story.domain || story.sourceTitle || '';
}

function feedbackLinks(story: { likeHref?: string; lessHref?: string }, editionUrl: string, anchor?: string, extra: Array<[string, string]> = []): Array<[string, string]> {
  const links: Array<[string, string]> = [];
  if (story.likeHref) links.push(['Like', story.likeHref]);
  if (story.lessHref) links.push(['Less like this', story.lessHref]);
  for (const [label, href] of extra) if (href) links.push([label, href]);
  links.push(['Why is this here?', anchorUrl(editionUrl, anchor)]);
  return links;
}

function linkRowHtml(links: Array<[string, string]>): string {
  if (!links.length) return '';
  return `<p style="${S.links}">${links.map(([label, href]) => a(href, label)).join(`<span style="color:${MUTED};"> · </span>`)}</p>`;
}

function linkRowText(links: Array<[string, string]>): string[] {
  return links.map(([label, href]) => {
    const safe = safeHref(href, '');
    return safe ? `${label}: ${safe}` : `${label}: (unavailable)`;
  });
}

function coverageTextHtml(story: { widely?: number; alsoCovered?: Array<{ source: string; url: string }>; alsoIn?: string[] }): string[] {
  const parts: string[] = [];
  if (story.widely) parts.push(escapeHtml(`Widely covered · ${story.widely} sources`));
  if (story.alsoCovered?.length) {
    parts.push(`Also covered by: ${story.alsoCovered.map(c => a(c.url, c.source)).join(', ')}`);
  } else if (story.alsoIn?.length) {
    parts.push(escapeHtml(`also in: ${story.alsoIn.join(', ')}`));
  }
  return parts;
}

function coverageText(story: { widely?: number; alsoCovered?: Array<{ source: string; url: string }>; alsoIn?: string[] }): string[] {
  const parts: string[] = [];
  if (story.widely) parts.push(`Widely covered · ${story.widely} sources`);
  if (story.alsoCovered?.length) {
    parts.push(`Also covered by: ${story.alsoCovered.map(c => {
      const href = safeHref(c.url, '');
      return href ? `${c.source} <${href}>` : c.source;
    }).join(', ')}`);
  } else if (story.alsoIn?.length) {
    parts.push(`also in: ${story.alsoIn.join(', ')}`);
  }
  return parts;
}

function reactionHtml(lead: LeadStory): string {
  if (!lead.reactions?.length) return '';
  const body = reactionParts(lead.reactions).map(r => {
    const quotes = r.quotes.map(q => {
      const handle = escapeHtml(socialLinkLabel(q));
      const linkedHandle = q.url ? a(q.url, socialLinkLabel(q)) : handle;
      return ` “${escapeHtml(q.text)}” (${linkedHandle})`;
    }).join('');
    return `${escapeHtml(r.prefix)}${escapeHtml(r.said)}${quotes}`;
  }).join(' ');
  return `<p style="${S.summary}"><strong style="color:${MUTED};">Reactions:</strong> ${body}</p>`;
}

function reactionPlain(lead: LeadStory): string {
  if (!lead.reactions?.length) return '';
  return `Reactions: ${reactionParts(lead.reactions).map(r => {
    const quotes = r.quotes.map(q => {
      const href = safeHref(q.url, '');
      return ` “${q.text}” (${socialLinkLabel(q)}${href ? ` <${href}>` : ''})`;
    }).join('');
    return `${r.prefix}${r.said}${quotes}`;
  }).join(' ')}`;
}

function leadMetaHtml(lead: LeadStory): string {
  const parts: string[] = [];
  const source = sourceLabel(lead);
  if (source) parts.push(escapeHtml(source));
  if (lead.isHn !== false || lead.isReddit) {
    if (lead.isReddit) parts.push('Reddit');
    parts.push(escapeHtml(`${lead.points} points`), escapeHtml(`${lead.comments} comments`));
    const discussion = safeHref(lead.discussionUrl, '');
    if (discussion) parts.push(a(discussion, 'discussion'));
  }
  if (lead.archived) parts.push('archived copy');
  parts.push(...coverageTextHtml(lead));
  return `<p style="${S.meta}">${parts.filter(Boolean).join(` <span style="color:${MUTED};">·</span> `)}</p>`;
}

function leadMetaPlain(lead: LeadStory): string {
  const parts: string[] = [];
  const source = sourceLabel(lead);
  if (source) parts.push(source);
  if (lead.isHn !== false || lead.isReddit) {
    if (lead.isReddit) parts.push('Reddit');
    parts.push(`${lead.points} points`, `${lead.comments} comments`);
    const discussion = safeHref(lead.discussionUrl, '');
    if (discussion) parts.push(`discussion: ${discussion}`);
  }
  if (lead.archived) parts.push('archived copy');
  parts.push(...coverageText(lead));
  return parts.filter(Boolean).join(' · ');
}

function leadArticleHtml(lead: LeadStory, style: EditionRenderInput['style']): string {
  if (style === 'bullets' && lead.keyPoints.length > 0) {
    return `<ul style="${S.ul}">${lead.keyPoints.map(k => `<li style="${S.li}">${escapeHtml(k)}</li>`).join('')}</ul>`;
  }
  return lead.summary ? `<p style="${S.summary}">${escapeHtml(lead.summary)}</p>` : '';
}

function leadArticlePlain(lead: LeadStory, style: EditionRenderInput['style']): string[] {
  if (style === 'bullets' && lead.keyPoints.length > 0) return lead.keyPoints.map(k => `- ${k}`);
  return lead.summary ? [lead.summary] : [];
}

function leadHtml(lead: LeadStory, input: EditionRenderInput, editionUrl: string): string {
  const out: string[] = [`<div style="${S.story}">`];
  const titleUrl = safeHref(lead.url, safeHref(lead.discussionUrl, ''));
  out.push(`<h3 style="${S.leadTitle}">${titleUrl ? a(titleUrl, lead.title, `color:${INK};text-decoration:underline;`) : escapeHtml(lead.title)}</h3>`);
  out.push(leadMetaHtml(lead));
  out.push(leadArticleHtml(lead, input.style));
  if ((lead.isHn !== false || lead.isReddit) && lead.narrative) {
    out.push(`<p style="${S.discussionHead}">Discussion</p><p style="${S.summary}">${escapeHtml(lead.narrative)}</p>`);
  }
  for (const quote of (lead.isHn !== false || lead.isReddit) ? lead.quotes : []) {
    let attribution: string;
    if (lead.isReddit) {
      const redditLink = redditQuoteUrl(lead.discussionUrl, quote.commentId);
      attribution = redditLink ? a(redditLink, 'a commenter') : 'a commenter';
    } else {
      attribution = a(hnCommentUrl(quote.commentId), quote.author);
    }
    out.push(`<blockquote style="${S.quote}">${escapeHtml(quote.text)} — ${attribution}</blockquote>`);
  }
  const reactions = reactionHtml(lead);
  if (reactions) out.push(reactions);
  out.push(linkRowHtml(feedbackLinks(lead, editionUrl, lead.anchor, themeVoteLinks(lead, input.showThemeLinks))));
  out.push('</div>');
  return out.join('');
}

function leadPlain(lead: LeadStory, input: EditionRenderInput, editionUrl: string): string[] {
  const lines: string[] = [];
  lines.push(lead.title);
  const titleUrl = safeHref(lead.url, safeHref(lead.discussionUrl, ''));
  if (titleUrl) lines.push(titleUrl);
  const meta = leadMetaPlain(lead);
  if (meta) lines.push(meta);
  lines.push(...leadArticlePlain(lead, input.style).map(line => `  ${line}`));
  if ((lead.isHn !== false || lead.isReddit) && lead.narrative) {
    lines.push('Discussion', `  ${lead.narrative}`);
  }
  for (const quote of (lead.isHn !== false || lead.isReddit) ? lead.quotes : []) {
    let attribution: string;
    if (lead.isReddit) {
      const redditLink = redditQuoteUrl(lead.discussionUrl, quote.commentId);
      attribution = redditLink ? `a commenter <${redditLink}>` : 'a commenter';
    } else {
      attribution = `${quote.author} <${hnCommentUrl(quote.commentId)}>`;
    }
    lines.push(`  “${quote.text}” — ${attribution}`);
  }
  const reactions = reactionPlain(lead);
  if (reactions) lines.push(reactions);
  lines.push(...linkRowText(feedbackLinks(lead, editionUrl, lead.anchor, themeVoteLinks(lead, input.showThemeLinks))));
  return lines;
}

function topicHtml(topic: RenderTopic): string {
  const out: string[] = [`<div style="${S.story}">`];
  out.push(`<h3 style="margin:0 0 6px;font-size:19px;line-height:1.25;font-weight:normal;">${escapeHtml(topic.title)}</h3>`);
  out.push(`<p style="${S.summary}">${escapeHtml(topic.summary)} <span style="color:${MUTED};font-size:13px;">(${escapeHtml(topicCountsText(topic))})</span></p>`);
  if (topic.links.length) {
    out.push(`<ul style="${S.ul}">${topic.links.map(l => {
      const handle = l.url ? a(l.url, socialLinkLabel(l)) : escapeHtml(socialLinkLabel(l));
      return `<li style="${S.li}">${handle}: ${escapeHtml(l.text)}</li>`;
    }).join('')}</ul>`);
  }
  const links: Array<[string, string]> = [['Like', topic.likeHref], ['Less like this', topic.lessHref]];
  if (topic.muteHref) links.push(['Mute this topic', topic.muteHref]);
  out.push(linkRowHtml(links));
  out.push('</div>');
  return out.join('');
}

function topicPlain(topic: RenderTopic): string[] {
  const lines: string[] = [topic.title, `  ${topic.summary} (${topicCountsText(topic)})`];
  for (const l of topic.links) {
    const href = safeHref(l.url ?? '', '');
    lines.push(`  ${socialLinkLabel(l)}${href ? ` <${href}>` : ''}: ${l.text}`);
  }
  const links: Array<[string, string]> = [['Like', topic.likeHref], ['Less like this', topic.lessHref]];
  if (topic.muteHref) links.push(['Mute this topic', topic.muteHref]);
  lines.push(...linkRowText(links));
  return lines;
}

function briefHtml(brief: BriefStory, editionUrl: string): string {
  const out: string[] = [`<div style="margin:0 0 13px;padding:0 0 11px;border-bottom:1px solid ${PAPER_2};">`];
  const href = safeHref(brief.url, '');
  out.push(`<p style="${S.briefTitle}">${href ? a(href, brief.title, `color:${INK};text-decoration:underline;`) : escapeHtml(brief.title)}</p>`);
  const line = brief.oneLine && brief.oneLine !== brief.title ? ` ${escapeHtml(brief.oneLine)}` : '';
  const source = sourceLabel(brief);
  const cover = coverageTextHtml(brief);
  const metaParts = [source ? escapeHtml(source) : '', ...cover].filter(Boolean);
  if (line || metaParts.length) {
    out.push(`<p style="margin:0 0 2px;font-size:15px;line-height:1.45;color:${INK_2};">${line}${metaParts.length ? ` <span style="color:${MUTED};font-size:13px;">(${metaParts.join(` <span style="color:${MUTED};">·</span> `)})</span>` : ''}</p>`);
  }
  const links = feedbackLinks(brief, editionUrl, brief.anchor);
  out.push(linkRowHtml(links));
  out.push('</div>');
  return out.join('');
}

function briefPlain(brief: BriefStory, editionUrl: string): string[] {
  const lines: string[] = [brief.title];
  const href = safeHref(brief.url, '');
  if (href) lines.push(href);
  const line = brief.oneLine && brief.oneLine !== brief.title ? brief.oneLine : '';
  const source = sourceLabel(brief);
  const metaParts = [source, ...coverageText(brief)].filter(Boolean).join(' · ');
  if (line || metaParts) lines.push(`  ${line}${metaParts ? `${line ? ' ' : ''}(${metaParts})` : ''}`.trimEnd());
  lines.push(...linkRowText(feedbackLinks(brief, editionUrl, brief.anchor)));
  return lines;
}

interface PreparedBriefs {
  sections: Array<{ name: string; briefs: BriefStory[]; omittedCount: number; dropped: number; isHn: boolean }>;
  dropped: number;
}

function prepareBriefs(input: EditionRenderInput, keep: number): PreparedBriefs {
  const sourceSections = input.sections?.map(section => ({ ...section, briefs: [...section.briefs], dropped: 0 }))
    ?? (input.briefs.length || input.omittedCount ? [{ name: 'In brief', isHn: false, briefs: [...input.briefs], omittedCount: input.omittedCount, dropped: 0 }] : []);
  let remaining = keep;
  let dropped = 0;
  for (const section of sourceSections) {
    const total = section.briefs.length;
    if (remaining >= total) {
      remaining -= total;
      continue;
    }
    const keepHere = Math.max(0, remaining);
    section.dropped = total - keepHere;
    dropped += section.dropped;
    section.briefs = section.briefs.slice(0, keepHere);
    remaining = 0;
  }
  return { sections: sourceSections, dropped };
}

function renderWith(input: EditionRenderInput, opts: {
  editionUrl: string; unsubscribeUrl: string; settingsUrl: string; title: string;
}, keepBriefs: number): { html: string; text: string; prepared: PreparedBriefs } {
  const { sections, dropped } = prepareBriefs(input, keepBriefs);
  const html: string[] = [];
  const text: string[] = [];

  html.push(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(opts.title)}</title></head>`);
  html.push(`<body style="${S.body}"><div style="${S.outer}"><div style="${S.sheet}"><div style="${S.inner}">`);
  html.push(`<p style="${S.brand}">Lightcone Forest</p>`);
  html.push(`<h1 style="${S.title}">${escapeHtml(opts.title)}</h1>`);
  html.push(`<p style="${S.meta}">${escapeHtml(`${input.storyCount} ${input.storyCount === 1 ? 'story' : 'stories'} · about ${input.minutes} ${input.minutes === 1 ? 'minute' : 'minutes'}`)}</p>`);
  html.push(`<p style="${S.links}">${a(opts.editionUrl, 'Read the full edition on the web')}</p>`);

  text.push(`Lightcone Forest`, opts.title, `${input.storyCount} ${input.storyCount === 1 ? 'story' : 'stories'} · about ${input.minutes} ${input.minutes === 1 ? 'minute' : 'minutes'}`);
  const editionHref = safeHref(opts.editionUrl, '');
  if (editionHref) text.push(`Read the full edition on the web: ${editionHref}`);
  text.push('');

  if (input.social?.summary) {
    html.push(`<p style="${S.summary}">${escapeHtml(input.social.summary)}</p>`);
    text.push(input.social.summary, '');
  }

  if (input.leads.length) {
    html.push(`<h2 style="${S.label}">Front page</h2>`);
    text.push('FRONT PAGE', '');
    for (const lead of input.leads) {
      html.push(leadHtml(lead, input, opts.editionUrl));
      text.push(...leadPlain(lead, input, opts.editionUrl), '');
    }
  }

  if (input.social?.topics.length) {
    html.push(`<h2 style="${S.label}">Among people you follow</h2>`);
    text.push('AMONG PEOPLE YOU FOLLOW', '');
    for (const topic of input.social.topics) {
      html.push(topicHtml(topic));
      text.push(...topicPlain(topic), '');
    }
  }

  const hasBriefs = sections.some(section => section.briefs.length || section.omittedCount || section.dropped);
  if (hasBriefs) {
    html.push(`<h2 style="${S.label}">In brief</h2>`);
    text.push('IN BRIEF', '');
    for (const section of sections) {
      if (!section.briefs.length && !section.omittedCount && !section.dropped) continue;
      html.push(`<h3 style="${S.sublabel}">${escapeHtml(section.name)}</h3>`);
      text.push(section.name.toUpperCase());
      for (const brief of section.briefs) {
        html.push(briefHtml(brief, opts.editionUrl));
        text.push(...briefPlain(brief, opts.editionUrl), '');
      }
      const more = section.omittedCount + section.dropped;
      if (more > 0) {
        const label = `and ${more} more ${more === 1 ? 'item' : 'items'} on the web`;
        html.push(`<p style="${S.small}">${editionHref ? a(opts.editionUrl, label) : escapeHtml(label)}</p>`);
        text.push(`${label}${editionHref ? `: ${editionHref}` : ''}`, '');
      }
    }
  }

  html.push(`<hr style="${S.hr}">`);
  html.push(`<p style="${S.links}">${a(opts.editionUrl, 'Read the full edition on the web')}</p>`);
  html.push(`<p style="${S.footer}">You are receiving this because you turned on “Send each new edition by email” for your Lightcone Forest account.</p>`);
  html.push(`<p style="${S.footer}">${a(opts.unsubscribeUrl, 'Unsubscribe from edition emails')} · ${a(opts.settingsUrl, 'Change this setting')}</p>`);
  html.push('</div></div></div></body></html>');

  text.push('--');
  if (editionHref) text.push(`Read the full edition on the web: ${editionHref}`);
  text.push('You are receiving this because you turned on "Send each new edition by email" for your Lightcone Forest account.');
  const unsubHref = safeHref(opts.unsubscribeUrl, '');
  const settingsHref = safeHref(opts.settingsUrl, '');
  if (unsubHref) text.push(`Unsubscribe from edition emails: ${unsubHref}`);
  if (settingsHref) text.push(`Change this setting: ${settingsHref}`);
  text.push('');

  return { html: html.join(''), text: text.join('\n'), prepared: { sections, dropped } };
}

export interface EditionEmailRendered {
  subject: string;
  html: string;
  text: string;
  briefsShown: number;
  briefsDropped: number;
  htmlBytes: number;
}

export interface RenderEditionEmailOptions {
  editionId: string;
  day: string;
  title: string | null;
  data: EditionRenderInput;
  editionUrl: string;
  unsubscribeUrl: string;
  settingsUrl: string;
  maxHtmlBytes?: number;
}

/**
 * Render the HTML and plain-text parts of one edition mail from the edition's structured data.
 * Inline styles only: no images, web fonts, remote CSS or tracking URLs. If the HTML exceeds the
 * size budget, In brief is shortened first and the mail says how many more items are on the web.
 */
export function renderEditionEmail(opts: RenderEditionEmailOptions): EditionEmailRendered {
  const maxBytes = opts.maxHtmlBytes ?? EDITION_EMAIL_MAX_HTML_BYTES;
  const title = opts.title?.trim() || `Daily edition — ${opts.day}`;
  const totalBriefs = (opts.data.sections ?? []).reduce((n, section) => n + section.briefs.length, 0)
    + (opts.data.sections ? 0 : opts.data.briefs.length);
  const renderOpts = { editionUrl: opts.editionUrl, unsubscribeUrl: opts.unsubscribeUrl, settingsUrl: opts.settingsUrl, title };
  let rendered = renderWith(opts.data, renderOpts, totalBriefs);
  let shown = totalBriefs;
  if (Buffer.byteLength(rendered.html, 'utf8') > maxBytes && totalBriefs > 0) {
    let low = 0;
    let high = totalBriefs;
    let best = renderWith(opts.data, renderOpts, 0);
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = renderWith(opts.data, renderOpts, mid);
      if (Buffer.byteLength(candidate.html, 'utf8') <= maxBytes) {
        best = candidate;
        shown = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    rendered = best;
  }
  return {
    subject: title,
    html: rendered.html,
    text: rendered.text,
    briefsShown: shown,
    briefsDropped: totalBriefs - shown,
    htmlBytes: Buffer.byteLength(rendered.html, 'utf8'),
  };
}

/** Whether an edition's stored data has anything to send (stories, briefs or social topics). */
export function editionDataHasContent(data: unknown): data is EditionRenderInput {
  if (!data || typeof data !== 'object') return false;
  const input = data as Partial<EditionRenderInput>;
  if (!Array.isArray(input.leads)) return false;
  const briefs = Array.isArray(input.sections)
    ? input.sections.reduce((n, section) => n + (Array.isArray(section?.briefs) ? section.briefs.length : 0), 0)
    : Array.isArray(input.briefs) ? input.briefs.length : 0;
  return input.leads.length > 0 || briefs > 0 || (Array.isArray(input.social?.topics) && input.social.topics.length > 0);
}
