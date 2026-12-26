import type { Context, Hono } from 'hono';
import { sql } from 'kysely';
import { withUserScope } from '../../db/scope.ts';
import type { Session } from '../../login-auth.ts';
import { plainMailFailure } from '../../mail/send.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { callout, fieldError, html, invalid, join, notices, page, settingsSubnav, type Html } from './html.ts';
import { localTimeShort, workspaceZone } from './time.ts';
import { DEFAULT_TIME } from '../../schedule.ts';
import { nextEditionText } from './schedule.ts';
import { UiForbidden, UiNotFound } from './system-actions.ts';

interface FeedToken { id: string; name: string; created_at: Date; last_used_at: Date | null; revoked_at: Date | null }

/**
 * Settings → Delivery: the reader's own ways to receive editions: when the edition is made,
 * editions by email, and outbound feed reader links. Workspace edition settings stay under Edition.
 */
export function deliveryRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  const scoped = <T>(s: Session, fn: Parameters<typeof withUserScope<T>>[3]) => withUserScope(ctx.appDb, s.userId, s.workspaceId, fn);
  const tokens = (s: Session) => scoped(s, async db => (await sql<FeedToken>`select id,name,created_at,last_used_at,revoked_at from api_token
    where workspace_id=${s.workspaceId} and user_id=${s.userId} and scopes=array['feed']::text[] order by created_at desc`.execute(db)).rows);

  const render = async (s: Session, options: { token?: string; readerError?: string } = {}): Promise<string> => {
    const zone = await workspaceZone(ctx, s);
    const flash = await ctx.auth.takeFlash(s);
    const [schedule, readerSchedules, usage, editionMail, list] = await Promise.all([
      ctx.actions.scheduleFor(s), ctx.actions.readerSchedulesEnabled(s), ctx.actions.usageView(s),
      ctx.actions.editionMailSettings(s), tokens(s),
    ]);
    const token = options.token;
    const readerError = options.readerError;
    const readerRows = list.map(t => html`<li class="manage-row${t.revoked_at ? ' manage-row--ended' : ''}">
      <div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${t.name}</span>${t.revoked_at ? html`<span class="badge badge--skip">Revoked</span>` : html`<span class="badge badge--done">Active</span>`}</div>
      <div class="manage-row__value"><span>Created ${localTimeShort(t.created_at, zone)}</span><span>${t.last_used_at ? html`Last read ${localTimeShort(t.last_used_at, zone)}` : html`Not read yet`}</span>${t.revoked_at ? html`<span>Revoked</span>` : html``}</div></div>
      <div class="manage-row__actions">${t.revoked_at ? html`` : html`<a class="btn btn--danger btn--sm" aria-label="Revoke ${t.name}" data-confirm href="/feed-reader/${t.id}/revoke">Revoke</a>`}</div>
    </li>`);
    return page('Delivery', html`${settingsSubnav(s, 'delivery', { readerSchedules, usage: !!usage })}${notices(flash)}
      <p>How and when you receive editions: the schedule for your own workspace, editions by email, and feed reader links.</p>
      ${readerSchedules ? html`<section class="section" id="my-schedule" aria-labelledby="my-schedule-heading"><h2 id="my-schedule-heading">When your edition is built</h2>${notices(flash, 'my-schedule')}
        <p>Build a new edition every day at ${schedule?.local_time ?? DEFAULT_TIME} in your workspace’s time zone.</p>
        <form class="manage-form" method="post" action="/settings/delivery/schedule">${hiddenCsrf(s)}
          <label class="choice" for="enabled"><input id="enabled" name="enabled" type="checkbox" value="1" ${schedule?.enabled ? html`checked` : html``}><span class="choice__title">Build a new edition every day</span></label>
          <div class="field"><label for="time">Time (${schedule?.timezone ?? 'UTC'})</label>
          <input id="time" name="time" type="time" required value="${flash.errors?.time ? formTextFromFlash(flash.values) : (schedule?.local_time ?? DEFAULT_TIME)}" ${invalid('time', flash.errors)}>${fieldError('time', flash.errors)}</div>
          <div class="actions"><button class="btn btn--primary">Save schedule</button></div></form>
        <p class="small muted">${nextEditionText(schedule, ctx.actions.jobsEnabled())}</p>
      </section>` : html``}
      <section class="section" id="edition-mail" aria-labelledby="edition-mail-heading"><h2 id="edition-mail-heading">Editions by email</h2>${notices(flash, 'edition-mail')}
      ${editionMail ? html`<p>Get each new scheduled edition by email, sent to ${editionMail.email}. Manual builds are not sent by email.</p>
      ${editionMail.errorCode ? html`<div id="edition-mail-error">${callout('warn', html`<p>Edition email was turned off: ${plainMailFailure(editionMail.errorCode)}</p>
      ${editionMail.canEnable ? html`<div class="actions"><form method="post" action="/settings/delivery/email">${hiddenCsrf(s)}<input type="hidden" name="enabled" value="1"><button class="btn" type="submit">Turn edition email back on</button></form></div>` : html``}`, 'status')}</div>` : html``}
      <form class="manage-form" data-swap="#main" method="post" action="/settings/delivery/email">${hiddenCsrf(s)}
      <div class="field"><label class="choice" for="edition-mail-enabled"><input id="edition-mail-enabled" name="enabled" type="checkbox" value="1" ${editionMail.enabled ? html`checked` : html``} ${editionMail.canEnable ? html`` : html`disabled`} ${invalid('edition-mail-enabled', flash.errors, 'edition-mail-reason')}><span class="choice__title">Send each new edition by email</span></label>
      ${fieldError('edition-mail-enabled', flash.errors)}<p class="hint" id="edition-mail-reason">${editionMail.errorCode ? (editionMail.reason ?? 'Edition email was turned off.') : (editionMail.reason ?? 'Edition mail has no tracking pixels or images, and links go straight to the site.')}</p></div>
      <div class="actions"><button class="btn" ${editionMail.canEnable ? html`` : html`disabled`}>Save email setting</button></div></form>` : html``}
      </section>
      <section class="section" id="feed-reader" aria-labelledby="feed-reader-heading"><h2 id="feed-reader-heading">Feed reader</h2>${notices(flash, 'feed-reader')}
      <p>Create a reader link to read this workspace’s editions in your feed reader. Each link works like a password, so keep it private.</p>
      ${token ? html`<section class="section" aria-labelledby="copy-links"><h2 id="copy-links">Copy your links now</h2><p>These links are shown only once.</p>
        <p>Atom: <a id="atom-url" href="${new URL(`/feeds/${token}/editions.atom`, ctx.config.publicBaseUrl).href}"><code class="mono">${new URL(`/feeds/${token}/editions.atom`, ctx.config.publicBaseUrl).href}</code></a></p>
        <p>JSON: <a id="json-url" href="${new URL(`/feeds/${token}/editions.json`, ctx.config.publicBaseUrl).href}"><code class="mono">${new URL(`/feeds/${token}/editions.json`, ctx.config.publicBaseUrl).href}</code></a></p>
        <p><a href="/settings/delivery#feed-reader">Done</a></p></section>` : html``}
      ${notices(readerError ? { errors: { name: readerError } } : {})}
      <h3>Readers</h3>
      ${list.length ? html`<ul class="manage-list">${join(readerRows)}</ul>` : html`<div class="notice"><p>No feed reader links yet. Create one to read editions in your feed reader.</p><p class="actions"><a class="btn btn--text btn--sm" href="#new-reader">Create reader links</a></p></div>`}
      <h3 id="new-reader-heading">Create reader links</h3>
      <form class="manage-form stack" id="new-reader" data-swap="#main" method="post" action="/settings/delivery/feed-reader">${hiddenCsrf(s)}
      <div class="field"><label for="name">Reader name</label><input id="name" name="name" required maxlength="100" ${readerError ? html`aria-invalid="true" aria-describedby="name-error"` : html``}>${readerError ? html`<p class="field__error" id="name-error">${readerError}</p>` : html``}</div>
      <div class="actions"><button class="btn btn--primary">Create reader links</button></div></form>
      </section>`, s);
  };
  const formTextFromFlash = (values?: Record<string, string>) => values?.time ?? DEFAULT_TIME;

  app.get('/settings/delivery', async c => c.html(await render(c.get('session'))));
  app.get('/settings/my-schedule', async c => {
    if (!await ctx.actions.readerSchedulesEnabled(c.get('session'))) throw new UiForbidden();
    return c.redirect('/settings/delivery#my-schedule', 303);
  });
  const saveSchedule = async (c: Context<UiEnv>) => {
    const session = c.get('session'), form = c.get('form');
    try {
      await ctx.actions.saveOwnSchedule(session, { enabled: formText(form, 'enabled') === '1', time: formText(form, 'time') });
      await ctx.auth.flash(session, { message: 'Schedule saved.', section: 'my-schedule' });
    } catch (error) {
      if (error instanceof UiForbidden) throw error;
      if (!(error instanceof Error) || /^Enter a time such as/.test(error.message)) {
        const entered = formText(form, 'time');
        const message = entered ? `“${entered}” is not a valid time. Enter a time such as 06:00.` : (error instanceof Error ? error.message : 'Enter a time such as 06:00.');
        await ctx.auth.flash(session, { errors: { time: message }, values: { time: entered } });
      } else throw error;
    }
    return c.redirect('/settings/delivery#my-schedule', 303);
  };
  app.post('/settings/delivery/schedule', saveSchedule);
  app.post('/settings/my-schedule', saveSchedule);

  const saveEditionMail = async (c: Context<UiEnv>) => {
    const session = c.get('session');
    const enabled = formText(c.get('form'), 'enabled') === '1';
    const result = await ctx.actions.saveEditionMailSetting(session, enabled);
    if (result.ok) await ctx.auth.flash(session, { message: enabled ? 'Editions by email are on.' : 'Editions by email are off.', section: 'edition-mail' });
    else await ctx.auth.flash(session, { errors: { 'edition-mail-enabled': result.error } });
    return c.redirect('/settings/delivery#edition-mail', 303);
  };
  app.post('/settings/delivery/email', saveEditionMail);
  app.post('/settings/edition/email', saveEditionMail);

  const createReader = async (c: Context<UiEnv>) => {
    const session = c.get('session'), name = formText(c.get('form'), 'name').trim();
    if (!name || name.length > 100) return c.html(await render(session, { readerError: 'Enter a reader name of 1–100 characters.' }), 400);
    return c.html(await render(session, { token: await ctx.actions.createFeedToken(session, name) }));
  };
  app.post('/settings/delivery/feed-reader', createReader);
  app.post('/sources/feed-reader', createReader);
  app.post('/feed-reader', createReader);
  app.get('/sources/feed-reader', c => c.redirect('/settings/delivery#feed-reader', 303));
  app.get('/feed-reader', c => c.redirect('/settings/delivery#feed-reader', 303));
  app.get('/feed-reader/:id/revoke', async c => {
    const session = c.get('session');
    const token = (await tokens(session)).find(t => t.id === c.req.param('id'));
    if (!token) throw new UiNotFound();
    return c.html(page('Revoke this feed reader?', html`<div class="confirm"><p>Its feed links will stop working.</p>
      <dl class="kv"><div><dt>Reader</dt><dd>${token.name}</dd></div></dl>
      <form data-swap="#main" method="post">${hiddenCsrf(session)}<button class="btn btn--danger">Confirm revoke</button></form>
      <a class="btn btn--text" href="/settings/delivery#feed-reader">Keep reader</a></div>`, session, false, 'narrow'));
  });
  app.post('/feed-reader/:id/revoke', async c => {
    const session = c.get('session');
    const result = await scoped(session, db => sql`update api_token set revoked_at=coalesce(revoked_at,now()),updated_at=now()
      where id::text=${c.req.param('id')} and workspace_id=${session.workspaceId} and user_id=${session.userId}
      and scopes=array['feed']::text[] returning id`.execute(db));
    if (!result.rows.length) throw new UiNotFound();
    await ctx.auth.flash(session, { message: 'Feed reader revoked.', section: 'feed-reader' });
    return c.redirect('/settings/delivery#feed-reader', 303);
  });
}
