import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Config } from '../../config.ts';
import type { LoginAuth } from '../../login-auth.ts';
import type { SystemActions } from './system-actions.ts';
import { html, join, page, notices, invalid, fieldError } from './html.ts';
import { flowActions, flowHeader } from './onboarding-components.ts';
import { firstRunSteps } from './first-run-steps.ts';
import { type AddressLimiter, anonymousCsrf, clientAddress, CSP, equal, sameOrigin, sessionCookie } from './protection.ts';
import { IANA_TIMEZONES } from '../../edition/window.ts';
import { legalCheckbox } from './legal.ts';

const ZONES = [...IANA_TIMEZONES];
const notFound = () => page('Not found', html`<p>This page is not available.</p>`, undefined, false, 'narrow');
const unavailable = () => page('Setup link unavailable', html`<p>This setup link is wrong, expired, or already used.</p>
  <p>Restart the core to print a new one in its log. A new link is printed at each start until the first account exists.</p>`, undefined, false, 'narrow');

export function setupPages(auth: LoginAuth, config: Config, limiter: AddressLimiter, actions: SystemActions): Hono {
  const app = new Hono();
  // First run: the form's values and errors survive the redirect back, never the password.
  const firstRunErrors = new Map<string, { errors: Record<string, string>; values: Record<string, string>; expires: number }>();
  app.get('/setup', async c => {
    const token = c.req.query('token') ?? '';
    const state = await actions.firstRun.state(token);
    if (state === 'closed') return c.html(notFound(), 404);
    if (state === 'pending') return c.html(page('Database update needed', html`<p>Run <code>pnpm lf migrate</code>, then open this link again.</p>`), 503);
    if (state === 'invalid') return c.html(unavailable(), 403);
    const csrf = anonymousCsrf(c, config, true);
    const entry = firstRunErrors.get(csrf); firstRunErrors.delete(csrf);
    const { errors, values } = entry && entry.expires > Date.now() ? entry : { errors: {}, values: {} as Record<string, string> };
    const legal = await actions.firstRun.legalSettings();
    const adminSteps = firstRunSteps({ isAdmin: true, canSchedule: true, signedIn: false });
    return c.html(page('Set up Lightcone Forest', html`
      <div class="flow">
      ${flowHeader({
        stepNumber: 1,
        totalSteps: adminSteps.length,
        steps: adminSteps,
        currentIndex: 0,
        lede: 'Create your workspace and the first account. This account is the instance admin: next you’ll connect models, add sources, and make your first edition.',
      })}
      ${notices({ errors })}
      <form class="stack" method="post" action="/setup"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="token" value="${token}">
      <div class="field"><label for="workspace">Workspace name</label>
      <input id="workspace" name="workspace" required maxlength="100" autocomplete="organization" value="${values.workspace ?? ''}" ${invalid('workspace', errors)}>${fieldError('workspace', errors)}</div>
      <div class="field"><label for="email">Email</label>
      <input id="email" name="email" type="email" required maxlength="320" autocomplete="username" value="${values.email ?? ''}" ${invalid('email', errors)}>${fieldError('email', errors)}</div>
      <div class="field"><label for="password">Password (12–256 characters)</label>
      <input id="password" name="password" type="password" autocomplete="new-password" required minlength="12" maxlength="256" ${invalid('password', errors)}>${fieldError('password', errors)}</div>
      <div class="field"><label for="timezone">Time zone</label>
      <input id="timezone" name="timezone" required maxlength="64" list="zones" autocomplete="off" value="${values.timezone ?? 'UTC'}" ${values.timezone ? html`` : html`data-local-timezone`} ${invalid('timezone', errors, 'timezone-help')}>${fieldError('timezone', errors)}
      <p class="hint" id="timezone-help">Editions follow this time zone’s days. Your browser’s zone is filled in; you can change it later under Settings → Edition.</p></div>
      <datalist id="zones">${join(ZONES.map(zone => html`<option value="${zone}">`))}</datalist>
      ${legalCheckbox(legal, errors, 'Before you continue')}
      ${flowActions({ primaryLabel: 'Create workspace and sign in' })}</form></div>`, undefined, false));
  });
  app.post('/setup', async c => {
    const form = await c.req.parseBody(); const csrf = anonymousCsrf(c, config, false);
    const text = (key: string) => typeof form[key] === 'string' ? form[key] as string : '';
    if (!sameOrigin(c, config) || !csrf || !equal(text('csrf'), csrf)) return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    if (!limiter.allow(clientAddress(c))) {
      c.header('Retry-After', '60');
      return c.html(page('Too many requests', html`<p>Too many requests, try again in a minute.</p>`), 429);
    }
    const token = text('token');
    const input = { workspace: text('workspace'), email: text('email'), password: text('password'), timezone: text('timezone'), accept: text('accept') === '1', termsVersion: text('terms_version'), privacyVersion: text('privacy_version') };
    const result = await actions.firstRun.create(token, input);
    if (result === 'closed') return c.html(notFound(), 404);
    if (result === 'invalid') return c.html(unavailable(), 403);
    if ('token' in result && 'session' in result) {
      sessionCookie(c, config, result.token as string);
      return c.redirect('/today', 303);
    }
    for (const [key, value] of firstRunErrors) if (value.expires <= Date.now()) firstRunErrors.delete(key);
    if (firstRunErrors.size < 1000) firstRunErrors.set(csrf, { errors: result as Record<string, string>,
      values: { workspace: input.workspace.slice(0, 100), email: input.email.slice(0, 320), timezone: input.timezone.slice(0, 64) }, expires: Date.now() + 1800_000 });
    return c.redirect(`/setup?token=${encodeURIComponent(token)}`, 303);
  });
  // Short-lived form errors only, never passwords or identities. Signed-in
  // status messages use user_session.flash instead.
  const errors = new Map<string, { message: string; expires: number }>();
  app.use('/setup/*', async (c, next) => {
    c.header('Content-Security-Policy', CSP); c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin'); c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use('/setup/*', bodyLimit({maxSize: 8192, onError: c => c.html(page('Request too large', html`<p>Please use a smaller form.</p>`), 413)}));
  app.get('/setup/:token', async c => {
    const info = await auth.setupInfo(c.req.param('token'));
    if (!info) return c.html(page('Setup link unavailable', html`<p>This link is invalid, expired, or already used. Ask the administrator for a new link.</p>`), 400);
    const csrf = anonymousCsrf(c, config, true);
    const entry = errors.get(csrf); errors.delete(csrf);
    const message = entry && entry.expires > Date.now() ? entry.message : '';
    const acceptError = /accept the terms|documents changed while you were reading/i.test(message);
    const legal = await actions.firstRun.legalSettings();
    const inviteSteps = firstRunSteps({ isAdmin: false, canSchedule: true, signedIn: false });
    return c.html(page('Set your password', html`
      <div class="flow">
      ${flowHeader({
        stepNumber: 1,
        totalSteps: inviteSteps.length,
        steps: inviteSteps,
        currentIndex: 0,
        lede: html`Set a password for ${info.email}. Next you’ll pick your sources and make your first edition.`,
      })}
      ${notices(message ? {errors: acceptError ? {accept: message} : {password: message}} : {})}
      <form class="stack" method="post"><input type="hidden" name="csrf" value="${csrf}">
      <div class="field"><label for="password">Password (12–256 characters)</label>
      <input id="password" name="password" type="password" autocomplete="new-password" required minlength="12" maxlength="256" aria-invalid="${Boolean(message && !acceptError)}" aria-describedby="password-help${message && !acceptError ? ' password-error' : ''}">
      <p class="hint" id="password-help">Use a long, memorable password. All kinds of characters are welcome.</p>
      ${message && !acceptError ? html`<p id="password-error" class="field__error">${message}</p>` : html``}</div>
      ${legalCheckbox(legal, acceptError ? {accept: message} : {}, 'Before you continue')}
      ${flowActions({ primaryLabel: 'Set password and sign in' })}</form></div>`, undefined, false));
  });
  app.post('/setup/:token', async c => {
    const form = await c.req.parseBody(); const csrf = anonymousCsrf(c, config, false);
    if (!sameOrigin(c, config) || !csrf || !equal(String(form.csrf ?? ''), csrf)) return c.html(page('Request refused', html`<p>Reload the form and try again.</p>`), 403);
    // A rejected password leaves the link usable, so bound the scrypt work per address.
    if (!limiter.allow(clientAddress(c))) {
      c.header('Retry-After', '60');
      return c.html(page('Too many requests', html`<p>Too many requests, try again in a minute.</p><p><a href="${c.req.path}">Back to the form</a></p>`), 429);
    }
    const result = await auth.finishSetup(c.req.param('token'), String(form.password ?? ''), {
      accept: String(form.accept ?? '') === '1',
      termsVersion: String(form.terms_version ?? ''), privacyVersion: String(form.privacy_version ?? ''),
    });
    if (typeof result === 'string') {
      for (const [key, value] of errors) if (value.expires <= Date.now()) errors.delete(key);
      if (errors.size < 1000) errors.set(csrf, {message: result, expires: Date.now() + 1800_000});
      return c.redirect(c.req.path, 303);
    }
    sessionCookie(c, config, result.token);
    return c.redirect('/today', 303);
  });
  return app;
}
