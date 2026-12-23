import type { Hono } from 'hono';
import { sql } from 'kysely';
import { withUserScope } from '../../db/scope.ts';
import { safeHref } from '../../edition/render.ts';
import type { LeftOutReason } from '../../edition/build.ts';
import { createLinkToken, LINK_TTL_SECONDS, type FeedbackAction } from '../../links.ts';
import type { Session } from '../../login-auth.ts';
import { type UiEnv, type UiContext, hiddenCsrf } from './context.ts';
import { html, join, notices, page, type Html } from './html.ts';
import { UiNotFound } from './system-actions.ts';

/**
 * M8: "What was left out". Renders only from what the build recorded in the edition's trace, never by
 * re-scoring, so it shows exactly what that build decided. Editions built before M8 show what their trace has.
 */

/** Past this many per section the page lists the top ones and says how many more there were: thousands render slowly. */
export const LEFT_OUT_PER_SECTION = 300;
/** Sections this small start open. */
const OPEN_UP_TO = 25;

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
interface LeftOutTrace {
  stories?: TracedStory[]; grouped?: TracedGrouped[]; heldBack?: TracedHeld[]; leftOutCount?: number; sectionOrder?: string[];
  social?: { muted?: Array<{ title: string; mute: string; similarity: number }> } | null;
}
interface Entry {
  itemId: string; title: string; url: string; gist: string; source: string; section: string; score: number | null;
  why: Html;
  /** Held over a daily quota: shown as title and sender only, with the reason, and no votes. */
  held?: boolean;
}
const HELD_REASON: Record<string, string> = {
  over_newsletter_limit: "Over today's newsletter limit.",
  over_capture_limit: "Over today's capture limit.",
  over_model_token_limit: "Over today's model token limit.",
};

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const num = (v: number | null | undefined) => v == null || !Number.isFinite(Number(v)) ? '' : Number(v).toFixed(2);
const NOT_READY: Record<string, string> = { failed: 'failed', missing: 'was missing', pending: 'was still pending', skipped: 'was skipped',
  'site opted out': 'was not fetched because the site opted out', 'blocked by robots.txt': 'was not fetched because robots.txt disallows it' };

/** The reason a story was left out, in plain words. */
function reasonText(s: TracedStory): Html {
  const r = s.leftOut && typeof s.leftOut === 'object' ? s.leftOut : null;
  const place = r ? `${ordinal(Number(r.rank ?? 0))} in ${s.section ?? 'its section'}, score ${num(r.score)}` : '';
  // Briefs fill the budget in score order, skipping any too long for the room left, so a shorter one further down can fit.
  const cut = r?.cut == null || r.score == null ? '' : r.score > r.cut ? `; its entry was longer than the room left, and a shorter one with a lower score fit`
    : `; the last story shown there scored ${num(r.cut)}`;
  if (!r) return html`<strong>Didn't fit.</strong> This edition was built before reasons were recorded${s.score != null ? html`; its score was ${num(s.score)}` : html``}.`;
  switch (r.reason) {
    case 'lowered': {
      const preferences = Array.isArray(r.preferences) ? r.preferences.filter(x => typeof x === 'string') : [];
      return html`<strong>Lowered by your feedback:</strong> ${preferences.length ? preferences.join('; ') : 'a Less like this'}.
        Without it, it would have scored ${num(r.without)}, at or above the last story shown in its section (${num(r.cut)}). ${place}.`;
    }
    case 'not_ready': {
      const parts = [r.text !== 'done' && r.text !== 'missing' ? `the article text ${NOT_READY[r.text] ?? r.text}` : '',
        `the summary ${NOT_READY[r.summary] ?? r.summary}`].filter(Boolean);
      return html`<strong>Not ready:</strong> when the edition was built, ${parts.join(' and ')}. ${place}${cut}.`;
    }
    default:
      return html`<strong>Didn't fit</strong> the word budget: ${place}${cut}.`;
  }
}

const TIER_WORDS: Record<string, string> = { link: 'the same link', title: 'nearly the same title', meaning: 'the same story by meaning', judged: 'the same story, confirmed by the model' };

function entriesOf(trace: LeftOutTrace, editionId: string): Entry[] {
  const stories = Array.isArray(trace.stories) ? trace.stories.filter((s): s is TracedStory => !!s && typeof s === 'object') : [];
  const groupedRows = Array.isArray(trace.grouped) ? trace.grouped.filter((g): g is TracedGrouped => !!g && typeof g === 'object') : [];
  const shown = new Set(stories.filter(s => s.decision === 'lead' || s.decision === 'brief').map(s => s.itemId));
  const omitted: Entry[] = stories.filter(s => s.decision === 'omitted').map(s => ({
    itemId: s.itemId ?? '', title: s.title || '(untitled)', url: s.url ?? '', gist: s.gist ?? '', source: s.source ?? s.sourceTitle ?? '',
    section: s.section || 'Stories', score: s.score ?? null, why: html`${reasonText(s)}${s.fetchReason ? html` ${s.fetchReason}.` : html``}` }));
  const grouped: Entry[] = groupedRows.map(g => {
    // A shown story is linked in the edition; one that was itself left out is linked on this page.
    const target = g.groupedIntoShown ?? shown.has(g.groupedInto) ? `/editions/${editionId}#story-${g.groupedInto}` : `#left-${g.groupedInto}`;
    return { itemId: g.itemId, title: g.title || '(untitled)', url: g.url ?? '', gist: g.gist ?? '', source: g.source ?? '', section: g.section || 'Stories',
      score: g.score ?? null, why: html`<strong>Grouped with</strong> <a href="${target}">${g.groupedIntoTitle || 'another story'}</a>${g.tier && TIER_WORDS[g.tier] ? ` (${TIER_WORDS[g.tier]})` : ''}, shown as one story.` };
  });
  const heldRows = Array.isArray(trace.heldBack) ? trace.heldBack.filter(h => !!h && typeof h === 'object') : [];
  const held: Entry[] = heldRows.map(h => ({
    itemId: h.itemId ?? '', title: h.title || '(untitled)', url: '', gist: '', source: h.sender ?? '',
    section: h.section || 'Stories', score: null,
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
    const entries = entriesOf(trace, row.id);
    const sections = new Map<string, Entry[]>();
    // Sections in the edition's own order; any it didn't name follow.
    const sectionOrder = Array.isArray(trace.sectionOrder) ? trace.sectionOrder.filter(name => typeof name === 'string') : [];
    for (const name of sectionOrder) if (entries.some(e => e.section === name)) sections.set(name, []);
    for (const e of entries) sections.set(e.section, [...(sections.get(e.section) ?? []), e]);
    for (const list of sections.values()) list.sort((a, b) => Number(b.held ?? false) - Number(a.held ?? false)
      || (b.score ?? -Infinity) - (a.score ?? -Infinity) || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
    const muted = Array.isArray(trace.social?.muted) ? trace.social.muted.filter(m => !!m && typeof m === 'object') : [];
    // Unmute names a mute event; mutes are listed by title, as in Edition settings.
    const muteIds = muted.length ? new Map((await scoped(session, db => sql<{ id: string; title: string }>`select distinct on (theme_text) id::text as id, theme_text as title
      from preference_event where workspace_id=${session.workspaceId} and kind='mute_topic' and undone_at is null
      order by theme_text, created_at desc`.execute(db))).rows.map(r => [r.title, r.id])) : new Map<string, string>();
    const item = (e: Entry) => html`<li class="out" id="left-${e.itemId}"><p class="out__title">${safeHref(e.url, '') ? html`<a href="${safeHref(e.url, '')}" rel="noopener noreferrer" dir="auto">${e.title}</a>` : html`<span dir="auto">${e.title}</span>`}${e.source ? html` <span class="out__src">· ${e.source}</span>` : html``}</p>${e.gist && e.gist !== e.title ? html`<p class="out__sum">${e.gist}</p>` : html``}
      <p class="out__why">${e.why}</p>${e.held ? html`` : html`<span class="votes"><a class="vote" aria-label="Like: ${e.title}" href="${vote('like_story', e.itemId)}">Like</a><span class="sep"> · </span><a class="vote vote--less" aria-label="Less like this: ${e.title}" href="${vote('less_story', e.itemId)}">Less like this</a></span>`}</li>`;
    const body = html`${notices(flash)}<p class="lede">Everything <a href="/editions/${row.id}">this edition</a> considered and didn't show, by section, highest score first.
      Like or Less like this teaches the filter what it missed; it counts the same as a vote in the edition.</p>
      ${entries.length ? html`<div id="left-out" data-votes>${join([...sections].map(([name, list]) => {
        const held = list.filter(e => e.held);
        const rest = list.filter(e => !e.held);
        const shown = [...held, ...rest.slice(0, LEFT_OUT_PER_SECTION)];
        const remaining = rest.length - Math.min(rest.length, LEFT_OUT_PER_SECTION);
        return html`<details class="disclosure left-out__section" ${list.length <= OPEN_UP_TO ? html`open` : html``}>
        <summary>${name} <span class="muted">(${list.length})</span></summary><ul class="out-list">${join(shown.map(item))}</ul>
        ${remaining > 0 ? html`<p class="hint">and ${remaining} more with lower scores, not listed here.</p>` : html``}</details>`;
      }))}</div>`
        : html`<div class="notice"><p>${trace.stories || trace.heldBack?.length ? 'Nothing was left out of this edition.' : 'This edition has no record of what it considered.'}</p><p class="actions"><a class="btn" href="/editions/${row.id}">Back to the edition</a></p></div>`}
      ${muted.length ? html`<section class="section" id="muted-topics-left-out"><h2>Muted social topics (${muted.length})</h2><ul class="rows">${join(muted.map(m => html`<li><span>${m.title}: hidden by your mute “${m.mute}” (closeness ${num(m.similarity)})</span>
        ${muteIds.get(m.mute) ? html`<form class="actions" data-swap="#main" method="post" action="/settings/edition/mutes/${muteIds.get(m.mute)!}/unmute">${hiddenCsrf(session)}
          <input type="hidden" name="back" value="/editions/${row.id}/left-out"><button class="btn btn--sm">Unmute ${m.mute}</button></form>` : html` · unmuted since`}</li>`))}</ul></section>` : html``}
      <p class="back"><a href="/editions/${row.id}">Back to the edition</a></p>`;
    return c.html(page(`What was left out · ${row.period}`, body, session));
  });
}
