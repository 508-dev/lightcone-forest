import type { Hono } from 'hono';
import { sql } from 'kysely';
import { withUserScope } from '../../db/scope.ts';
import { safeHref, sectionSlug } from '../../edition/render.ts';
import type { LeftOutReason } from '../../edition/build.ts';
import { createLinkToken, LINK_TTL_SECONDS, type FeedbackAction } from '../../links.ts';
import type { Session } from '../../login-auth.ts';
import { type UiEnv, type UiContext, hiddenCsrf } from './context.ts';
import { html, join, notices, page, raw, type Html } from './html.ts';
import { dayInWords } from '../../edition/day.ts';
import { UiNotFound } from './system-actions.ts';

/**
 * M8: "What was left out". Renders only from what the build recorded in the edition's trace, never by
 * re-scoring, so it shows exactly what that build decided. Editions built before M8 show what their trace has.
 */

/** Past this many per section the page lists the top ones and says how many more there were: thousands render slowly. */
export const LEFT_OUT_PER_SECTION = 300;
/** Sections this small start open. */
export const OPEN_UP_TO = 25;

interface TracedStory {
  itemId: string; title?: string; section?: string; sourceTitle?: string; source?: string; url?: string; gist?: string | null;
  score?: number; decision?: string; sectionRank?: number | null; leftOut?: LeftOutReason | null;
  fetchReason?: string | null;
}
interface TracedGrouped {
  itemId: string; title?: string; url?: string; gist?: string | null; source?: string; section?: string; score?: number;
  groupedInto: string; groupedIntoTitle?: string; groupedIntoShown?: boolean; tier?: string | null;
}
interface TracedHeld {
  itemId?: string; title?: string; sender?: string; section?: string; reason?: string;
}
export interface LeftOutTrace {
  stories?: TracedStory[]; grouped?: TracedGrouped[]; heldBack?: TracedHeld[]; leftOutCount?: number; sectionOrder?: string[];
  social?: { muted?: Array<{ title: string; mute: string; similarity: number }> } | null;
}
type Kind = 'lowered' | 'not_ready' | 'grouped' | 'didnt_fit' | 'held' | 'unknown';
export interface LeftOutEntry {
  itemId: string; title: string; url: string; gist: string; source: string; section: string; score: number | null;
  kind: Kind;
  /** The reason in one or two sentences. */
  why: Html;
  /** "7th in Science · score 0.61": the tag column's second line. */
  place?: string;
  /** The same without the section, for rows already listed under it. */
  placeShort?: string;
  /** For a story your feedback lowered: what it would have scored without the feedback. */
  effect?: Html;
  /** Held over a daily quota: shown as title and sender only, with the reason, and no votes. */
  held?: boolean;
  /** The score of the last story shown in the section, when a row was cut short of the budget. */
  cut?: number | null;
  /** True when the usual "last story shown scored N" wording belongs once for the whole section. */
  standardCut?: boolean;
}
type Entry = LeftOutEntry;
const HELD_REASON: Record<string, string> = {
  over_newsletter_limit: "Over today's newsletter limit.",
  over_capture_limit: "Over today's capture limit.",
  over_model_token_limit: "Over today's model token limit.",
};
/** Tag words, tone and tally label for each reason. The tone is never the only signal: the words are always there. */
export const KIND: Record<Kind, { tag: string; tone: string; tally: string }> = {
  lowered: { tag: 'Lowered by your feedback', tone: 'warn', tally: 'lowered by your feedback' },
  not_ready: { tag: 'Not ready', tone: 'muted', tally: 'weren’t ready' },
  grouped: { tag: 'Grouped', tone: 'muted', tally: 'grouped with another story' },
  didnt_fit: { tag: 'Didn’t fit', tone: 'muted', tally: 'didn’t fit the word budget' },
  held: { tag: 'Held back', tone: 'muted', tally: 'held back by a daily limit' },
  unknown: { tag: 'Left out', tone: 'muted', tally: 'left out, no reason recorded' },
};
/** The reasons a reader can act on; they come first, as "Worth a look". */
const WORTH_A_LOOK: readonly Kind[] = ['lowered', 'not_ready'];

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const num = (v: number | null | undefined) => v == null || !Number.isFinite(Number(v)) ? '' : Number(v).toFixed(2);
const NOT_READY: Record<string, string> = { failed: 'failed', missing: 'was missing', pending: 'was still pending', skipped: 'was skipped',
  'site opted out': 'was not fetched because the site opted out', 'blocked by robots.txt': 'was not fetched because robots.txt disallows it' };

/** The reason a story was left out, in plain words. */
function reasonOf(s: TracedStory): Pick<Entry, 'kind' | 'why' | 'place' | 'placeShort' | 'effect' | 'cut' | 'standardCut'> {
  const r = s.leftOut && typeof s.leftOut === 'object' ? s.leftOut : null;
  const place = r ? `${ordinal(Number(r.rank ?? 0))} in ${s.section ?? 'its section'} · score ${num(r.score)}` : undefined;
  const placeShort = r ? `${ordinal(Number(r.rank ?? 0))} · score ${num(r.score)}` : undefined;
  // Briefs fill the budget in score order, skipping any too long for the room left, so a shorter one further down can fit.
  const standardCut = r?.cut != null && r.score != null && r.score <= r.cut;
  const cut = r?.cut == null || r.score == null ? '' : r.score > r.cut ? '; its entry was longer than the room left, and a shorter one with a lower score fit'
    : `; the last story shown there scored ${num(r.cut)}`;
  if (!r) return { kind: 'unknown', place, placeShort, why: html`This edition was built before reasons were recorded${s.score != null ? html`; its score was ${num(s.score)}` : html``}.` };
  switch (r.reason) {
    case 'lowered': {
      const preferences = Array.isArray(r.preferences) ? r.preferences.filter(x => typeof x === 'string') : [];
      return { kind: 'lowered', place, placeShort, why: html`Pulled down by your feedback: ${preferences.length ? preferences.join('; ') : 'a Less like this'}.`,
        effect: html`Without it, it would have scored ${num(r.without)}, at or above the last story shown in its section (${num(r.cut)}).` };
    }
    case 'not_ready': {
      const parts = [r.text !== 'done' && r.text !== 'missing' ? `the article text ${NOT_READY[r.text] ?? r.text}` : '',
        `the summary ${NOT_READY[r.summary] ?? r.summary}`].filter(Boolean);
      return { kind: 'not_ready', place, placeShort, cut: r.cut, standardCut, why: html`When the edition was built, ${parts.join(' and ')}${cut}.` };
    }
    default:
      // The standard "last story shown scored N" reason is stated once per section, not on every row.
      if (standardCut) return { kind: 'didnt_fit', place, placeShort, cut: r.cut, standardCut, why: html`` };
      const why = r.cut == null || r.score == null ? html`It didn’t fit the word budget.`
        : html`Its entry was longer than the room left, and a shorter one with a lower score fit.`;
      return { kind: 'didnt_fit', place, placeShort, cut: r.cut, standardCut: false, why };
  }
}

const TIER_WORDS: Record<string, string> = { link: 'the same link', title: 'nearly the same title', meaning: 'the same story by meaning', judged: 'the same story, confirmed by the model' };

export function entriesOf(trace: LeftOutTrace, editionHref: string): Entry[] {
  const stories = Array.isArray(trace.stories) ? trace.stories.filter((s): s is TracedStory => !!s && typeof s === 'object') : [];
  const groupedRows = Array.isArray(trace.grouped) ? trace.grouped.filter((g): g is TracedGrouped => !!g && typeof g === 'object') : [];
  const shown = new Set(stories.filter(s => s.decision === 'lead' || s.decision === 'brief').map(s => s.itemId));
  const omitted: Entry[] = stories.filter(s => s.decision === 'omitted').map(s => {
    const reason = reasonOf(s);
    return { itemId: s.itemId ?? '', title: s.title || '(untitled)', url: s.url ?? '', gist: s.gist ?? '', source: s.source ?? s.sourceTitle ?? '',
      section: s.section || 'Stories', score: s.score ?? null, ...reason, why: html`${reason.why}${s.fetchReason ? html` ${s.fetchReason}.` : html``}` };
  });
  const grouped: Entry[] = groupedRows.map(g => {
    // A shown story is linked in the edition; one that was itself left out is linked on this page.
    const target = g.groupedIntoShown ?? shown.has(g.groupedInto) ? `${editionHref}#story-${g.groupedInto}` : `#left-${g.groupedInto}`;
    return { itemId: g.itemId, title: g.title || '(untitled)', url: g.url ?? '', gist: g.gist ?? '', source: g.source ?? '', section: g.section || 'Stories',
      score: g.score ?? null, kind: 'grouped' as const, place: g.score != null ? `score ${num(g.score)}` : undefined, placeShort: g.score != null ? `score ${num(g.score)}` : undefined,
      why: html`<strong>Grouped with</strong> <a href="${target}">${g.groupedIntoTitle || 'another story'}</a>${g.tier && TIER_WORDS[g.tier] ? ` (${TIER_WORDS[g.tier]})` : ''}, shown as one story.` };
  });
  const heldRows = Array.isArray(trace.heldBack) ? trace.heldBack.filter(h => !!h && typeof h === 'object') : [];
  const held: Entry[] = heldRows.map(h => ({
    itemId: h.itemId ?? '', title: h.title || '(untitled)', url: '', gist: '', source: h.sender ?? '',
    section: h.section || 'Stories', score: null, kind: 'held' as const,
    why: html`<strong>${HELD_REASON[h.reason ?? ''] ?? 'Over today’s limit.'}</strong> Saved, but not included in this edition.`,
    held: true,
  }));
  return [...omitted, ...grouped, ...held];
}

export function leftOutRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  const scoped = <T>(s: Session, fn: Parameters<typeof withUserScope<T>>[3]) => withUserScope(ctx.appDb, s.userId, s.workspaceId, fn);
  app.get('/editions/:id/left-out', async c => {
    const session = c.get('session');
    const id = c.req.param('id');
    const flash = await ctx.auth.takeFlash(session);
    const row = (await scoped(session, db => sql<{ id: string; period: string; title: string; trace: LeftOutTrace | null }>`select id, period, title, trace
      from edition where id::text=${id} and workspace_id=${session.workspaceId}`.execute(db))).rows[0];
    if (!row) throw new UiNotFound();
    const rawTrace = row.trace && typeof row.trace === 'object' && !Array.isArray(row.trace) ? row.trace : {};
    const trace = rawTrace as LeftOutTrace;
    // Votes are minted now, for the signed-in reader, as relative links; their origin says they came from here.
    const exp = Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS;
    const vote = (action: FeedbackAction, target: string) => `/f/${createLinkToken(ctx.config.linkSecret,
      { workspace: session.workspaceId, user: session.userId, action, target, edition: row.period, exp, origin: 'left_out' })}`;
    const entries = entriesOf(trace, `/editions/${row.id}`);
    const safeUrl = (e: Entry) => safeHref(e.url, '');
    const worthAnchors = new Map<string, string>();
    const entryRow = (e: Entry, heading: boolean) => {
      const kind = KIND[e.kind];
      const title = safeUrl(e) ? html`<a href="${safeUrl(e)}" rel="noopener noreferrer" dir="auto">${e.title}</a>` : html`<span dir="auto">${e.title}</span>`;
      const titled = html`${title}${e.source ? html` <span class="out__src-wrap"><span class="out__sep" aria-hidden="true">· </span><span class="out__src">${e.source}</span></span>` : html``}`;
      const anchor = heading && worthAnchors.get(e.section) === e.itemId ? ` id="left-out-${sectionSlug(e.section)}"` : '';
      return html`<li class="out out--${e.kind.replace('_', '-')}" id="left-${e.itemId}">
        <div class="out__tag"><span class="tag tag--${kind.tone}">${kind.tag}</span>${(heading ? e.place : e.placeShort) ? html`<span class="out__rank">${heading ? e.place : e.placeShort}</span>` : html``}</div>
        <div class="out__body"${raw(anchor)}>${heading ? html`<h3 class="out__title">${titled}</h3>` : html`<p class="out__title">${titled}</p>`}${e.gist && e.gist !== e.title ? html`<p class="out__sum" dir="auto">${e.gist}</p>` : html``}
          ${e.why.value ? html`<p class="out__why">${e.why}</p>` : html``}${e.effect ? html`<p class="out__effect">${e.effect}</p>` : html``}</div>
        ${e.held ? html`` : html`<div class="out__votes"><span class="votes"><a class="vote" aria-label="Like: ${e.title}" href="${vote('like_story', e.itemId)}">Like</a><span class="sep"> · </span><a class="vote vote--less" aria-label="Less like this: ${e.title}" href="${vote('less_story', e.itemId)}">Less like this</a></span></div>`}</li>`;
    };
    // The tally counts every candidate by reason. "Worth a look" are the two reasons a reader can act on.
    const counts = new Map<Kind, number>();
    for (const e of entries) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
    const byScore = (a: Entry, b: Entry) => (b.score ?? -Infinity) - (a.score ?? -Infinity) || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0);
    const worth = entries.filter(e => WORTH_A_LOOK.includes(e.kind)).sort((a, b) => WORTH_A_LOOK.indexOf(a.kind) - WORTH_A_LOOK.indexOf(b.kind) || byScore(a, b));
    const worthShown = worth.slice(0, LEFT_OUT_PER_SECTION);
    for (const e of worthShown) if (!worthAnchors.has(e.section)) worthAnchors.set(e.section, e.itemId);
    // Everything else, by section, in the edition's own order.
    const sections = new Map<string, Entry[]>();
    const rest = entries.filter(e => !WORTH_A_LOOK.includes(e.kind));
    const sectionOrder = Array.isArray(trace.sectionOrder) ? trace.sectionOrder.filter(name => typeof name === 'string') : [];
    for (const name of sectionOrder) if (rest.some(e => e.section === name)) sections.set(name, []);
    for (const e of rest) sections.set(e.section, [...(sections.get(e.section) ?? []), e]);
    for (const list of sections.values()) list.sort((a, b) => Number(b.held ?? false) - Number(a.held ?? false) || byScore(a, b));
    const muted = Array.isArray(trace.social?.muted) ? trace.social.muted.filter(m => !!m && typeof m === 'object') : [];
    // Unmute names a mute event; mutes are listed by title, as on the Edition page.
    const muteIds = muted.length ? new Map((await scoped(session, db => sql<{ id: string; title: string }>`select distinct on (theme_text) id::text as id, theme_text as title
      from preference_event where workspace_id=${session.workspaceId} and kind='mute_topic' and undone_at is null
      order by theme_text, created_at desc`.execute(db))).rows.map(r => [r.title, r.id])) : new Map<string, string>();
    const body = html`${notices(flash)}<p class="lede">Everything <a href="/editions/${row.id}">the edition for ${dayInWords(row.period)}</a> considered and didn’t show, and why. Like or Less like this teaches the filter what it missed; it counts the same as a vote in the edition.</p>
      ${entries.length ? html`<dl class="tally">${join((['lowered', 'not_ready', 'grouped', 'didnt_fit', 'held', 'unknown'] as Kind[]).filter(k => counts.get(k)).map(k =>
        html`<div${k === 'lowered' ? raw(' class="is-warn"') : raw('')}><dt>${KIND[k].tally}</dt><dd>${counts.get(k)}</dd></div>`))}</dl>
      <div id="left-out" data-votes>
        ${worth.length ? html`<section class="lo-group" aria-labelledby="worth-h"><h2 id="worth-h">Worth a look <span class="muted">(${worth.length})</span></h2>
          <p class="lo-note">The two reasons you can act on: your own feedback pulled a story down, or it wasn’t ready when the edition was built. A Like here puts it right for tomorrow.</p>
          <ul class="out-list">${join(worthShown.map(e => entryRow(e, true)))}</ul>
          ${worth.length > worthShown.length ? html`<p class="small muted">and ${worth.length - worthShown.length} more, not listed here.</p>` : html``}</section>` : html``}
        ${sections.size ? html`<section class="lo-group" aria-labelledby="rest-h"><h2 id="rest-h">${worth.length ? 'Everything else, by section' : 'By section'}</h2>
          ${join([...sections].map(([name, list]) => {
            const held = list.filter(e => e.held);
            const others = list.filter(e => !e.held);
            const shown = [...held, ...others.slice(0, LEFT_OUT_PER_SECTION)];
            const remaining = others.length - Math.min(others.length, LEFT_OUT_PER_SECTION);
            const cuts = [...new Set(list.filter(e => e.kind === 'didnt_fit' && e.standardCut && e.cut != null).map(e => e.cut!))];
            const cutNote = cuts.length
              ? html`<p class="lo-note">Didn’t fit: the last story shown here scored ${cuts.map(cut => num(cut)).join(', ')}.</p>`
              : html``;
            const anchor = worthAnchors.has(name) ? '' : ` id="left-out-${sectionSlug(name)}"`;
            return html`<details class="disclosure left-out__section"${raw(anchor)} ${list.length <= OPEN_UP_TO ? html`open` : html``}>
              <summary>${name} <span class="muted">(${list.length})</span></summary>${cutNote}<ul class="out-list">${join(shown.map(e => entryRow(e, false)))}</ul>
              ${remaining > 0 ? html`<p class="small muted">and ${remaining} more with lower scores, not listed here.</p>` : html``}</details>`;
          }))}</section>` : html``}</div>`
        : html`<div class="notice"><p>${trace.stories || trace.heldBack?.length ? 'Nothing was left out of this edition.' : 'This edition has no record of what it considered.'}</p><p class="actions"><a class="btn" href="/editions/${row.id}">Back to the edition</a></p></div>`}
      ${muted.length ? html`<section class="section" id="muted-topics-left-out"><h2>Muted social topics (${muted.length})</h2><ul class="rows">${join(muted.map(m => html`<li><span>${m.title}: hidden by your mute “${m.mute}” (closeness ${num(m.similarity)})</span>
        ${muteIds.get(m.mute) ? html`<form class="actions" data-swap="#main" method="post" action="/settings/edition/mutes/${muteIds.get(m.mute)!}/unmute">${hiddenCsrf(session)}
          <input type="hidden" name="back" value="/editions/${row.id}/left-out"><button class="btn btn--sm">Unmute ${m.mute}</button></form>` : html` · unmuted since`}</li>`))}</ul></section>` : html``}
      ${entries.length || muted.length ? html`<p class="back"><a href="/editions/${row.id}">Back to the edition</a></p>` : html``}`;
    return c.html(page('What was left out', body, session));
  });
}
