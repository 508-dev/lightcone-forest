import { localTime, workspaceZone } from './time.ts';
import type { Hono } from 'hono';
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
  const render = async (s: Session, token?: string, error?: string) => { const zone = await workspaceZone(ctx,s); return page('Connected devices', html`<p><a href="/feed-reader">Read editions in a feed reader</a></p>
    ${token ? html`<section aria-label="New device token"><p>Copy this token now and paste it into the extension. It will not be shown again.</p><code id="device-token">${token}</code><p><a href="/devices">Done</a></p></section>` : html``}
    ${notices(error ? {errors: {name: error}} : {})}
    <form data-swap="#main" method="post" action="/devices">${hiddenCsrf(s)}<fieldset><legend>Add a device</legend>
    <label for="name">Device name</label><input id="name" name="name" required maxlength="100" placeholder="Firefox on desktop" ${invalid('name', error ? {name:error} : {})}>${fieldError('name', error ? {name:error} : {})}
    <button>Add a device</button></fieldset></form>
    <div class="table-wrap"><table><caption>Your API tokens</caption><thead><tr><th>Name</th><th>Scopes</th><th>Created</th><th>Last used</th><th>Revoked</th><th>Action</th></tr></thead><tbody>
    ${join((await devices(s)).map(d => html`<tr><td>${d.name}</td><td>${d.scopes.join(', ')}</td><td>${localTime(d.created_at,zone)}</td><td>${localTime(d.last_used_at,zone)}</td><td>${localTime(d.revoked_at,zone)}</td><td>${d.revoked_at ? html`` : html`<a data-confirm href="/devices/${d.id}/revoke">Revoke</a>`}</td></tr>`))}
    </tbody></table></div>`, s); };
  app.get('/devices', async c => c.html(await render(c.get('session'))));
  app.post('/devices', async c => {
    const session = c.get('session'); const name = formText(c.get('form'), 'name').trim();
    if (!name || name.length > 100) return c.html(await render(session, undefined, 'Enter a device name of 1–100 characters.'), 400);
    // Deliberately no flash, URL or persisted plaintext; GET /devices cannot replay it.
    return c.html(await render(session, await ctx.actions.createDevice(session, name)));
  });
  app.get('/devices/:id/revoke', async c => {
    const session = c.get('session');
    const device = (await devices(session)).find(d => d.id === c.req.param('id'));
    if (!device) throw new UiNotFound();
    return c.html(page('Revoke device', html`<p>Revoke ${device.name}? This device will no longer be able to connect.</p>
      <form data-swap="#main" method="post">${hiddenCsrf(session)}<button>Confirm revoke</button></form><a href="/devices">Cancel</a>`, session));
  });
  app.post('/devices/:id/revoke', async c => {
    const session = c.get('session');
    const result = await scoped(session, db => sql`update api_token set revoked_at=coalesce(revoked_at,now()),updated_at=now()
      where id::text=${c.req.param('id')} and user_id=${session.userId} and workspace_id=${session.workspaceId} returning id`.execute(db));
    if (!result.rows.length) throw new UiNotFound();
    return c.redirect('/devices', 303);
  });
}
