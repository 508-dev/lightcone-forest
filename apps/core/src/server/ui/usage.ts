import type { Hono } from 'hono';
import { localTime } from './time.ts';
import type { UiContext, UiEnv } from './context.ts';
import { html, join, notices, page, settingsSubnav } from './html.ts';
import { UiNotFound } from './system-actions.ts';

/** Settings → Usage, shown only while quotas are on (hosted mode). */
export function usageRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/settings/usage', async c => {
    const session = c.get('session');
    const flash = await ctx.auth.takeFlash(session);
    const view = await ctx.actions.usageView(session);
    if (!view) throw new UiNotFound();
    const rows = view.entries.map(entry => {
      const used = entry.limit === null
        ? `${entry.used} used ${entry.daily ? 'today' : 'now'} · No limit on your plan`
        : `${entry.used} of ${entry.limit} used ${entry.daily ? 'today' : 'now'}`;
      const resets = entry.daily ? html`Daily` : html`Not daily`;
      return html`<tr><th scope="row">${entry.label}</th><td data-label="Used">${used}</td><td data-label="Resets">${resets}</td></tr>`;
    });
    const readerSchedules = await ctx.actions.readerSchedulesEnabled(session);
    return c.html(page('Usage', html`${settingsSubnav(session, 'usage', { readerSchedules, usage: true })}${notices(flash)}
      <p>Your workspace is on the <strong>${view.plan}</strong> plan. Today is ${view.day} in ${view.timezone}.
        Daily limits reset ${localTime(view.dayEnd, view.timezone)}.</p>
      <table class="table" id="usage"><caption>Plan limits and usage</caption>
        <thead><tr><th scope="col">Limit</th><th scope="col">Used</th><th scope="col">Resets</th></tr></thead>
        <tbody>${join(rows)}</tbody></table>
      <p><a href="/settings/edition">Edition settings</a></p>`, session));
  });
}
