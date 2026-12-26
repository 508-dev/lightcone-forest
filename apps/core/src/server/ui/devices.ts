import { localTimeShort, workspaceZone } from './time.ts';
import type { Context, Hono } from 'hono';
import { sql } from 'kysely';
import { withUserScope } from '../../db/scope.ts';
import type { Session } from '../../login-auth.ts';
import { type UiContext, type UiEnv, formText, hiddenCsrf } from './context.ts';
import { html, join, page, notices, invalid, fieldError } from './html.ts';
import { UiNotFound } from './system-actions.ts';

interface Device {
  id: string; name: string; scopes: string[]; created_at: Date;
  last_used_at: Date | null; revoked_at: Date | null;
}

export function devicesRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  const scoped = <T>(s: Session, fn: Parameters<typeof withUserScope<T>>[3]) =>
    withUserScope(ctx.appDb, s.userId, s.workspaceId, fn);
  const devices = (s: Session) => scoped(s, async db => (await sql<Device>`
    select id,name,scopes,created_at,last_used_at,revoked_at from api_token
    where user_id=${s.userId} and workspace_id=${s.workspaceId} order by created_at desc`.execute(db)).rows);
  const render = async (s: Session, token?: string, error?: string) => {
    const zone = await workspaceZone(ctx,s);
    const list = await devices(s);
    const rows = list.map(d => html`<li class="manage-row${d.revoked_at ? ' manage-row--ended' : ''}">
      <div class="manage-row__main"><div class="manage-row__title"><span class="manage-row__name">${d.name}</span>${d.revoked_at ? html`<span class="badge badge--skip">Revoked</span>` : html`<span class="badge badge--done">Active</span>`}</div>
      <div class="manage-row__value"><span>${d.scopes.map(scope => scope === 'ingest' ? 'Browser extension' : scope === 'feed' ? 'Feed reader' : scope).join(', ')}</span><span>Created ${localTimeShort(d.created_at,zone)}</span><span>Last used ${localTimeShort(d.last_used_at,zone)}</span>${d.revoked_at ? html`<span>Revoked ${localTimeShort(d.revoked_at,zone)}</span>` : html``}</div></div>
      <div class="manage-row__actions">${d.revoked_at ? html`` : html`<a class="btn btn--danger btn--sm" aria-label="Revoke ${d.name}" data-confirm href="/account/devices/${d.id}/revoke">Revoke</a>`}</div>
    </li>`);
    return page('Devices', html`
      ${token ? html`<section class="section" aria-labelledby="new-device-token"><h2 id="new-device-token">New device token</h2><p>Copy this token now and paste it into the extension. It will not be shown again.</p><p><code class="mono" id="device-token">${token}</code></p><p><a href="/account/devices">Done</a></p></section>` : html``}
      ${notices(error ? {errors: {name: error}} : {})}
      <section class="section" aria-labelledby="device-list"><h2 id="device-list">Your API tokens</h2>
        ${list.length ? html`<ul class="manage-list">${join(rows)}</ul>` : html`<div class="notice"><p>No connected devices yet. Add a device to connect the browser extension.</p><p class="actions"><a class="btn btn--text btn--sm" href="#add-device">Add a device</a></p></div>`}
      </section>
      <section class="section" id="add-device" aria-labelledby="add-device-heading"><h2 id="add-device-heading">Add a device</h2>
      <form class="stack" data-swap="#main" method="post" action="/account/devices">${hiddenCsrf(s)}
      <div class="field"><label for="name">Device name</label><input id="name" name="name" required maxlength="100" placeholder="Firefox on desktop" ${invalid('name', error ? {name:error} : {})}>${fieldError('name', error ? {name:error} : {})}</div>
      <div class="actions"><button class="btn btn--primary">Add a device</button></div></form></section>`, s);
  };
  app.get('/devices', c => c.redirect('/account/devices', 303));
  app.get('/sources/devices', c => c.redirect('/account/devices', 303));
  app.get('/account/devices', async c => c.html(await render(c.get('session'))));
  const createDevice = async (c: Context<UiEnv>) => {
    const session = c.get('session'); const name = formText(c.get('form'), 'name').trim();
    if (!name || name.length > 100) return c.html(await render(session, undefined, 'Enter a device name of 1–100 characters.'), 400);
    // Deliberately no flash, URL or persisted plaintext; GET /account/devices cannot replay it.
    return c.html(await render(session, await ctx.actions.createDevice(session, name)));
  };
  app.post('/account/devices', createDevice);
  app.post('/sources/devices', createDevice);
  app.post('/devices', createDevice);
  app.get('/devices/:id/revoke', c => c.redirect(`/account/devices/${encodeURIComponent(c.req.param('id'))}/revoke`, 303));
  app.get('/account/devices/:id/revoke', async c => {
    const session = c.get('session');
    const device = (await devices(session)).find(d => d.id === c.req.param('id'));
    if (!device) throw new UiNotFound();
    return c.html(page('Revoke this device?', html`<div class="confirm"><p>This device will no longer be able to connect.</p>
      <dl class="kv"><div><dt>Device</dt><dd>${device.name}</dd></div></dl>
      <form data-swap="#main" method="post">${hiddenCsrf(session)}<button class="btn btn--danger">Confirm revoke</button></form><a class="btn btn--text" href="/account/devices">Cancel</a></div>`, session, false, 'narrow'));
  });
  const revokeDevice = async (c: Context<UiEnv>) => {
    const session = c.get('session');
    const result = await scoped(session, db => sql`update api_token set revoked_at=coalesce(revoked_at,now()),updated_at=now()
      where id::text=${c.req.param('id')} and user_id=${session.userId} and workspace_id=${session.workspaceId} returning id`.execute(db));
    if (!result.rows.length) throw new UiNotFound();
    return c.redirect('/account/devices', 303);
  };
  app.post('/account/devices/:id/revoke', revokeDevice);
  app.post('/devices/:id/revoke', revokeDevice);
}
