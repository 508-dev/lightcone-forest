import type { Hono } from 'hono';
import { FEATURE_ENV, FEATURE_KEYS, type Features } from '../../instance/features.ts';
import { formText, hiddenCsrf, type UiContext, type UiEnv } from './context.ts';
import { html, join, notices, page } from './html.ts';
import { localTime } from './time.ts';

const labels = { signup: 'Signup', billing: 'Billing', quotas: 'Quotas', reader_schedules: 'Reader schedules' };

export function instanceRoutes(app: Hono<UiEnv>, ctx: UiContext): void {
  app.get('/settings/instance', async c => {
    const session = c.get('session');
    const view = await ctx.actions.instanceFeatures(session);
    const flash = await ctx.auth.takeFlash(session);
    return c.html(page('Instance', html`${notices(flash)}
      <p>These settings apply to the whole instance. Signup, billing and quotas are reserved for future features.</p>
      <form method="post">${hiddenCsrf(session)}
      ${join(FEATURE_KEYS.map(key => {
        const overridden = view.environment.includes(key);
        const value = key === 'signup' ? view.values[key] : view.values[key] ? 'on' : 'off';
        const options = key === 'signup' ? ['closed', 'waitlist', 'open'] : ['off', 'on'];
        return html`<label for="${key}">${labels[key]}</label><select id="${key}" name="${key}" ${overridden ? html`disabled` : html``}>
          ${join(options.map(option => html`<option value="${option}" ${value === option ? html`selected` : html``}>${option}</option>`))}</select>
          ${overridden ? html`<p>Set by the environment (${FEATURE_ENV[key]}).</p>` : html``}`;
      }))}<button>Save</button></form>
      <section><h2>Recent changes</h2><ul>${join(view.history.map(change => html`<li>${localTime(change.created_at, 'UTC')} (UTC): ${change.key} ${JSON.stringify(change.old_value)} → ${JSON.stringify(change.new_value)}</li>`))}</ul></section>`, session));
  });
  app.post('/settings/instance', async c => {
    const session = c.get('session');
    const view = await ctx.actions.instanceFeatures(session);
    const form = c.get('form');
    const signup = view.environment.includes('signup') ? view.values.signup : formText(form, 'signup');
    const flag = (key: 'billing' | 'quotas' | 'reader_schedules'): boolean | null => {
      if (view.environment.includes(key)) return view.values[key];
      const value = formText(form, key);
      return value === 'on' ? true : value === 'off' ? false : null;
    };
    const billing = flag('billing'), quotas = flag('quotas'), reader_schedules = flag('reader_schedules');
    if (!['closed', 'waitlist', 'open'].includes(signup) || billing === null || quotas === null || reader_schedules === null) {
      await ctx.auth.flash(session, { message: 'Choose a valid setting.' });
    } else {
      await ctx.actions.saveInstanceFeatures(session, { signup, billing, quotas, reader_schedules } as Features);
      await ctx.auth.flash(session, { message: 'Instance settings saved.' });
    }
    return c.redirect('/settings/instance', 303);
  });
}
