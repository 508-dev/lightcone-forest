import { encode as qpEncode, wrap as qpWrap } from 'nodemailer/lib/qp';
import { encode as base64Encode, wrap as base64Wrap } from 'nodemailer/lib/base64';
import {
  escapeHtml, safeHref, hnCommentUrl, reactionParts, redditQuoteUrl,
  socialLinkLabel, topicCountsText,
} from '../edition/text.ts';
import { reissueFeedbackUrl } from '../links.ts';
import type { BriefStory, EditionRenderInput, LeadStory, RenderTopic } from '../edition/render.ts';

/** Keep the encoded HTML part (quoted-printable or base64 on the wire) at or under 90 KB so Gmail
 * (which clips over about 102 KB) has a comfortable margin. */
export const EDITION_EMAIL_MAX_ENCODED_BYTES = 90_000;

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
  body: `margin:0;padding:0;background:${DESK};`,
  outer: `background:${DESK};padding:16px 8px;`,
  sheet: `max-width:640px;margin:0 auto;background:${PAPER};color:${INK};font-family:${SERIF};font-size:17px;line-height:1.55;border-top:3px solid ${INK};border-bottom:3px solid ${INK};`,
  inner: 'padding:18px 20px 22px;',
  brand: `margin:0 0 4px;font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:${ACCENT};font-weight:700;`,
  title: 'margin:0 0 4px;font-size:27px;line-height:1.15;font-weight:400;',
  meta: `margin:0 0 8px;font-size:13px;line-height:1.4;color:${MUTED};`,
  label: `margin:22px 0 8px;padding-bottom:4px;border-bottom:1px solid ${INK};font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:${ACCENT};font-weight:700;`,
  sublabel: `margin:16px 0 6px;font-size:11px;letter-spacing:.11em;text-transform:uppercase;color:${MUTED};font-weight:700;`,
  story: `margin:0 0 18px;padding:0 0 13px;border-bottom:1px solid ${HAIRLINE};color:${INK_2};`,
  leadTitle: 'margin:0 0 6px;font-size:22px;line-height:1.18;font-weight:400;',
  brief: `margin:0 0 11px;padding:0 0 9px;border-bottom:1px solid ${PAPER_2};color:${INK_2};`,
  briefTitle: 'margin:0 0 3px;font-size:17px;line-height:1.3;font-weight:700;',
  summary: 'margin:0 0 8px;',
  discussion: `margin:12px 0 4px;font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:${MUTED};font-weight:700;`,
  quote: `margin:8px 0;padding:1px 0 1px 10px;border-left:2px solid ${HAIRLINE};font-style:italic;`,
  small: `margin:0 0 5px;font-size:13px;line-height:1.45;color:${MUTED};`,
  links: 'margin:4px 0 0;line-height:1.4;',
  feedback: 'margin:2px 0 0;line-height:1.4;',
  tap: `display:inline-block;padding:10px 8px;font-size:15px;line-height:1.2;color:${ACCENT};`,
  footer: `margin:0 0 4px;font-size:12px;line-height:1.55;color:${MUTED};`,
  hr: `border:0;border-top:1px solid ${HAIRLINE};margin:16px 0;`,
  ul: 'margin:4px 0 8px;padding-left:18px;',
  li: 'margin:0 0 3px;',
};

function a(url: string, label: string, style = `color:${ACCENT};`): string {
  const href = safeHref(url, '');
  if (!href) return escapeHtml(label);
  return `<a href="${escapeHtml(href)}" style="${style}">${escapeHtml(label)}</a>`;
}

function anchorUrl(editionUrl: string, anchor?: string): string {
  return anchor && /^[A-Za-z0-9_-]+$/.test(anchor) ? `${editionUrl}#${anchor}` : editionUrl;
}

function sourceLabel(story: { domain?: string; sourceTitle?: string }): string {
  return story.domain || story.sourceTitle || '';
}

interface LinkContext {
  editionUrl: string;
  reissue: (href: string) => string | null;
}

function reissueLink(ctx: LinkContext, links: Array<[string, string]>, label: string, href: string | undefined): void {
  if (!href) return;
  const out = ctx.reissue(href);
  if (out) links.push([label, out]);
}

function feedbackLinks(story: { likeHref?: string; lessHref?: string }, ctx: LinkContext, anchor?: string, extra: Array<[string, string]> = []): Array<[string, string]> {
  const links: Array<[string, string]> = [];
  reissueLink(ctx, links, 'Like', story.likeHref);
  reissueLink(ctx, links, 'Less like this', story.lessHref);
  for (const [label, href] of extra) reissueLink(ctx, links, label, href);
  links.push(['Why is this here?', anchorUrl(ctx.editionUrl, anchor)]);
  return links;
}

function topicFeedbackLinks(topic: RenderTopic, ctx: LinkContext): Array<[string, string]> {
  const links: Array<[string, string]> = [];
  reissueLink(ctx, links, 'Like', topic.likeHref);
  reissueLink(ctx, links, 'Less like this', topic.lessHref);
  if (topic.muteHref) reissueLink(ctx, links, 'Mute this topic', topic.muteHref);
  return links;
}

function linkRowHtml(links: Array<[string, string]>): string {
  if (!links.length) return '';
  return `<p style="${S.feedback}">${links.map(([label, href]) => a(href, label, S.tap)).join('·')}</p>`;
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
      const linkedHandle = q.url ? a(q.url, socialLinkLabel(q)) : escapeHtml(socialLinkLabel(q));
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
  return `<p style="${S.meta}">${parts.filter(Boolean).join(' · ')}</p>`;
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

function leadHtml(lead: LeadStory, input: EditionRenderInput, ctx: LinkContext, detail: boolean): string {
  const out: string[] = [`<div style="${S.story}">`];
  const titleUrl = safeHref(lead.url, safeHref(lead.discussionUrl, ''));
  out.push(`<h3 style="${S.leadTitle}">${titleUrl ? a(titleUrl, lead.title, `color:${INK};`) : escapeHtml(lead.title)}</h3>`);
  out.push(leadMetaHtml(lead));
  out.push(leadArticleHtml(lead, input.style));
  if (detail) {
    if ((lead.isHn !== false || lead.isReddit) && lead.narrative) {
      out.push(`<p style="${S.discussion}">Discussion</p><p style="${S.summary}">${escapeHtml(lead.narrative)}</p>`);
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
  }
  out.push(linkRowHtml(feedbackLinks(lead, ctx, lead.anchor)));
  out.push('</div>');
  return out.join('');
}

function leadPlain(lead: LeadStory, input: EditionRenderInput, ctx: LinkContext, detail: boolean): string[] {
  const lines: string[] = [];
  lines.push(lead.title);
  const titleUrl = safeHref(lead.url, safeHref(lead.discussionUrl, ''));
  if (titleUrl) lines.push(titleUrl);
  const meta = leadMetaPlain(lead);
  if (meta) lines.push(meta);
  lines.push(...leadArticlePlain(lead, input.style).map(line => `  ${line}`));
  if (detail) {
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
  }
  lines.push(...linkRowText(feedbackLinks(lead, ctx, lead.anchor)));
  return lines;
}

function topicHtml(topic: RenderTopic, ctx: LinkContext): string {
  const out: string[] = [`<div style="${S.story}">`];
  out.push(`<h3 style="margin:0 0 5px;font-size:19px;line-height:1.25;font-weight:400;">${escapeHtml(topic.title)}</h3>`);
  out.push(`<p style="${S.summary}">${escapeHtml(topic.summary)} <span style="color:${MUTED};font-size:13px;">(${escapeHtml(topicCountsText(topic))})</span></p>`);
  if (topic.links.length) {
    out.push(`<ul style="${S.ul}">${topic.links.map(l => {
      const handle = l.url ? a(l.url, socialLinkLabel(l)) : escapeHtml(socialLinkLabel(l));
      return `<li style="${S.li}">${handle}: ${escapeHtml(l.text)}</li>`;
    }).join('')}</ul>`);
  }
  out.push(linkRowHtml(topicFeedbackLinks(topic, ctx)));
  out.push('</div>');
  return out.join('');
}

function topicPlain(topic: RenderTopic, ctx: LinkContext): string[] {
  const lines: string[] = [topic.title, `  ${topic.summary} (${topicCountsText(topic)})`];
  for (const l of topic.links) {
    const href = safeHref(l.url ?? '', '');
    lines.push(`  ${socialLinkLabel(l)}${href ? ` <${href}>` : ''}: ${l.text}`);
  }
  lines.push(...linkRowText(topicFeedbackLinks(topic, ctx)));
  return lines;
}

function briefHtml(brief: BriefStory, ctx: LinkContext): string {
  const out: string[] = [`<div style="${S.brief}">`];
  const href = safeHref(brief.url, '');
  out.push(`<p style="${S.briefTitle}">${href ? a(href, brief.title, `color:${INK};`) : escapeHtml(brief.title)}</p>`);
  const line = brief.oneLine && brief.oneLine !== brief.title ? ` ${escapeHtml(brief.oneLine)}` : '';
  const source = sourceLabel(brief);
  const cover = coverageTextHtml(brief);
  const metaParts = [source ? escapeHtml(source) : '', ...cover].filter(Boolean);
  if (line || metaParts.length) {
    out.push(`<p style="margin:0 0 2px;font-size:15px;line-height:1.45;">${line}${metaParts.length ? ` <span style="color:${MUTED};font-size:13px;">(${metaParts.join(' · ')})</span>` : ''}</p>`);
  }
  out.push(linkRowHtml(feedbackLinks(brief, ctx, brief.anchor)));
  out.push('</div>');
  return out.join('');
}

function briefPlainBody(brief: BriefStory): string[] {
  const lines: string[] = [brief.title];
  const href = safeHref(brief.url, '');
  if (href) lines.push(href);
  const line = brief.oneLine && brief.oneLine !== brief.title ? brief.oneLine : '';
  const source = sourceLabel(brief);
  const metaParts = [source, ...coverageText(brief)].filter(Boolean).join(' · ');
  if (line || metaParts) lines.push(`  ${line}${metaParts ? `${line ? ' ' : ''}(${metaParts})` : ''}`.trimEnd());
  return lines;
}

interface PreparedSection { name: string; briefs: BriefStory[]; omittedCount: number; dropped: number; isHn: boolean }
interface PreparedBriefs { sections: PreparedSection[]; dropped: number }

function fullSections(input: EditionRenderInput): PreparedSection[] {
  if (input.sections) return input.sections.map(section => ({ ...section, briefs: [...section.briefs], dropped: 0 }));
  if (!input.briefs.length && !input.omittedCount) return [];
  return [{ name: 'In brief', isHn: false, briefs: [...input.briefs], omittedCount: input.omittedCount, dropped: 0 }];
}

/** Keep `keep` briefs, trimming the largest sections first so each section loses a fair share. */
function prepareBriefs(input: EditionRenderInput, keep: number): PreparedBriefs {
  const sections = fullSections(input);
  const total = sections.reduce((n, section) => n + section.briefs.length, 0);
  let remainingDrop = Math.max(0, total - keep);
  let dropped = 0;
  while (remainingDrop > 0) {
    let best = -1;
    for (let i = 0; i < sections.length; i++) {
      if (sections[i]!.briefs.length > 0 && (best < 0 || sections[i]!.briefs.length > sections[best]!.briefs.length)) best = i;
    }
    if (best < 0) break;
    sections[best]!.briefs.pop();
    sections[best]!.dropped++;
    remainingDrop--;
    dropped++;
  }
  return { sections, dropped };
}

function renderWith(input: EditionRenderInput, opts: {
  editionUrl: string; unsubscribeUrl: string; settingsUrl: string; subject: string; heading: string;
  reissue: (href: string) => string | null;
}, prepared: PreparedBriefs, stripLowest: number): { html: string; text: string } {
  const { sections } = prepared;
  const ctx: LinkContext = { editionUrl: opts.editionUrl, reissue: opts.reissue };
  const html: string[] = [];
  const text: string[] = [];

  html.push(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(opts.subject)}</title></head>`);
  html.push(`<body style="${S.body}"><div style="${S.outer}"><div style="${S.sheet}"><div style="${S.inner}">`);
  html.push(`<p style="${S.brand}">Lightcone Forest</p>`);
  html.push(`<h1 style="${S.title}">${escapeHtml(opts.heading)}</h1>`);
  html.push(`<p style="${S.meta}">${escapeHtml(`${input.storyCount} ${input.storyCount === 1 ? 'story' : 'stories'} · about ${input.minutes} ${input.minutes === 1 ? 'minute' : 'minutes'}`)}</p>`);
  html.push(`<p style="${S.links}">${a(opts.editionUrl, 'Read the full edition on the web')}</p>`);

  text.push('Lightcone Forest', opts.heading, `${input.storyCount} ${input.storyCount === 1 ? 'story' : 'stories'} · about ${input.minutes} ${input.minutes === 1 ? 'minute' : 'minutes'}`);
  const editionHref = safeHref(opts.editionUrl, '');
  if (editionHref) text.push(`Read the full edition on the web: ${editionHref}`);
  text.push('');

  if (input.social?.summary) {
    html.push(`<h2 style="${S.label}">At a glance</h2><p style="${S.summary}">${escapeHtml(input.social.summary)}</p>`);
    text.push('AT A GLANCE', input.social.summary, '');
  }

  if (input.leads.length) {
    html.push(`<h2 style="${S.label}">Front page</h2>`);
    text.push('FRONT PAGE', '');
    for (let i = 0; i < input.leads.length; i++) {
      const lead = input.leads[i]!;
      const showDetail = i < input.leads.length - stripLowest;
      html.push(leadHtml(lead, input, ctx, showDetail));
      text.push(...leadPlain(lead, input, ctx, showDetail), '');
    }
  }

  if (input.social?.topics.length) {
    html.push(`<h2 style="${S.label}">Among people you follow</h2>`);
    text.push('AMONG PEOPLE YOU FOLLOW', '');
    for (const topic of input.social.topics) {
      html.push(topicHtml(topic, ctx));
      text.push(...topicPlain(topic, ctx), '');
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
      const feedbackBlock: string[] = [];
      let number = 0;
      for (const brief of section.briefs) {
        number++;
        html.push(briefHtml(brief, ctx));
        const body = briefPlainBody(brief);
        text.push(`[${number}] ${body[0]!}`, ...body.slice(1), '');
        const links = linkRowText(feedbackLinks(brief, ctx, brief.anchor));
        if (links.length) feedbackBlock.push(`[${number}] ${links.join(' · ')}`);
      }
      if (feedbackBlock.length) text.push('FEEDBACK LINKS', ...feedbackBlock, '');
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
  html.push(`<p style="${S.footer}">To tune themes, open the edition on the web.</p>`);
  html.push(`<p style="${S.footer}">You are receiving this because you turned on “Send each new edition by email” for your Lightcone Forest account.</p>`);
  html.push(`<p style="${S.footer}">${a(opts.unsubscribeUrl, 'Unsubscribe from edition emails')} · ${a(opts.settingsUrl, 'Change this setting')}</p>`);
  html.push('</div></div></div></body></html>');

  text.push('--');
  if (editionHref) text.push(`Read the full edition on the web: ${editionHref}`, 'To tune themes, open the edition on the web.');
  text.push('You are receiving this because you turned on "Send each new edition by email" for your Lightcone Forest account.');
  const unsubHref = safeHref(opts.unsubscribeUrl, '');
  const settingsHref = safeHref(opts.settingsUrl, '');
  if (unsubHref) text.push(`Unsubscribe from edition emails: ${unsubHref}`);
  if (settingsHref) text.push(`Change this setting: ${settingsHref}`);
  text.push('');

  return { html: html.join(''), text: text.join('\n') };
}

/** The encoded length of the HTML part on the wire (quoted-printable or base64, as nodemailer sends it). */
export function encodedHtmlBytes(html: string): number {
  let nonLatin = 0;
  let latin = 0;
  for (let i = 0; i < html.length; i++) {
    const code = html.charCodeAt(i);
    if ((code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31) || code >= 128) nonLatin++;
    else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) latin++;
  }
  const encoded = nonLatin < latin ? qpWrap(qpEncode(html)) : base64Wrap(base64Encode(html));
  return Buffer.byteLength(encoded, 'latin1');
}

export function formatEditionDateline(day: string): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(date.getTime())) return day;
  const parts = new Intl.DateTimeFormat('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? '';
  return [value('weekday'), value('day'), value('month'), value('year')].filter(Boolean).join(' ');
}

export interface EditionEmailRendered {
  subject: string;
  html: string;
  text: string;
  briefsShown: number;
  briefsDropped: number;
  leadsTrimmed: number;
  htmlBytes: number;
  encodedHtmlBytes: number;
}

export interface RenderEditionEmailOptions {
  editionId: string;
  day: string;
  title: string | null;
  data: EditionRenderInput;
  editionUrl: string;
  unsubscribeUrl: string;
  settingsUrl: string;
  /** Base URL for reissuing feedback links (e.g. LF_PUBLIC_BASE_URL). */
  feedbackBaseUrl?: string;
  linkSecret?: string;
  recipientUserId?: string;
  maxEncodedBytes?: number;
}

/**
 * Render the HTML and plain-text parts of one edition mail from the edition's structured data.
 * Inline styles only: no images, web fonts, remote CSS or tracking URLs. Feedback links are
 * re-signed for the recipient when the secret and user id are given. The budget is the encoded
 * size on the wire; if the HTML is over it, In brief is trimmed per section (leads are never cut
 * below their headline and summary).
 */
export function renderEditionEmail(opts: RenderEditionEmailOptions): EditionEmailRendered {
  const maxEncoded = opts.maxEncodedBytes ?? EDITION_EMAIL_MAX_ENCODED_BYTES;
  const dateline = formatEditionDateline(opts.day);
  const subject = `Daily edition: ${dateline}`;
  const heading = `Your daily edition, ${dateline}`;
  const reissue = (href: string): string | null => {
    if (!opts.linkSecret || !opts.feedbackBaseUrl || !opts.recipientUserId) return href;
    return reissueFeedbackUrl(opts.linkSecret, opts.feedbackBaseUrl, href, opts.recipientUserId);
  };
  const renderOpts = {
    editionUrl: opts.editionUrl, unsubscribeUrl: opts.unsubscribeUrl, settingsUrl: opts.settingsUrl,
    subject, heading, reissue,
  };
  const totalBriefs = fullSections(opts.data).reduce((n, section) => n + section.briefs.length, 0);
  let shown = totalBriefs;
  let leadsTrimmed = 0;
  let rendered = renderWith(opts.data, renderOpts, prepareBriefs(opts.data, totalBriefs), 0);
  if (encodedHtmlBytes(rendered.html) > maxEncoded && totalBriefs > 0) {
    let low = 0;
    let high = totalBriefs;
    let best = renderWith(opts.data, renderOpts, prepareBriefs(opts.data, 0), 0);
    shown = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = renderWith(opts.data, renderOpts, prepareBriefs(opts.data, mid), 0);
      if (encodedHtmlBytes(candidate.html) <= maxEncoded) {
        best = candidate;
        shown = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    rendered = best;
  }
  if (encodedHtmlBytes(rendered.html) > maxEncoded && opts.data.leads.length > 0) {
    // Last resort: leads alone are over budget. Drop discussion and reactions from the lowest-ranked
    // leads first; every lead always keeps its headline, summary (or key points), links and feedback.
    let low = 0;
    let high = opts.data.leads.length;
    let best: { html: string; text: string } | null = null;
    let bestStrip = opts.data.leads.length;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = renderWith(opts.data, renderOpts, prepareBriefs(opts.data, shown), mid);
      if (encodedHtmlBytes(candidate.html) <= maxEncoded) {
        best = candidate;
        bestStrip = mid;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    if (!best) best = renderWith(opts.data, renderOpts, prepareBriefs(opts.data, shown), opts.data.leads.length);
    rendered = best;
    leadsTrimmed = bestStrip;
  }
  return {
    subject,
    html: rendered.html,
    text: rendered.text,
    briefsShown: shown,
    briefsDropped: totalBriefs - shown,
    leadsTrimmed,
    htmlBytes: Buffer.byteLength(rendered.html, 'utf8'),
    encodedHtmlBytes: encodedHtmlBytes(rendered.html),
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
