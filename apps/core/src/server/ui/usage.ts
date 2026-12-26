import type { Hono } from 'hono';
import { localTime } from './time.ts';
import { dayInWords } from '../../edition/day.ts';
import type { UiContext, UiEnv } from './context.ts';
import { html, join, notices, page, settingsSubnav } from './html.ts';
import { UiNotFound } from './system-actions.ts';
import { planDisplayName } from '../../quotas.ts';

const number = (value: number) => new Intl.NumberFormat('en-GB').format(value);

/** Settings → Usage, shown only while quotas are on (hosted mode). */
export function usageRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/settings/usage', async c => {
    const session = c.get('session');
    const flash = await ctx.auth.takeFlash(session);
    const view = await ctx.actions.usageView(session);
    if (!view) throw new UiNotFound();
    const rows = view.entries.map(entry => {
      const used = entry.limit === null
        ? `${number(entry.used)} used ${entry.daily ? 'today' : 'now'} · No limit on your plan`
        : `${number(entry.used)} of ${number(entry.limit)} used ${entry.daily ? 'today' : 'now'}`;
      const resets = entry.daily ? 'Resets daily' : 'No daily reset';
      return html`<li class="manage-row"><div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${entry.label}</span></div><div class="manage-row__value"><span>${used}</span></div></div>
        <div class="manage-row__actions"><span class="small muted">${resets}</span></div></li>`;
    });
    const readerSchedules = await ctx.actions.readerSchedulesEnabled(session);
    return c.html(page('Usage', html`${settingsSubnav(session, 'usage', { readerSchedules, usage: true })}${notices(flash)}
      <p>Your workspace is on the <strong>${planDisplayName(view.plan)}</strong> plan. Today is ${dayInWords(view.day)} in ${view.timezone}.
        Daily limits reset ${localTime(view.dayEnd, view.timezone)}.</p>
      <h2 class="section-title">Plan limits and usage</h2>
      ${rows.length ? html`<ul class="manage-list" id="usage">${join(rows)}</ul>` : html`<div class="notice"><p>No plan limits to show yet. Limits appear once a plan is assigned.</p><p class="actions"><a class="btn btn--text btn--sm" href="/today">Go to Today</a></p></div>`}
      <p><a href="/settings/edition">Edition</a></p>`, session));
  });
}
