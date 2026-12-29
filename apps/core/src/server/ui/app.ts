import { todayRoutes } from './today.ts';
import { startRoutes } from './start.ts';
import { accountDataRoutes, accountProfile } from './account.ts';
import { billingRoutes } from './billing.ts';
import { MAX_IMPORT_REQUEST_BYTES } from '../../account/import.ts';
import { editionsRoutes } from './editions.ts';
import { newsletterRoutes } from './newsletters.ts';
import { forwardingRoutes } from './forwarding.ts';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { getCookie } from 'hono/cookie';
import { bodyLimit } from 'hono/body-limit';
import { LOGIN_ERROR, SUSPENDED_ERROR } from '../../login-auth.ts';
import { type UiEnv, type UiContext, formText, hiddenCsrf } from './context.ts';
import { sourcesRoutes } from './sources.ts';
import { interestsRoutes } from './interests.ts';
import { settingsRoutes } from './settings.ts';
import { devicesRoutes } from './devices.ts';
import { socialRoutes } from './social.ts';
import { UiForbidden, UiNotFound } from './system-actions.ts';
import { modelsRoutes } from './models.ts';
import { scheduleRoutes } from './schedule.ts';
import { deliveryRoutes } from './delivery.ts';
import { instanceRoutes } from './instance.ts';
import { usageRoutes } from './usage.ts';
import { consoleRoutes } from './console.ts';
import { componentsRoutes } from './components-page.ts';
import { html, page, notices, callout, invalid, fieldError, withRequestPath } from './html.ts';
import { favicon, fonts, IMMUTABLE_CACHE, stylesheet, stylesheetEtag, stylesheetVersion } from './assets.ts';
import { setupPages } from './setup.ts';
import { publicSignupRoutes } from './signup.ts';
import { consentGuard, legalRoutes } from './legal.ts';
import { addressHourlyLimit, signupAvailability } from '../../signup/settings.ts';
import { resolveMailSettings } from '../../mail/settings.ts';
import { AddressLimiter, anonymousCsrf, assertUiOrigin, clientAddress as address, cookieName, csrfToken, CSP, equal, safeNext, sameOrigin, sessionCookie } from './protection.ts';
import { recordErrorSafely, routePlace } from '../../operations/errors.ts';
import { demoRoutes } from './demo.ts';

export function createUi(ctx: UiContext): Hono<UiEnv> {
  const { auth, config } = ctx;
  assertUiOrigin(config);
  const app = new Hono<UiEnv>();
  const limiter = new AddressLimiter();
  const signupLimiters = {
    signup: new AddressLimiter({ limit: addressHourlyLimit('signup'), windowMs: 3600_000 }),
    waitlist: new AddressLimiter({ limit: addressHourlyLimit('waitlist'), windowMs: 3600_000 }),
    reset: new AddressLimiter({ limit: addressHourlyLimit('reset'), windowMs: 3600_000 }),
    resend: new AddressLimiter({ limit: addressHourlyLimit('resend'), windowMs: 3600_000 }),
  };
  const errors = new Map<string, { expires: number; message: string }>();
  const script = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
  app.use('*', async (c, next) => {
    c.header('Content-Security-Policy', CSP); c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin'); c.header('Cache-Control', 'no-store');
    if ((c.req.path === '/demo' || c.req.path.startsWith('/demo/')) && c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      c.header('Allow', 'GET, HEAD');
      return c.body('Method not allowed.', 405, { 'content-type': 'text/plain; charset=utf-8' });
    }
    await withRequestPath(c.req.path, () => next());
  });
  // Login, setup and password change share one per-address budget: each
  // attempt runs a 128 MB scrypt derivation.
  app.route('/', setupPages(auth, config, limiter, ctx.actions));
  app.get('/favicon.ico', c => {
    c.header('Content-Type', 'image/x-icon'); c.header('Cache-Control', 'public, max-age=86400');
    return c.body(new Uint8Array(favicon));
  });
  app.get('/static/app.js', c => { c.header('Content-Type', 'text/javascript; charset=utf-8'); c.header('X-Content-Type-Options', 'nosniff'); return c.body(script); });
  // One stylesheet, versioned by content: the page links /static/app.css?v=<hash>, which never changes, so it
  // caches for a year. Any other version (an old bookmark, a stale page) is revalidated with the ETag.
  app.get('/static/app.css', c => {
    c.header('Content-Type', 'text/css; charset=utf-8'); c.header('ETag', stylesheetEtag);
    c.header('Cache-Control', c.req.query('v') === stylesheetVersion ? IMMUTABLE_CACHE : 'no-cache');
    if (c.req.header('if-none-match') === stylesheetEtag) return c.body(null, 304);
    return c.body(stylesheet);
  });
  app.get('/static/fonts/:file', c => {
    const font = fonts.get(c.req.param('file'));
    if (!font) return c.notFound();
    c.header('Content-Type', 'font/woff2'); c.header('Cache-Control', IMMUTABLE_CACHE);
    return c.body(new Uint8Array(font));
  });
  const smallBody = bodyLimit({ maxSize: 1024 * 1024 + 16 * 1024,
    onError: c => c.html(page('Request too large', html`<p>OPML uploads must be no larger than 1 MB.</p>`), 413) });
  const importBody = bodyLimit({ maxSize: MAX_IMPORT_REQUEST_BYTES,
    onError: c => c.html(page('Request too large', html`<p>Export archives must be no larger than 64 MB.</p>`), 413) });
  app.use('*', (c, next) => c.req.path === '/settings/instance/import' ? importBody(c, next) : smallBody(c, next));
  app.get('/login', async c => {
    const csrf = anonymousCsrf(c, config, true);
    const entry = errors.get(csrf);
    const failed = entry && entry.expires > Date.now() ? entry.message : null;
    errors.delete(csrf);
    const fresh = !await ctx.actions.firstRun.hasAccounts();
    const [mail, availability] = await Promise.all([resolveMailSettings(ctx.systemDb), signupAvailability(ctx.systemDb)]);
    const signupLink = availability.mode === 'open' && availability.mailConfigured
      ? html`<p>New here? <a href="/signup">Create an account</a>.</p>`
      : availability.mode === 'waitlist' && availability.mailConfigured
      ? html`<p>New here? <a href="/waitlist">Join the waitlist</a>.</p>` : html``;
    return c.html(page('Sign in', html`
      ${fresh ? callout('info', html`<p>No account exists yet. Open the one-time setup link printed in the core's log (it starts with <code>/setup?token=</code>).</p>`, 'status') : html``}
      ${notices(failed ? {errors: {email: failed, password: failed}} : {})}
      <form class="stack" method="post" action="/login"><input type="hidden" name="csrf" value="${csrf}">
      <input type="hidden" name="next" value="${safeNext(c.req.query('next'))}">
      <div class="field"><label for="email">Email</label><input type="email" id="email" name="email" autocomplete="username" required maxlength="320" ${invalid('email', failed ? {email: failed} : {})}>${fieldError('email', failed ? {email: failed} : {})}</div>
      <div class="field"><label for="password">Password</label><input type="password" id="password" name="password" autocomplete="current-password" required maxlength="256" ${invalid('password', failed ? {password: failed} : {})}>${fieldError('password', failed ? {password: failed} : {})}</div>
      <div class="actions"><button class="btn btn--primary">Sign in</button></div></form>
      ${mail.config ? html`<p class="small muted"><a href="/forgot-password">Forgot your password?</a></p>` : html`<p class="small muted">Need a setup or reset link? Ask your administrator.</p>`}
      ${signupLink}`, undefined, false, 'narrow'));
  });
  app.post('/login', async c => {
    const form = await c.req.parseBody(); const csrf = anonymousCsrf(c, config, false);
    if (!sameOrigin(c, config) || !csrf || !equal(formText(form, 'csrf'), csrf)) return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    const outcome = limiter.allow(address(c)) ? await auth.loginAttempt(formText(form, 'email'), formText(form, 'password')) : null;
    if (!outcome || !outcome.ok) {
      const message = outcome && !outcome.ok && outcome.reason === 'suspended' ? SUSPENDED_ERROR : LOGIN_ERROR;
      for (const [key, value] of errors) if (value.expires <= Date.now()) errors.delete(key);
      if (errors.size < 10_000) errors.set(csrf, { expires: Date.now() + 1800_000, message });
      return c.redirect('/login', 303);
    }
    sessionCookie(c, config, outcome.session.token);
    const requestedNext = safeNext(formText(form, 'next'));
    if (requestedNext === '/today' && await ctx.actions.shouldEnterHostedOnboarding(outcome.session.session)) {
      return c.redirect('/start', 303);
    }
    return c.redirect(requestedNext, 303);
  });
  publicSignupRoutes(app, ctx, limiter, signupLimiters);
  // The public demo pages come before the session middleware: no session, no cookies, no POST.
  demoRoutes(app, ctx);
  app.use('*', async (c, next) => {
    if (c.req.path.startsWith('/static/')) return next();
    const token = getCookie(c, cookieName(config));
    const session = await auth.resolve(token);
    if (!session) {
      if (c.req.path === '/admin' || c.req.path.startsWith('/admin/')) {
        if (await auth.isSuspendedSession(token)) {
          return c.html(page('Not allowed', html`<p>Only the instance admin can open this page.</p>`), 403);
        }
      }
      if (c.req.method === 'POST') return c.html(page('Request refused', html`<p>Your session has expired. Sign in and try again.</p>`), 403);
      return c.redirect(`/login?next=${encodeURIComponent(safeNext(c.req.path))}`, 303);
    }
    c.set('session', session);
    if (c.req.method === 'POST') {
      if (!sameOrigin(c, config)) return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
      // Refuse non-admins before parsing a potentially large export upload.
      if (c.req.path === '/settings/instance/import' && !session.isAdmin) {
        return c.html(page('Not allowed', html`<p>Only the instance admin can import an export.</p>`, session), 403);
      }
      const form = await c.req.parseBody();
      if (!equal(formText(form, 'csrf'), csrfToken(session))) return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
      c.set('form', form);
    }
    await next();
  });
  app.use('*',async(c,next)=> {
    if(c.req.path!=='/today' && c.req.path!=='/logout' && await ctx.actions.migrationsPending(c.get('session')))
      return c.html(page('Database update needed',html`<p>Run <code>pnpm lf migrate</code>.</p><a href="/today">Today</a><form method="post" action="/logout">${hiddenCsrf(c.get('session'))}<button>Sign out</button></form>`,c.get('session')),503);
    await next();
  });
  consentGuard(app, ctx);
  legalRoutes(app, ctx);
  app.get('/', c => c.redirect('/today', 303));
  app.get('/settings', async c => {
    const session = c.get('session');
    const usage = await ctx.actions.usageView(session);
    return c.html(page('Settings', html`
      <p>Choose what you want to change.</p>
      <section class="section" aria-labelledby="settings-edition-heading">
        <h2 id="settings-edition-heading">Your edition</h2>
        <ul class="rows manage-settings">
          <li><span class="rows__name"><a href="/settings/edition">Edition</a></span><span class="rows__facts">Appearance, sections, and ranking</span></li>
          <li><span class="rows__name"><a href="/settings/interests">Interests</a></span><span class="rows__facts">Review the topics that guide your edition</span></li>
          <li><span class="rows__name"><a href="/settings/delivery">Delivery</a></span><span class="rows__facts">When your edition is built, editions by email, and feed reader</span></li>
          ${usage ? html`<li><span class="rows__name"><a href="/settings/usage">Usage</a></span><span class="rows__facts">Your plan and limits</span></li>` : html``}
        </ul>
      </section>
      ${session.isAdmin ? html`<section class="section" id="this-instance" aria-labelledby="settings-instance-heading">
        <h2 id="settings-instance-heading">This instance</h2>
        <p class="small muted">These settings apply to every workspace on this server.</p>
        <ul class="rows manage-settings">
          <li><span class="rows__name"><a href="/settings/models">Models</a></span><span class="rows__facts">Model endpoints and usage</span></li>
          <li><span class="rows__name"><a href="/settings/schedule">Instance schedule</a></span><span class="rows__facts">Every workspace on this instance</span></li>
          <li><span class="rows__name"><a href="/settings/instance">Instance</a></span><span class="rows__facts">Instance settings and administration</span></li>
          <li><span class="rows__name"><a href="/admin">Operator console</a></span><span class="rows__facts">Accounts, waitlist, and operations</span></li>
        </ul>
      </section>` : html``}`, session));
  });
  app.post('/logout', async c => {
    await auth.revoke(c.get('session')); sessionCookie(c, config, ''); return c.redirect('/login', 303);
  });
  app.get('/account', async c => {
    const session = c.get('session'); const flash = await auth.takeFlash(session);
    const profile = await accountProfile(ctx, session);
    return c.html(page('Account', html`
      ${notices(flash)}
      <div class="account-top">
        <dl class="kv account-identity"><div><dt>Email</dt><dd>${profile.email}</dd></div><div><dt>Workspace</dt><dd>${profile.workspace}</dd></div></dl>
        <form class="account-signout" method="post" action="/logout">${hiddenCsrf(session)}<button class="btn">Sign out</button><p class="small muted">Sign out of this browser. Other sessions stay signed in until they expire.</p></form>
      </div>
      <section class="section" aria-labelledby="password-heading"><h2 id="password-heading">Change password</h2>
        <form method="post">${hiddenCsrf(session)}
        <div class="field"><label for="current">Current password</label><input id="current" name="current" type="password" autocomplete="current-password" required maxlength="256"></div>
        <div class="field"><label for="password">New password (12–256 characters)</label><input id="password" name="password" type="password" autocomplete="new-password" required minlength="12" maxlength="256" ${invalid('password',flash.errors)}>${fieldError('password',flash.errors)}</div>
        <div class="actions"><button class="btn btn--primary">Change password</button></div></form>
      </section>
      ${session.billing === true ? html`<section class="section" id="billing" aria-labelledby="billing-heading"><h2 id="billing-heading">Billing</h2>
        <ul class="rows">
        <li><span class="rows__name"><a href="/settings/billing">Manage billing</a></span><span class="rows__facts"><span>Manage your workspace subscription and payment details.</span></span></li></ul>
      </section>` : html``}
      <section class="section" id="devices" aria-labelledby="devices-heading"><h2 id="devices-heading">Devices</h2>
        <ul class="rows">
        <li><span class="rows__name"><a href="/account/devices">Manage devices</a></span><span class="rows__facts"><span>Pair the browser extension and manage device tokens.</span></span></li></ul>
      </section>
      <section class="section" aria-labelledby="account-data-heading"><h2 id="account-data-heading">Your data</h2>
        <ul class="rows">
        <li><span class="rows__name"><a href="/settings/export">Export your data</a></span><span class="rows__facts"><span>Download a zip of your workspace's data.</span></span></li>
        <li><span class="rows__name rows__name--danger"><a href="/settings/account/delete">Delete account</a></span><span class="rows__facts"><span>Permanently delete your account and personal data.</span></span></li></ul>
      </section>`, session));
  });
  app.post('/account', async c => {
    const session = c.get('session'); const form = c.get('form');
    const result = limiter.allow(address(c)) ? await auth.changePassword(session, formText(form, 'current'), formText(form, 'password')) : LOGIN_ERROR;
    if (typeof result === 'string') await auth.flash(session, { errors: { password: result } });
    else {
      sessionCookie(c, config, result.token);
      await auth.flash(result.session, {message: 'Password changed. Other sessions have been signed out.'});
    }
    return c.redirect('/account', 303);
  });
  sourcesRoutes(app,ctx);
  settingsRoutes(app,ctx);
  modelsRoutes(app,ctx);
  scheduleRoutes(app,ctx);
  deliveryRoutes(app,ctx);
  instanceRoutes(app,ctx);
  usageRoutes(app,ctx);
  consoleRoutes(app,ctx);
  componentsRoutes(app,ctx);
  interestsRoutes(app,ctx);
  devicesRoutes(app,ctx);
  socialRoutes(app,ctx);
  newsletterRoutes(app,ctx);
  forwardingRoutes(app,ctx);
  editionsRoutes(app,ctx);
  todayRoutes(app,ctx);
  startRoutes(app,ctx);
  accountDataRoutes(app,ctx,limiter);
  billingRoutes(app,ctx);
  app.onError((error, c) => {
    if (error instanceof UiForbidden) return c.html(page('Not allowed',html`<p>Only the instance admin can open this page.</p><p><a href="/today">Today</a></p>`,c.get('session')),403);
    if (error instanceof UiNotFound) return c.html(page('Not found',html`<p>${error.message || 'This source is not available.'}</p>`),404);
    void recordErrorSafely(ctx.systemDb, { place: routePlace(c, 'ui'), code: 'http-500', error });
    return c.html(page('Unable to complete request', html`<p>Please try again. No private details are included in this error.</p>`), 500);
  });
  app.notFound(c => c.html(page('Not found', html`<p>This page is not available.</p>`), 404));
  return app;
}
