import type { Hono } from 'hono';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { html, join, page, notices, invalid, fieldError, settingsSubnav, type Html } from './html.ts';
import { formatEditorialTime } from './time.ts';
import { dayInWords } from '../../edition/day.ts';
import { addDays, DEFAULT_TIME, MAX_LEAD_MINUTES } from '../../schedule.ts';

/**
 * Settings → Schedule (admin only): each workspace's daily edition, off by default, at a local time in
 * the workspace's time zone, and the instance-wide catch-up window for missed runs.
 */
const OUTCOME: Record<string, string> = { queued: 'Made', missed: 'Missed', 'already-running': 'Already running', 'no-account': 'Skipped', suspended: 'Paused' };

export function nextEditionText(schedule: { enabled: boolean; timezone: string; next: { day: string; at: Date; due: boolean } | null } | null,
  jobsEnabled: boolean): Html {
  if (!schedule?.enabled) return html`Schedule off.`;
  if (!jobsEnabled) return html`Schedule on, but paused while jobs are off on this server.`;
  if (!schedule.next) return html`Schedule on.`;
  return schedule.next.due
    ? html`Next edition: due now (the edition of ${dayInWords(addDays(schedule.next.day, -1))}).`
    : html`Next edition: ${formatEditorialTime(schedule.next.at, schedule.timezone)}, the edition of ${dayInWords(addDays(schedule.next.day, -1))}.`;
}

export function scheduleRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/settings/schedule', async (c) => {
    const session = c.get('session');
    const flash = await ctx.auth.takeFlash(session);
    const view = await ctx.actions.scheduleView(session);
    const errors = flash.errors ?? {};
    const jobs = ctx.actions.jobsEnabled();
    const readerSchedules = await ctx.actions.readerSchedulesEnabled(session);
    const usage = await ctx.actions.usageView(session);
    return c.html(page('Instance schedule', html`${settingsSubnav(session, 'schedule', { readerSchedules, usage: !!usage })}${notices(flash)}
      <p>This is the instance-wide schedule: one row per workspace, showing when its edition is built. Each workspace builds
        a new edition every day at the time shown, in its own time zone (set under Settings → Edition), by the same steps as
        Today’s button. Schedules are off until you turn them on.${readerSchedules ? html` To change when your own edition is built, open <a href="/settings/delivery#my-schedule">Delivery</a>.` : html``}</p>
      ${jobs ? html`` : html`<p class="notice" role="status">Jobs are off on this server, so nothing runs on a schedule until they are on again.</p>`}
      <section class="section" aria-labelledby="workspace-schedules"><h2 id="workspace-schedules">Workspace schedules</h2>
      ${view.workspaces.length ? html`<ul class="manage-list">${join(view.workspaces.map((w) => html`<li class="manage-row" id="schedule-${w.workspace_id}">
        <div class="manage-row__main">${notices(flash, `schedule-${w.workspace_id}`)}<div class="manage-row__title"><span class="manage-row__name">${w.name}</span>${w.enabled ? html`<span class="badge badge--done">On</span>` : html`<span class="badge badge--skip">Off</span>`}</div>
        <div class="manage-row__value"><span>${w.timezone}</span>${w.enabled ? html`<span>${nextEditionText(w, jobs)}</span>` : html``}${w.last_day ? html`<span>Last: ${OUTCOME[w.last_outcome ?? ''] ?? 'Handled'} on ${dayInWords(w.last_day)}. ${w.last_message ?? ''}</span>` : html``}</div></div>
        <form class="manage-row__actions schedule-form" method="post" action="/settings/schedule">${hiddenCsrf(session)}<input type="hidden" name="workspace" value="${w.workspace_id}">
        <label class="choice choice--plain" for="enabled-${w.workspace_id}"><input type="checkbox" id="enabled-${w.workspace_id}" name="enabled" value="1" ${w.enabled ? html`checked` : html``}>
          <span class="choice__title">Build a new edition every day</span></label>
        <div class="field"><label for="time-${w.workspace_id}">Time (${w.timezone})</label>
        <input type="time" id="time-${w.workspace_id}" name="time" required value="${w.local_time || DEFAULT_TIME}" ${invalid(`time-${w.workspace_id}`, errors)}>${fieldError(`time-${w.workspace_id}`, errors)}</div>
        <button class="btn btn--text btn--sm" aria-label="Save schedule for ${w.name}">Save</button></form>
      </li>`))}</ul>` : html`<div class="notice"><p>No workspaces yet. Create one before turning on a schedule.</p><p class="actions"><a class="btn btn--text btn--sm" href="/admin/accounts">Open accounts</a></p></div>`}
      </section>
      <section class="section" aria-labelledby="catch-up"><h2 id="catch-up">Missed runs</h2>${notices(flash, 'catch-up')}
        <p>If the machine was asleep or the core was stopped at the scheduled time, the edition is still made when the core comes back
          within this many hours. Older misses are skipped and noted here and in the log.</p>
        <form method="post" action="/settings/schedule/catch-up">${hiddenCsrf(session)}
        <div class="field"><label for="hours">Catch-up window (hours, 0–48)</label>
        <input type="number" id="hours" name="hours" min="0" max="48" step="1" required value="${view.hours}" ${invalid('hours', errors)}>${fieldError('hours', errors)}</div>
        <button class="btn">Save catch-up window</button></form></section>
      <section class="section" aria-labelledby="lead"><h2 id="lead">Lead window</h2>${notices(flash, 'lead')}
        <p>With a lead window, scheduled runs start within this many minutes before their slot, spread evenly per workspace,
          so editions are usually ready by their slot. Zero keeps every run starting at its slot. A start is never earlier than
          the end of the edition day in the workspace's time zone, or for Hacker News subscribers the two-hour settle time after
          that UTC day ends.</p>
        <form method="post" action="/settings/schedule/lead">${hiddenCsrf(session)}
        <div class="field"><label for="lead_minutes">Lead window (minutes, 0–${MAX_LEAD_MINUTES})</label>
        <input type="number" id="lead_minutes" name="lead_minutes" min="0" max="${MAX_LEAD_MINUTES}" step="1" required value="${view.lead}" ${invalid('lead_minutes', errors)}>${fieldError('lead_minutes', errors)}</div>
        <button class="btn">Save lead window</button></form></section>
      <p>From the command line: <code>pnpm lf schedule status</code>.</p>`, session));
  });

  app.post('/settings/schedule', async (c) => {
    const session = c.get('session');
    const form = c.get('form');
    const workspace = formText(form, 'workspace');
    const time = formText(form, 'time');
    try {
      await ctx.actions.saveSchedule(session, workspace, { enabled: formText(form, 'enabled') === '1', time });
      await ctx.auth.flash(session, { message: formText(form, 'enabled') === '1' ? `Schedule saved: every day at ${time}.` : 'Schedule saved: off.', section: `schedule-${workspace}` });
    } catch (error) {
      if (!(error instanceof Error) || !/time such as|Workspace not found/.test(error.message)) throw error;
      await ctx.auth.flash(session, { errors: { [`time-${workspace}`]: error.message } });
    }
    return c.redirect(`/settings/schedule#schedule-${encodeURIComponent(workspace)}`, 303);
  });

  app.post('/settings/schedule/catch-up', async (c) => {
    const session = c.get('session');
    const raw = formText(c.get('form'), 'hours');
    try {
      await ctx.actions.saveCatchUp(session, /^\d+$/.test(raw) ? Number(raw) : NaN);
      await ctx.auth.flash(session, { message: `Missed runs are made up to ${raw} hours late.`, section: 'catch-up' });
    } catch (error) {
      if (!(error instanceof Error) || !/whole number/.test(error.message)) throw error;
      await ctx.auth.flash(session, { errors: { hours: error.message } });
    }
    return c.redirect('/settings/schedule#catch-up', 303);
  });

  app.post('/settings/schedule/lead', async (c) => {
    const session = c.get('session');
    const raw = formText(c.get('form'), 'lead_minutes');
    try {
      await ctx.actions.saveLead(session, /^\d+$/.test(raw) ? Number(raw) : NaN);
      await ctx.auth.flash(session, { message: `Scheduled runs start up to ${raw} minutes before their slot.`, section: 'lead' });
    } catch (error) {
      if (!(error instanceof Error) || !/whole number of minutes/.test(error.message)) throw error;
      await ctx.auth.flash(session, { errors: { lead_minutes: error.message } });
    }
    return c.redirect('/settings/schedule#lead', 303);
  });
}
